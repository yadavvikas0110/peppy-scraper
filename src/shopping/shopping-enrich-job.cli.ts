/**
 * Background product-page enrichment (see shopping-enrich-job.ts). One pass per run; the 24/7 loop
 * (POST /api/shopping/enrich/auto/start) runs passes back to back.
 *
 *   node --env-file=.env dist/src/shopping/shopping-enrich-job.cli.js                       # one pass
 *   node --env-file=.env dist/src/shopping/shopping-enrich-job.cli.js --daily-credits 20000 # cap override
 *   node --env-file=.env dist/src/shopping/shopping-enrich-job.cli.js --preview             # next products, no scraping
 *   node --env-file=.env dist/src/shopping/shopping-enrich-job.cli.js --status              # today's numbers, backlog
 *
 * Exit codes: 0 pass finished (time limit or stopped) · 4 idle (daily cap reached, account below the floor, or nothing
 * due — the loop waits AUTO_LOOP_IDLE_MINUTES) · 3 Scrape.do account problem · 2 another run holds the lock · 1 error.
 *
 * Env: SHOPPING_ENRICH_DAILY_CREDITS (50000), SHOPPING_ENRICH_MIN_ACCOUNT_CREDITS (50000), SHOPPING_ENRICH_JOB_CONCURRENCY
 * (16), SHOPPING_ENRICH_PASS_MINUTES (60), SHOPPING_ENRICH_CATEGORIES, SHOPPING_ENRICH_MERGE (true),
 * SHOPPING_ENRICH_MAX_ATTEMPTS (3).
 */
import { assertSafeWriteTarget, closeMongo, getMongoDb } from '../shared/db/mongo';
import { acquireLock, clearStopSignal, releaseLock, shouldStop as stopFileExists, SHOPPING_ENRICH_LOCK_FILE, SHOPPING_ENRICH_STOP_FILE } from '../utils/stop-signal';
import {
  dueFilter, ENRICH_DAILY_COLLECTION, ENRICH_INDEX, ENRICH_INDEX_NAME, enrichJobSettings, PRODUCT_MERGES_COLLECTION,
  runEnrichPass, uaeDay, PassEnd,
} from './shopping-enrich-job';

export const EXIT_FOR_END: Record<PassEnd, number> = {
  time_limit: 0, stopped: 0, daily_cap: 4, account_floor: 4, nothing_due: 4, account_error: 3,
};

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(argv: string[]): Promise<number> {
  const daily = flagValue(argv, '--daily-credits');
  if (daily !== undefined && !/^\d+$/.test(daily)) throw new Error('--daily-credits must be a whole number');
  const settings = enrichJobSettings(process.env, daily !== undefined ? { dailyCredits: Number(daily) } : {});
  const db = await getMongoDb();
  const products = db.collection('products_clean') as any;
  const dailyCol = db.collection(ENRICH_DAILY_COLLECTION) as any;
  const mergesCol = db.collection(PRODUCT_MERGES_COLLECTION) as any;
  const now = new Date();

  if (argv.includes('--status')) {
    const today = await dailyCol.findOne({ _id: uaeDay(now) });
    const hasIndex = (await products.indexes()).some((i: any) => i.name === ENRICH_INDEX_NAME);
    const backlog = hasIndex
      ? await products.countDocuments({ 'retailers.detailLevel': 'listing' }, { hint: ENRICH_INDEX_NAME, maxTimeMS: 120_000 }).catch(() => null)
      : null;
    console.log(`[enrich-job] today (${uaeDay(now)}): ${JSON.stringify(today ?? {})}`);
    console.log(`[enrich-job] daily cap ${settings.dailyCredits} credits; account floor ${settings.minAccountCredits}`);
    console.log(`[enrich-job] products still from search cards only: ${backlog ?? 'unknown (index not built yet — it is built on the first pass)'}`);
    console.log(`[enrich-job] price-comparison merges so far: ${await mergesCol.estimatedDocumentCount()}`);
    return 0;
  }

  if (argv.includes('--preview')) {
    for (const c of [...settings.categories, '*']) {
      const docs = await products.find(c === '*' ? dueFilter(now) : { ...dueFilter(now), category: c }, { limit: 10, projection: { name: 1, category: 1, 'retailers.retailerId': 1 } }).toArray();
      if (!docs.length) continue;
      console.log(`[enrich-job] next up (${c === '*' ? 'any category' : c}):`);
      for (const d of docs) console.log(`  ${d._id}  ${(d.retailers ?? []).map((r: any) => r.retailerId).join('+')}  ${String(d.name).slice(0, 90)}`);
      break;
    }
    return 0;
  }

  assertSafeWriteTarget();
  if (settings.dailyCredits === 0) { console.log('[enrich-job] SHOPPING_ENRICH_DAILY_CREDITS is 0 — nothing to do'); return 4; }
  if (!acquireLock('shopping-enrich', SHOPPING_ENRICH_LOCK_FILE)) { console.warn('[enrich-job] another run holds the lock'); return 2; }
  clearStopSignal(SHOPPING_ENRICH_STOP_FILE);
  let interrupted = false;
  const onSignal = () => { interrupted = true; console.log('[enrich-job] stopping after the products in flight…'); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    // Backlog index (built once; a product leaves it when its page is read) and merge-log lookups
    await products.createIndex(ENRICH_INDEX.key, ENRICH_INDEX.options).catch((e: any) => console.warn(`[enrich-job] backlog index: ${e.message}`));
    await mergesCol.createIndex({ into: 1 }).catch(() => {});
    await mergesCol.createIndex({ at: -1 }).catch(() => {});

    const { defaultBulkScrapeDeps } = await import('../services/playwright.service');
    const { scrapeDoUsage } = await import('../services/scrapedo-transport');
    const { scrapeDoImageUsage } = await import('../services/scrapedo-images');
    const { fetchScrapeDoAccountInfo } = await import('../dining/bulk/bulk.credits');
    const { createMongoImageMap, createS3Rehoster, rehostBundleImages } = await import('../services/shopping-images');
    const { createMappingThrottle, toMongoProduct, writeProducts, OFFER_IDENTITY_COLLECTION } = await import('../cron/push-pipeline');
    const { isOwnS3Url } = await import('../utils/s3.util');

    const rehoster = createS3Rehoster();
    const imageMap = createMongoImageMap(db);
    const mapping = createMappingThrottle();
    // The job only ever updates the product it picked: an insert would mean the page did not match the stored listing
    const noInsert = {
      find: (f: object, o?: object) => products.find(f, o),
      updateOne: (f: object, u: object) => products.updateOne(f, u),
      bulkWrite: (ops: any[], o?: object) => products.bulkWrite(ops, o),
      insertMany: async () => ({ insertedCount: 0 }),
      namespace: products.namespace,
      client: products.client,
      dbName: products.dbName,
      collectionName: products.collectionName,
    };

    // Holds only merges in progress, so it stays tiny; finds the ones a crash interrupted
    await mergesCol.createIndex({ state: 1, at: 1 }, { partialFilterExpression: { state: 'started' } }).catch(() => {});

    console.log(`[enrich-job] pass: cap ${settings.dailyCredits} credits/day, ${settings.concurrency} at once, ` +
      `${settings.passMinutes} min, merge ${settings.merge ? 'on' : 'off'}, categories first: ${settings.categories.join(', ')}`);
    const result = await runEnrichPass({
      products,
      scrapeProduct: url => defaultBulkScrapeDeps.scrapeProduct(url),
      rehost: bundles => rehostBundleImages(bundles, rehoster, imageMap),
      async push(bundles) {
        const docs = bundles.map(toMongoProduct).filter((p): p is NonNullable<typeof p> => p !== null);
        if (!docs.length) return { updated: 0, errors: ['page had no usable offer'] };
        const r = await writeProducts(noInsert as any, docs, new Date(), { isOwnImage: isOwnS3Url, preferPageGallery: true, lastSeenRefreshMs: 0 });
        void mapping.request();
        return { updated: r.updated, errors: r.conflicts ? [`${r.conflicts} write conflict(s)`] : [] };
      },
      merge: {
        products: {
          findOne: f => products.findOne(f),
          updateOne: (f, u) => products.updateOne(f, u),
          deleteOne: f => products.deleteOne(f),
          insertOne: d => products.insertOne(d),
        },
        merges: {
          insertOne: d => mergesCol.insertOne(d),
          updateOne: (f, u) => mergesCol.updateOne(f, u),
          deleteOne: f => mergesCol.deleteOne(f),
          find: f => mergesCol.find(f),
        },
        claims: { updateMany: (f, u) => db.collection(OFFER_IDENTITY_COLLECTION).updateMany(f, u) },
        images: {
          isOwn: isOwnS3Url,
          // The other retailer's product may still hold retailer URLs (Carrefour's CDN cannot even be shown as is)
          async rehost(urls) {
            try { for (const [source, url] of await imageMap.lookup(urls)) rehoster.seed(source, url); } catch { /* upload instead */ }
            const before = new Set(rehoster.mapping.keys());
            const out = new Map<string, string>();
            await Promise.all(urls.map(async u => { const own = await rehoster.rehost(u); if (own) out.set(u, own); }));
            const fresh = [...rehoster.mapping.entries()].filter(([source]) => !before.has(source));
            if (fresh.length) await imageMap.save(fresh).catch(() => {});
            return out;
          },
        },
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
      shouldStop: () => interrupted || stopFileExists(SHOPPING_ENRICH_STOP_FILE),
    }, settings);
    await mapping.flush();
    console.log(`[enrich-job] pass ended (${result.end}): ${result.picked} picked, ${result.enriched} enriched, ` +
      `${result.merged} merged for price comparison, ${result.notFound} removed listings, ${result.failed} failed; ` +
      `${result.credits} credits this pass, ${result.spentToday}/${settings.dailyCredits} today`);
    return EXIT_FOR_END[result.end];
  } finally {
    releaseLock(SHOPPING_ENRICH_LOCK_FILE);
    clearStopSignal(SHOPPING_ENRICH_STOP_FILE);
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then(async code => { await closeMongo().catch(() => {}); process.exit(code); })
    .catch(async e => { console.error(`[enrich-job] ${e?.message ?? e}`); await closeMongo().catch(() => {}); process.exit(1); });
}
