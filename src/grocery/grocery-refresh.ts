import { getMongoDb } from '../shared/db/mongo';
import { withRetries } from '../utils/retry';

/**
 * "Refresh after N hours" for grocery: every platform remembers when it last finished each unit it crawls
 * (a Talabat area or store, a noon Minutes / Carrefour Now category, a Deliveroo Hop store) and skips units refreshed
 * within GROCERY_FRESH_HOURS (default 168 = once a week). A capped crawl therefore continues with the units it has not
 * reached yet on the next pass instead of starting from the same ones again.
 *
 * Collection grocery_refresh_state: { _id: "<platform>:<unit>", platform, unit, doneAt, meta? }.
 * `meta` carries what a later pass needs without re-fetching (e.g. a Talabat store's URL and area).
 */

export const GROCERY_REFRESH_COLLECTION = 'grocery_refresh_state';
export const DEFAULT_GROCERY_FRESH_HOURS = 168;
export const DEFAULT_GROCERY_RETRY_HOURS = 6;

/**
 * A unit that failed (the site gave no readable page) waits GROCERY_RETRY_HOURS before it is tried again, doubling
 * with every failure in a row and never longer than the refresh window. Without this a unit that always fails (e.g. a
 * category the shop broke) is "due" on every pass, so the 24/7 loop never reaches "nothing due" and never rests.
 */
export function groceryRetryHours(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.GROCERY_RETRY_HOURS?.trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 && n <= 24 * 30 ? n : DEFAULT_GROCERY_RETRY_HOURS;
}

/** Hours a unit waits after its `failures`-th failure in a row. */
export function retryBackoffHours(failures: number, retryHours: number, freshHours: number): number {
  if (failures <= 0 || retryHours <= 0) return 0;
  const h = retryHours * 2 ** Math.min(failures - 1, 10);
  return Number.isFinite(freshHours) && freshHours > 0 ? Math.min(h, freshHours) : h;
}

/**
 * GROCERY_NEW_ONLY=true: a unit finished once is never crawled again (Infinity), so passes only reach stores and
 * categories not crawled yet — no refreshes until the flag is unset.
 */
export function groceryFreshHours(env: NodeJS.ProcessEnv = process.env): number {
  if (/^(1|true|yes|on)$/i.test(env.GROCERY_NEW_ONLY?.trim() ?? '')) return Number.POSITIVE_INFINITY;
  const raw = env.GROCERY_FRESH_HOURS?.trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 && n <= 24 * 30 ? n : DEFAULT_GROCERY_FRESH_HOURS;
}

export interface RefreshTracker {
  readonly platform: string;
  readonly hours: number;
  /** Finished within the window: skip it this pass */
  isFresh(unit: string): boolean;
  /** Mark a unit finished now (optionally with data a later pass reuses) */
  done(unit: string, meta?: Record<string, unknown>): void;
  /** Mark a unit failed now: it is skipped until its retry wait (see groceryRetryHours) is over */
  failed(unit: string): void;
  /** Store data for a unit without marking it finished (e.g. a store found on an area page). Merged into what is stored. */
  remember(unit: string, meta: Record<string, unknown>): void;
  /** Stored data of one unit */
  metaOf(unit: string): Record<string, unknown> | undefined;
  /** Whether a time (ms) falls within the refresh window */
  withinWindow(atMs: number): boolean;
  /** Stored data of every unit whose name starts with `prefix` */
  metaFor(prefix: string): Array<{ unit: string; meta: Record<string, unknown> }>;
  /** Write pending changes (never throws) */
  save(): Promise<void>;
  readonly skipped: number;
}

interface StateDoc { _id: string; platform: string; unit: string; doneAt?: Date; failedAt?: Date; failures?: number; meta?: Record<string, unknown> }

export interface StateCollection {
  find(filter: object): { toArray(): Promise<any[]> };
  bulkWrite(ops: any[], opts?: object): Promise<unknown>;
}

/** Tracker that never skips and stores nothing (dry runs and tests). */
export function noRefreshTracker(platform: string): RefreshTracker {
  return {
    platform, hours: 0, skipped: 0,
    isFresh: () => false, done: () => {}, failed: () => {}, remember: () => {}, metaFor: () => [], save: async () => {},
    metaOf: () => undefined, withinWindow: () => false,
  };
}

export function createRefreshTracker(platform: string, hours: number, docs: StateDoc[], col: StateCollection | null, now: Date = new Date(), retryHours: number = groceryRetryHours()): RefreshTracker {
  const cutoff = now.getTime() - hours * 3600 * 1000;
  // A failure only counts while it is newer than the unit's last finish
  const waiting = (d: StateDoc | undefined): boolean => {
    if (!d?.failedAt || !d.failures) return false;
    const failedMs = new Date(d.failedAt).getTime();
    if (d.doneAt && new Date(d.doneAt).getTime() >= failedMs) return false;
    const waitH = retryBackoffHours(d.failures, retryHours, hours);
    return waitH > 0 && failedMs + waitH * 3600 * 1000 > now.getTime();
  };
  const state = new Map<string, StateDoc>();
  for (const d of docs) if (d?.unit) state.set(d.unit, d);
  const pending = new Map<string, { doneAt?: Date; failedAt?: Date; failures?: number; meta?: Record<string, unknown> }>();
  let skipped = 0;
  const t: RefreshTracker = {
    platform, hours,
    get skipped() { return skipped; },
    isFresh(unit) {
      if (hours <= 0) return false;
      const d = state.get(unit);
      const at = d?.doneAt;
      const fresh = (!!at && new Date(at).getTime() >= cutoff) || waiting(d);
      if (fresh) skipped++;
      return fresh;
    },
    done(unit, meta) {
      const doneAt = new Date();
      const prev = state.get(unit);
      state.set(unit, { _id: `${platform}:${unit}`, platform, unit, doneAt, failures: 0, meta: meta ?? prev?.meta });
      pending.set(unit, { ...pending.get(unit), doneAt, failures: 0, ...(meta ? { meta } : {}) });
    },
    failed(unit) {
      const failedAt = new Date();
      const prev = state.get(unit);
      // Failures in a row: a finish after the last failure starts the count again
      const inRow = prev?.failedAt && !(prev.doneAt && new Date(prev.doneAt) >= new Date(prev.failedAt)) ? prev.failures ?? 0 : 0;
      const failures = inRow + 1;
      state.set(unit, { _id: `${platform}:${unit}`, platform, unit, doneAt: prev?.doneAt, failedAt, failures, meta: prev?.meta });
      pending.set(unit, { ...pending.get(unit), failedAt, failures });
    },
    remember(unit, meta) {
      const prev = state.get(unit);
      // Merge, so a store found again on an area page keeps its saved crawl progress
      const merged = { ...prev?.meta, ...meta };
      state.set(unit, { _id: `${platform}:${unit}`, platform, unit, doneAt: prev?.doneAt, meta: merged });
      pending.set(unit, { ...pending.get(unit), meta: merged });
    },
    metaOf(unit) {
      return state.get(unit)?.meta;
    },
    withinWindow(atMs) {
      return hours > 0 && Number.isFinite(atMs) && atMs >= cutoff;
    },
    metaFor(prefix) {
      return [...state.values()].filter(d => d.unit.startsWith(prefix) && d.meta).map(d => ({ unit: d.unit, meta: d.meta! }));
    },
    async save() {
      if (!col || !pending.size) { pending.clear(); return; }
      const ops = [...pending.entries()].map(([unit, p]) => ({
        updateOne: {
          filter: { _id: `${platform}:${unit}` },
          update: { $set: { platform, unit, ...(p.doneAt ? { doneAt: p.doneAt } : {}), ...(p.failedAt ? { failedAt: p.failedAt } : {}), ...(p.failures !== undefined ? { failures: p.failures } : {}), ...(p.meta ? { meta: p.meta } : {}) } },
          upsert: true,
        },
      }));
      pending.clear();
      try { await col.bulkWrite(ops, { ordered: false }); } catch (e: any) { console.warn(`[grocery-refresh] state not saved: ${e?.message ?? e}`); }
    },
  };
  return t;
}

/**
 * Tracker for a platform's write run. Throws when the state cannot be read: without it every area and store would be
 * paid for again, and the results could not be saved to the same database anyway. The loop starts the next pass later.
 */
export async function loadRefreshTracker(platform: string, opts: { hours?: number; db?: { collection(name: string): any }; now?: Date; retryWaitsMs?: number[] } = {}): Promise<RefreshTracker> {
  const hours = opts.hours ?? groceryFreshHours();
  try {
    return await withRetries(async () => {
      const db = opts.db ?? (await getMongoDb());
      const col = db.collection(GROCERY_REFRESH_COLLECTION) as StateCollection;
      const docs = await col.find({ platform }).toArray();
      return createRefreshTracker(platform, hours, docs, col, opts.now);
    }, opts.retryWaitsMs ?? [5_000, 20_000], (e: any, wait) =>
      console.warn(`[grocery-refresh] ${platform}: refresh state unavailable (${e?.message ?? e}) — trying again in ${wait / 1000} s`));
  } catch (e: any) {
    throw new Error(`${platform}: refresh state unavailable (${e?.message ?? e}) — not crawling, everything would be paid for again`);
  }
}
