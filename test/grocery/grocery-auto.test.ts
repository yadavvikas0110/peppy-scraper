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
