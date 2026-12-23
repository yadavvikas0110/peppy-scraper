import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { AMAZON_NOW, AMAZON_NOW_KEYWORDS, amazonNowSearchUrl, parseAmazonNow } from '../../src/grocery/amazon-now.platform';
import { CAREEM_QUIK, CAREEM_QUIK_CATEGORIES, isGtin, parseCareemQuik, parseCareemQuikCategories } from '../../src/grocery/careem-quik.platform';
import { collectListings, pacedFetch } from '../../src/grocery/listing-grocery.collector';
import { GROCERY_JOB_KEYS } from '../../src/grocery/grocery-all';
import type { ListingPlatform } from '../../src/grocery/listing-grocery.types';
import { itemUrl } from '../../src/grocery/talabat-grocery.collector';

// Live responses of 22 Dec 2026, trimmed (Amazon: 4 of 12 products; Careem: the product list and pager only)
const fx = (f: string) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const AMAZON_MILK = fx('amazon-now/search-milk.json');
const QUIK_FRUITS_P2 = fx('careem-quik/fruits-page2.html');
const QUIK_HOME = fx('careem-quik/home-links.html');

describe('Amazon Now (amazon.ae/tez JSON search)', () => {
  test('reads products: name with pack size, buying price, list price, rating, images', () => {
    const page = parseAmazonNow(AMAZON_MILK);
    assert.equal(page.items.length, 4);
    assert.equal(page.hasNext, true);
    assert.equal(page.total, 498);
    const [hayatna, rawabi] = page.items;
    assert.equal(hayatna.sku, 'B0C4BGFQ1Q');
    assert.equal(hayatna.title, 'Hayatna Fresh Milk 2 Litres');
    assert.equal(hayatna.price, 11.5); // `price` is null in search results; buyingPrice is what the shop charges
    assert.equal(hayatna.originalPrice, 13.4);
    assert.equal(hayatna.rating, 4.4);
    assert.equal(hayatna.reviewCount, 270);
    assert.equal(hayatna.productUrl, 'https://www.amazon.ae/dp/B0C4BGFQ1Q');
    assert.ok(hayatna.images[0].startsWith('https://m.media-amazon.com/images/I/'));
    assert.equal(hayatna.stockAmount, null); // UNDELIVERABLE without an address is not "out of stock"
    assert.equal(rawabi.originalPrice, rawabi.price); // no list price: no discount
  });

  test('last page, broken bodies', () => {
    const last = JSON.parse(AMAZON_MILK);
    last.data.searchResponse.metadata.hasMoreResults = false;
    assert.equal(parseAmazonNow(JSON.stringify(last)).hasNext, false);
    assert.equal(parseAmazonNow('<html>robot check</html>').pageCount, null);
    assert.equal(parseAmazonNow('{"data":{}}').pageCount, null);
  });

  test('search URL: offset is page − 1; keywords are unique', () => {
    assert.equal(amazonNowSearchUrl('plant based milk', 3),
      'https://www.amazon.ae/tez/browse/searchByKeyword?keyword=plant%20based%20milk&brandId=sAuWWBROaG&offset=2&spellCorrectionDisabled=false&searchSource=search');
    const slugs = AMAZON_NOW_KEYWORDS.map(k => k.slug);
    assert.equal(new Set(slugs).size, slugs.length);
    assert.ok(slugs.length >= 100);
  });
});

describe('Careem Quik (careem.com/en-ae/quik)', () => {
  test('reads a category page: 20 products with size, price, was-price, picture and next link', () => {
    const page = parseCareemQuik(QUIK_FRUITS_P2);
    assert.equal(page.items.length, 20);
    assert.equal(page.hasNext, true);
    const plum = page.items[0];
    assert.equal(plum.title, 'Plum Red 500 g');
    assert.equal(plum.sku, '407986');
    assert.equal(plum.price, 9.1);
    assert.equal(plum.originalPrice, 10.2);
    assert.equal(plum.productUrl, 'https://www.careem.com/en-ae/quik/pdp/plum-red-500-g/407986/');
    assert.ok(plum.image?.startsWith('https://careem-catalog-media.media.careem.com/'));
    assert.equal(plum.barcode, undefined); // Careem's own id
    const arils = page.items.find(i => i.title.startsWith('Fit Fresh Pomegranate'))!;
    assert.equal(arils.barcode, '6291106840773'); // packaged goods: the id is the barcode
    const card = (id: string) => `<li><article aria-label="Grapes White Seedless" class="x"><img src="https://careem-catalog-media.media.careem.com/c/a.png"><h3><a href="/en-ae/quik/pdp/grapes-white-seedless-500-g/${id}/">Grapes</a></h3><p class="t">500 g</p><span>⃎ 14.50</span></article></li>`;
    assert.equal(parseCareemQuik(`"Grocery Delivery"${card('ELMB2B47529')}`).items[0]?.sku, 'ELMB2B47529'); // letter ids
    assert.equal(parseCareemQuik(`"Grocery Delivery"${card('ELMB2B47529').replace(/<a href="[^"]*">/, '<a>')}`).items.length, 0); // multi-buy card: no own page
    const pineapple = page.items.find(i => i.title.startsWith('Pineapple'))!;
    assert.equal(pineapple.originalPrice, pineapple.price);
  });

  test('categories from the home page, Salik and charity T-shirts left out', () => {
    const cats = parseCareemQuikCategories(QUIK_HOME);
    assert.ok(cats.length >= 35);
    assert.ok(cats.some(c => c.slug === 'fruits' && c.subCategory === 'Fruits & Vegetables'));
    assert.ok(!cats.some(c => c.slug === 'salik' || c.slug === 'tees-for-good'));
    assert.ok(CAREEM_QUIK_CATEGORIES.length >= 35);
  });

  test('an error page is not a product list; GTIN check digit', () => {
    assert.equal(parseCareemQuik('<html><title>Something went wrong</title></html>').pageCount, null);
    assert.equal(isGtin('6291106840773'), true);
    assert.equal(isGtin('6291106840774'), false);
    assert.equal(isGtin('12345678'), false);
  });

  test('robots.txt Crawl-delay: 5 s between requests, one at a time', () => {
    assert.equal(CAREEM_QUIK.minIntervalMs, 5000);
    assert.equal(CAREEM_QUIK.concurrency, 1);
    assert.equal(CAREEM_QUIK.pageUrl('fruits', 1), 'https://www.careem.com/en-ae/quik/cat/fruits/');
    assert.equal(CAREEM_QUIK.pageUrl('fruits', 2), 'https://www.careem.com/en-ae/quik/cat/fruits/?page=2');
  });
});

describe('stored product link', () => {
  test('a product page URL ending with its id is kept: Careem Quik /pdp/<slug>/<id>/ (anything after the id is a 404)', () => {
    const plum = parseCareemQuik(QUIK_FRUITS_P2).items[0];
    assert.equal(itemUrl(plum.productUrl!, plum as any), 'https://www.careem.com/en-ae/quik/pdp/plum-red-500-g/407986');
    const amazon = { sku: 'B0C4BGFQ1Q', slug: 'B0C4BGFQ1Q' };
    assert.equal(itemUrl('https://www.amazon.ae/dp/B0C4BGFQ1Q', amazon as any), 'https://www.amazon.ae/dp/B0C4BGFQ1Q');
    // Talabat: the item's own product page (/product/<slug>/s/<sku>), never the category page + slug (a 404)
    assert.equal(
      itemUrl('https://www.talabat.com/uae/grocery/798724/atlantics-mini-mart/personal-care/skin-body-care?aid=1176&page=2', { sku: '909946', slug: 'dettol-handwash-200ml' } as any),
      'https://www.talabat.com/uae/grocery/798724/atlantics-mini-mart/product/dettol-handwash-200ml/s/909946?aid=1176',
    );
  });
});

describe('listing collector: follow "next", pacing', () => {
  test('reads pages while the page says there is a next one; bundles keep the rating', async () => {
    const body = (hasMore: boolean, asin: string) => {
      const j = JSON.parse(AMAZON_MILK);
      j.data.searchResponse.metadata.hasMoreResults = hasMore;
      j.data.searchResponse.products = [{ ...j.data.searchResponse.products[0], asin }];
      return JSON.stringify(j);
    };
    const asked: string[] = [];
    const pages = [body(true, 'B000000001'), body(true, 'B000000002'), body(false, 'B000000003')];
    const r = await collectListings(AMAZON_NOW, {
      categories: [{ slug: 'milk', subCategory: 'Dairy & Eggs' }],
      fetchPage: async url => { asked.push(url); return pages[asked.length - 1]; },
      logger: { log() {}, warn() {} },
    });
    assert.equal(asked.length, 3);
    assert.match(asked[2], /offset=2/);
    assert.equal(r.bundles.length, 3);
    const b = r.bundles[0];
    assert.equal(b.retailers[0].retailerId, 'amazon-now');
    assert.equal(b.rating, 4.4);
    assert.equal(b.reviewCount, 270);
    assert.equal(b.retailers[0].ratings, 4.4);
    assert.equal(b.subCategory, 'Dairy & Eggs');
  });

  test('stops once every result the shop counts is read, even when it says there is more', async () => {
    const j = JSON.parse(AMAZON_MILK);
    j.data.searchResponse.metadata.totalResultsFound = 4; // the 4 products of the fixture, hasMoreResults still true
    let n = 0;
    const r = await collectListings(AMAZON_NOW, {
      categories: [{ slug: 'citrus', subCategory: 'Fruits & Vegetables' }],
      fetchPage: async () => { n++; return JSON.stringify(j); },
      logger: { log() {}, warn() {} },
    });
    assert.equal(n, 1);
    assert.equal(r.bundles.length, 4);
  });

  test('stops at the page limit', async () => {
    const shop: ListingPlatform = { ...CAREEM_QUIK, key: 'quik-cap-test', minIntervalMs: 0, followNext: 2 };
    let n = 0;
    const r = await collectListings(shop, {
      categories: [{ slug: 'fruits', subCategory: 'Fruits & Vegetables' }],
      fetchPage: async () => { n++; return QUIK_FRUITS_P2; },
      logger: { log() {}, warn() {} },
    });
    assert.equal(n, 2);
    assert.equal(r.bundles.length, 20); // the same page twice: products kept once
    assert.ok(r.warnings.some(w => /2-page limit/.test(w)));
  });

  test('pacedFetch starts requests at least the gap apart', async () => {
    const waits: number[] = [];
    const fetch = pacedFetch({ key: 'pace-test', minIntervalMs: 5000 }, async u => u, async ms => { waits.push(ms); });
    await Promise.all([fetch('a', () => true), fetch('b', () => true), fetch('c', () => true)]);
    assert.equal(waits.length, 2); // the first goes at once; each later one waits for its slot
    assert.ok(waits.every(w => w > 4000 && w <= 5000));
  });

  test('both are grocery jobs', () => {
    const keys = GROCERY_JOB_KEYS();
    assert.ok(keys.includes('amazon-now'));
    assert.ok(keys.includes('careem-quik'));
  });
});
