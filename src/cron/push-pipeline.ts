/**
 * push-pipeline.ts
 *
 * Callable version of push-to-mongodb logic.
 * Used by both cron-runner and the standalone push-to-mongodb.ts script.
 */

import dotenv from 'dotenv';
dotenv.config();

import * as fs from 'fs';
import * as crypto from 'crypto';
import { Collection, MongoClient, ObjectId } from 'mongodb';
import axios from 'axios';
import { BundledProduct, ProductVariation, RetailerOffer, StockStatus, toStockStatus, normalizeGtin } from '../parsers/types';
import { embedBatch, isEmbeddingAvailable } from '../services/embedding.service';
import { connectChroma, upsertProductsBatch, isChromaAvailable } from '../services/chroma.service';
import { getMongoConfig, redactMongoUri } from '../shared/db/mongo';
import { groceryMatchKey } from '../grocery/grocery-match-key';
import { priceHistoryFor, priceObservations, type PriceHistorySink, type PriceObservation } from '../services/price-history';
import { priceGuardFor, type PriceGuard } from '../services/price-guard';
import { realImages } from '../grocery/placeholder-images';
import { canonicalProductUrl, isAffiliateUrl, marketplaceIdFor, offerIdentityKey } from '../services/product-identity';
import { SCRAPER_API_KEY_HEADER } from '../utils/api-key';
import { crossMatchKeys, findCrossRetailerMatch } from '../services/cross-match';
import { eachDoc, parsePlatformFreshHours } from '../shopping/shopping-fresh';

// ── Category inference ────────────────────────────────────────────────────────
const QUERY_TO_TAXONOMY: Array<{ pattern: RegExp; broadCategory: string; subCategory: string }> = [
  { pattern: /iphone|apple.*phone/i,                          broadCategory: 'Electronics', subCategory: 'Smartphones' },
  { pattern: /galaxy\s*s\d|galaxy\s*a\d|galaxy\s*z|samsung.*phone/i, broadCategory: 'Electronics', subCategory: 'Smartphones' },
  { pattern: /xiaomi|oneplus|huawei.*phone|google.*pixel|oppo|realme/i, broadCategory: 'Electronics', subCategory: 'Smartphones' },
  { pattern: /smartphone|mobile phone/i,                      broadCategory: 'Electronics', subCategory: 'Smartphones' },
  { pattern: /macbook|laptop|notebook|thinkpad|inspiron|pavilion|surface laptop|gaming laptop/i, broadCategory: 'Electronics', subCategory: 'Laptops' },
  { pattern: /ipad|galaxy tab|tablet/i,                      broadCategory: 'Electronics', subCategory: 'Tablets' },
  { pattern: /airpods|headphones|earbuds|speaker|soundbar|earphones/i, broadCategory: 'Electronics', subCategory: 'Audio & Headphones' },
  { pattern: /\b(oled|qled|neo qled|bravia|smart tv|television|tcl tv)\b/i, broadCategory: 'Electronics', subCategory: 'Televisions' },
  { pattern: /monitor|curved monitor/i,                       broadCategory: 'Electronics', subCategory: 'Monitors' },
  { pattern: /apple watch|galaxy watch|fitbit|garmin.*watch|smartwatch/i, broadCategory: 'Electronics', subCategory: 'Wearables' },
  { pattern: /ps5|playstation|xbox|gaming controller|gaming headset/i, broadCategory: 'Electronics', subCategory: 'Gaming' },
  { pattern: /mirrorless camera|dslr|gopro|action camera/i,   broadCategory: 'Electronics', subCategory: 'Cameras' },
  { pattern: /security camera|doorbell|smart plug|alexa|echo|smart speaker/i, broadCategory: 'Electronics', subCategory: 'Smart Home' },
  { pattern: /coffee machine|air fryer|pressure cooker|stand mixer|blender|microwave|kettle|toaster/i, broadCategory: 'Home & Kitchen', subCategory: 'Kitchen Appliances' },
  { pattern: /washing machine|washer|refrigerator|fridge|dishwasher|clothes dryer/i, broadCategory: 'Home & Kitchen', subCategory: 'Large Appliances' },
  { pattern: /vacuum cleaner|robot vacuum/i,                  broadCategory: 'Home & Kitchen', subCategory: 'Cleaning Appliances' },
  { pattern: /air conditioner|air purifier|humidifier/i,      broadCategory: 'Home & Kitchen', subCategory: 'Air Treatment' },
  { pattern: /hair dryer|hair straightener|shaver|epilator|toothbrush/i, broadCategory: 'Personal Care', subCategory: 'Grooming' },
  { pattern: /treadmill|exercise bike|yoga mat|protein|whey/i, broadCategory: 'Fitness & Sports', subCategory: 'Cardio Equipment' },
  { pattern: /sofa|office chair|mattress|bedding|curtains|led strip/i, broadCategory: 'Home & Kitchen', subCategory: 'Furniture & Bedding' },
  { pattern: /printer|ssd|usb.*hub|webcam/i,                  broadCategory: 'Office', subCategory: 'Peripherals' },
  { pattern: /baby stroller|pram|baby monitor|diaper|baby food|baby formula/i, broadCategory: 'Baby & Kids', subCategory: 'Baby Essentials' },
  { pattern: /baby carrier|baby seat|crib|bassinet|baby bath/i, broadCategory: 'Baby & Kids', subCategory: 'Baby Gear' },
  { pattern: /toy|lego|board game|puzzle/i,                   broadCategory: 'Baby & Kids', subCategory: 'Toys & Games' },
  { pattern: /dress|abaya|hijab|women.*fashion|men.*fashion|shirt|jeans|sneaker/i, broadCategory: 'Fashion', subCategory: 'Clothing' },
  { pattern: /perfume|fragrance|deodorant/i,                  broadCategory: 'Personal Care', subCategory: 'Fragrance' },
  { pattern: /skincare|moisturizer|serum|sunscreen|face wash/i, broadCategory: 'Personal Care', subCategory: 'Skincare' },
  { pattern: /makeup|lipstick|foundation|mascara|eyeshadow/i, broadCategory: 'Personal Care', subCategory: 'Makeup' },
];

export function inferTaxonomy(category: string): { broadCategory: string; subCategory: string } {
  for (const rule of QUERY_TO_TAXONOMY) {
    if (rule.pattern.test(category)) {
      return { broadCategory: rule.broadCategory, subCategory: rule.subCategory };
    }
  }
  return { broadCategory: 'Electronics', subCategory: 'General' };
}

// ── Brand extraction ──────────────────────────────────────────────────────────
const BRAND_TAG_MAP: Record<string, string> = {
  'brand-apple': 'Apple', 'brand-samsung': 'Samsung', 'brand-lg': 'LG',
  'brand-sony': 'Sony', 'brand-dyson': 'Dyson', 'brand-philips': 'Philips',
  'brand-xiaomi': 'Xiaomi', 'brand-huawei': 'Huawei', 'brand-dell': 'Dell',
  'brand-hp': 'HP', 'brand-lenovo': 'Lenovo', 'brand-nespresso': 'Nespresso',
  'brand-bosch': 'Bosch', 'brand-anker': 'Anker', 'brand-google': 'Google',
  'brand-jbl': 'JBL', 'brand-bose': 'Bose',
};

function extractBrand(tags: string[]): string | undefined {
  for (const tag of tags) {
    if (BRAND_TAG_MAP[tag]) return BRAND_TAG_MAP[tag];
  }
  return undefined;
}

function taxonomyOf(bundle: BundledProduct): { broadCategory: string; subCategory: string } {
  return bundle.broadCategory
    ? { broadCategory: bundle.broadCategory, subCategory: bundle.subCategory }
    : inferTaxonomy(bundle.category);
}

// ── Cross-query dedupe ────────────────────────────────────────────────────────

function nameKey(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

function bundleKeys(b: BundledProduct): string[] {
  const keys = b.name ? [`name:${nameKey(b.name)}`] : [];
  for (const r of b.retailers) {
    // Prefer the marketplace id (same rule as sameListing): one retailer can list many
    // distinct SKUs under a single catalogue/page URL (e.g. a grocery category page), so
    // keying only on the URL would wrongly merge different products into one bundle.
    const k = r.externalId
      ? `${r.retailerId}:id:${r.externalId}`
      : offerIdentityKey(r.retailerId, r.productUrl);
    if (k) keys.push(k);
  }
  return keys;
}

// The same product can come back from several queries in one run — by the same name or the
// same marketplace listing (ASIN/SKU). Merge those bundles before writing.
export function mergeDuplicateBundles(bundles: BundledProduct[]): BundledProduct[] {
  const merged: BundledProduct[] = [];
  const byKey = new Map<string, BundledProduct>();
  for (const b of bundles) {
    if (!b.name) continue;
    const keys = bundleKeys(b);
    const prev = keys.map(k => byKey.get(k)).find(Boolean);
    if (!prev) {
      const copy = { ...b, retailers: [...b.retailers], tags: [...b.tags], images: [...b.images] };
      merged.push(copy);
      keys.forEach(k => byKey.set(k, copy));
      continue;
    }
    for (const offer of b.retailers) {
      const i = prev.retailers.findIndex(r => r.retailerId === offer.retailerId);
      if (i < 0) prev.retailers.push(offer);
      // Keep the newer observation of the same retailer
      else if ((offer.observedAt ?? '') >= (prev.retailers[i].observedAt ?? '')) prev.retailers[i] = offer;
    }
    prev.tags = [...new Set([...prev.tags, ...b.tags])];
    if (b.images.length > prev.images.length) prev.images = [...b.images];
    prev.description ??= b.description;
    if ((b.reviewCount ?? -1) > (prev.reviewCount ?? -1)) {
      prev.rating = b.rating;
      prev.reviewCount = b.reviewCount;
    }
    prev.embedding ??= b.embedding;
    prev.retailerCount = prev.retailers.length;
    const prices = prev.retailers
      .filter(r => toStockStatus(r.inStock) !== 'unavailable')
      .map(r => r.price).filter((p): p is number => p !== null && p > 0);
    prev.lowestPrice = prices.length ? Math.min(...prices) : null;
    prev.highestPrice = prices.length ? Math.max(...prices) : null;
    bundleKeys(b).forEach(k => byKey.set(k, prev));
  }
  return merged;
}

// ── Map BundledProduct → MongoDB schema ───────────────────────────────────────

export interface MongoRetailerOffer {
  retailerId: string;
  retailerName: string;
  /** Absent only for an unavailable offer whose page showed no price (updates stock, keeps old price) */
  price?: number;
  currency: string;
  /** null = unknown; never defaulted (the backend schema would otherwise read it as true) */
  inStock: boolean | null;
  stockStatus: StockStatus;
  productUrl?: string;
  imageUrl?: string;
  externalId?: string;
  canonicalUrl?: string;
  /** When the offer was observed on the retailer's site — never the time of the push */
  lastSeenAt?: Date;
  isStale?: boolean;
  /** Regular price above `price` when the retailer shows a discount; null = observed without one (clears a stored value) */
  originalPrice?: number | null;
  /** Barcode of this listing, when the retailer states one */
  gtin?: string;
  /** 'listing' = observed on a search page only; the product page has not been read yet (see mergeOffer) */
  detailLevel?: 'listing';
  /** Retailer's variation family (parent ASIN, option label); kept when a later scrape does not read it */
  variation?: ProductVariation;
}

export interface MongoProduct {
  name: string;
  description?: string;
  brand?: string;
  sku?: string;
  category: string;
  subcategory: string;
  images: string[];
  rating?: number;
  reviewCount?: number;
  tags: string[];
  retailers: MongoRetailerOffer[];
  /** Cross-platform grocery identity (brand+size+noun); set only for Groceries. */
  groceryMatchKey?: string;
  /** Barcodes seen on any retailer for this product (cross-platform identity) */
  gtins?: string[];
  /** "brand|model" keys used to find this product from other platforms (see services/cross-match.ts) */
  matchKeys?: string[];
}

function dropUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

function toDate(iso: string | null | undefined): Date | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d : undefined;
}

export function toMongoOffer(r: RetailerOffer): MongoRetailerOffer | null {
  const stockStatus = r.stockStatus ?? toStockStatus(r.inStock);
  const hasPrice = r.price !== null && Number.isFinite(r.price) && r.price > 0;
  // A priceless offer only carries information when the page says the item is unavailable
  if (!hasPrice && stockStatus !== 'unavailable') return null;
  return dropUndefined({
    retailerId:   r.retailerId,
    retailerName: r.retailerName,
    price:        hasPrice ? r.price! : undefined,
    currency:     r.currency || 'AED',
    inStock:      stockStatus === 'unknown' ? null : stockStatus === 'available',
    stockStatus,
    productUrl:   r.productUrl ?? undefined,
    imageUrl:     r.imageUrl ?? undefined,
    externalId:   r.externalId ?? marketplaceIdFor(r.retailerId, r.productUrl) ?? undefined,
    canonicalUrl: r.canonicalUrl ?? canonicalProductUrl(r.productUrl) ?? undefined,
    lastSeenAt:   toDate(r.observedAt),
    originalPrice: hasPrice && typeof r.originalPrice === 'number' && r.originalPrice > r.price! ? r.originalPrice
      : r.originalPrice === undefined ? undefined : null,
    gtin:         normalizeGtin(r.gtin) ?? undefined,
    detailLevel:  r.detailLevel === 'listing' ? 'listing' as const : undefined,
    variation:    r.variation ?? undefined,
  });
}

export function toMongoProduct(bundle: BundledProduct): MongoProduct | null {
  if (!bundle.name) return null;
  const { broadCategory, subCategory } = taxonomyOf(bundle);

  const retailers = bundle.retailers.map(toMongoOffer).filter((o): o is MongoRetailerOffer => o !== null);
  if (retailers.length === 0) return null;
  // No image (e.g. every upload failed): the offer may still join an existing product that has images,
  // but it can never create a new one (isInsertable)
  const images = bundle.images.filter(Boolean);

  // Cross-platform grocery identity so the same item on Talabat/Deliveroo/Noon merges.
  const gKey = broadCategory === 'Groceries' ? (groceryMatchKey(bundle.name) ?? undefined) : undefined;
  const brand = bundle.brand || extractBrand(bundle.tags);
  const gtins = [...new Set(retailers.map(r => r.gtin).filter((g): g is string => !!g))];
  // Grocery has its own cross-platform key; fuzzy model matching is for durable goods
  const matchKeys = broadCategory === 'Groceries' ? [] : crossMatchKeys(bundle.name, brand);

  return dropUndefined({
    name:         bundle.name,
    description:  bundle.description ?? undefined,
    brand,
    sku:          bundle.sku || undefined,
    category:     broadCategory,
    subcategory:  subCategory,
    images,
    rating:       bundle.rating ?? undefined,
    reviewCount:  bundle.reviewCount ?? undefined,
    tags:         bundle.tags,
    retailers,
    groceryMatchKey: gKey,
    gtins:        gtins.length ? gtins : undefined,
    matchKeys:    matchKeys.length ? matchKeys : undefined,
  });
}

/** Only products with at least one priced offer AND an image may create a new document. */
export function isInsertable(p: MongoProduct): boolean {
  return p.images.length > 0 && p.retailers.some(r => r.price !== undefined);
}

// ── Derived pricing ───────────────────────────────────────────────────────────

export function stockStatusOf(offer: any): StockStatus {
  if (offer?.stockStatus === 'available' || offer?.stockStatus === 'unavailable' || offer?.stockStatus === 'unknown') return offer.stockStatus;
  return toStockStatus(offer?.inStock ?? null);
}

export interface DerivedPricing {
  /** Range over offers that may be bought: available or unknown stock, not stale. Null hides the product from listings. */
  lowestPrice: number | null;
  highestPrice: number | null;
  /** Best price among offers with evidence of availability only */
  bestConfirmedPrice: number | null;
  /** highestPrice > lowestPrice. Stored because the backend's Best Drops can only use an index on a stored field. */
  hasPriceDrop: boolean;
  isTrending: boolean;
  isTopRated: boolean;
}

export function derivePricing(retailers: any[], rating?: number | null, reviewCount?: number | null): DerivedPricing {
  const priced = (retailers ?? []).filter(r => typeof r?.price === 'number' && r.price > 0 && r.isStale !== true);
  const comparable = priced.filter(r => stockStatusOf(r) !== 'unavailable');
  const confirmed = comparable.filter(r => stockStatusOf(r) === 'available');
  const prices = comparable.map(r => r.price as number);
  const confirmedPrices = confirmed.map(r => r.price as number);
  const comparableRetailers = new Set(comparable.map(r => r.retailerId)).size;
  return {
    lowestPrice: prices.length ? Math.min(...prices) : null,
    highestPrice: prices.length ? Math.max(...prices) : null,
    bestConfirmedPrice: confirmedPrices.length ? Math.min(...confirmedPrices) : null,
    hasPriceDrop: prices.length > 0 && Math.max(...prices) > Math.min(...prices),
    // Same rule as the backend's migrate:trending — a real comparison plus social proof
    isTrending: comparableRetailers >= 2 && ((rating ?? 0) >= 4 || (reviewCount ?? 0) >= 50),
    isTopRated: (rating ?? 0) >= 4.5 && (reviewCount ?? 0) >= 100,
  };
}

// ── Merge into existing documents ─────────────────────────────────────────────

function sameListing(existing: any, incoming: MongoRetailerOffer): boolean {
  const existingKey = existing.externalId
    ? `${existing.retailerId}:id:${existing.externalId}`
    : offerIdentityKey(existing.retailerId, existing.productUrl);
  const incomingKey = incoming.externalId
    ? `${incoming.retailerId}:id:${incoming.externalId}`
    : offerIdentityKey(incoming.retailerId, incoming.productUrl);
  return !!existingKey && existingKey === incomingKey;
}

/**
 * Merges one observed offer onto the stored offer of the same retailer.
 *  - an observation older than the stored one never overwrites it
 *  - an unavailable offer without a price only updates stock (and needs an existing offer)
 *  - extra stored fields (variants, retailerLogo, originalPrice) survive
 *  - an affiliate URL stored for the same listing is kept as the redirect target
 */
export function mergeOffer(existing: any | undefined, incoming: MongoRetailerOffer): any | null {
  const existingSeen = existing?.lastSeenAt ? new Date(existing.lastSeenAt).getTime() : null;
  const incomingSeen = incoming.lastSeenAt ? incoming.lastSeenAt.getTime() : null;
  if (existing && existingSeen !== null && (incomingSeen === null || incomingSeen < existingSeen)) return existing;

  if (incoming.price === undefined) {
    if (!existing) return null;
    return { ...existing, inStock: false, stockStatus: 'unavailable', isStale: false, lastSeenAt: incoming.lastSeenAt ?? existing.lastSeenAt };
  }

  const keepAffiliateUrl = existing?.productUrl && isAffiliateUrl(existing.productUrl) && sameListing(existing, incoming);
  const merged = dropUndefined({
    ...existing,
    ...incoming,
    productUrl: keepAffiliateUrl ? existing.productUrl : incoming.productUrl ?? existing?.productUrl,
    isStale: false,
    lastSeenAt: incoming.lastSeenAt ?? existing?.lastSeenAt,
  });
  // A kept original price that is not above the new price is no longer a discount
  if (typeof merged.originalPrice === 'number' && typeof merged.price === 'number' && merged.originalPrice <= merged.price) {
    delete merged.originalPrice;
  }
  // "Product page not read yet" only while no product page was ever read for this offer: a full scrape clears it,
  // and a search-page refresh never downgrades an offer that was scraped in full
  if (incoming.detailLevel !== 'listing' || (existing && existing.detailLevel !== 'listing')) delete merged.detailLevel;
  return merged;
}

export interface MergeOptions {
  /**
   * True for URLs on our own S3/CDN. When set, a stored gallery that still holds retailer URLs is
   * upgraded with this run's re-hosted images (own images already stored are kept first).
   */
  isOwnImage?: (url: string) => boolean;
  /**
   * Background image mode: images may still be retailer URLs; such products are flagged imagesPending: true for the
   * image worker. Needs isOwnImage.
   */
  deferImages?: boolean;
  /**
   * Product-page enrichment: when a product known only from search cards gets its first product page, the page's
   * gallery REPLACES the card image(s) instead of being appended (the card image is usually the gallery's first photo
   * at another size, so appending showed it twice). Own images an admin added are kept after the gallery.
   */
  preferPageGallery?: boolean;
}

/** Stored images win (admin edits survive) — unless they are retailer URLs and we now have our own copies. */
export function mergeImages(existing: string[] | undefined, incoming: string[], opts: MergeOptions = {}): string[] {
  // A stored placeholder ("no photo" picture, store logo) is no image: a scraped real photo replaces it
  const stored = realImages(existing);
  if (!stored.length) return incoming.length ? incoming : (existing ?? []).filter(Boolean);
  if (!opts.isOwnImage || !incoming.length) return stored;
  const own = stored.filter(u => opts.isOwnImage!(u));
  if (own.length === stored.length) return stored;
  return [...new Set([...own, ...incoming])];
}

const union = (a: string[] | undefined, b: string[] | undefined): string[] | undefined => {
  const all = [...new Set([...(a ?? []), ...(b ?? [])])];
  return all.length ? all : undefined;
};

/** A stored own-S3 image that is only the re-hosted copy of a search card's image (the image worker uploads those). */
function isCardImageCopy(url: string, existing: any): boolean {
  return (existing?.retailers ?? []).some((r: any) => r?.detailLevel === 'listing' && r?.imageUrl === url);
}

/**
 * Fields to $set on an existing document (or the full new document when `existing` is null).
 * Fills name/description/brand/category/images only when missing so admin edits survive, and
 * never writes backend-owned mapping fields — it only flags the product for re-mapping.
 */
export function mergeProduct(existing: any | null, p: MongoProduct, now: Date, opts: MergeOptions = {}): Record<string, unknown> {
  const stored: any[] = existing?.retailers ?? [];
  const incomingIds = new Set(p.retailers.map(r => r.retailerId));
  const merged = p.retailers
    .map(offer => mergeOffer(stored.find(r => r.retailerId === offer.retailerId), offer))
    .filter(Boolean);
  const retailers = [...stored.filter(r => !incomingIds.has(r.retailerId)), ...merged];

  const rating = p.rating ?? existing?.rating;
  const reviewCount = p.reviewCount ?? existing?.reviewCount;
  const fill = <T>(field: string, value: T) => existing?.[field] ?? value;
  // A product known only from search cards (every stored offer 'listing') gets the gallery of its first product
  // page added — stored images still come first, so nothing an admin set is dropped
  const listingOnlyBefore = stored.length > 0 && stored.every(r => r?.detailLevel === 'listing');
  const fullNow = p.retailers.some(r => r.detailLevel !== 'listing');
  const storedImages: string[] = realImages(existing?.images);
  const images = listingOnlyBefore && fullNow && p.images.length
    ? opts.preferPageGallery
      ? [...new Set([...p.images, ...(opts.isOwnImage ? storedImages.filter(u => opts.isOwnImage!(u) && !isCardImageCopy(u, existing)) : [])])]
      : [...new Set([...storedImages, ...p.images])]
    : mergeImages(existing?.images, p.images, opts);

  // Background image mode: this write still holds retailer image URLs (its own offers or gallery) → the worker uploads them
  const awaitingUpload = !!(opts.deferImages && opts.isOwnImage) &&
    [...images, ...merged.map((r: any) => r?.imageUrl)].some(u => typeof u === 'string' && !!u && !opts.isOwnImage!(u));

  return dropUndefined({
    name:        fill('name', p.name),
    description: fill('description', p.description),
    brand:       fill('brand', p.brand),
    sku:         fill('sku', p.sku),
    category:    fill('category', p.category),
    subcategory: fill('subcategory', p.subcategory),
    images,
    tags:        [...new Set([...(existing?.tags ?? []), ...p.tags])],
    // Ratings are fresh observations — overwrite when this run has them
    rating,
    reviewCount,
    retailers,
    groceryMatchKey: p.groceryMatchKey ?? existing?.groceryMatchKey,
    gtins:       union(existing?.gtins, p.gtins),
    matchKeys:   union(existing?.matchKeys, p.matchKeys),
    ...derivePricing(retailers, rating, reviewCount),
    imagesPending: awaitingUpload ? true : existing?.imagesPending ? false : undefined,
    ingestMappingStatus: 'pending',
    ingestPendingAt: now,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
}

// ── Matching incoming products to stored documents ────────────────────────────

/**
 * One query that finds every stored document an incoming batch could belong to. Every clause uses an index.
 * (An unanchored regex on retailers.productUrl for affiliate-tagged Amazon URLs used to be here: it scanned the whole
 * collection — 18.8 s per 100 products at 536k documents. Stored offers carry externalId now; run
 * `npm run ecommerce:identity-backfill` if older rows without it are imported again.)
 */
export function buildCandidateQuery(products: MongoProduct[]): Record<string, unknown> {
  const names = new Set<string>();
  const ids = new Set<string>();
  const canonical = new Set<string>();
  const urls = new Set<string>();
  const gKeys = new Set<string>();
  const gtins = new Set<string>();
  const matchKeys = new Set<string>();
  for (const p of products) {
    names.add(p.name);
    if (p.groceryMatchKey) gKeys.add(p.groceryMatchKey);
    p.gtins?.forEach(g => gtins.add(g));
    p.matchKeys?.forEach(k => matchKeys.add(k));
    for (const r of p.retailers) {
      if (r.externalId) ids.add(r.externalId);
      if (r.canonicalUrl) canonical.add(r.canonicalUrl);
      // A link shared by many offers (a Deliveroo store menu: the offer's own identity is its canonicalUrl) would load
      // every product of that store; such offers are found by id and canonical URL instead
      const sharedLink = !!r.canonicalUrl && r.canonicalUrl !== canonicalProductUrl(r.productUrl);
      if (r.productUrl && !sharedLink) urls.add(r.productUrl);
    }
  }
  const or: Record<string, unknown>[] = [{ name: { $in: [...names] } }];
  if (gKeys.size) or.push({ groceryMatchKey: { $in: [...gKeys] } });
  if (gtins.size) or.push({ gtins: { $in: [...gtins] } }, { 'retailers.gtin': { $in: [...gtins] } });
  if (matchKeys.size) or.push({ matchKeys: { $in: [...matchKeys] } });
  if (ids.size) or.push({ 'retailers.externalId': { $in: [...ids] } });
  if (canonical.size) or.push({ 'retailers.canonicalUrl': { $in: [...canonical] } });
  if (urls.size) or.push({ 'retailers.productUrl': { $in: [...urls] } });
  return { $or: or };
}

function storedOfferKeys(doc: any): Set<string> {
  const keys = new Set<string>();
  for (const r of doc.retailers ?? []) {
    const id = r.externalId ?? marketplaceIdFor(r.retailerId, r.productUrl);
    if (id) keys.add(`${r.retailerId}:id:${String(id).toUpperCase()}`);
    const canonical = r.canonicalUrl ?? canonicalProductUrl(r.productUrl);
    if (canonical) keys.add(`${r.retailerId}:url:${canonical}`);
  }
  return keys;
}

/** True when `doc` stores an offer of one of p's retailers under a different marketplace ID (another listing). */
export function sameRetailerOtherListing(p: MongoProduct, doc: any): boolean {
  for (const incoming of p.retailers) {
    if (!incoming.externalId) continue;
    const mine = incoming.externalId.toUpperCase();
    for (const r of doc?.retailers ?? []) {
      if (r?.retailerId !== incoming.retailerId) continue;
      const id = r.externalId ?? marketplaceIdFor(r.retailerId, r.productUrl);
      if (id && String(id).toUpperCase() !== mine) return true;
    }
  }
  return false;
}

/**
 * Stored document for an incoming product: a marketplace-identity match (ASIN/SKU, then canonical
 * URL) wins over a name match, so affiliate-tagged or re-titled rows are updated instead of duplicated.
 */
export function findExistingDocument(p: MongoProduct, docs: any[], opts: { distinctListings?: boolean } = {}): any | null {
  const distinct = opts.distinctListings !== false;
  const incomingKeys = p.retailers.flatMap(r => [
    r.externalId ? `${r.retailerId}:id:${r.externalId.toUpperCase()}` : null,
    r.canonicalUrl ? `${r.retailerId}:url:${r.canonicalUrl}` : null,
  ]).filter((k): k is string => !!k);
  const byIdentity = docs.filter(d => {
    const keys = storedOfferKeys(d);
    return incomingKeys.some(k => keys.has(k));
  });
  if (byIdentity.length > 1) {
    console.warn(`[push] "${p.name}" matches ${byIdentity.length} stored products by marketplace ID — using the oldest; review duplicates.`);
    byIdentity.sort((a, b) => String(a._id).localeCompare(String(b._id)));
  }
  if (byIdentity.length) return byIdentity[0];
  // Same barcode stored by another retailer's offer
  if (p.gtins?.length) {
    const byGtin = findCrossRetailerMatch({ ...p, matchKeys: [] }, docs);
    if (byGtin) return byGtin;
  }
  // Cross-platform grocery identity: the same item on Talabat/Deliveroo/Noon has
  // different titles but the same key, so it merges into one document.
  if (p.groceryMatchKey) {
    const byGrocery = docs.filter(d => d.groceryMatchKey === p.groceryMatchKey);
    if (byGrocery.length > 1) byGrocery.sort((a, b) => String(a._id).localeCompare(String(b._id)));
    if (byGrocery.length) return byGrocery[0];
  }
  const key = nameKey(p.name);
  // A same-titled product that already holds a DIFFERENT listing of the same retailer is another product:
  // merging would overwrite that listing's offer (mergeOffer keeps one offer per retailer)
  const byName = docs.find(d => typeof d.name === 'string' && nameKey(d.name) === key && !(distinct && sameRetailerOtherListing(p, d)));
  if (byName) return byName;
  // The same product listed by another platform under a different title (guarded; see cross-match.ts)
  return p.matchKeys?.length ? findCrossRetailerMatch({ ...p, gtins: [] }, docs) : null;
}

// ── Mongo connection helper ───────────────────────────────────────────────────

/** The subset of a MongoDB collection the pipeline uses (a fake implements it in tests). */
export interface ProductsCollection {
  find(filter: object, options?: object): { toArray(): Promise<any[]> };
  insertMany(docs: any[], options?: object): Promise<{ insertedCount: number }>;
  updateOne(filter: object, update: object): Promise<{ matchedCount: number; modifiedCount: number }>;
  /** Used when present: all updates of a batch in one round trip (same updatedAt guard per document) */
  bulkWrite?(ops: any[], options?: object): Promise<{ matchedCount: number; modifiedCount: number }>;
  createIndex?(spec: object, options?: object): Promise<unknown>;
  /** Present on real collections ("db.products_clean"); identifies the collection for the once-per-process index check */
  namespace?: string;
  /** Present on real collections: price history and the price check write next to the products, on the same client */
  client?: any;
  dbName?: string;
  collectionName?: string;
}

async function withProductsCollection<T>(fn: (col: Collection) => Promise<T>): Promise<T> {
  const { uri, dbName } = getMongoConfig();
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  try {
    await client.connect();
    return await fn(client.db(dbName).collection('products_clean'));
  } catch (e: any) {
    throw new Error(redactMongoUri(String(e?.message ?? e), uri));
  } finally {
    await client.close().catch(() => {});
  }
}

/** Identity lookups the push relies on; the backend's Mongoose schema owns the other indexes. */
export const PUSH_INDEX_FIELDS = ['retailers.productUrl', 'retailers.externalId', 'retailers.canonicalUrl', 'name', 'ingestMappingStatus', 'groceryMatchKey', 'gtins', 'retailers.gtin', 'matchKeys'];
const indexedCollections = new Set<unknown>();

/** createIndex for the identity fields — once per collection per process (it used to run before every push). */
export async function ensurePushIndexes(col: ProductsCollection): Promise<void> {
  if (!col.createIndex) return;
  const key = col.namespace ?? col;
  if (indexedCollections.has(key)) return;
  indexedCollections.add(key);
  for (const field of PUSH_INDEX_FIELDS) {
    await col.createIndex({ [field]: 1 }, { background: true })
      .catch((e: any) => console.warn(`[push] Index ${field} not created: ${e.message}`));
  }
}

// ── Change detection ──────────────────────────────────────────────────────────

/** Fields the backend's ingest mapping reads (categories, role, variant groups): only a change here re-flags the product. */
export const MAPPING_INPUT_FIELDS = ['name', 'description', 'brand', 'category', 'subcategory', 'tags'];
const BOOKKEEPING_FIELDS = new Set(['updatedAt', 'ingestPendingAt', 'ingestMappingStatus', 'createdAt']);
/** An unchanged offer is re-written only to move lastSeenAt forward when the stored one is older than this (default 6 h). */
export const DEFAULT_LAST_SEEN_REFRESH_MS = 6 * 3600 * 1000;

/** JSON-like value with object keys sorted, Dates/ObjectIds as strings and undefined dropped — for equality checks. */
function canonical(v: any): any {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return `D:${v.getTime()}`;
  if (typeof v === 'object' && typeof v.toHexString === 'function') return `O:${v.toHexString()}`;
  if (Array.isArray(v)) return v.map(canonical);
  if (typeof v === 'object') {
    const out: Record<string, any> = {};
    for (const k of Object.keys(v).sort()) if (v[k] !== undefined) out[k] = canonical(v[k]);
    return out;
  }
  return v;
}
export function sameValue(a: any, b: any): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

const seenAt = (r: any): number | null => {
  if (!r?.lastSeenAt) return null;
  const t = new Date(r.lastSeenAt).getTime();
  return Number.isFinite(t) ? t : null;
};

/** Offers are equal apart from lastSeenAt, and no lastSeenAt moved forward by more than refreshMs. */
export function sameOffers(stored: any[] | undefined, next: any[] | undefined, refreshMs: number): boolean {
  const key = (r: any) => `${r?.retailerId ?? ''}|${r?.externalId ?? ''}|${r?.productUrl ?? ''}`;
  const a = [...(stored ?? [])].sort((x, y) => key(x).localeCompare(key(y)));
  const b = [...(next ?? [])].sort((x, y) => key(x).localeCompare(key(y)));
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const { lastSeenAt: _a, ...restA } = a[i] ?? {};
    const { lastSeenAt: _b, ...restB } = b[i] ?? {};
    if (!sameValue(restA, restB)) return false;
    const before = seenAt(a[i]);
    const after = seenAt(b[i]);
    if (after !== null && (before === null || after - before > refreshMs)) return false;
  }
  return true;
}

/**
 * What actually needs writing to an existing document: only the fields whose value changed, or null when nothing did.
 * Re-seeing a product with the same price and stock no longer rewrites it (and its 40+ index entries); the product is
 * re-flagged for backend mapping only when a mapping input changed — a price change alone does not re-run variant grouping.
 */
const variationsKey = (offers: any[] | undefined): string =>
  (offers ?? []).map(o => o?.variation ? `${o.retailerId}:${o.variation.parentId}:${o.variation.label}` : '').filter(Boolean).sort().join('|');

export function planUpdate(base: any, fields: Record<string, unknown>, now: Date, refreshMs = DEFAULT_LAST_SEEN_REFRESH_MS): Record<string, unknown> | null {
  const changed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (BOOKKEEPING_FIELDS.has(k)) continue;
    // A product stored before hasPriceDrop existed has no drop: adding "false" is not worth rewriting millions of them
    const before = k === 'hasPriceDrop' ? base?.[k] ?? false : base?.[k];
    const same = k === 'retailers' ? sameOffers(base?.retailers, v as any[], refreshMs) : sameValue(before, v);
    if (!same) changed[k] = v;
  }
  if (!Object.keys(changed).length) return null;
  const remap = MAPPING_INPUT_FIELDS.some(k => k in changed) || !base?.ingestMappingStatus
    // A retailer variation family seen for the first time (or changed) is an input of variant grouping
    || ('retailers' in changed && variationsKey(base?.retailers) !== variationsKey(changed.retailers as any[]));
  return {
    ...changed,
    ...(remap ? { ingestMappingStatus: 'pending', ingestPendingAt: now } : {}),
    updatedAt: now,
  };
}

// ── Identity claims (safe parallel inserts) ───────────────────────────────────

/**
 * One document per marketplace listing ("amazon:id:B0XXXXXXXX" → productId), unique by _id. Writers claim the
 * listings of a product before inserting it, so two writers — parallel pushes in one process, or two servers —
 * can never insert the same listing twice. Existing products are found by the candidate query as before; claims
 * only guard brand-new inserts.
 */
export const OFFER_IDENTITY_COLLECTION = 'product_offer_identity';

export interface IdentityClaims {
  /** Claims every key of every entry; returns the productIds that lost a key to another product (do not insert those). */
  claim(entries: Array<{ productId: ObjectId; keys: string[] }>): Promise<Set<string>>;
  /** Drops the claims of products that were not inserted after all. */
  release(productIds: ObjectId[]): Promise<void>;
}

export function listingKeys(doc: { retailers?: any[] }): string[] {
  const keys = new Set<string>();
  for (const r of doc.retailers ?? []) {
    const id = r?.externalId ?? marketplaceIdFor(r?.retailerId, r?.productUrl);
    if (r?.retailerId && id) keys.add(`${r.retailerId}:id:${String(id).toUpperCase()}`);
  }
  return [...keys];
}

const isDuplicateKey = (e: any) => e?.code === 11000 || /E11000/.test(String(e?.errmsg ?? e?.message ?? ''));
function writeErrorsOf(e: any): Array<{ index: number; code?: number; errmsg?: string }> {
  const raw = e?.writeErrors ?? e?.result?.writeErrors ?? e?.result?.result?.writeErrors;
  if (!raw) return [];
  return (Array.isArray(raw) ? raw : [raw]).map((w: any) => ({ index: w.index ?? w.err?.index, code: w.code ?? w.err?.code, errmsg: w.errmsg ?? w.err?.errmsg }));
}
function insertedCountOf(e: any): number {
  return e?.insertedCount ?? e?.result?.insertedCount ?? e?.result?.nInserted ?? 0;
}

/** Orphaned claims (the product insert never happened, e.g. a crash) are taken over after this long. */
const ORPHAN_CLAIM_MS = 10 * 60 * 1000;

export function createIdentityClaims(
  identity: { insertMany(docs: any[], o?: object): Promise<any>; find(f: object, o?: object): { toArray(): Promise<any[]> }; updateOne(f: object, u: object): Promise<{ matchedCount: number }>; deleteMany(f: object): Promise<unknown>; createIndex?(s: object, o?: object): Promise<unknown> },
  products: { find(f: object, o?: object): { toArray(): Promise<any[]> } },
  clock: () => Date = () => new Date(),
): IdentityClaims {
  let indexed = false;
  return {
    async claim(entries) {
      const blocked = new Set<string>();
      if (!indexed) { indexed = true; await identity.createIndex?.({ productId: 1 }).catch(() => {}); }
      const now = clock();
      const owner = new Map<string, string>();
      const docs: any[] = [];
      for (const e of entries) {
        for (const k of e.keys) {
          if (owner.has(k)) { blocked.add(String(e.productId)); continue; } // two new products of one batch share a listing
          owner.set(k, String(e.productId));
          docs.push({ _id: k, productId: e.productId, at: now });
        }
      }
      if (!docs.length) return blocked;
      let lost: string[] = [];
      try {
        await identity.insertMany(docs, { ordered: false });
      } catch (e: any) {
        const errs = writeErrorsOf(e);
        if (!errs.length || errs.some(w => !isDuplicateKey(w))) throw e;
        lost = errs.map(w => docs[w.index]._id);
      }
      if (lost.length) {
        const held = await identity.find({ _id: { $in: lost } }).toArray();
        const heldBy = new Map(held.map(h => [String(h._id), h]));
        const owners = [...new Set(held.map(h => h.productId))];
        const existing = new Set((await products.find({ _id: { $in: owners } }, { projection: { _id: 1 } }).toArray()).map(d => String(d._id)));
        for (const key of lost) {
          const h = heldBy.get(key);
          const mine = owner.get(key)!;
          const orphan = h && !existing.has(String(h.productId)) && now.getTime() - new Date(h.at).getTime() > ORPHAN_CLAIM_MS;
          if (orphan) {
            const r = await identity.updateOne({ _id: key, productId: h.productId }, { $set: { productId: new ObjectId(mine), at: now } });
            if (r.matchedCount) continue;
          }
          blocked.add(mine);
        }
      }
      // A product that lost one listing gives back the others it took
      if (blocked.size) await identity.deleteMany({ productId: { $in: [...blocked].map(id => new ObjectId(id)) } });
      return blocked;
    },
    async release(productIds) {
      if (productIds.length) await identity.deleteMany({ productId: { $in: productIds } });
    },
  };
}

// ── Write ─────────────────────────────────────────────────────────────────────

const MATCH_BATCH = 100;

export interface WriteOptions extends MergeOptions {
  /** Claims listings before inserting, so parallel writers never insert one listing twice */
  identity?: IdentityClaims | null;
  /** See DEFAULT_LAST_SEEN_REFRESH_MS */
  lastSeenRefreshMs?: number;
  /** false: a same-titled product may absorb another listing of the same retailer (grocery's behaviour) */
  distinctListings?: boolean;
  /** Price change points (default: from PRICE_HISTORY_ENABLED for the collection's database; null = off) */
  priceHistory?: PriceHistorySink | null;
  /** Statistical price check (default: from PRICE_GUARD_MODE; null = off) */
  priceGuard?: PriceGuard | null;
}

export interface WriteResult {
  inserted: number;
  updated: number;
  /** incoming products that resolved to an existing document (by identity or name) */
  matched: number;
  conflicts: number;
  skipped: number;
  /** matched products whose stored document already had the same values (no write) */
  unchanged?: number;
  /** new listings not inserted because another product already has the same name (unique name index) */
  nameCollisions?: number;
}

/**
 * Upserts products with optimistic concurrency: an update only applies if the stored document's
 * updatedAt is unchanged since it was read, so a concurrent admin edit is never overwritten.
 * Conflicting products are re-read and retried once. Updates of a batch go in one bulkWrite; documents whose
 * values did not change are not written at all.
 */
export async function writeProducts(col: ProductsCollection, products: MongoProduct[], now: Date, opts: WriteOptions = {}): Promise<WriteResult> {
  const result: WriteResult = { inserted: 0, updated: 0, matched: 0, conflicts: 0, skipped: 0, unchanged: 0, nameCollisions: 0 };
  const refreshMs = opts.lastSeenRefreshMs ?? DEFAULT_LAST_SEEN_REFRESH_MS;
  // Both are side records: any failure inside them is logged and the product write goes on exactly as before
  const history = opts.priceHistory !== undefined ? opts.priceHistory : priceHistoryFor(col);
  const guard = opts.priceGuard !== undefined ? opts.priceGuard : priceGuardFor(col);
  const collectionName = col.collectionName ?? col.namespace?.split('.').slice(1).join('.') ?? 'products';
  const find = (p: MongoProduct, docs: any[]) => findExistingDocument(p, docs, { distinctListings: opts.distinctListings });
  let pending = products;
  const ATTEMPTS = 2;

  for (let attempt = 0; attempt < ATTEMPTS && pending.length > 0; attempt++) {
    const lastAttempt = attempt === ATTEMPTS - 1;
    const retry: MongoProduct[] = [];
    for (let i = 0; i < pending.length; i += MATCH_BATCH) {
      const batch = pending.slice(i, i + MATCH_BATCH);
      const docs = await col.find(buildCandidateQuery(batch)).toArray();
      // Several incoming products may land on the same stored document — merge them in order.
      // `fields` holds only what the pipeline owns, so nothing else is ever $set.
      const working = new Map<string, { base: any; fields: Record<string, unknown>; sources: MongoProduct[] }>();
      const inserts: Array<{ doc: any; sources: MongoProduct[] }> = [];
      const current = (d: any) => {
        const w = working.get(String(d._id));
        return w ? { ...w.base, ...w.fields } : d;
      };

      for (const p of batch) {
        const target = find(p, [...docs.map(current), ...inserts.map(x => x.doc)]);
        const pendingInsert = target ? inserts.find(x => x.doc === target) : undefined;
        if (pendingInsert) {
          Object.assign(pendingInsert.doc, mergeProduct(pendingInsert.doc, p, now, opts));
          pendingInsert.sources.push(p);
        } else if (target) {
          if (attempt === 0) result.matched++;
          const id = String(target._id);
          const w = working.get(id);
          const base = w?.base ?? docs.find(d => String(d._id) === id);
          working.set(id, { base, fields: { ...w?.fields, ...mergeProduct(target, p, now, opts) }, sources: [...(w?.sources ?? []), p] });
        } else if (isInsertable(p)) {
          inserts.push({ doc: mergeProduct(null, p, now, opts), sources: [p] });
        } else {
          result.skipped++;
        }
      }

      if (guard) {
        for (const w of working.values()) {
          try {
            const checked = await guard.check(w.base, w.fields.retailers as any[] | undefined, now);
            if (checked.retailers) {
              const rating = (w.fields.rating ?? w.base?.rating) as number | undefined;
              const reviewCount = (w.fields.reviewCount ?? w.base?.reviewCount) as number | undefined;
              w.fields = { ...w.fields, retailers: checked.retailers, ...derivePricing(checked.retailers, rating, reviewCount) };
            }
            if (checked.suspects.length) await guard.report(checked.suspects, collectionName);
          } catch (e: any) {
            console.warn(`[price-guard] check skipped: ${e?.message ?? e}`);
          }
        }
      }
      const points: PriceObservation[] = [];

      if (inserts.length) {
        let toInsert = inserts;
        if (opts.identity) {
          for (const x of inserts) x.doc._id = new ObjectId();
          const blocked = await opts.identity.claim(inserts.map(x => ({ productId: x.doc._id, keys: listingKeys(x.doc) })));
          toInsert = inserts.filter(x => !blocked.has(String(x.doc._id)));
          // Another writer is inserting (or just inserted) the same listing: re-read and merge into it next attempt
          for (const x of inserts) if (blocked.has(String(x.doc._id))) {
            if (lastAttempt) result.conflicts++; else retry.push(...x.sources);
          }
        }
        if (toInsert.length) {
          try {
            const r = await col.insertMany(toInsert.map(x => x.doc), { ordered: false });
            result.inserted += r.insertedCount;
            if (history) for (const x of toInsert) points.push(...priceObservations(x.doc._id, undefined, x.doc.retailers, collectionName, now));
          } catch (e: any) {
            const errs = writeErrorsOf(e);
            if (!errs.length || errs.some(w => !isDuplicateKey(w))) throw e;
            result.inserted += insertedCountOf(e);
            const failed = errs.map(w => toInsert[w.index]).filter(Boolean);
            await opts.identity?.release(failed.map(x => x.doc._id)).catch(() => {});
            for (const x of failed) {
              // Unique name index: a concurrent insert of the same product resolves on the retry; a different listing
              // with an identical title cannot be stored until the name index is no longer unique
              if (lastAttempt) result.nameCollisions!++;
              else retry.push(...x.sources);
            }
          }
        }
      }

      const updates: Array<{ base: any; set: Record<string, unknown>; sources: MongoProduct[] }> = [];
      for (const { base, fields, sources } of working.values()) {
        const set = planUpdate(base, fields, now, refreshMs);
        if (set) updates.push({ base, set, sources });
        else result.unchanged!++;
      }
      if (updates.length) {
        const filterOf = (u: { base: any }) => ({ _id: u.base._id, updatedAt: u.base.updatedAt ?? null });
        let conflicted: typeof updates = [];
        if (col.bulkWrite) {
          const r = await col.bulkWrite(updates.map(u => ({ updateOne: { filter: filterOf(u), update: { $set: u.set } } })), { ordered: false });
          result.updated += r.modifiedCount;
          if (r.matchedCount < updates.length) {
            // Which ones lost the race: their stored updatedAt is not the one this batch wrote
            const after = await col.find({ _id: { $in: updates.map(u => u.base._id) } }, { projection: { updatedAt: 1 } }).toArray();
            const wrote = new Set(after.filter(d => d.updatedAt && new Date(d.updatedAt).getTime() === now.getTime()).map(d => String(d._id)));
            conflicted = updates.filter(u => !wrote.has(String(u.base._id)));
          }
        } else {
          for (const u of updates) {
            const r = await col.updateOne(filterOf(u), { $set: u.set });
            if (r.matchedCount === 0) conflicted.push(u);
            else if (r.modifiedCount > 0) result.updated++;
          }
        }
        for (const u of conflicted) {
          result.conflicts++;
          retry.push(...u.sources);
        }
        if (history) {
          const lost = new Set(conflicted);
          for (const u of updates) if (!lost.has(u) && 'retailers' in u.set) {
            points.push(...priceObservations(u.base._id, u.base.retailers, u.set.retailers as any[], collectionName, now));
          }
        }
      }
      if (history && points.length) await history.record(points);
    }
    pending = retry;
  }
  if (pending.length) console.warn(`[push] ${pending.length} product(s) not written — stored documents kept changing (concurrent edits).`);
  return result;
}

// ── Main callable function ────────────────────────────────────────────────────

export interface PushResult {
  mongoInserted: number;
  mongoUpdated: number;
  /** incoming products merged into existing documents */
  matchedExisting: number;
  /** matched products that needed no write (same values) */
  unchanged?: number;
  /** new listings not inserted: another product has the same name */
  nameCollisions?: number;
  /** bundles dropped before writing (no name/price/image) or with nothing insertable */
  skipped: number;
  chromaVectors: number;
  /** Outcome of asking the backend to map categories/roles/variants for the pushed products */
  mapping: MappingRequestResult;
  errors: string[];
}

export async function pushToDatabase(
  rawBundles: BundledProduct[],
  opts: { collection?: ProductsCollection; now?: Date; requestMapping?: () => Promise<MappingRequestResult> } & WriteOptions = {},
): Promise<PushResult> {
  const errors: string[] = [];

  const bundles = mergeDuplicateBundles(rawBundles);
  const products = bundles.map(toMongoProduct).filter((p): p is MongoProduct => p !== null);
  console.log(`[push] ${rawBundles.length} bundles → ${bundles.length} after dedupe → ${products.length} valid products`);

  const offers = products.flatMap(p => p.retailers);
  const unknownStock = offers.filter(o => o.stockStatus === 'unknown').length;
  const unobserved = offers.filter(o => !o.lastSeenAt).length;
  if (unknownStock) console.log(`[push] ${unknownStock}/${offers.length} offers have unknown stock (kept, labelled unknown).`);
  if (unobserved) console.warn(`[push] ${unobserved} offers carry no observation time — their lastSeenAt is left as stored.`);

  const now = opts.now ?? new Date();
  const write = async (col: ProductsCollection) => {
    await ensurePushIndexes(col);
    return products.length
      ? writeProducts(col, products, now, {
        isOwnImage: opts.isOwnImage, deferImages: opts.deferImages, identity: opts.identity, lastSeenRefreshMs: opts.lastSeenRefreshMs, distinctListings: opts.distinctListings,
        preferPageGallery: opts.preferPageGallery,
      })
      : { inserted: 0, updated: 0, matched: 0, conflicts: 0, skipped: 0 };
  };

  let written: WriteResult;
  if (opts.collection) {
    written = await write(opts.collection);
  } else {
    console.log(`[push] Target: ${getMongoConfig().dbName}.products_clean`);
    written = await withProductsCollection(col => write(col as unknown as ProductsCollection));
  }
  console.log(`[push] ${written.inserted} new, ${written.updated} updated, ${written.unchanged ?? 0} unchanged, ${written.skipped} skipped (no priced offer or no image, and no existing product to join), ${written.conflicts} write conflict(s)` +
    (written.nameCollisions ? `, ${written.nameCollisions} not inserted (another product has the same name)` : ''));
  if (written.conflicts) errors.push(`${written.conflicts} write conflict(s) with concurrent edits`);

  // Categories, roles and variant groups are owned by the backend — ask it to map pending products
  const mapping = await (opts.requestMapping ?? requestIngestMapping)();
  if (!mapping.ok) errors.push(`Backend mapping not applied: ${mapping.message} (products stay pending; run it again later)`);

  const pushed = {
    mongoInserted: written.inserted,
    mongoUpdated: written.updated,
    matchedExisting: written.matched,
    unchanged: written.unchanged ?? 0,
    nameCollisions: written.nameCollisions ?? 0,
    skipped: written.skipped + (bundles.length - products.length),
    mapping,
  };
  if (opts.collection) return { ...pushed, chromaVectors: 0, errors };

  let chromaVectors = 0;

  if (!isEmbeddingAvailable()) {
    console.warn('[push] OPENAI_API_KEY not set — skipping ChromaDB');
    return { ...pushed, chromaVectors, errors };
  }
  // Chroma Cloud stopped accepting writes on 7 Dec 2026: pushing failed on every call. Opt back in with CHROMA_PUSH_ENABLED=true
  // once a writable vector store is configured.
  if (!/^(1|true|yes|on)$/i.test(process.env.CHROMA_PUSH_ENABLED ?? '')) {
    return { ...pushed, chromaVectors, errors };
  }
  if (!isChromaAvailable()) {
    console.warn('[push] ChromaDB not configured — skipping');
    return { ...pushed, chromaVectors, errors };
  }

  try {
    // Reuse embeddings computed by the bundler; only embed bundles that lack one (e.g. after a resume)
    const missing = bundles.filter(b => !b.embedding?.length);
    if (missing.length > 0) {
      console.log(`[push] Generating ${missing.length} missing embeddings...`);
      const texts = missing.map(b =>
        [b.name, b.description?.slice(0, 200), ...(b.tags ?? []).slice(0, 15)]
          .filter(Boolean).join(' ').slice(0, 800)
      );
      const embeddings = await embedBatch(texts);
      missing.forEach((b, i) => { b.embedding = embeddings[i]; });
    }

    const chromaDocs = bundles.map(bundle => {
      const taxonomy = taxonomyOf(bundle);
      return {
        id:            crypto.createHash('sha256').update((bundle.name ?? '').toLowerCase().trim()).digest('hex').slice(0, 24),
        name:          bundle.name ?? 'Unknown',
        embedding:     bundle.embedding!,
        broadCategory: taxonomy.broadCategory,
        subCategory:   taxonomy.subCategory,
        tags:          bundle.tags ?? [],
        lowestPrice:   bundle.lowestPrice,
        highestPrice:  bundle.highestPrice,
        retailerCount: bundle.retailerCount,
      };
    });

    await connectChroma();
    await upsertProductsBatch(chromaDocs);
    chromaVectors = chromaDocs.length;
    console.log(`[push] ChromaDB: ${chromaVectors} vectors upserted`);
  } catch (e: any) {
    const msg = `ChromaDB push failed: ${e.message}`;
    console.error(`[push] ${msg}`);
    errors.push(msg);
  }

  return { ...pushed, chromaVectors, errors };
}

// ── Backend mapping ───────────────────────────────────────────────────────────

export interface MappingRequestResult {
  ok: boolean;
  message: string;
  mapped?: number;
}

/**
 * Asks peppy-be to apply its category / product-role / variant-group mapping to every product
 * flagged ingestMappingStatus: 'pending'. Idempotent: a failed call leaves products pending and
 * the next call (or `npm run ingest:apply-mapping` in the backend) picks them up.
 */
export async function requestIngestMapping(env: NodeJS.ProcessEnv = process.env): Promise<MappingRequestResult> {
  const beUrl = env.PEPPY_BE_URL;
  const apiKey = env.SCRAPER_API_KEY;
  if (!beUrl) return { ok: false, message: 'PEPPY_BE_URL is not set' };
  if (!apiKey) return { ok: false, message: 'SCRAPER_API_KEY is not set (the mapping endpoint requires it)' };
  try {
    const res = await axios.post(`${beUrl}/api/v1/admin/scraper/ingest/apply-mapping`, {}, {
      timeout: 300000,
      headers: { [SCRAPER_API_KEY_HEADER]: apiKey },
      validateStatus: () => true,
    });
    if (res.status !== 200 || !res.data?.success) {
      return { ok: false, message: `HTTP ${res.status}: ${String(res.data?.error ?? '').slice(0, 200)}` };
    }
    const mapped = res.data.data?.mapped ?? 0;
    console.log(`[push] Backend mapping applied to ${mapped} product(s).`);
    return { ok: true, message: 'mapped', mapped };
  } catch (e: any) {
    return { ok: false, message: e.message };
  }
}

/**
 * Coalesces mapping requests: parallel pushes used to call the backend after every category, each call mapping the
 * whole pending queue. Now at most one call runs at a time, at most one per `minIntervalMs`; requests in between are
 * folded into one trailing call. flush() waits for that trailing call (call it at the end of a run).
 */
export function createMappingThrottle(
  request: () => Promise<MappingRequestResult> = requestIngestMapping,
  minIntervalMs = 60_000,
  clock: () => number = () => Date.now(),
) {
  let running: Promise<MappingRequestResult> | null = null;
  let lastStart = -Infinity;
  let dirty = false;
  let timer: NodeJS.Timeout | null = null;
  let last: MappingRequestResult = { ok: true, message: 'not requested yet' };

  const run = (): Promise<MappingRequestResult> => {
    dirty = false;
    lastStart = clock();
    running = request()
      .then(r => (last = r), (e: any) => (last = { ok: false, message: String(e?.message ?? e) }))
      .finally(() => { running = null; if (dirty) schedule(); });
    return running;
  };
  const schedule = () => {
    if (timer || running) return;
    const wait = Math.max(0, lastStart + minIntervalMs - clock());
    if (wait === 0) { void run(); return; }
    timer = setTimeout(() => { timer = null; if (dirty && !running) void run(); }, wait);
    timer.unref?.();
  };
  return {
    /** Ask for a mapping pass; returns the last known outcome (deferred requests report ok — they run shortly). */
    async request(): Promise<MappingRequestResult> {
      dirty = true;
      if (!running && clock() - lastStart >= minIntervalMs) return run();
      schedule();
      return { ok: last.ok, message: last.ok ? 'mapping queued' : last.message };
    },
    /** Runs any queued request now and waits for it; resolves with the latest outcome. */
    async flush(): Promise<MappingRequestResult> {
      for (;;) {
        if (timer) { clearTimeout(timer); timer = null; }
        if (running) { await running; continue; }
        if (dirty) { await run(); continue; }
        return last;
      }
    },
  };
}

// ── Stale offers ──────────────────────────────────────────────────────────────

/**
 * Offers this pipeline wrote carry lastSeenAt. One not observed for `days` is stale: its price
 * is old and its stock is no longer evidenced, so it becomes isStale + unknown stock (absence of
 * data is not evidence of unavailability) and leaves the price range. Derived prices are
 * recomputed in the same write. Offers from other importers have no lastSeenAt and are untouched.
 */
export function markStaleInDocument(doc: any, cutoff: Date): Record<string, unknown> | null {
  let changed = false;
  const retailers = (doc.retailers ?? []).map((r: any) => {
    if (!r.lastSeenAt || r.isStale === true || new Date(r.lastSeenAt) >= cutoff) return r;
    changed = true;
    return { ...r, isStale: true, stockStatus: 'unknown', inStock: null };
  });
  if (!changed) return null;
  return { retailers, ...derivePricing(retailers, doc.rating, doc.reviewCount) };
}

/** Longest time a scheduled scrape may skip a product because it was seen recently. */
function longestFreshHours(env: NodeJS.ProcessEnv): number {
  const hours = (raw: string | undefined, fallback: number) => {
    const n = Number(raw?.trim() || NaN);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  let perPlatform: number[] = [];
  try {
    perPlatform = Object.values(parsePlatformFreshHours(env.SHOPPING_BULK_FRESH_HOURS_BY_PLATFORM));
  } catch { /* the bulk job itself refuses to start with a bad value */ }
  return Math.max(hours(env.SHOPPING_BULK_FRESH_HOURS, 168), hours(env.GROCERY_FRESH_HOURS, 168), ...perPlatform);
}

/** Time a run needs to come back to a product once it is due again. */
const RESCRAPE_MARGIN_DAYS = 3;

/**
 * Days without an observation after which an offer is stale: STALE_OFFER_DAYS, but never shorter than the time the
 * scrapers leave a product alone on purpose. With 3 days and a weekly scrape, most good offers would be hidden.
 */
export function staleOfferDays(env: NodeJS.ProcessEnv = process.env): number {
  const least = longestFreshHours(env) / 24 + RESCRAPE_MARGIN_DAYS;
  const configured = parseFloat(env.STALE_OFFER_DAYS || '');
  if (!Number.isFinite(configured)) return least;
  if (configured < least) {
    console.warn(`[stale-offers] STALE_OFFER_DAYS=${configured} is shorter than the scrape interval; using ${least} days`);
    return least;
  }
  return configured;
}

/** Only what markStaleInDocument and the write guard read. */
const STALE_PROJECTION = { retailers: 1, rating: 1, reviewCount: 1, updatedAt: 1 };
const STALE_WRITES_AT_ONCE = 10;

export async function markStaleOffers(
  days = staleOfferDays(),
  opts: { collection?: ProductsCollection; now?: Date } = {},
): Promise<number> {
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - days * 24 * 3600 * 1000);
  const run = async (col: ProductsCollection) => {
    let staleOffers = 0;
    const markOne = async (doc: any) => {
      const update = markStaleInDocument(doc, cutoff);
      if (!update) return;
      const r = await col.updateOne({ _id: doc._id, updatedAt: doc.updatedAt ?? null }, { $set: { ...update, updatedAt: now } });
      if (r.modifiedCount > 0) {
        staleOffers += (update.retailers as any[]).filter((o, i) => o.isStale && !doc.retailers[i].isStale).length;
      }
    };
    // One batch of documents in memory at a time: after a long pause this can be most of the catalogue
    let batch: any[] = [];
    const found = col.find({ retailers: { $elemMatch: { lastSeenAt: { $lt: cutoff }, isStale: { $ne: true } } } }, { projection: STALE_PROJECTION });
    for await (const doc of eachDoc(found, 500)) {
      batch.push(doc);
      if (batch.length < STALE_WRITES_AT_ONCE) continue;
      await Promise.all(batch.map(markOne));
      batch = [];
    }
    await Promise.all(batch.map(markOne));
    return staleOffers;
  };
  return opts.collection ? run(opts.collection) : withProductsCollection(col => run(col as unknown as ProductsCollection));
}

// ── Load bundles from JSON file ───────────────────────────────────────────────
export function loadBundlesFromJson(jsonPath: string): BundledProduct[] {
  const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  return raw.bundles ?? [];
}
