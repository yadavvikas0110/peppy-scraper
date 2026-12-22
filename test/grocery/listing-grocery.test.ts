import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { nextFlightText, jsonValuesOf } from '../../src/grocery/embedded-json';
import { GROCERY_JOBS, LISTING_PLATFORMS } from '../../src/grocery/grocery-all';
import { createRefreshTracker, retryBackoffHours } from '../../src/grocery/grocery-refresh';
import { KIBSONS, parseKibsons } from '../../src/grocery/kibsons.platform';
import { collectListings, listingUnit, runListingJob } from '../../src/grocery/listing-grocery.collector';
import type { ListingItem, ListingPlatform } from '../../src/grocery/listing-grocery.types';
import { LULU, parseLulu } from '../../src/grocery/lulu.platform';
import { parseSpinneysProduct, spinneysGroups, SPINNEYS_SITEMAP, SPINNEYS_SWIFT } from '../../src/grocery/spinneys-swift.platform';
import { ScrapeDoAccountError, ScrapeDoNotFoundError } from '../../src/shared/scrapedo/scrapedo.fetcher';
import { profileForUrl } from '../../src/shared/scrapedo/scrapedo.profiles';

const quiet = { log() {}, warn() {}, error() {} };
const flight = (value: unknown) => `<script>self.__next_f.push([1,${JSON.stringify('5:' + JSON.stringify(value))}])</script>`;

describe('JSON embedded in Next.js pages', () => {
  test('a value split over two pushes, with brackets and quotes inside strings, is read whole', () => {
    const json = JSON.stringify({ products: [{ name: 'Rice "5kg" ]}' }] });
    const half = Math.floor(json.length / 2);
    const html = [json.slice(0, half), json.slice(half)].map(s => `<script>self.__next_f.push([1,${JSON.stringify(s)}])</script>`).join('');
    assert.deepEqual(jsonValuesOf(nextFlightText(html), 'products'), [[{ name: 'Rice "5kg" ]}' }]]);
  });
  test('a cut-off value is ignored', () => assert.deepEqual(jsonValuesOf('"products":[{"a":1}', 'products'), []));
});

describe('Lulu listing', () => {
  const product = (over = {}) => ({
    sku: '676620', name: 'Yaumi  Sliced Bread 550 g', absolute_url: '/yaumi/p/676620/', price: '5.40', retail_price: '6.00', currency_type: 'aed', in_stock: true,
    productimage_set: [{ image: 'https://cdn/a.jpg', status: 'active' }, { image: 'https://cdn/b.jpg', status: 'passive' }], ...over,
  });
  test('reads products, prices, stock and page count', () => {
    const r = parseLulu(flight({ pagination: { num_pages: 12, total_count: 562 }, products: [product(), product({ sku: '2', in_stock: false }), product({ sku: '3', price: '0' })] }));
    assert.deepEqual([r.pageCount, r.total], [12, 562]);
    assert.deepEqual(r.items.map(i => [i.sku, i.title, i.price, i.originalPrice, i.images, i.stockAmount, i.productUrl]), [
      ['676620', 'Yaumi Sliced Bread 550 g', 5.4, 6, ['https://cdn/a.jpg'], 1, 'https://gcc.luluhypermarket.com/en-ae/yaumi/p/676620'],
      ['2', 'Yaumi Sliced Bread 550 g', 5.4, 6, ['https://cdn/a.jpg'], 0, 'https://gcc.luluhypermarket.com/en-ae/yaumi/p/676620'],
    ]);
  });
  test('a page without its list is unreadable, not empty', () => assert.equal(parseLulu('<html>blocked</html>').pageCount, null));
});

describe('Kibsons listing', () => {
  const product = (over = {}) => ({ stockCode: 'ABC1', stockDesc: 'Crimson Grapes', brandDesc: "Bob's", stockShortDetail: '500g', stockRate: 20, stockPromotionRate: 0, stockImgLink: 'https://cdn/k.jpg', ...over });
  test('builds title and link, and uses the promotion price only when it is lower', () => {
    const r = parseKibsons(flight({ initialData: { totalcount: 338, products: [product(), product({ stockCode: 'P', stockPromotionRate: 15 }), product({ stockCode: 'H', stockPromotionRate: 25 }), product({ stockCode: 'X', isInactive: true })] } }), 'fruits/grapes');
    assert.deepEqual([r.pageCount, r.total], [1, 338]);
    assert.deepEqual(r.items.map(i => [i.sku, i.price, i.originalPrice]), [['ABC1', 20, 20], ['P', 15, 20], ['H', 20, 20]]);
    assert.equal(r.items[0].title, "Bob's Crimson Grapes, 500g");
    assert.equal(r.items[0].productUrl, 'https://www.kibsons.com/en/product/fruits/grapes/bobs-crimson-grapes-abc1');
  });
  test('empty and unreadable pages differ', () => {
    assert.equal(parseKibsons(flight({ initialData: { products: [] } }), 'x').pageCount, 0);
    assert.equal(parseKibsons('<html></html>', 'x').pageCount, null);
  });
});

const spinneysPage = (o: { id?: string; price?: string; stock?: string; category?: string } = {}) => {
  const id = o.id ?? '84417';
  const offer = o.price === '' ? 'This product is unavailable at the moment' : `<link itemprop="availability" href="https://schema.org/${o.stock ?? 'InStock'}"/><meta itemprop="price" content="${o.price ?? '26.00'}">`;
  return `<meta property="og:url" content="https://www.spinneys.com/en-ae/catalogue/butter-120g_${id}/"/><meta property="og:title" content="Butter &amp; Salt 120g"/>
    <meta itemprop="description" content="Creamy &amp; rich">${offer}
    <a href="/en-ae/catalogue/category/non-muslim_9/">menu</a><nav class="sp-breadcrumbs"><a href="/en-ae/">Home</a>
    <a href="/en-ae/catalogue/category/${o.category ?? 'food-cupboard/confectionery'}_1/">c</a></nav>
    <div data-product-id="${id}"><div class="product-image-slider"><img data-src="https://cdn/s.jpg"/></div><img class="product-zoom-btn"/></div>`;
};

describe('Spinneys Swift: product pages from the sitemap', () => {
  test('reads a product with the category of its breadcrumb', () => {
    const [i] = parseSpinneysProduct(spinneysPage()).items;
    assert.deepEqual([i.sku, i.title, i.price, i.image, i.subCategory, i.description, i.productUrl],
      ['84417', 'Butter & Salt 120g', 26, 'https://cdn/s.jpg', 'Snacks', 'Creamy & rich', 'https://www.spinneys.com/en-ae/catalogue/butter-120g_84417']);
  });
  test('not on sale, out of stock or a department we leave out: read, but no product', () => {
    for (const p of [{ price: '' }, { stock: 'OutOfStock' }, { category: 'non-muslim/pork' }, { category: 'home-leisure/toys' }]) {
      assert.deepEqual(parseSpinneysProduct(spinneysPage(p)), { items: [], pageCount: 1 });
    }
    assert.equal(parseSpinneysProduct('<html>blocked</html>').pageCount, null);
  });
  test('the sitemap gives recently updated products only, grouped by id', () => {
    const link = (path: string, date: string) => `<url><loc>https://www.spinneys.com/en-ae/${path}/</loc><lastmod>${date}</lastmod></url>`;
    const groups = spinneysGroups([
      link('catalogue/old_399', '2025-01-01'), link('catalogue/a_401', '2026-12-19'), link('catalogue/b_599', '2026-12-10'),
      link('catalogue/c_600', '2026-12-19'), link('recipes/soup', '2026-12-19'), link('catalogue/category/bakery/bread_334', '2026-12-19'),
    ].join(''));
    assert.deepEqual(groups.map(g => [g.slug, g.urls!.map(u => u.match(/(\w+)\/$/)![1])]), [['ids-600', ['c_600']], ['ids-400', ['b_599', 'a_401']]]);
    assert.deepEqual(spinneysGroups('<html></html>'), []);
  });
  test('a dry run reads the sitemap, then every product page', async () => {
    const read: string[] = [];
    const r = await runListingJob({ ...SPINNEYS_SWIFT, lockFile: `${SPINNEYS_SWIFT.lockFile}.test`, stopFile: `${SPINNEYS_SWIFT.stopFile}.test` }, {
      logger: quiet,
      fetchPage: async (url, isUsable) => {
        read.push(url);
        const body = url === SPINNEYS_SITEMAP
          ? ['1', '2', '900'].map(id => `<loc>https://www.spinneys.com/en-ae/catalogue/p_${id}/</loc><lastmod>2026-12-19</lastmod>`).join('')
          : spinneysPage({ id: url.match(/_(\d+)\//)![1] });
        assert.ok(isUsable(body));
        return body;
      },
    });
    assert.equal(read.length, 4);
    assert.deepEqual([r!.requests, r!.itemsSeen, r!.productsPushed, r!.warnings.length], [3, 3, 0, 0]);
  });
});

describe('the shared collector', () => {
  const item = (sku: string): ListingItem => ({ sku, title: sku, price: 1, images: ['https://cdn/x.jpg'], stockAmount: 1, productUrl: `https://s/${sku}` });
  // a page body is "<pageCount>:<sku>,<sku>"
  const shop: ListingPlatform = {
    key: 'lulu', retailerName: 'Shop', envPrefix: 'TESTSHOP', concurrency: 2, categoriesPerSave: 1, lockFile: 'x', stopFile: 'y',
    categories: [{ slug: 'a', subCategory: 'Snacks' }, { slug: 'b', subCategory: 'Bakery' }],
    pageUrl: (slug, page) => `${slug}${page}`,
    parse: body => ({ pageCount: Number(body.split(':')[0]), items: body.split(':')[1].split(',').filter(Boolean).map(item) }),
  };
  const tracker = () => createRefreshTracker('lulu', 168, [], null);

  test('reads every page and keeps a product listed twice once', async () => {
    const bodies: Record<string, string> = { a1: '2:p1,p2', a2: '2:p3', b1: '1:p2,p4' };
    const t = tracker();
    const r = await collectListings(shop, { fetchPage: async u => bodies[u], refresh: t, logger: quiet });
    assert.deepEqual(r.bundles.map(b => [b.name, b.subCategory]), [['p1', 'Snacks'], ['p2', 'Snacks'], ['p3', 'Snacks'], ['p4', 'Bakery']]);
    assert.ok(t.isFresh(listingUnit('a')) && t.isFresh(listingUnit('b')));
    const again = await collectListings(shop, { fetchPage: async () => assert.fail('must not fetch'), refresh: t, logger: quiet });
    assert.equal(again.requests, 0);
  });

  test('a failed page keeps the products read and waits for its retry; a removed category is finished', async () => {
    const fetchPage = async (u: string) => { if (u === 'a2') throw new Error('502'); if (u === 'b1') throw new ScrapeDoNotFoundError('gone'); return '2:p1'; };
    const t = tracker();
    const r = await collectListings(shop, { fetchPage, refresh: t, logger: quiet });
    assert.equal(r.bundles.length, 1);
    assert.equal(t.isFresh(listingUnit('a')), true, 'failed: waits GROCERY_RETRY_HOURS, so it cannot start a new pass');
    assert.equal(t.isFresh(listingUnit('b')), true);
    const noWait = createRefreshTracker('lulu', 168, [], null, new Date(), 0);
    await collectListings(shop, { fetchPage, refresh: noWait, logger: quiet });
    assert.equal(noWait.isFresh(listingUnit('a')), false, 'GROCERY_RETRY_HOURS=0: due again at once');
  });

  test('stops at the request cap and on an account problem', async () => {
    const t = tracker();
    const capped = await collectListings(shop, { max: 1, fetchPage: async () => '3:p1', refresh: t, logger: quiet });
    assert.equal(capped.requests, 1);
    assert.equal(t.isFresh(listingUnit('a')) || t.isFresh(listingUnit('b')), false);
    const broke = await collectListings({ ...shop, concurrency: 1 }, { fetchPage: async () => { throw new ScrapeDoAccountError('no credits'); }, logger: quiet });
    assert.deepEqual([broke.requests, broke.fatal], [1, 'no credits']);
  });
});

describe('retry wait after a failure', () => {
  const H = 3600 * 1000;
  const at = (ms: number) => new Date(Date.UTC(2026, 11, 22) + ms);
  test('backoff doubles per failure in a row and never passes the refresh window', () => {
    assert.deepEqual([0, 1, 2, 3, 6].map(f => retryBackoffHours(f, 6, 96)), [0, 6, 12, 24, 96]);
    assert.equal(retryBackoffHours(2, 0, 96), 0);
    assert.equal(retryBackoffHours(3, 6, Infinity), 24);
  });
  test('a failed unit is skipped until its wait is over; a finish clears the failures', () => {
    const doc = (failures: number, failedAgoH: number, doneAgoH?: number) => ({
      _id: 'x:u', platform: 'x', unit: 'u', failures, failedAt: at(-failedAgoH * H), ...(doneAgoH !== undefined ? { doneAt: at(-doneAgoH * H) } : {}),
    });
    const fresh = (d: any) => createRefreshTracker('x', 96, [d], null, at(0), 6).isFresh('u');
    assert.equal(fresh(doc(1, 5)), true);
    assert.equal(fresh(doc(1, 7)), false);
    assert.equal(fresh(doc(2, 11)), true);
    assert.equal(fresh(doc(2, 13)), false);
    assert.equal(fresh(doc(3, 5, 200)), true, 'old finish does not cancel a newer failure');
    assert.equal(fresh(doc(3, 5, 1)), true, 'finished after the failure: fresh because it was just finished');
    assert.equal(fresh(doc(3, 120, 110)), false, 'finish after failure, both outside windows: due');
  });
  test('failures count in a row and saving writes them', async () => {
    const ops: any[] = [];
    const col = { find: () => ({ toArray: async () => [] }), bulkWrite: async (o: any[]) => { ops.push(...o); } };
    const t = createRefreshTracker('x', 96, [], col, new Date(), 6);
    t.failed('u'); t.failed('u');
    await t.save();
    assert.equal(ops[0].updateOne.update.$set.failures, 2);
    t.done('u'); t.failed('u');
    await t.save();
    assert.equal(ops[1].updateOne.update.$set.failures, 1);
  });
  test('Kibsons no longer lists the unreadable flowers-shop', () => {
    assert.equal(KIBSONS.categories.some(c => c.slug.endsWith('flowers-shop')), false);
  });
});

describe('registry', () => {
  test('the three shops start with the other grocery platforms, each with its own lock and stop file', () => {
    for (const p of LISTING_PLATFORMS) assert.equal(GROCERY_JOBS.filter(j => j.key === p.key && j.stopFile === p.stopFile).length, 1);
    assert.equal(new Set(LISTING_PLATFORMS.flatMap(p => [p.lockFile, p.stopFile])).size, LISTING_PLATFORMS.length * 2);
  });
  test('no category is listed twice and every shop has a Scrape.do profile', () => {
    for (const p of [LULU, KIBSONS]) assert.equal(new Set(p.categories.map(c => c.slug)).size, p.categories.length);
    for (const p of LISTING_PLATFORMS) assert.ok(profileForUrl(p.pageUrl('x', 1)), p.key);
  });
});
