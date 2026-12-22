import * as path from 'path';
import type { ListingCategory, ListingItem, ListingPage, ListingPlatform } from './listing-grocery.types';

/*
 * Amazon Now (amazon.ae/tez), Amazon's quick-commerce store. The site is a script app; its products come from a JSON
 * search endpoint that answers without sign-in or a delivery address (1 credit, plain request): 12 products a call,
 * `hasMoreResults` / `nextOffset` for the next call, at most ~1,000 results a keyword. The store has no public list of
 * all its categories, so the catalogue is read through grocery keywords; a product found by several keywords is kept
 * once (by ASIN).
 * robots.txt (22 Dec 2026) has no rule for /tez.
 */

const ORIGIN = 'https://www.amazon.ae';
/** The Amazon Now store id in every /tez URL */
export const AMAZON_NOW_BRAND = 'sAuWWBROaG';
/** 1,000 results / 12 a call, with room to spare */
const MAX_PAGES = 90;

const group = (subCategory: string, keywords: string): ListingCategory[] =>
  keywords.split(',').map(k => ({ slug: k.trim(), subCategory }));

/** Search keywords, one per shelf of a grocery store */
export const AMAZON_NOW_KEYWORDS: ListingCategory[] = [
  ...group('Fruits & Vegetables', 'fruits,vegetables,banana,apple,citrus,berries,grapes,mango,dates,onion,potato,tomato,leafy greens,herbs,mushroom,organic produce'),
  ...group('Fruits & Vegetables', 'chicken,beef,lamb,mutton,fish,seafood,prawns,sausages,deli meat'),
  ...group('Dairy & Eggs', 'milk,laban,yogurt,cheese,butter,cream,eggs,ghee,plant based milk'),
  ...group('Bakery', 'bread,arabic bread,buns,croissant,cake,tortilla wraps'),
  ...group('Pantry & Staples', 'rice,pasta,noodles,flour,sugar,salt,spices,cooking oil,olive oil,vinegar,lentils,beans,canned food,tuna,sauce,ketchup,mayonnaise,honey,jam,peanut butter,breakfast cereal,oats,baking,frozen food,frozen vegetables,ready to eat,soup'),
  ...group('Snacks', 'chips,biscuits,cookies,chocolate,candy,nuts,dried fruits,popcorn,crackers,ice cream'),
  ...group('Beverages', 'water,juice,soft drinks,energy drink,coffee,tea,sparkling water,malt drink'),
  ...group('General', 'baby food,diapers,baby wipes,shampoo,soap,body wash,toothpaste,deodorant,skin care,sanitary pads,tissue,toilet paper,detergent,dishwashing,cleaner,garbage bags,aluminium foil,air freshener,pet food,cat food,dog food'),
];

export const amazonNowSearchUrl = (keyword: string, page: number) =>
  `${ORIGIN}/tez/browse/searchByKeyword?keyword=${encodeURIComponent(keyword)}&brandId=${AMAZON_NOW_BRAND}&offset=${page - 1}&spellCorrectionDisabled=false&searchSource=search`;

const amount = (m: any): number => Number(m?.amount ?? m);

/** "1,234" → 1234 */
const count = (s: unknown): number | undefined => {
  const n = Number(String(s ?? '').replace(/[^\d]/g, ''));
  return n > 0 ? n : undefined;
};

/** Name with its pack size, as the other grocery shops give it ("Fresh Fenugreek (Methi) 250g") */
function titleOf(p: any): string {
  const name = String(p.title ?? '').replace(/\s+/g, ' ').trim();
  const size = String(p.packSize ?? '').trim();
  return size && !name.toLowerCase().includes(size.toLowerCase()) ? `${name} ${size}` : name;
}

export function amazonNowItem(p: any): ListingItem | null {
  const asin = typeof p?.asin === 'string' && /^[A-Z0-9]{10}$/.test(p.asin) ? p.asin : null;
  const title = titleOf(p ?? {});
  const price = amount(p?.price) || amount(p?.buyingPrice);
  if (!asin || !title || !(price > 0)) return null;
  const list = amount(p.listPrice);
  const images = [...new Set<string>([
    ...(p.productImages ?? []).map((i: any) => i?.highResImageUrl || i?.lowResImageUrl),
    p.heroImage?.highResImageUrl || p.heroImage?.lowResImageUrl,
  ].filter((u: unknown): u is string => typeof u === 'string' && /^https?:\/\//.test(u)))];
  const rating = Number(p.customerReviewSummary?.rating?.value);
  const productUrl = `${ORIGIN}/dp/${asin}`;
  return {
    sku: asin, title, slug: asin, productUrl,
    price, originalPrice: list > price ? list : price,
    image: images[0], images,
    // Without a delivery address every product reads UNDELIVERABLE: that is not stock, so stock stays unknown
    stockAmount: p.availability?.status === 'OUT_OF_STOCK' ? 0 : null,
    ...(rating > 0 && rating <= 5 ? { rating, reviewCount: count(p.customerReviewSummary?.count) } : {}),
  };
}

export function parseAmazonNow(body: string): ListingPage {
  let data: any;
  try { data = JSON.parse(body); } catch { return { items: [], pageCount: null }; }
  const sr = data?.data?.searchResponse;
  if (!sr || !Array.isArray(sr.products)) return { items: [], pageCount: null };
  const items = sr.products.map(amazonNowItem).filter((i: ListingItem | null): i is ListingItem => i !== null);
  const meta = sr.metadata ?? {};
  return {
    items,
    pageCount: items.length ? 1 : 0,
    total: Number(meta.totalResultsFound) || undefined,
    hasNext: meta.hasMoreResults === true,
  };
}

export const AMAZON_NOW: ListingPlatform = {
  key: 'amazon-now', retailerName: 'Amazon Now', envPrefix: 'AMAZON_NOW',
  categories: AMAZON_NOW_KEYWORDS,
  pageUrl: amazonNowSearchUrl,
  parse: body => parseAmazonNow(body),
  followNext: MAX_PAGES,
  concurrency: 8, categoriesPerSave: 5,
  lockFile: path.join(process.cwd(), 'output', 'cron.grocery.amazon-now.lock'),
  stopFile: path.join(process.cwd(), 'output', 'stop.grocery.amazon-now.signal'),
};
