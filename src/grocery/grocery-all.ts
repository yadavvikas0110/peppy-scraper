import { runGroceryCrawlJob } from './grocery-crawl';
import { runNoonMinutesJob } from './noon-minutes.collector';
import { runDeliverooGroceryJob } from './deliveroo-grocery.collector';
import { resolveDeliverooStores } from './deliveroo-grocery.config';
import { resolveNoonCategories } from './noon-minutes.config';
import { resolveDubaiAreas } from './talabat-grocery.config';
import { DELIVEROO_STOP_FILE, NOON_STOP_FILE, requestStop, STOP_FILE } from '../utils/stop-signal';
import { withJobLock } from '../shared/crawl/page-fetcher';
import { runCarrefourNowJob } from './carrefour-now.collector';
import { CARREFOUR_NOW_STOP_FILE, resolveCarrefourNowCategories } from './carrefour-now.config';
import { KIBSONS } from './kibsons.platform';
import { runListingJob } from './listing-grocery.collector';
import type { ListingPlatform } from './listing-grocery.types';
import { LULU } from './lulu.platform';
import { SPINNEYS_SWIFT } from './spinneys-swift.platform';
import { GroceryObsOptions, GroceryObsSummary, GroceryPlatform, withGroceryObs } from './grocery-obs';
import type { ScrapeObsTrigger } from '../observability/scrape-obs.collections';

export interface AllGroceryOptions {
  /** When false, products are written to grocery_products. Defaults to true (read-only). */
  dryRun?: boolean;
  /** Only these platforms (keys of GROCERY_JOBS); default all */
  platforms?: string[];
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
  /**
   * Record each platform as a Scrape Monitoring run (subsystem 'grocery'), so the admin shows what
   * the 24/7 loop scraped. Passes that fetched nothing are not kept. Off for dry runs by default.
   */
  recordObs?: boolean;
  obsTrigger?: ScrapeObsTrigger;
  /** Injectable for tests */
  obs?: Pick<GroceryObsOptions<GroceryJobResult>, 'recorder'>;
}

/** Most warnings kept per platform run (a listing crawl can warn once per page). */
const MAX_OBS_MESSAGES = 50;

/** Monitoring summary of any platform's result: each job reports a slightly different shape. */
export function summarizeGroceryJob(r: GroceryJobResult): GroceryObsSummary {
  const x = r as GroceryJobResult & { itemsSeen?: number; warnings?: unknown; errors?: unknown; stopped?: boolean };
  const strings = (v: unknown) => (Array.isArray(v) ? v.map(String).slice(0, MAX_OBS_MESSAGES) : []);
  return {
    itemsSeen: x.itemsSeen ?? x.productsPushed ?? 0,
    productsPushed: x.productsPushed ?? 0,
    warnings: strings(x.warnings),
    errors: strings(x.errors),
    stopped: x.stopped === true,
  };
}

export interface GroceryJobResult { productsPushed?: number; requests?: number; pagesFetched?: number; storesFetched?: number }

/** Whether a platform fetched anything this pass (false when everything was still fresh). */
export const didWork = (r: GroceryJobResult | null): boolean => !!r && ((r.requests ?? 0) + (r.pagesFetched ?? 0) + (r.storesFetched ?? 0) > 0);

/**
 * One grocery platform: its run function (takes its own lock, collects, pushes to grocery_products unless dryRun) and
 * the stop file it watches. Adding a platform = one entry here.
 */
export interface GroceryJob {
  key: string;
  label: string;
  stopFile: string;
  describe?: () => string;
  run: (o: { dryRun: boolean; logger: Pick<Console, 'log' | 'warn' | 'error'> }) => Promise<GroceryJobResult | null>;
}

/** Shops read from their listing or product pages by the shared collector */
export const LISTING_PLATFORMS: ListingPlatform[] = [LULU, KIBSONS, SPINNEYS_SWIFT];

export const GROCERY_JOBS: GroceryJob[] = [
  {
    key: 'talabat', label: 'Talabat Mart', stopFile: STOP_FILE,
    describe: () => `${resolveDubaiAreas().length} Dubai area(s) → auto-discover all stores`,
    run: o => runGroceryCrawlJob(o),
  },
  {
    key: 'noon-minutes', label: 'noon Minutes', stopFile: NOON_STOP_FILE,
    describe: () => `${resolveNoonCategories().length} categories`,
    run: o => runNoonMinutesJob(o),
  },
  {
    key: 'deliveroo', label: 'Deliveroo Hop', stopFile: DELIVEROO_STOP_FILE,
    describe: () => `${resolveDeliverooStores().length} store URL(s)`,
    run: o => runDeliverooGroceryJob({ ...o, storeUrls: resolveDeliverooStores() }),
  },
  {
    key: 'carrefour-now', label: 'Carrefour Now', stopFile: CARREFOUR_NOW_STOP_FILE,
    describe: () => `${resolveCarrefourNowCategories().length} categories (~10 credits per listing page of ~60 products)`,
    run: o => runCarrefourNowJob({ ...o, categories: resolveCarrefourNowCategories() }),
  },
  ...LISTING_PLATFORMS.map((p): GroceryJob => ({
    key: p.key, label: p.retailerName, stopFile: p.stopFile,
    describe: () => p.loadCategories ? 'product pages from its sitemap, 1 credit each' : `${p.categories.length} categories`,
    run: o => runListingJob(p, o),
  })),
];

/** One run of a platform across all servers, when the shared crawl limits are on. Its own lock file only knows this server. */
export const onceAcrossServers = <T>(key: string, stopFile: string, run: () => Promise<T | null>): Promise<T | null> =>
  withJobLock('grocery', [key], () => requestStop(stopFile), run);

export const GROCERY_JOB_KEYS = () => GROCERY_JOBS.map(j => j.key);

export interface AllGrocerySummary {
  results: Record<string, GroceryJobResult | null>;
  totalPushed: number;
  /** At least one platform fetched pages (false: everything refreshed within GROCERY_FRESH_HOURS) */
  anyWork: boolean;
}

/**
 * Run the grocery platforms CONCURRENTLY (all of GROCERY_JOBS, or `platforms`). Each job takes its own process lock,
 * so a second run of the same platform is excluded, and is fault-isolated (Promise.allSettled): one platform failing
 * never aborts the others. Budget caps per platform: GROCERY_MAX_REQUESTS / NOON_MAX_REQUESTS / DELIVEROO_MAX_REQUESTS …
 * Dry-run by default; pass dryRun:false (CLI --push) to write to grocery_products.
 */
export async function runAllGroceryJobs(opts: AllGroceryOptions = {}): Promise<AllGrocerySummary> {
  const dryRun = opts.dryRun ?? true;
  const logger = opts.logger ?? console;
  const wanted = opts.platforms?.length ? opts.platforms : GROCERY_JOB_KEYS();
  const unknown = wanted.filter(k => !GROCERY_JOBS.some(j => j.key === k));
  if (unknown.length) throw new Error(`Unknown grocery platform(s): ${unknown.join(', ')} (known: ${GROCERY_JOB_KEYS().join(', ')})`);
  const jobs = GROCERY_JOBS.filter(j => wanted.includes(j.key));

  logger.log(
    `[grocery-all] launching ${jobs.map(j => j.label).join(' + ')} in PARALLEL — dryRun=${dryRun}\n` +
      jobs.map(j => `  • ${j.label.padEnd(14)}: ${j.describe?.() ?? ''}`).join('\n'),
  );

  const record = opts.recordObs ?? false;
  const runJob = (j: GroceryJob) => {
    const run = () => onceAcrossServers(j.key, j.stopFile, () => j.run({ dryRun, logger }));
    if (!record) return run();
    return withGroceryObs(j.key as GroceryPlatform, run, summarizeGroceryJob, {
      trigger: opts.obsTrigger ?? 'manual',
      recorder: opts.obs?.recorder,
      // Keep only passes that did something: skipped (platform locked) or all-fresh passes are dropped.
      discardIf: r => r === null || (!didWork(r) && summarizeGroceryJob(r).errors.length === 0),
    });
  };
  const settled = await Promise.allSettled(jobs.map(runJob));
  const results: Record<string, GroceryJobResult | null> = {};
  settled.forEach((r, i) => {
    const job = jobs[i];
    if (r.status === 'fulfilled') results[job.key] = r.value ?? null;
    else {
      logger.error(`[grocery-all] ${job.key} job threw: ${(r.reason as any)?.stack ?? r.reason}`);
      results[job.key] = null;
    }
  });
  const totalPushed = Object.values(results).reduce((s, r) => s + (r?.productsPushed ?? 0), 0);
  logger.log(
    `[grocery-all] DONE — pushed=${totalPushed} (` +
      jobs.map(j => `${j.key}=${results[j.key] ? results[j.key]!.productsPushed ?? 0 : 'skipped/failed'}`).join(', ') + ')',
  );
  const anyWork = Object.values(results).some(didWork);
  if (!anyWork) logger.log('[grocery-all] nothing due — every platform was refreshed within GROCERY_FRESH_HOURS');
  return { results, totalPushed, anyWork };
}
