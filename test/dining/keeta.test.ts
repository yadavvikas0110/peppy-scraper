/// <reference types="node" />
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { candidatesFromKeetaListing } from '../../src/dining/platforms/keeta/keeta.discover';
import {
  detectKeetaLocale,
  extractKeetaInitialProps,
  hasNextKeetaListingPage,
  isKeetaListingUrl,
  isUsableKeetaListingPage,
  keetaAppShopLink,
  keetaListingPageUrl,
  keetaShopRef,
  normalizeKeetaImageUrl,
  parseKeetaCities,
  parseKeetaListing,
  parseKeetaNumbers,
  readKeetaListingUrl,
  toKeetaLocaleUrl,
} from '../../src/dining/platforms/keeta/keeta.listing';

// Real pages captured through Scrape.do on 2026-11-27 (geoCode=ae, plain request, 1 credit each); trace ids redacted.
const FIXTURES = join(__dirname, 'fixtures', 'keeta');
const read = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');
const EN_P1 = read('dubai-en-p1.html');
const EN_P2 = read('dubai-en-p2.html');
const AR_P1 = read('dubai-ar-p1.html');
const LANDING = read('landing-en.html');

const DUBAI_EN = 'https://www.keeta-global.com/AE/en/wst/restaurants/118200003/dubai';
const DUBAI_AR = 'https://www.keeta-global.com/AE/ar/wst/restaurants/118200003/dubai';
const POKE = '1644167192';

describe('keeta listing parser (real fixtures)', () => {
  test('EN page 1: 18 stores from INITIAL_PROPS with card facts', () => {
    const p = parseKeetaListing(EN_P1, DUBAI_EN);
    assert.equal(p.dataSource, 'initial-props');
    assert.equal(p.status, 'success');
    assert.equal(p.routeKind, 'CITY');
    assert.equal(p.locale, 'en');
    assert.equal(p.region, 'AE');
    assert.deepEqual(p.city, { id: '118200003', slug: 'dubai', name: 'Dubai' });
    assert.equal(p.page, 1);
    assert.equal(p.totalPages, 2);
    assert.equal(p.merchants.length, 18);
    assert.equal(p.canonicalUrl, DUBAI_EN);
    assert.deepEqual(p.alternateUrls, { en: DUBAI_EN, ar: DUBAI_AR });
    assert.deepEqual(p.warnings, []);

    const poke = p.merchants[0];
    assert.equal(poke.id, POKE);
    assert.equal(poke.position, 0);
    assert.equal(poke.name, 'Poke House, Jumeirah Lakes Towers - JLT');
    assert.equal(poke.imageUrl, 'https://img-eu.mykeeta.net/sailorfempcpublic/95594ad2e9573ddd5761999cb9162a47190858.jpg');
    assert.equal(poke.deliveryTimeMin, 59);
    assert.equal(poke.deliveryTimeMax, 69);
    assert.equal(poke.isFreeDelivery, true);
    assert.equal(poke.deliveryFee, 0);
    assert.equal(poke.distanceKm, 9.8);

    const sultan = p.merchants.find(m => m.id === '1644167214');
    assert.equal(sultan?.deliveryFeeText, 'AED 7.9');
    assert.equal(sultan?.deliveryFee, 7.9);
    assert.equal(sultan?.isFreeDelivery, undefined);
    // http:// image URLs are upgraded.
    assert.ok(sultan?.imageUrl?.startsWith('https://img-eu.mykeeta.net/'));

    const ricky = p.merchants.find(m => m.id === '1644167205');
    assert.equal(ricky?.deliveryTimeMin, 45);
    assert.equal(ricky?.deliveryTimeMax, 45);

    assert.ok(p.cuisines.length > 10);
    assert.deepEqual(
      { id: p.cuisines[0].id, slug: p.cuisines[0].slug, name: p.cuisines[0].name },
      { id: '4001', slug: 'arabic', name: 'Arabic' }
    );
  });

  test('AR page 1: same shop ids in the same order, Arabic names and units', () => {
    const en = parseKeetaListing(EN_P1, DUBAI_EN);
    const ar = parseKeetaListing(AR_P1, DUBAI_AR);
    assert.equal(ar.locale, 'ar');
    assert.equal(ar.city?.name, 'دبي');
    assert.deepEqual(ar.merchants.map(m => m.id), en.merchants.map(m => m.id));
    assert.equal(ar.merchants[0].name, 'بوكي هاوس, ابراج بحيرات الجميرا');
    assert.equal(ar.merchants[0].deliveryTimeMin, 59);
    assert.equal(ar.merchants[0].deliveryFee, 0);
    assert.equal(ar.merchants[0].distanceKm, 9.8);
    assert.equal(ar.merchants[0].imageUrl, en.merchants[0].imageUrl);
  });

  test('EN page 2: a different set of 18 stores; totalPages is only a hint', () => {
    const p1 = parseKeetaListing(EN_P1, DUBAI_EN);
    const p2 = parseKeetaListing(EN_P2, `${DUBAI_EN}?page=2`);
    assert.equal(p2.page, 2);
    assert.equal(p2.totalPages, 3);
    assert.equal(p2.canonicalUrl, `${DUBAI_EN}?page=2`);
    assert.equal(p2.merchants.length, 18);
    const ids1 = new Set(p1.merchants.map(m => m.id));
    assert.equal(p2.merchants.filter(m => ids1.has(m.id)).length, 0);
    assert.equal(hasNextKeetaListingPage(p1), true);
    assert.equal(hasNextKeetaListingPage(p2), true);
  });

  test('landing page lists the UAE cities as listing URLs', () => {
    const cities = parseKeetaCities(LANDING);
    assert.equal(cities.length, 33);
    const dubai = cities.find(c => c.slug === 'dubai');
    assert.deepEqual(dubai, { id: '118200003', slug: 'dubai', name: 'Dubai', url: DUBAI_EN });
    assert.ok(cities.every(c => isKeetaListingUrl(c.url)));
    // The landing page is a HOME route, not a listing.
    const home = parseKeetaListing(LANDING, 'https://www.keeta-global.com/AE/en/wst');
    assert.equal(home.routeKind, 'HOME');
    assert.equal(home.merchants.length, 0);
  });

  test('JSON-LD fallback when INITIAL_PROPS is missing', () => {
    const stripped = EN_P1.replace(/window\.INITIAL_PROPS\s*=/, 'window.SOMETHING_ELSE =');
    assert.equal(extractKeetaInitialProps(stripped), null);
    const p = parseKeetaListing(stripped, DUBAI_EN);
    assert.equal(p.dataSource, 'json-ld');
    assert.equal(p.merchants.length, 18);
    assert.equal(p.merchants[0].id, POKE);
    assert.equal(p.merchants[0].deliveryFee, undefined);
    assert.ok(p.warnings.some(w => w.code === 'FALLBACK_JSON_LD'));
  });
});

describe('keeta usable-page detection', () => {
  test('real listing pages are usable; empty/blocked/challenge pages are not', () => {
    assert.equal(isUsableKeetaListingPage(EN_P1), true);
    assert.equal(isUsableKeetaListingPage(AR_P1), true);
    assert.equal(isUsableKeetaListingPage(''), false);
    assert.equal(isUsableKeetaListingPage('<html><body>Access denied</body></html>'), false);
    assert.equal(isUsableKeetaListingPage(undefined as unknown as string), false);
  });
});

describe('keeta urls', () => {
  test('listing URL recognition', () => {
    assert.equal(isKeetaListingUrl(DUBAI_EN), true);
    assert.equal(isKeetaListingUrl(`${DUBAI_AR}?page=3&categoryId=4001`), true);
    assert.equal(isKeetaListingUrl('https://www.keeta-global.com/AE/en/wst/restaurants/118200008/abu-dhabi/10000081/downtown/4018/japanese'), true);
    assert.equal(isKeetaListingUrl('https://www.keeta-global.com/AE/en/wst'), false);
    assert.equal(isKeetaListingUrl('http://www.keeta-global.com/AE/en/wst/restaurants/118200003/dubai'), false);
    assert.equal(isKeetaListingUrl('https://evil.example/AE/en/wst/restaurants/118200003/dubai'), false);
    assert.equal(isKeetaListingUrl('https://www.keeta-global.com/AE/en/wst/restaurants/dubai/118200003'), false);
    assert.equal(isKeetaListingUrl('not a url'), false);
    assert.deepEqual(readKeetaListingUrl(`${DUBAI_EN}?page=2&categoryId=4001`), {
      region: 'AE', locale: 'en', cityId: '118200003', citySlug: 'dubai', extraSegments: [], page: 2, categoryId: '4001',
    });
  });

  test('locale detection and conversion', () => {
    assert.equal(detectKeetaLocale(DUBAI_AR), 'ar');
    assert.equal(detectKeetaLocale(DUBAI_EN), 'en');
    assert.equal(detectKeetaLocale('https://www.keeta-global.com/', 'ar'), 'ar');
    assert.equal(toKeetaLocaleUrl(`${DUBAI_EN}?page=2`, 'ar'), `${DUBAI_AR}?page=2`);
    assert.equal(toKeetaLocaleUrl(DUBAI_AR, 'en'), DUBAI_EN);
    assert.throws(() => toKeetaLocaleUrl('nope', 'ar'));
  });

  test('page N of a listing', () => {
    assert.equal(keetaListingPageUrl(DUBAI_EN, 2), `${DUBAI_EN}?page=2`);
    assert.equal(keetaListingPageUrl(`${DUBAI_EN}?page=2`, 1), DUBAI_EN);
    assert.equal(keetaListingPageUrl(`${DUBAI_EN}?categoryId=4001`, 3), `${DUBAI_EN}?page=3&categoryId=4001`);
    assert.equal(keetaListingPageUrl(`${DUBAI_EN}?page=1&categoryId=4001`, 1), `${DUBAI_EN}?categoryId=4001`);
    assert.throws(() => keetaListingPageUrl(DUBAI_EN, 0));
    assert.throws(() => keetaListingPageUrl('https://www.keeta-global.com/AE/en/wst', 2));
  });

  test('shop reference and app link', () => {
    assert.equal(keetaShopRef(`${DUBAI_EN}?page=2`, POKE), `${DUBAI_EN}#restaurant-${POKE}`);
    assert.equal(
      keetaAppShopLink(POKE),
      `sailorc://keeta.com/marketTransfer/machpro?mach_bundle_name=mach_pro_sailor_c_shop&shopId=${POKE}&region=AE&locale=en`
    );
  });

  test('number and image helpers', () => {
    assert.deepEqual(parseKeetaNumbers('59–69 min'), [59, 69]);
    assert.deepEqual(parseKeetaNumbers('AED 7.9'), [7.9]);
    assert.deepEqual(parseKeetaNumbers('٧٫٩ د.إ'), [7.9]);
    assert.deepEqual(parseKeetaNumbers('Free'), []);
    assert.deepEqual(parseKeetaNumbers(undefined), []);
    assert.equal(normalizeKeetaImageUrl('http://img-eu.mykeeta.net/a.jpg'), 'https://img-eu.mykeeta.net/a.jpg');
    assert.equal(normalizeKeetaImageUrl('//img-eu.mykeeta.net/a.jpg'), 'https://img-eu.mykeeta.net/a.jpg');
    assert.equal(normalizeKeetaImageUrl('javascript:alert(1)'), undefined);
    assert.equal(normalizeKeetaImageUrl(42), undefined);
  });
});

describe('keeta discovery candidates', () => {
  test('EN page → candidates keyed by shop id with the EN listing shop ref', () => {
    const out = candidatesFromKeetaListing(EN_P2, `${DUBAI_EN}?page=2`);
    assert.ok(out);
    assert.equal(out.candidates.length + out.excluded.length, 18);
    const first = out.candidates[0];
    assert.equal(first.platform, 'keeta');
    assert.equal(first.platformRestaurantId, '1644168224');
    assert.equal(first.name, 'Britbalti Restaurant');
    assert.equal(first.url, `${DUBAI_EN}#restaurant-1644168224`);
    assert.equal(first.sourceUrl, `${DUBAI_EN}?page=2`);
    assert.deepEqual(first.offerLabels, ['Free delivery']);
  });

  test('AR page → the same ids and EN shop refs', () => {
    const en = candidatesFromKeetaListing(EN_P1, DUBAI_EN);
    const ar = candidatesFromKeetaListing(AR_P1, DUBAI_AR);
    assert.ok(en && ar);
    assert.deepEqual(ar.candidates.map(c => c.platformRestaurantId), en.candidates.map(c => c.platformRestaurantId));
    assert.deepEqual(ar.candidates.map(c => c.url), en.candidates.map(c => c.url));
  });

  test('non-listing or unusable page → null', () => {
    assert.equal(candidatesFromKeetaListing('<html></html>', DUBAI_EN), null);
    assert.equal(candidatesFromKeetaListing(LANDING, 'https://www.keeta-global.com/AE/en/wst'), null);
  });

  test('grocery-like names are excluded', () => {
    const html = `<script>window.INITIAL_PROPS = ${JSON.stringify({
      _prefetchData: {
        route: { kind: 'CITY', pathParams: { region: 'AE', locale: 'en', cityId: '118200003', citySlug: 'dubai' } },
        result: { kind: 'success', listing: { merchants: [{ id: '1', name: 'Al Madina Supermarket' }, { id: '2', name: 'Shawarma Place' }] } },
        page: 1,
        totalPages: 1,
      },
    })};</script>`;
    const out = candidatesFromKeetaListing(html, DUBAI_EN);
    assert.deepEqual(out?.candidates.map(c => c.platformRestaurantId), ['2']);
    assert.deepEqual(out?.excluded, [{ name: 'Al Madina Supermarket', reason: 'NOT_A_RESTAURANT' }]);
  });
});

describe('keeta malformed input → warnings, never a crash', () => {
  const wrap = (prefetch: unknown) => `<html lang="en"><script>window.INITIAL_PROPS = ${JSON.stringify({ _prefetchData: prefetch })};</script></html>`;

  test('bad merchant entries are dropped with warnings', () => {
    const p = parseKeetaListing(
      wrap({
        route: { kind: 'CITY', pathParams: { region: 'AE', cityId: '118200003', citySlug: 'dubai' } },
        result: {
          kind: 'success',
          listing: {
            merchants: [null, 'x', { name: 'No id' }, { id: 'abc', name: 'Bad id' }, { id: '5' }, { id: '6', name: 'Ok', distance: '800 m', deliveryFee: 'AED 5' }, { id: '6', name: 'Dup' }],
            categories: [null, { id: '4001' }, { id: '4002', name: 'Fast food' }],
          },
        },
        page: 'x',
        totalPages: null,
      }),
      DUBAI_EN
    );
    assert.equal(p.status, 'success');
    assert.deepEqual(p.merchants.map(m => m.id), ['6']);
    assert.equal(p.merchants[0].distanceKm, 0.8);
    assert.equal(p.merchants[0].deliveryFee, 5);
    assert.equal(p.page, 1);
    assert.equal(p.totalPages, undefined);
    assert.deepEqual(p.cuisines.map(c => c.id), ['4002']);
    const codes = p.warnings.map(w => w.code);
    assert.deepEqual(codes, ['INVALID_ITEM', 'INVALID_ITEM', 'UNRESOLVED_IDENTITY', 'UNRESOLVED_IDENTITY', 'MISSING_NAME', 'DUPLICATE_SOURCE_KEY']);
  });

  test('not-found / empty routes', () => {
    const nf = parseKeetaListing(wrap({ route: { kind: 'NOT_FOUND', status: 404 } }), DUBAI_EN);
    assert.equal(nf.status, 'not-found');
    assert.equal(nf.merchants.length, 0);
    const empty = parseKeetaListing(wrap({ route: { kind: 'CITY' }, result: { kind: 'empty' } }), DUBAI_EN);
    assert.equal(empty.status, 'empty');
    assert.equal(hasNextKeetaListingPage(empty), false);
    const noList = parseKeetaListing(wrap({ route: { kind: 'CITY' }, result: { kind: 'success' } }), DUBAI_EN);
    assert.ok(noList.warnings.some(w => w.code === 'PARSE_ERROR'));
  });

  test('broken JSON, garbage, and non-string input', () => {
    const broken = parseKeetaListing('<script>window.INITIAL_PROPS = {"_prefetchData": {"route": </script>', DUBAI_EN);
    assert.equal(broken.dataSource, 'none');
    assert.ok(broken.warnings.some(w => w.code === 'NO_LISTING_DATA'));
    const invalid = parseKeetaListing('<script>window.INITIAL_PROPS = {"a": nope};</script>', DUBAI_EN);
    assert.ok(invalid.warnings.some(w => w.code === 'PARSE_ERROR'));
    const garbage = parseKeetaListing(undefined as unknown as string, 'not a url');
    assert.equal(garbage.merchants.length, 0);
    assert.equal(garbage.page, 1);
    assert.deepEqual(parseKeetaCities('<html></html>'), []);
    assert.deepEqual(parseKeetaCities(wrap({ market: { region: 'AE', locale: 'en', cities: [null, { id: 'x', slug: 's' }, { id: '1' }] } })), []);
  });

  test('short last page stops pagination', () => {
    assert.equal(hasNextKeetaListingPage({ page: 3, totalPages: 3, status: 'success', merchants: [{ id: '1', position: 0, name: 'a' }] }), false);
  });
});
