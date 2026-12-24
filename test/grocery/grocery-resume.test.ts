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
import { createRefreshTracker, loadRefreshTracker } from '../../src/grocery/grocery-refresh';
import { ScrapeDoAccountError, ScrapeDoCircuitOpenError } from '../../src/shared/scrapedo/scrapedo.fetcher';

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

  test('a store with failed subcategories is tried again in later passes, and finished after 3 tries', async () => {
    const tracker = createRefreshTracker('talabat', Infinity, [], fakeCollection().col);
    const run = () => {
      const s = fakeSite();
      return crawlTalabatGrocery({
        areas: [AREA], refresh: tracker, logger: quiet, pushProducts: async () => ({}),
        fetchHtml: async url => { if (url.includes('/bakery/bread')) throw new Error('502'); return s.fetchHtml(url); },
      }).then(p => ({ p, fetched: s.fetched }));
    };
    await run();
    assert.equal(tracker.isFresh('store:690014'), false, 'not finished: one subcategory is missing');
    const second = await run();
    assert.equal(second.p.subcategoriesResumed, 3, 'only the failed one is read again');
    await run();
    assert.equal(tracker.isFresh('store:690014'), true, 'a page that never loads does not keep the store open forever');
  });

  test('waits while Scrape.do pauses the platform; stops when the account has no credits', async () => {
    let paused = 2;
    const s = fakeSite();
    const p = await crawlTalabatGrocery({
      areas: [AREA], dryRun: true, pauseMs: 1, logger: quiet,
      fetchHtml: async url => { if (paused-- > 0) throw new ScrapeDoCircuitOpenError('paused'); return s.fetchHtml(url); },
    });
    assert.equal(p.errors.length, 0);
    assert.equal(p.subcategories, 4);

    let calls = 0;
    const q = await crawlTalabatGrocery({
      areas: [AREA], dryRun: true, logger: quiet, subcategoryConcurrency: 1,
      fetchHtml: async url => { calls++; if (url.includes('/uae/groceries/')) return AREA_HTML; throw new ScrapeDoAccountError('no credits'); },
    });
    assert.equal(q.stopped, true);
    assert.equal(calls, 2);
  });

  test('crawling continues while a batch is being written, and writes never overlap', async () => {
    const s = fakeSite();
    let writing = 0, most = 0, pushed = 0;
    const p = await crawlTalabatGrocery({
      areas: [AREA], pushBatchSize: 1, logger: quiet, fetchHtml: s.fetchHtml,
      pushProducts: async batch => { most = Math.max(most, ++writing); await new Promise(r => setTimeout(r, 20)); writing--; pushed += batch.length; return { mongoInserted: batch.length }; },
    });
    assert.equal(most, 1);
    assert.equal(pushed, 5);
    assert.equal(p.productsPushed, 5, 'everything is written before the crawl returns');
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

describe('refresh state that cannot be read', () => {
  const dbWith = (failures: number) => {
    let calls = 0;
    const db = { collection: () => ({
      find: () => ({ toArray: async () => { if (++calls <= failures) throw new Error('database down'); return [{ _id: 'x:area:1', platform: 'x', unit: 'area:1', doneAt: new Date() }]; } }),
      bulkWrite: async () => ({}),
    }) };
    return { db, calls: () => calls };
  };

  test('a short outage is waited out and finished units stay skipped', async () => {
    const d = dbWith(2);
    const t = await loadRefreshTracker('x', { db: d.db, hours: 24, retryWaitsMs: [0, 0] });
    assert.equal(d.calls(), 3);
    assert.equal(t.isFresh('area:1'), true);
  });

  test('a longer one stops the platform instead of paying for everything again', async () => {
    await assert.rejects(loadRefreshTracker('x', { db: dbWith(9).db, hours: 24, retryWaitsMs: [0, 0] }), /refresh state unavailable/);
  });
});
