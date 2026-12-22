import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNoonMinutes } from '../../src/grocery/noon-minutes.parser';
import { collectNoonMinutes, noonUnit } from '../../src/grocery/noon-minutes.collector';
import { NOON_FULL_CATEGORIES } from '../../src/grocery/noon-minutes.config';
import { collectCarrefourNow } from '../../src/grocery/carrefour-now.collector';
import { CARREFOUR_NOW_CATEGORIES } from '../../src/grocery/carrefour-now.config';
import { collectDeliverooGrocery, deliverooUnit, ensureEnglish } from '../../src/grocery/deliveroo-grocery.collector';
import { DELIVEROO_PARTNER_STORES, resolveDeliverooStores } from '../../src/grocery/deliveroo-grocery.config';
import { createRefreshTracker } from '../../src/grocery/grocery-refresh';

const quiet = { log() {}, warn() {} };

const noonProduct = (sku: string, extra = '') =>
  `$R[1]={type:"instantPLPItem",data:$R[2]={type:"product",product:$R[3]={brand:"Pringles",childItemsDetails:$R[9]=[$R[8]={sku:"CHILD",title:"x"}],` +
  `isBuyable:!0,media:$R[4]=[$R[5]={path:"https://f.nooncdn.com/p/${sku}.jpg?width=400",type:"image"}],offerPrice:11.05,price:19.1,sizeInfo:"165g",sku:"${sku}",strikedPrice:19.1,title:"Hot \\x26 Spicy, {Chips}"${extra}}}}`;
const noonPage = (pages: number, ...skus: string[]) => `<script>nbHits:9,nbPages:${pages},results:[${skus.map(s => noonProduct(s)).join(',')}]</script>`;

describe('noon Minutes: every page, from the data embedded in the page', () => {
  test('reads brand, title, size, prices and image; nested products are not mistaken for the product', () => {
    const r = parseNoonMinutes(noonPage(6, 'Z1-1'), 'x');
    assert.equal(r.pageCount, 6);
    assert.deepEqual(r.items.map(i => [i.sku, i.title, i.price, i.originalPrice, i.image, i.stockAmount]), [
      ['Z1-1', 'Pringles Hot & Spicy, {Chips}, 165g', 11.05, 19.1, 'https://f.nooncdn.com/p/Z1-1.jpg?width=320', 1],
    ]);
  });

  test('all pages are read; a category with a failed page is not marked done', async () => {
    const t = createRefreshTracker('noon-minutes', 168, [{ _id: 'n:cat:a', platform: 'noon-minutes', unit: 'cat:a', doneAt: new Date() }], null, new Date(), 0); // no retry wait: 'not done' shows as due
    const r = await collectNoonMinutes({
      categories: [{ slug: 'a', subCategory: 'Snacks' }, { slug: 'b', subCategory: 'Snacks' }],
      fetchHtml: async url => {
        const slug = /=(\w)&rows/.exec(url)![1];
        const page = /page=(\d)/.exec(url)?.[1] ?? '1';
        if (slug === 'b' && page === '2') throw new Error('502');
        return noonPage(3, `${slug}${page}`);
      },
      refresh: t, logger: quiet,
    });
    assert.equal(r.bundles.length, 5); // 'a' was finished under the old one-page state and is still read
    assert.equal(t.isFresh(noonUnit('a')), true);
    assert.equal(t.isFresh(noonUnit('b')), false);
  });

  test('no category is listed twice', () => {
    assert.equal(new Set(NOON_FULL_CATEGORIES.map(c => c.slug)).size, NOON_FULL_CATEGORIES.length);
  });
});

describe('Deliveroo: aisles and partner stores', () => {
  const page = (ids: number[], categories: string[]) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { initialState: { menuPage: { menu: { metas: { root: {
    restaurant: { id: 1, name: 'S' }, categories: categories.map(id => ({ id })),
    items: ids.map(id => ({ id, name: `Item ${id}`, price: { fractional: 500 }, image: { url: `https://x/${id}.jpg` } })),
  } } } } } } })}</script>`;
  const store = DELIVEROO_PARTNER_STORES[0];
  const run = (fail: boolean, refresh: any) => collectDeliverooGrocery([store], {
    refresh, logger: quiet,
    fetchHtml: async url => {
      const aisle = new URL(url).searchParams.get('category_id');
      if (!aisle) return page([1], ['#AISLE-OFFERS', '#AISLE-a', '#AISLE-b']);
      if (fail && aisle === '#AISLE-b') throw new Error('502');
      return page(aisle === '#AISLE-a' ? [1, 2] : [3], []);
    },
  });

  test('every aisle is read once, offers carry the store name and the store URL', async () => {
    const t = createRefreshTracker('deliveroo', 168, [], null);
    const r = await run(false, t);
    assert.equal(r.requests, 3);
    assert.deepEqual(r.bundles.map(b => b.name), ['Item 1', 'Item 2', 'Item 3']);
    assert.equal(r.bundles[0].retailers[0].retailerId, store.retailerId);
    assert.ok(r.bundles.every(b => !b.retailers[0].productUrl!.includes('category_id')));
    assert.equal(t.isFresh(deliverooUnit(ensureEnglish(store.url))), true);
  });

  test('a store with a failed aisle keeps its products but is not done: read again after its retry wait', async () => {
    const t = createRefreshTracker('deliveroo', 168, [], null, new Date(), 0);
    assert.equal((await run(true, t)).bundles.length, 2);
    assert.equal(t.isFresh(deliverooUnit(ensureEnglish(store.url))), false);
    const waiting = createRefreshTracker('deliveroo', 168, [], null, new Date(), 6);
    await run(true, waiting);
    assert.equal(waiting.isFresh(deliverooUnit(ensureEnglish(store.url))), true, 'within GROCERY_RETRY_HOURS: no new pass for it');
  });

  test('aisles are also found from the category links of the page, which can be the only source', async () => {
    const link = (id: string) => `<a href="/en/menu/Dubai/x/y/?day=today&amp;category_id=${encodeURIComponent(id)}&amp;source=top_level">x</a>`;
    const r = await collectDeliverooGrocery([store], {
      logger: quiet,
      fetchHtml: async url => {
        const aisle = new URL(url).searchParams.get('category_id');
        return aisle ? page([aisle === '#AISLE-a' ? 1 : 2], []) : page([], ['#AISLE-a']) + link('#AISLE-a') + link('986') + link('#AISLE-OFFERS');
      },
    });
    assert.equal(r.requests, 3);
    assert.deepEqual(r.bundles.map(b => b.name).sort(), ['Item 1', 'Item 2']);
  });

  test('default stores: HOP and partners; no store twice, one name per retailer', () => {
    assert.equal(resolveDeliverooStores({}).length, 3 + DELIVEROO_PARTNER_STORES.length);
    assert.equal(new Set(DELIVEROO_PARTNER_STORES.map(s => s.url)).size, DELIVEROO_PARTNER_STORES.length);
    const ids = new Set(DELIVEROO_PARTNER_STORES.map(s => s.retailerId));
    assert.equal(new Set(DELIVEROO_PARTNER_STORES.map(s => `${s.retailerId} ${s.retailerName}`)).size, ids.size);
  });
});

describe('Carrefour Now: end of a long listing and marketplace products', () => {
  const card = (id: string, ship: string) => `{"uid":"master-product-card","componentDTO":{"additionalAttributes":{"productId":"${id}","productName":"P ${id}","sellingPrice":5,"currency":"AED","imageUrl":"https://x/${id}.jpg","shippingIndicator":"${ship}"}}}`;
  const listing = (cards: string, total?: number) => `${total ? `"pagination":{"pageSize":60,"totalPages":${total},"currentPage":0}` : ''}${cards}`;

  test('recommendations past the last page are ignored; ownOnly drops marketplace products', async () => {
    const r = await collectCarrefourNow({
      categories: [{ code: 'NF1', subCategory: 'Household', ownOnly: true }], requestDelayMs: 0, logger: quiet,
      fetchHtml: async url => url.includes('currentPage=0&') ? listing(card('1', 'SLOTTED') + card('2', 'DEFAULT') + card('3', 'QMKP'), 5) : listing(card('99', 'SLOTTED')),
    });
    assert.equal(r.pagesFetched, 2);
    assert.deepEqual(r.bundles.map(b => b.retailers[0].externalId), ['1']);
  });

  test('no category is listed twice', () => {
    assert.equal(new Set(CARREFOUR_NOW_CATEGORIES.map(c => c.code)).size, CARREFOUR_NOW_CATEGORIES.length);
  });
});
