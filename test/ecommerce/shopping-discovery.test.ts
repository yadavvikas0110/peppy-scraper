import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SITES } from '../../src/config/sites';
import { buildJobId } from '../../src/services/checkpoint.service';
import { scrapeBulk, BulkScrapeDeps } from '../../src/services/playwright.service';
import { expandSortVariants, parseSortVariants, DEFAULT_SORT_VARIANTS, loadCatalog, selectCategories, CatalogCategory } from '../../src/shopping/shopping-bulk';
import { parseArgs, chunkList, usageDelta } from '../../src/shopping/shopping-bulk.cli';
import { loadKnownIndex, envFlag } from '../../src/shopping/shopping-fresh';
import { parseAutoOptions, cliArgsFor, shoppingHeapMb } from '../../src/shopping/shopping-bulk.control';
import { saveCheckpoint, saveCheckpointThrottled, getCheckpointPath } from '../../src/services/checkpoint.service';
import { groceryFreshHours, createRefreshTracker } from '../../src/grocery/grocery-refresh';
import { parseDiningAutoArgs } from '../../src/dining/bulk/dining-auto.cli';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';

const cat = (o: Partial<CatalogCategory>): CatalogCategory => ({
  key: 'k', label: 'K', category: 'kettle', broadCategory: 'Home & Kitchen', subCategory: 'Kitchen Appliances', count: 10, platforms: ['amazon', 'noon'], ...o,
});

describe('search orders (Amazon stops after 7 pages per search)', () => {
  test('Amazon and Noon search URLs carry the order; no order = unchanged URL', () => {
    assert.equal(SITES.amazon.buildSearchUrl('laptop', 2), 'https://www.amazon.ae/s?k=laptop&page=2');
    assert.equal(SITES.amazon.buildSearchUrl('laptop', 2, 'price-asc'), 'https://www.amazon.ae/s?k=laptop&page=2&s=price-asc-rank');
    assert.equal(SITES.amazon.buildSearchUrl('laptop', 1, 'newest'), 'https://www.amazon.ae/s?k=laptop&page=1&s=date-desc-rank');
    assert.equal(SITES.noon.buildSearchUrl('laptop', 3, 'price-desc'), 'https://www.noon.com/uae-en/search/?q=laptop&page=3&sort%5Bby%5D=price&sort%5Bdir%5D=desc');
    assert.equal(SITES.amazon.buildSearchUrl('laptop', 1, 'bogus'), 'https://www.amazon.ae/s?k=laptop&page=1');
  });

  test('parseSortVariants validates platforms and orders', () => {
    assert.deepEqual(parseSortVariants(DEFAULT_SORT_VARIANTS), { amazon: ['price-asc', 'price-desc', 'newest', 'reviews'] });
    assert.deepEqual(parseSortVariants('amazon:newest, noon:price-asc|price-desc'), { amazon: ['newest'], noon: ['price-asc', 'price-desc'] });
    assert.deepEqual(parseSortVariants(''), {});
    assert.throws(() => parseSortVariants('carrefour:price-asc'), /no search orders/);
    assert.throws(() => parseSortVariants('amazon:cheapest'), /unknown order/);
  });

  test('each category gets one variant per order, only on platforms that search it', () => {
    const out = expandSortVariants([
      cat({ key: 'kettles', platforms: ['amazon', 'noon', 'carrefour'] }),
      cat({ key: 'tvs', categoryKey: 'tvs', platforms: ['amazon', 'jumbo'] }), // jumbo browses a category page
    ], { amazon: ['price-asc', 'newest'], noon: ['price-asc'] });
    assert.deepEqual(out.map(c => [c.key, c.platforms, c.sort]), [
      ['kettles', ['amazon', 'noon', 'carrefour'], undefined],
      ['kettles--price-asc', ['amazon', 'noon'], 'price-asc'],
      ['kettles--newest', ['amazon'], 'newest'],
      ['tvs', ['amazon', 'jumbo'], undefined],
      ['tvs--price-asc', ['amazon'], 'price-asc'],
      ['tvs--newest', ['amazon'], 'newest'],
    ]);
    assert.equal(expandSortVariants([cat({})], {}).length, 1);
  });

  test('a sorted job has its own checkpoint id and fetches sorted listing pages', async () => {
    assert.notEqual(buildJobId(['amazon'], 'kettle', 10), buildJobId(['amazon'], 'kettle', 10, undefined, 'price-asc'));
    assert.equal(buildJobId(['amazon'], 'kettle', 10), buildJobId(['amazon'], 'kettle', 10, undefined, undefined), 'unsorted ids unchanged');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sort-'));
    const prev = process.env.SCRAPER_CHECKPOINT_DIR;
    process.env.SCRAPER_CHECKPOINT_DIR = dir;
    const urls: string[] = [];
    try {
      const deps: BulkScrapeDeps = {
        scrapeProduct: async url => ({ name: 'P', productUrl: url, price: 1, currency: 'AED', images: [], retailerId: 'amazon' } as any),
        fetchSearchHtml: async url => { urls.push(url); return '<html></html>'; },
        collectShopify: async () => [],
        bundle: (async () => ({ bundles: [], matchReviews: [] })) as any,
        shouldStop: () => false, ensureTagger: async () => {}, now: () => new Date(),
        outputDir: dir, env: {},
      };
      // Only the listing URLs matter here (no product is found, so the run ends without bundling)
      await scrapeBulk({ sites: ['amazon'], category: 'kettle', count: 5, sort: 'reviews', allowUnsupported: true }, deps).catch(() => {});
      assert.ok(urls.length > 0 && urls.every(u => u.includes('&s=review-rank')), urls.join(' '));
    } finally {
      if (prev === undefined) delete process.env.SCRAPER_CHECKPOINT_DIR; else process.env.SCRAPER_CHECKPOINT_DIR = prev;
    }
  });

  test('the shipped catalog loads and every keyword is unique', () => {
    const all = loadCatalog();
    assert.ok(all.length > 2500, `catalog has ${all.length} categories`);
    const enabled = all.filter(c => c.enabled !== false);
    assert.equal(new Set(enabled.map(c => c.category.toLowerCase().trim())).size, enabled.length, 'duplicate search text');
    const jobs = expandSortVariants(selectCategories(all), parseSortVariants(DEFAULT_SORT_VARIANTS));
    assert.ok(jobs.length > all.length * 4);
  });
});

describe('new-only mode', () => {
  test('every stored offer is known, however old or stale', async () => {
    const docs = [
      { retailers: [{ retailerId: 'amazon', productUrl: 'https://www.amazon.ae/dp/B000000001', lastSeenAt: new Date('2020-01-01'), isStale: true }] },
      { retailers: [{ retailerId: 'noon', productUrl: 'https://www.noon.com/uae-en/x/N123/p/', externalId: 'N123' }] },
    ];
    let filter: any;
    const index = await loadKnownIndex({ find: (f: object) => { filter = f; return { toArray: async () => docs }; } });
    assert.deepEqual(filter, { 'retailers.0': { $exists: true } }, 'no date filter');
    assert.equal(index.isFresh('amazon', 'https://www.amazon.ae/some-title/dp/B000000001?ref=x'), true);
    assert.equal(index.isFresh('amazon', 'https://www.amazon.ae/dp/B000000002'), false);
  });

  test('CLI: --new-only / SHOPPING_BULK_NEW_ONLY, sorts and chunk', () => {
    const d = parseArgs([], {});
    assert.equal(d.newOnly, false);
    assert.equal(d.sorts, DEFAULT_SORT_VARIANTS);
    assert.equal(d.chunk, 100);
    const e = parseArgs([], { SHOPPING_BULK_NEW_ONLY: 'true', SHOPPING_BULK_SORTS: 'none', SHOPPING_BULK_CHUNK: '0' });
    assert.deepEqual([e.newOnly, e.sorts, e.chunk], [true, 'none', 0]);
    const f = parseArgs(['--new-only', '--sorts', 'amazon:newest', '--chunk', '25'], {});
    assert.deepEqual([f.newOnly, f.sorts, f.chunk], [true, 'amazon:newest', 25]);
    assert.equal(envFlag('YES'), true);
    assert.equal(envFlag('0'), false);
  });

  test('24/7 API passes newOnly to each pass', () => {
    const p = parseAutoOptions({ newOnly: true, platforms: ['amazon', 'noon'] });
    assert.ok('options' in p);
    assert.deepEqual(cliArgsFor((p as any).options), ['--platforms', 'amazon,noon', '--new-only']);
    assert.match((parseAutoOptions({ newOnly: 'yes' }) as any).error, /newOnly/);
  });

  test('grocery: a unit crawled once is never due again', () => {
    assert.equal(groceryFreshHours({ GROCERY_NEW_ONLY: 'true', GROCERY_FRESH_HOURS: '24' }), Infinity);
    const t = createRefreshTracker('talabat', Infinity, [{ _id: 'talabat:store:1', platform: 'talabat', unit: 'store:1', doneAt: new Date('2020-01-01') }], null);
    assert.equal(t.isFresh('store:1'), true);
    assert.equal(t.isFresh('store:2'), false, 'never crawled → crawled');
  });

  test('dining: no menu refreshes', () => {
    assert.equal(parseDiningAutoArgs([], { DINING_NEW_ONLY: 'true', DINING_AUTO_REFRESH_PER_PLATFORM: '30' }).refreshPerPlatform, 0);
    assert.equal(parseDiningAutoArgs([], { DINING_AUTO_REFRESH_PER_PLATFORM: '30' }).refreshPerPlatform, 30);
  });
});

describe('memory', () => {
  test('heap for a shopping pass: env override, else half the RAM within 2–8 GB', () => {
    const GB = 1024 ** 3;
    assert.equal(shoppingHeapMb({ SHOPPING_BULK_MAX_HEAP_MB: '6000' }, 4 * GB), 6000);
    assert.equal(shoppingHeapMb({}, 4 * GB), 2048);
    assert.equal(shoppingHeapMb({}, 12 * GB), 6144);
    assert.equal(shoppingHeapMb({}, 64 * GB), 8192);
  });

  test('checkpoints are saved at most once per interval while scraping', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckpt-'));
    const prev = process.env.SCRAPER_CHECKPOINT_DIR;
    process.env.SCRAPER_CHECKPOINT_DIR = dir;
    try {
      const cp: any = { jobId: 'throttle1', sites: ['amazon'], category: 'x', broadCategory: 'B', subCategory: 'S', countPerSite: 1, startedAt: '', updatedAt: '', links: {}, scraped: [], failed: [] };
      saveCheckpoint(cp);
      cp.scraped.push({ site: 'amazon', url: 'u1', data: {} });
      saveCheckpointThrottled(cp, 60_000);
      assert.equal(JSON.parse(fs.readFileSync(getCheckpointPath('throttle1'), 'utf8')).scraped.length, 0, 'not saved again within the interval');
      saveCheckpointThrottled(cp, 0);
      assert.equal(JSON.parse(fs.readFileSync(getCheckpointPath('throttle1'), 'utf8')).scraped.length, 1);
    } finally {
      if (prev === undefined) delete process.env.SCRAPER_CHECKPOINT_DIR; else process.env.SCRAPER_CHECKPOINT_DIR = prev;
    }
  });
});

describe('statistics per chunk', () => {
  test('chunkList and usageDelta', () => {
    assert.deepEqual(chunkList([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
    assert.deepEqual(chunkList([1, 2], 0), [[1], [2]]);
    const before = { credits: 10, pages: 5, byPlatform: { amazon: { credits: 4, pages: 4 } }, images: { images: 1, credits: 2 }, mode: 'x' };
    const after = { credits: 25, pages: 9, byPlatform: { amazon: { credits: 6, pages: 6 }, noon: { credits: 3, pages: 3 } }, images: { images: 4, credits: 2 }, mode: 'x' };
    assert.deepEqual(usageDelta(after, before), { credits: 15, pages: 4, byPlatform: { amazon: { credits: 2, pages: 2 }, noon: { credits: 3, pages: 3 } }, images: { images: 3, credits: 0 }, mode: 'x' });
  });
});
