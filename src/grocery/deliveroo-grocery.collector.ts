import { fetchHTMLViaUnlocker } from '../services/brightdata.service';
import { fetchGroceryPageViaScrapeDo, scrapeDoEnabledFor } from '../services/scrapedo-transport';
import { loadRefreshTracker, noRefreshTracker, type RefreshTracker } from './grocery-refresh';

import { pushGroceryToDatabase } from './db/grocery-push';
import {
  acquireLock,
  releaseLock,
  clearStopSignal,
  shouldStop as stopFileSet,
  DELIVEROO_LOCK_FILE,
  DELIVEROO_STOP_FILE,
} from '../utils/stop-signal';
import { BundledProduct } from '../parsers/types';
import { forEachLimit } from '../utils/for-each-limit';
import { deliverooCategoryIds, parseDeliverooGrocery } from './deliveroo-grocery.parser';
import { itemToBundle } from './talabat-grocery.collector';
import {
  DELIVEROO_CRAWL_DEFAULTS,
  DELIVEROO_PILOT_STORES,
  DELIVEROO_RETAILER_ID,
  DELIVEROO_RETAILER_NAME,
  resolveDeliverooStores,
  type DeliverooStore,
} from './deliveroo-grocery.config';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Deliveroo.ae defaults an un-prefixed path (e.g. /menu/...) to Arabic by geo; the English catalogue
// lives under an /en/ path prefix (verified: /en/menu/... returns language:"en" with identical SKUs
// and prices). Force English by ensuring the path's first segment is "en" — rewrite "ar"→"en" or
// prepend "en" when absent. Query string (geohash/day/time) is preserved.
export function ensureEnglish(url: string): string {
  try {
    const u = new URL(url);
    const seg = u.pathname.split('/').filter(Boolean);
    if (seg[0] === 'en') {
      // already English — leave as-is
    } else if (seg[0] === 'ar') {
      seg[0] = 'en';
    } else {
      seg.unshift('en');
    }
    u.pathname = `/${seg.join('/')}`;
    return u.toString();
  } catch {
    return url;
  }
}

const asStore = (s: string | DeliverooStore): DeliverooStore =>
  typeof s === 'string' ? { url: s, retailerId: DELIVEROO_RETAILER_ID, retailerName: DELIVEROO_RETAILER_NAME } : s;

/** Refresh-state unit of a store. Not "store:" or "aisles:": those were marked done with only part of the aisles read. */
export const deliverooUnit = (url: string) => `menu:${url}`;

function aisleUrl(storeUrl: string, categoryId: string): string {
  const u = new URL(storeUrl);
  u.searchParams.set('category_id', categoryId);
  return u.toString();
}

export interface DeliverooCollectOptions {
  /** Most products to collect */
  max?: number;
  /** Most page requests (default DELIVEROO_MAX_REQUESTS) */
  maxRequests?: number;
  /** Checked before each page; returning true stops the crawl */
  shouldStop?: () => boolean;
  fetchHtml?: (url: string) => Promise<string>;
  logger?: Pick<Console, 'log' | 'warn'>;
  now?: Date;
  /** Stores refreshed within GROCERY_FRESH_HOURS are skipped */
  refresh?: RefreshTracker;
}

export interface DeliverooCollectResult {
  bundles: BundledProduct[];
  storesFetched: number;
  requests: number;
  itemsSeen: number;
  warnings: string[];
}

/**
 * Crawl a set of Deliveroo grocery stores → BundledProducts tagged "Groceries": the menu page gives the aisles, then
 * each aisle is read (1 credit per page, server-rendered __NEXT_DATA__). Dedupes by SKU.
 */
export async function collectDeliverooGrocery(
  stores: Array<string | DeliverooStore> = DELIVEROO_PILOT_STORES,
  opts: DeliverooCollectOptions = {},
): Promise<DeliverooCollectResult> {
  const max = opts.max ?? Infinity;
  const maxRequests = opts.maxRequests ?? DELIVEROO_CRAWL_DEFAULTS.maxRequests;
  const fetchHtml = opts.fetchHtml ?? (scrapeDoEnabledFor('deliveroo') ? fetchGroceryPageViaScrapeDo : fetchHTMLViaUnlocker);
  const logger = opts.logger ?? console;
  const observedAt = (opts.now ?? new Date()).toISOString();

  const refresh = opts.refresh ?? noRefreshTracker('deliveroo');
  const bundles: BundledProduct[] = [];
  const warnings: string[] = [];
  const seenSku = new Set<string>();
  let storesFetched = 0;
  let itemsSeen = 0;

  let requests = 0;

  for (const store of stores.map(asStore)) {
    if (bundles.length >= max || requests >= maxRequests || opts.shouldStop?.()) break;
    const url = ensureEnglish(store.url);
    if (refresh.isFresh(deliverooUnit(url))) continue;
    let complete = true;
    let errored = false; // a page could not be read (not cap/stop): wait before trying the store again
    const readPage = async (pageUrl: string): Promise<string | null> => {
      if (requests >= maxRequests || opts.shouldStop?.()) { complete = false; return null; }
      requests++;
      try {
        return await fetchHtml(pageUrl);
      } catch (e: any) {
        complete = false;
        errored = true;
        warnings.push(`fetch failed for ${pageUrl}: ${e?.message ?? e}`);
        logger.warn(`[deliveroo] fetch failed: ${pageUrl} — ${e?.message ?? e}`);
        return null;
      } finally {
        if (DELIVEROO_CRAWL_DEFAULTS.requestDelayMs > 0) await sleep(DELIVEROO_CRAWL_DEFAULTS.requestDelayMs);
      }
    };

    const front = await readPage(url);
    if (front === null) { if (errored) refresh.failed(deliverooUnit(url)); continue; }
    storesFetched++;
    const first = parseDeliverooGrocery(front, url);
    warnings.push(...first.warnings.map(w => `${url}: ${w}`));
    const items = [...first.items];
    const aisles = deliverooCategoryIds(front);
    await forEachLimit(aisles, DELIVEROO_CRAWL_DEFAULTS.concurrency, async id => {
      const pageUrl = aisleUrl(url, id);
      const html = await readPage(pageUrl);
      if (html !== null) {
        const parsed = parseDeliverooGrocery(html, pageUrl);
        if (!parsed.items.length) warnings.push(`${pageUrl}: no items`);
        items.push(...parsed.items);
      }
      return true;
    });
    itemsSeen += items.length;

    const before = bundles.length;
    for (const item of items) {
      if (bundles.length >= max) { complete = false; break; }
      if (item.sku) {
        if (seenSku.has(item.sku)) continue;
        seenSku.add(item.sku);
      }
      const bundle = itemToBundle(item, {
        subCategory: 'Groceries',
        tags: ['grocery', 'groceries', 'deliveroo'],
        retailerId: store.retailerId,
        retailerName: store.retailerName,
        // The store menu is the page to open (items have no page of their own); the per-item URL stays the identity
        sourceUrl: url,
        linkUrl: url,
        observedAt,
      });
      if (bundle) bundles.push(bundle);
    }
    if (items.length && complete) refresh.done(deliverooUnit(url));
    else if (errored || !items.length) refresh.failed(deliverooUnit(url));
    logger.log(`[deliveroo] ${store.retailerName}: ${aisles.length} aisles, ${bundles.length - before} products (${url})`);
  }

  return { bundles, storesFetched, requests, itemsSeen, warnings };
}

export interface DeliverooRunOptions {
  dryRun?: boolean;
  max?: number;
  storeUrls?: Array<string | DeliverooStore>;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

export interface DeliverooRunResult {
  storesFetched: number;
  itemsSeen: number;
  productsPushed: number;
  bundles: number;
  warnings: string[];
}

/**
 * Server entry point for the Deliveroo grocery pilot: acquires the shared lock (so it never races
 * the Talabat crawl or the e-commerce cron), crawls the pilot stores, optionally pushes, releases.
 * Returns null if another pipeline holds the lock. Dry-run by default.
 */
export async function runDeliverooGroceryJob(opts: DeliverooRunOptions = {}): Promise<DeliverooRunResult | null> {
  const logger = opts.logger ?? console;
  const dryRun = opts.dryRun ?? true;
  // Platform-scoped lock: runs concurrently with the Talabat crawl / e-commerce pipeline (which hold
  // the global lock), but still blocks a second simultaneous Deliveroo run.
  if (!acquireLock('grocery', DELIVEROO_LOCK_FILE)) {
    logger.warn('[deliveroo] another Deliveroo run holds the lock — not starting.');
    return null;
  }
  clearStopSignal(DELIVEROO_STOP_FILE);
  try {
    const refresh = dryRun ? undefined : await loadRefreshTracker('deliveroo');
    const total: DeliverooRunResult = { storesFetched: 0, itemsSeen: 0, productsPushed: 0, bundles: 0, warnings: [] };
    const max = opts.max ?? Infinity;
    const stopped = () => stopFileSet(DELIVEROO_STOP_FILE);
    let requests = 0;
    // Saved store by store, so products appear early and a crash loses one store at most
    for (const store of opts.storeUrls ?? resolveDeliverooStores()) {
      if (stopped() || total.bundles >= max) break;
      const part = await collectDeliverooGrocery([store], {
        max: max - total.bundles, maxRequests: DELIVEROO_CRAWL_DEFAULTS.maxRequests - requests, logger, refresh, shouldStop: stopped,
      });
      requests += part.requests;
      total.storesFetched += part.storesFetched;
      total.itemsSeen += part.itemsSeen;
      total.bundles += part.bundles.length;
      total.warnings.push(...part.warnings);
      if (!part.bundles.length) continue;
      if (dryRun) {
        logger.log(`[deliveroo] DRY RUN — ${part.bundles.length} products NOT pushed`);
        for (const b of part.bundles.slice(0, 3)) logger.log(`   • ${b.name} — ${b.retailers[0]?.currency} ${b.retailers[0]?.price}`);
        continue;
      }
      const res: any = await pushGroceryToDatabase(part.bundles);
      total.productsPushed += (res.mongoInserted ?? 0) + (res.mongoUpdated ?? 0);
      logger.log(`[deliveroo] pushed: ${res.mongoInserted ?? 0} new, ${res.mongoUpdated ?? 0} updated`);
      await refresh?.save();
    }
    if (refresh?.skipped) logger.log(`[deliveroo] skipped ${refresh.skipped} store(s) refreshed within ${refresh.hours} h`);
    logger.log(`[deliveroo] ${total.storesFetched} stores, ${requests} pages, ${total.itemsSeen} items → ${total.bundles} bundles, dryRun=${dryRun}`);
    for (const w of total.warnings.slice(0, 20)) logger.warn(`[deliveroo] warn: ${w}`);
    return total;
  } finally {
    releaseLock(DELIVEROO_LOCK_FILE);
    clearStopSignal(DELIVEROO_STOP_FILE);
  }
}
