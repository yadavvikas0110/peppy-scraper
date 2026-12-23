/**
 * Price history: one point per CHANGE of an offer's price, discount or stock, in the MongoDB time-series collection
 * `price_history` (shared by products_clean and grocery_products; `meta.c` names the collection).
 *
 * Only changes are stored, not every sighting: a product whose price never moves costs nothing, and the price at any
 * moment is the last point before it (or the product's current price when there is none). That keeps the write volume
 * to the number of real price changes on a single, busy server.
 *
 * Off unless PRICE_HISTORY_ENABLED=1. Recording never throws and never delays a push for long: a failure is logged
 * once and the push carries on — price history is a side record, the product write is what matters.
 */
import type { Collection, Db, MongoClient } from 'mongodb';

export const PRICE_HISTORY_COLLECTION = 'price_history';
export const DEFAULT_PRICE_HISTORY_DAYS = 400;

export interface PriceObservation {
  ts: Date;
  /** p: product _id, r: retailerId, c: collection the product lives in */
  meta: { p: unknown; r: string; c: string };
  price: number;
  originalPrice?: number;
  inStock: boolean;
}

const priceOf = (o: any): number | null => (typeof o?.price === 'number' && o.price > 0 ? o.price : null);
const inStockOf = (o: any): boolean => (o?.stockStatus ? o.stockStatus !== 'unavailable' : o?.inStock !== false);
const originalOf = (o: any): number | undefined => (typeof o?.originalPrice === 'number' && o.originalPrice > 0 ? o.originalPrice : undefined);

/** Pure: the points to store for one product write — offers that are new, or whose price, discount or stock changed. */
export function priceObservations(productId: unknown, before: any[] | undefined, after: any[] | undefined, collection: string, now: Date): PriceObservation[] {
  if (productId === undefined || productId === null) return [];
  const out: PriceObservation[] = [];
  for (const offer of after ?? []) {
    const price = priceOf(offer);
    if (price === null || offer?.isStale === true || !offer?.retailerId) continue;
    const prev = (before ?? []).find(r => r?.retailerId === offer.retailerId);
    const changed = !prev
      || priceOf(prev) !== price
      || originalOf(prev) !== originalOf(offer)
      || inStockOf(prev) !== inStockOf(offer);
    if (!changed) continue;
    const point: PriceObservation = { ts: now, meta: { p: productId, r: String(offer.retailerId), c: collection }, price, inStock: inStockOf(offer) };
    const original = originalOf(offer);
    if (original !== undefined) point.originalPrice = original;
    out.push(point);
  }
  return out;
}

export interface PriceHistorySink {
  record(points: PriceObservation[]): Promise<void>;
}

export interface PriceHistorySettings { enabled: boolean; retentionDays: number }

export function priceHistorySettings(env: NodeJS.ProcessEnv = process.env): PriceHistorySettings {
  const days = Number(env.PRICE_HISTORY_RETENTION_DAYS?.trim() || DEFAULT_PRICE_HISTORY_DAYS);
  return {
    enabled: /^(1|true|yes|on)$/i.test(env.PRICE_HISTORY_ENABLED?.trim() ?? ''),
    retentionDays: Number.isFinite(days) && days >= 30 ? Math.round(days) : DEFAULT_PRICE_HISTORY_DAYS,
  };
}

/** Creates the time-series collection on first use (it is new and empty, so its index costs nothing to build). */
export async function ensurePriceHistoryCollection(db: Db, retentionDays: number): Promise<Collection> {
  const exists = await db.listCollections({ name: PRICE_HISTORY_COLLECTION }, { nameOnly: true }).toArray();
  if (!exists.length) {
    await db.createCollection(PRICE_HISTORY_COLLECTION, {
      timeseries: { timeField: 'ts', metaField: 'meta', granularity: 'hours' },
      expireAfterSeconds: retentionDays * 86400,
    }).catch((e: any) => { if (e?.code !== 48) throw e; }); // 48: created meanwhile by another process
  }
  const col = db.collection(PRICE_HISTORY_COLLECTION);
  await col.createIndex({ 'meta.p': 1, 'meta.r': 1, ts: -1 }, { name: 'product_retailer_ts' });
  return col;
}

/** One sink per database: the collection is checked once per process. */
export function createPriceHistorySink(db: Db, settings: PriceHistorySettings, log: Pick<Console, 'warn'> = console): PriceHistorySink {
  let ready: Promise<Collection | null> | null = null;
  let warned = false;
  const warnOnce = (msg: string) => { if (!warned) { warned = true; log.warn(`[price-history] ${msg} — price history is skipped, the push is not affected`); } };
  const collection = () => (ready ??= ensurePriceHistoryCollection(db, settings.retentionDays).catch((e: any) => {
    warnOnce(`collection not ready: ${e?.message ?? e}`);
    return null;
  }));
  return {
    async record(points) {
      if (!points.length) return;
      try {
        const col = await collection();
        if (!col) return;
        await col.insertMany(points, { ordered: false });
      } catch (e: any) {
        warnOnce(`write failed: ${e?.message ?? e}`);
      }
    },
  };
}

const sinks = new WeakMap<object, Map<string, PriceHistorySink>>();

/** The sink for the database a products collection lives in, or null when price history is off or unknown here. */
export function priceHistoryFor(col: { client?: MongoClient; dbName?: string }, env: NodeJS.ProcessEnv = process.env): PriceHistorySink | null {
  const settings = priceHistorySettings(env);
  if (!settings.enabled || !col?.client || !col.dbName) return null;
  let byDb = sinks.get(col.client);
  if (!byDb) { byDb = new Map(); sinks.set(col.client, byDb); }
  let sink = byDb.get(col.dbName);
  if (!sink) { sink = createPriceHistorySink(col.client.db(col.dbName), settings); byDb.set(col.dbName, sink); }
  return sink;
}

/** Median price of one offer over the last `days`, from price history (null when there are fewer than 3 points). */
export async function historyMedian(db: Db, productId: unknown, retailerId: string, now: Date, days = 30): Promise<number | null> {
  const points = await db.collection(PRICE_HISTORY_COLLECTION)
    .find({ 'meta.p': productId, 'meta.r': retailerId, ts: { $gte: new Date(now.getTime() - days * 86400_000) } }, { projection: { price: 1 }, maxTimeMS: 2000 })
    .sort({ ts: -1 }).limit(60).toArray();
  const prices = points.map(p => p.price).filter((n): n is number => typeof n === 'number' && n > 0).sort((a, b) => a - b);
  if (prices.length < 3) return null;
  const mid = Math.floor(prices.length / 2);
  return prices.length % 2 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2;
}
