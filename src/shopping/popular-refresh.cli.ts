/**
 * CLI: popularity tiers and their price refresh (see popular-refresh.ts).
 *
 *   node --env-file=.env dist/src/shopping/popular-refresh.cli.js --tiers --dry-run  # rank only, print the top; no writes
 *   node --env-file=.env dist/src/shopping/popular-refresh.cli.js --tiers            # rank and save popular_products
 *   node --env-file=.env dist/src/shopping/popular-refresh.cli.js --preview          # due products, no scraping
 *   node --env-file=.env dist/src/shopping/popular-refresh.cli.js                    # one refresh pass (needs POPULAR_REFRESH_DAILY_CREDITS > 0)
 *
 * Stop a running pass: touch output/stop.popular-refresh.signal
 */
import { assertSafeWriteTarget, closeMongo, getMongoDb } from '../shared/db/mongo';
import { acquireLock, clearStopSignal, releaseLock, shouldStop as stopFileExists, POPULAR_REFRESH_LOCK_FILE, POPULAR_REFRESH_STOP_FILE } from '../utils/stop-signal';
import { computeTiers, POPULAR_COLLECTION, POPULAR_DAILY_COLLECTION, refreshSettings, runRefreshPass, tierSettings } from './popular-refresh';
import { uaeDay } from './shopping-enrich-job';

async function main(argv: string[]): Promise<number> {
  const db = await getMongoDb();
  const dryRun = argv.includes('--dry-run');

  if (argv.includes('--tiers')) {
    if (!dryRun) assertSafeWriteTarget();
    const s = tierSettings();
    const { entries, events } = await computeTiers(db, new Date(), s, { dryRun });
    const t1 = entries.filter(e => e.tier === 1).length;
    console.log(`[popular] ${events} events in ${s.days} days → ${t1} tier-1 (every ${s.tier1Hours} h), ${entries.length - t1} tier-2 (every ${s.tier2Hours} h)${dryRun ? ' (dry run, nothing saved)' : ''}`);
    for (const e of entries.slice(0, 15)) console.log(`  tier ${e.tier}  score ${e.score}  ${e._id}`);
    return 0;
  }

  const popular = db.collection<any>(POPULAR_COLLECTION);
  if (argv.includes('--preview')) {
    const due = await popular.find({ nextRefreshAt: { $lte: new Date() } }, { sort: { tier: 1, nextRefreshAt: 1 }, limit: 20 }).toArray();
    console.log(`[popular] ${await popular.countDocuments({ nextRefreshAt: { $lte: new Date() } })} due now; next up:`);
    for (const d of due) console.log(`  tier ${d.tier}  ${d._id}`);
    return 0;
  }

  const settings = refreshSettings();
  if (settings.dailyCredits === 0) { console.log('[popular] POPULAR_REFRESH_DAILY_CREDITS is 0 — refresh is off'); return 4; }
  assertSafeWriteTarget();
  if (!acquireLock('popular-refresh', POPULAR_REFRESH_LOCK_FILE)) { console.warn('[popular] another run holds the lock'); return 2; }
  clearStopSignal(POPULAR_REFRESH_STOP_FILE);
  let interrupted = false;
  const onSignal = () => { interrupted = true; };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const products = db.collection('products_clean') as any;
    const dailyCol = db.collection<any>(POPULAR_DAILY_COLLECTION);
    const { defaultBulkScrapeDeps } = await import('../services/playwright.service');
    const { scrapeDoUsage } = await import('../services/scrapedo-transport');
    const { scrapeDoImageUsage } = await import('../services/scrapedo-images');
    const { fetchScrapeDoAccountInfo } = await import('../dining/bulk/bulk.credits');
    const { createMongoImageMap, createS3Rehoster, rehostBundleImages } = await import('../services/shopping-images');
    const { createMappingThrottle, toMongoProduct, writeProducts } = await import('../cron/push-pipeline');
    const { isOwnS3Url } = await import('../utils/s3.util');
    const rehoster = createS3Rehoster();
    const imageMap = createMongoImageMap(db);
    const mapping = createMappingThrottle();
    const noInsert = {
      find: (f: object, o?: object) => products.find(f, o),
      updateOne: (f: object, u: object) => products.updateOne(f, u),
      bulkWrite: (ops: any[], o?: object) => products.bulkWrite(ops, o),
      insertMany: async () => ({ insertedCount: 0 }),
      namespace: products.namespace, client: products.client, dbName: products.dbName, collectionName: products.collectionName,
    };
    const result = await runRefreshPass({
      popular,
      products: { findOne: f => products.findOne(f) },
      scrapeProduct: url => defaultBulkScrapeDeps.scrapeProduct(url),
      rehost: bundles => rehostBundleImages(bundles, rehoster, imageMap),
      async push(bundles) {
        const docs = bundles.map(toMongoProduct).filter((p): p is NonNullable<typeof p> => p !== null);
        if (!docs.length) return { updated: 0, errors: ['page had no usable offer'] };
        const r = await writeProducts(noInsert as any, docs, new Date(), { isOwnImage: isOwnS3Url, lastSeenRefreshMs: 0 });
        void mapping.request();
        return { updated: r.updated + (r.unchanged ?? 0), errors: r.conflicts ? [`${r.conflicts} write conflict(s)`] : [] };
      },
      creditsUsed: () => (scrapeDoUsage().credits ?? 0) + (scrapeDoImageUsage.credits ?? 0),
      daily: {
        spent: async day => Number((await dailyCol.findOne({ _id: day }))?.credits ?? 0),
        add: async (day, inc) => {
          const $inc = Object.fromEntries(Object.entries(inc).filter(([, v]) => typeof v === 'number' && v !== 0));
          await dailyCol.updateOne({ _id: day }, { ...(Object.keys($inc).length ? { $inc } : {}), $set: { updatedAt: new Date(), cap: settings.dailyCredits } }, { upsert: true });
        },
      },
      accountCredits: async () => {
        const info = await fetchScrapeDoAccountInfo();
        return info && Number.isFinite(info.remainingMonthlyRequest) ? info.remainingMonthlyRequest : null;
      },
      now: () => new Date(),
      shouldStop: () => interrupted || stopFileExists(POPULAR_REFRESH_STOP_FILE),
    }, settings);
    await mapping.flush();
    const spent = Number((await dailyCol.findOne({ _id: uaeDay(new Date()) }))?.credits ?? 0);
    console.log(`[popular] pass ended (${result.end}): ${result.picked} picked, ${result.refreshed} refreshed, ${result.failed} failed; ${result.credits} credits, ${spent}/${settings.dailyCredits} today`);
    return 0;
  } finally {
    releaseLock(POPULAR_REFRESH_LOCK_FILE);
    clearStopSignal(POPULAR_REFRESH_STOP_FILE);
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then(async code => { await closeMongo().catch(() => {}); process.exit(code); })
    .catch(async e => { console.error(`[popular] ${e?.message ?? e}`); await closeMongo().catch(() => {}); process.exit(1); });
}
