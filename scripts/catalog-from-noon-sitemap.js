#!/usr/bin/env node
/**
 * Builds config/shopping-catalog-noon.json from Noon's public sitemap: one catalog entry per Noon UAE category page
 * (and, with --brands, per category × brand page). The bulk pipeline paginates each page (?page=N) and, in
 * listing-only mode, reads ~50 products per page from the cards — no keyword guessing, no product pages.
 *
 *   node scripts/catalog-from-noon-sitemap.js                 write config/shopping-catalog-noon.json
 *   node scripts/catalog-from-noon-sitemap.js --dry-run       print counts per taxonomy, write nothing
 *   node scripts/catalog-from-noon-sitemap.js --brands        also category × brand pages (~120k entries)
 *   node scripts/catalog-from-noon-sitemap.js --count 2500    products per page set (default 2500 ≈ 50 pages)
 *   node scripts/catalog-from-noon-sitemap.js --include-grocery --include-books
 *
 * Use it with SHOPPING_BULK_CATALOG=config/shopping-catalog.json,config/shopping-catalog-noon.json
 *
 * Source (Dec 2026): https://noon-sitemap.storage.googleapis.com/sitemap-index.xml (listed in noon.com/robots.txt),
 * a public bucket — fetched directly, no Scrape.do credits. Only leaf categories are kept by default: a parent's
 * listing repeats its children's products, while leaves page deeper into distinct products.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const INDEX = 'https://noon-sitemap.storage.googleapis.com/sitemap-index.xml';
const BUCKET = 'https://noon-sitemap.storage.googleapis.com/';
const OUT = path.join(__dirname, '..', 'config', 'shopping-catalog-noon.json');

// Ordered: first match wins. Paths are what follows /uae-en/ (e.g. "home-and-kitchen/home-appliances-31235/…").
// Every "Broad > Sub" must exist in src/config/taxonomy.ts — the catalog loader refuses the file otherwise.
const RULES = [
  [/^electronics-and-mobiles\/mobiles-and-accessories/, 'Electronics > Smartphones'],
  [/^electronics-and-mobiles\/tablets/, 'Electronics > Tablets'],
  [/^electronics-and-mobiles\/television-and-video/, 'Electronics > Televisions'],
  [/^electronics-and-mobiles\/(home-audio|portable-audio)/, 'Electronics > Audio & Headphones'],
  [/^electronics-and-mobiles\/camera-and-photo/, 'Electronics > Cameras'],
  [/^electronics-and-mobiles\/wearable/, 'Electronics > Wearables'],
  [/^electronics-and-mobiles\/video-games/, 'Electronics > Gaming'],
  [/smart-home/, 'Electronics > Smart Home'],
  [/^electronics-and-mobiles\/computers-and-accessories\/.*laptop/, 'Electronics > Laptops'],
  [/^electronics-and-mobiles\/computers-and-accessories\/.*monitor/, 'Electronics > Monitors'],
  [/^electronics-and-mobiles\/computers-and-accessories\/.*(printer|scanner|ink|toner)/, 'Office > Printers'],
  [/^electronics-and-mobiles\/computers-and-accessories\/.*(storage|hard-drive|ssd|flash|memory-card)/, 'Office > Storage Devices'],
  [/^electronics-and-mobiles\/computers-and-accessories\/.*(webcam)/, 'Office > Webcams'],
  [/^electronics-and-mobiles\//, 'Electronics > Computer Accessories'],

  [/^home-and-kitchen\/home-appliances[^/]*\/.*(refrigerat|freezer|washing|washer|dryer|dishwash|cooker|range|oven|air-condition)/, 'Home & Kitchen > Large Appliances'],
  [/^home-and-kitchen\/home-appliances[^/]*\/.*(vacuum|steam|floor-care|cleaning)/, 'Home & Kitchen > Cleaning Appliances'],
  [/^home-and-kitchen\/home-appliances[^/]*\/.*(air-purif|humidif|dehumid|fan|heater|air-cooler|heating-cooling)/, 'Home & Kitchen > Air Treatment'],
  [/^home-and-kitchen\/(home-appliances|kitchen-and-dining)/, 'Home & Kitchen > Kitchen Appliances'],
  [/^home-and-kitchen\/(bedding|furniture)/, 'Home & Kitchen > Furniture & Bedding'],
  [/^home-and-kitchen\/patio-lawn-and-garden/, 'General > Garden & Outdoor'],
  [/^home-and-kitchen\//, 'Home & Kitchen > Home Decor'],
  [/^tools-and-home-improvement\/lighting/, 'Home & Kitchen > Home Decor'],
  [/^tools-and-home-improvement\/(safety-and-security|electrical)/, 'Electronics > Smart Home'],
  [/^tools-and-home-improvement\//, 'General > Garden & Outdoor'],

  [/^beauty\/(fragrance|gift-sets)/, 'Personal Care > Fragrance'],
  [/^beauty\/hair-care/, 'Personal Care > Hair Care'],
  [/^beauty\/makeup/, 'Personal Care > Makeup'],
  [/^beauty\/skin-care/, 'Personal Care > Skincare'],
  [/^beauty\/.*(oral|teeth|tooth|dental)/, 'Personal Care > Oral Care'],
  [/^beauty\/.*(shav|groom|trimmer|razor|beard|salon)/, 'Personal Care > Grooming'],
  [/^beauty\//, 'Personal Care > Skin & Beauty'],

  [/^health\/sports-nutrition/, 'Fitness & Sports > Supplements & Nutrition'],
  [/^health\/(vitamins|nutrition)/, 'Pharmacy > Vitamins & Supplements'],
  [/^health\/medical-supplies/, 'Pharmacy > Health Devices'],
  [/^health\/dental/, 'Personal Care > Oral Care'],
  [/^health\//, 'Pharmacy > First Aid & Care'],

  [/^sports-and-outdoors\/exercise-and-fitness\/.*(treadmill|cardio|bike|cycle|elliptical|rowing|stepper)/, 'Fitness & Sports > Cardio Equipment'],
  [/^sports-and-outdoors\/exercise-and-fitness\/.*(yoga|pilates)/, 'Fitness & Sports > Yoga'],
  [/^sports-and-outdoors\/exercise-and-fitness\/.*(weight|strength|dumbbell|kettlebell|bench|barbell)/, 'Fitness & Sports > Strength Training'],
  [/^sports-and-outdoors\/sports-clothing/, 'Fashion > Clothing'],
  [/^sports-and-outdoors\//, 'Fitness & Sports > Sports Accessories'],

  [/^baby-products\/baby-transport/, 'Baby & Kids > Strollers'],
  [/^baby-products\/nursery/, 'Baby & Kids > Nursery'],
  [/^baby-products\/(feeding|baby-food)/, 'Baby & Kids > Feeding'],
  [/^baby-products\/safety/, 'Baby & Kids > Safety'],
  [/^baby-products\/clothing/, 'Baby & Kids > Clothing'],
  [/^baby-products\/(diapering|bathing|baby-health|potty)/, 'Baby & Kids > Baby Care'],
  [/^baby-products\/(baby-gear|car-seats|infant-activity)/, 'Baby & Kids > Baby Gear'],
  [/^baby-products\//, 'Baby & Kids > Baby Essentials'],
  [/^toys-and-games\/party-supplies/, 'General > Party & Gifts'],
  [/^toys-and-games\//, 'Baby & Kids > Toys & Games'],

  [/^fashion\/.*(shoe|footwear|sneaker|sandal|boot|slipper|heel)/, 'Fashion > Footwear'],
  [/^fashion\/luggage-and-bags/, 'General > Travel'],
  [/^fashion\/.*(watch|jewel|accessor|bag|wallet|sunglass|belt)/, 'Fashion > Accessories'],
  [/^fashion\/(boys|girls)/, 'Fashion > Kids'],
  [/^fashion\/women/, 'Fashion > Women Clothing'],
  [/^fashion\/men/, 'Fashion > Men Clothing'],
  [/^fashion\//, 'Fashion > Clothing'],

  [/^automotive\//, 'General > Automotive'],
  [/^pet-supplies\//, 'General > Pet Supplies'],
  [/^music-movies-and-tv-shows\/(musical-instruments|classes)/, 'General > Musical Instruments'],
  [/^music-movies-and-tv-shows\//, 'General > Books & Media'],
  [/^office-supplies\/office-electronics/, 'Office > Peripherals'],
  [/^office-supplies\//, 'General > Stationery & Art'],
  [/^(books|language)\//, 'General > Books & Media', 'books'],
  [/^grocery-store\/(home-care|household)/, 'Groceries > Household', 'grocery'],
  [/^grocery-store\/(beverages)/, 'Groceries > Beverages', 'grocery'],
  [/^grocery-store\/(breads-and-bakery)/, 'Groceries > Bakery', 'grocery'],
  [/^grocery-store\/(dairy)/, 'Groceries > Dairy & Eggs', 'grocery'],
  [/^grocery-store\/(fresh-produce|herbs)/i, 'Groceries > Fruits & Vegetables', 'grocery'],
  [/^grocery-store\/(snack|candy)/, 'Groceries > Snacks', 'grocery'],
  [/^grocery-store\/(baby)/, 'Groceries > Baby', 'grocery'],
  [/^grocery-store\//, 'Groceries > Pantry & Staples', 'grocery'],
];

/** "home-and-kitchen/home-appliances-31235/…" → "Home & Kitchen > …" or null; `optional` names the flag a rule needs. */
function taxonomyFor(p, flags) {
  for (const [re, tax, optional] of RULES) {
    if (!re.test(p)) continue;
    if (optional && !flags[optional]) return null;
    return tax;
  }
  return null;
}

function get(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'user-agent': 'peppy-catalog-builder' } }, res => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`${url} → HTTP ${res.statusCode}`)); }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    }).on('error', reject);
  });
}

const locs = xml => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1].trim());
const words = seg => seg.replace(/-\d+$/, '').replace(/-[A-Z]{1,3}$/, '').replace(/[-_]+/g, ' ').trim();
const title = s => s.replace(/\b\w/g, c => c.toUpperCase());

function entryFor(url, tax, count) {
  const rel = new URL(url).pathname.replace(/^\/uae-en\//, '').replace(/\/$/, '');
  const segs = rel.split('/');
  const label = segs.slice(-2).map(words).filter(Boolean).map(title).join(' › ') || rel;
  const slug = segs.slice(-2).map(s => words(s).toLowerCase().replace(/[^a-z0-9]+/g, '-')).join('-').replace(/^-+|-+$/g, '').slice(0, 50);
  const hash = crypto.createHash('md5').update(rel).digest('hex').slice(0, 6);
  const [broadCategory, subCategory] = tax.split(' > ');
  return {
    key: `noon-c-${slug || 'x'}-${hash}`,
    label: `Noon: ${label}`,
    category: words(segs[segs.length - 1]).toLowerCase() || rel,
    listingUrl: url.endsWith('/') ? url : `${url}/`,
    broadCategory, subCategory, count,
    platforms: ['noon'],
    variants: false,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const flags = {
    dryRun: argv.includes('--dry-run'),
    brands: argv.includes('--brands'),
    grocery: argv.includes('--include-grocery'),
    books: argv.includes('--include-books'),
  };
  const ci = argv.indexOf('--count');
  const count = ci >= 0 ? Number(argv[ci + 1]) : 2500;
  if (!Number.isInteger(count) || count < 1 || count > 10000) throw new Error('--count must be 1–10000');

  const index = locs(await get(INDEX));
  const pick = kind => index.filter(u => new RegExp(`sitemap-ae-${kind}-\\d+\\.xml$`).test(u)).map(u => BUCKET + path.basename(u));
  const categoryFiles = pick('categories');
  const brandFiles = flags.brands ? pick('top-categories_brands') : [];
  console.log(`sitemap: ${categoryFiles.length} category file(s), ${brandFiles.length} category×brand file(s)`);

  const en = list => [...new Set(list.filter(u => /^https:\/\/www\.noon\.com\/uae-en\/[^?#]+$/.test(u)).map(u => (u.endsWith('/') ? u : `${u}/`)))];
  const categories = en((await Promise.all(categoryFiles.map(get))).flatMap(locs));
  // Leaf = no other category page lies below it
  const leaves = categories.filter(u => !categories.some(o => o !== u && o.startsWith(u)));
  const brandPages = en((await Promise.all(brandFiles.map(get))).flatMap(locs)).filter(u => !categories.includes(u));
  console.log(`uae-en: ${categories.length} categories → ${leaves.length} leaves; ${brandPages.length} category×brand pages`);

  const entries = [];
  const perTax = {};
  let skipped = 0;
  for (const url of [...leaves, ...brandPages]) {
    const tax = taxonomyFor(new URL(url).pathname.replace(/^\/uae-en\//, ''), flags);
    if (!tax) { skipped++; continue; }
    entries.push(entryFor(url, tax, count));
    perTax[tax] = (perTax[tax] ?? 0) + 1;
  }
  const keys = new Set();
  for (const e of entries) {
    if (keys.has(e.key)) throw new Error(`duplicate key ${e.key}`);
    keys.add(e.key);
  }
  for (const [t, n] of Object.entries(perTax).sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(6)}  ${t}`);
  console.log(`${entries.length} entries (${skipped} pages skipped: grocery/books/gift cards unless included, or no taxonomy rule)`);
  if (flags.dryRun) return;
  fs.writeFileSync(OUT, JSON.stringify({ source: INDEX, generatedAt: new Date().toISOString(), categories: entries }, null, 1) + '\n');
  console.log(`written ${path.relative(process.cwd(), OUT)}`);
}

main().catch(e => { console.error(e.message || e); process.exit(1); });
