import * as fs from 'fs';
import * as path from 'path';
import type { Collection, Db } from 'mongodb';
import type { ScrapeDoRequestOptions } from '../../shared/scrapedo/scrapedo.types';
import { DINING_COLLECTIONS } from '../db/dining.collections';
import type { DiningPlatform } from '../dining.types';
import { getDeliverooFetchOptions } from '../platforms/deliveroo/deliveroo.adapter';
import { getTalabatFetchOptions } from '../platforms/talabat/talabat.adapter';
import { getCareemFetchOptions } from '../platforms/careem/careem.adapter';
import { candidatesFromCareemListing } from '../platforms/careem/careem.listing';
import { candidatesFromNoonFoodListing } from '../platforms/noon-food/noon-food.listing';
import { candidatesFromDeliverooListing, candidatesFromTalabatListing, storeCandidates, type DiscoveredPage } from './bulk.discover';
import { selectForBatch } from './bulk.select';
import { Semaphore } from '../../utils/semaphore';
import type { ImportCandidate, ImportQueueItem } from './bulk.types';

/*
 * Automatic dining import, several AREAS at a time (runAreas), every platform of an area in parallel:
 *
 *   discover  read the area's listing page(s) on every platform → restaurants queued as "discovered"
 *   select    pick the restaurants not imported yet (per-platform quota, most-reviewed first, same-brand pairs first)
 *   run       import their menus in English and Arabic (images re-hosted on S3) through the existing bulk importer
 *   link      identity (same branch on several platforms) and dish mapping for groups that hold two platforms
 *
 * A pass handles `areasPerPass` areas, continuing from where the previous pass stopped (cursor in dining_auto_state),
 * so repeated passes walk through every area of config/dining-areas.json and then start again, picking up restaurants
 * that are new since the last visit. Restaurants already imported are never fetched again here (menus are refreshed by
 * the separate dining cron).
 */

// ─── Listing sources: how to read one platform's area listing ─────────────────

export interface ListingSource {
  platform: DiningPlatform;
  fetchOptions(url: string): ScrapeDoRequestOptions;
  parse(html: string, url: string): DiscoveredPage | null;
  /** URL of page N (1-based) of a listing */
  pageUrl(base: string, page: number): string;
}

const appendParam = (base: string, key: string, value: number) => `${base}${base.includes('?') ? '&' : '?'}${key}=${value}`;

export const LISTING_SOURCES: Partial<Record<DiningPlatform, ListingSource>> = {
  deliveroo: {
    platform: 'deliveroo',
    fetchOptions: url => getDeliverooFetchOptions(url, 'en'),
    parse: (html, url) => candidatesFromDeliverooListing(html, url),
    pageUrl: base => base, // one listing page per area
  },
  talabat: {
    platform: 'talabat',
    fetchOptions: url => getTalabatFetchOptions(url, 'en'),
    parse: (html, url) => candidatesFromTalabatListing(html, url),
    pageUrl: (base, p) => (p === 1 ? base : appendParam(base, 'page', p)),
  },
  'noon-food': {
    platform: 'noon-food',
    fetchOptions: () => ({}), // the zone catalog API answers a plain request (1 credit)
    parse: (body, url) => candidatesFromNoonFoodListing(body, url),
    pageUrl: base => base, // one page per zone (the API ignores ?page)
  },
  careem: {
    platform: 'careem',
    fetchOptions: url => getCareemFetchOptions(url, 'en'),
    parse: (html, url) => candidatesFromCareemListing(html, url),
    pageUrl: (base, p) => (p === 1 ? base : appendParam(base, 'page', p)),
  },
};

export function registerListingSource(source: ListingSource): void {
  LISTING_SOURCES[source.platform] = source;
}

// ─── Areas ────────────────────────────────────────────────────────────────────

export interface AreaListing { url: string; pages?: number }
export interface DiningArea {
  key: string;
  name: string;
  enabled?: boolean;
  listings: Partial<Record<DiningPlatform, AreaListing>>;
}

const AREA_KEY_RE = /^[a-z0-9-]+$/;

export function parseAreas(raw: any, source = 'dining-areas.json'): DiningArea[] {
  const list = Array.isArray(raw) ? raw : raw?.areas;
  if (!Array.isArray(list)) throw new Error(`${source}: expected { "areas": [...] }`);
  const problems: string[] = [];
  const seen = new Set<string>();
  list.forEach((a: any, i: number) => {
    const id = `areas[${i}]${a?.key ? ` (${a.key})` : ''}`;
    if (typeof a?.key !== 'string' || !AREA_KEY_RE.test(a.key)) problems.push(`${id}: key must be lowercase letters, digits and dashes`);
    else if (seen.has(a.key)) problems.push(`${id}: duplicate key`);
    else seen.add(a.key);
    if (typeof a?.name !== 'string' || !a.name.trim()) problems.push(`${id}: missing name`);
    const listings = a?.listings && typeof a.listings === 'object' ? a.listings : null;
    if (!listings || !Object.keys(listings).length) problems.push(`${id}: listings must name at least one platform`);
    for (const [platform, l] of Object.entries<any>(listings ?? {})) {
      if (typeof l?.url !== 'string' || !/^https:\/\//.test(l.url)) problems.push(`${id}: ${platform}.url must be an https URL`);
      if (l?.pages !== undefined && (!Number.isInteger(l.pages) || l.pages < 1 || l.pages > 50)) problems.push(`${id}: ${platform}.pages must be 1–50`);
    }
  });
  if (problems.length) throw new Error(`${source} has ${problems.length} problem(s):\n  - ${problems.join('\n  - ')}`);
  return list as DiningArea[];
}

export const DEFAULT_AREAS_FILE = [
  path.join(__dirname, '..', '..', '..', 'config', 'dining-areas.json'),
  path.join(__dirname, '..', '..', '..', '..', 'config', 'dining-areas.json'),
].find(p => fs.existsSync(p)) ?? path.join(process.cwd(), 'config', 'dining-areas.json');

export function loadAreas(file = DEFAULT_AREAS_FILE): DiningArea[] {
  return parseAreas(JSON.parse(fs.readFileSync(file, 'utf8')), file);
}

/** The areas of this pass: enabled ones (optionally only `keys`), `count` of them starting at `cursor`, wrapping. */
export function areasForPass(areas: DiningArea[], cursor: number, count: number, keys?: string[]): { picked: DiningArea[]; nextCursor: number } {
  const pool = areas.filter(a => a.enabled !== false && (!keys?.length || keys.includes(a.key)));
  if (!pool.length) return { picked: [], nextCursor: 0 };
  const n = Math.min(count, pool.length);
  const start = ((cursor % pool.length) + pool.length) % pool.length;
  const picked = Array.from({ length: n }, (_, i) => pool[(start + i) % pool.length]);
  return { picked, nextCursor: (start + n) % pool.length };
}

// ─── One area ─────────────────────────────────────────────────────────────────

export interface FetchHtml { (url: string, options: ScrapeDoRequestOptions): Promise<{ html: string; remainingCredits?: number }> }

export interface AreaDeps {
  db: Db;
  queue: Collection<ImportQueueItem>;
  fetchHtml: FetchHtml;
  /** Imports the queued restaurants of a batch (bulk.run → runBulkImport) */
  runImport: (batchId: string) => Promise<{ imported: number; partial: number; failed: number; creditsUsed: number; stoppedReason?: string }>;
  /** Links the imported restaurants of a batch (bulk.link → linkBatch) */
  link: (batchId: string) => Promise<{ restaurants: number; groupsWithTwoPlatforms: number }>;
  shouldStop: () => boolean;
  logger?: Pick<Console, 'log' | 'warn'>;
  sources?: Partial<Record<DiningPlatform, ListingSource>>;
  /**
   * Shared by every area running at once: areas list many of the same restaurants, so storing the candidates and
   * picking the batch happens one area at a time (otherwise two areas could import the same restaurant).
   */
  selectLock?: Semaphore;
  /** Batches of the areas running right now; their queued restaurants are not carried over into another area */
  activeBatches?: Set<string>;
  /** Called once this area no longer needs Scrape.do (only linking is left), so the next area can start */
  onScrapeDone?: () => void;
}

export interface AreaOptions {
  batchId: string;
  perPlatform: number;
  /** Re-import stored restaurants whose menu is older than this many hours (0 = never) */
  refreshHours?: number;
  refreshPerPlatform?: number;
  /** Listing pages per platform when the area does not say (default 1) */
  defaultPages?: number;
  platforms?: DiningPlatform[];
}

export interface AreaResult {
  area: string;
  batchId: string;
  discovered: Partial<Record<string, number>>;
  listingErrors: string[];
  /** Listing pages that could not be fetched: worth reading again soon, unlike a listing that is simply empty */
  pagesFailed?: number;
  queued: number;
  /** Of `queued`, restaurants already stored that were refreshed */
  refreshQueued?: number;
  imported: number;
  partial: number;
  failed: number;
  creditsUsed: number;
  linked: number;
  groupsWithTwoPlatforms: number;
  /** Listed restaurants still waiting to be imported (over the per-platform quota) */
  leftover?: number;
  stopped?: string;
}

/** Listing pages read at once per platform and area (page 1 goes first, alone) */
const LISTING_PAGE_WINDOW = 5;

/**
 * Most listing pages per platform and area. Talabat shows 15 outlets a page and pages to the very end (Business Bay:
 * 8,143 outlets = 543 pages, read 2026-12-22), so a cap of 200 left two thirds of the big areas unseen.
 */
export const MAX_LISTING_PAGES = 1000;

export async function discoverArea(area: DiningArea, deps: Pick<AreaDeps, 'fetchHtml' | 'logger' | 'sources' | 'shouldStop'>, opts: Pick<AreaOptions, 'defaultPages' | 'platforms'>) {
  const logger = deps.logger ?? console;
  const sources = deps.sources ?? LISTING_SOURCES;
  const found: ImportCandidate[] = [];
  const counts: Record<string, number> = {};
  const errors: string[] = [];
  let pagesFailed = 0;
  const entries = Object.entries(area.listings).filter(([p]) => !opts.platforms?.length || opts.platforms.includes(p as DiningPlatform));
  await Promise.all(entries.map(async ([platform, listing]) => {
    const source = sources[platform as DiningPlatform];
    if (!source || !listing) { errors.push(`${platform}: no listing parser yet`); return; }
    counts[platform] = 0;
    const pages = listing.pages ?? opts.defaultPages ?? 1;
    const seen = new Set<string>();
    // Reads one page. 'end' = past the last page: nothing listed, or only restaurants already seen (a site that
    // answers an out-of-range page with its last page again).
    const readPage = async (p: number): Promise<'ok' | 'end'> => {
      const url = source.pageUrl(listing.url, p);
      try {
        const res = await deps.fetchHtml(url, source.fetchOptions(url));
        const page = source.parse(res.html, url);
        const listed = page ? page.candidates.length + page.excluded.length : 0;
        if (!page || !listed || (p === 1 && !page.candidates.length)) {
          if (p === 1) errors.push(`${platform}: no restaurants found on ${url}`);
          return 'end';
        }
        const fresh = page.candidates.filter(c => !seen.has(c.platformRestaurantId));
        for (const c of fresh) seen.add(c.platformRestaurantId);
        found.push(...fresh);
        counts[platform] += fresh.length;
        return fresh.length || page.excluded.length ? 'ok' : 'end';
      } catch (e: any) {
        pagesFailed++;
        errors.push(`${platform} page ${p}: ${e?.message ?? e}`);
        return 'end';
      }
    };
    let next = 1;
    while (next <= pages) {
      if (deps.shouldStop()) return;
      const size = next === 1 || source.pageUrl(listing.url, 2) === listing.url ? 1 : LISTING_PAGE_WINDOW;
      const window = Array.from({ length: Math.min(size, pages - next + 1) }, (_, i) => next + i);
      const outcomes = await Promise.all(window.map(readPage));
      if (outcomes.includes('end') || source.pageUrl(listing.url, 2) === listing.url) break;
      next += window.length;
    }
    logger.log(`[dining-auto] ${area.key} ${platform}: ${counts[platform]} restaurants on the listing`);
  }));
  return { found, counts, errors, pagesFailed };
}

export interface SelectOptions {
  perPlatform: number;
  /** Re-import restaurants already stored whose last scrape is older than this (0 = never). Default 168 h. */
  refreshHours?: number;
  /** At most this many such refreshes per platform per area (oldest first) */
  refreshPerPlatform?: number;
  now?: Date;
  /** Batches being imported right now by other areas: their queued restaurants stay theirs */
  activeBatches?: Iterable<string>;
}

/**
 * Picks this area's batch: restaurants not imported yet (per-platform quota, same-brand pairs first) plus — once their
 * menu is older than `refreshHours` — restaurants already stored, oldest first, so prices and dishes stay current.
 * Returns how many of each were queued.
 */
export async function selectBatch(db: Db, queue: Collection<ImportQueueItem>, candidates: ImportCandidate[], batchId: string, options: SelectOptions | number): Promise<{ added: number; refreshed: number }> {
  const opts: SelectOptions = typeof options === 'number' ? { perPlatform: options } : options;
  const refreshHours = opts.refreshHours ?? 0;
  const refreshPerPlatform = opts.refreshPerPlatform ?? opts.perPlatform;
  const now = opts.now ?? new Date();
  const ids = (p: string) => candidates.filter(c => c.platform === p).map(c => c.platformRestaurantId);
  const platforms = [...new Set(candidates.map(c => c.platform))];
  const byCandidate = { $or: platforms.map(p => ({ platform: p, platformRestaurantId: { $in: ids(p) } })) };
  if (!platforms.length) return { added: 0, refreshed: 0 };

  const known = await db.collection(DINING_COLLECTIONS.restaurants)
    .find(byCandidate, { projection: { platform: 1, platformRestaurantId: 1, lastScrapedAtByLocale: 1 } })
    .toArray();
  const lastScraped = new Map(known.map(r => [`${r.platform}:${r.platformRestaurantId}`, r.lastScrapedAtByLocale?.en ? new Date(r.lastScrapedAtByLocale.en) : null]));

  // 0. Restaurants still queued from an earlier batch of this area (budget reached, crash): carry them over
  const carried: any = await queue.updateMany({ status: 'queued', batchId: { $nin: [...new Set([batchId, ...(opts.activeBatches ?? [])])] }, ...byCandidate }, { $set: { batchId, updatedAt: now } });
  const carriedOver = Number(carried?.modifiedCount ?? 0);

  // 1. New restaurants
  const discovered = await queue.find({ status: 'discovered', ...byCandidate }).toArray();
  const fresh = discovered.filter(c => !lastScraped.has(`${c.platform}:${c.platformRestaurantId}`));
  for (const c of discovered.filter(c => lastScraped.has(`${c.platform}:${c.platformRestaurantId}`))) {
    await queue.updateOne({ _id: c._id }, { $set: { status: 'skipped', reason: 'ALREADY_IMPORTED', updatedAt: now } });
  }
  const quota = Object.fromEntries(platforms.map(p => [p, opts.perPlatform]));
  // No per-brand cap: every listed restaurant is wanted, and one left out means reading the whole listing again for it
  const picks = selectForBatch(fresh, { quota, controls: 0, perBrandCap: Infinity });
  const tierPriority = { PAIR: 0, CONTROL: 1, FILL: 2 } as const;
  for (const p of picks) {
    await queue.updateOne(
      { platform: p.platform, platformRestaurantId: p.platformRestaurantId, status: 'discovered' },
      { $set: { status: 'queued', batchId, reason: `${p.tier}: ${p.reason}`, pairKey: p.pairKey, priority: tierPriority[p.tier], updatedAt: now } },
    );
  }

  // 2. Restaurants already stored whose menu is due for a refresh (oldest first, after the new ones)
  let refreshed = 0;
  if (refreshHours > 0 && refreshPerPlatform > 0) {
    const cutoff = now.getTime() - refreshHours * 3600 * 1000;
    const due = known
      .filter(r => { const at = lastScraped.get(`${r.platform}:${r.platformRestaurantId}`); return !at || at.getTime() < cutoff; })
      .sort((a, b) => (lastScraped.get(`${a.platform}:${a.platformRestaurantId}`)?.getTime() ?? 0) - (lastScraped.get(`${b.platform}:${b.platformRestaurantId}`)?.getTime() ?? 0));
    const perPlatform: Record<string, number> = {};
    for (const r of due) {
      if ((perPlatform[r.platform] ?? 0) >= refreshPerPlatform) continue;
      const res: any = await queue.updateOne(
        { platform: r.platform, platformRestaurantId: r.platformRestaurantId, status: { $nin: ['queued', 'running'] } },
        // Both locales are fetched again (a refresh), so the per-locale results start over
        { $set: { status: 'queued', batchId, reason: `REFRESH: menu older than ${refreshHours} h`, priority: 3, locales: {}, attempts: 0, updatedAt: now } },
      );
      if (res?.modifiedCount || res?.matchedCount) { perPlatform[r.platform] = (perPlatform[r.platform] ?? 0) + 1; refreshed++; }
    }
  }
  return { added: picks.length + carriedOver, refreshed };
}

export async function runArea(area: DiningArea, deps: AreaDeps, opts: AreaOptions): Promise<AreaResult> {
  const logger = deps.logger ?? console;
  const result: AreaResult = { area: area.key, batchId: opts.batchId, discovered: {}, listingErrors: [], queued: 0, imported: 0, partial: 0, failed: 0, creditsUsed: 0, linked: 0, groupsWithTwoPlatforms: 0 };

  const { found, counts, errors, pagesFailed } = await discoverArea(area, deps, opts);
  result.discovered = counts;
  result.listingErrors = errors;
  result.pagesFailed = pagesFailed;
  for (const e of errors) logger.warn(`[dining-auto] ${area.key} ${e}`);
  const select = async () => {
    if (!found.length) return { added: 0, refreshed: 0 };
    await storeCandidates(deps.queue, found);
    if (deps.shouldStop()) return null;
    deps.activeBatches?.add(opts.batchId);
    const picked = await selectBatch(deps.db, deps.queue, found, opts.batchId, {
      perPlatform: opts.perPlatform, refreshHours: opts.refreshHours, refreshPerPlatform: opts.refreshPerPlatform, activeBatches: deps.activeBatches,
    });
    const ids = [...new Set(found.map(c => c.platform))].map(p => ({ platform: p, platformRestaurantId: { $in: found.filter(c => c.platform === p).map(c => c.platformRestaurantId) } }));
    result.leftover = (await deps.queue.find({ status: 'discovered', $or: ids }, { projection: { _id: 1 } }).toArray()).length;
    return picked;
  };
  const picked = deps.shouldStop() ? null : await (deps.selectLock ? deps.selectLock.wrap(select) : select());
  if (!picked) return { ...result, stopped: 'STOP_REQUESTED' };
  result.queued = picked.added + picked.refreshed;
  result.refreshQueued = picked.refreshed;
  logger.log(`[dining-auto] ${area.key}: ${picked.added} new restaurant(s) to import, ${picked.refreshed} to refresh (menu older than ${opts.refreshHours ?? 0} h) — batch ${opts.batchId}`);
  if (!result.queued) return result;
  if (deps.shouldStop()) return { ...result, stopped: 'STOP_REQUESTED' };

  const run = await deps.runImport(opts.batchId).finally(() => deps.activeBatches?.delete(opts.batchId));
  deps.onScrapeDone?.();
  Object.assign(result, { imported: run.imported, partial: run.partial, failed: run.failed, creditsUsed: run.creditsUsed });
  if (run.stoppedReason) result.stopped = run.stoppedReason;
  logger.log(`[dining-auto] ${area.key}: imported ${run.imported}, partial ${run.partial}, failed ${run.failed}, ${run.creditsUsed} credits${run.stoppedReason ? ` (stopped: ${run.stoppedReason})` : ''}`);

  // Link whatever was imported, even after a stop, so nothing is left half-done.
  if (run.imported + run.partial > 0) {
    const linked = await deps.link(opts.batchId);
    result.linked = linked.restaurants;
    result.groupsWithTwoPlatforms = linked.groupsWithTwoPlatforms;
    logger.log(`[dining-auto] ${area.key}: linked ${linked.restaurants} restaurant(s), ${linked.groupsWithTwoPlatforms} group(s) on 2+ platforms`);
  }
  return result;
}

// ─── Several areas at once ────────────────────────────────────────────────────

export interface RunAreasOptions {
  /** Areas scraped at once */
  concurrency: number;
  /** Start no further area once this many had something to import */
  target: number;
  shouldStop: () => boolean;
  /** Runs one area; calls `scrapeDone` when only linking is left, which lets the next area start */
  run: (area: DiningArea, scrapeDone: () => void) => Promise<AreaResult>;
}

export interface RunAreasResult {
  results: AreaResult[];
  /** Areas at the start of `order` that were fully handled, without a gap: the cursor moves past these */
  handled: number;
  active: number;
  /** Why the pass ended early (Scrape.do limits, repeated failures, a stop request) */
  stopped?: string;
}

/** An area's own credit budget being reached is normal: its leftovers stay queued for the area's next batch. */
const endsPass = (stopped?: string) => !!stopped && !/^BUDGET_REACHED/.test(stopped);

/** Scrapes `order` with `concurrency` areas in flight. Always waits for every started area, linking included. */
export async function runAreas(order: DiningArea[], opts: RunAreasOptions): Promise<RunAreasResult> {
  const slots = new Semaphore(Math.max(1, opts.concurrency));
  const done = new Array<boolean>(order.length).fill(false);
  const out: RunAreasResult = { results: [], handled: 0, active: 0 };
  let failure: unknown;
  const running: Array<Promise<void>> = [];
  for (let i = 0; i < order.length; i++) {
    await slots.acquire();
    if (failure || out.stopped || out.active >= opts.target || opts.shouldStop()) { slots.release(); break; }
    let released = false;
    const release = () => { if (!released) { released = true; slots.release(); } };
    let counted = false;
    running.push((async () => {
      try {
        const res = await opts.run(order[i], () => { counted = true; out.active++; release(); });
        out.results.push(res);
        if (res.queued > 0 && !counted) out.active++;
        if (endsPass(res.stopped)) out.stopped ??= res.stopped;
        else done[i] = true;
      } catch (e) {
        failure ??= e;
      } finally {
        release();
      }
    })());
  }
  await Promise.all(running);
  if (failure) throw failure;
  const gap = done.indexOf(false);
  out.handled = gap === -1 ? order.length : gap;
  return out;
}

// ─── Recently listed areas ────────────────────────────────────────────────────

/** How soon an area with listing pages that failed is read again */
export const FAILED_PAGES_RETRY_HOURS = 1;

/**
 * Areas read within `hours`, whose listings would show the same restaurants again. One with failed pages is due again
 * after FAILED_PAGES_RETRY_HOURS.
 */
export async function recentlyListedAreas(db: Db, hours: number, now = new Date()): Promise<Set<string>> {
  if (hours <= 0) return new Set();
  const docs = await db.collection<ListedState>(DINING_AUTO_STATE_COLLECTION)
    .find({ listedAt: { $gte: new Date(now.getTime() - hours * 3600 * 1000) } }).toArray();
  return new Set(docs.filter(d => !d.retryAt || d.retryAt > now).map(d => d.area));
}

interface ListedState { _id: string; area: string; listedAt: Date; retryAt?: Date | null }

/**
 * Whether the area can rest until its listing window ends. Reading a listing costs hundreds of requests, so the next pass
 * reads it again only when that brings something: the area was cut short, or restaurants over the quota are left AND this
 * pass did queue new ones. Leftovers that no pass picks, and a platform that lists nothing here, must not keep it open.
 */
export const areaComplete = (r: AreaResult) => !r.stopped && !(r.leftover && r.queued - (r.refreshQueued ?? 0) > 0);

export async function markListed(db: Db, area: string, now = new Date(), pagesFailed = 0): Promise<void> {
  const retryAt = pagesFailed ? new Date(now.getTime() + FAILED_PAGES_RETRY_HOURS * 3600 * 1000) : null;
  await db.collection<ListedState>(DINING_AUTO_STATE_COLLECTION)
    .updateOne({ _id: `listed:${area}` }, { $set: { area, listedAt: now, retryAt } }, { upsert: true });
}

// ─── Cursor ───────────────────────────────────────────────────────────────────

export const DINING_AUTO_STATE_COLLECTION = 'dining_auto_state';

export async function readCursor(db: Db): Promise<number> {
  const doc = await db.collection<{ _id: string; next: number }>(DINING_AUTO_STATE_COLLECTION).findOne({ _id: 'area-cursor' });
  return doc?.next ?? 0;
}

export async function writeCursor(db: Db, next: number): Promise<void> {
  await db.collection<{ _id: string; next: number; updatedAt: Date }>(DINING_AUTO_STATE_COLLECTION)
    .updateOne({ _id: 'area-cursor' }, { $set: { next, updatedAt: new Date() } }, { upsert: true });
}
