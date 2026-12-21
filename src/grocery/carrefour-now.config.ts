import * as path from 'path';

// Carrefour Now — Carrefour UAE's grocery catalogue on carrefouruae.com (the "NOW" 60-min tab and the
// scheduled tab share the same /mafuae/en/c/<code> category listings). Listing pages are Next.js App
// Router pages: every product card (id, name, selling + marked price, stock, images, product URL) is
// embedded in the self.__next_f flight data, so ONE request yields a full page of ~60 products.
//
// Verified live 2026-11-27 via Scrape.do (super=true&geoCode=ae — plain data-centre IPs get 502):
//   /mafuae/en/c/F1650000?currentPage=1 → 60 cards, pagination {pageSize:60,totalPages:3,totalResults:142}
//   /mafuae/en/c/F1650000?currentPage=2 → 22 cards (last page)   ⇒ currentPage is 0-BASED
//   /mafuae/en/c/F1650000?currentPage=3 → "No results found"      (past the end)
//   /mafuae/en/c/F6000000?currentPage=1 → 72 cards (60 + sponsored), totalPages 20, totalResults 1160
// An anonymous session resolves the Dubai Festival City store in "Scheduled" mode (cards carry
// shippingIndicator "SLOTTED"); the NOW tab is client-side state, not a URL parameter.

export const CARREFOUR_NOW_RETAILER_ID = 'carrefour-now';
export const CARREFOUR_NOW_RETAILER_NAME = 'Carrefour Now';
export const CARREFOUR_NOW_ORIGIN = 'https://www.carrefouruae.com';
export const CARREFOUR_NOW_LOCALE_PATH = '/mafuae/en';

export const CARREFOUR_NOW_LOCK_FILE = path.join(process.cwd(), 'output', 'cron.grocery.carrefour-now.lock');
export const CARREFOUR_NOW_STOP_FILE = path.join(process.cwd(), 'output', 'stop.grocery.carrefour-now.signal');

/** A Carrefour category listing: its /c/<code> path segment + the Peppy "Groceries" subcategory. */
export interface CarrefourNowCategory {
  code: string;
  subCategory: string;
  /** Human label (logs only). */
  name?: string;
  /** Skip marketplace products (other sellers, delivered by courier): most of the household and beauty listings */
  ownOnly?: boolean;
}

const ownProducts = (subCategory: string, names: Record<string, string>): CarrefourNowCategory[] =>
  Object.entries(names).map(([code, name]) => ({ code, subCategory, name, ownOnly: true }));

// Subcategories use the Groceries taxonomy in src/config/taxonomy.ts (frozen → Pantry & Staples, as noon).
// Default crawl targets. Codes come from the live NOW (homepage-express) "Top categories" tiles and the
// listing pages' breadcrumbs/category tree. Parent categories (Fresh Food, Food Cupboard, Frozen Food,
// Beverages) cover their children (meat, dairy, bakery, pantry…); overlap is deduped by product id.
// Household / cleaning / beauty on the NOW tab are CMS landing pages (/n/c/clp_…), not paginated
// listings — add listing codes for them via CARREFOUR_NOW_CATEGORIES when known.
// Order matters: the first category that yields a product sets its subCategory, so specific
// categories come before the broad parents that also contain them.
export const CARREFOUR_NOW_CATEGORIES: CarrefourNowCategory[] = [
  { code: 'F11660100', subCategory: 'Fruits & Vegetables', name: 'Fruit' },
  { code: 'F11660500', subCategory: 'Fruits & Vegetables', name: 'Vegetables' },
  { code: 'F21630400', subCategory: 'Dairy & Eggs', name: 'Eggs' },
  { code: 'dairy-breakfast-cheese', subCategory: 'Dairy & Eggs', name: 'Cheese' },
  { code: 'F1650000', subCategory: 'Bakery', name: 'Food To Go / Ready to Eat' },
  { code: 'F1570000', subCategory: 'Beverages', name: 'Water' },
  { code: 'juice-soft-drink-express', subCategory: 'Beverages', name: 'Soft Drinks & Juices' },
  { code: 'tea-coffee-express', subCategory: 'Beverages', name: 'Tea & Coffee' },
  { code: 'F1500000', subCategory: 'Beverages', name: 'Beverages' },
  { code: 'F1600000', subCategory: 'General', name: 'Fresh Food (meat, dairy, bakery, deli)' },
  // Food Cupboard (F1700000, ~6,900 products) is longer than a listing can be paged, so its children are read instead
  { code: 'F1730000', subCategory: 'Snacks', name: 'Chips, Dips & Snacks' },
  { code: 'F1740000', subCategory: 'Snacks', name: 'Chocolate & Confectionery' },
  { code: 'F1710000', subCategory: 'Snacks', name: 'Biscuits & Crackers' },
  { code: 'F1780000', subCategory: 'Snacks', name: 'Nuts, Dates & Dried Fruits' },
  { code: 'F1760000', subCategory: 'Pantry & Staples', name: 'Cooking Ingredients' },
  { code: 'F1714000', subCategory: 'Pantry & Staples', name: 'Tins, Jars & Packets' },
  { code: 'F1701300', subCategory: 'Pantry & Staples', name: 'Baking Essentials' },
  { code: 'F1701200', subCategory: 'Pantry & Staples', name: 'Rice, Pasta & Pulses' },
  { code: 'F1770000', subCategory: 'Pantry & Staples', name: 'Jams, Honey & Spreads' },
  { code: 'F1750000', subCategory: 'Pantry & Staples', name: 'Sauces & Dressings' },
  { code: 'F1720000', subCategory: 'Pantry & Staples', name: 'Breakfast Cereals & Bars' },
  { code: 'F1790000', subCategory: 'Pantry & Staples', name: 'World Specialities' },
  { code: 'F6000000', subCategory: 'Pantry & Staples', name: 'Frozen Food' },
  { code: 'F1000000', subCategory: 'Baby', name: 'Baby Products' },
  { code: 'NF3030000', subCategory: 'Household', name: 'Disposables' },
  // Children of Cleaning & Household (NF3000000) and Beauty & Personal Care (NF2000000), found live 19 Dec 2026
  ...['NF3010000', 'NF3020000', 'NF3040000', 'NF3050000', 'NF3060000', 'NF3070000', 'NF3080000', 'NF3090000', 'NF3100000']
    .map(code => ({ code, subCategory: 'Household', name: 'Cleaning & Household', ownOnly: true })),
  ...['NF2010000', 'NF2011000', 'NF2020000', 'NF2030000', 'NF2040000', 'NF2050000', 'NF2070000', 'NF2080000', 'NF2100000']
    .map(code => ({ code, subCategory: 'General', name: 'Beauty & Personal Care', ownOnly: true })),
  // Everything else Carrefour sells itself, checked live 21 Dec 2026. Left out: gadgets, TVs, large appliances, home phones and
  // tripods, whose listings are almost only other sellers' products.
  ...ownProducts('General', {
    F1100000: 'Pet Supplies', NF2090100: 'Sun Care', NF7030000: 'Healthcare & Nutrition', NF7020000: 'Health & Fitness Devices',
    NF7010000: 'Gym Equipment', NF1300000: 'Stationery', NF1400000: 'Toys & Outdoor', NF4010000: 'Batteries & Power',
    NF4040000: 'Small Appliances', NF1210000: 'Mobile Accessories', NF1220000: 'Smartphones & Wearables', NF1230000: 'Tablets & E-Readers',
    NF4070000: 'Laptops & PCs', NF4050000: 'Home Cinema & Audio', NF4020000: 'Cameras', NF4090000: 'Video Games & Consoles',
    NF5010000: 'Kids Fashion', NF5030000: "Men's Fashion", NF5040000: "Women's Fashion", NF5090000: 'Baby Wear', NF5020000: 'Luggage & Travel',
  }),
  ...ownProducts('Household', {
    NF8010000: 'Bathroom & Laundry', NF8013000: 'Laundry & Ironing', NF8019000: 'Party Supplies', NF8020000: 'Bedroom', NF8030000: 'Camping & BBQs',
    NF8050000: 'DIY & Electricals', NF8060000: 'Outdoor Furniture', NF8070000: 'Gardening', NF8080000: 'Home Storage',
    NF8090000: 'Kitchen & Dining', NF8100000: 'Living Room & Home Decor',
  }),
];

/**
 * Resolve the categories to crawl. Default = CARREFOUR_NOW_CATEGORIES. Override with
 * CARREFOUR_NOW_CATEGORIES: a JSON array of {code,subCategory} or a comma-separated list of codes
 * (each mapped to "General").
 */
export function resolveCarrefourNowCategories(env: NodeJS.ProcessEnv = process.env): CarrefourNowCategory[] {
  const raw = env.CARREFOUR_NOW_CATEGORIES?.trim();
  if (!raw) return CARREFOUR_NOW_CATEGORIES;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every(c => c && typeof c.code === 'string')) {
      return parsed.map((c: any) => ({ code: c.code, subCategory: c.subCategory || 'General', name: c.name }));
    }
  } catch {
    return raw.split(',').map(s => s.trim()).filter(Boolean).map(code => ({ code, subCategory: 'General' }));
  }
  return CARREFOUR_NOW_CATEGORIES;
}

/**
 * Listing URL for a category page. `page` is 0-based, exactly as Carrefour's currentPage. pageSize is asked for because
 * the site's default dropped from 60 to 28 (19 Dec 2026), which doubled the credits per product.
 */
export function carrefourNowCategoryUrl(code: string, page = 0): string {
  return `${CARREFOUR_NOW_ORIGIN}${CARREFOUR_NOW_LOCALE_PATH}/c/${encodeURIComponent(code)}?currentPage=${page}&pageSize=60`;
}

/** Absolute product URL from a card's relative productUrl ("/mafuae/en/<slug>/p/<id>"). */
export function carrefourNowProductUrl(productUrl: string | undefined, productId: string): string {
  if (productUrl && /^https?:\/\//.test(productUrl)) return productUrl.split('?')[0];
  if (productUrl && productUrl.startsWith('/')) return `${CARREFOUR_NOW_ORIGIN}${productUrl.split('?')[0]}`;
  return `${CARREFOUR_NOW_ORIGIN}${CARREFOUR_NOW_LOCALE_PATH}/p/${encodeURIComponent(productId)}`;
}

const num = (v: string | undefined, fallback: number) => (v && Number.isFinite(Number(v)) ? Number(v) : fallback);

export const CARREFOUR_NOW_CRAWL_DEFAULTS = {
  /**
   * Budget guard on listing-page requests per run (each ≈ 10 Scrape.do credits: residential UAE is
   * the rung that works; the plain rung usually 502s at 0 credits). NO CAP by default.
   */
  maxRequests: process.env.CARREFOUR_NOW_MAX_REQUESTS ? Number(process.env.CARREFOUR_NOW_MAX_REQUESTS) : Infinity,
  /** Categories read at once (all 14 by default). */
  concurrency: Math.max(1, num(process.env.CARREFOUR_NOW_CONCURRENCY, 14)),
  /** Categories collected and saved together: a stop or crash loses at most this many */
  categoriesPerSave: 8,
  /** Cap on pages per category. Page 90 still lists products, page 110 does not, whatever totalPages says. */
  maxPagesPerCategory: num(process.env.CARREFOUR_NOW_MAX_PAGES, 100),
  /** Polite delay between page requests (ms). */
  requestDelayMs: num(process.env.GROCERY_REQUEST_DELAY_MS, 400),
};
