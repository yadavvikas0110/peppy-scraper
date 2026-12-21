import * as path from 'path';
import { load } from 'cheerio';
import type { ListingCategory, ListingItem, ListingPage, ListingPlatform } from './listing-grocery.types';

// Spinneys Swift: the 60-minute delivery of www.spinneys.com. The shop fills its category pages in the browser from a
// search service its robots.txt disallows, so products are read from their own pages (sitemap; plain request, 1 credit
// each). A product page shows the shop's normal delivery: Swift had the same price in all 2,347 branch prices compared on
// 21 Dec 2026, but its stock can differ.

const ORIGIN = 'https://www.spinneys.com/en-ae';
export const SPINNEYS_SITEMAP = `${ORIGIN}/sitemap.xml`;
/** Discontinued products stay in the sitemap (53k links) with an old date; the ones on sale are all updated together. */
const RECENT_DAYS = 14;
/** Products are grouped by id, so a group keeps its name (and its refresh state) from pass to pass. */
const IDS_PER_GROUP = 200;

/** Shop department → our category. Departments not listed are left out: non-Muslim, home & leisure, seasonal events. */
const SUB_CATEGORY: Record<string, string> = {
  bakery: 'Bakery', beverages: 'Beverages', 'dairy-deli-chilled-foods': 'Dairy & Eggs',
  'fruit-vegetables': 'Fruits & Vegetables', butchery: 'Fruits & Vegetables', seafood: 'Fruits & Vegetables',
  'food-cupboard': 'Pantry & Staples', frozen: 'Pantry & Staples', 'world-foods': 'Pantry & Staples',
  'food-cupboard/biscuits-crackers': 'Snacks', 'food-cupboard/confectionery': 'Snacks', 'food-cupboard/crisps-nuts-snacking': 'Snacks',
  'baby-toddler': 'General', 'beauty-cosmetics': 'General', flower: 'General', household: 'General', petcare: 'General', 'toiletries-health': 'General',
};

const DAY_MS = 24 * 3600 * 1000;

/** Product links of the sitemap, newest products first. Empty when the text is not the sitemap. */
export function spinneysGroups(sitemap: string): ListingCategory[] {
  const products = [...sitemap.matchAll(/<loc>([^<]+\/en-ae\/catalogue\/[^/<]+_(\d+)\/)<\/loc>\s*<lastmod>([^<]+)</g)]
    .map(m => ({ url: m[1], id: Number(m[2]), updated: Date.parse(m[3]) }));
  const newest = products.reduce((max, p) => (p.updated > max ? p.updated : max), 0);
  const groups = new Map<number, string[]>();
  for (const p of products.filter(p => p.updated >= newest - RECENT_DAYS * DAY_MS).sort((a, b) => b.id - a.id)) {
    const group = Math.floor(p.id / IDS_PER_GROUP);
    groups.set(group, [...(groups.get(group) ?? []), p.url]);
  }
  return [...groups].map(([group, urls]) => ({ slug: `ids-${group * IDS_PER_GROUP}`, subCategory: 'General', urls }));
}

const text = (html: string) => load(html, null, false).text().replace(/\s+/g, ' ').trim();
const itemprop = (html: string, name: string) => html.match(new RegExp(`itemprop="${name}"\\s+(?:content|href)="([^"]*)"`))?.[1] ?? '';

/** One product page. Products that are out of stock or in a department we leave out give no item. */
export function parseSpinneysProduct(html: string): ListingPage {
  const url = html.match(/property="og:url"\s+content="([^"]+)"/)?.[1] ?? '';
  const id = url.match(/_(\d+)\/?$/)?.[1];
  const title = text(html.match(/property="og:title"\s+content="([^"]*)"/)?.[1] ?? '');
  if (!id || !title || !html.includes(`data-product-id="${id}"`)) return { items: [], pageCount: null };
  const price = Number(itemprop(html, 'price')); // no offer at all on products the shop does not sell now

  const crumbs = html.slice(html.indexOf('sp-breadcrumbs')).split('</nav>')[0];
  const paths = [...crumbs.matchAll(/\/catalogue\/category\/([^"]+?)_\d+\//g)].map(m => m[1]);
  const deepest = paths[paths.length - 1]?.split('/') ?? [];
  const subCategory = SUB_CATEGORY[deepest.slice(0, 2).join('/')] ?? SUB_CATEGORY[deepest[0]];
  if (!subCategory || !(price > 0) || !itemprop(html, 'availability').endsWith('/InStock')) return { items: [], pageCount: 1 };

  const slider = html.slice(html.indexOf('product-image-slider')).split('product-zoom-btn')[0];
  const images = [...slider.matchAll(/data-src="(https?:[^"]+)"/g)].map(m => m[1]);
  if (!images.length) images.push(...[itemprop(html, 'image')].filter(u => /^https?:/.test(u)));
  const productUrl = url.replace(/\/+$/, '');
  const item: ListingItem = {
    sku: id, title, slug: productUrl.split('/').pop(), productUrl, description: text(itemprop(html, 'description')) || undefined,
    price, originalPrice: price, image: images[0], images: [...new Set(images)], stockAmount: 1, subCategory,
  };
  return { items: [item], pageCount: 1 };
}

export const SPINNEYS_SWIFT: ListingPlatform = {
  key: 'spinneys-swift', retailerName: 'Spinneys Swift', envPrefix: 'SPINNEYS',
  categories: [],
  loadCategories: async fetchPage => {
    const groups = spinneysGroups(await fetchPage(SPINNEYS_SITEMAP, body => spinneysGroups(body).length > 0));
    if (!groups.length) throw new Error('Spinneys: the sitemap has no product links');
    return groups;
  },
  pageUrl: slug => `${ORIGIN}/${slug}/`,
  parse: parseSpinneysProduct,
  concurrency: 25, categoriesPerSave: 10,
  lockFile: path.join(process.cwd(), 'output', 'cron.grocery.spinneys.lock'),
  stopFile: path.join(process.cwd(), 'output', 'stop.grocery.spinneys.signal'),
};
