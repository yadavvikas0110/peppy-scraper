import * as path from 'path';
import { jsonValuesOf, nextFlightText } from './embedded-json';
import type { ListingCategory, ListingItem, ListingPage, ListingPlatform } from './listing-grocery.types';

// Kibsons (www.kibsons.com). A subcategory page carries its first 100 products as JSON, 1 credit. Later pages are only
// reachable with ?page=, which the site's robots.txt asks crawlers not to use, so those products are not read.

const ORIGIN = 'https://www.kibsons.com/en';

const group = (subCategory: string, parent: string, names: string): ListingCategory[] =>
  names.split(' ').map(n => ({ slug: `${parent}/${n}`, subCategory }));

/** From the shop's sitemap (21 Dec 2026), without e-gift cards, custom gift boxes and family planning. */
export const KIBSONS_CATEGORIES: ListingCategory[] = [
  ...group('Fruits & Vegetables', 'fruits', 'apples-pears avocados bananas berries citrus coconuts dates diy-meals exotics fruit-hampers fruit-veg-wash grapes mangoes melons papayas pineapples pomegranates stone-fruits'),
  ...group('Fruits & Vegetables', 'vegetables', 'artichokes beans-peas-corn broccoli-cauliflower cabbage cucumbers diy-meals eggplants-marrows garlic-ginger herbs-sprouts indian-vegetables leafy-greens mixed-vegetables mushrooms onions peppers potatoes pumpkin-squash root-vegetables stalks tomatoes'),
  ...group('Fruits & Vegetables', 'meat', 'beef-veal chicken-poultry deli-meat dhabayeh-lamb-goat diy-meals freshly-prepared jerky-biltong lamb-goat marinated-meat meat-packs ostrich-venison sous-vide'),
  ...group('Fruits & Vegetables', 'seafood', 'breaded-seafood canned-seafood caviar diy-meals fish fish-patties fresh-catch prawns-shellfish smoked-seafood squid-octopus'),
  ...group('Dairy & Eggs', 'dairy', 'butter-ghee cheese cream dairy-desserts diy-meals eggs fresh-milk ice-cream-frozen-desserts laban-probiotic-drinks long-life-milk plant-based yoghurt'),
  ...group('Bakery', 'bakery', 'arabic-bread bagels-pretzels bread-loaves breakfast-bakery buns-rolls cakes-cupcakes cookies-doughnuts gift-sweets indian-breads wraps'),
  ...group('Beverages', 'drinks', 'carbonated-drinks chocolate-malt-drinks coconut-drinks coffee cordials health-drinks juice non-alcoholic-drinks sports-energy-drinks tea water'),
  ...group('Snacks', 'pantry', 'chocolates-sweets crackers-biscuits crisps-snacks energy-snacks nuts-seeds-dried-fruits'),
  ...group('Pantry & Staples', 'pantry', 'breakfast-cereals cans-jars-packets condiments-dressings deli-dips diy-meals flours-mixes honey-jams-spreads instant-fix oil-vinegar pasta-noodles pulses-seeds rice-grains sauces-ingredients spices-seasonings sugar-baking superfoods world-foods'),
  ...group('Pantry & Staples', 'quick-meals', 'appetizers asian breakfast deli-dips desserts european freshly-prepared grab-go heat-eat italian kids-meals sides soups-salads sous-vide sushi'),
  ...group('General', 'flowers', 'everyday-flowers flower-arrangement flower-bouquets flower-sets plants specials'),
  ...group('General', 'gifting', 'balloons cakes-cupcakes cards-shop flowers-shop fruit-hampers gift-sets gift-sweets holidays-occasions party-supplies'),
  ...group('General', 'home', 'batteries-phone-accessories bbq-accessories car-maintenance cleaning-supplies food-drink-containers holidays-occasions home-fragrance kitchen-appliances kitchenware laundry-care pets plants tabletop-dining tissue-rolls-paper-towels'),
  ...group('General', 'kids', 'art-supplies- baby-food baby-gear baby-toys bathing-grooming bottles-pacifiers breast-feeding kids-meals kids-toys mealtime-essentials nappies-potty-training nursery-items school-supplies swimming-essentials teething-dental'),
  ...group('General', 'self-care', 'bath-shower bathing-grooming body-care dental-care facial-care feminine-care hair-care health-supplements masks-sanitizers mens-grooming-skin-care sports-energy-drinks suncare-outdoor'),
  ...group('General', 'sports-fuel', 'deli-meat energy hydration meal-replacment protein supplements'),
];

/** Slug the way the shop builds its product links: "Bob's Red Mill" → "bobs-red-mill". */
const slugOf = (s: string) => s.toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

export function parseKibsons(html: string, slug: string): ListingPage {
  const data = jsonValuesOf(nextFlightText(html), 'initialData').find(d => Array.isArray(d?.products));
  if (!data) return { items: [], pageCount: null };
  const items: ListingItem[] = [];
  for (const p of data.products) {
    const listPrice = Number(p.stockRate);
    const promo = Number(p.stockPromotionRate);
    const price = promo > 0 && promo < listPrice ? promo : listPrice;
    if (!p.stockCode || !p.stockDesc || !(price > 0) || p.isInactive === true) continue;
    const name = String(p.stockDesc).trim();
    const brand = String(p.brandDesc ?? '').trim();
    // "Kibsons Crimson Grapes, Approx 500g": the page shows brand, name and size apart
    const titled = brand && !name.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${name}` : name;
    const size = String(p.stockShortDetail ?? '').trim();
    const image = [p.stockImgLink, p.url].find(u => typeof u === 'string' && /^https?:/.test(u));
    const itemSlug = [slugOf(brand), slugOf(name), slugOf(String(p.stockCode))].filter(Boolean).join('-');
    items.push({
      sku: String(p.stockCode), title: (size ? `${titled}, ${size}` : titled).replace(/\s+/g, ' '),
      slug: itemSlug, productUrl: `${ORIGIN}/product/${slug}/${itemSlug}`,
      price, originalPrice: listPrice, image, images: image ? [image] : [], stockAmount: p.pl_isactive === 0 ? 0 : 1,
    });
  }
  return { items, pageCount: data.products.length ? 1 : 0, total: Number(data.totalcount) || data.products.length };
}

export const KIBSONS: ListingPlatform = {
  key: 'kibsons', retailerName: 'Kibsons', envPrefix: 'KIBSONS',
  categories: KIBSONS_CATEGORIES,
  pageUrl: slug => `${ORIGIN}/${slug}`,
  parse: parseKibsons,
  concurrency: 10, categoriesPerSave: 25,
  lockFile: path.join(process.cwd(), 'output', 'cron.grocery.kibsons.lock'),
  stopFile: path.join(process.cwd(), 'output', 'stop.grocery.kibsons.signal'),
};
