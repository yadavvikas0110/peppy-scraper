import { fetchHTMLViaUnlocker } from '../services/brightdata.service';
import { fetchListingViaScrapeDo, scrapeDoEnabledFor } from '../services/scrapedo-transport';
import { pushGroceryToDatabase } from './db/grocery-push';
import { acquireLock, releaseLock, clearStopSignal, shouldStop as stopFileSet } from '../utils/stop-signal';
import { loadRefreshTracker, noRefreshTracker, type RefreshTracker } from './grocery-refresh';

import { BundledProduct } from '../parsers/types';
import { forEachLimit } from '../utils/for-each-limit';
import { itemToBundle } from './talabat-grocery.collector';
import { parseCarrefourNow } from './carrefour-now.parser';
import {
  CarrefourNowCategory,
  resolveCarrefourNowCategories,
  carrefourNowCategoryUrl,
  carrefourNowProductUrl,
  CARREFOUR_NOW_CRAWL_DEFAULTS,
  CARREFOUR_NOW_RETAILER_ID,
  CARREFOUR_NOW_RETAILER_NAME,
  CARREFOUR_NOW_LOCK_FILE,
  CARREFOUR_NOW_STOP_FILE,
} from './carrefour-now.config';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Default transport: Scrape.do with the existing `carrefour` profile (plain → residential UAE) when
 * SCRAPE_DO_SITES enables carrefour, else Bright Data Unlocker. Pages after the first may legitimately
 * be empty (past the end), so they are accepted as a complete empty listing instead of escalating.
 */
function defaultFetchHtml(): (url: string) => Promise<string> {
  if (scrapeDoEnabledFor('carrefour')) {
    return (url: string) => {
      const page = Number(new URL(url).searchParams.get('currentPage') || 0);
      return fetchListingViaScrapeDo(url, undefined, { allowEmpty: page > 0 });
    };
  }
  return fetchHTMLViaUnlocker;
}

export interface CarrefourNowCollectOptions {
  /** Max listing-page requests this run (budget cap). */
  max?: number;
  categories?: CarrefourNowCategory[];
  /** Categories read at once (default CARREFOUR_NOW_CONCURRENCY, 14) */
  concurrency?: number;
  /** Max pages per category (safety cap; default CARREFOUR_NOW_MAX_PAGES or 100). */
  maxPagesPerCategory?: number;
  /** Injectable fetcher (tests pass a stub; production uses Scrape.do / Bright Data). */
  fetchHtml?: (url: string) => Promise<string>;
  logger?: Pick<Console, 'log' | 'warn'>;
  now?: Date;
  /** Polite delay between requests (ms). Defaults to CARREFOUR_NOW_CRAWL_DEFAULTS.requestDelayMs. */
  requestDelayMs?: number;
  /** Checked between pages; returning true stops the crawl (run job wires the stop file). */
  shouldStop?: () => boolean;
  /** Categories refreshed within GROCERY_FRESH_HOURS are skipped */
  refresh?: RefreshTracker;
}

export interface CarrefourNowCollectResult {
  bundles: BundledProduct[];
  pagesFetched: number;
  itemsSeen: number;
  warnings: string[];
}

/**
 * Walk each Carrefour category listing page by page (one request ≈ 60 products, all card data inline),
 * map products to BundledProducts tagged "Groceries", dedupe by product id across categories. A
 * category ends when a page has no products, the reported totalPages is reached, or the per-category
 * page cap is hit. The whole run stops at `max` page requests.
 */
export async function collectCarrefourNow(opts: CarrefourNowCollectOptions = {}): Promise<CarrefourNowCollectResult> {
  const max = opts.max ?? CARREFOUR_NOW_CRAWL_DEFAULTS.maxRequests;
  const maxPages = opts.maxPagesPerCategory ?? CARREFOUR_NOW_CRAWL_DEFAULTS.maxPagesPerCategory;
  const categories = opts.categories ?? resolveCarrefourNowCategories();
  const fetchHtml = opts.fetchHtml ?? defaultFetchHtml();
  const logger = opts.logger ?? console;
  const concurrency = opts.concurrency ?? CARREFOUR_NOW_CRAWL_DEFAULTS.concurrency;
  const delay = opts.requestDelayMs ?? CARREFOUR_NOW_CRAWL_DEFAULTS.requestDelayMs;
  const observedAt = (opts.now ?? new Date()).toISOString();
  const refresh = opts.refresh ?? noRefreshTracker('carrefour-now');

  const bundles: BundledProduct[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  let pagesFetched = 0;
  let requests = 0;
  let itemsSeen = 0;

  // Categories are read several at a time (pages of one category in order) but mapped in category order: the first
  // category that lists a product decides its subcategory
  type Page = { page: number; parsed: ReturnType<typeof parseCarrefourNow> };
  const due = categories.filter(cat => !refresh.isFresh(`cat:${cat.code}`));
  const pagesOf = new Map<string, Page[]>(due.map(cat => [cat.code, []]));
  const finishedCats = new Set<string>(); // reached the category's end (empty page, last page or page cap), not cut short
  let stopped = false;
  await forEachLimit(due, concurrency, async cat => {
    for (let page = 0; page < maxPages; page++) {
      if (requests >= max) return false;
      if (stopped || opts.shouldStop?.()) {
        if (!stopped) warnings.push('stop signal — crawl ended early');
        stopped = true;
        return false;
      }
      const url = carrefourNowCategoryUrl(cat.code, page);
      let html: string;
      requests++;
      try {
        html = await fetchHtml(url);
        pagesFetched++;
      } catch (e: any) {
        warnings.push(`fetch failed for ${cat.code} p${page}: ${e?.message ?? e}`);
        logger.warn(`[carrefour-now] fetch failed: ${url} — ${e?.message ?? e}`);
        return true; // next category; a failed page usually means the rest would fail too
      }
      const parsed = parseCarrefourNow(html, url);
      itemsSeen += parsed.items.length;
      if (parsed.items.length > 0 || page === 0) warnings.push(...parsed.warnings.map(w => `${cat.code} p${page}: ${w}`));
      if (parsed.items.length === 0) {
        if (page > 0) finishedCats.add(cat.code);
        return true; // empty page → end of this category
      }
      pagesOf.get(cat.code)!.push({ page, parsed });
      logger.log(`[carrefour-now] ${cat.code} p${page}${parsed.totalPages ? `/${parsed.totalPages}` : ''} → ${parsed.items.length} items (${requests}/${max} requests)`);
      if ((parsed.totalPages !== null && page + 1 >= parsed.totalPages) || page + 1 >= maxPages) { finishedCats.add(cat.code); return true; }
      if (delay > 0) await sleep(delay);
    }
    return true;
  });

  for (const cat of due) {
    for (const { parsed } of pagesOf.get(cat.code)!) {
      for (const item of parsed.items) {
        if (seen.has(item.id!)) continue;
        seen.add(item.id!);
        const bundle = itemToBundle(item, {
          subCategory: cat.subCategory,
          tags: ['grocery', 'groceries', 'carrefour-now'],
          retailerId: CARREFOUR_NOW_RETAILER_ID,
          retailerName: CARREFOUR_NOW_RETAILER_NAME,
          sourceUrl: carrefourNowProductUrl(item.productUrl, item.id!), // ends in /p/<id> → itemUrl keeps it
          observedAt,
        });
        if (bundle) bundles.push(bundle);
      }
    }
    if (finishedCats.has(cat.code)) refresh.done(`cat:${cat.code}`);
  }

  return { bundles, pagesFetched, itemsSeen, warnings };
}

export interface CarrefourNowRunOptions {
  dryRun?: boolean;
  max?: number;
  categories?: CarrefourNowCategory[];
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
  /** Refresh-after-N-hours state (default: loaded from the database for write runs) */
  refresh?: RefreshTracker;
  /** Test seams. */
  fetchHtml?: (url: string) => Promise<string>;
  push?: (bundles: BundledProduct[]) => Promise<any>;
  requestDelayMs?: number;
}

export interface CarrefourNowRunResult {
  pagesFetched: number;
  itemsSeen: number;
  productsPushed: number;
  bundles: number;
  warnings: string[];
}

/**
 * Server entry point for the Carrefour Now grocery crawl. Own lock + stop file, so it runs
 * concurrently with the other grocery platforms; only a second Carrefour Now run is blocked.
 * Dry-run by default. Returns null when the lock is held.
 */
export async function runCarrefourNowJob(opts: CarrefourNowRunOptions = {}): Promise<CarrefourNowRunResult | null> {
  const logger = opts.logger ?? console;
  const dryRun = opts.dryRun ?? true;
  if (!acquireLock('grocery', CARREFOUR_NOW_LOCK_FILE)) {
    logger.warn('[carrefour-now] another Carrefour Now run holds the lock — not starting.');
    return null;
  }
  clearStopSignal(CARREFOUR_NOW_STOP_FILE);
  try {
    const refresh = opts.refresh ?? (dryRun ? undefined : await loadRefreshTracker('carrefour-now'));
    const { bundles, pagesFetched, itemsSeen, warnings } = await collectCarrefourNow({
      refresh,
      max: opts.max,
      categories: opts.categories,
      fetchHtml: opts.fetchHtml,
      requestDelayMs: opts.requestDelayMs,
      shouldStop: () => stopFileSet(CARREFOUR_NOW_STOP_FILE),
      logger,
    });
    if (refresh?.skipped) logger.log(`[carrefour-now] skipped ${refresh.skipped} categor(ies) refreshed within ${refresh.hours} h`);
    logger.log(`[carrefour-now] ${pagesFetched} pages, ${itemsSeen} items → ${bundles.length} bundles, dryRun=${dryRun}`);
    for (const w of warnings.slice(0, 20)) logger.warn(`[carrefour-now] warn: ${w}`);

    let productsPushed = 0;
    // A stop ends the crawl early but what was already collected is still saved (credits were spent on it)
    if (!dryRun && bundles.length) {
      const res: any = await (opts.push ?? pushGroceryToDatabase)(bundles);
      productsPushed = (res?.mongoInserted ?? 0) + (res?.mongoUpdated ?? 0);
      logger.log(`[carrefour-now] pushed: ${res?.mongoInserted ?? 0} new, ${res?.mongoUpdated ?? 0} updated`);
      await refresh?.save();
    } else if (dryRun) {
      logger.log(`[carrefour-now] DRY RUN — ${bundles.length} products NOT pushed`);
      for (const b of bundles.slice(0, 10)) logger.log(`   • ${b.name} — ${b.retailers[0]?.currency} ${b.retailers[0]?.price}`);
    }
    return { pagesFetched, itemsSeen, productsPushed, bundles: bundles.length, warnings };
  } finally {
    releaseLock(CARREFOUR_NOW_LOCK_FILE);
    clearStopSignal(CARREFOUR_NOW_STOP_FILE);
  }
}
