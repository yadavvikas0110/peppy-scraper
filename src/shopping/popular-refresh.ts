/**
 * Popularity tiers: products shoppers look at, click through, put in a basket or keep in a cart get their prices
 * refreshed more often than the rest.
 *
 *  1. computeTiers() reads the backend's own activity data (analytics events of the last N days and current carts),
 *     scores every product, and stores the top ones in the small `popular_products` collection with a tier:
 *     tier 1 (default top 200) every 6 h, tier 2 (next 2,000) every 24 h. Read-only on analytics and carts.
 *  2. runRefreshPass() re-reads the product pages of due popular products (every offer on a scrapable platform) and
 *     writes them through the normal push pipeline into the same document (never inserts), within its own daily
 *     Scrape.do credit cap POPULAR_REFRESH_DAILY_CREDITS (default 0 = off).
 *
 * Only shopping products (products_clean) are refreshed this way; grocery prices come from the store-wide grocery runs.
 */
import type { Db } from 'mongodb';
import { ObjectId } from 'mongodb';
import { SITE_KEYS, type SiteKey } from '../config/sites';
import type { BundledProduct, ProductData } from '../parsers/types';
import { buildEnrichBundle, uaeDay } from './shopping-enrich-job';

export const POPULAR_COLLECTION = 'popular_products';
export const POPULAR_DAILY_COLLECTION = 'popular_refresh_daily';
const HOUR = 3600_000;

export interface TierSettings {
  days: number;
  tier1Size: number;
  tier2Size: number;
  tier1Hours: number;
  tier2Hours: number;
}

export interface RefreshSettings {
  dailyCredits: number;
  minAccountCredits: number;
  concurrency: number;
  passMinutes: number;
}

function int(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  const n = raw ? Number(raw) : def;
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
}

export function tierSettings(env: NodeJS.ProcessEnv = process.env): TierSettings {
  return {
    days: int(env, 'POPULAR_DAYS', 7, 1, 90),
    tier1Size: int(env, 'POPULAR_TIER1_SIZE', 200, 0, 100_000),
    tier2Size: int(env, 'POPULAR_TIER2_SIZE', 2000, 0, 500_000),
    tier1Hours: int(env, 'POPULAR_TIER1_HOURS', 6, 1, 24 * 7),
    tier2Hours: int(env, 'POPULAR_TIER2_HOURS', 24, 1, 24 * 30),
  };
}

export function refreshSettings(env: NodeJS.ProcessEnv = process.env): RefreshSettings {
  return {
    dailyCredits: int(env, 'POPULAR_REFRESH_DAILY_CREDITS', 0, 0, 10_000_000),
    minAccountCredits: int(env, 'POPULAR_REFRESH_MIN_ACCOUNT_CREDITS', 50_000, 0, 100_000_000),
    concurrency: int(env, 'POPULAR_REFRESH_CONCURRENCY', 4, 1, 32),
    passMinutes: int(env, 'POPULAR_REFRESH_PASS_MINUTES', 30, 1, 24 * 60),
  };
}

/** How much one event says "people want this product". */
export const EVENT_WEIGHTS: Record<string, number> = { visit: 1, product_view: 1, product_click: 3, basket_add: 4, redirect: 5, savings: 2 };
export const IN_CART_WEIGHT = 3;

export interface Scored { id: string; score: number }
export interface TierEntry { _id: string; score: number; tier: 1 | 2; intervalHours: number }

/** Pure: ranks scores into tiers (ties broken by id so the result is stable). */
export function assignTiers(scores: Scored[], s: TierSettings): TierEntry[] {
  const ranked = scores.filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return ranked.slice(0, s.tier1Size + s.tier2Size).map((x, i) => i < s.tier1Size
    ? { _id: x.id, score: x.score, tier: 1, intervalHours: s.tier1Hours }
    : { _id: x.id, score: x.score, tier: 2, intervalHours: s.tier2Hours });
}

/** Scores from analytics (timestamp-indexed range) and carts, then keeps only ids that are shopping products. */
export async function computeTiers(db: Db, now: Date, s: TierSettings, opts: { dryRun?: boolean } = {}): Promise<{ entries: TierEntry[]; events: number }> {
  const since = new Date(now.getTime() - s.days * 24 * HOUR);
  const branches = Object.entries(EVENT_WEIGHTS).map(([type, w]) => ({ case: { $eq: ['$type', type] }, then: w }));
  const fromEvents = await db.collection('analytics').aggregate<{ _id: string; score: number; n: number }>([
    { $match: { timestamp: { $gte: since }, type: { $in: Object.keys(EVENT_WEIGHTS) }, 'metadata.productId': { $type: 'string' } } },
    { $group: { _id: '$metadata.productId', score: { $sum: { $switch: { branches, default: 0 } } }, n: { $sum: 1 } } },
  ], { allowDiskUse: true, maxTimeMS: 120_000 }).toArray();
  const fromCarts = await db.collection('carts').aggregate<{ _id: string; n: number }>([
    { $unwind: '$storeCarts' }, { $unwind: '$storeCarts.items' },
    { $group: { _id: '$storeCarts.items.productId', n: { $sum: 1 } } },
  ], { maxTimeMS: 60_000 }).toArray().catch(() => []);

  const scores = new Map<string, number>();
  for (const e of fromEvents) scores.set(String(e._id), (scores.get(String(e._id)) ?? 0) + e.score);
  for (const c of fromCarts) if (c._id) scores.set(String(c._id), (scores.get(String(c._id)) ?? 0) + c.n * IN_CART_WEIGHT);

  // Keep shopping products only (lookup by _id, in batches)
  const valid = [...scores.keys()].filter(id => ObjectId.isValid(id) && String(new ObjectId(id)) === id);
  const ranked = valid.map(id => ({ id, score: scores.get(id)! })).sort((a, b) => b.score - a.score)
    .slice(0, (s.tier1Size + s.tier2Size) * 2);
  const shopping = new Set<string>();
  for (let i = 0; i < ranked.length; i += 1000) {
    const ids = ranked.slice(i, i + 1000).map(x => new ObjectId(x.id));
    const docs = await db.collection('products_clean').find({ _id: { $in: ids } }, { projection: { _id: 1 }, maxTimeMS: 15_000 }).toArray();
    for (const d of docs) shopping.add(String(d._id));
  }
  const entries = assignTiers(ranked.filter(x => shopping.has(x.id)), s);
  if (!opts.dryRun) await saveTiers(db, entries, now);
  return { entries, events: fromEvents.reduce((n, e) => n + e.n, 0) };
}

/** Writes the tiers; an entry keeps its refresh schedule, a product no longer popular leaves the list. */
export async function saveTiers(db: Db, entries: TierEntry[], now: Date): Promise<void> {
  const col = db.collection<any>(POPULAR_COLLECTION);
  await col.createIndex({ nextRefreshAt: 1, tier: 1 }, { name: 'due' }).catch(() => {});
  for (let i = 0; i < entries.length; i += 500) {
    await col.bulkWrite(entries.slice(i, i + 500).map(e => ({
      updateOne: {
        filter: { _id: e._id },
        update: { $set: { score: e.score, tier: e.tier, intervalHours: e.intervalHours, rankedAt: now }, $setOnInsert: { nextRefreshAt: now } },
        upsert: true,
      },
    })), { ordered: false });
  }
  await col.deleteMany({ rankedAt: { $lt: now } });
}

/** Every offer the scraper can re-read: a scrapable platform with a product URL (the canonical one when known). */
export function refreshOffers(doc: any): Array<{ site: SiteKey; url: string }> {
  return (doc?.retailers ?? [])
    .filter((r: any) => SITE_KEYS.includes(r?.retailerId) && typeof (r.canonicalUrl ?? r.productUrl) === 'string')
    .map((r: any) => ({ site: r.retailerId as SiteKey, url: String(r.canonicalUrl ?? r.productUrl) }));
}

export interface RefreshDeps {
  popular: { find(filter: object, options?: object): { toArray(): Promise<any[]> }; updateOne(filter: object, update: object): Promise<{ matchedCount: number }> };
  products: { findOne(filter: object): Promise<any | null> };
  scrapeProduct(url: string): Promise<ProductData>;
  rehost(bundles: BundledProduct[]): Promise<unknown>;
  push(bundles: BundledProduct[]): Promise<{ updated: number; errors: string[] }>;
  creditsUsed(): number;
  daily: { spent(day: string): Promise<number>; add(day: string, inc: Record<string, number>): Promise<void> };
  accountCredits(): Promise<number | null>;
  now(): Date;
  shouldStop(): boolean;
  log?: Pick<Console, 'log' | 'warn'>;
}

export interface RefreshResult { picked: number; refreshed: number; failed: number; credits: number; end: 'nothing_due' | 'daily_cap' | 'account_floor' | 'time_limit' | 'stopped' | 'off' }

/** One pass over due popular products, tier 1 first. */
export async function runRefreshPass(deps: RefreshDeps, s: RefreshSettings): Promise<RefreshResult> {
  const log = deps.log ?? console;
  const result: RefreshResult = { picked: 0, refreshed: 0, failed: 0, credits: 0, end: 'nothing_due' };
  if (s.dailyCredits <= 0) return { ...result, end: 'off' };
  const started = deps.now().getTime();
  let meter = deps.creditsUsed();
  let lastAccountCheck = 0;
  const record = async (inc: Record<string, number>) => {
    const used = deps.creditsUsed();
    const delta = Math.max(0, used - meter);
    meter = used;
    result.credits += delta;
    await deps.daily.add(uaeDay(deps.now()), { credits: delta, ...inc });
  };
  const stopReason = async (): Promise<RefreshResult['end'] | null> => {
    if (deps.shouldStop()) return 'stopped';
    if (deps.now().getTime() - started >= s.passMinutes * 60_000) return 'time_limit';
    if ((await deps.daily.spent(uaeDay(deps.now()))) >= s.dailyCredits) return 'daily_cap';
    if (deps.now().getTime() - lastAccountCheck >= 10 * 60_000) {
      lastAccountCheck = deps.now().getTime();
      const left = await deps.accountCredits();
      if (left !== null && left < s.minAccountCredits) return 'account_floor';
    }
    return null;
  };

  const refreshOne = async (entry: any) => {
    const now = deps.now();
    // Lease first so a parallel pass skips it; the real next time is set after the attempt
    const leased = await deps.popular.updateOne({ _id: entry._id, nextRefreshAt: entry.nextRefreshAt }, { $set: { nextRefreshAt: new Date(now.getTime() + HOUR) } });
    if (!leased.matchedCount) return;
    result.picked++;
    const next = new Date(now.getTime() + (entry.intervalHours ?? 24) * HOUR);
    const doc = await deps.products.findOne({ _id: new ObjectId(entry._id) });
    const offers = refreshOffers(doc);
    if (!doc || !offers.length) { await deps.popular.updateOne({ _id: entry._id }, { $set: { nextRefreshAt: next, lastError: 'no scrapable offer' } }); return; }
    const scrapedAt = deps.now().toISOString();
    const pages: Array<{ site: SiteKey; data: ProductData }> = [];
    let lastError = '';
    for (const o of offers) {
      try {
        const data = await deps.scrapeProduct(o.url);
        if (data?.price == null && !data?.productName) { lastError = 'unreadable product page'; continue; }
        pages.push({ site: o.site, data: { ...data, productUrl: o.url, scrapedAt } });
      } catch (e: any) {
        if (e?.name === 'ScrapeDoAccountError') throw e;
        lastError = String(e?.message ?? e);
      }
    }
    if (!pages.length) {
      result.failed++;
      await deps.popular.updateOne({ _id: entry._id }, { $set: { nextRefreshAt: next, lastError: lastError.slice(0, 200) } });
      await record({ failed: 1 });
      return;
    }
    const bundle = buildEnrichBundle(doc, pages);
    await deps.rehost([bundle]);
    const pushed = await deps.push([bundle]);
    if (pushed.updated) result.refreshed++; else result.failed++;
    await deps.popular.updateOne({ _id: entry._id }, { $set: { nextRefreshAt: next, lastRefreshedAt: deps.now(), ...(pushed.errors[0] ? { lastError: pushed.errors[0] } : {}) }, ...(pushed.errors[0] ? {} : { $unset: { lastError: '' } }) });
    await record(pushed.updated ? { refreshed: 1 } : { failed: 1 });
  };

  while (true) {
    const stop = await stopReason();
    if (stop) { result.end = stop; break; }
    const due = await deps.popular.find({ nextRefreshAt: { $lte: deps.now() } }, { sort: { tier: 1, nextRefreshAt: 1 }, limit: s.concurrency * 4 }).toArray();
    if (!due.length) { result.end = 'nothing_due'; break; }
    for (let i = 0; i < due.length; i += s.concurrency) {
      const stopNow = await stopReason();
      if (stopNow) { result.end = stopNow; return result; }
      await Promise.all(due.slice(i, i + s.concurrency).map(e => refreshOne(e).catch(err => {
        if (err?.name === 'ScrapeDoAccountError') throw err;
        result.failed++;
        log.warn(`[popular-refresh] ${e._id}: ${err?.message ?? err}`);
      })));
    }
  }
  return result;
}
