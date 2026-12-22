import * as path from 'path';
import type { FetchPage, ListingCategory, ListingItem, ListingPage, ListingPlatform } from './listing-grocery.types';

/*
 * Careem Quik (careem.com/en-ae/quik), Careem's quick-commerce store. Category pages are plain HTML with ~20 products
 * each (name, size, price, was-price, picture, product id) and a "Next" link: 1 credit a page. Prices are shown for
 * Careem's default Dubai location without choosing an address.
 * robots.txt (22 Dec 2026) allows /quik but asks for Crawl-delay: 5, so this shop is read one request at a time, 5 s
 * apart (≈ 720 pages an hour).
 */

const ORIGIN = 'https://www.careem.com';
const BASE = `${ORIGIN}/en-ae/quik`;
const MAX_PAGES = 100;
/** Not groceries: Salik top-ups, charity T-shirts */
const SKIP = new Set(['salik', 'tees-for-good']);

const SUBCATEGORY: Record<string, string> = {
  fruits: 'Fruits & Vegetables', vegetables: 'Fruits & Vegetables', 'fresh-meat-seafood': 'Fruits & Vegetables',
  'milk-yogurt': 'Dairy & Eggs', 'cheese-butter': 'Dairy & Eggs', eggs: 'Dairy & Eggs', 'ice-cream': 'Snacks',
  'deli-counter': 'Bakery', bakery: 'Bakery',
  'rice-pasta-pulses': 'Pantry & Staples', 'oils-seasoning': 'Pantry & Staples', 'baking-ingredients': 'Pantry & Staples',
  'canned-jarred-foods': 'Pantry & Staples', breakfast: 'Pantry & Staples', condiments: 'Pantry & Staples',
  frozen: 'Pantry & Staples', 'ready-to-eat': 'Pantry & Staples',
  'coffee-tea': 'Beverages', beverages: 'Beverages', water: 'Beverages',
  'sweet-snacks': 'Snacks', 'salty-snacks': 'Snacks',
};

const category = (slug: string): ListingCategory => ({ slug, subCategory: SUBCATEGORY[slug] ?? 'General' });

/** The shop's categories on 22 Dec 2026; used when the home page cannot be read */
export const CAREEM_QUIK_CATEGORIES: ListingCategory[] = (
  'fruits vegetables fresh-meat-seafood milk-yogurt cheese-butter eggs deli-counter bakery rice-pasta-pulses oils-seasoning ' +
  'baking-ingredients canned-jarred-foods breakfast coffee-tea condiments frozen sweet-snacks salty-snacks ice-cream beverages ' +
  'water ready-to-eat fix cleaning-household laundry tissues-wipes disposables home-outdoor kitchenware beauty adult-care ' +
  'hygiene-personal-care baby-essentials health-wellness toys-games stationery sports pet-care'
).split(' ').map(category);

/** Top-level category slugs linked from the home page (/en-ae/quik/cat/<slug>/) */
export function parseCareemQuikCategories(html: string): ListingCategory[] {
  const slugs = new Set<string>();
  for (const m of html.matchAll(/href="\/en-ae\/quik\/cat\/([a-z0-9-]+)\/"/g)) if (!SKIP.has(m[1])) slugs.add(m[1]);
  return [...slugs].map(category);
}

const decode = (s: string) => s
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const text = (html: string) => decode(html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** "⃎ 9.10" (the new dirham sign) or "AED 9.10" → 9.1 */
const money = (s: string | undefined): number => {
  const m = /(?:⃎|AED)\s*([\d,]+(?:\.\d+)?)/.exec(s ?? '');
  return m ? Number(m[1].replace(/,/g, '')) : NaN;
};

/** 8/12/13/14 digits with a valid GS1 check digit */
export function isGtin(id: string): boolean {
  if (!/^(\d{8}|\d{12,14})$/.test(id)) return false;
  const digits = id.split('').map(Number);
  const check = digits.pop()!;
  const sum = digits.reverse().reduce((s, d, i) => s + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

export function careemQuikItem(card: string): ListingItem | null {
  // Product ids are mostly numbers (barcodes for packaged goods) but can be letters too (8765grapes01, ELMB2B47529).
  // A multi-buy card ("× 2") has no product page and is skipped: its product is listed on its own.
  const link = /href="(\/en-ae\/quik\/pdp\/([a-z0-9-]+)\/([A-Za-z0-9_-]+)\/)"/.exec(card);
  const name = decode(/<article[^>]*aria-label="([^"]+)"/.exec(card)?.[1] ?? '').trim();
  if (!link || !name) return null;
  // The pack size is the first grey line under the name
  const size = text(/<\/h3>\s*<p[^>]*>([\s\S]*?)<\/p>/.exec(card)?.[1] ?? '');
  const was = money(text(/<del[^>]*>([\s\S]*?)<\/del>/.exec(card)?.[1] ?? ''));
  const price = money(text(card.replace(/<del[^>]*>[\s\S]*?<\/del>/g, '')));
  if (!(price > 0)) return null;
  const image = /<img[^>]+src="(https:\/\/[^"]+)"/.exec(card)?.[1];
  const title = size && !name.toLowerCase().includes(size.toLowerCase()) ? `${name} ${size}` : name;
  return {
    sku: link[3], title, slug: link[2], productUrl: `${ORIGIN}${link[1]}`,
    price, originalPrice: was > price ? was : price,
    image, images: image ? [image] : [],
    stockAmount: /out of stock|sold out/i.test(text(card)) ? 0 : null,
    // Packaged goods use their barcode as product id (629… = UAE); short ids are Careem's own (fresh produce)
    ...(isGtin(link[3]) ? { barcode: link[3] } : {}),
  };
}

export function parseCareemQuik(html: string): ListingPage {
  // A real category page carries Quik's breadcrumb; anything else (error page, block) is not usable
  if (!/"Grocery Delivery"/.test(html) && !/<article[^>]*aria-label=/.test(html)) return { items: [], pageCount: null };
  const items = [...html.matchAll(/<li><article[\s\S]*?<\/article><\/li>/g)]
    .map(m => careemQuikItem(m[0])).filter((i): i is ListingItem => i !== null);
  return { items, pageCount: items.length ? 1 : 0, hasNext: /<a[^>]+rel="next"/.test(html) };
}

export const CAREEM_QUIK: ListingPlatform = {
  key: 'careem-quik', retailerName: 'Careem Quik', envPrefix: 'CAREEM_QUIK',
  categories: CAREEM_QUIK_CATEGORIES,
  async loadCategories(fetchPage: FetchPage) {
    try {
      const found = parseCareemQuikCategories(await fetchPage(`${BASE}/`, b => parseCareemQuikCategories(b).length > 0));
      if (found.length >= 10) return found;
    } catch { /* fall back to the known list */ }
    return CAREEM_QUIK_CATEGORIES;
  },
  pageUrl: (slug, page) => `${BASE}/cat/${slug}/${page > 1 ? `?page=${page}` : ''}`,
  parse: body => parseCareemQuik(body),
  followNext: MAX_PAGES,
  minIntervalMs: 5_000,
  concurrency: 1, categoriesPerSave: 4,
  lockFile: path.join(process.cwd(), 'output', 'cron.grocery.careem-quik.lock'),
  stopFile: path.join(process.cwd(), 'output', 'stop.grocery.careem-quik.signal'),
};
