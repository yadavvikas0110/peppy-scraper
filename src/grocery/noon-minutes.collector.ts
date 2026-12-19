import { fetchHTMLViaBrowser } from '../services/brightdata.service';
import { fetchGroceryPageViaScrapeDo, scrapeDoEnabledFor } from '../services/scrapedo-transport';
import { pushGroceryToDatabase } from './db/grocery-push';
import { loadRefreshTracker, noRefreshTracker, type RefreshTracker } from './grocery-refresh';

import {
  acquireLock,
  releaseLock,
  clearStopSignal,
  shouldStop as stopFileSet,
  NOON_LOCK_FILE,
  NOON_STOP_FILE,
} from '../utils/stop-signal';
import { BundledProduct } from '../parsers/types';
import { forEachLimit } from '../utils/for-each-limit';
import { parseNoonMinutes } from './noon-minutes.parser';
import { itemToBundle } from './talabat-grocery.collector';
import type { TalabatGroceryItem } from './talabat-grocery.types';
import {
  NoonCategory,
  resolveNoonCategories,
  noonCategoryUrl,
  NOON_CRAWL_DEFAULTS,
  NOON_MINUTES_ORIGIN,
  NOON_MINUTES_RETAILER_ID,
  NOON_MINUTES_RETAILER_NAME,
  NOON_MINUTES_EXIT_COUNTRY,
  NOON_PRODUCT_READY_SELECTOR,
} from './noon-minutes.config';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Clean per-product noon URL — the real product page, used as the offer's productUrl. */
function noonProductUrl(item: TalabatGroceryItem): string {
  return `${NOON_MINUTES_ORIGIN}/uae-en/now-product/${encodeURIComponent(item.sku || item.slug || '')}/`;
}

export interface NoonCollectOptions {
  max?: number;
  categories?: NoonCategory[];
  /** Injectable fetcher (tests pass a stub; production renders via Bright Data Scraping Browser). */
  fetchHtml?: (url: string) => Promise<string>;
  logger?: Pick<Console, 'log' | 'warn'>;
  now?: Date;
  /** Checked before each page; returning true stops the crawl */
  shouldStop?: () => boolean;
  /** Categories refreshed within GROCERY_FRESH_HOURS are skipped */
  refresh?: RefreshTracker;
}

export interface NoonCollectResult {
  bundles: BundledProduct[];
  pagesFetched: number;
  itemsSeen: number;
  warnings: string[];
}

/**
 * Render each noon Minutes category page (Bright Data Scraping Browser, UAE exit so a Dubai store
 * resolves) and map the products to BundledProducts tagged "Groceries". Dedupes by SKU across
 * categories. One browser render per category (budget-capped by `max`).
 */
export async function collectNoonMinutes(opts: NoonCollectOptions = {}): Promise<NoonCollectResult> {
  const max = opts.max ?? NOON_CRAWL_DEFAULTS.maxRequests;
  const categories = opts.categories ?? resolveNoonCategories();
  const fetchHtml =
    opts.fetchHtml ??
    (scrapeDoEnabledFor('noon-minutes') ? fetchGroceryPageViaScrapeDo : undefined) ??
    ((url: string) =>
      fetchHTMLViaBrowser(url, NOON_PRODUCT_READY_SELECTOR, NOON_CRAWL_DEFAULTS.renderWaitMs, NOON_MINUTES_EXIT_COUNTRY));
  const logger = opts.logger ?? console;
  const observedAt = (opts.now ?? new Date()).toISOString();
  const refresh = opts.refresh ?? noRefreshTracker('noon-minutes');

  const bundles: BundledProduct[] = [];
  const warnings: string[] = [];
  const seenSku = new Set<string>();
  let pagesFetched = 0;
  let itemsSeen = 0;

  // Pages are fetched several at a time but mapped in category order: the first category that lists a product decides
  // its subcategory
  const due = categories.filter(cat => !refresh.isFresh(`cat:${cat.slug}`)).slice(0, max);
  const pages = new Map<string, string>();
  await forEachLimit(due, NOON_CRAWL_DEFAULTS.concurrency, async cat => {
    if (opts.shouldStop?.()) return false;
    try {
      pages.set(cat.slug, await fetchHtml(noonCategoryUrl(cat.slug)));
      pagesFetched++;
    } catch (e: any) {
      warnings.push(`fetch failed for ${cat.slug}: ${e?.message ?? e}`);
      logger.warn(`[noon] render failed: ${cat.slug} — ${e?.message ?? e}`);
    }
    if (NOON_CRAWL_DEFAULTS.requestDelayMs > 0) await sleep(NOON_CRAWL_DEFAULTS.requestDelayMs);
    return true;
  });

  for (const cat of due) {
    const html = pages.get(cat.slug);
    if (html === undefined) continue;
    const url = noonCategoryUrl(cat.slug);
    const parsed = parseNoonMinutes(html, url);
    warnings.push(...parsed.warnings.map(w => `${cat.slug}: ${w}`));
    itemsSeen += parsed.items.length;

    let added = 0;
    for (const item of parsed.items) {
      if (item.sku) {
        if (seenSku.has(item.sku)) continue;
        seenSku.add(item.sku);
      }
      const bundle = itemToBundle(item, {
        subCategory: cat.subCategory,
        tags: ['grocery', 'groceries', 'noon-minutes'],
        retailerId: NOON_MINUTES_RETAILER_ID,
        retailerName: NOON_MINUTES_RETAILER_NAME,
        sourceUrl: noonProductUrl(item), // real per-product URL (itemUrl is idempotent on it)
        observedAt,
      });
      if (bundle) { bundles.push(bundle); added++; }
    }
    if (parsed.items.length) refresh.done(`cat:${cat.slug}`);
    logger.log(`[noon] ${cat.slug} → ${parsed.items.length} items, +${added} new (${bundles.length} total, ${pagesFetched}/${max} renders)`);
  }

  return { bundles, pagesFetched, itemsSeen, warnings };
}

export interface NoonRunOptions {
  dryRun?: boolean;
  max?: number;
  categories?: NoonCategory[];
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

export interface NoonRunResult {
  pagesFetched: number;
  itemsSeen: number;
  productsPushed: number;
  bundles: number;
  warnings: string[];
}

/**
 * Server entry point for the noon Minutes grocery crawl. Uses a noon-specific lock so it runs
 * concurrently with Talabat/Deliveroo; only a second noon run is blocked. Dry-run by default.
 */
export async function runNoonMinutesJob(opts: NoonRunOptions = {}): Promise<NoonRunResult | null> {
  const logger = opts.logger ?? console;
  const dryRun = opts.dryRun ?? true;
  if (!acquireLock('grocery', NOON_LOCK_FILE)) {
    logger.warn('[noon] another noon run holds the lock — not starting.');
    return null;
  }
  clearStopSignal(NOON_STOP_FILE);
  try {
    const refresh = dryRun ? undefined : await loadRefreshTracker('noon-minutes');
    const { bundles, pagesFetched, itemsSeen, warnings } = await collectNoonMinutes({
      max: opts.max,
      categories: opts.categories,
      logger,
      refresh,
      shouldStop: () => stopFileSet(NOON_STOP_FILE),
    });
    if (refresh?.skipped) logger.log(`[noon] skipped ${refresh.skipped} categor(ies) refreshed within ${refresh.hours} h`);
    logger.log(`[noon] ${pagesFetched} categories, ${itemsSeen} items → ${bundles.length} bundles, dryRun=${dryRun}`);
    for (const w of warnings.slice(0, 20)) logger.warn(`[noon] warn: ${w}`);

    let productsPushed = 0;
    if (!dryRun && bundles.length) {
      const res: any = await pushGroceryToDatabase(bundles);
      productsPushed = (res.mongoInserted ?? 0) + (res.mongoUpdated ?? 0);
      logger.log(`[noon] pushed: ${res.mongoInserted ?? 0} new, ${res.mongoUpdated ?? 0} updated`);
      await refresh?.save(); // categories count as refreshed only once their products are saved
    } else if (dryRun) {
      logger.log(`[noon] DRY RUN — ${bundles.length} products NOT pushed`);
      for (const b of bundles.slice(0, 10)) logger.log(`   • ${b.name} — ${b.retailers[0]?.currency} ${b.retailers[0]?.price}`);
    }
    return { pagesFetched, itemsSeen, productsPushed, bundles: bundles.length, warnings };
  } finally {
    releaseLock(NOON_LOCK_FILE);
    clearStopSignal(NOON_STOP_FILE);
  }
}
