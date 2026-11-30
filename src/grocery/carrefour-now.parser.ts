import * as cheerio from 'cheerio';
import type { TalabatGroceryItem } from './talabat-grocery.types';

// Carrefour UAE category listings (/mafuae/en/c/<code>?currentPage=N) are Next.js App Router pages.
// The data arrives as `self.__next_f.push([1,"<chunk>"])` scripts whose string chunks concatenate into
// the RSC "flight" stream. Each product is one object:
//   {"uid":"master-product-card","componentDTO":{
//      "additionalAttributes":{ productId, productName, sellingPrice, markedPrice, currency, imageUrl,
//                               productUrl, stock:{stockLevelStatus}, shippingIndicator, isSponsored,
//                               productCategory[] , … },
//      "analytics":{"links":{"defaultImages":[<1700px image urls>]}}, … }}
// and the page carries "pagination":{pageSize,totalPages,totalResults,currentPage(0-based),…}.
// Prices are AED major units (21.99). Verified on live pages 2026-11-27.

export interface CarrefourNowItem extends TalabatGroceryItem {
  /** Absolute or site-relative product page path, e.g. /mafuae/en/ready-meals/<slug>/p/1604148 */
  productUrl?: string;
  /** SLOTTED (scheduled), EXPRESS (NOW), QCOMM (Rapid)… as served for the resolved store. */
  shippingIndicator?: string;
  isSponsored?: boolean;
  /** Carrefour category codes the product sits in, lower-case (e.g. ["f6000000","f6040000"]). */
  categoryCodes?: string[];
}

export interface CarrefourNowParseResult {
  items: CarrefourNowItem[];
  sourceUrl: string;
  /** 0-based page index as reported by the page (null when the page has no pagination block). */
  currentPage: number | null;
  totalPages: number | null;
  totalResults: number | null;
  warnings: string[];
}

const CARD_KEY = '{"uid":"master-product-card"';
const NOT_FOUND_RE = /No results found/i;

/** Concatenate the string chunks of every self.__next_f.push([1,"…"]) script. '' when none. */
export function decodeNextFlight(html: string): string {
  const $ = cheerio.load(html);
  let out = '';
  $('script').each((_i, el) => {
    const src = $(el).html() || '';
    const start = src.indexOf('self.__next_f.push(');
    if (start < 0) return;
    const argStart = start + 'self.__next_f.push('.length;
    const argEnd = src.lastIndexOf(')');
    if (argEnd <= argStart) return;
    try {
      const arr = JSON.parse(src.slice(argStart, argEnd));
      if (Array.isArray(arr) && typeof arr[1] === 'string') out += arr[1];
    } catch {
      // non-JSON push (rare: binary/form-state chunks) — skip
    }
  });
  return out;
}

/** The balanced {...} JSON object starting at `start` (string-aware), or null. */
function objectAt(s: string, start: number): string | null {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

function positive(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function isHttp(u: unknown): u is string {
  return typeof u === 'string' && /^https?:\/\//.test(u);
}

/**
 * Unique images, largest first: defaultImages are the 1700px renditions; imageUrl / mediaUrls are the
 * same assets at 300px ("?im=Resize=(300,300)"), so variants are collapsed by their path.
 */
function uniqueImages(urls: unknown[]): string[] {
  const byAsset = new Map<string, string>();
  for (const u of urls) {
    if (!isHttp(u)) continue;
    const asset = u.split('?')[0];
    if (!byAsset.has(asset)) byAsset.set(asset, u);
  }
  return [...byAsset.values()];
}

function stockFrom(status: unknown): number | null {
  if (typeof status !== 'string') return null;
  if (/^(inStock|lowStock)$/i.test(status)) return 1;
  if (/out ?of ?stock|outOfStock|unavailable/i.test(status)) return 0;
  return null;
}

function cardToItem(card: any): CarrefourNowItem | { skip: string } {
  const dto = card?.componentDTO ?? {};
  const a = dto.additionalAttributes ?? {};
  const id = a.productId != null ? String(a.productId) : '';
  if (!id) return { skip: 'card without productId' };
  const title = String(a.productName ?? '').replace(/\s+/g, ' ').trim();
  if (!title) return { skip: `card ${id}: missing name` };
  if (a.currency && a.currency !== 'AED') return { skip: `card ${id}: non-AED currency ${a.currency}` };
  const price = positive(a.sellingPrice);
  if (price === undefined) return { skip: `card ${id} ("${title}"): missing/invalid price` };
  const marked = positive(a.markedPrice);

  const defaults: unknown[] = dto.analytics?.links?.defaultImages ?? [];
  const media: unknown[] =
    (dto.productCardComponents ?? []).find((c: any) => c?.uid === 'product-media')?.componentDTO?.media?.mediaUrls ?? [];
  const images = uniqueImages([...defaults, a.imageUrl, ...media]);

  return {
    id,
    sku: id,
    slug: id,
    title,
    price,
    originalPrice: marked && marked > price ? marked : undefined,
    discountPercentage: marked && marked > price ? Math.round((1 - price / marked) * 100) : undefined,
    image: images[0],
    images,
    stockAmount: stockFrom(a.stock?.stockLevelStatus),
    productUrl: typeof a.productUrl === 'string' ? a.productUrl : undefined,
    shippingIndicator: typeof a.shippingIndicator === 'string' ? a.shippingIndicator : undefined,
    isSponsored: a.isSponsored === true,
    categoryCodes: Array.isArray(a.productCategory) ? a.productCategory.map(String) : undefined,
  };
}

/**
 * Pure parser for a Carrefour UAE category listing page: HTML in, product cards out. Never fetches,
 * never persists. Dedupes by productId within the page (sponsored cards repeat organic ones).
 */
export function parseCarrefourNow(html: string, sourceUrl: string): CarrefourNowParseResult {
  const warnings: string[] = [];
  const flight = decodeNextFlight(html) || html; // fall back to the raw page (unescaped inline JSON)
  const result: CarrefourNowParseResult = { items: [], sourceUrl, currentPage: null, totalPages: null, totalResults: null, warnings };

  const pag = flight.match(/"pagination":(\{[^{}]*\})/);
  if (pag) {
    try {
      const p = JSON.parse(pag[1]);
      result.currentPage = Number.isFinite(p.currentPage) ? p.currentPage : null;
      result.totalPages = Number.isFinite(p.totalPages) ? p.totalPages : null;
      result.totalResults = Number.isFinite(p.totalResults) ? p.totalResults : null;
    } catch { /* ignore */ }
  }

  const seen = new Set<string>();
  let idx = 0;
  let cards = 0;
  while ((idx = flight.indexOf(CARD_KEY, idx)) >= 0) {
    const raw = objectAt(flight, idx);
    idx += CARD_KEY.length;
    if (!raw) { warnings.push('truncated product card'); continue; }
    cards++;
    let card: any;
    try { card = JSON.parse(raw); } catch { warnings.push('unparseable product card'); continue; }
    const item = cardToItem(card);
    if ('skip' in item) { warnings.push(item.skip); continue; }
    if (seen.has(item.id!)) continue;
    seen.add(item.id!);
    result.items.push(item);
  }

  if (cards === 0) {
    warnings.push(NOT_FOUND_RE.test(html) ? 'no results (past the last page or empty category)' : 'no product cards found (page may be a block or shell)');
  } else if (result.items.length === 0) {
    warnings.push('product cards present but none parsed cleanly');
  }
  return result;
}
