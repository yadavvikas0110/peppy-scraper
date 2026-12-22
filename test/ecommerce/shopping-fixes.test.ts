import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { parseLandmark, parseLandmarkSearch } from '../../src/parsers/landmark.parser';
import { marketplaceIdFor } from '../../src/services/product-identity';
import { ImageRehoster } from '../../src/custom/core/images-s3';
import { rehostBundleImages, type ImageMapStore } from '../../src/services/shopping-images';
import { buildFreshIndex, loadFreshIndex, parsePlatformFreshHours } from '../../src/shopping/shopping-fresh';

const fixture = (f: string) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');

describe('Centrepoint / Home Centre style-colour product codes (footwear, fashion)', () => {
  const listing = (hits: string[]) =>
    `<script id="__NEXT_DATA__">${JSON.stringify({ props: { initialState: { algoliaProductReducer: { data: { hits: hits.map(url => ({ url })) } } } } })}</script>`;

  test('listing keeps the full code (it used to cut 150662-BBKBLACK to 150662, a 410 page)', () => {
    const links = parseLandmarkSearch(
      listing(['/buy-skechers-summits/p/150662-BBKBLACK', '/buy-nike-slide/p/NKCZ7836-001?colour=black', '/buy-cookware/p/167407908']),
      'https://www.centrepointstores.com/ae/en/c/women-shoes',
    );
    assert.deepEqual(links, [
      'https://www.centrepointstores.com/ae/en/buy-skechers-summits/p/150662-BBKBLACK',
      'https://www.centrepointstores.com/ae/en/buy-nike-slide/p/NKCZ7836-001',
      'https://www.centrepointstores.com/ae/en/buy-cookware/p/167407908',
    ]);
  });

  test('plain-anchor fallback keeps the full code too', () => {
    const html = '<a href="/ae/en/buy-aldo-loafers/p/20ELIZIE-INBLACK">x</a><a href="/ae/en/buy-toy/p/169828813?x=1">y</a>';
    assert.deepEqual(parseLandmarkSearch(html, 'https://www.centrepointstores.com/ae/en/c/women-shoes'), [
      'https://www.centrepointstores.com/ae/en/buy-aldo-loafers/p/20ELIZIE-INBLACK',
      'https://www.centrepointstores.com/ae/en/buy-toy/p/169828813',
    ]);
  });

  test('identity uses the whole code', () => {
    assert.equal(marketplaceIdFor('centrepoint', 'https://www.centrepointstores.com/ae/en/buy-x/p/150662-BBKBLACK'), '150662-BBKBLACK');
    assert.equal(marketplaceIdFor('homecentre', 'https://www.homecentre.com/ae/en/buy-y/p/167407908'), '167407908');
  });

  test('a real variant-based shoe page parses (trimmed live page, Nov 2026)', () => {
    const p: any = parseLandmark(fixture('centrepoint-shoe-variant.html'), 'https://www.centrepointstores.com/ae/en/buy-aldo-womens-slipon-eliziein-flat-loafers-20eliziein/p/20ELIZIE-INBLACK');
    assert.match(p.productName, /Aldo Women's Slip-On/);
    assert.equal(p.price, 499);
    assert.equal(p.sku, '20ELIZIE-INBLACK');
    assert.equal(p.brand, 'Aldo');
    assert.equal(p.imageUrls.length, 5);
    assert.ok(p.imageUrls.every((u: string) => u.includes('20ELIZIE-INBLACK')));
  });
});

describe('images already on S3 are not uploaded again', () => {
  const bundle = (imgs: string[]) => ({ productName: 'X', images: imgs, retailers: [{ retailerId: 'amazon', imageUrl: imgs[0] }] }) as any;
  const memoryMap = (seed: Record<string, string> = {}) => {
    const m = new Map(Object.entries(seed));
    const store: ImageMapStore & { m: Map<string, string>; lookups: number } = {
      m, lookups: 0,
      async lookup(urls) { store.lookups++; return new Map(urls.filter(u => m.has(u)).map(u => [u, m.get(u)!])); },
      async save(entries) { for (const [k, v] of entries) m.set(k, v); },
    };
    return store;
  };

  test('known source URLs reuse their S3 copy; new ones are uploaded and remembered', async () => {
    const uploads: string[] = [];
    const rehoster = new ImageRehoster(async url => { uploads.push(url); return `https://cdn.ours/${url.split('/').pop()}`; }, u => u.startsWith('https://cdn.ours/'));
    const map = memoryMap({ 'https://m.media-amazon.com/a.jpg': 'https://cdn.ours/a-old.jpg' });
    const b = bundle(['https://m.media-amazon.com/a.jpg', 'https://m.media-amazon.com/b.jpg']);
    const stats = await rehostBundleImages([b], rehoster, map);
    assert.deepEqual(uploads, ['https://m.media-amazon.com/b.jpg']);
    assert.deepEqual(b.images, ['https://cdn.ours/a-old.jpg', 'https://cdn.ours/b.jpg']);
    assert.equal(b.retailers[0].imageUrl, 'https://cdn.ours/a-old.jpg');
    assert.equal(stats.uploaded, 1);
    assert.equal(stats.known, 2); // gallery + offer image both reused the known copy
    assert.equal(map.m.get('https://m.media-amazon.com/b.jpg'), 'https://cdn.ours/b.jpg');

    // Next pass (new rehoster, same map): nothing is uploaded
    const again = new ImageRehoster(async url => { uploads.push(url); return 'x'; }, u => u.startsWith('https://cdn.ours/'));
    const b2 = bundle(['https://m.media-amazon.com/a.jpg', 'https://m.media-amazon.com/b.jpg']);
    await rehostBundleImages([b2], again, map);
    assert.equal(uploads.length, 1);
    assert.deepEqual(b2.images, ['https://cdn.ours/a-old.jpg', 'https://cdn.ours/b.jpg']);
  });

  test('a broken image map only means uploading as before', async () => {
    const rehoster = new ImageRehoster(async () => 'https://cdn.ours/z.jpg', u => u.startsWith('https://cdn.ours/'));
    const broken: ImageMapStore = { lookup: async () => { throw new Error('db down'); }, save: async () => { throw new Error('db down'); } };
    const b = bundle(['https://img/z.jpg']);
    const stats = await rehostBundleImages([b], rehoster, broken);
    assert.deepEqual(b.images, ['https://cdn.ours/z.jpg']);
    assert.equal(stats.uploaded, 1);
  });
});

describe('per-platform refresh windows', () => {
  test('no per-platform overrides by default (everything weekly); env overrides and validates', () => {
    assert.deepEqual(parsePlatformFreshHours(undefined), {});
    assert.deepEqual(parsePlatformFreshHours('ounass:72, noon:12'), { ounass: 72, noon: 12 });
    assert.throws(() => parsePlatformFreshHours('noon:abc'), /bad entry/);
  });

  test('each offer is judged by its own platform window', async () => {
    const now = new Date('2026-11-30T12:00:00Z');
    const ago = (h: number) => new Date(now.getTime() - h * 3600 * 1000);
    const docs = [{ retailers: [
      { retailerId: 'noon', productUrl: 'https://www.noon.com/uae-en/x/N111111111A/p/', lastSeenAt: ago(100) },
      { retailerId: 'homecentre', productUrl: 'https://www.homecentre.com/ae/en/buy-y/p/167407908', lastSeenAt: ago(100) },
    ] }];
    const col = { find: (filter: any) => ({ toArray: async () => { assert.ok(filter.retailers.$elemMatch.lastSeenAt.$gte <= ago(168)); return docs; } }) };
    const idx = await loadFreshIndex(col, 72, now, { homecentre: 168 });
    assert.equal(idx.isFresh('noon' as any, 'https://www.noon.com/uae-en/x/N111111111A/p/'), false); // 100 h > 72 h: refresh
    assert.equal(idx.isFresh('homecentre' as any, 'https://www.homecentre.com/ae/en/buy-y/p/167407908'), true); // 100 h < 168 h: skip
    assert.equal(buildFreshIndex(docs, ago(200)).size > 0, true);
  });
});

describe('fresh index at scale (heap out of memory, 22 Dec)', () => {
  test('reads products through the cursor in batches and keeps hashed keys only', async () => {
    const { loadFreshIndex, OfferKeySet } = await import('../../src/shopping/shopping-fresh');
    const now = new Date('2026-12-22T12:00:00Z');
    const docs = Array.from({ length: 3 }, (_, i) => ({ retailers: [{ retailerId: 'noon', productUrl: `https://www.noon.com/uae-en/p/N${i}/p/`, lastSeenAt: now }] }));
    let batch = 0;
    let toArrayCalled = false;
    const cursor = {
      batchSize(n: number) { batch = n; return this; },
      toArray: async () => { toArrayCalled = true; return docs; },
      async *[Symbol.asyncIterator]() { for (const d of docs) yield d; },
    };
    const idx = await loadFreshIndex({ find: () => cursor }, 168, now);
    assert.equal(batch, 5000);
    assert.equal(toArrayCalled, false);
    assert.equal(idx.isFresh('noon', 'https://www.noon.com/uae-en/p/N1/p/'), true);
    assert.equal(idx.isFresh('noon', 'https://www.noon.com/uae-en/p/N9/p/'), false);

    const set = new OfferKeySet();
    for (const k of ['a', 'b', 'a', 'c', 'b']) set.add(k);
    set.seal();
    assert.equal(set.size, 3);
    assert.equal(set.has('c'), true);
    assert.equal(set.has('d'), false);
  });
});
