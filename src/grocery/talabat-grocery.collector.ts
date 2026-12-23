import { canonicalProductUrl } from '../services/product-identity';
import { realImages } from './placeholder-images';
import { fetchHTMLViaUnlocker } from '../services/brightdata.service';
import { fetchGroceryPageViaScrapeDo, scrapeDoEnabledFor } from '../services/scrapedo-transport';
import { BundledProduct, normalizeGtin, RetailerOffer, toStockStatus } from '../parsers/types';
import { parseTalabatGrocery } from './talabat-grocery.parser';
import type { TalabatGroceryItem } from './talabat-grocery.types';
import {
  GROCERY_BROAD_CATEGORY,
  GROCERY_DEFAULT_MAX,
  GroceryStoreTarget,
  TALABAT_PILOT,
} from './talabat-grocery.config';

const CURRENCY = 'AED'; // Talabat UAE serves prices in AED major units.

/**
 * Build a stable, unique URL per grocery item. Talabat serves a whole (sub)category on one page,
 * so every item on that page shares the page URL. Product identity downstream (dedupe + the
 * backend's offer matching) keys partly on the canonical URL (path only), so items MUST NOT share
 * a URL or they collapse into one document. We append the item's own slug (fallback: SKU) to the
 * category path to give each item a unique, on-domain URL.
 */
const TALABAT_STORE_PATH = /^\/([a-z]{2,3}\/)?([a-z]{2,3})\/grocery\/(\d+)\/([^/?#]+)/i;

/** URL slug of a product name, the way Talabat writes them ("Dettol Handwash, 200ml" → "dettol-handwash-200ml"). */
export const slugify = (s: string): string =>
  s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * Talabat's own product page: /<country>/grocery/<branch id>/<store slug>/product/<item slug>/s/<sku>?aid=<area>
 * (seen on indexed pages, 23 Dec 2026). The category page with the item slug after it, which we stored before, is a 404.
 * Null when the URL is not a Talabat store URL or there is no SKU.
 */
export function talabatProductUrl(storeOrPageUrl: string, sku: string | null | undefined, slug: string | null | undefined): string | null {
  if (!sku) return null;
  try {
    const u = new URL(storeOrPageUrl);
    if (!/(^|\.)talabat\.com$/i.test(u.hostname)) return null;
    const m = TALABAT_STORE_PATH.exec(u.pathname);
    if (!m) return null;
    const [, lang = '', country, branchId, storeSlug] = m;
    const itemSlug = slugify(slug ?? '') || 'item';
    const aid = u.searchParams.get('aid');
    return `${u.origin}/${lang}${country}/grocery/${branchId}/${storeSlug}/product/${itemSlug}/s/${encodeURIComponent(sku)}${aid ? `?aid=${aid}` : ''}`;
  } catch {
    return null;
  }
}

export function itemUrl(sourceUrl: string, item: TalabatGroceryItem): string {
  const talabat = talabatProductUrl(sourceUrl, item.sku, item.slug || item.title);
  if (talabat) return talabat;
  const token = item.slug || item.sku;
  if (!token) return sourceUrl;
  try {
    const u = new URL(sourceUrl);
    const path = u.pathname.replace(/\/+$/, '');
    // Idempotent: when the URL is already the item's own page (ends with its slug or its id), don't append
    // again (noon and the listing platforms pass a real per-product URL; Careem Quik's ends with the id,
    // /pdp/<slug>/<id>/, and gives 404 with anything after it). Otherwise append to make a shared page URL unique.
    const own = [token, item.sku].filter((t): t is string => !!t);
    if (own.some(t => path.endsWith(`/${encodeURIComponent(t)}`) || path.endsWith(`/${t}`))) {
      u.pathname = path;
    } else {
      u.pathname = `${path}/${encodeURIComponent(token)}`;
    }
    return u.toString();
  } catch {
    return sourceUrl;
  }
}

export interface GroceryCollectOptions {
  max?: number;
  /** Injectable fetcher (tests pass a stub; production uses Bright Data Unlocker). */
  fetchHtml?: (url: string) => Promise<string>;
  logger?: Pick<Console, 'log' | 'warn'>;
  now?: Date;
}

export interface GroceryCollectResult {
  bundles: BundledProduct[];
  pagesFetched: number;
  itemsSeen: number;
  warnings: string[];
}

export interface GroceryBundleContext {
  subCategory: string;
  tags: string[];
  retailerId: string;
  retailerName: string;
  sourceUrl: string;
  /**
   * The page a shopper should open, when the item has no page of its own (Deliveroo: items open in a pop-up on the
   * store menu, and /menu/.../<store>/<item id> is a 404). The offer keeps its per-item identity URL as canonicalUrl,
   * so offers of one store never collapse into one product. Used only for items with a SKU.
   */
  linkUrl?: string;
  observedAt: string;
}

export function itemToBundle(
  item: TalabatGroceryItem,
  ctx: GroceryBundleContext,
): BundledProduct | null {
  const images = realImages(item.images); // a platform's "no photo" placeholder is no image
  if (images.length === 0) return null; // mongo rejects image-less products; drop early.

  const inStock = item.stockAmount === null ? null : item.stockAmount > 0;
  const rating = typeof item.rating === 'number' && item.rating > 0 && item.rating <= 5 ? item.rating : null;
  const reviewCount = rating !== null && typeof item.reviewCount === 'number' && item.reviewCount > 0 ? Math.round(item.reviewCount) : null;
  const identityUrl = itemUrl(ctx.sourceUrl, item);
  const link = ctx.linkUrl && item.sku ? ctx.linkUrl : identityUrl;
  const offer: RetailerOffer = {
    retailerId: ctx.retailerId,
    retailerName: ctx.retailerName,
    price: item.price,
    currency: CURRENCY,
    inStock,
    stockStatus: toStockStatus(inStock),
    productUrl: link,
    ...(link !== identityUrl ? { canonicalUrl: canonicalProductUrl(identityUrl) } : {}),
    imageUrl: images[0],
    ratings: rating,
    reviewCount,
    externalId: item.sku ?? null,
    observedAt: ctx.observedAt,
  };
  if (typeof item.originalPrice === 'number' && item.originalPrice > item.price) offer.originalPrice = item.originalPrice;
  const gtin = normalizeGtin(item.barcode);
  if (gtin) offer.gtin = gtin;

  return {
    name: item.title,
    description: item.description ?? null,
    category: GROCERY_BROAD_CATEGORY,
    broadCategory: GROCERY_BROAD_CATEGORY,
    subCategory: ctx.subCategory,
    tags: ctx.tags,
    images,
    lowestPrice: item.price,
    highestPrice: item.price,
    rating,
    reviewCount,
    retailerCount: 1,
    retailers: [offer],
    ...(item.brand ? { brand: item.brand } : {}),
  };
}

/**
 * Crawl a grocery store's configured category pages, parse products, and map them to
 * BundledProducts tagged "Groceries". Dedupes by SKU across pages and caps the total.
 * One Bright Data Unlocker request per category page.
 */
export async function collectTalabatGrocery(
  target: GroceryStoreTarget = TALABAT_PILOT,
  opts: GroceryCollectOptions = {},
): Promise<GroceryCollectResult> {
  const max = opts.max ?? GROCERY_DEFAULT_MAX;
  const fetchHtml = opts.fetchHtml ?? (scrapeDoEnabledFor('talabat') ? fetchGroceryPageViaScrapeDo : fetchHTMLViaUnlocker);
  const logger = opts.logger ?? console;
  const observedAt = (opts.now ?? new Date()).toISOString();

  const bundles: BundledProduct[] = [];
  const warnings: string[] = [];
  const seenSku = new Set<string>();
  let pagesFetched = 0;
  let itemsSeen = 0;

  for (const cat of target.categories) {
    if (bundles.length >= max) break;
    let html: string;
    try {
      html = await fetchHtml(cat.url);
      pagesFetched++;
    } catch (e: any) {
      warnings.push(`fetch failed for ${cat.url}: ${e?.message ?? e}`);
      logger.warn(`[grocery] fetch failed: ${cat.url} — ${e?.message ?? e}`);
      continue;
    }

    const parsed = parseTalabatGrocery(html, cat.url);
    warnings.push(...parsed.warnings.map(w => `${cat.url}: ${w}`));
    itemsSeen += parsed.items.length;

    for (const item of parsed.items) {
      if (bundles.length >= max) break;
      // Dedupe by SKU across pages; items without a SKU are always kept.
      if (item.sku) {
        if (seenSku.has(item.sku)) continue;
        seenSku.add(item.sku);
      }
      const bundle = itemToBundle(item, {
        subCategory: cat.subCategory,
        tags: cat.tags,
        retailerId: target.retailerId,
        retailerName: target.retailerName,
        sourceUrl: cat.url,
        observedAt,
      });
      if (bundle) bundles.push(bundle);
    }

    logger.log(`[grocery] ${cat.url} → ${parsed.items.length} items (${bundles.length}/${max} collected)`);
  }

  return { bundles, pagesFetched, itemsSeen, warnings };
}
