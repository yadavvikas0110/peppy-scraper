/**
 * Statistical price check: a price that moves implausibly far from the stored one (a 90% "drop" from a parser reading
 * the instalment price, a 10× rise from a pack price) is flagged, and in hold mode not shown until it is confirmed.
 *
 *   PRICE_GUARD_MODE=off   (default) nothing changes
 *   PRICE_GUARD_MODE=log   suspect prices are recorded in `price_anomalies` and logged; prices are written as before
 *   PRICE_GUARD_MODE=hold  as log, and the offer keeps its stored price; the suspect price waits in `pendingPrice`
 *                          and is accepted once it is seen again after PRICE_GUARD_CONFIRM_HOURS (a real change
 *                          persists, a misread usually does not)
 *
 * A suspect price is still accepted at once when it is the stored "was" price (a sale ending) or close to the offer's
 * 30-day median in price history. Stock and every other field are always written; only the price fields are held.
 */
import type { Db } from 'mongodb';
import { historyMedian } from './price-history';

export type PriceGuardMode = 'off' | 'log' | 'hold';
export const PRICE_ANOMALIES_COLLECTION = 'price_anomalies';

export interface PriceGuardSettings {
  mode: PriceGuardMode;
  /** new / stored below this is suspect (0.3 = a drop of more than 70%) */
  minRatio: number;
  /** new / stored above this is suspect (4 = more than 4×) */
  maxRatio: number;
  /** A held price is accepted when seen again at least this long after it first appeared */
  confirmMs: number;
  /** Prices below this are never plausible (AED) */
  minPrice: number;
}

function num(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  const n = raw ? Number(raw) : def;
  return Number.isFinite(n) && n >= min && n <= max ? n : def;
}

export function priceGuardSettings(env: NodeJS.ProcessEnv = process.env): PriceGuardSettings {
  const raw = env.PRICE_GUARD_MODE?.trim().toLowerCase();
  const mode: PriceGuardMode = raw === 'log' || raw === 'hold' ? raw : 'off';
  return {
    mode,
    minRatio: num(env, 'PRICE_GUARD_MIN_RATIO', 0.3, 0.01, 0.99),
    maxRatio: num(env, 'PRICE_GUARD_MAX_RATIO', 4, 1.01, 100),
    confirmMs: num(env, 'PRICE_GUARD_CONFIRM_HOURS', 6, 0, 24 * 14) * 3600_000,
    minPrice: num(env, 'PRICE_GUARD_MIN_PRICE', 0.5, 0, 100),
  };
}

/** Pure: why a price change looks wrong, or null when it is plausible. */
export function suspectReason(stored: number, incoming: number, s: Pick<PriceGuardSettings, 'minRatio' | 'maxRatio' | 'minPrice'>): string | null {
  if (incoming < s.minPrice) return 'below_min_price';
  const ratio = incoming / stored;
  if (ratio < s.minRatio) return `drop_${Math.round((1 - ratio) * 100)}pct`;
  if (ratio > s.maxRatio) return `rise_${ratio.toFixed(1)}x`;
  return null;
}

const near = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance * Math.max(a, b);

export interface PriceSuspect {
  productId: unknown;
  name?: string;
  retailerId: string;
  storedPrice: number;
  price: number;
  reason: string;
  action: 'held' | 'logged' | 'confirmed';
  at: Date;
}

export interface GuardOutcome {
  /** Offers to write instead of the incoming ones (hold mode), or null when nothing was changed */
  retailers: any[] | null;
  suspects: PriceSuspect[];
}

/**
 * Checks every offer of one product write against the stored offer of the same retailer.
 * `median` (optional) gives the offer's 30-day median from price history.
 */
export async function guardOffers(
  base: any,
  next: any[] | undefined,
  now: Date,
  s: PriceGuardSettings,
  median?: (productId: unknown, retailerId: string) => Promise<number | null>,
): Promise<GuardOutcome> {
  const outcome: GuardOutcome = { retailers: null, suspects: [] };
  if (s.mode === 'off' || !Array.isArray(next) || !base) return outcome;
  const stored: any[] = base.retailers ?? [];
  let changed = false;
  const result = [];
  for (const offer of next) {
    const prev = stored.find(r => r?.retailerId === offer?.retailerId);
    const storedPrice = typeof prev?.price === 'number' && prev.price > 0 ? prev.price : null;
    const price = typeof offer?.price === 'number' ? offer.price : null;
    // Untouched offers (the same stored object) and offers without two prices to compare pass through
    if (offer === prev || storedPrice === null || price === null || price === storedPrice) {
      if (price === storedPrice && offer?.pendingPrice && offer !== prev) { const { pendingPrice, ...rest } = offer; result.push(rest); changed = true; continue; }
      result.push(offer);
      continue;
    }
    let reason = suspectReason(storedPrice, price, s);
    if (reason && typeof prev.originalPrice === 'number' && near(price, prev.originalPrice, 0.05)) reason = null; // sale ended
    if (reason && median) {
      const m = await median(base._id, offer.retailerId).catch(() => null);
      if (m && price >= m * 0.6 && price <= m * 1.6) reason = null;
    }
    if (!reason) {
      if (offer.pendingPrice) { const { pendingPrice, ...rest } = offer; result.push(rest); changed = true; } else result.push(offer);
      continue;
    }
    const pending = prev.pendingPrice;
    const samePending = pending && typeof pending.price === 'number' && near(pending.price, price, 0.02);
    const firstSeen = samePending && pending.firstSeenAt ? new Date(pending.firstSeenAt) : now;
    const confirmed = samePending && now.getTime() - firstSeen.getTime() >= s.confirmMs;
    const suspect: PriceSuspect = { productId: base._id, name: base.name, retailerId: offer.retailerId, storedPrice, price, reason, at: now,
      action: s.mode !== 'hold' ? 'logged' : confirmed ? 'confirmed' : 'held' };
    outcome.suspects.push(suspect);
    if (s.mode !== 'hold' || confirmed) {
      if (offer.pendingPrice) { const { pendingPrice, ...rest } = offer; result.push(rest); changed = true; } else result.push(offer);
      continue;
    }
    // Hold: keep the stored price fields, write everything else of this sighting
    const held: any = { ...offer, price: storedPrice,
      pendingPrice: { price, ...(typeof offer.originalPrice === 'number' ? { originalPrice: offer.originalPrice } : {}), firstSeenAt: firstSeen, lastSeenAt: now, reason } };
    if (typeof prev.originalPrice === 'number') held.originalPrice = prev.originalPrice; else delete held.originalPrice;
    result.push(held);
    changed = true;
  }
  if (changed) outcome.retailers = result;
  return outcome;
}

export interface PriceGuard {
  settings: PriceGuardSettings;
  check(base: any, next: any[] | undefined, now: Date): Promise<GuardOutcome>;
  report(suspects: PriceSuspect[], collection: string): Promise<void>;
}

/** A guard writing anomalies (and reading history medians) in `db`; never throws. */
export function createPriceGuard(db: Db | null, settings: PriceGuardSettings, opts: { useHistory?: boolean; log?: Pick<Console, 'warn'> } = {}): PriceGuard {
  const log = opts.log ?? console;
  let indexed: Promise<unknown> | null = null;
  let warned = false;
  const medianOf = db && opts.useHistory
    ? (productId: unknown, retailerId: string) => historyMedian(db, productId, retailerId, new Date())
    : undefined;
  return {
    settings,
    check: (base, next, now) => guardOffers(base, next, now, settings, medianOf),
    async report(suspects, collection) {
      if (!suspects.length) return;
      const held = suspects.filter(x => x.action === 'held').length;
      log.warn(`[price-guard] ${suspects.length} suspect price(s) in ${collection} (${held} held), e.g. ` +
        suspects.slice(0, 3).map(x => `${x.retailerId} ${x.storedPrice}→${x.price} (${x.reason}, ${x.action})`).join('; '));
      if (!db) return;
      try {
        const col = db.collection(PRICE_ANOMALIES_COLLECTION);
        indexed ??= col.createIndex({ at: 1 }, { name: 'ttl_90d', expireAfterSeconds: 90 * 86400 }).catch(() => {});
        await indexed;
        await col.insertMany(suspects.map(x => ({ ...x, collection })), { ordered: false });
      } catch (e: any) {
        if (!warned) { warned = true; log.warn(`[price-guard] anomalies not saved: ${e?.message ?? e} — the push is not affected`); }
      }
    },
  };
}

const guards = new WeakMap<object, Map<string, PriceGuard>>();

/** The guard for the database a products collection lives in, or null when the check is off. */
export function priceGuardFor(col: { client?: any; dbName?: string }, env: NodeJS.ProcessEnv = process.env): PriceGuard | null {
  const settings = priceGuardSettings(env);
  if (settings.mode === 'off') return null;
  const useHistory = /^(1|true|yes|on)$/i.test(env.PRICE_HISTORY_ENABLED?.trim() ?? '');
  if (!col?.client || !col.dbName) return createPriceGuard(null, settings);
  let byDb = guards.get(col.client);
  if (!byDb) { byDb = new Map(); guards.set(col.client, byDb); }
  let guard = byDb.get(col.dbName);
  if (!guard) { guard = createPriceGuard(col.client.db(col.dbName), settings, { useHistory }); byDb.set(col.dbName, guard); }
  return guard;
}
