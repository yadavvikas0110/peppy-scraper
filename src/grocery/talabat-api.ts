/**
 * Talabat Mart (grocery) through talabat's own JSON API, as Scrape.do support described it (Dec 2026). The grocery
 * web pages (area lists, store and subcategory pages) are no longer served through Scrape.do — they answer 400 "This
 * page is currently not available through the API … available from api.talabat.com".
 *
 *   1. vendor id   www.talabat.com/nextApi/groceries/stores/<branchId>/feed?countryId=4 → `dhVendorId` (a UUID).
 *                  Needs super=true (residential); once per store, then kept in the store's refresh state.
 *   2. categories  api.talabat.com/grocery/v1/ae/vendors/<vendorId>/category-trees?languageCode=en
 *   3. products    api.talabat.com/grocery/v1/bff/ae/vendors/<vendorId>/categories/<categoryId>/products
 *                  ?languageCode=en&pageNumber=<0-based> — 20 per page (pageSize is ignored), until `last_page`.
 *
 * Steps 2 and 3 cost 1 credit each. The numeric branch id is not accepted in place of the UUID.
 */
import type { TalabatGroceryItem } from './talabat-grocery.types';

const API = 'https://api.talabat.com/grocery';
const UAE_COUNTRY_ID = 4;

export const talabatVendorFeedUrl = (branchId: string) =>
  `https://www.talabat.com/nextApi/groceries/stores/${encodeURIComponent(branchId)}/feed?countryId=${UAE_COUNTRY_ID}`;

export const talabatCategoryTreeUrl = (vendorId: string) =>
  `${API}/v1/ae/vendors/${encodeURIComponent(vendorId)}/category-trees?languageCode=en`;

export const talabatProductsUrl = (vendorId: string, categoryId: string, pageNumber: number) =>
  `${API}/v1/bff/ae/vendors/${encodeURIComponent(vendorId)}/categories/${encodeURIComponent(categoryId)}/products?languageCode=en&pageNumber=${pageNumber}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** The store's `dhVendorId` anywhere in the feed response, or null. */
export function findVendorId(body: string): string | null {
  const seen = new Set<unknown>();
  const walk = (x: unknown): string | null => {
    if (!x || typeof x !== 'object' || seen.has(x)) return null;
    seen.add(x);
    if (!Array.isArray(x)) {
      const v = (x as Record<string, unknown>).dhVendorId;
      if (typeof v === 'string' && UUID.test(v.trim())) return v.trim();
    }
    for (const child of Object.values(x as object)) {
      const found = walk(child);
      if (found) return found;
    }
    return null;
  };
  const found = walk(parseJson(body));
  if (found) return found;
  // A response that is not JSON (an HTML page carrying the store state) still names it
  const m = /"dhVendorId"\s*:\s*"([0-9a-f-]{36})"/i.exec(body);
  return m && UUID.test(m[1]) ? m[1] : null;
}

export interface TalabatApiCategory {
  id: string;
  /** Subcategory name, e.g. "Foundation" */
  name: string;
  /** Top-level category it belongs to, e.g. "Face" (the subcategory's own name when it has no parent) */
  parent: string;
  /** Talabat's product count (estimate) */
  count: number | null;
}

/** Every leaf of the category tree (a top-level category without subcategories is a leaf itself). */
export function parseTalabatCategoryTree(body: string): TalabatApiCategory[] | null {
  const data = parseJson(body) as any;
  const tree = Array.isArray(data?.category_tree) ? data.category_tree : null;
  if (!tree) return null;
  const out: TalabatApiCategory[] = [];
  const seen = new Set<string>();
  const add = (n: any, parent: string) => {
    const id = typeof n?.id === 'string' ? n.id.trim() : '';
    const name = typeof n?.name === 'string' ? n.name.trim() : '';
    if (!id || !name || seen.has(id)) return;
    seen.add(id);
    out.push({ id, name, parent, count: typeof n.count === 'number' ? n.count : null });
  };
  for (const top of tree) {
    const topName = typeof top?.name === 'string' ? top.name.trim() : '';
    const subs = Array.isArray(top?.sub_categories) ? top.sub_categories : [];
    if (subs.length) for (const s of subs) add(s, topName || 'Groceries');
    else add(top, topName || 'Groceries');
  }
  return out;
}

const attr = (p: any, id: string): string | undefined => {
  const a = Array.isArray(p?.attributes) ? p.attributes.find((x: any) => x?.id === id) : undefined;
  const v = typeof a?.name === 'string' ? a.name.trim() : '';
  return v || undefined;
};

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export interface TalabatApiProductsPage {
  items: TalabatGroceryItem[];
  lastPage: boolean;
}

/** One products page. null when the body is not a products response (an error page, a block). */
export function parseTalabatApiProducts(body: string): TalabatApiProductsPage | null {
  const data = parseJson(body) as any;
  if (!data || !Array.isArray(data.products)) return null;
  const items: TalabatGroceryItem[] = [];
  for (const p of data.products) {
    const title = typeof p?.name === 'string' ? p.name.trim() : '';
    const price = num(p?.price);
    if (!title || price === null || price <= 0) continue;
    const images = [...new Set([...(Array.isArray(p.image_urls) ? p.image_urls : []), p.image_url].filter((u: unknown): u is string => typeof u === 'string' && /^https?:\/\//.test(u)))];
    const stock = num(p.stock_amount);
    const barcodes = (attr(p, 'pieceBarcodes') ?? '').split(',').map(s => s.trim()).filter(Boolean);
    items.push({
      id: typeof p.id === 'string' ? p.id : undefined,
      sku: typeof p.sku === 'string' && p.sku.trim() ? p.sku.trim() : undefined,
      title,
      description: typeof p.description === 'string' && p.description.trim() ? p.description.trim() : undefined,
      price,
      originalPrice: num(p.original_price) ?? undefined,
      discountPercentage: num(p.discount_percentage) ?? undefined,
      image: images[0],
      images,
      stockAmount: p.is_available === false ? 0 : stock,
      brand: attr(p, 'brand'),
      barcode: barcodes[0],
    });
  }
  return { items, lastPage: data.last_page !== false };
}
