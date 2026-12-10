/**
 * Discovery yield per search (catalog key: keyword × sort × price band, or a listing URL).
 *
 * After every category the bulk run records how many listing pages it paid for and how many products it inserted.
 * Each key keeps an exponentially weighted "new products per listing page". Before a run, categories are ordered by
 * that yield (unexplored searches get an optimistic prior so they are tried), and searches that keep returning
 * mostly known products are rested with a growing back-off, so credits go where new products still are.
 *
 * Collection: shopping_query_stats { _id: key, runs, pages, found, inserted, ema, lowStreak, restUntil, lastRunAt }
 */
import type { CatalogCategory } from './shopping-bulk';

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
  resting: number;
  unexplored: number;
}

/**
 * Drops searches that are resting and orders the rest by expected yield (highest first). Ties keep catalog order,
 * so a fresh deployment behaves like before until stats exist.
 */
export function prioritizeCategories(categories: CatalogCategory[], stats: Map<string, QueryStats>, now: Date, policy: QueryPolicy = DEFAULT_QUERY_POLICY): PrioritizeResult {
  let resting = 0;
  let unexplored = 0;
  const kept: Array<{ c: CatalogCategory; score: number; i: number }> = [];
  categories.forEach((c, i) => {
    const s = stats.get(c.key);
    if (!s) unexplored++;
    if (s?.restUntil && new Date(s.restUntil).getTime() > now.getTime()) { resting++; return; }
    kept.push({ c, score: scoreOf(s, policy), i });
  });
  kept.sort((a, b) => b.score - a.score || a.i - b.i);
  return { categories: kept.map(k => k.c), resting, unexplored };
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
