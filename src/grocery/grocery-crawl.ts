import { fetchHTMLViaUnlocker } from '../services/brightdata.service';
import { loadRefreshTracker, noRefreshTracker, type RefreshTracker } from './grocery-refresh';
import { fetchGroceryPageViaScrapeDo, scrapeDoEnabledFor } from '../services/scrapedo-transport';
import { prepareGroceryImages, pushGroceryToDatabase } from './db/grocery-push';
import { ScrapeDoAccountError, ScrapeDoCircuitOpenError, sharedProfiledFetcher } from '../shared/scrapedo/scrapedo.fetcher';
import { acquireLock, releaseLock, clearStopSignal, shouldStop as stopFileSet } from '../utils/stop-signal';
import { BundledProduct } from '../parsers/types';
import { forEachLimit } from '../utils/for-each-limit';
import { parseAreaStoreRefs, parseStoreSubcategories, parseStoreSubcategoryHrefs, parseTalabatGrocery } from './talabat-grocery.parser';
import { itemToBundle } from './talabat-grocery.collector';
import { findVendorId, parseTalabatApiProducts, parseTalabatCategoryTree, talabatCategoryTreeUrl, talabatProductsUrl, talabatVendorFeedUrl } from './talabat-api';
import {
  DubaiArea,
  GROCERY_CRAWL_DEFAULTS,
  TALABAT_ORIGIN,
  TALABAT_RETAILER_ID,
  TALABAT_RETAILER_NAME,
  resolveDubaiAreas,
} from './talabat-grocery.config';
import type { StoreRef } from './talabat-grocery.types';

export interface GroceryCrawlOptions {
  areas?: DubaiArea[];
  /** Hard cap on Bright Data requests (budget guard). */
  maxRequests?: number;
  /** Limit stores crawled — use a small value (e.g. 1) for a cheap smoke run. */
  maxStores?: number;
  /** Stores crawled at once (default GROCERY_STORE_CONCURRENCY, 8) */
  storeConcurrency?: number;
  /** Subcategories of one store read at once (default GROCERY_SUBCATEGORY_CONCURRENCY, 4) */
  subcategoryConcurrency?: number;
  pushBatchSize?: number;
  /** When true, scrape + map but write nothing to the DB. */
  dryRun?: boolean;
  fetchHtml?: (url: string) => Promise<string>;
  /**
   * Where products come from (default TALABAT_GROCERY_SOURCE, else 'api'; an injected fetchHtml alone means 'html'):
   *   api  — talabat's JSON API (talabat-api.ts); the stores are the ones found by earlier area scans
   *   html — the grocery web pages (no longer served through Scrape.do since Dec 2026)
   */
  source?: 'api' | 'html';
  /** Fetches an API response (JSON text); injectable for tests */
  fetchJson?: (url: string) => Promise<string>;
  /** Writes a batch of products (default: pushGroceryToDatabase); injectable for tests */
  pushProducts?: (batch: BundledProduct[]) => Promise<{ mongoInserted?: number; mongoUpdated?: number }>;
  /** Runs on each batch before it is written, several batches at once (default: re-host the images on S3) */
  prepareProducts?: (batch: BundledProduct[]) => Promise<unknown>;
  /** Wait while Scrape.do pauses the platform, in ms (default 30 s) */
  pauseMs?: number;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
  now?: Date;
  /** Cooperative stop (e.g. from /api/grocery/stop). */
  shouldStop?: () => boolean;
  /** Refresh-after-N-hours state: areas and stores refreshed recently are skipped (src/grocery/grocery-refresh.ts) */
  refresh?: RefreshTracker;
}

export interface GroceryCrawlProgress {
  areasScanned: number;
  storesFound: number;
  storesCrawled: number;
  subcategories: number;
  pagesFetched: number;
  /** Subcategories skipped because an earlier, cut-short pass already finished them */
  subcategoriesResumed: number;
  /** Stores crawled at once after the per-pass budget check (see effectiveStoreConcurrency) */
  storeConcurrency: number;
  /** Product cards seen on listing pages, counting the same product in every store and page it appears on */
  itemsSeen: number;
  /** Distinct products (SKUs) seen this pass */
  uniqueItems: number;
  productsPushed: number;
  requests: number;
  capReached: boolean;
  stopped: boolean;
  errors: string[];
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Anti-runaway safety stop on pages per subcategory (NOT a budget cap): guards against a broken
 * pageCount sending us into an endless pagination loop. Raised high so real deep catalogues are
 * fully covered; override with GROCERY_MAX_SUBCAT_PAGES.
 */
const MAX_SUBCAT_PAGES = process.env.GROCERY_MAX_SUBCAT_PAGES
  ? Number(process.env.GROCERY_MAX_SUBCAT_PAGES)
  : 500;

/** Requests a store needs on average (store page + every subcategory page); used to size store concurrency. */
export const DEFAULT_MIN_REQUESTS_PER_STORE = 300;

/**
 * Stores crawled at once, lowered when the per-pass request cap would otherwise be split so thinly that no store
 * finishes within the pass (e.g. 3,000 requests over 32 stores = ~94 each, while a store needs ~300).
 * Cut-short stores resume where they stopped, so this only avoids leaving many stores half done.
 */
export function effectiveStoreConcurrency(requested: number, maxRequests: number, minPerStore = DEFAULT_MIN_REQUESTS_PER_STORE): number {
  const want = Math.max(1, Math.floor(requested) || 1);
  if (!Number.isFinite(maxRequests) || minPerStore <= 0) return want;
  return Math.max(1, Math.min(want, Math.floor(maxRequests / minPerStore)));
}

/** Passes in which a store's failed subcategories are tried again before the store counts as finished anyway. */
export const MAX_STORE_TRIES = 3;
/** Pauses waited out per request while the platform's circuit breaker is open (20 × 30 s covers the 5-minute pause) */
const MAX_PAUSES = 20;

/** Area listings read at once (pages of one area stay in order) */
const AREA_CONCURRENCY = 10;
/** Product batches waiting to be written before the crawl pauses */
const MAX_PENDING_BATCHES = 6;

/** Stable key of a subcategory listing: its path without the query (?aid=, ?page=). */
export function subcategoryKey(url: string): string {
  try {
    return new URL(url).pathname.split('/').filter(Boolean).slice(4).join('/') || url;
  } catch {
    return url.split('?')[0];
  }
}

/** Finished subcategories saved on a store's refresh state (key → finish time in ms), kept while within the window. */
export function finishedSubcategories(meta: Record<string, unknown> | undefined, within: (atMs: number) => boolean): Map<string, number> {
  const out = new Map<string, number>();
  const raw = meta?.subsDone;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const at = Number(v);
    if (within(at)) out.set(k, at);
  }
  return out;
}

function humanize(slug: string): string {
  return slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).trim() || 'Groceries';
}

function areaUrl(area: DubaiArea, page: number): string {
  const base = `${TALABAT_ORIGIN}/uae/groceries/${area.id}/${area.slug}`;
  return page > 1 ? `${base}?page=${page}` : base;
}

function subcategoryUrl(storeUrl: string, categorySlug: string, subCategorySlug: string, aid: string): string {
  return `${storeUrl}/${categorySlug}/${subCategorySlug}?aid=${aid}`;
}

/** Append a page number to a listing URL (which already carries ?aid=). */
function withPage(url: string, page: number): string {
  if (page <= 1) return url;
  return `${url}${url.includes('?') ? '&' : '?'}page=${page}`;
}

/** category slug = 5th path segment of /<country>/grocery/<id>/<slug>/<cat>/<sub>. */
function categorySlugOf(url: string): string {
  try {
    const seg = new URL(url).pathname.split('/').filter(Boolean); // [country, grocery, id, slug, cat, sub]
    return seg[4] || 'groceries';
  } catch {
    return 'groceries';
  }
}

/**
 * Full Talabat (Dubai) grocery crawl, designed to run on the server:
 *   areas → stores (deduped) → subcategories → paginated product listings → grocery_products.
 * Self-discovering (reads each store's category tree + each listing's pageCount), budget-capped,
 * idempotent (re-runs upsert, so a re-trigger safely resumes/refreshes), and stoppable.
 */
export async function crawlTalabatGrocery(opts: GroceryCrawlOptions = {}): Promise<GroceryCrawlProgress> {
  const d = GROCERY_CRAWL_DEFAULTS;
  const areas = opts.areas ?? resolveDubaiAreas();
  const maxRequests = opts.maxRequests ?? d.maxRequests;
  const maxStores = opts.maxStores ?? Infinity;
  const requestedConcurrency = opts.storeConcurrency ?? d.storeConcurrency;
  const minPerStore = Number(process.env.GROCERY_MIN_REQUESTS_PER_STORE) || DEFAULT_MIN_REQUESTS_PER_STORE;
  const storeConcurrency = effectiveStoreConcurrency(requestedConcurrency, maxRequests, minPerStore);
  const pushBatchSize = opts.pushBatchSize ?? d.pushBatchSize;
  const dryRun = opts.dryRun ?? false;
  const fetchHtml = opts.fetchHtml ?? (scrapeDoEnabledFor('talabat') ? fetchGroceryPageViaScrapeDo : fetchHTMLViaUnlocker);
  const pushProducts = opts.pushProducts ?? pushGroceryToDatabase;
  const prepareProducts = opts.prepareProducts ?? (opts.pushProducts ? async () => {} : prepareGroceryImages);
  const subcategoryConcurrency = Math.max(1, opts.subcategoryConcurrency ?? d.subcategoryConcurrency);
  const logger = opts.logger ?? console;
  const observedAt = (opts.now ?? new Date()).toISOString();
  const shouldStop = opts.shouldStop ?? (() => false);
  const refresh = opts.refresh ?? noRefreshTracker('talabat');
  const envSource = process.env.TALABAT_GROCERY_SOURCE?.trim().toLowerCase();
  const source: 'api' | 'html' = opts.source ?? (opts.fetchHtml && !opts.fetchJson ? 'html' : envSource === 'html' ? 'html' : 'api');
  const fetchJson = opts.fetchJson ?? (async (url: string) =>
    (await sharedProfiledFetcher().fetch(url, { kind: 'listing', isUsable: body => /^\s*[[{]/.test(body) })).html);

  const p: GroceryCrawlProgress = {
    areasScanned: 0, storesFound: 0, storesCrawled: 0, subcategories: 0, pagesFetched: 0, subcategoriesResumed: 0,
    storeConcurrency, itemsSeen: 0, uniqueItems: 0, productsPushed: 0, requests: 0, capReached: false, stopped: false, errors: [],
  };

  if (storeConcurrency < requestedConcurrency) {
    logger.log(`[grocery-crawl] store concurrency ${requestedConcurrency} → ${storeConcurrency}: ${maxRequests} requests per pass leave ~${minPerStore} per store (GROCERY_MIN_REQUESTS_PER_STORE)`);
  }

  const buffer: BundledProduct[] = [];
  const pushedSkus = new Set<string>();

  // While Scrape.do pauses the platform (circuit breaker), wait instead of failing every remaining store in seconds
  const fetchPatiently = async (url: string, fetcher: (url: string) => Promise<string>): Promise<string> => {
    for (let pauses = 0; ; pauses++) {
      try {
        return await fetcher(url);
      } catch (e) {
        if (!(e instanceof ScrapeDoCircuitOpenError) || pauses >= MAX_PAUSES || shouldStop()) throw e;
        await sleep(opts.pauseMs ?? 30_000);
      }
    }
  };

  // fetch wrapper: enforces the budget cap + a polite delay, counts every request.
  const get = async (url: string, fetcher: (url: string) => Promise<string> = fetchHtml): Promise<string | null> => {
    if (p.requests >= maxRequests) { p.capReached = true; return null; }
    if (p.stopped || shouldStop()) { p.stopped = true; return null; }
    p.requests++;
    try {
      const html = await fetchPatiently(url, fetcher);
      if (d.requestDelayMs > 0) await sleep(d.requestDelayMs);
      return html;
    } catch (e: any) {
      // No credits or a bad token: every other request would fail too
      if (e instanceof ScrapeDoAccountError) p.stopped = true;
      p.errors.push(`fetch failed ${url}: ${e?.message ?? e}`);
      logger.warn(`[grocery-crawl] fetch failed: ${url} — ${e?.message ?? e}`);
      return null;
    }
  };

  // Store progress to save once the products buffered before it are written (a subcategory is never recorded as
  // finished while its products are still only in memory)
  const pendingProgress: Array<() => void> = [];
  const saveProgress = async (marks: Array<() => void>) => {
    if (!marks.length) return;
    for (const mark of marks) mark();
    await refresh.save();
  };

  // Writes go one after another (two batches never write the same product at once), but re-hosting the images — the
  // slow part — runs ahead of them for several batches, and crawling continues meanwhile. `MAX_PENDING_BATCHES` waiting
  // batches hold the crawl back, so products do not pile up in memory when the database is slower than the site.
  let writeChain: Promise<void> = Promise.resolve();
  let pendingBatches = 0;

  const enqueue = (): Promise<void> => {
    const batch = buffer.splice(0, buffer.length);
    const marks = pendingProgress.splice(0);
    if (!batch.length && !marks.length) return writeChain;
    pendingBatches++;
    const prepared = batch.length && !dryRun ? prepareProducts(batch) : Promise.resolve();
    // Handled in the write below; this only keeps Node from reporting it as unhandled before its turn comes
    prepared.catch(() => {});
    writeChain = writeChain.then(async () => {
      try {
        if (batch.length && dryRun) { logger.log(`[grocery-crawl] DRY RUN — would push ${batch.length} products`); return; }
        if (batch.length) {
          await prepared;
          const res: any = await pushProducts(batch);
          p.productsPushed += (res.mongoInserted ?? 0) + (res.mongoUpdated ?? 0);
          logger.log(`[grocery-crawl] pushed batch: ${res.mongoInserted ?? 0} new, ${res.mongoUpdated ?? 0} updated (total ${p.productsPushed})`);
        }
        await saveProgress(marks);
      } catch (e: any) {
        // Not written: those subcategories and stores stay unfinished and are crawled again next pass
        p.errors.push(`push failed: ${e?.message ?? e}`);
        logger.error(`[grocery-crawl] push failed: ${e?.message ?? e}`);
      } finally {
        pendingBatches--;
      }
    });
    return writeChain;
  };

  /** Hands over a full buffer; waits only when too many batches are already waiting to be written */
  const flushIfFull = async (): Promise<void> => {
    if (buffer.length < pushBatchSize) return;
    const written = enqueue();
    if (pendingBatches > MAX_PENDING_BATCHES) await written;
  };

  // ── 1. Enumerate stores across the configured Dubai areas (deduped by branch id) ──
  const stores = new Map<string, StoreRef & { aid: string }>();
  if (source === 'api') {
    // Area pages are not served through Scrape.do any more: every store found by an earlier scan is crawled
    for (const { meta } of refresh.metaFor('store:')) {
      if (typeof meta.branchId === 'string' && !stores.has(meta.branchId)) {
        stores.set(meta.branchId, { branchId: meta.branchId, storeUrl: String(meta.storeUrl), aid: String(meta.aid ?? '') });
      }
    }
    logger.log(`[grocery-crawl] API mode: ${stores.size} store(s) known from earlier area scans`);
  } else await forEachLimit(areas, AREA_CONCURRENCY, async area => {
    if (p.requests >= maxRequests || shouldStop()) return false;
    // Area scanned within the refresh window: reuse the stores found then instead of reading its pages again
    if (refresh.isFresh(`area:${area.id}`)) {
      for (const { meta } of refresh.metaFor('store:')) {
        if (meta.aid === area.id && typeof meta.branchId === 'string' && !stores.has(meta.branchId)) {
          stores.set(meta.branchId, { branchId: meta.branchId, storeUrl: String(meta.storeUrl), aid: area.id });
        }
      }
      p.areasScanned++;
      return true;
    }
    let complete = false;
    for (let page = 1; page <= d.maxAreaPages; page++) {
      const html = await get(areaUrl(area, page));
      if (!html) break;
      const { stores: refs, maxPage } = parseAreaStoreRefs(html, TALABAT_ORIGIN);
      for (const r of refs) {
        if (!stores.has(r.branchId)) stores.set(r.branchId, { ...r, aid: area.id });
        refresh.remember(`store:${r.branchId}`, { branchId: r.branchId, storeUrl: r.storeUrl, aid: area.id });
      }
      if (page >= maxPage || page === d.maxAreaPages) { complete = true; break; }
    }
    if (complete) refresh.done(`area:${area.id}`);
    p.areasScanned++;
    return true;
  });
  await refresh.save();
  p.storesFound = stores.size;
  logger.log(`[grocery-crawl] discovered ${p.storesFound} unique stores across ${p.areasScanned} area(s)`);

  // ── 2. Crawl stores → subcategories → paginated listings, `storeConcurrency` stores at a time ──

  const crawlStore = async (store: StoreRef & { aid: string }): Promise<void> => {
    // The catalogue is location-gated: the store page only renders its category tree with ?aid=.
    const storeHtml = await get(`${store.storeUrl}?aid=${store.aid}`);
    if (!storeHtml) return;
    p.storesCrawled++;

    // Prefer the __NEXT_DATA__ category tree; fall back to subcategory anchors in the page HTML.
    const fromData = parseStoreSubcategories(storeHtml)
      .map(s => subcategoryUrl(store.storeUrl, s.categorySlug, s.subCategorySlug, store.aid));
    const subUrls = fromData.length ? fromData : parseStoreSubcategoryHrefs(storeHtml, TALABAT_ORIGIN);
    logger.log(`[grocery-crawl] store ${store.branchId}: ${subUrls.length} subcategories via ${fromData.length ? 'next-data' : 'anchors'} (${p.requests}/${maxRequests} requests)`);

    // Subcategories an earlier, cut-short pass already finished: skip them and continue where that pass stopped
    const unit = `store:${store.branchId}`;
    const subsDone = finishedSubcategories(refresh.metaOf(unit), at => refresh.withinWindow(at));
    const resumed = subUrls.filter(u => subsDone.has(subcategoryKey(u))).length;
    if (resumed) {
      p.subcategoriesResumed += resumed;
      logger.log(`[grocery-crawl] store ${store.branchId}: resuming — ${resumed}/${subUrls.length} subcategories already done`);
    }

    let cut = false;
    let failed = 0;
    const todo = subUrls.filter(u => !subsDone.has(subcategoryKey(u)));
    await forEachLimit(todo, subcategoryConcurrency, async base => {
      if (p.requests >= maxRequests) { p.capReached = true; cut = true; return false; }
      if (p.stopped || shouldStop()) { p.stopped = true; cut = true; return false; }
      p.subcategories++;
      let complete = true;
      const categorySlug = categorySlugOf(base);
      let page = 1;
      let pageCount = 1;
      do {
        const url = withPage(base, page);
        const html = await get(url);
        if (!html) { complete = false; if (p.capReached || p.stopped) cut = true; else failed++; break; }
        p.pagesFetched++;
        const parsed = parseTalabatGrocery(html, url);
        pageCount = parsed.pageCount || 1;
        p.itemsSeen += parsed.items.length;
        for (const item of parsed.items) {
          if (item.sku && pushedSkus.has(item.sku)) continue;
          if (item.sku) pushedSkus.add(item.sku);
          p.uniqueItems++;
          const bundle = itemToBundle(item, {
            subCategory: humanize(categorySlug),
            tags: ['grocery', 'groceries', categorySlug],
            retailerId: TALABAT_RETAILER_ID,
            retailerName: TALABAT_RETAILER_NAME,
            sourceUrl: url,
            observedAt,
          });
          if (bundle) buffer.push(bundle);
        }
        await flushIfFull();
        page++;
      } while (page <= pageCount && page <= MAX_SUBCAT_PAGES); // anti-runaway stop (not a budget cap)
      // A finished subcategory is kept even when the cap or a stop cut the store short meanwhile
      if (complete) {
        subsDone.set(subcategoryKey(base), Date.now());
        const snapshot = Object.fromEntries(subsDone);
        pendingProgress.push(() => refresh.remember(unit, { branchId: store.branchId, storeUrl: store.storeUrl, aid: store.aid, subsDone: snapshot }));
      }
      return !cut;
    });
    if (cut) return;
    // Every subcategory was tried: the store is finished once its products are written. Failed ones are tried again in
    // the next passes (the finished ones are skipped then), at most MAX_STORE_TRIES times.
    const meta = { branchId: store.branchId, storeUrl: store.storeUrl, aid: store.aid };
    const tries = Number(refresh.metaOf(unit)?.tries ?? 0) + 1;
    if (failed && tries < MAX_STORE_TRIES) {
      logger.warn(`[grocery-crawl] store ${store.branchId}: ${failed} subcategories failed — trying them again next pass`);
      pendingProgress.push(() => refresh.remember(unit, { ...meta, tries }));
    } else {
      pendingProgress.push(() => refresh.done(unit, meta));
    }
    // Written now rather than with the next full batch, so a restart does not lose a finished store
    const written = enqueue();
    if (pendingBatches > MAX_PENDING_BATCHES) await written;
  };

  // The store feed (vendor id) is the one www.talabat.com request left; when it keeps failing, the rest of the pass
  // skips stores without a known vendor id instead of spending minutes per store on a lookup that will fail too.
  const FEED_DOWN_AFTER = 5;
  let feedFailuresInRow = 0;
  let feedDownLogged = false;

  /** API mode: vendor id (kept on the store's state) → category tree → every page of every subcategory */
  const crawlStoreApi = async (store: StoreRef & { aid: string }): Promise<void> => {
    const unit = `store:${store.branchId}`;
    const saved = refresh.metaOf(unit) ?? {};
    const base = { branchId: store.branchId, storeUrl: store.storeUrl, aid: store.aid };
    const tries = Number(saved.tries ?? 0) + 1;
    const giveUpOrRetry = (why: string) => {
      logger.warn(`[grocery-crawl] store ${store.branchId}: ${why}${tries < MAX_STORE_TRIES ? ' — trying again next pass' : ''}`);
      pendingProgress.push(() => (tries < MAX_STORE_TRIES ? refresh.remember(unit, { ...base, tries }) : refresh.done(unit, { ...base, vendorId: saved.vendorId })));
    };

    let vendorId = typeof saved.vendorId === 'string' && saved.vendorId ? saved.vendorId : null;
    if (!vendorId) {
      if (feedFailuresInRow >= FEED_DOWN_AFTER) {
        if (!feedDownLogged) logger.warn(`[grocery-crawl] store feed failed ${feedFailuresInRow}× in a row — stores without a known vendor id wait for a later pass`);
        feedDownLogged = true;
        return;
      }
      const feed = await get(talabatVendorFeedUrl(store.branchId), fetchJson);
      vendorId = feed ? findVendorId(feed) : null;
      if (!vendorId) {
        if (p.capReached || p.stopped) return;
        feedFailuresInRow++;
        // Not the store's fault: it waits GROCERY_RETRY_HOURS and is never counted as finished without its products
        logger.warn(`[grocery-crawl] store ${store.branchId}: vendor id unavailable (${feed ? 'not in the store feed' : 'store feed failed'})`);
        refresh.failed(unit);
        return;
      }
      feedFailuresInRow = 0;
      // Kept at once: it never changes, and finding it is the expensive request (residential)
      refresh.remember(unit, { ...base, vendorId });
    }
    const meta = { ...base, vendorId };

    const treeBody = await get(talabatCategoryTreeUrl(vendorId), fetchJson);
    if (!treeBody) { if (!(p.capReached || p.stopped)) giveUpOrRetry('category tree failed'); return; }
    const subs = parseTalabatCategoryTree(treeBody);
    if (!subs) { giveUpOrRetry('category tree unreadable'); return; }
    p.storesCrawled++;

    const subsDone = finishedSubcategories(refresh.metaOf(unit), at => refresh.withinWindow(at));
    const todo = subs.filter(c => !subsDone.has(`api:${c.id}`));
    const resumed = subs.length - todo.length;
    if (resumed) p.subcategoriesResumed += resumed;
    logger.log(`[grocery-crawl] store ${store.branchId}: ${subs.length} subcategories via API${resumed ? `, ${resumed} already done` : ''} (${p.requests}/${maxRequests} requests)`);
    const sourceUrl = `${store.storeUrl}/s${store.aid ? `?aid=${store.aid}` : ''}`;

    let cut = false;
    let failed = 0;
    await forEachLimit(todo, subcategoryConcurrency, async cat => {
      if (p.requests >= maxRequests) { p.capReached = true; cut = true; return false; }
      if (p.stopped || shouldStop()) { p.stopped = true; cut = true; return false; }
      p.subcategories++;
      let complete = true;
      for (let page = 0; page < MAX_SUBCAT_PAGES; page++) {
        const body = await get(talabatProductsUrl(vendorId!, cat.id, page), fetchJson);
        const parsed = body ? parseTalabatApiProducts(body) : null;
        if (!parsed) { complete = false; if (p.capReached || p.stopped) cut = true; else failed++; break; }
        p.pagesFetched++;
        p.itemsSeen += parsed.items.length;
        for (const item of parsed.items) {
          if (item.sku && pushedSkus.has(item.sku)) continue;
          if (item.sku) pushedSkus.add(item.sku);
          p.uniqueItems++;
          const bundle = itemToBundle(item, {
            subCategory: cat.name,
            tags: ['grocery', 'groceries', ...new Set([cat.parent, cat.name].map(t => t.toLowerCase()))],
            retailerId: TALABAT_RETAILER_ID,
            retailerName: TALABAT_RETAILER_NAME,
            sourceUrl,
            observedAt,
          });
          if (bundle) buffer.push(bundle);
        }
        await flushIfFull();
        if (parsed.lastPage) break;
      }
      if (complete) {
        subsDone.set(`api:${cat.id}`, Date.now());
        const snapshot = Object.fromEntries(subsDone);
        pendingProgress.push(() => refresh.remember(unit, { ...meta, subsDone: snapshot }));
      }
      return !cut;
    });
    if (cut) return;
    if (failed && tries < MAX_STORE_TRIES) {
      logger.warn(`[grocery-crawl] store ${store.branchId}: ${failed} subcategories failed — trying them again next pass`);
      pendingProgress.push(() => refresh.remember(unit, { ...meta, tries }));
    } else {
      pendingProgress.push(() => refresh.done(unit, meta));
    }
    const written = enqueue();
    if (pendingBatches > MAX_PENDING_BATCHES) await written;
  };

  const pending = [...stores.values()];
  let started = 0;
  await Promise.all(Array.from({ length: Math.max(1, storeConcurrency) }, async () => {
    for (;;) {
      if (p.requests >= maxRequests) { p.capReached = true; return; }
      if (shouldStop()) { p.stopped = true; return; }
      if (started >= maxStores) return;
      const store = pending.shift();
      if (!store) return;
      if (refresh.isFresh(`store:${store.branchId}`)) continue; // refreshed within GROCERY_FRESH_HOURS
      started++;
      try {
        await (source === 'api' ? crawlStoreApi(store) : crawlStore(store));
      } catch (e: any) {
        p.errors.push(`store ${store.branchId} failed: ${e?.message ?? e}`);
        logger.warn(`[grocery-crawl] store ${store.branchId} failed: ${e?.message ?? e}`);
      }
    }
  }));

  await enqueue();
  await refresh.save(); // retry waits of stores that wrote nothing (no batch saved them)
  logger.log(`[grocery-crawl] done — stores ${p.storesCrawled}/${p.storesFound}, items seen ${p.itemsSeen} (${p.uniqueItems} unique), resumed subcategories ${p.subcategoriesResumed}, pushed ${p.productsPushed}, requests ${p.requests}${p.capReached ? ' (CAP REACHED)' : ''}${p.stopped ? ' (STOPPED)' : ''}`);
  return p;
}

/**
 * Server entry point: acquires the shared process lock (so it never races the e-commerce cron),
 * wires the STOP signal (/api/stop) to a cooperative stop, runs the crawl, and always releases
 * the lock. Returns the final progress, or null if another pipeline holds the lock.
 */
export async function runGroceryCrawlJob(opts: GroceryCrawlOptions = {}): Promise<GroceryCrawlProgress | null> {
  const logger = opts.logger ?? console;
  if (!acquireLock('grocery')) {
    logger.warn('[grocery-crawl] another pipeline holds the lock — not starting.');
    return null;
  }
  clearStopSignal();
  try {
    const refresh = opts.refresh ?? (opts.dryRun ? undefined : await loadRefreshTracker('talabat'));
    const progress = await crawlTalabatGrocery({ ...opts, refresh, shouldStop: opts.shouldStop ?? stopFileSet });
    if (refresh?.skipped) logger.log(`[grocery-crawl] skipped ${refresh.skipped} area(s)/store(s) refreshed within ${refresh.hours} h`);
    return progress;
  } finally {
    releaseLock();
    clearStopSignal();
  }
}
