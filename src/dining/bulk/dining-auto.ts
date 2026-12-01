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
import type { ImportCandidate, ImportQueueItem } from './bulk.types';

/*
 * Automatic dining import, one AREA at a time, every platform of the area in parallel:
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
  queued: number;
  /** Of `queued`, restaurants already stored that were refreshed */
  refreshQueued?: number;
  imported: number;
  partial: number;
  failed: number;
  creditsUsed: number;
  linked: number;
  groupsWithTwoPlatforms: number;
  stopped?: string;
}

export async function discoverArea(area: DiningArea, deps: Pick<AreaDeps, 'fetchHtml' | 'logger' | 'sources' | 'shouldStop'>, opts: Pick<AreaOptions, 'defaultPages' | 'platforms'>) {
  const logger = deps.logger ?? console;
  const sources = deps.sources ?? LISTING_SOURCES;
  const found: ImportCandidate[] = [];
  const counts: Record<string, number> = {};
  const errors: string[] = [];
  const entries = Object.entries(area.listings).filter(([p]) => !opts.platforms?.length || opts.platforms.includes(p as DiningPlatform));
  await Promise.all(entries.map(async ([platform, listing]) => {
    const source = sources[platform as DiningPlatform];
    if (!source || !listing) { errors.push(`${platform}: no listing parser yet`); return; }
    counts[platform] = 0;
    const pages = listing.pages ?? opts.defaultPages ?? 1;
    for (let p = 1; p <= pages; p++) {
      if (deps.shouldStop()) return;
      const url = source.pageUrl(listing.url, p);
      try {
        const res = await deps.fetchHtml(url, source.fetchOptions(url));
        const page = source.parse(res.html, url);
        if (!page || !page.candidates.length) {
          if (p === 1) errors.push(`${platform}: no restaurants found on ${url}`);
          break; // past the last page
        }
        found.push(...page.candidates);
        counts[platform] += page.candidates.length;
      } catch (e: any) {
        errors.push(`${platform} page ${p}: ${e?.message ?? e}`);
        break;
      }
    }
    logger.log(`[dining-auto] ${area.key} ${platform}: ${counts[platform]} restaurants on the listing`);
  }));
  return { found, counts, errors };
}

export interface SelectOptions {
  perPlatform: number;
  /** Re-import restaurants already stored whose last scrape is older than this (0 = never). Default 168 h. */
  refreshHours?: number;
  /** At most this many such refreshes per platform per area (oldest first) */
  refreshPerPlatform?: number;
  now?: Date;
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
  const carried: any = await queue.updateMany({ status: 'queued', batchId: { $ne: batchId }, ...byCandidate }, { $set: { batchId, updatedAt: now } });
  const carriedOver = Number(carried?.modifiedCount ?? 0);

  // 1. New restaurants
  const discovered = await queue.find({ status: 'discovered', ...byCandidate }).toArray();
  const fresh = discovered.filter(c => !lastScraped.has(`${c.platform}:${c.platformRestaurantId}`));
  for (const c of discovered.filter(c => lastScraped.has(`${c.platform}:${c.platformRestaurantId}`))) {
    await queue.updateOne({ _id: c._id }, { $set: { status: 'skipped', reason: 'ALREADY_IMPORTED', updatedAt: now } });
  }
  const quota = Object.fromEntries(platforms.map(p => [p, opts.perPlatform]));
  const picks = selectForBatch(fresh, { quota, controls: 0 });
  const tierPriority = { PAIR: 0, CONTROL: 1, FILL: 2 } as const;
  for (const p of picks) {
    await queue.updateOne(
      { platform: p.platform, platformRestaurantId: p.platformRestaurantId },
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

  const { found, counts, errors } = await discoverArea(area, deps, opts);
  result.discovered = counts;
  result.listingErrors = errors;
  for (const e of errors) logger.warn(`[dining-auto] ${area.key} ${e}`);
  if (found.length) await storeCandidates(deps.queue, found);
  if (deps.shouldStop()) return { ...result, stopped: 'STOP_REQUESTED' };

  const picked = found.length
    ? await selectBatch(deps.db, deps.queue, found, opts.batchId, { perPlatform: opts.perPlatform, refreshHours: opts.refreshHours, refreshPerPlatform: opts.refreshPerPlatform })
    : { added: 0, refreshed: 0 };
  result.queued = picked.added + picked.refreshed;
  result.refreshQueued = picked.refreshed;
  logger.log(`[dining-auto] ${area.key}: ${picked.added} new restaurant(s) to import, ${picked.refreshed} to refresh (menu older than ${opts.refreshHours ?? 0} h) — batch ${opts.batchId}`);
  if (!result.queued) return result;
  if (deps.shouldStop()) return { ...result, stopped: 'STOP_REQUESTED' };

  const run = await deps.runImport(opts.batchId);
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
