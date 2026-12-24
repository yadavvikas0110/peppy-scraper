/**
 * Background product-page enrichment with a daily Scrape.do credit cap.
 *
 * Listing-only ingest (SHOPPING_BULK_LISTING_ONLY) saves Amazon/Noon products from search-result cards: title, price,
 * 1–3 images, sometimes a rating — no description, brand, barcode or gallery, and almost never a price comparison
 * (cross-retailer matching needs brand / model / barcode). This job works through those products on its own:
 *
 *   1. picks products that still hold a listing-level offer (`retailers.detailLevel: 'listing'`), comparison-heavy
 *      categories first (SHOPPING_ENRICH_CATEGORIES), and leases each one so parallel workers never double-scrape;
 *   2. reads the product page of every listing offer through Scrape.do;
 *   3. uploads the page gallery to S3 now (no imagesPending) and writes the product through the normal push pipeline
 *      into the SAME document (description, brand, barcode, gallery, rating; the offer's detailLevel is cleared and the
 *      product is flagged for the backend's category / variant mapping). The job never inserts products;
 *   4. price comparison: looks for the same product stored from ANOTHER retailer (same barcode, or the guarded
 *      brand + model match of services/cross-match.ts) and merges the two documents into the older one. The removed
 *      document is kept in `product_merges` (full snapshot + the id it went into) so links and carts still resolve
 *      (backend) and a merge can be undone.
 *
 * Credits: every Scrape.do credit this process spends (pages and images) is added to `shopping_enrich_daily` (UAE day);
 * no new product starts once the day's total reaches SHOPPING_ENRICH_DAILY_CREDITS (the products already in flight
 * finish, so a pass can overshoot by about concurrency × one product's cost). The job also stops when the Scrape.do
 * account falls below SHOPPING_ENRICH_MIN_ACCOUNT_CREDITS, so it never eats the credits discovery needs.
 */
import type { SiteKey } from '../config/sites';
import type { BundledProduct, ProductData } from '../parsers/types';
import { buildOffer, withBrand } from '../services/bundler.service';
import { crossMatchKeys, findCrossRetailerMatch } from '../services/cross-match';
import { derivePricing } from '../cron/push-pipeline';
import { listingOffers } from './shopping-enrich';

export const ENRICH_DAILY_COLLECTION = 'shopping_enrich_daily';
export const PRODUCT_MERGES_COLLECTION = 'product_merges';
export const ENRICH_INDEX_NAME = 'enrich_backlog';

const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;

/** Categories where the same item is most often sold by several retailers (price comparison pays off first). */
export const DEFAULT_ENRICH_CATEGORIES = ['Electronics', 'Personal Care', 'Home & Kitchen', 'Baby & Kids', 'Fitness & Sports', 'Office', 'Pharmacy'];

// ── Settings ──────────────────────────────────────────────────────────────────

export interface EnrichJobSettings {
  /** Scrape.do credits per UAE day for this job (pages + images). 0 = enrich nothing. */
  dailyCredits: number;
  /** Stop when the Scrape.do account has fewer credits left than this (keeps credits for discovery) */
  minAccountCredits: number;
  /** Products in flight at once */
  concurrency: number;
  /** A pass ends after this many minutes (the 24/7 loop starts the next one) */
  passMinutes: number;
  /** Enriched first, in this order; every other category after them */
  categories: string[];
  /** Merge a product with the same product stored from another retailer (price comparison) */
  merge: boolean;
  /** Give up on a product after this many failed attempts (it is retried after 30 days) */
  maxAttempts: number;
}

function intSetting(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer ${min}–${max} (got "${raw}")`);
  return n;
}

export function enrichJobSettings(env: NodeJS.ProcessEnv = process.env, overrides: Partial<EnrichJobSettings> = {}): EnrichJobSettings {
  const categories = env.SHOPPING_ENRICH_CATEGORIES?.trim()
    ? env.SHOPPING_ENRICH_CATEGORIES.split(',').map(s => s.trim()).filter(Boolean)
    : DEFAULT_ENRICH_CATEGORIES;
  return {
    dailyCredits: intSetting(env, 'SHOPPING_ENRICH_DAILY_CREDITS', 50_000, 0, 10_000_000),
    minAccountCredits: intSetting(env, 'SHOPPING_ENRICH_MIN_ACCOUNT_CREDITS', 50_000, 0, 100_000_000),
    concurrency: intSetting(env, 'SHOPPING_ENRICH_JOB_CONCURRENCY', 16, 1, 64),
    passMinutes: intSetting(env, 'SHOPPING_ENRICH_PASS_MINUTES', 60, 1, 24 * 60),
    categories,
    merge: !/^(0|false|no|off)$/i.test(env.SHOPPING_ENRICH_MERGE?.trim() ?? ''),
    maxAttempts: intSetting(env, 'SHOPPING_ENRICH_MAX_ATTEMPTS', 3, 1, 10),
    ...overrides,
  };
}

/** UAE calendar day (Asia/Dubai, no DST) — same day boundary as the shopping run statistics. */
export const uaeDay = (d: Date) => new Date(d.getTime() + 4 * HOUR_MS).toISOString().slice(0, 10);

// ── Selection ─────────────────────────────────────────────────────────────────

/** Products still holding a search-card offer whose page is due (never tried, lease expired, or retry time reached). */
export function dueFilter(now: Date): Record<string, unknown> {
  return { 'retailers.detailLevel': 'listing', $or: [{ enrichNextAt: null }, { enrichNextAt: { $lte: now } }] };
}

/** Partial index over the backlog only: a product leaves it as soon as its page is read (detailLevel cleared). */
export const ENRICH_INDEX = {
  key: { category: 1, enrichNextAt: 1 },
  options: { name: ENRICH_INDEX_NAME, partialFilterExpression: { 'retailers.detailLevel': 'listing' } },
};

/** When to try again after a failed attempt (attempt is 1-based). */
export function retryAt(now: Date, attempt: number, maxAttempts: number, notFound: boolean): Date {
  if (notFound || attempt >= maxAttempts) return new Date(now.getTime() + 30 * DAY_MS);
  return new Date(now.getTime() + [6, 24, 72][Math.min(attempt, 3) - 1] * HOUR_MS);
}

// ── Building the update from product pages ────────────────────────────────────

/**
 * One bundle for a stored product from its product page(s), without the bundler's OpenAI tagging (the product keeps
 * its tags) — the offers keep the stored listing URL, so the push matches the SAME document by marketplace id.
 */
export function buildEnrichBundle(doc: any, pages: Array<{ site: SiteKey; data: ProductData }>): BundledProduct {
  const offers = pages.map(({ site, data }) => buildOffer(site, data));
  const brand = pages.map(p => p.data.brand).find(b => !!b?.trim()) ?? null;
  const title = pages.map(p => p.data.productName).find(n => !!n?.trim()) ?? doc.name;
  const gallery = pages
    .map(p => (p.data.imageUrls?.length ? p.data.imageUrls : p.data.imageUrl ? [p.data.imageUrl] : []))
    .sort((a, b) => b.length - a.length)[0] ?? [];
  const rated = offers.filter(o => o.ratings !== null).sort((a, b) => (b.reviewCount ?? -1) - (a.reviewCount ?? -1))[0];
  const prices = offers.map(o => o.price).filter((p): p is number => typeof p === 'number' && p > 0);
  return {
    name: withBrand(title, brand),
    description: pages.map(p => p.data.description).find(d => !!d?.trim()) ?? null,
    category: doc.category ?? 'General',
    broadCategory: doc.category ?? 'General',
    subCategory: doc.subcategory ?? 'General',
    tags: [],
    images: gallery.filter(Boolean),
    lowestPrice: prices.length ? Math.min(...prices) : null,
    highestPrice: prices.length ? Math.max(...prices) : null,
    rating: rated?.ratings ?? null,
    reviewCount: rated?.reviewCount ?? null,
    retailerCount: offers.length,
    retailers: offers,
    ...(brand ? { brand } : {}),
    ...(pages.find(p => p.data.sku)?.data.sku ? { sku: pages.find(p => p.data.sku)!.data.sku! } : {}),
  };
}

// ── Cross-retailer merge (price comparison) ───────────────────────────────────

const retailerIds = (doc: any) => new Set<string>((doc?.retailers ?? []).map((r: any) => r?.retailerId).filter(Boolean));

/** Candidate query for `doc` on other retailers: same barcode or same brand + model key (all indexed). */
export function mergeCandidateQuery(doc: any): Record<string, unknown> | null {
  if (doc?.category === 'Groceries') return null;
  const gtins = [...new Set<string>([...(doc.gtins ?? []), ...(doc.retailers ?? []).map((r: any) => r?.gtin).filter(Boolean)])];
  const keys = [...new Set<string>([...(doc.matchKeys ?? []), ...crossMatchKeys(doc.name, doc.brand)])];
  const or: Record<string, unknown>[] = [];
  if (gtins.length) or.push({ gtins: { $in: gtins } }, { 'retailers.gtin': { $in: gtins } });
  if (keys.length) or.push({ matchKeys: { $in: keys } });
  return or.length ? { _id: { $ne: doc._id }, $or: or } : null;
}

/**
 * The stored product that is `doc` on another retailer, or null. Barcode first, then the guarded fuzzy match
 * (brand, model, variant, title similarity, price ratio). A candidate that shares any retailer with `doc` is never
 * merged: one document keeps one offer per retailer, so that would drop a listing.
 */
export function pickMergePartner(doc: any, candidates: any[]): any | null {
  const mine = retailerIds(doc);
  const eligible = candidates.filter(c =>
    String(c?._id) !== String(doc._id) && c?.category !== 'Groceries' && ![...retailerIds(c)].some(r => mine.has(r)));
  if (!eligible.length) return null;
  const gtins = [...new Set<string>([...(doc.gtins ?? []), ...(doc.retailers ?? []).map((r: any) => r?.gtin).filter(Boolean)])];
  return findCrossRetailerMatch({
    name: doc.name,
    brand: doc.brand,
    gtins,
    matchKeys: [...new Set<string>([...(doc.matchKeys ?? []), ...crossMatchKeys(doc.name, doc.brand)])],
    retailers: doc.retailers ?? [],
  }, eligible);
}

const unionOf = (...lists: Array<unknown[] | undefined>) => {
  const all = [...new Set(lists.flatMap(l => (l ?? []).filter(Boolean)))];
  return all.length ? all : undefined;
};

/** Retailer image URLs (gallery and offer images) of the documents that are not on our S3/CDN yet. */
export function foreignImagesOf(docs: any[], isOwn: (url: string) => boolean): string[] {
  const urls = docs.flatMap(d => [...(d?.images ?? []), ...(d?.retailers ?? []).map((r: any) => r?.imageUrl)]);
  return [...new Set(urls.filter((u: unknown): u is string => typeof u === 'string' && !!u && !isOwn(u)))];
}

/** Images of a merge: retailer URLs swapped for their S3 copies; `pending` = some are still retailer URLs. */
export interface MergeImages { swap: Map<string, string>; pending: boolean }

/** $set for the surviving document: both retailers' offers, the best of each field, pricing recomputed. */
export function planMerge(survivor: any, loser: any, now: Date, images?: MergeImages): Record<string, unknown> {
  const have = retailerIds(survivor);
  const own = (u: any) => (typeof u === 'string' && images?.swap.get(u)) || u;
  const retailers = [...(survivor.retailers ?? []), ...(loser.retailers ?? []).filter((r: any) => !have.has(r?.retailerId))]
    .map((r: any) => (r?.imageUrl && images?.swap.has(r.imageUrl) ? { ...r, imageUrl: images.swap.get(r.imageUrl) } : r));
  const rated = [survivor, loser].filter(d => typeof d.rating === 'number').sort((a, b) => (b.reviewCount ?? -1) - (a.reviewCount ?? -1))[0];
  const rating = rated?.rating;
  const reviewCount = rated?.reviewCount;
  const set: Record<string, unknown> = {
    retailers,
    images: [...new Set([...(survivor.images ?? []), ...(loser.images ?? [])].filter(Boolean).map(own))].slice(0, 15),
    tags: unionOf(survivor.tags, loser.tags) ?? [],
    gtins: unionOf(survivor.gtins, loser.gtins),
    matchKeys: unionOf(survivor.matchKeys, loser.matchKeys),
    description: survivor.description || loser.description || undefined,
    brand: survivor.brand || loser.brand || undefined,
    sku: survivor.sku || loser.sku || undefined,
    rating,
    reviewCount,
    ...derivePricing(retailers, rating, reviewCount),
    ingestMappingStatus: 'pending',
    ingestPendingAt: now,
    createdAt: [survivor.createdAt, loser.createdAt].filter(Boolean).sort((a: any, b: any) => +new Date(a) - +new Date(b))[0] ?? now,
    updatedAt: now,
  };
  // A retailer URL left in the result (upload failed, or no uploader) goes to the background image worker
  if (survivor.imagesPending || loser.imagesPending || images?.pending) set.imagesPending = true;
  for (const k of Object.keys(set)) if (set[k] === undefined) delete set[k];
  return set;
}

export interface MergeStore {
  products: {
    findOne(filter: object): Promise<any | null>;
    updateOne(filter: object, update: object): Promise<{ matchedCount: number }>;
    deleteOne(filter: object): Promise<{ deletedCount?: number }>;
    insertOne(doc: any): Promise<unknown>;
  };
  /** `state` is 'started' until every step is done; records from before it existed have none and are finished */
  merges: {
    insertOne(doc: any): Promise<unknown>;
    updateOne(filter: object, update: object): Promise<unknown>;
    deleteOne(filter: object): Promise<unknown>;
    find(filter: object): { toArray(): Promise<any[]> };
  };
  /** product_offer_identity: listing claims follow the product they now belong to */
  claims?: { updateMany(filter: object, update: object): Promise<unknown> };
  /**
   * Images of both documents that are not on S3 yet (e.g. the other retailer's product came from an older ingest) are
   * uploaded before the merge is written. Returns source → S3 URL for the uploads that worked.
   */
  images?: { isOwn(url: string): boolean; rehost(urls: string[]): Promise<Map<string, string>> };
}

export type MergeOutcome = { merged: true; survivorId: unknown; loserId: unknown } | { merged: false; reason: string };

/**
 * Merges two stored products into the OLDER one (it is the more likely target of links, carts and search history).
 * Order keeps the catalogue consistent even when a scrape writes one of them meanwhile:
 *   record the loser in product_merges → delete the loser only if unchanged → $set the survivor guarded on its
 *   updatedAt (re-read and re-planned up to 3 times) → if the survivor never accepted, the loser is put back.
 * The record is 'started' meanwhile, so an interrupted merge is found and settled later.
 */
export async function mergeIntoSurvivor(store: MergeStore, a: any, b: any, now: Date, reason: string): Promise<MergeOutcome> {
  const [first, second] = String(a._id) < String(b._id) ? [a, b] : [b, a];
  let survivor = await store.products.findOne({ _id: first._id });
  const loser = await store.products.findOne({ _id: second._id });
  if (!survivor || !loser) return { merged: false, reason: 'gone' };
  if ([...retailerIds(loser)].some(r => retailerIds(survivor).has(r))) return { merged: false, reason: 'same_retailer' };

  // Uploads happen before anything is written, so a slow image never holds a half-done merge
  let images: MergeImages | undefined;
  if (store.images) {
    const foreign = foreignImagesOf([survivor, loser], store.images.isOwn);
    const swap = foreign.length ? await store.images.rehost(foreign).catch(() => new Map<string, string>()) : new Map<string, string>();
    images = { swap, pending: foreign.some(u => !swap.has(u)) };
  }

  try {
    await store.merges.insertOne({ _id: String(loser._id), into: survivor._id, at: now, reason, loser, state: 'started' });
  } catch {
    return { merged: false, reason: 'already_merging' };
  }
  try {
    const del = await store.products.deleteOne({ _id: loser._id, updatedAt: loser.updatedAt ?? null });
    if (!del.deletedCount) {
      await store.merges.deleteOne({ _id: String(loser._id) });
      return { merged: false, reason: 'loser_changed' };
    }
    for (let attempt = 0; attempt < 4 && survivor; attempt++) {
      const r = await store.products.updateOne(
        { _id: survivor._id, updatedAt: survivor.updatedAt ?? null },
        { $set: planMerge(survivor, loser, now, images && { ...images, pending: images.pending || foreignImagesOf([survivor], store.images!.isOwn).some(u => !images!.swap.has(u)) }) },
      );
      if (r.matchedCount) {
        await completeMerge(store, loser, survivor._id, now);
        return { merged: true, survivorId: survivor._id, loserId: loser._id };
      }
      survivor = await store.products.findOne({ _id: first._id });
    }
    // The survivor kept changing (or was deleted): undo — the loser goes back exactly as it was
    await undoMerge(store, loser);
    return { merged: false, reason: 'survivor_changed' };
  } catch (e) {
    // A write failed, and it may or may not have reached the database: look what is stored and finish or undo.
    // If that fails too, the record stays 'started' and the next pass settles it (settleUnfinishedMerges).
    if (await settleMerge(store, loser, first._id, now)) return { merged: true, survivorId: first._id, loserId: loser._id };
    return { merged: false, reason: `db_error: ${(e as any)?.message ?? e}` };
  }
}

/** The survivor has the offers: move what still points at the removed product, then close the record. */
async function completeMerge(store: MergeStore, loser: any, survivorId: unknown, now: Date): Promise<void> {
  await store.claims?.updateMany({ productId: loser._id }, { $set: { productId: survivorId } }).catch(() => {});
  await replaceCanonicalVariant(store, loser, now);
  await store.merges.updateOne({ _id: String(loser._id) }, { $set: { state: 'done' } });
}

async function undoMerge(store: MergeStore, loser: any): Promise<void> {
  if (!(await store.products.findOne({ _id: loser._id }))) await store.products.insertOne(loser);
  await store.merges.deleteOne({ _id: String(loser._id) });
}

/**
 * Shop lists show one product per variant group, the canonical one. When that one is merged away, a sibling takes its
 * place, otherwise the whole group disappears. It is flagged for the backend mapping, which then picks the best one.
 */
async function replaceCanonicalVariant(store: MergeStore, loser: any, now: Date): Promise<void> {
  const { variantGroupId } = loser;
  if (!variantGroupId || loser.isVariantCanonical !== true) return;
  if (await store.products.findOne({ variantGroupId, isVariantCanonical: true })) return;
  const sibling = await store.products.findOne({ variantGroupId });
  if (!sibling) return;
  await store.products.updateOne(
    { _id: sibling._id, variantGroupId },
    { $set: { isVariantCanonical: true, ingestMappingStatus: 'pending', ingestPendingAt: now } },
  );
}

/** Finishes or undoes a merge that stopped half way, by what is stored now. Returns whether the products are merged. */
async function settleMerge(store: MergeStore, loser: any, survivorId: unknown, now: Date): Promise<boolean> {
  const offers = [...retailerIds(loser)];
  const loserStored = !!(await store.products.findOne({ _id: loser._id }));
  const survivor = loserStored ? null : await store.products.findOne({ _id: survivorId });
  const have = survivor ? retailerIds(survivor) : new Set();
  if (survivor && offers.length && offers.every(r => have.has(r))) {
    await completeMerge(store, loser, survivorId, now);
    return true;
  }
  await undoMerge(store, loser);
  return false;
}

/** No merge takes this long; a younger record may belong to another process that is still at work. */
const UNFINISHED_AFTER_MS = 10 * 60_000;

/**
 * Settles merges a crash or a database error interrupted, so that no offers stay lost. Returns how many.
 * A record that cannot be settled is reported and left for the next pass; the others go on.
 */
export async function settleUnfinishedMerges(store: MergeStore, now: Date, onError: (id: string, error: unknown) => void = () => {}): Promise<number> {
  const records = await store.merges.find({ state: 'started', at: { $lt: new Date(now.getTime() - UNFINISHED_AFTER_MS) } }).toArray();
  let settled = 0;
  for (const r of records) {
    try {
      if (!r.loser?._id || String(r.loser._id) !== String(r._id)) throw new Error('the record does not hold its product');
      await settleMerge(store, r.loser, r.into, now);
      settled++;
    } catch (e) {
      onError(String(r._id), e);
    }
  }
  return settled;
}

// ── The pass ──────────────────────────────────────────────────────────────────

export interface EnrichCounters {
  picked: number;
  enriched: number;
  failed: number;
  notFound: number;
  skipped: number;
  merged: number;
  credits: number;
}

export interface EnrichJobDeps {
  products: {
    find(filter: object, options?: object): { toArray(): Promise<any[]> };
    findOne(filter: object): Promise<any | null>;
    updateOne(filter: object, update: object): Promise<{ matchedCount: number; modifiedCount?: number }>;
  };
  /** Product page through Scrape.do. Throw an error whose name is 'ScrapeDoNotFoundError' for a removed listing. */
  scrapeProduct(url: string): Promise<ProductData>;
  /** S3 upload of the bundle's gallery and offer images (in place) */
  rehost(bundles: BundledProduct[]): Promise<unknown>;
  /** Writes into the existing document (never inserts) and returns how many documents were updated */
  push(bundles: BundledProduct[]): Promise<{ updated: number; errors: string[] }>;
  merge?: MergeStore;
  /** Credits this process has spent on Scrape.do so far (cumulative) */
  creditsUsed(): number;
  /** Credits already counted for `day` (all processes), and adding to it */
  daily: { spent(day: string): Promise<number>; add(day: string, inc: Partial<EnrichCounters>): Promise<void> };
  /** Scrape.do credits left on the account, or null when unknown */
  accountCredits(): Promise<number | null>;
  now(): Date;
  shouldStop(): boolean;
  log?: Pick<Console, 'log' | 'warn'>;
}

export type PassEnd = 'time_limit' | 'daily_cap' | 'account_floor' | 'nothing_due' | 'stopped' | 'account_error';

export interface PassResult extends EnrichCounters { end: PassEnd; spentToday: number }

const isNotFound = (e: any) => e?.name === 'ScrapeDoNotFoundError' || e?.constructor?.name === 'ScrapeDoNotFoundError';
const isAccountError = (e: any) => e?.name === 'ScrapeDoAccountError' || e?.constructor?.name === 'ScrapeDoAccountError';

/**
 * One pass: enrich due products until the pass time limit, the daily credit cap, the account floor, a stop request,
 * or no product is due.
 */
export async function runEnrichPass(deps: EnrichJobDeps, settings: EnrichJobSettings): Promise<PassResult> {
  const log = deps.log ?? console;
  const started = deps.now().getTime();
  const counters: EnrichCounters = { picked: 0, enriched: 0, failed: 0, notFound: 0, skipped: 0, merged: 0, credits: 0 };
  let day = uaeDay(deps.now());
  let spentToday = await deps.daily.spent(day);
  let meter = deps.creditsUsed();
  let end: PassEnd | null = null;
  let lastAccountCheck = 0;
  const exhausted = new Set<string>();

  const recordCredits = async (extra: Partial<EnrichCounters> = {}) => {
    const used = deps.creditsUsed();
    const delta = Math.max(0, used - meter);
    meter = used;
    counters.credits += delta;
    const today = uaeDay(deps.now());
    if (today !== day) { day = today; spentToday = await deps.daily.spent(day); }
    spentToday += delta;
    if (delta || Object.keys(extra).length) await deps.daily.add(day, { credits: delta, ...extra });
  };

  const budgetEnd = async (): Promise<PassEnd | null> => {
    if (deps.shouldStop()) return 'stopped';
    if (deps.now().getTime() - started >= settings.passMinutes * 60_000) return 'time_limit';
    const today = uaeDay(deps.now());
    if (today !== day) { day = today; spentToday = await deps.daily.spent(day); }
    if (spentToday >= settings.dailyCredits) return 'daily_cap';
    if (deps.now().getTime() - lastAccountCheck >= 10 * 60_000) {
      lastAccountCheck = deps.now().getTime();
      const left = await deps.accountCredits();
      if (left !== null && left < settings.minAccountCredits) return 'account_floor';
    }
    return null;
  };

  /** Next due products, priority categories first. */
  const nextBatch = async (limit: number): Promise<any[]> => {
    const now = deps.now();
    for (const category of [...settings.categories, '*']) {
      if (exhausted.has(category)) continue;
      const filter = category === '*' ? dueFilter(now) : { ...dueFilter(now), category };
      const docs = await deps.products.find(filter, { limit }).toArray();
      if (docs.length) return docs;
      exhausted.add(category);
    }
    return [];
  };

  const claim = async (doc: any, now: Date): Promise<boolean> => {
    const r = await deps.products.updateOne(
      { _id: doc._id, ...dueFilter(now) },
      { $set: { enrichNextAt: new Date(now.getTime() + 30 * 60_000) }, $inc: { enrichAttempts: 1 } },
    );
    return r.matchedCount > 0;
  };

  const failed = async (doc: any, notFound: boolean, error: string) => {
    const now = deps.now();
    const attempt = (doc.enrichAttempts ?? 0) + 1;
    await deps.products.updateOne({ _id: doc._id }, { $set: { enrichNextAt: retryAt(now, attempt, settings.maxAttempts, notFound), enrichError: error.slice(0, 200) } });
  };

  const enrichOne = async (doc: any): Promise<void> => {
    const offers = listingOffers(doc);
    if (!offers.length) {
      counters.skipped++;
      await failed(doc, true, 'no listing offer on a scrapable platform');
      return;
    }
    const scrapedAt = deps.now().toISOString();
    const pages: Array<{ site: SiteKey; data: ProductData }> = [];
    let notFound = 0;
    let lastError = '';
    for (const o of offers) {
      try {
        const data = await deps.scrapeProduct(o.url);
        if (!data?.productName && data?.price == null) { lastError = 'unreadable product page'; continue; }
        pages.push({ site: o.site, data: { ...data, productUrl: o.url, scrapedAt } });
      } catch (e: any) {
        if (isAccountError(e)) throw e;
        if (isNotFound(e)) notFound++;
        lastError = String(e?.message ?? e);
      }
    }
    if (!pages.length) {
      const gone = notFound === offers.length;
      if (gone) counters.notFound++; else counters.failed++;
      await failed(doc, gone, gone ? 'listing removed (404)' : lastError || 'no product page read');
      await recordCredits(gone ? { notFound: 1 } : { failed: 1 });
      return;
    }

    const bundle = buildEnrichBundle(doc, pages);
    await deps.rehost([bundle]);
    const pushed = await deps.push([bundle]);
    const fresh = await deps.products.findOne({ _id: doc._id });
    const stillListing = !fresh || listingOffers(fresh).some(o => pages.some(p => p.site === o.site));
    if (!pushed.updated || stillListing) {
      counters.failed++;
      await failed(doc, false, pushed.errors[0] ?? 'product page not written (product changed meanwhile)');
      await recordCredits({ failed: 1 });
      return;
    }
    counters.enriched++;
    await deps.products.updateOne({ _id: doc._id }, { $set: { enrichedAt: deps.now() }, $unset: { enrichNextAt: '', enrichError: '', enrichAttempts: '' } });

    let merged = 0;
    if (settings.merge && deps.merge) {
      let current = fresh;
      // A product can match one stored product per other retailer (Amazon + Noon + Carrefour …)
      for (let i = 0; i < 3 && current; i++) {
        const q = mergeCandidateQuery(current);
        if (!q) break;
        const candidates = await deps.products.find(q, { limit: 40 }).toArray();
        const partner = pickMergePartner(current, candidates);
        if (!partner) break;
        const why = [...(current.gtins ?? [])].some((g: string) => (partner.gtins ?? []).includes(g)) ? 'gtin' : 'brand_model';
        const r = await mergeIntoSurvivor(deps.merge, current, partner, deps.now(), why);
        if (!r.merged) { log.warn(`[enrich-job] merge ${current._id} + ${partner._id} skipped: ${r.reason}`); break; }
        merged++;
        log.log(`[enrich-job] price comparison: merged ${String(r.loserId)} into ${String(r.survivorId)} (${why})`);
        current = await deps.products.findOne({ _id: r.survivorId });
      }
    }
    counters.merged += merged;
    await recordCredits({ enriched: 1, ...(merged ? { merged } : {}) });
  };

  if (deps.merge) {
    try {
      const settled = await settleUnfinishedMerges(deps.merge, deps.now(), (id, e: any) =>
        log.warn(`[enrich-job] merge ${id} could not be settled: ${e?.message ?? e}`));
      if (settled) log.warn(`[enrich-job] settled ${settled} merge(s) that an earlier run left unfinished`);
    } catch (e: any) {
      log.warn(`[enrich-job] unfinished merges not checked: ${e?.message ?? e}`);
    }
  }

  outer: while (true) {
    end = await budgetEnd();
    if (end) break;
    const batch = await nextBatch(settings.concurrency * 4);
    if (!batch.length) { end = 'nothing_due'; break; }

    let active = 0;
    let index = 0;
    let fatal: any = null;
    await new Promise<void>(resolve => {
      const pump = () => {
        if (fatal) { if (!active) resolve(); return; }
        while (active < settings.concurrency && index < batch.length) {
          const doc = batch[index++];
          active++;
          (async () => {
            const stop = await budgetEnd();
            if (stop) { end ??= stop; index = batch.length; return; }
            if (!(await claim(doc, deps.now()))) return;
            counters.picked++;
            await enrichOne(doc);
          })()
            .catch(e => {
              if (isAccountError(e)) { fatal = e; return; }
              counters.failed++;
              log.warn(`[enrich-job] ${doc._id}: ${e?.message ?? e}`);
              return failed(doc, false, String(e?.message ?? e)).catch(() => {});
            })
            .finally(() => { active--; pump(); });
        }
        if (!active && index >= batch.length) resolve();
      };
      pump();
    });
    await recordCredits();
    if (fatal) { end = 'account_error'; log.warn(`[enrich-job] Scrape.do account problem: ${fatal.message}`); break outer; }
    if (end) break;
  }
  await recordCredits();
  return { ...counters, end: end ?? 'nothing_due', spentToday };
}
