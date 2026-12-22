import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { GROCERY_JOBS, runAllGroceryJobs } from '../../src/grocery/grocery-all';
import { parseGroceryArgs } from '../../src/grocery/grocery-all.cli';
import { groceryArgsFor, parseGroceryAutoOptions } from '../../src/grocery/grocery.control';

const quiet = { log: () => {}, warn: () => {}, error: () => {} };

describe('grocery: all platforms in parallel', () => {
  test('runs the chosen platforms concurrently and isolates a failure', async () => {
    const saved = GROCERY_JOBS.splice(0, GROCERY_JOBS.length);
    const started: string[] = [];
    try {
      GROCERY_JOBS.push(
        { key: 'a', label: 'A', stopFile: '/tmp/a', run: async o => { started.push(`a:${o.dryRun}`); return { productsPushed: 5 }; } },
        { key: 'b', label: 'B', stopFile: '/tmp/b', run: async () => { started.push('b'); throw new Error('boom'); } },
        { key: 'c', label: 'C', stopFile: '/tmp/c', run: async () => { started.push('c'); return null; } },
      );
      const all = await runAllGroceryJobs({ dryRun: false, logger: quiet });
      assert.deepEqual(started.sort(), ['a:false', 'b', 'c']);
      assert.equal(all.totalPushed, 5);
      assert.equal(all.results.b, null);

      started.length = 0;
      await runAllGroceryJobs({ platforms: ['c'], logger: quiet });
      assert.deepEqual(started, ['c']);
      await assert.rejects(runAllGroceryJobs({ platforms: ['zz'], logger: quiet }), /Unknown grocery platform/);
    } finally {
      GROCERY_JOBS.splice(0, GROCERY_JOBS.length, ...saved);
    }
  });

  test('the registry has the built platforms, each with its own stop file', () => {
    const keys = GROCERY_JOBS.map(j => j.key);
    for (const k of ['talabat', 'noon-minutes', 'deliveroo', 'carrefour-now']) assert.ok(keys.includes(k));
    assert.ok(GROCERY_JOBS.every(j => j.stopFile));
  });

  test('CLI and API options', () => {
    assert.deepEqual(parseGroceryArgs(['--push', '--platforms', 'talabat,deliveroo']), { push: true, platforms: ['talabat', 'deliveroo'] });
    assert.deepEqual(parseGroceryArgs([]), { push: false });
    assert.throws(() => parseGroceryArgs(['--bogus']), /Unknown option/);
    const o = parseGroceryAutoOptions({ platforms: 'talabat', intervalHours: 4 });
    assert.deepEqual(o, { options: { intervalHours: 4, platforms: ['talabat'] } });
    const f = parseGroceryAutoOptions({ freshHours: 12, intervalHours: 0 }) as any;
    assert.equal(f.options.freshHours, 12);
    assert.deepEqual(groceryArgsFor(f.options), ['--push', '--fresh-hours', '12']);
    assert.match((parseGroceryAutoOptions({ freshHours: 1000 }) as any).error, /freshHours/);
    assert.equal(parseGroceryArgs(['--push', '--fresh-hours', '24']).freshHours, 24);
    assert.throws(() => parseGroceryArgs(['--fresh-hours', 'x']));
    assert.deepEqual(groceryArgsFor({ platforms: ['talabat'] }), ['--push', '--platforms', 'talabat']);
    assert.deepEqual(groceryArgsFor({}), ['--push']);
    assert.match((parseGroceryAutoOptions({ platforms: ['instashop'] }) as any).error, /Unknown grocery platform/);
  });
});

import { rehostGroceryImages } from '../../src/grocery/db/grocery-push';
import { isTransientDownloadError } from '../../src/utils/s3.util';

describe('grocery images', () => {
  test('known images are reused from S3; new ones are uploaded and remembered; failures dropped', async () => {
    const saved: Array<[string, string]> = [];
    const map = {
      lookup: async (urls: string[]) => new Map(urls.filter(u => u.endsWith('old.jpg')).map(u => [u, 'https://cdn.ours/old.jpg'] as [string, string])),
      save: async (e: Array<[string, string]>) => { saved.push(...e); },
    };
    const uploads: string[] = [];
    const bundles: any[] = [{ productName: 'Milk', images: ['https://cdn.mafrservices.com/old.jpg', 'https://cdn.mafrservices.com/new.jpg', 'https://x/bad.jpg'], retailers: [{ retailerId: 'carrefour-now', imageUrl: 'https://cdn.mafrservices.com/new.jpg' }] }];
    const r = await rehostGroceryImages(bundles, map, async url => {
      uploads.push(url);
      if (url.includes('bad')) throw new Error('Not an image');
      return 'https://cdn.ours/new.jpg';
    });
    assert.deepEqual(uploads.sort(), ['https://cdn.mafrservices.com/new.jpg', 'https://x/bad.jpg']);
    assert.deepEqual(bundles[0].images, ['https://cdn.ours/old.jpg', 'https://cdn.ours/new.jpg']);
    assert.equal(bundles[0].retailers[0].imageUrl, 'https://cdn.ours/new.jpg');
    assert.deepEqual([r.uploaded, r.reused, r.failed], [1, 1, 1]);
    assert.deepEqual(saved, [['https://cdn.mafrservices.com/new.jpg', 'https://cdn.ours/new.jpg']]);
  });

  test('image downloads retry connection drops and CDN errors, not 404s or wrong content', () => {
    assert.equal(isTransientDownloadError({ code: 'ECONNRESET' }), true);
    assert.equal(isTransientDownloadError({ message: 'socket hang up' }), true);
    assert.equal(isTransientDownloadError({ response: { status: 503 } }), true);
    assert.equal(isTransientDownloadError({ response: { status: 404 } }), false);
    assert.equal(isTransientDownloadError(new Error('Not an image (content-type "text/html")')), false);
  });
});

import { createRefreshTracker, groceryFreshHours } from '../../src/grocery/grocery-refresh';
import { collectCarrefourNow } from '../../src/grocery/carrefour-now.collector';

describe('grocery refresh after N hours', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const ago = (h: number) => new Date(now.getTime() - h * 3600 * 1000);

  test('units refreshed within the window are fresh; done() + save() persist; metadata is kept', async () => {
    const writes: any[] = [];
    const col = { find: () => ({ toArray: async () => [] }), bulkWrite: async (ops: any[]) => { writes.push(...ops); } };
    const t = createRefreshTracker('talabat', 168, [
      { _id: 'talabat:store:1', platform: 'talabat', unit: 'store:1', doneAt: ago(10), meta: { aid: '5', branchId: '1', storeUrl: 'u1' } },
      { _id: 'talabat:store:2', platform: 'talabat', unit: 'store:2', doneAt: ago(200) },
    ], col, now);
    assert.equal(t.isFresh('store:1'), true);
    assert.equal(t.isFresh('store:2'), false);
    assert.equal(t.isFresh('store:3'), false);
    assert.equal(t.skipped, 1);
    t.done('store:2');
    t.remember('store:9', { aid: '5', branchId: '9', storeUrl: 'u9' });
    await t.save();
    assert.equal(writes.length, 2);
    assert.ok(writes.find(w => w.updateOne.filter._id === 'talabat:store:2').updateOne.update.$set.doneAt instanceof Date);
    assert.equal(writes.find(w => w.updateOne.filter._id === 'talabat:store:9').updateOne.update.$set.doneAt, undefined);
    assert.deepEqual(t.metaFor('store:').map(x => x.unit).sort(), ['store:1', 'store:9']);
    assert.equal(createRefreshTracker('x', 0, [{ _id: 'x:a', platform: 'x', unit: 'a', doneAt: now }], null, now).isFresh('a'), false); // 0 h = always refresh
  });

  test('default window is a week; env overrides', () => {
    assert.equal(groceryFreshHours({}), 168);
    assert.equal(groceryFreshHours({ GROCERY_FRESH_HOURS: '24' }), 24);
    assert.equal(groceryFreshHours({ GROCERY_FRESH_HOURS: 'abc' }), 168);
  });

  test('Carrefour Now skips fresh categories and marks only fully crawled ones done', async () => {
    const pages: Record<string, string> = {};
    const t = createRefreshTracker('carrefour-now', 168, [{ _id: 'c:cat:FRESH', platform: 'carrefour-now', unit: 'cat:FRESH', doneAt: ago(1) }], null, now, 0); // no retry wait: 'not done' shows as due
    const fetched: string[] = [];
    const r = await collectCarrefourNow({
      categories: [{ code: 'FRESH', subCategory: 'Snacks' } as any, { code: 'EMPTY', subCategory: 'Snacks' } as any],
      fetchHtml: async url => { fetched.push(url); return pages[url] ?? '<html></html>'; },
      refresh: t, requestDelayMs: 0, logger: { log: () => {}, warn: () => {} },
    });
    assert.ok(fetched.every(u => !u.includes('FRESH')), 'fresh category not fetched');
    assert.equal(r.pagesFetched, 1);
    assert.equal(t.isFresh('cat:EMPTY'), false); // an empty first page is not "fully crawled"
  });
});

import { crawlTalabatGrocery } from '../../src/grocery/grocery-crawl';

describe('Talabat Mart: several stores at once', () => {
  test('stores are crawled concurrently and each store is marked refreshed', async () => {
    let inFlight = 0;
    let peak = 0;
    const fetched: string[] = [];
    const tracker = createRefreshTracker('talabat', 168, [], null);
    const areaHtml = 'AREA';
    const fetchHtml = async (url: string) => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise(r => setImmediate(r));
      inFlight--;
      fetched.push(url);
      return url.includes('AREA') ? areaHtml : '<html></html>';
    };
    // Five stores known from an earlier area scan (fresh area → no listing request needed)
    for (let i = 1; i <= 5; i++) tracker.remember(`store:${i}`, { branchId: String(i), storeUrl: `https://www.talabat.com/uae/grocery/${i}/s${i}`, aid: '1' });
    tracker.done('area:1');
    const p = await crawlTalabatGrocery({
      areas: [{ id: '1', slug: 'a', name: 'A' } as any], dryRun: true, fetchHtml, storeConcurrency: 3, refresh: tracker,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(p.storesCrawled, 5);
    assert.ok(peak >= 2 && peak <= 3, `peak ${peak}`);
    for (let i = 1; i <= 5; i++) assert.equal(tracker.isFresh(`store:${i}`), true);
  });
});
