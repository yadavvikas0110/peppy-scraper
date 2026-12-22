import * as path from 'path';
import { assertSafeWriteTarget, closeMongo, getMongoConfig, getMongoDb } from '../../shared/db/mongo';
import { createScrapeDoClient } from '../../shared/scrapedo/scrapedo.client';
import { acquireLock, clearStopSignal, releaseLock, shouldStop as stopFileExists } from '../../utils/stop-signal';
import { createDefaultDiningScrapeContext } from '../dining.context';
import { DINING_PLATFORMS, type DiningPlatform } from '../dining.types';
import { ensureImportQueueIndexes, getImportQueueCollection } from './bulk.collections';
import { linkBatch } from './bulk.link';
import { runBulkImport } from './bulk.run';
import { Semaphore } from '../../utils/semaphore';
import { MAX_LISTING_PAGES, areaComplete, areasForPass, loadAreas, markListed, readCursor, recentlyListedAreas, runArea, runAreas, writeCursor } from './dining-auto';

/*
 * One pass of automatic dining import (see dining-auto.ts). Started by the 24/7 API (POST /api/dining/auto/start) or by hand:
 *
 *   node dist/src/dining/bulk/dining-auto.cli.js                         # next areas of config/dining-areas.json
 *   node dist/src/dining/bulk/dining-auto.cli.js --areas business-bay --per-platform 10
 *
 * Options (env defaults in brackets):
 *   --areas a,b            only these area keys
 *   --areas-per-pass N     [DINING_AUTO_AREAS_PER_PASS, 3]
 *   --area-concurrency N   areas scraped at once [DINING_AUTO_AREA_CONCURRENCY, 10]
 *   --listing-hours N      skip an area whose listing was read within N hours (1 h if pages failed) [DINING_AUTO_LISTING_FRESH_HOURS, 6; 0 = never skip]
 *   --per-platform N       new restaurants per platform per area [DINING_AUTO_PER_PLATFORM, 30]
 *   --pages N              most listing pages per platform when the area does not say (max 1000); stops at the last page [DINING_AUTO_PAGES, 2]
 *   --max-credits N        Scrape.do credits per area for menu imports [DINING_AUTO_MAX_CREDITS_PER_AREA, 400]
 *   --concurrency N        restaurants imported at once, all areas together [DINING_AUTO_CONCURRENCY, 5]
 *   --platforms a,b        only these platforms
 *   --refresh-hours N      re-import stored restaurants whose menu is older than N hours [DINING_REFRESH_HOURS, 168; 0 = never]
 *   --refresh-per-platform N  at most N refreshes per platform per area [DINING_AUTO_REFRESH_PER_PLATFORM, 30; DINING_NEW_ONLY=true → 0]
 *
 * Writes to the database in .env (prod needs CONFIRM_PRODUCTION_DB=yes). Stop: the stop file (API stop) or Ctrl+C.
 */

export const DINING_AUTO_LOCK_FILE = path.join(process.cwd(), 'output', 'dining-auto.lock');
export const DINING_AUTO_STOP_FILE = path.join(process.cwd(), 'output', 'stop.dining-auto.signal');

export interface DiningAutoArgs {
  areas?: string[];
  areasPerPass: number;
  areaConcurrency: number;
  listingHours: number;
  perPlatform: number;
  pages: number;
  maxCredits: number;
  concurrency: number;
  platforms?: DiningPlatform[];
  refreshHours: number;
  refreshPerPlatform: number;
}

export function parseDiningAutoArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): DiningAutoArgs {
  const int = (name: string, v: string | undefined, min: number, max: number) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer ${min}–${max} (got "${v}")`);
    return n;
  };
  const fromEnv = (name: string, fallback: number, min: number, max: number) => (env[name]?.trim() ? int(name, env[name], min, max) : fallback);
  const list = (v: string | undefined) => (v ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const args: DiningAutoArgs = {
    areasPerPass: fromEnv('DINING_AUTO_AREAS_PER_PASS', 3, 1, 500),
    areaConcurrency: fromEnv('DINING_AUTO_AREA_CONCURRENCY', 10, 1, 50),
    listingHours: fromEnv('DINING_AUTO_LISTING_FRESH_HOURS', 6, 0, 24 * 30),
    perPlatform: fromEnv('DINING_AUTO_PER_PLATFORM', 30, 1, 500),
    pages: fromEnv('DINING_AUTO_PAGES', 2, 1, MAX_LISTING_PAGES),
    maxCredits: fromEnv('DINING_AUTO_MAX_CREDITS_PER_AREA', 400, 1, 100000),
    concurrency: fromEnv('DINING_AUTO_CONCURRENCY', 5, 1, 600),
    refreshHours: fromEnv('DINING_REFRESH_HOURS', 168, 0, 24 * 30),
    // DINING_NEW_ONLY=true: import new restaurants only, no menu refreshes
    refreshPerPlatform: /^(1|true|yes|on)$/i.test(env.DINING_NEW_ONLY?.trim() ?? '') ? 0 : fromEnv('DINING_AUTO_REFRESH_PER_PLATFORM', 30, 0, 500),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    switch (a) {
      case '--areas': args.areas = list(val()); break;
      case '--areas-per-pass': args.areasPerPass = int(a, val(), 1, 500); break;
      case '--area-concurrency': args.areaConcurrency = int(a, val(), 1, 50); break;
      case '--listing-hours': args.listingHours = int(a, val(), 0, 24 * 30); break;
      case '--per-platform': args.perPlatform = int(a, val(), 1, 500); break;
      case '--pages': args.pages = int(a, val(), 1, MAX_LISTING_PAGES); break;
      case '--max-credits': args.maxCredits = int(a, val(), 1, 100000); break;
      case '--concurrency': args.concurrency = int(a, val(), 1, 600); break;
      case '--refresh-hours': args.refreshHours = int(a, val(), 0, 24 * 30); break;
      case '--refresh-per-platform': args.refreshPerPlatform = int(a, val(), 0, 500); break;
      case '--platforms': {
        const p = list(val());
        const bad = p.filter(x => !(DINING_PLATFORMS as readonly string[]).includes(x));
        if (bad.length) throw new Error(`Unknown platform(s): ${bad.join(', ')} (known: ${DINING_PLATFORMS.join(', ')})`);
        args.platforms = p as DiningPlatform[];
        break;
      }
      default: throw new Error(`Unknown option ${a}`);
    }
  }
  return args;
}

const dubaiDay = (d = new Date()) => new Date(d.getTime() + 4 * 3600 * 1000).toISOString().slice(0, 10);

async function main(): Promise<number> {
  const args = parseDiningAutoArgs(process.argv.slice(2));
  assertSafeWriteTarget();
  const areas = loadAreas();
  if (!acquireLock('dining-auto', DINING_AUTO_LOCK_FILE)) { console.warn('[dining-auto] another dining-auto run holds the lock'); return 2; }
  clearStopSignal(DINING_AUTO_STOP_FILE);
  let interrupted = 0;
  const onSignal = () => {
    interrupted++;
    console.warn('[dining-auto] stop requested — finishing the restaurants in flight, then linking what was imported');
    if (interrupted > 1) { releaseLock(DINING_AUTO_LOCK_FILE); process.exit(130); }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const shouldStop = () => interrupted > 0 || stopFileExists(DINING_AUTO_STOP_FILE);

  try {
    const { dbName } = getMongoConfig();
    const db = await getMongoDb();
    await ensureImportQueueIndexes(db);
    const queue = getImportQueueCollection(db);
    const explicit = !!args.areas?.length;
    const cursor = explicit ? 0 : await readCursor(db);
    // Every area in rotation order from the cursor; the pass works until `areasPerPass` areas had something to do
    // (new restaurants or menus due for a refresh) or every area was checked once.
    const { picked: order } = areasForPass(areas, cursor, explicit ? args.areas!.length : areas.length, args.areas);
    const target = explicit ? order.length : args.areasPerPass;
    console.log(`[dining-auto] database "${dbName}" — up to ${target} area(s) with work this pass, starting at ${order[0]?.key ?? '—'}`);
    if (!order.length) return 1;

    const scrapeDo = createScrapeDoClient();
    const importClient = createScrapeDoClient({ env: { ...process.env, SCRAPE_DO_CONCURRENCY: String(Math.min(200, args.concurrency)) } });
    const day = dubaiDay();
    // One batch per area and pass, so linking covers only what this pass imported
    const passId = new Date().toISOString().slice(11, 19).replace(/:/g, '');
    const recent = explicit ? new Set<string>() : await recentlyListedAreas(db, args.listingHours);
    const due = order.filter(a => !recent.has(a.key));
    if (recent.size) console.log(`[dining-auto] ${order.length - due.length} area(s) skipped: listing already read within ${args.listingHours} h`);
    // Shared by all areas: restaurants in flight, batch picking and linking (two branches of one restaurant found in
    // different areas must see each other's group, so batches are linked one after another)
    const importSlots = new Semaphore(args.concurrency);
    const selectLock = new Semaphore(1);
    const linkLock = new Semaphore(1);
    const activeBatches = new Set<string>();
    const pass = await runAreas(due, {
      concurrency: args.areaConcurrency,
      target,
      shouldStop,
      run: async (area, onScrapeDone) => {
        const res = await runArea(area, {
          db, queue, shouldStop, selectLock, activeBatches, onScrapeDone,
          fetchHtml: (url, options) => scrapeDo.fetchHtml(url, options),
          runImport: async batch => runBulkImport(
            { queue, slots: importSlots, scrapeContext: { ...createDefaultDiningScrapeContext(), scrapeDo: importClient, afterScrape: undefined, trigger: 'queue' as const } },
            {
              batchId: batch, concurrency: args.concurrency, maxCredits: args.maxCredits, reserveCredits: 50,
              // With many restaurants in flight a short site hiccup fails several in a row
              maxConsecutiveFailures: Math.max(5, Math.ceil(args.concurrency / 10)),
            },
          ),
          link: batch => linkLock.wrap(() => linkBatch(db, batch)),
        }, { batchId: `auto-${day}-${area.key}-${passId}`, perPlatform: args.perPlatform, defaultPages: args.pages, platforms: args.platforms, refreshHours: args.refreshHours, refreshPerPlatform: args.refreshPerPlatform });
        await db.collection('dining_auto_runs').insertOne({ ...res, day, finishedAt: new Date() });
        if (!args.platforms?.length && areaComplete(res)) await markListed(db, area.key, new Date(), res.pagesFailed);
        return res;
      },
    });
    const { results, active } = pass;
    const hardStop = /QUOTA|AUTH|CONFIG|RESERVE/.test(pass.stopped ?? '');
    // Move the cursor past the areas that were fully handled (skipped ones in between count as handled)
    const firstOpen = due[pass.handled];
    const visited = firstOpen ? order.indexOf(firstOpen) : order.length;
    if (!explicit) await writeCursor(db, (cursor + visited) % Math.max(1, areas.filter(a => a.enabled !== false).length));
    const t = results.reduce((s, r) => ({ imported: s.imported + r.imported, refreshed: s.refreshed + (r.refreshQueued ?? 0), credits: s.credits + r.creditsUsed, linked2: s.linked2 + r.groupsWithTwoPlatforms }), { imported: 0, refreshed: 0, credits: 0, linked2: 0 });
    console.log(`[dining-auto] pass done: ${results.length} area(s) checked, ${active} with work — ${t.imported} restaurants imported (${t.refreshed} of them queued as menu refreshes), ${t.linked2} group(s) on 2+ platforms, ${t.credits} credits${hardStop ? ' — stopped by Scrape.do limits' : ''}`);
    if (shouldStop()) return 3;
    // 4 = every area checked and none had new restaurants or menus due (the 24/7 loop waits AUTO_LOOP_IDLE_MINUTES)
    return active === 0 && visited === order.length ? 4 : 0;
  } finally {
    releaseLock(DINING_AUTO_LOCK_FILE);
    clearStopSignal(DINING_AUTO_STOP_FILE);
    await closeMongo().catch(() => {});
  }
}

if (require.main === module) {
  main().then(code => process.exit(code), e => {
    console.error(`[dining-auto] ${e?.message ?? e}`);
    closeMongo().catch(() => {}).finally(() => process.exit(1));
  });
}
