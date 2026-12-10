import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SITES } from '../../src/config/sites';
import { parseAmazonSearchCards, parseAmazonSearch, parseCardPrice, parseCardCount, amazonFullImage } from '../../src/parsers/search/amazon.search.parser';
import { parseNoonSearchCards, parseNoonSearch } from '../../src/parsers/search/noon.search.parser';
import { buildJobId } from '../../src/services/checkpoint.service';
import { scrapeBulk, BulkScrapeDeps, listingPageUrl, parsePriceBand } from '../../src/services/playwright.service';
import { bundleProducts } from '../../src/services/bundler.service';
import { tagBundlesWithVectors, getBundleEmbeddings } from '../../src/services/vector-tagger.service';
import {
  CatalogCategory, expandPriceBands, expandSortVariants, parsePriceBands, parseShard, selectShard, baseCategoryKey,
  parseCatalog, loadCatalog, DEFAULT_PRICE_BANDS,
} from '../../src/shopping/shopping-bulk';
import { parseArgs, priceBandSpec } from '../../src/shopping/shopping-bulk.cli';
import { parseAutoOptions, cliArgsFor } from '../../src/shopping/shopping-bulk.control';
import { mergeOffer, mergeProduct, toMongoOffer, MongoProduct } from '../../src/cron/push-pipeline';
import { createEnricher, listingOffers } from '../../src/shopping/shopping-enrich';
import { buildBrandCatalog, brandSearchText } from '../../src/shopping/catalog-from-db.cli';
import type { ProductData } from '../../src/parsers/types';

const FIX = path.join(__dirname, 'fixtures');
const amazonHtml = fs.readFileSync(path.join(FIX, 'amazon-search-cards.html'), 'utf8');
const noonHtml = fs.readFileSync(path.join(FIX, 'noon-search-cards.html'), 'utf8');

const cat = (o: Partial<CatalogCategory>): CatalogCategory => ({
  key: 'k', label: 'K', category: 'kettle', broadCategory: 'Home & Kitchen', subCategory: 'Kitchen Appliances', count: 10, platforms: ['amazon', 'noon'], ...o,
});

describe('search-result cards (listing-only ingest)', () => {
  test('Amazon: every card becomes a product with the same URL the link parser returns', () => {
    const cards = parseAmazonSearchCards(amazonHtml, 'https://www.amazon.ae/s?k=air+fryer');
    assert.deepEqual(cards.map(c => [c.productUrl, c.price, c.originalPrice, c.ratings, c.reviewCount]), [
      ['https://www.amazon.ae/dp/B0H6PVMSP9', 277.6, 460, 3, 3],
      ['https://www.amazon.ae/dp/B0H6PKVSKV', 232, 399, 3, 3],
      ['https://www.amazon.ae/dp/B0DHS4CBKH', 359, 499, 2.9, 33],
    ]);
    const links = new Set(parseAmazonSearch(amazonHtml, 'https://www.amazon.ae/s?k=air+fryer'));
    assert.ok(cards.every(c => links.has(c.productUrl!)), 'card URLs = link URLs, so a full scrape updates the same offer');
    const c = cards[0];
    assert.match(c.productName!, /^Nutricook Digital Air Fryer Max 8L/);
    assert.equal(c.imageUrl, 'https://m.media-amazon.com/images/I/61xdIW8bquL.jpg', 'full-size image, not the 320px thumbnail');
    assert.deepEqual([c.currency, c.inStock, c.detailLevel, c.description], ['AED', true, 'listing', null]);
  });

  test('Noon: cards carry price, struck price, rating, count and up to 3 images', () => {
    const cards = parseNoonSearchCards(noonHtml, 'https://www.noon.com/uae-en/search/?q=air%20fryer');
    assert.equal(cards.length, 3);
    assert.deepEqual(cards.map(c => [c.price, c.originalPrice, c.ratings, c.reviewCount, c.imageUrls.length]), [
      [177.95, 249, 4.5, 105, 3], [259, null, 4.6, 255, 3], [489, 547.11, 5, 7, 3],
    ]);
    assert.equal(cards[0].productUrl, 'https://www.noon.com/uae-en/airfryer-compact-analogue-12-cooking-functions-rapid-air-technology-3-2-l-1300-w-na110-09-black/N70112140V/p/');
    const links = new Set(parseNoonSearch(noonHtml, 'https://www.noon.com/uae-en/search/?q=air%20fryer'));
    assert.ok(cards.every(c => links.has(c.productUrl!)));
    assert.ok(cards.every(c => c.detailLevel === 'listing'));
  });

  test('price, count and image helpers', () => {
    assert.equal(parseCardPrice('AED 1,277.60'), 1277.6);
    assert.equal(parseCardPrice(''), null);
    assert.equal(parseCardPrice('AED 0.00'), null);
    assert.equal(parseCardCount('(1.2K)'), 1200);
    assert.equal(parseCardCount('1,234 ratings'), 1234);
    assert.equal(parseCardCount(undefined), null);
    assert.equal(amazonFullImage('https://m.media-amazon.com/images/I/71ab._AC_UY218_.jpg'), 'https://m.media-amazon.com/images/I/71ab.jpg');
    assert.equal(amazonFullImage('data:image/gif;base64,xx'), null);
  });
});

describe('listing-only scraping', () => {
  const withCheckpointDir = async (fn: (dir: string) => Promise<void>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-'));
    const prev = process.env.SCRAPER_CHECKPOINT_DIR;
    process.env.SCRAPER_CHECKPOINT_DIR = dir;
    try { await fn(dir); } finally {
      if (prev === undefined) delete process.env.SCRAPER_CHECKPOINT_DIR; else process.env.SCRAPER_CHECKPOINT_DIR = prev;
    }
  };
  const depsFor = (dir: string, over: Partial<BulkScrapeDeps> = {}) => {
    const calls = { product: 0, urls: [] as string[], ctx: [] as any[] };
    const deps: BulkScrapeDeps = {
      scrapeProduct: async () => { calls.product++; throw new Error('must not open product pages'); },
      fetchSearchHtml: async (url, ctx) => { calls.urls.push(url); calls.ctx.push(ctx); return /page=1(&|$)/.test(url) ? amazonHtml : '<html><title>x</title></html>'; },
      collectShopify: async () => [],
      bundle: (async (items: Array<{ site: string; data: ProductData }>) => items.map(i => ({ name: i.data.productName, retailers: [{ retailerId: i.site, detailLevel: i.data.detailLevel }] }))) as any,
      shouldStop: () => false, ensureTagger: async () => {}, now: () => new Date('2026-12-10T10:00:00Z'),
      outputDir: dir, env: {}, listingOnly: true, ...over,
    };
    return { deps, calls };
  };

  test('cards are the products: no product page is fetched', async () => withCheckpointDir(async dir => {
    const { deps, calls } = depsFor(dir);
    const r = await scrapeBulk({ sites: ['amazon'], category: 'air fryer', count: 100, broadCategory: 'Home & Kitchen', subCategory: 'Kitchen Appliances', allowUnsupported: true }, deps);
    assert.equal(calls.product, 0);
    assert.equal(r.totalScraped, 3);
    assert.equal(r.status, 'complete');
    assert.ok(r.bundles.every((b: any) => b.retailers[0].detailLevel === 'listing'));
  }));

  test('known products are skipped and pagination goes on (new-only)', async () => withCheckpointDir(async dir => {
    const { deps } = depsFor(dir, { shouldSkipUrl: (_s, u) => u.endsWith('B0H6PVMSP9'), discoverPastFresh: true, maxListingPages: 3 });
    const r = await scrapeBulk({ sites: ['amazon'], category: 'air fryer', count: 100, allowUnsupported: true }, deps);
    assert.equal(r.totalScraped, 2);
    assert.equal(r.siteResults[0].skipped, 1);
  }));

  test('a price band narrows the URL and lets an empty first page be a real answer', async () => withCheckpointDir(async dir => {
    const { deps, calls } = depsFor(dir);
    await scrapeBulk({ sites: ['amazon'], category: 'air fryer', count: 100, priceBand: '100-200', allowUnsupported: true }, deps);
    assert.ok(calls.urls[0].endsWith('&rh=p_36%3A10000-20000'), calls.urls[0]);
    assert.equal(calls.ctx[0].allowEmpty, true);
  }));

  test('without listingOnly the product pages are still opened (unchanged behaviour)', async () => withCheckpointDir(async dir => {
    const { deps, calls } = depsFor(dir, { listingOnly: false, scrapeProduct: async url => { calls.product++; return { productName: 'X', productUrl: url, price: 1 } as any; } });
    await scrapeBulk({ sites: ['amazon'], category: 'air fryer', count: 100, allowUnsupported: true }, deps);
    assert.equal(calls.product, 3);
  }));

  test('listing URLs (sitemap categories) paginate with ?page=N', () => {
    const u = 'https://www.noon.com/uae-en/home-and-kitchen/teapots/';
    assert.equal(listingPageUrl('noon', { category: 'teapots', listingUrl: u }, 1), u);
    assert.equal(listingPageUrl('noon', { category: 'teapots', listingUrl: u }, 3), `${u}?page=3`);
    assert.equal(listingPageUrl('amazon', { category: 'kettle', priceBand: '25-50' }, 2), 'https://www.amazon.ae/s?k=kettle&page=2&rh=p_36%3A2500-5000');
    assert.equal(listingPageUrl('noon', { category: 'kettle', priceBand: '25-50' }, 1), SITES.noon.buildSearchUrl('kettle', 1), 'no price filter on Noon');
    assert.deepEqual(parsePriceBand('100-200'), [100, 200]);
    assert.equal(parsePriceBand('200-100'), null);
  });

  test('checkpoint ids: unchanged for old jobs, distinct per band / mode / listing URL', () => {
    const base = buildJobId(['amazon'], 'kettle', 10);
    assert.equal(buildJobId(['amazon'], 'kettle', 10, undefined, undefined, {}), base);
    const ids = [base,
      buildJobId(['amazon'], 'kettle', 10, undefined, undefined, { priceBand: '0-25' }),
      buildJobId(['amazon'], 'kettle', 10, undefined, undefined, { priceBand: '25-50' }),
      buildJobId(['amazon'], 'kettle', 10, undefined, undefined, { listingOnly: true }),
      buildJobId(['noon'], 'kettle', 10, undefined, undefined, { listingUrl: 'https://www.noon.com/uae-en/a/' })];
    assert.equal(new Set(ids).size, ids.length);
  });
});

describe('price bands and server shards', () => {
  test('parsePriceBands validates sites and bands', () => {
    assert.deepEqual(parsePriceBands('amazon:0-25|25-50'), { amazon: ['0-25', '25-50'] });
    assert.throws(() => parsePriceBands('noon:0-25'), /no price filter/);
    assert.throws(() => parsePriceBands('amazon:50-25'), /bad band/);
    assert.equal(parsePriceBands(DEFAULT_PRICE_BANDS).amazon!.length, 9);
  });

  test('bands are added to unsorted searching entries only', () => {
    const out = expandPriceBands(expandSortVariants([
      cat({ key: 'kettles' }),
      cat({ key: 'tvs', categoryKey: 'tvs', platforms: ['amazon', 'jumbo'] }),
      cat({ key: 'narrow', variants: false }),
      cat({ key: 'noon-cat', platforms: ['noon'], listingUrl: 'https://www.noon.com/uae-en/x/' }),
    ], { amazon: ['newest'] }), { amazon: ['0-25', '25-50'] });
    assert.deepEqual(out.map(c => [c.key, c.platforms.join(','), c.sort ?? '', c.priceBand ?? '']), [
      ['kettles', 'amazon,noon', '', ''],
      ['kettles--p0-25', 'amazon', '', '0-25'],
      ['kettles--p25-50', 'amazon', '', '25-50'],
      ['kettles--newest', 'amazon', 'newest', ''],
      ['tvs', 'amazon,jumbo', '', ''],          // jumbo browses its "tvs" category page; amazon searches
      ['tvs--p0-25', 'amazon', '', '0-25'],
      ['tvs--p25-50', 'amazon', '', '25-50'],
      ['tvs--newest', 'amazon', 'newest', ''],
      ['narrow', 'amazon,noon', '', ''],
      ['noon-cat', 'noon', '', ''],
    ]);
  });

  test('shards are disjoint, complete and keep a keyword with its variants', () => {
    const list = expandSortVariants(Array.from({ length: 200 }, (_, i) => cat({ key: `c${i}` })), { amazon: ['newest', 'reviews'] });
    const a = selectShard(list, parseShard('1/2'));
    const b = selectShard(list, parseShard('2/2'));
    assert.equal(a.length + b.length, list.length);
    assert.ok(a.length > 200 && b.length > 200, `${a.length}/${b.length}`);
    const aKeys = new Set(a.map(c => baseCategoryKey(c.key)));
    assert.ok(b.every(c => !aKeys.has(baseCategoryKey(c.key))));
    assert.equal(selectShard(list, null).length, list.length);
    assert.throws(() => parseShard('3/2'), /1\/2/);
    assert.equal(parseShard(''), null);
  });

  test('CLI and 24/7 options: listing-only, platforms, shard, bands', () => {
    const e = parseArgs([], { SHOPPING_BULK_LISTING_ONLY: 'true', SHOPPING_BULK_PLATFORMS: 'amazon', SHOPPING_BULK_SHARD: '1/2', SHOPPING_BULK_COUNT: '3000', SHOPPING_BULK_CATEGORY_CONCURRENCY: '120' });
    assert.deepEqual([e.listingOnly, e.platforms, e.shard, e.count, e.categoryConcurrency], [true, ['amazon'], '1/2', 3000, 120]);
    assert.equal(priceBandSpec(e), DEFAULT_PRICE_BANDS, 'listing-only runs split Amazon by price by default');
    assert.equal(priceBandSpec({ listingOnly: false, priceBands: '' }), '', 'full-page runs do not');
    assert.equal(priceBandSpec({ listingOnly: true, priceBands: 'none' }), '');
    assert.equal(parseArgs(['--full-pages'], { SHOPPING_BULK_LISTING_ONLY: 'true' }).listingOnly, false);
    assert.throws(() => parseArgs([], { SHOPPING_BULK_PLATFORMS: 'amazom' }), /unknown platform/);
    const p = parseAutoOptions({ listingOnly: true, shard: '2/2' });
    assert.deepEqual(cliArgsFor((p as any).options), ['--listing-only', '--shard', '2/2']);
    assert.match((parseAutoOptions({ shard: 'half' }) as any).error, /shard/);
  });
});

describe('catalog files', () => {
  test('listingUrl entries: one platform, on that platform\'s host', () => {
    const ok = { key: 'n1', label: 'N', category: 'teapots', listingUrl: 'https://www.noon.com/uae-en/a/', broadCategory: 'Home & Kitchen', subCategory: 'Home Decor', count: 2500, platforms: ['noon'] };
    assert.equal(parseCatalog({ categories: [ok] }).length, 1);
    assert.throws(() => parseCatalog({ categories: [{ ...ok, platforms: ['noon', 'amazon'] }] }), /exactly one platform/);
    assert.throws(() => parseCatalog({ categories: [{ ...ok, listingUrl: 'https://www.amazon.ae/x' }] }), /noon\.com/);
  });

  test('several catalog files load together; duplicate keys are refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-'));
    const entry = (key: string) => ({ key, label: key, category: key, broadCategory: 'Home & Kitchen', subCategory: 'Home Decor', count: 10, platforms: ['amazon'] });
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ categories: [entry('a')] }));
    fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ categories: [entry('b')] }));
    fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify({ categories: [entry('a')] }));
    assert.deepEqual(loadCatalog(`${dir}/a.json, ${dir}/b.json`).map(c => c.key), ['a', 'b']);
    assert.throws(() => loadCatalog(`${dir}/a.json,${dir}/c.json`), /Duplicate catalog key/);
  });

  test('shipped generated catalogs load (when present)', () => {
    for (const f of ['shopping-catalog-noon.json', 'shopping-catalog-brands.json']) {
      const file = path.join(__dirname, '..', '..', 'config', f);
      if (fs.existsSync(file)) assert.ok(loadCatalog(file).length > 100, f);
    }
  });

  test('brand catalog: placeholders dropped, one search per brand, sub-category searches for multi-category brands', () => {
    assert.equal(brandSearchText('Generic'), null);
    assert.equal(brandSearchText('the_book_project'), 'the book project');
    assert.equal(brandSearchText('Home Centre'), null);
    const rows = [
      { brand: 'Samsung', category: 'Electronics', subcategory: 'Smartphones', n: 40 },
      { brand: 'samsung', category: 'Electronics', subcategory: 'Televisions', n: 30 },
      { brand: 'Generic', category: 'Electronics', subcategory: 'Smartphones', n: 999 },
      { brand: 'Tiny', category: 'Electronics', subcategory: 'Smartphones', n: 2 },
      { brand: 'Philips', category: 'Nope', subcategory: 'Nope', n: 50 },
    ];
    const out = buildBrandCatalog(rows, { min: 10, minSub: 25, max: 100, existingSearches: new Set(['samsung televisions']) });
    assert.deepEqual(out.map(c => [c.category, c.subCategory, c.variants]), [
      ['samsung', 'Smartphones', undefined],
      ['samsung smartphones', 'Smartphones', false],
    ]);
    assert.equal(parseCatalog({ categories: out }).length, 2);
  });
});

describe('merge rules for listing-level offers', () => {
  const at = (iso: string) => new Date(iso);
  const listing = { retailerId: 'amazon', retailerName: 'Amazon', price: 100, currency: 'AED', inStock: true, stockStatus: 'available' as const, externalId: 'B000000001', lastSeenAt: at('2026-12-10T10:00:00Z'), detailLevel: 'listing' as const };
  const full = { ...listing, detailLevel: undefined, lastSeenAt: at('2026-12-11T10:00:00Z') };

  test('toMongoOffer keeps the marker; a full scrape clears it; a listing refresh never downgrades', () => {
    assert.equal(toMongoOffer({ retailerId: 'amazon', retailerName: 'Amazon', price: 5, currency: 'AED', inStock: true, productUrl: 'https://www.amazon.ae/dp/B000000001', imageUrl: null, ratings: null, reviewCount: null, detailLevel: 'listing' })!.detailLevel, 'listing');
    assert.equal(mergeOffer(undefined, listing).detailLevel, 'listing');
    assert.equal(mergeOffer({ ...listing }, full).detailLevel, undefined);
    const fullStored = { ...listing, detailLevel: undefined, lastSeenAt: at('2026-12-01T00:00:00Z') };
    assert.equal(mergeOffer(fullStored, listing).detailLevel, undefined);
    assert.equal(mergeOffer({ ...listing, lastSeenAt: at('2026-12-01T00:00:00Z') }, listing).detailLevel, 'listing');
  });

  test('the first product page adds its gallery to a listing-only product; otherwise stored images win', () => {
    const p = (images: string[], detailLevel?: 'listing'): MongoProduct => ({ name: 'X', category: 'Electronics', subcategory: 'General', images, tags: [], retailers: [{ ...listing, detailLevel, lastSeenAt: at('2026-12-12T00:00:00Z') }] });
    const existing = { images: ['s3/a.jpg'], retailers: [{ ...listing }] };
    assert.deepEqual(mergeProduct(existing, p(['s3/b.jpg', 's3/c.jpg']), new Date()).images, ['s3/a.jpg', 's3/b.jpg', 's3/c.jpg']);
    assert.deepEqual(mergeProduct(existing, p(['s3/b.jpg'], 'listing'), new Date()).images, ['s3/a.jpg'], 'a card refresh adds nothing');
    const fullDoc = { images: ['s3/a.jpg'], retailers: [{ ...listing, detailLevel: undefined }] };
    assert.deepEqual(mergeProduct(fullDoc, p(['s3/b.jpg']), new Date()).images, ['s3/a.jpg']);
  });
});

describe('bundler: batched tagging', () => {
  test('without OpenAI the batch functions give base tags and no vectors, and offers keep detailLevel', async () => {
    const prev = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      const bundles = await bundleProducts([{ site: 'amazon', data: { productName: 'Kettle 1.7L', productUrl: 'https://www.amazon.ae/dp/B000000001', imageUrl: 'i', imageUrls: ['i'], price: 50, currency: 'AED', ratings: 4.6, reviewCount: 10, description: null, inStock: true, category: null, detailLevel: 'listing' } }], 'kettle', 'Home & Kitchen', 'Kitchen Appliances');
      assert.equal(bundles[0].retailers[0].detailLevel, 'listing');
      assert.ok(bundles[0].tags.includes('budget') && bundles[0].tags.includes('top-rated'), bundles[0].tags.join(','));
      assert.deepEqual(await getBundleEmbeddings(bundles), [null]);
      assert.deepEqual((await tagBundlesWithVectors([], 'Home & Kitchen', 'Kitchen Appliances')), []);
    } finally {
      if (prev !== undefined) process.env.OPENAI_API_KEY = prev;
    }
  });
});

describe('enrichment (product page on demand)', () => {
  const ID = 'a'.repeat(24);
  const doc = { _id: ID, name: 'Kettle', category: 'Home & Kitchen', subcategory: 'Kitchen Appliances', retailers: [
    { retailerId: 'amazon', productUrl: 'https://www.amazon.ae/dp/B000000001', detailLevel: 'listing' },
    { retailerId: 'noon', productUrl: 'https://www.noon.com/uae-en/x/N1/p/' },
  ] };

  test('listingOffers: only offers whose page was not read yet', () => {
    assert.deepEqual(listingOffers(doc), [{ site: 'amazon', url: 'https://www.amazon.ae/dp/B000000001' }]);
    assert.deepEqual(listingOffers(null), []);
  });

  test('enqueue de-duplicates, applies the cooldown and caps the queue; a run reads the page and pushes', async () => {
    let t = 0;
    const scraped: string[] = [];
    let pushed: any[] = [];
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const e = createEnricher({
      findProduct: async () => { await gate; return doc; },
      scrapeProduct: async url => { scraped.push(url); return { productName: 'Kettle', productUrl: url, price: 50, description: 'D' } as any; },
      bundle: async items => items.map(i => ({ name: i.data.productName, description: i.data.description, retailers: [] }) as any),
      rehost: async () => {},
      push: async b => { pushed = b; return { mongoInserted: 0, mongoUpdated: 1, errors: [] }; },
      now: () => new Date(t),
      log: { log: () => {}, warn: () => {} },
    }, { concurrency: 1, maxQueue: 1, cooldownMs: 1000 });
    assert.deepEqual(e.enqueue('nope'), { queued: false, reason: 'invalid-id' });
    assert.equal(e.enqueue(ID).queued, true);                       // running
    assert.deepEqual(e.enqueue(ID), { queued: false, reason: 'recently-attempted' });
    assert.equal(e.enqueue('b'.repeat(24)).queued, true);           // waiting (queue 1/1)
    assert.deepEqual(e.enqueue('c'.repeat(24)), { queued: false, reason: 'queue-full' });
    release();
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(scraped, ['https://www.amazon.ae/dp/B000000001', 'https://www.amazon.ae/dp/B000000001']);
    assert.equal(pushed[0].description, 'D');
    assert.equal(e.status().enriched, 2);
    t = 5000;
    assert.equal(e.enqueue(ID).queued, true, 'after the cooldown it may be tried again');
  });
});
