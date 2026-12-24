/// <reference types="node" />
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { parseCarrefourNow, decodeNextFlight } from '../../src/grocery/carrefour-now.parser';
import { collectCarrefourNow, runCarrefourNowJob } from '../../src/grocery/carrefour-now.collector';
import {
  carrefourNowCategoryUrl,
  carrefourNowProductUrl,
  resolveCarrefourNowCategories,
  CARREFOUR_NOW_CATEGORIES,
  CARREFOUR_NOW_RETAILER_ID,
  CARREFOUR_NOW_RETAILER_NAME,
} from '../../src/grocery/carrefour-now.config';
import { noRefreshTracker } from '../../src/grocery/grocery-refresh';
import { groceryMatchKey } from '../../src/grocery/grocery-match-key';

const FIX = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', 'carrefour-now', name), 'utf-8');
const FROZEN_P1 = FIX('frozen-F6000000-page1.html');
const FTG_P2 = FIX('food-to-go-F1650000-page2.html');
const FTG_P3_EMPTY = FIX('food-to-go-F1650000-page3-empty.html');
const quiet = { log: () => {}, warn: () => {}, error: () => {} };

describe('Carrefour Now parser (real fixtures)', () => {
  test('decodes the Next.js flight stream split across push chunks', () => {
    const flight = decodeNextFlight(FROZEN_P1);
    assert.ok(flight.includes('"uid":"master-product-card"'));
    assert.ok(flight.includes('"pagination":'));
  });

  test('frozen page: cards with numeric AED prices, ids, images, pagination', () => {
    const r = parseCarrefourNow(FROZEN_P1, carrefourNowCategoryUrl('F6000000', 1));
    assert.equal(r.items.length, 11);
    assert.equal(r.currentPage, 1);
    assert.equal(r.totalPages, 20);
    assert.equal(r.totalResults, 1160);

    const burger = r.items.find(i => i.id === '1850768')!;
    assert.equal(burger.title, 'Al Areesh Jumbo Beef Burger, 1kg');
    assert.equal(burger.price, 26.79);
    assert.equal(burger.originalPrice, undefined);
    assert.equal(burger.stockAmount, 1); // lowStock still orderable
    assert.equal(burger.isSponsored, true);
    assert.match(burger.productUrl!, /\/p\/1850768$/);
    assert.ok(burger.images.length >= 1);
    assert.match(burger.images[0], /^https:\/\/cdn\.mafrservices\.com\/.+1850768.*\.jpg/);
    // 300px variants of the same asset are collapsed
    assert.equal(new Set(burger.images.map(u => u.split('?')[0])).size, burger.images.length);

    const icecream = r.items.find(i => i.id === '2304345')!;
    assert.equal(icecream.price, 23.99);
    assert.equal(icecream.originalPrice, 34.29);
    assert.equal(icecream.discountPercentage, 30);

    for (const it of r.items) {
      assert.equal(typeof it.price, 'number');
      assert.ok(it.price > 0);
      assert.ok(it.sku && it.sku === it.id);
      assert.ok(it.images.length > 0);
      assert.equal(it.shippingIndicator, 'SLOTTED');
    }
  });

  test('last page (0-based currentPage=2 of 3)', () => {
    const r = parseCarrefourNow(FTG_P2, carrefourNowCategoryUrl('F1650000', 2));
    assert.equal(r.items.length, 6);
    assert.equal(r.currentPage, 2);
    assert.equal(r.totalPages, 3);
    assert.equal(r.totalResults, 142);
  });

  test('past-the-end page → no items with a "no results" warning', () => {
    const r = parseCarrefourNow(FTG_P3_EMPTY, carrefourNowCategoryUrl('F1650000', 3));
    assert.equal(r.items.length, 0);
    assert.match(r.warnings.join(' '), /no results/);
  });

  test('block/shell page → no items, warning', () => {
    const r = parseCarrefourNow('<html><body>Access denied</body></html>', 'x');
    assert.equal(r.items.length, 0);
    assert.match(r.warnings[0], /no product cards/);
  });
});

describe('Carrefour Now config', () => {
  test('0-based page URLs', () => {
    assert.equal(carrefourNowCategoryUrl('F1650000'), 'https://www.carrefouruae.com/mafuae/en/c/F1650000?currentPage=0&pageSize=60');
    assert.equal(carrefourNowCategoryUrl('F1650000', 2), 'https://www.carrefouruae.com/mafuae/en/c/F1650000?currentPage=2&pageSize=60');
  });
  test('product URL from relative card path', () => {
    assert.equal(
      carrefourNowProductUrl('/mafuae/en/ready-meals/iq-chicken-alfredo-fettuccini-400g/p/1604148', '1604148'),
      'https://www.carrefouruae.com/mafuae/en/ready-meals/iq-chicken-alfredo-fettuccini-400g/p/1604148',
    );
    assert.equal(carrefourNowProductUrl(undefined, '42'), 'https://www.carrefouruae.com/mafuae/en/p/42');
  });
  test('category override env', () => {
    assert.equal(resolveCarrefourNowCategories({}), CARREFOUR_NOW_CATEGORIES);
    assert.deepEqual(resolveCarrefourNowCategories({ CARREFOUR_NOW_CATEGORIES: 'F1,F2' }), [
      { code: 'F1', subCategory: 'General' }, { code: 'F2', subCategory: 'General' },
    ]);
    const j = resolveCarrefourNowCategories({ CARREFOUR_NOW_CATEGORIES: '[{"code":"F9","subCategory":"Snacks"}]' });
    assert.equal(j[0].code, 'F9');
    assert.equal(j[0].subCategory, 'Snacks');
  });
});

describe('Carrefour Now collector (stubbed fetch)', () => {
  const pages: Record<string, string> = {
    [carrefourNowCategoryUrl('F6000000', 0)]: FROZEN_P1, // pretend page 0 (fixture says currentPage 1 of 20)
    [carrefourNowCategoryUrl('F6000000', 1)]: FTG_P3_EMPTY, // empty → stops the category
    [carrefourNowCategoryUrl('F1650000', 0)]: FTG_P2, // fixture reports page 2 of 3 — still crawls next
    [carrefourNowCategoryUrl('F1650000', 1)]: FROZEN_P1, // all duplicates of frozen → deduped
    [carrefourNowCategoryUrl('F1650000', 2)]: FTG_P2, // reports page 2/3 → last page reached
  };
  const cats = [
    { code: 'F6000000', subCategory: 'Pantry & Staples' },
    { code: 'F1650000', subCategory: 'Bakery' },
  ];
  const stub = (calls: string[]) => async (url: string) => {
    calls.push(url);
    if (!(url in pages)) throw new Error(`unexpected ${url}`);
    return pages[url];
  };

  test('paginates, stops on empty page and on totalPages, dedupes by product id', async () => {
    const calls: string[] = [];
    const r = await collectCarrefourNow({ categories: cats, fetchHtml: stub(calls), logger: quiet, requestDelayMs: 0, concurrency: 1, now: new Date('2026-11-27T00:00:00Z') });
    assert.deepEqual(calls, [
      carrefourNowCategoryUrl('F6000000', 0),
      carrefourNowCategoryUrl('F6000000', 1),
      carrefourNowCategoryUrl('F1650000', 0),
      carrefourNowCategoryUrl('F1650000', 1),
      carrefourNowCategoryUrl('F1650000', 2),
    ]);
    assert.equal(r.pagesFetched, 5);
    assert.equal(r.itemsSeen, 11 + 6 + 11 + 6);
    assert.equal(r.bundles.length, 11 + 6); // frozen 11 + food-to-go 6, repeats dropped

    const b = r.bundles.find(x => x.retailers[0].externalId === '2304345')!;
    assert.equal(b.category, 'Groceries');
    assert.equal(b.broadCategory, 'Groceries');
    assert.equal(b.subCategory, 'Pantry & Staples');
    assert.equal(b.lowestPrice, 23.99);
    assert.ok(b.images.length > 0);
    assert.ok(b.tags.includes('carrefour-now'));
    const o = b.retailers[0];
    assert.equal(o.retailerId, CARREFOUR_NOW_RETAILER_ID);
    assert.equal(o.retailerName, CARREFOUR_NOW_RETAILER_NAME);
    assert.equal(o.currency, 'AED');
    assert.equal(o.price, 23.99);
    assert.equal(o.inStock, true);
    assert.match(o.productUrl!, /^https:\/\/www\.carrefouruae\.com\/mafuae\/en\/.+\/p\/2304345$/);
    assert.equal(o.observedAt, '2026-11-27T00:00:00.000Z');
    assert.ok(groceryMatchKey(b.name));

    // food-to-go items got their own category's subCategory
    const ftg = r.bundles.filter(x => x.subCategory === 'Bakery');
    assert.equal(ftg.length, 6);
  });

  test('categories read in parallel give the same products and subcategories, whichever page arrives first', async () => {
    const slowFirst = async (url: string) => { if (url.includes('F6000000')) await new Promise(r => setTimeout(r, 30)); return pages[url]; };
    const r = await collectCarrefourNow({ categories: cats, fetchHtml: slowFirst, logger: quiet, requestDelayMs: 0, concurrency: 2 });
    assert.equal(r.bundles.length, 11 + 6);
    assert.equal(r.bundles.filter(x => x.subCategory === 'Pantry & Staples').length, 11, 'products on both listings keep the first category');
  });

  test('max caps page requests across categories', async () => {
    const calls: string[] = [];
    const r = await collectCarrefourNow({ categories: cats, fetchHtml: stub(calls), logger: quiet, requestDelayMs: 0, max: 3 });
    assert.equal(calls.length, 3);
    assert.equal(r.pagesFetched, 3);
  });

  test('empty first page → no bundles, warning, next category still crawled', async () => {
    const calls: string[] = [];
    const r = await collectCarrefourNow({
      categories: [{ code: 'EMPTY', subCategory: 'General' }, { code: 'F1650000', subCategory: 'Bakery' }],
      fetchHtml: async url => { calls.push(url); return url.includes('EMPTY') ? FTG_P3_EMPTY : FTG_P2; },
      logger: quiet, requestDelayMs: 0, maxPagesPerCategory: 1,
    });
    assert.equal(calls.length, 2);
    assert.equal(r.bundles.length, 6);
    assert.ok(r.warnings.some(w => w.startsWith('EMPTY p0:')));
  });

  test('fetch error ends that category only', async () => {
    const r = await collectCarrefourNow({
      categories: [{ code: 'BAD', subCategory: 'General' }, { code: 'F1650000', subCategory: 'Bakery' }],
      fetchHtml: async url => { if (url.includes('BAD')) throw new Error('502'); return FTG_P2; },
      logger: quiet, requestDelayMs: 0, maxPagesPerCategory: 1,
    });
    assert.equal(r.bundles.length, 6);
    assert.ok(r.warnings.some(w => /fetch failed for BAD/.test(w)));
  });
});

describe('Carrefour Now run job (stubbed fetch + push)', () => {
  const fetchHtml = async (url: string) => (url.includes('currentPage=0&') ? FTG_P2 : FTG_P3_EMPTY);
  const categories = [{ code: 'F1650000', subCategory: 'Bakery' }];

  test('dry run never pushes', async () => {
    let pushed = 0;
    const r = await runCarrefourNowJob({ dryRun: true, categories, fetchHtml, logger: quiet, requestDelayMs: 0, push: async () => { pushed++; return {}; } });
    assert.ok(r);
    assert.equal(pushed, 0);
    assert.equal(r!.productsPushed, 0);
    assert.equal(r!.bundles, 6);
  });

  test('push path reports inserted + updated', async () => {
    let got = 0;
    const r = await runCarrefourNowJob({
      dryRun: false, categories, fetchHtml, logger: quiet, requestDelayMs: 0, refresh: noRefreshTracker('carrefour-now'),
      push: async b => { got = b.length; return { mongoInserted: 4, mongoUpdated: 2 }; },
    });
    assert.equal(got, 6);
    assert.equal(r!.productsPushed, 6);
  });
});
