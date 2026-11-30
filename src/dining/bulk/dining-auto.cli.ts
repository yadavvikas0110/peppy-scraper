import * as path from 'path';
import { assertSafeWriteTarget, closeMongo, getMongoConfig, getMongoDb } from '../../shared/db/mongo';
import { createScrapeDoClient } from '../../shared/scrapedo/scrapedo.client';
import { acquireLock, clearStopSignal, releaseLock, shouldStop as stopFileExists } from '../../utils/stop-signal';
import { createDefaultDiningScrapeContext } from '../dining.context';
import { DINING_PLATFORMS, type DiningPlatform } from '../dining.types';
import { ensureImportQueueIndexes, getImportQueueCollection } from './bulk.collections';
import { linkBatch } from './bulk.link';
import { runBulkImport } from './bulk.run';
import { areasForPass, loadAreas, readCursor, runArea, writeCursor, type AreaResult } from './dining-auto';

/*
 * One pass of automatic dining import (see dining-auto.ts). Started by the 24/7 API (POST /api/dining/auto/start) or by hand:
 *
 *   node dist/src/dining/bulk/dining-auto.cli.js                         # next areas of config/dining-areas.json
 *   node dist/src/dining/bulk/dining-auto.cli.js --areas business-bay --per-platform 10
 *
 * Options (env defaults in brackets):
 *   --areas a,b            only these area keys
 *   --areas-per-pass N     [DINING_AUTO_AREAS_PER_PASS, 3]
 *   --per-platform N       new restaurants per platform per area [DINING_AUTO_PER_PLATFORM, 30]
 *   --pages N              listing pages per platform when the area does not say [DINING_AUTO_PAGES, 2]
 *   --max-credits N        Scrape.do credits per area for menu imports [DINING_AUTO_MAX_CREDITS_PER_AREA, 400]
 *   --concurrency N        restaurants imported at once [DINING_AUTO_CONCURRENCY, 5]
 *   --platforms a,b        only these platforms
 *
 * Writes to the database in .env (prod needs CONFIRM_PRODUCTION_DB=yes). Stop: the stop file (API stop) or Ctrl+C.
 */

export const DINING_AUTO_LOCK_FILE = path.join(process.cwd(), 'output', 'dining-auto.lock');
export const DINING_AUTO_STOP_FILE = path.join(process.cwd(), 'output', 'stop.dining-auto.signal');

export interface DiningAutoArgs {
  areas?: string[];
  areasPerPass: number;
  perPlatform: number;
  pages: number;
  maxCredits: number;
  concurrency: number;
  platforms?: DiningPlatform[];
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
    perPlatform: fromEnv('DINING_AUTO_PER_PLATFORM', 30, 1, 500),
    pages: fromEnv('DINING_AUTO_PAGES', 2, 1, 50),
    maxCredits: fromEnv('DINING_AUTO_MAX_CREDITS_PER_AREA', 400, 1, 100000),
    concurrency: fromEnv('DINING_AUTO_CONCURRENCY', 5, 1, 50),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    switch (a) {
      case '--areas': args.areas = list(val()); break;
      case '--areas-per-pass': args.areasPerPass = int(a, val(), 1, 500); break;
      case '--per-platform': args.perPlatform = int(a, val(), 1, 500); break;
      case '--pages': args.pages = int(a, val(), 1, 50); break;
      case '--max-credits': args.maxCredits = int(a, val(), 1, 100000); break;
      case '--concurrency': args.concurrency = int(a, val(), 1, 50); break;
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
    const cursor = args.areas?.length ? 0 : await readCursor(db);
    const { picked, nextCursor } = areasForPass(areas, cursor, args.areas?.length ? args.areas.length : args.areasPerPass, args.areas);
    console.log(`[dining-auto] database "${dbName}" — ${picked.length} area(s) this pass: ${picked.map(a => a.key).join(', ') || '—'}`);
    if (!picked.length) return 1;

    const scrapeDo = createScrapeDoClient();
    const importClient = createScrapeDoClient({ env: { ...process.env, SCRAPE_DO_CONCURRENCY: String(args.concurrency) } });
    const results: AreaResult[] = [];
    const day = dubaiDay();
    for (const area of picked) {
      if (shouldStop()) break;
      const batchId = `auto-${day}-${area.key}`;
      const res = await runArea(area, {
        db, queue, shouldStop,
        fetchHtml: (url, options) => scrapeDo.fetchHtml(url, options),
        runImport: async batch => runBulkImport(
          { queue, scrapeContext: { ...createDefaultDiningScrapeContext(), scrapeDo: importClient, afterScrape: undefined, trigger: 'queue' as const } },
          { batchId: batch, concurrency: args.concurrency, maxCredits: args.maxCredits, reserveCredits: 50 },
        ),
        link: batch => linkBatch(db, batch),
      }, { batchId, perPlatform: args.perPlatform, defaultPages: args.pages, platforms: args.platforms });
      results.push(res);
      await db.collection('dining_auto_runs').insertOne({ ...res, day, finishedAt: new Date() });
      if (res.stopped && /QUOTA|AUTH|CONFIG|RESERVE/.test(res.stopped)) { console.warn(`[dining-auto] stopping the pass: ${res.stopped}`); break; }
    }
    // Only move the cursor past areas that were fully handled.
    if (!args.areas?.length) {
      const done = results.filter(r => !r.stopped).length;
      await writeCursor(db, done === picked.length ? nextCursor : (cursor + done));
    }
    const t = results.reduce((s, r) => ({ imported: s.imported + r.imported, credits: s.credits + r.creditsUsed, linked2: s.linked2 + r.groupsWithTwoPlatforms }), { imported: 0, credits: 0, linked2: 0 });
    console.log(`[dining-auto] pass done: ${results.length} area(s), ${t.imported} restaurants imported, ${t.linked2} group(s) on 2+ platforms, ${t.credits} credits`);
    return shouldStop() ? 3 : 0;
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
