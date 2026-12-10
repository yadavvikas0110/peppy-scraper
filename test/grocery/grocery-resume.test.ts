import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
  crawlTalabatGrocery,
  effectiveStoreConcurrency,
  finishedSubcategories,
  subcategoryKey,
} from '../../src/grocery/grocery-crawl';
import { createRefreshTracker } from '../../src/grocery/grocery-refresh';

// One listing page of 5 products (pageCount 1), served for every subcategory
const LISTING = fs.readFileSync(path.join(__dirname, 'fixtures', 'talabat-grocery-bananas.html'), 'utf-8');
const AREA = { id: '1172', slug: 'al-badaa' };
const AREA_HTML = '<html><body><a href="/uae/grocery/690014/slug?aid=1172">store</a></body></html>';
const SUBS = ['fruit/bananas', 'dairy/milk', 'bakery/bread', 'drinks/water'];
const STORE_HTML = `<html><body>${SUBS.map(s => `<a href="/uae/grocery/690014/slug/${s}?aid=1172">${s}</a>`).join('')}</body></html>`;
const quiet = { log() {}, warn() {}, error() {} };

function fakeSite() {
  const fetched: string[] = [];
  const fetchHtml = async (url: string) => {
    fetched.push(url);
    if (url.includes('/uae/groceries/')) return AREA_HTML;
    if (/\/690014\/slug\?/.test(url)) return STORE_HTML;
    return LISTING;
  };
  return { fetched, fetchHtml };
}

function fakeCollection() {
  const writes: any[] = [];
  return { writes, col: { find: () => ({ toArray: async () => [] }), bulkWrite: async (ops: any[]) => { writes.push(...ops); return {}; } } };
}

describe('grocery crawl resume (cut-short stores continue where they stopped)', () => {
  test('a store cut by the request cap resumes at the next unfinished subcategory', async () => {
    const { col, writes } = fakeCollection();
    const tracker = createRefreshTracker('talabat', 168, [], col);
    const pushes: number[] = [];
    const pushProducts = async (batch: unknown[]) => { pushes.push(batch.length); return { mongoInserted: batch.length }; };

    // Pass 1: area page + store page + 2 subcategories, then the cap cuts the store
    const s1 = fakeSite();
    const p1 = await crawlTalabatGrocery({ areas: [AREA], maxRequests: 4, storeConcurrency: 1, refresh: tracker, fetchHtml: s1.fetchHtml, pushProducts, logger: quiet });
    assert.equal(p1.capReached, true);
    assert.equal(p1.subcategories, 2);
    assert.equal(tracker.isFresh('store:690014'), false, 'a cut store is not finished');
    const saved = tracker.metaOf('store:690014')?.subsDone as Record<string, number>;
    assert.deepEqual(Object.keys(saved).sort(), ['dairy/milk', 'fruit/bananas']);
    assert.ok(writes.some(w => w.updateOne.update.$set.meta?.subsDone?.['fruit/bananas']), 'progress is written to the state collection');
    assert.ok(pushes.length > 0);

    // Pass 2: only the 2 remaining subcategories are fetched (plus the store page), then the store is finished
    const s2 = fakeSite();
    const p2 = await crawlTalabatGrocery({ areas: [AREA], maxRequests: 100, storeConcurrency: 1, refresh: tracker, fetchHtml: s2.fetchHtml, pushProducts, logger: quiet });
    assert.equal(p2.subcategoriesResumed, 2);
    assert.equal(p2.subcategories, 2);
    assert.equal(p2.requests, 3, 'area reused from state, store page + 2 subcategories');
    assert.ok(!s2.fetched.some(u => u.includes('/fruit/bananas') || u.includes('/dairy/milk')), 'finished subcategories are not fetched again');
    assert.equal(tracker.isFresh('store:690014'), true);
    assert.equal(tracker.metaOf('store:690014')?.subsDone, undefined, 'progress is cleared once the store is finished');
    assert.equal(tracker.metaOf('store:690014')?.storeUrl, 'https://www.talabat.com/uae/grocery/690014/slug');
  });

  test('a subcategory whose products failed to save is not recorded as finished', async () => {
    const tracker = createRefreshTracker('talabat', 168, [], fakeCollection().col);
    const s = fakeSite();
    const p = await crawlTalabatGrocery({
      areas: [AREA], maxRequests: 4, storeConcurrency: 1, refresh: tracker, fetchHtml: s.fetchHtml, logger: quiet,
      pushProducts: async () => { throw new Error('db down'); },
    });
    assert.ok(p.errors.some(e => e.includes('db down')));
    assert.equal(tracker.metaOf('store:690014')?.subsDone, undefined);
  });

  test('counts unique products separately from product cards seen', async () => {
    const s = fakeSite();
    const p = await crawlTalabatGrocery({ areas: [AREA], dryRun: true, storeConcurrency: 1, fetchHtml: s.fetchHtml, logger: quiet });
    assert.equal(p.itemsSeen, 20, '5 cards × 4 subcategories');
    assert.equal(p.uniqueItems, 5, 'the same 5 products in every subcategory');
  });

  test('area rediscovery keeps a store\'s saved progress', () => {
    const tracker = createRefreshTracker('talabat', 168, [], null);
    tracker.remember('store:1', { branchId: '1', storeUrl: 'u', aid: 'a', subsDone: { 'x/y': Date.now() } });
    tracker.remember('store:1', { branchId: '1', storeUrl: 'u', aid: 'a' });
    assert.ok((tracker.metaOf('store:1')?.subsDone as any)['x/y']);
  });

  test('finished subcategories older than the refresh window are crawled again', () => {
    const now = new Date('2026-12-10T00:00:00Z');
    const tracker = createRefreshTracker('talabat', 168, [], null, now);
    const fresh = now.getTime() - 3600e3;
    const stale = now.getTime() - 200 * 3600e3;
    const subs = finishedSubcategories({ subsDone: { a: fresh, b: stale, c: 'junk' } }, at => tracker.withinWindow(at));
    assert.deepEqual([...subs.keys()], ['a']);
    assert.equal(finishedSubcategories(undefined, () => true).size, 0);
    // GROCERY_NEW_ONLY (Infinity): never expires
    const forever = createRefreshTracker('talabat', Infinity, [], null, now);
    assert.equal(forever.withinWindow(stale), true);
  });

  test('subcategoryKey ignores the query string', () => {
    assert.equal(subcategoryKey('https://www.talabat.com/uae/grocery/690014/slug/fruit/bananas?aid=1172&page=3'), 'fruit/bananas');
  });

  test('store concurrency is lowered so each store gets enough requests to finish within a pass', () => {
    assert.equal(effectiveStoreConcurrency(32, 3000), 10);
    assert.equal(effectiveStoreConcurrency(8, 3000), 8);
    assert.equal(effectiveStoreConcurrency(32, Infinity), 32);
    assert.equal(effectiveStoreConcurrency(24, 20000), 24);
    assert.equal(effectiveStoreConcurrency(32, 100), 1);
    assert.equal(effectiveStoreConcurrency(32, 3000, 100), 30);
  });
});
