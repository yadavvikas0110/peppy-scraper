import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { crawlTalabatGrocery } from '../../src/grocery/grocery-crawl';
import { createRefreshTracker } from '../../src/grocery/grocery-refresh';
import {
  findVendorId, parseTalabatApiProducts, parseTalabatCategoryTree, talabatCategoryTreeUrl, talabatProductsUrl, talabatVendorFeedUrl,
} from '../../src/grocery/talabat-api';
import { itemToBundle, slugify } from '../../src/grocery/talabat-grocery.collector';
import { profileForUrl, rungsFor } from '../../src/shared/scrapedo/scrapedo.profiles';

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', 'talabat-api', name), 'utf8');
const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const VENDOR = '01814510-7ae9-48e7-adfc-2e3fb936aeed';

describe('Talabat Mart API: parsing (live responses, 22 Dec 2026)', () => {
  test('category tree → every subcategory with its top-level category and count', () => {
    const cats = parseTalabatCategoryTree(fixture('category-tree.json'))!;
    assert.ok(cats.length > 20);
    const foundation = cats.find(c => c.name === 'Foundation')!;
    assert.deepEqual([foundation.parent, foundation.count, foundation.id], ['Face', 39, '7691a1ea-6957-46dc-8534-62f4542795d1']);
    assert.equal(new Set(cats.map(c => c.id)).size, cats.length);
    assert.equal(parseTalabatCategoryTree('<html>blocked</html>'), null);
    assert.deepEqual(parseTalabatCategoryTree(JSON.stringify({ category_tree: [{ id: 'x', name: 'Water' }] })), [{ id: 'x', name: 'Water', parent: 'Water', count: null }]);
  });

  test('products page → price, was-price, stock, images, barcode', () => {
    const page = parseTalabatApiProducts(fixture('products-page.json'))!;
    assert.equal(page.lastPage, false);
    assert.equal(page.items.length, 3);
    const lifting = page.items[1];
    assert.equal(lifting.title, 'Flormar NP Skin Lifting Foundation - 050 Light Beige');
    assert.deepEqual([lifting.price, lifting.originalPrice, lifting.stockAmount], [44.5, 89, 5]);
    assert.equal(lifting.barcode, '08682536059619');
    assert.ok(lifting.images.length >= 1 && lifting.images.every(u => u.startsWith('https://')));
    assert.equal(lifting.brand, undefined, 'an empty brand is left out');
    assert.equal(parseTalabatApiProducts('{"error":"x"}'), null);
    const sold = parseTalabatApiProducts(JSON.stringify({ last_page: true, products: [{ name: 'Milk', price: 5, is_available: false, stock_amount: 9, image_url: 'https://i/m.jpg' }] }))!;
    assert.deepEqual([sold.lastPage, sold.items[0].stockAmount], [true, 0]);
  });

  test('bundle: barcode as gtin, was-price on the offer, brand when stated', () => {
    const item = { ...parseTalabatApiProducts(fixture('products-page.json'))!.items[1], brand: 'Flormar' };
    const b = itemToBundle(item, { subCategory: 'Foundation', tags: [], retailerId: 'talabat', retailerName: 'Talabat Mart', sourceUrl: 'https://www.talabat.com/uae/grocery/704392/x/s?aid=1', observedAt: 'now' })!;
    assert.equal(b.retailers[0].gtin, '8682536059619', 'normalised like shopping barcodes (14 → 13 digits)');
    assert.equal(b.retailers[0].originalPrice, 89);
    assert.equal(b.brand, 'Flormar');
    assert.equal(b.retailers[0].productUrl, `https://www.talabat.com/uae/grocery/704392/x/product/${slugify(item.title)}/s/${item.sku}?aid=1`);
  });

  test('vendor id from the store feed (JSON or embedded state)', () => {
    assert.equal(findVendorId(JSON.stringify({ pageProps: { store: { dhVendorId: VENDOR } } })), VENDOR);
    assert.equal(findVendorId(`<script>{"groceryStore":{"dhVendorId":"${VENDOR}"}}</script>`), VENDOR);
    assert.equal(findVendorId('{"dhVendorId":"704392"}'), null, 'only a UUID is accepted by the API');
  });

  test('api.talabat.com has its own cheap Scrape.do profile; the store feed goes straight to super=true', () => {
    assert.equal(profileForUrl(talabatProductsUrl(VENDOR, 'c', 0))?.key, 'talabat-api');
    // Plain and UAE-IP requests for www.talabat.com get a 400 from Scrape.do (22 Dec 2026, production log)
    assert.equal(profileForUrl(talabatVendorFeedUrl('704392'))?.key, 'talabat-feed');
    const rungs = rungsFor(talabatVendorFeedUrl('704392'), 'listing').rungs;
    assert.deepEqual(rungs.map(r => r.options.super), [true]);
    assert.equal(profileForUrl('https://www.talabat.com/uae/restaurants')?.key, 'talabat'); // dining pages unchanged
  });
});

describe('Talabat Mart API: crawl', () => {
  const store = (id: string, extra: Record<string, unknown> = {}) => ({
    _id: `talabat:store:${id}`, platform: 'talabat', unit: `store:${id}`,
    meta: { branchId: id, storeUrl: `https://www.talabat.com/uae/grocery/${id}/shop`, aid: '1172', ...extra },
  });
  const tree = JSON.stringify({ category_tree: [{ id: 'top', name: 'Dairy', sub_categories: [{ id: 'milk', name: 'Milk', count: 3 }, { id: 'eggs', name: 'Eggs', count: 1 }] }] });
  const product = (sku: string) => ({ name: `Product ${sku}`, sku, price: 5, original_price: 6, stock_amount: 3, image_url: `https://img/${sku}.jpg` });
  const pages: Record<string, unknown> = {
    'milk:0': { last_page: false, products: [product('m1'), product('m2')] },
    'milk:1': { last_page: true, products: [product('m3')] },
    'eggs:0': { last_page: true, products: [product('e1'), product('m1')] },
  };
  const api = (opts: { feed?: (id: string) => string | Error; failPage?: string } = {}) => {
    const calls: string[] = [];
    const fetchJson = async (url: string) => {
      calls.push(url);
      const feed = /stores\/(\d+)\/feed/.exec(url);
      if (feed) { const r = opts.feed ? opts.feed(feed[1]) : JSON.stringify({ dhVendorId: VENDOR }); if (r instanceof Error) throw r; return r; }
      if (url === talabatCategoryTreeUrl(VENDOR)) return tree;
      const m = /categories\/([^/]+)\/products\?languageCode=en&pageNumber=(\d+)/.exec(url);
      const key = m ? `${m[1]}:${m[2]}` : '';
      if (key === opts.failPage) throw new Error('502');
      if (pages[key]) return JSON.stringify(pages[key]);
      throw new Error(`unexpected ${url}`);
    };
    return { fetchJson, calls };
  };

  test('known stores → vendor id (kept) → tree → every page; duplicates dropped; store done', async () => {
    const t = createRefreshTracker('talabat', 96, [store('704392') as any], null);
    const pushed: any[] = [];
    const { fetchJson, calls } = api();
    const p = await crawlTalabatGrocery({ source: 'api', fetchJson, refresh: t, storeConcurrency: 1, pushProducts: async b => { pushed.push(...b); return { mongoInserted: b.length }; }, logger: quiet });
    assert.deepEqual(pushed.map(b => b.name).sort(), ['Product e1', 'Product m1', 'Product m2', 'Product m3']);
    assert.equal(pushed.find(b => b.name === 'Product m1').subCategory, 'Milk');
    assert.deepEqual(pushed.find(b => b.name === 'Product m1').tags, ['grocery', 'groceries', 'dairy', 'milk']);
    assert.equal(p.storesCrawled, 1);
    assert.equal(calls.filter(u => u.includes('/feed')).length, 1);
    assert.ok(t.isFresh('store:704392'));
    assert.equal(t.metaOf('store:704392')?.vendorId, VENDOR, 'vendor id kept for later passes');
  });

  test('a saved vendor id skips the feed; a failed page leaves the store to finish next pass, done subcategories skipped', async () => {
    const t = createRefreshTracker('talabat', 96, [store('1', { vendorId: VENDOR }) as any], null);
    const first = api({ failPage: 'milk:1' });
    await crawlTalabatGrocery({ source: 'api', fetchJson: first.fetchJson, refresh: t, storeConcurrency: 1, pushProducts: async b => ({ mongoInserted: b.length }), logger: quiet });
    assert.equal(first.calls.some(u => u.includes('/feed')), false);
    assert.equal(t.isFresh('store:1'), false, 'not finished: a page failed');
    const again = api();
    await crawlTalabatGrocery({ source: 'api', fetchJson: again.fetchJson, refresh: t, storeConcurrency: 1, pushProducts: async b => ({ mongoInserted: b.length }), logger: quiet });
    assert.equal(again.calls.some(u => u.includes('/eggs/')), false, 'eggs finished in the first pass');
    assert.ok(again.calls.some(u => u.includes('/milk/')));
    assert.ok(t.isFresh('store:1'));
  });

  test('a failing store feed: the store waits for its retry (never marked done) and the pass stops asking after 5 in a row', async () => {
    const docs = Array.from({ length: 8 }, (_, i) => store(String(100 + i)) as any);
    const t = createRefreshTracker('talabat', 96, docs, null, new Date(), 6);
    const { fetchJson, calls } = api({ feed: () => new Error('502 ROTATION_FAILED') });
    const p = await crawlTalabatGrocery({ source: 'api', fetchJson, refresh: t, storeConcurrency: 1, pushProducts: async b => ({ mongoInserted: b.length }), logger: quiet });
    assert.equal(calls.filter(u => u.includes('/feed')).length, 5);
    assert.equal(p.storesCrawled, 0);
    assert.equal(t.metaOf('store:100')?.vendorId, undefined);
    assert.equal(t.isFresh('store:100'), true, 'in its retry wait');
    assert.equal(t.isFresh('store:107'), false, 'not tried: due next pass');
  });
});
