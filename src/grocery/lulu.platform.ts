import * as path from 'path';
import { jsonValuesOf, nextFlightText } from './embedded-json';
import type { ListingCategory, ListingItem, ListingPage, ListingPlatform } from './listing-grocery.types';

// Lulu Hypermarket (gcc.luluhypermarket.com/en-ae). Category pages carry their products as JSON: 50 per page, 1 credit.

const ORIGIN = 'https://gcc.luluhypermarket.com/en-ae';

const group = (subCategory: string, prefix: string, names: string): ListingCategory[] =>
  names.split(' ').map(n => ({ slug: `${prefix}${n}`, subCategory }));

/**
 * From the shop's category sitemap (21 Dec 2026). Groceries only: electronics, fashion, home and tobacco are left out, as
 * are premium perfumes and condoms.
 */
export const LULU_CATEGORIES: ListingCategory[] = [
  ...group('Fruits & Vegetables', 'fresh-food-', 'fruits-vegetables fresh-meat-poultry fresh-fish-seafoods'),
  ...group('Dairy & Eggs', 'fresh-food-', 'dairy-eggs-cheese'),
  ...group('Bakery', 'fresh-food-', 'bakery deli'),
  ...group('Pantry & Staples', 'fresh-food-', 'on-the-go-meals-desserts fresh-juice-salads-more fresh-juice-smoothies-sandwiches-burgers fresh-juice-smoothies-salads-pizzas'),
  ...group('Beverages', 'fresh-food-', 'fresh-juice-smoothies-fresh-juice'),
  ...group('General', 'fresh-food-', 'fresh-plants-flowers'),
  ...group('Beverages', 'grocery-food-cupboard-', 'beverage'),
  ...group('Snacks', 'grocery-food-cupboard-', 'biscuits-confectionery chips-snacks'),
  ...group('Pantry & Staples', 'grocery-food-cupboard-',
    'breakfast-spreads rice-pasta-noodles frozen-food home-baking-sweeteners dressings-table-sauces-sides cooking-ingredients canned-foods world-foods'),
  ...group('Pantry & Staples', 'grocery-', 'speciality-food-speciality-food'),
  ...group('General', 'grocery-baby-products-', 'baby-care baby-food-drinks'),
  ...group('General', 'grocery-beauty-wellness-',
    'face-body-skincare dental-health-care shower-bath health-personal-care-medical-care health-personal-care-hand-wash-sanitizer feminine-care men-s-grooming hair-care make-up kid-s-perfume-other-body-care'),
  ...group('General', 'grocery-household-',
    'cleaning-essentials dishwashing-liquids-tablets tissue-paper-wipes air-fresheners garbage-bags foil-cling-films food-storage-disposables laundry-essentials home-essentials pets-essentials'),
];

export function parseLulu(html: string): ListingPage {
  const text = nextFlightText(html);
  const pagination = jsonValuesOf(text, 'pagination').find(p => p && p.num_pages !== undefined);
  if (!pagination) return { items: [], pageCount: null };
  // The listing's own array; carousels on the page have no pagination and come from other keys
  const products: any[] = jsonValuesOf(text, 'products').find(v => Array.isArray(v) && v[0]?.sku && v[0]?.absolute_url) ?? [];
  const items: ListingItem[] = [];
  for (const p of products) {
    const price = Number(p.price);
    if (!p.name || !p.sku || !p.absolute_url || !(price > 0) || String(p.currency_type ?? 'aed').toLowerCase() !== 'aed') continue;
    const images = (p.productimage_set ?? []).filter((i: any) => i?.image && i.status !== 'passive').map((i: any) => String(i.image));
    const was = Number(p.retail_price);
    const url = `${ORIGIN}${String(p.absolute_url).replace(/\/+$/, '')}`;
    items.push({
      sku: String(p.sku), title: String(p.name).replace(/\s+/g, ' ').trim(), slug: url.split('/').pop(), productUrl: url,
      price, originalPrice: was > price ? was : price, image: images[0], images, stockAmount: p.in_stock ? 1 : 0,
    });
  }
  return { items, pageCount: Number(pagination.num_pages) || 0, total: Number(pagination.total_count) || 0 };
}

export const LULU: ListingPlatform = {
  key: 'lulu', retailerName: 'Lulu Hypermarket', envPrefix: 'LULU',
  categories: LULU_CATEGORIES,
  pageUrl: (slug, page) => `${ORIGIN}/${slug}/${page > 1 ? `?page=${page}` : ''}`,
  parse: parseLulu,
  concurrency: 12, categoriesPerSave: 5,
  lockFile: path.join(process.cwd(), 'output', 'cron.grocery.lulu.lock'),
  stopFile: path.join(process.cwd(), 'output', 'stop.grocery.lulu.signal'),
};
