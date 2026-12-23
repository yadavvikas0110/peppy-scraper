import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { fixDeliverooUrl, fixGroceryLinks, fixCareemQuikUrl, LINK_RULES } from '../../src/grocery/fix-grocery-links.cli';
import { itemToBundle } from '../../src/grocery/talabat-grocery.collector';
import { classifyPage } from '../../src/observability/link-check.cli';

const BAD = 'https://www.careem.com/en-ae/quik/pdp/lipton-zero-strawberry-ice-dream-ice-tea-can-320-ml-x-6-pcs/98000010723/lipton-zero-strawberry-ice-dream-ice-tea-can-320-ml-x-6-pcs';
const GOOD = 'https://www.careem.com/en-ae/quik/pdp/lipton-zero-strawberry-ice-dream-ice-tea-can-320-ml-x-6-pcs/98000010723';

describe('Careem Quik link repair', () => {
  test('drops the slug after the product id; leaves right links and other sites alone', () => {
    assert.equal(fixCareemQuikUrl(BAD), GOOD);
    assert.equal(fixCareemQuikUrl(`${BAD}/`), GOOD);
    assert.equal(fixCareemQuikUrl('https://www.careem.com/en-ae/quik/pdp/grapes-white/ELMB2B47529/grapes-white'), 'https://www.careem.com/en-ae/quik/pdp/grapes-white/ELMB2B47529');
    assert.equal(fixCareemQuikUrl(GOOD), null);
    assert.equal(fixCareemQuikUrl(`${GOOD}/`), null);
    assert.equal(fixCareemQuikUrl('https://www.amazon.ae/dp/B0C4BGFQ1Q'), null);
  });

  test('dry run writes nothing; apply rewrites productUrl and canonicalUrl of the Careem offer only, guarded on the old link', async () => {
    const docs = [{ _id: 1, retailers: [{ retailerId: 'careem-quik', productUrl: BAD }, { retailerId: 'lulu', productUrl: 'https://gcc.luluhypermarket.com/en-ae/x/p/1' }] }];
    const writes: any[] = [];
    const col = {
      find: () => ({ async *[Symbol.asyncIterator]() { for (const d of docs) yield d; } }),
      bulkWrite: async (ops: any[]) => { writes.push(...ops); return { modifiedCount: ops.length }; },
    };
    const careem = LINK_RULES.find(r => r.key === 'careem-quik')!;
    const dry = await fixGroceryLinks(col, careem, { apply: false, log: { log() {} } });
    assert.deepEqual([dry.toFix, dry.fixed, writes.length], [1, 0, 0]);
    const done = await fixGroceryLinks(col, careem, { apply: true, log: { log() {} } });
    assert.equal(done.fixed, 1);
    const op = writes[0].updateOne;
    assert.equal(op.filter.retailers.$elemMatch.productUrl, BAD);
    assert.equal(op.update.$set['retailers.$[o].productUrl'], GOOD);
    assert.equal(op.update.$set['retailers.$[o].canonicalUrl'], 'https://careem.com/en-ae/quik/pdp/lipton-zero-strawberry-ice-dream-ice-tea-can-320-ml-x-6-pcs/98000010723');
    assert.deepEqual(op.arrayFilters, [{ 'o.retailerId': 'careem-quik', 'o.productUrl': BAD }]);
  });
});

describe('Deliveroo grocery links', () => {
  const STORE = 'https://deliveroo.ae/en/menu/Dubai/al-barsha-3/al-rifai-barsha-mall?day=today&geohash=thrqb5bcgsvr&time=ASAP';
  const ITEM = 'https://deliveroo.ae/en/menu/Dubai/al-barsha-3/al-rifai-barsha-mall/2575417984?day=today&geohash=thrqb5bcgsvr&time=ASAP';

  test('repair: the item id is dropped, the query kept; store links are left alone', () => {
    assert.equal(fixDeliverooUrl(ITEM), STORE);
    assert.equal(fixDeliverooUrl(STORE), null);
    assert.equal(fixDeliverooUrl('https://deliveroo.ae/en/menu/Dubai/al-barsha-3/al-rifai-barsha-mall/2575417984'), 'https://deliveroo.ae/en/menu/Dubai/al-barsha-3/al-rifai-barsha-mall');
  });

  test('repair keeps the per-item identity: canonicalUrl is set from the old link when it was missing', async () => {
    const docs = [{ _id: 1, retailers: [{ retailerId: 'deliveroo-al-rifai', productUrl: ITEM }] }];
    const writes: any[] = [];
    const col = { find: () => ({ async *[Symbol.asyncIterator]() { for (const d of docs) yield d; } }), bulkWrite: async (ops: any[]) => { writes.push(...ops); return { modifiedCount: ops.length }; } };
    await fixGroceryLinks(col, LINK_RULES.find(r => r.key === 'deliveroo')!, { apply: true, log: { log() {} } });
    const set = writes[0].updateOne.update.$set;
    assert.equal(set['retailers.$[o].productUrl'], STORE);
    assert.equal(set['retailers.$[o].canonicalUrl'], 'https://deliveroo.ae/en/menu/dubai/al-barsha-3/al-rifai-barsha-mall/2575417984');
  });

  test('new scrapes: the store menu is the link, the per-item URL stays the identity; no SKU → per-item link', () => {
    const item = { sku: '2575417984', slug: '', title: 'Milk 1 L', price: 5, images: ['https://x/a.jpg'], stockAmount: null } as any;
    const ctx = { subCategory: 'Groceries', tags: [], retailerId: 'deliveroo-al-rifai', retailerName: 'Al Rifai', sourceUrl: STORE, linkUrl: STORE, observedAt: '2026-12-23T00:00:00.000Z' };
    const offer = itemToBundle(item, ctx)!.retailers[0];
    assert.equal(offer.productUrl, STORE);
    assert.equal(offer.canonicalUrl, 'https://deliveroo.ae/en/menu/dubai/al-barsha-3/al-rifai-barsha-mall/2575417984');
    const noSku = itemToBundle({ ...item, sku: null, slug: 'milk-1-l' }, ctx)!.retailers[0];
    assert.notEqual(noSku.productUrl, STORE, 'without a SKU the link must stay unique per item');
  });
});

describe('link check verdicts', () => {
  test('ok, soft 404 from the title/heading, and redirects to a shorter page', () => {
    const page = (title: string, h1 = '') => `<html><head><title>${title}</title></head><body><h1>${h1}</h1><script>var e=404</script></body></html>`;
    assert.equal(classifyPage(GOOD, GOOD, page('Lipton Zero | Careem Quik', 'Lipton Zero')).verdict, 'ok', 'a 404 inside a script is not a verdict');
    assert.equal(classifyPage(BAD, BAD, page('This product isn&#39;t available')).verdict, 'soft-404');
    assert.equal(classifyPage(GOOD, GOOD, page('Careem', 'Page not found')).verdict, 'soft-404');
    assert.equal(classifyPage('https://www.noon.com/uae-en/kettle/N1/p/', 'https://www.noon.com/uae-en/', page('noon')).verdict, 'redirected');
    assert.equal(classifyPage('https://www.noon.com/uae-en/kettle/N1/p', 'https://www.noon.com/uae-en/kettle/N1/p/', page('Kettle')).verdict, 'ok', 'trailing slash only');
  });
});

describe('Talabat link repair', () => {
  test('category page + slug, and store/s/<sku>, become the product page; product pages are left alone', async () => {
    const { fixTalabatUrl } = await import('../../src/grocery/fix-grocery-links.cli');
    const bad = 'https://www.talabat.com/uae/grocery/798724/atlantics-mini-mart-jumeirah-village-circle-jvc/personal-care/skin-body-care/dettol-fresh-citrus-orange-blossom-scent-liquid-handwash-pump-200ml?aid=1176&page=2';
    const good = 'https://www.talabat.com/uae/grocery/798724/atlantics-mini-mart-jumeirah-village-circle-jvc/product/dettol-fresh-citrus-orange-blossom-scent-liquid-handwash-pump-200ml/s/914001?aid=1176';
    assert.equal(fixTalabatUrl(bad, { externalId: '914001' }), good);
    assert.equal(fixTalabatUrl(good, { externalId: '914001' }), null);
    assert.equal(
      fixTalabatUrl('https://www.talabat.com/uae/grocery/683794/casinetto/snacks-candy/crackers?aid=1176', { externalId: 'BARD030' }, { name: 'Bardi Crackers, 200g' }),
      'https://www.talabat.com/uae/grocery/683794/casinetto/product/bardi-crackers-200g/s/BARD030?aid=1176',
    );
    assert.equal(fixTalabatUrl(bad, { externalId: null }), null); // no SKU: nothing to build from
  });
});
