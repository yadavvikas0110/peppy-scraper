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
  /** SKUs already collected this run (shared when a run is saved in parts) */
  seenSku?: Set<string>;
}

/** Refresh-state unit of a category. Not "cat:": that one was marked done when only the first page had been read. */
export const noonUnit = (slug: string) => `pages:${slug}`;

export interface NoonCollectResult {
  bundles: BundledProduct[];
  pagesFetched: number;
  itemsSeen: number;
  warnings: string[];
}

/**
 * Read every page of each noon Minutes category (UAE exit so a Dubai store resolves) and map the products to
 * BundledProducts tagged "Groceries". Dedupes by SKU across categories. `max` caps the page requests.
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
  const seenSku = opts.seenSku ?? new Set<string>();
  let pagesFetched = 0;
  let itemsSeen = 0;

  // Pages are fetched several at a time but mapped in category order: the first category that lists a product decides
  // its subcategory
  const due = categories.filter(cat => !refresh.isFresh(noonUnit(cat.slug)));
  const pages = new Map<string, TalabatGroceryItem[][]>(due.map(cat => [cat.slug, []]));
  const failed = new Set<string>(); // a page is missing (error, request cap, stop): read again next pass
  const errored = new Set<string>(); // a page could not be read (not cap/stop): wait before trying again
  let requests = 0;

  const readPage = async (slug: string, page: number): Promise<number> => {
    if (requests >= max || opts.shouldStop?.()) { failed.add(slug); return 0; }
    requests++;
    const url = noonCategoryUrl(slug, page);
    try {
      const parsed = parseNoonMinutes(await fetchHtml(url), url);
      pagesFetched++;
      pages.get(slug)![page - 1] = parsed.items;
      warnings.push(...parsed.warnings.map(w => `${slug} p${page}: ${w}`));
      if (!parsed.items.length) { failed.add(slug); errored.add(slug); }
      return parsed.pageCount ?? 1;
    } catch (e: any) {
      failed.add(slug);
      errored.add(slug);
      warnings.push(`fetch failed for ${slug} p${page}: ${e?.message ?? e}`);
      logger.warn(`[noon] fetch failed: ${slug} p${page} — ${e?.message ?? e}`);
      return 0;
    } finally {
      if (NOON_CRAWL_DEFAULTS.requestDelayMs > 0) await sleep(NOON_CRAWL_DEFAULTS.requestDelayMs);
    }
  };

  // First pages tell how many pages each category has; the rest are then read together
  const rest: Array<{ slug: string; page: number }> = [];
  await forEachLimit(due, NOON_CRAWL_DEFAULTS.concurrency, async cat => {
    const count = Math.min(await readPage(cat.slug, 1), NOON_CRAWL_DEFAULTS.maxPagesPerCategory);
    for (let page = 2; page <= count; page++) rest.push({ slug: cat.slug, page });
    return true;
  });
  await forEachLimit(rest, NOON_CRAWL_DEFAULTS.concurrency, async r => { await readPage(r.slug, r.page); return true; });

  for (const cat of due) {
    if (errored.has(cat.slug)) refresh.failed(noonUnit(cat.slug));
    const read = pages.get(cat.slug)!.filter(Boolean);
    if (!read.length) continue;
    const items = read.flat();
    itemsSeen += items.length;

    let added = 0;
    for (const item of items) {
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
    if (!failed.has(cat.slug)) refresh.done(noonUnit(cat.slug));
    logger.log(`[noon] ${cat.slug} → ${read.length} page(s), ${items.length} items, +${added} new (${bundles.length} total)`);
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
    const all = opts.categories ?? resolveNoonCategories();
    const max = opts.max ?? NOON_CRAWL_DEFAULTS.maxRequests;
    const total: NoonRunResult = { pagesFetched: 0, itemsSeen: 0, productsPushed: 0, bundles: 0, warnings: [] };
    const seenSku = new Set<string>();
    const stopped = () => stopFileSet(NOON_STOP_FILE);
    // Collected and saved a few categories at a time, so products appear early and a crash loses little
    for (let i = 0; i < all.length && !stopped() && total.pagesFetched < max; i += NOON_CRAWL_DEFAULTS.categoriesPerSave) {
      const part = await collectNoonMinutes({
        max: max - total.pagesFetched,
        categories: all.slice(i, i + NOON_CRAWL_DEFAULTS.categoriesPerSave),
        logger, refresh, seenSku, shouldStop: stopped,
      });
      total.pagesFetched += part.pagesFetched;
      total.itemsSeen += part.itemsSeen;
      total.bundles += part.bundles.length;
      total.warnings.push(...part.warnings);
      if (!part.bundles.length) continue;
      if (dryRun) {
        logger.log(`[noon] DRY RUN — ${part.bundles.length} products NOT pushed`);
        for (const b of part.bundles.slice(0, 3)) logger.log(`   • ${b.name} — ${b.retailers[0]?.currency} ${b.retailers[0]?.price}`);
        continue;
      }
      const res: any = await pushGroceryToDatabase(part.bundles);
      total.productsPushed += (res.mongoInserted ?? 0) + (res.mongoUpdated ?? 0);
      logger.log(`[noon] pushed: ${res.mongoInserted ?? 0} new, ${res.mongoUpdated ?? 0} updated`);
      await refresh?.save(); // categories count as refreshed only once their products are saved
    }
    if (refresh?.skipped) logger.log(`[noon] skipped ${refresh.skipped} categor(ies) refreshed within ${refresh.hours} h`);
    logger.log(`[noon] ${total.pagesFetched} pages, ${total.itemsSeen} items → ${total.bundles} bundles, dryRun=${dryRun}`);
    for (const w of total.warnings.slice(0, 20)) logger.warn(`[noon] warn: ${w}`);
    return total;
  } finally {
    releaseLock(NOON_LOCK_FILE);
    clearStopSignal(NOON_STOP_FILE);
  }
}
