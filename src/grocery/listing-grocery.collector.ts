import type { BundledProduct } from '../parsers/types';
import { ScrapeDoAccountError, ScrapeDoNotFoundError, sharedProfiledFetcher } from '../shared/scrapedo/scrapedo.fetcher';
import { forEachLimit } from '../utils/for-each-limit';
import { acquireLock, clearStopSignal, releaseLock, shouldStop as stopFileSet } from '../utils/stop-signal';
import { pushGroceryToDatabase } from './db/grocery-push';
import { loadRefreshTracker, noRefreshTracker, type RefreshTracker } from './grocery-refresh';
import type { FetchPage, ListingCategory, ListingItem, ListingPage, ListingPlatform } from './listing-grocery.types';
import { itemToBundle } from './talabat-grocery.collector';

/*
 * One crawl for every shop whose products can be read from plain pages: category listings (Lulu, Kibsons) or product
 * pages found in the sitemap (Spinneys Swift).
 * What differs per shop (categories, page URLs, parser) is in its ListingPlatform.
 */

type Logger = Pick<Console, 'log' | 'warn' | 'error'>;

export interface ListingCollectOptions {
  max?: number;
  categories?: ListingCategory[];
  fetchPage?: FetchPage;
  logger?: Pick<Console, 'log' | 'warn'>;
  now?: Date;
  shouldStop?: () => boolean;
  refresh?: RefreshTracker;
  /** SKUs already collected this run (shared when a run is saved in parts) */
  seenSku?: Set<string>;
}

export interface ListingCollectResult {
  bundles: BundledProduct[];
  /** Page requests made, failed ones included (the request cap counts these) */
  requests: number;
  pagesFetched: number;
  itemsSeen: number;
  warnings: string[];
  /** Scrape.do account problem: no further page can work */
  fatal?: string;
}

export const listingUnit = (slug: string) => `pages:${slug}`;

const viaScrapeDo: FetchPage = async (url, isUsable) =>
  (await sharedProfiledFetcher().fetch(url, { kind: 'listing', isUsable })).html;

/** Last request start per shop, shared by every collect call of the process (a pass saves in parts) */
const lastRequestAt = new Map<string, Promise<number>>();

/** fetchPage that starts requests to the shop at least minIntervalMs apart (its robots.txt Crawl-delay) */
export function pacedFetch(platform: Pick<ListingPlatform, 'key' | 'minIntervalMs'>, fetchPage: FetchPage, sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))): FetchPage {
  const gap = platform.minIntervalMs ?? 0;
  if (gap <= 0) return fetchPage;
  return async (url, isUsable) => {
    // Each request takes the next free slot: queued behind the previous one, then gap ms after it started
    const turn = (lastRequestAt.get(platform.key) ?? Promise.resolve(0)).then(async prev => {
      const wait = prev + gap - Date.now();
      if (wait > 0) await sleep(wait);
      return Date.now();
    });
    lastRequestAt.set(platform.key, turn);
    await turn;
    return fetchPage(url, isUsable);
  };
}

const envNumber = (name: string): number | undefined => {
  const n = Number(process.env[name]);
  return process.env[name]?.trim() && Number.isFinite(n) && n > 0 ? n : undefined;
};
const maxRequestsOf = (p: ListingPlatform) => envNumber(`${p.envPrefix}_MAX_REQUESTS`) ?? Infinity;

/** Reads every page of the given categories. A product listed in several categories keeps the first one. */
export async function collectListings(platform: ListingPlatform, opts: ListingCollectOptions = {}): Promise<ListingCollectResult> {
  const categories = opts.categories ?? platform.categories;
  const max = opts.max ?? maxRequestsOf(platform);
  const concurrency = envNumber(`${platform.envPrefix}_CONCURRENCY`) ?? platform.concurrency;
  const fetchPage = pacedFetch(platform, opts.fetchPage ?? viaScrapeDo);
  const logger = opts.logger ?? console;
  const observedAt = (opts.now ?? new Date()).toISOString();
  const refresh = opts.refresh ?? noRefreshTracker(platform.key);
  const seenSku = opts.seenSku ?? new Set<string>();
  const out: ListingCollectResult = { bundles: [], requests: 0, pagesFetched: 0, itemsSeen: 0, warnings: [] };

  const due = categories.filter(c => !refresh.isFresh(listingUnit(c.slug)));
  const pages = new Map<string, ListingItem[][]>(due.map(c => [c.slug, []]));
  const totals = new Map<string, number>();
  const incomplete = new Set<string>(); // a page is missing (error, request cap, stop): read again next pass
  const failed = new Set<string>(); // a page could not be read (not cap/stop): wait before trying again

  /** The page, or null when it could not be read */
  const readPage = async ({ slug, urls }: ListingCategory, page: number): Promise<ListingPage | null> => {
    if (out.requests >= max || out.fatal || opts.shouldStop?.()) { incomplete.add(slug); return null; }
    out.requests++;
    try {
      const body = await fetchPage(urls?.[page - 1] ?? platform.pageUrl(slug, page), b => platform.parse(b, slug).pageCount !== null);
      const parsed = platform.parse(body, slug);
      if (parsed.pageCount === null) throw new Error('page without its product list');
      out.pagesFetched++;
      pages.get(slug)![page - 1] = parsed.items;
      if (page === 1 && parsed.total) totals.set(slug, parsed.total);
      return parsed;
    } catch (e: any) {
      if (e instanceof ScrapeDoNotFoundError) { // the shop removed the category: nothing to try again
        out.warnings.push(`${slug} p${page}: no longer exists`);
        return null;
      }
      if (e instanceof ScrapeDoAccountError) out.fatal = e.message;
      else failed.add(slug); // an account problem is not the category's fault
      incomplete.add(slug);
      out.warnings.push(`${slug} p${page}: ${e?.message ?? e}`);
      return null;
    }
  };

  if (platform.followNext) {
    // Only a "next" link: each category's pages one after another, categories side by side
    const cap = platform.followNext;
    await forEachLimit(due, concurrency, async c => {
      for (let page = 1; page <= cap; page++) {
        const parsed = await readPage(c, page);
        if (!parsed?.hasNext || !parsed.items.length) break;
        // Every result the shop counts is in hand: a further page would come back empty (Amazon says "more" anyway)
        const total = totals.get(c.slug);
        if (total && pages.get(c.slug)!.reduce((n, items) => n + (items?.length ?? 0), 0) >= total) break;
        if (page === cap) out.warnings.push(`${c.slug}: stopped at the ${cap}-page limit`);
      }
      return true;
    });
  } else {
    // First pages tell how many pages each category has; the rest are then read together
    const rest: Array<{ category: ListingCategory; page: number }> = [];
    await forEachLimit(due, concurrency, async c => {
      const count = (await readPage(c, 1))?.pageCount ?? 0;
      for (let page = 2; page <= (c.urls?.length ?? count); page++) rest.push({ category: c, page });
      return true;
    });
    await forEachLimit(rest, concurrency, async r => { await readPage(r.category, r.page); return true; });
  }

  for (const c of due) {
    const items = pages.get(c.slug)!.filter(Boolean).flat();
    out.itemsSeen += items.length;
    let added = 0;
    for (const item of items) {
      if (seenSku.has(item.sku)) continue;
      const bundle = itemToBundle(item, {
        subCategory: item.subCategory ?? c.subCategory,
        tags: ['grocery', 'groceries', platform.key],
        retailerId: platform.key,
        retailerName: platform.retailerName,
        sourceUrl: item.productUrl,
        observedAt,
      });
      if (!bundle) continue;
      seenSku.add(item.sku);
      out.bundles.push(bundle);
      added++;
    }
    if (!incomplete.has(c.slug)) refresh.done(listingUnit(c.slug));
    else if (failed.has(c.slug)) refresh.failed(listingUnit(c.slug));
    logger.log(`[${platform.key}] ${c.slug} → ${pages.get(c.slug)!.filter(Boolean).length} page(s), ${items.length} of ${totals.get(c.slug) ?? items.length} items, +${added} new${incomplete.has(c.slug) ? ' (incomplete)' : ''}`);
  }
  return out;
}

export interface ListingRunResult {
  requests: number;
  pagesFetched: number;
  itemsSeen: number;
  productsPushed: number;
  warnings: string[];
  errors: string[];
  stopped: boolean;
}

/** Job entry point: own lock per shop, saved a few categories at a time. Dry-run by default; null when already running. */
export async function runListingJob(platform: ListingPlatform, opts: { dryRun?: boolean; logger?: Logger; fetchPage?: FetchPage } = {}): Promise<ListingRunResult | null> {
  const logger = opts.logger ?? console;
  const dryRun = opts.dryRun ?? true;
  if (!acquireLock('grocery', platform.lockFile)) {
    logger.warn(`[${platform.key}] another run holds the lock — not starting.`);
    return null;
  }
  clearStopSignal(platform.stopFile);
  try {
    const refresh = dryRun ? undefined : await loadRefreshTracker(platform.key);
    const max = maxRequestsOf(platform);
    const total: ListingRunResult = { requests: 0, pagesFetched: 0, itemsSeen: 0, productsPushed: 0, warnings: [], errors: [], stopped: false };
    const categories = platform.loadCategories ? await platform.loadCategories(pacedFetch(platform, opts.fetchPage ?? viaScrapeDo)) : platform.categories;
    const seenSku = new Set<string>();
    const stopped = () => stopFileSet(platform.stopFile);
    for (let i = 0; i < categories.length && !stopped() && total.requests < max; i += platform.categoriesPerSave) {
      const part = await collectListings(platform, {
        max: max - total.requests, categories: categories.slice(i, i + platform.categoriesPerSave),
        logger, refresh, seenSku, shouldStop: stopped, fetchPage: opts.fetchPage,
      });
      total.requests += part.requests;
      total.pagesFetched += part.pagesFetched;
      total.itemsSeen += part.itemsSeen;
      total.warnings.push(...part.warnings);
      if (dryRun) logger.log(`[${platform.key}] DRY RUN — ${part.bundles.length} products NOT pushed`);
      else {
        if (part.bundles.length) {
          const res: any = await pushGroceryToDatabase(part.bundles);
          total.productsPushed += (res.mongoInserted ?? 0) + (res.mongoUpdated ?? 0);
          logger.log(`[${platform.key}] pushed: ${res.mongoInserted ?? 0} new, ${res.mongoUpdated ?? 0} updated`);
        }
        await refresh?.save(); // categories count as refreshed only once their products are saved
      }
      if (part.fatal) { total.errors.push(part.fatal); break; }
    }
    total.stopped = stopped();
    if (refresh?.skipped) logger.log(`[${platform.key}] skipped ${refresh.skipped} categor(ies) refreshed within ${refresh.hours} h`);
    if (total.requests >= max) logger.warn(`[${platform.key}] request cap reached (${platform.envPrefix}_MAX_REQUESTS=${max}); the rest continues next pass`);
    logger.log(`[${platform.key}] ${total.pagesFetched} pages, ${total.itemsSeen} items, pushed ${total.productsPushed}, dryRun=${dryRun}`);
    for (const w of total.warnings.slice(0, 20)) logger.warn(`[${platform.key}] warn: ${w}`);
    return total;
  } finally {
    releaseLock(platform.lockFile);
    clearStopSignal(platform.stopFile);
  }
}
