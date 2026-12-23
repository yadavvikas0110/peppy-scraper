/**
 * Discovery yield per search (catalog key: keyword × sort × price band, or a listing URL).
 *
 * After every category the bulk run records how many listing pages it paid for and how many products it inserted.
 * Each key keeps an exponentially weighted "new products per listing page". Before a run, categories are ordered by
 * that yield (unexplored searches get an optimistic prior so they are tried), and searches that keep returning
 * mostly known products are rested with a growing back-off, so credits go where new products still are.
 *
 * Yield is kept per search AND platform (`<key>@<platform>`): the same keyword can be exhausted on one platform and
 * still full of new products on another, and a platform switched off for a while must not inherit the other
 * platforms' low yield. Ordering is a fair share: platforms take turns, each picking its own best search next, so
 * one platform with deep, high-yield pages (Noon category pages) never keeps the others from running.
 *
 * Collection: shopping_query_stats { _id: "<key>@<platform>", runs, pages, found, inserted, ema, lowStreak, restUntil, lastRunAt }
 * (older documents keyed by the bare catalog key are still read for single-platform listing-URL entries, whose
 * history was only ever that one platform)
 */
import type { CatalogCategory } from './shopping-bulk';
import type { SiteKey } from '../config/sites';

export const QUERY_STATS_COLLECTION = 'shopping_query_stats';

export interface QueryStats {
  _id: string;
  runs: number;
  pages: number;
  found: number;
  inserted: number;
  /** EMA of inserted per listing page */
  ema: number | null;
  /** runs in a row below the low-yield threshold */
  lowStreak: number;
  restUntil: Date | null;
  lastRunAt: Date | null;
  lastPages?: number;
  lastInserted?: number;
}

export interface QueryPolicy {
  /** weight of the newest run in the EMA (0–1) */
  alpha: number;
  /** below this many new products per page a run counts as low-yield */
  minYield: number;
  /** score of a search never run (new products per page) — higher than typical so it is explored early */
  prior: number;
  /** rest = baseRestHours × 2^(lowStreak−1), capped at maxRestHours */
  baseRestHours: number;
  maxRestHours: number;
}

export const DEFAULT_QUERY_POLICY: QueryPolicy = { alpha: 0.5, minYield: 1, prior: 8, baseRestHours: 24, maxRestHours: 24 * 30 };

export function queryPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): QueryPolicy {
  const num = (name: string, def: number, min: number, max: number) => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return def;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a number between ${min} and ${max}`);
    return n;
  };
  return {
    alpha: num('SHOPPING_QUERY_EMA_ALPHA', DEFAULT_QUERY_POLICY.alpha, 0.05, 1),
    minYield: num('SHOPPING_QUERY_MIN_YIELD', DEFAULT_QUERY_POLICY.minYield, 0, 100),
    prior: num('SHOPPING_QUERY_PRIOR', DEFAULT_QUERY_POLICY.prior, 0, 100),
    baseRestHours: num('SHOPPING_QUERY_REST_HOURS', DEFAULT_QUERY_POLICY.baseRestHours, 1, 24 * 90),
    maxRestHours: num('SHOPPING_QUERY_MAX_REST_HOURS', DEFAULT_QUERY_POLICY.maxRestHours, 1, 24 * 365),
  };
}

export interface QueryOutcome {
  /** listing pages paid for */
  pages: number;
  /** products collected (cards or product pages) */
  found: number;
  /** products that were new to the database */
  inserted: number;
}

/** Pure: the stats after one more run. A run without listing pages (resumed from a checkpoint) changes only the counters. */
export function nextStats(prev: QueryStats | null, key: string, o: QueryOutcome, now: Date, policy: QueryPolicy = DEFAULT_QUERY_POLICY): QueryStats {
  const base: QueryStats = prev ?? { _id: key, runs: 0, pages: 0, found: 0, inserted: 0, ema: null, lowStreak: 0, restUntil: null, lastRunAt: null };
  const out: QueryStats = {
    ...base,
    runs: base.runs + 1,
    pages: base.pages + o.pages,
    found: base.found + o.found,
    inserted: base.inserted + o.inserted,
    lastRunAt: now,
    lastPages: o.pages,
    lastInserted: o.inserted,
  };
  if (o.pages <= 0) return out;
  const sample = o.inserted / o.pages;
  out.ema = base.ema === null ? sample : policy.alpha * sample + (1 - policy.alpha) * base.ema;
  if (sample < policy.minYield) {
    out.lowStreak = base.lowStreak + 1;
    const hours = Math.min(policy.maxRestHours, policy.baseRestHours * 2 ** (out.lowStreak - 1));
    out.restUntil = new Date(now.getTime() + hours * 3600 * 1000);
  } else {
    out.lowStreak = 0;
    out.restUntil = null;
  }
  return out;
}

/** Expected new products per listing page for ordering; never-run searches get the prior. */
export function scoreOf(stats: QueryStats | undefined, policy: QueryPolicy = DEFAULT_QUERY_POLICY): number {
  return stats?.ema ?? policy.prior;
}

export interface PrioritizeResult {
  categories: CatalogCategory[];
  /** searches left out entirely: resting on every one of their platforms */
  resting: number;
  /** searches never run on any of their platforms */
  unexplored: number;
  /** search × platform pairs left out because that platform rests the search (the search may still run elsewhere) */
  restingPlatforms?: number;
}

/** Stats document id for one search on one platform. */
export function platformStatsKey(key: string, platform: string): string {
  return `${key}@${platform}`;
}

/** Every stats id prioritizeCategories may read for these categories. */
export function statsKeysFor(categories: CatalogCategory[]): string[] {
  const keys = new Set<string>();
  for (const c of categories) {
    for (const p of c.platforms) keys.add(platformStatsKey(c.key, p));
    if (legacyApplies(c)) keys.add(c.key);
  }
  return [...keys];
}

/** A bare-key stats document only ever described a listing-URL entry's one platform (the catalog allows no other). */
function legacyApplies(c: CatalogCategory): boolean {
  return !!c.listingUrl && c.platforms.length === 1;
}

function statsFor(c: CatalogCategory, platform: SiteKey, stats: Map<string, QueryStats>): QueryStats | undefined {
  return stats.get(platformStatsKey(c.key, platform)) ?? (legacyApplies(c) ? stats.get(c.key) : undefined);
}

/**
 * Orders the searches for a pass.
 *  • per platform: a search resting on that platform is left off it (the search runs on its other platforms only);
 *    a search resting everywhere is left out
 *  • each platform ranks its searches by its own yield (never-run ones get the prior)
 *  • platforms take turns: each turn, the next platform adds its best search not yet added (with every non-resting
 *    platform of that search). So a 100-search chunk on two platforms holds about 50 of each platform's best.
 */
export function prioritizeCategories(categories: CatalogCategory[], stats: Map<string, QueryStats>, now: Date, policy: QueryPolicy = DEFAULT_QUERY_POLICY): PrioritizeResult {
  let resting = 0;
  let unexplored = 0;
  let restingPlatforms = 0;
  const kept: CatalogCategory[] = [];
  const queues = new Map<SiteKey, Array<{ idx: number; score: number }>>();
  categories.forEach(c => {
    const open: SiteKey[] = [];
    const scores: number[] = [];
    let seen = false;
    for (const p of c.platforms) {
      const s = statsFor(c, p, stats);
      if (s) seen = true;
      if (s?.restUntil && new Date(s.restUntil).getTime() > now.getTime()) { restingPlatforms++; continue; }
      open.push(p);
      scores.push(scoreOf(s, policy));
    }
    if (!seen) unexplored++;
    if (!open.length) { resting++; return; }
    const idx = kept.length;
    kept.push(open.length === c.platforms.length ? c : { ...c, platforms: open });
    open.forEach((p, k) => {
      if (!queues.has(p)) queues.set(p, []);
      queues.get(p)!.push({ idx, score: scores[k] });
    });
  });
  for (const q of queues.values()) q.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const order: CatalogCategory[] = [];
  const added = new Set<number>();
  const cursors = new Map<SiteKey, number>([...queues.keys()].map(p => [p, 0]));
  const turns = [...queues.keys()];
  while (order.length < kept.length) {
    let progressed = false;
    for (const p of turns) {
      const q = queues.get(p)!;
      let at = cursors.get(p)!;
      while (at < q.length && added.has(q[at].idx)) at++;
      if (at < q.length) { added.add(q[at].idx); order.push(kept[q[at].idx]); at++; progressed = true; }
      cursors.set(p, at);
    }
    if (!progressed) break;
  }
  return { categories: order, resting, unexplored, restingPlatforms };
}

interface StatsCollection {
  find(filter: object, options?: object): { toArray(): Promise<any[]> };
  findOne(filter: object): Promise<any>;
  replaceOne(filter: object, doc: object, options?: object): Promise<unknown>;
}

export function createQueryStatsStore(col: StatsCollection, policy: QueryPolicy = DEFAULT_QUERY_POLICY) {
  return {
    async load(keys: string[]): Promise<Map<string, QueryStats>> {
      const out = new Map<string, QueryStats>();
      for (let i = 0; i < keys.length; i += 5000) {
        for (const d of await col.find({ _id: { $in: keys.slice(i, i + 5000) } }).toArray()) out.set(String(d._id), d as QueryStats);
      }
      return out;
    },
    /** Never throws: statistics must not fail a run. */
    async record(key: string, outcome: QueryOutcome, now: Date = new Date()): Promise<void> {
      try {
        const prev = (await col.findOne({ _id: key })) as QueryStats | null;
        await col.replaceOne({ _id: key }, nextStats(prev, key, outcome, now, policy), { upsert: true });
      } catch (e: any) {
        console.warn(`[query-stats] ${key}: not recorded (${e?.message ?? e})`);
      }
    },
  };
}
export type QueryStatsStore = ReturnType<typeof createQueryStatsStore>;
