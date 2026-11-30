/// <reference types="node" />
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as cheerio from 'cheerio';
import { parseSourceKey } from '../../src/dining/dining.source-key';
import type { DiningLocale } from '../../src/dining/dining.types';
import { DiningMappingError } from '../../src/dining/platforms/platform.mapper';
import {
  careemAdapter,
  detectCareemLocale,
  fetchCareemMenu,
  getCareemFallbackFetchOptions,
  getCareemFetchOptions,
  getCareemIdentityInputs,
  isCareemMenuUrl,
  toCareemLocaleUrl,
} from '../../src/dining/platforms/careem/careem.adapter';
import { candidatesFromCareemListing, parseCareemListing } from '../../src/dining/platforms/careem/careem.listing';
import { careemMapper, mapCareemMenu } from '../../src/dining/platforms/careem/careem.mapper';
import {
  decodeAstroProps,
  hasCareemMenuData,
  normalizeCareemImageUrl,
  parseCareemMenu,
  parseCareemNumber,
  readCareemUrlIdentity,
} from '../../src/dining/platforms/careem/careem.parser';
import type { CareemParseResult } from '../../src/dining/platforms/careem/careem.types';
import { FAKE_SCRAPE_DO_TOKEN, fakeScrapeDo } from './helpers';

// All tests use trimmed real pages captured once through Scrape.do (27 Nov 2026). No network access.
// Trimming removed SVG bodies, styles, non-data scripts and the server-rendered item cards; the
// OutletHero island props (the parser's only menu source) are byte-for-byte as captured.

const FIXTURES = join(__dirname, 'fixtures', 'careem');
const read = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');
const HTML: Record<DiningLocale, string> = { en: read('careem-outlet-en.html'), ar: read('careem-outlet-ar.html') };
const CLOSED_HTML = read('careem-outlet-closed-en.html');
const AREA_LISTING = read('careem-listing-downtown-en.html');
const CITY_LISTING = read('careem-listing-city-en.html');

const URLS: Record<DiningLocale, string> = {
  en: 'https://www.careem.com/en-ae/food/city/dubai/outlet/barbar-1037932/',
  ar: 'https://www.careem.com/ar-ae/food/city/dubai/outlet/barbar-1037932/',
};
const CLOSED_URL = 'https://www.careem.com/en-ae/food/outlet/eat-drink-1027697/';
const AREA_URL = 'https://www.careem.com/en-ae/food/city/dubai/l/downtown-dubai/';
const CITY_URL = 'https://www.careem.com/en-ae/food/city/dubai/';
const RESTAURANT_KEY = 'careem:restaurant:id:1037932';
const LEBANESE_BURGER = '5429564929';
const BREAKFAST = '1098001120';

function parse(locale: DiningLocale, html = HTML[locale]): CareemParseResult {
  return parseCareemMenu(html, { locale, sourceUrl: URLS[locale] });
}
const codes = (r: { warnings: Array<{ code: string }> }) => r.warnings.map(w => w.code);

// ─── Astro props helpers (mutate a copy of the real payload) ────────────────

function encodeAstro(value: unknown): unknown {
  if (value === undefined) return [0];
  if (Array.isArray(value)) return [1, value.map(encodeAstro)];
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = encodeAstro(v);
    return [0, out];
  }
  return [0, value];
}

const HERO_RE = /(<astro-island[^>]*component-export="OutletHero"[^>]*props=")([^"]*)(")/;

function withHeroProps(html: string, mutate: (props: any) => void): string {
  const raw = cheerio.load(html)('astro-island[component-export="OutletHero"]').attr('props') as string;
  const props: any = decodeAstroProps(JSON.parse(raw));
  mutate(props);
  const encoded: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) encoded[k] = encodeAstro(v);
  const attr = JSON.stringify(encoded).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return html.replace(HERO_RE, (_m, open, _old, close) => `${open}${attr}${close}`);
}

function withRawHeroAttr(html: string, attr: string): string {
  return html.replace(HERO_RE, (_m, open, _old, close) => `${open}${attr}${close}`);
}

// menu[0] is the synthetic "Bestsellers" section (id 2, 8 items); menu[1] "New In Town" (21 items).
const realSection = (props: any, index = 1) => props.outlet.menu[index];

// ─── Adapter: URLs, locale, fetch options ────────────────────────────────────

describe('careem adapter', () => {
  test('recognises outlet URLs with and without the city segment, in both locales', () => {
    assert.equal(isCareemMenuUrl(URLS.en), true);
    assert.equal(isCareemMenuUrl(URLS.ar), true);
    assert.equal(isCareemMenuUrl(CLOSED_URL), true);
    assert.equal(isCareemMenuUrl('https://careem.com/en-ae/food/city/dubai/outlet/barbar-1037932'), true);
    for (const bad of [
      'http://www.careem.com/en-ae/food/city/dubai/outlet/barbar-1037932/',
      'https://www.careem.com.evil.io/en-ae/food/outlet/barbar-1037932/',
      'https://www.careem.com/en-ae/food/city/dubai/outlet/barbar/',
      'https://www.careem.com/en-ae/food/city/dubai/l/downtown-dubai/',
      'https://www.careem.com/fr-ae/food/outlet/barbar-1037932/',
      'https://www.careem.com/en-ae/ride/outlet/barbar-1037932/',
      'https://www.talabat.com/uae/restaurant/773429/kamat',
      'not a url',
    ]) {
      assert.equal(isCareemMenuUrl(bad), false, bad);
    }
  });

  test('detects the locale and switches it while keeping the country, path and trailing slash', () => {
    assert.equal(detectCareemLocale(URLS.en), 'en');
    assert.equal(detectCareemLocale(URLS.ar), 'ar');
    assert.equal(detectCareemLocale('https://www.careem.com/food/', 'ar'), 'ar');
    assert.equal(toCareemLocaleUrl(URLS.en, 'ar'), URLS.ar);
    assert.equal(toCareemLocaleUrl(URLS.ar, 'en'), URLS.en);
    assert.equal(toCareemLocaleUrl(URLS.en, 'en'), URLS.en);
    assert.equal(toCareemLocaleUrl('https://www.careem.com/en-sa/food/outlet/x-1/', 'ar'), 'https://www.careem.com/ar-sa/food/outlet/x-1/');
    assert.throws(() => toCareemLocaleUrl('https://www.careem.com/food/', 'ar'), /no locale segment/);
  });

  test('reads the outlet id and slug from the URL', () => {
    assert.deepEqual(readCareemUrlIdentity(URLS.ar), {
      localeSegment: 'ar-ae', locale: 'ar', citySlug: 'dubai', slug: 'barbar-1037932', outletId: '1037932',
    });
    assert.deepEqual(readCareemUrlIdentity(CLOSED_URL), { localeSegment: 'en-ae', locale: 'en', slug: 'eat-drink-1027697', outletId: '1027697' });
    assert.deepEqual(readCareemUrlIdentity(undefined), {});
  });

  test('plain request first (1 credit), UAE residential fallback (10 credits)', () => {
    assert.deepEqual(getCareemFetchOptions(URLS.en, 'en'), {});
    assert.deepEqual(getCareemFallbackFetchOptions(URLS.en, 'en'), { super: true, geoCode: 'ae' });
    // Callers must not be able to mutate the shared defaults.
    getCareemFetchOptions(URLS.en, 'en').render = true;
    assert.deepEqual(careemAdapter.getFetchOptions(URLS.en, 'en'), {});
    assert.equal(careemAdapter.platform, 'careem');
  });

  test('isUsablePage: true only when the OutletHero menu payload is present', () => {
    assert.equal(hasCareemMenuData(HTML.en), true);
    assert.equal(hasCareemMenuData(HTML.ar), true);
    assert.equal(careemAdapter.isUsablePage?.(CLOSED_HTML), true);
    assert.equal(hasCareemMenuData(AREA_LISTING), false);
    assert.equal(hasCareemMenuData(''), false);
    assert.equal(hasCareemMenuData('<html><body>Access denied</body></html>'), false);
    assert.equal(hasCareemMenuData(withRawHeroAttr(HTML.en, '{not json')), false);
    assert.equal(hasCareemMenuData(withHeroProps(HTML.en, p => { delete p.outlet.menu; })), false);
  });

  test('alternate URLs come from the hreflang links', () => {
    const r = parse('en');
    assert.deepEqual(careemAdapter.getAlternateUrls?.(r), { en: URLS.en, ar: URLS.ar });
    // The no-city URL page carries no hreflang links.
    assert.deepEqual(careemAdapter.getAlternateUrls?.(parseCareemMenu(CLOSED_HTML, { locale: 'en', sourceUrl: CLOSED_URL })), {});
  });

  test('fetchCareemMenu makes one plain request for the locale URL and parses it', async () => {
    const fake = fakeScrapeDo(url => HTML[url.includes('/ar-ae/') ? 'ar' : 'en'], { requestCost: 1, remainingCredits: 777 });
    const logs: string[] = [];
    const out = await fetchCareemMenu(URLS.en, 'ar', { client: fake.client as any, logger: { log: (m: string) => logs.push(m) } });
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].url, URLS.ar);
    assert.deepEqual(fake.calls[0].options, {});
    assert.equal(out.result.locale, 'ar');
    assert.equal(out.result.items.length, 232);
    assert.deepEqual(out.cost, { requestCost: 1, remainingCredits: 777, attempts: 1, durationMs: 1200 });
    assert.match(logs.join('\n'), /careem ar status=200 cost=1 remaining=777/);
    assert.doesNotMatch(logs.join('\n'), new RegExp(FAKE_SCRAPE_DO_TOKEN));
    await assert.rejects(fetchCareemMenu(AREA_URL, 'en', { client: fake.client as any }), /Not a Careem outlet URL/);
  });
});

// ─── Parser on the real fixtures ─────────────────────────────────────────────

describe('careem parser (real pages)', () => {
  test('EN: restaurant fields', () => {
    const r = parse('en');
    assert.equal(r.dataSource, 'astro-props');
    assert.equal(r.detectedLocale, 'en');
    const x = r.restaurant!;
    assert.equal(x.platformRestaurantId, '1037932');
    assert.equal(x.slug, 'barbar-1037932');
    assert.equal(x.brandSlug, 'barbar');
    assert.equal(x.name, 'Barbar');
    assert.equal(x.url, URLS.en);
    assert.equal(x.currency, 'AED');
    assert.deepEqual(x.cuisines, ['Lebanese', 'Arabic', 'Sandwiches']);
    assert.equal(x.rating, 4.8);
    assert.equal(x.ratingCount, 9166);
    assert.match(x.imageUrl!, /^https:\/\/partner-mot-prod\.media\.careem\.com\/merchants\/merchant-media\//);
    assert.match(x.logoUrl!, /^https:\/\/partner-mot-prod\.media\.careem\.com\/merchants\/brand-media\//);
    assert.deepEqual(x.location, { area: 'Business Bay', city: 'Dubai', citySlug: 'dubai', platformCityId: 1 });
    assert.equal(x.isCareemPlus, false);
    assert.equal(x.live, undefined);
    assert.deepEqual(codes(r), []);
  });

  test('EN: sections and items; the synthetic Bestsellers section is skipped', () => {
    const r = parse('en');
    assert.equal(r.categories.length, 29);
    assert.equal(r.items.length, 232);
    assert.deepEqual(r.stats, { itemsSeen: 232, itemsParsed: 232, itemsRejected: 0, syntheticSectionEntries: 8, duplicateItemEntries: 0 });
    assert.equal(r.categories.some(c => c.platformCategoryId === '2'), false);
    assert.deepEqual(r.categories[0], { platformCategoryId: '1098001121', name: '🔥 New In Town 🔥', sortOrder: 0 });
    assert.deepEqual(r.categories.map(c => c.sortOrder), r.categories.map((_, i) => i));

    const burger = r.items.find(i => i.platformItemId === LEBANESE_BURGER)!;
    assert.equal(burger.name, 'Lebanese Burger');
    assert.equal(burger.description, 'Beef burger patty with ketchup, coleslaw and fries');
    assert.equal(burger.price, 36);
    assert.equal(burger.currency, 'AED');
    assert.equal(burger.originalPrice, undefined);
    assert.equal(burger.imageUrl, 'https://careem-catalog-media.media.careem.com/catalogs/c7f8fadfcf40a8c5138cdd6fd34f5efa.png');
    assert.equal(burger.categoryName, 'Burgers');
    assert.equal(burger.isBestseller, true);
    assert.equal(r.items.filter(i => i.isBestseller).length, 8);
    assert.ok(r.items.every(i => typeof i.price === 'number' && i.price >= 0));
    assert.ok(r.items.every(i => i.categoryIndex !== undefined && i.positionInCategory !== undefined));
    // Descriptions are optional: "Grilled Chicken Sandwich" has none.
    assert.equal(r.items[0].description, undefined);
  });

  test('AR: localized chrome, same ids in the same order as EN', () => {
    const en = parse('en');
    const ar = parse('ar');
    assert.equal(ar.detectedLocale, 'ar');
    assert.deepEqual(codes(ar), []);
    assert.deepEqual(ar.restaurant!.cuisines, ['لبناني', 'عربي', 'ساندويشات']);
    assert.equal(ar.restaurant!.location.area, 'الخليج التجاري');
    assert.equal(ar.restaurant!.location.city, 'دبي');
    assert.equal(ar.restaurant!.url, URLS.ar);
    assert.equal(ar.restaurant!.platformRestaurantId, en.restaurant!.platformRestaurantId);
    assert.deepEqual(ar.categories.map(c => c.platformCategoryId), en.categories.map(c => c.platformCategoryId));
    assert.deepEqual(ar.items.map(i => i.platformItemId), en.items.map(i => i.platformItemId));
    assert.deepEqual(ar.items.map(i => i.price), en.items.map(i => i.price));
    // Bestsellers are ordered differently per locale, but they are the same 8 items.
    assert.deepEqual(
      ar.items.filter(i => i.isBestseller).map(i => i.platformItemId).sort(),
      en.items.filter(i => i.isBestseller).map(i => i.platformItemId).sort()
    );
  });

  test('closed outlet: live status, no Bestsellers section, canonical carries the city path', () => {
    const r = parseCareemMenu(CLOSED_HTML, { locale: 'en', sourceUrl: CLOSED_URL });
    assert.equal(r.restaurant!.platformRestaurantId, '1027697');
    assert.equal(r.restaurant!.name, 'Eat & Drink');
    assert.equal(r.restaurant!.url, 'https://www.careem.com/en-ae/food/city/dubai/outlet/eat-drink-1027697/');
    assert.equal(r.restaurant!.location.city, 'Dubai');
    assert.deepEqual(r.restaurant!.live, {
      isAvailable: false, statusMessage: 'Reopens at 12:00AM, tomorrow.', prepTimeMinutes: 10,
      deliveryTimeMin: 45, deliveryTimeMax: 55, deliveryTimeUnit: 'mins', distanceKm: 19.1, deliveryFee: 7,
    });
    assert.equal(r.categories.length, 20);
    assert.equal(r.items.length, 111);
    assert.equal(r.stats.syntheticSectionEntries, 0);
    assert.ok(r.items.every(i => i.isBestseller === undefined));
  });

  test('identity inputs are locale-neutral ids for restaurant, every category and every item', () => {
    for (const locale of ['en', 'ar'] as const) {
      const ids = getCareemIdentityInputs(parse(locale));
      assert.deepEqual(ids.restaurant, { kind: 'id', value: '1037932' });
      assert.equal(ids.categories.length, 29);
      assert.ok(ids.categories.every(c => c.identity.kind === 'id'));
      assert.equal(ids.items.length, 232);
      assert.ok(ids.items.every(i => i.identity.kind === 'id' && i.categoryIndex !== undefined));
      assert.deepEqual(ids.unresolvedItemIndexes, []);
    }
  });

  test('falls back to anchor / position identities when ids are missing', () => {
    const html = withHeroProps(HTML.en, p => {
      delete p.outlet.id;
      delete realSection(p).id;
      delete realSection(p).items[0].id;
    });
    const r = parse('en', html);
    const ids = getCareemIdentityInputs(r);
    // The URL still names the outlet id.
    assert.deepEqual(ids.restaurant, { kind: 'id', value: '1037932' });
    assert.deepEqual(ids.categories[0].identity, { kind: 'position', value: 0 });
    assert.deepEqual(ids.items[0].identity, { kind: 'position', value: 0 });
    assert.ok(codes(r).includes('MISSING_RESTAURANT_ID'));
    assert.ok(codes(r).includes('MISSING_CATEGORY_ID'));

    const anchorOnly = { ...r, restaurant: { ...r.restaurant!, platformRestaurantId: undefined } };
    assert.deepEqual(getCareemIdentityInputs(anchorOnly).restaurant, { kind: 'anchor', value: 'barbar-1037932' });
  });

  test('small helpers', () => {
    assert.equal(parseCareemNumber('٣٦٫٥'), 36.5);
    assert.equal(parseCareemNumber('1,953'), 1953);
    assert.equal(parseCareemNumber('abc'), undefined);
    assert.equal(parseCareemNumber(Infinity), undefined);
    assert.equal(normalizeCareemImageUrl('javascript:alert(1)'), undefined);
    assert.equal(normalizeCareemImageUrl('https://x.careem.com/a.png'), 'https://x.careem.com/a.png');
    assert.deepEqual(decodeAstroProps({ a: [0, 1], b: [1, [[0, 'x']]], c: [0], d: [3, '2026-01-01'], e: 'bare' }), {
      a: 1, b: ['x'], c: undefined, d: undefined, e: undefined,
    });
  });
});

// ─── Malformed input: warnings, never crashes ────────────────────────────────

describe('careem parser (malformed input)', () => {
  test('bad items are rejected one by one with warnings', () => {
    const html = withHeroProps(HTML.en, p => {
      const items = realSection(p).items;
      items[0].name = '   ';
      items[1].price = -1;
      items[2].price = 'free';
      items[3].price = '36.50';
      items[4].imageUrl = 'not a url';
      items[5].originalPrice = 'n/a';
      items[6].originalPrice = 99;
      items[7] = 'garbage';
      items[8].id = 'abc';
    });
    const r = parse('en', html);
    assert.equal(r.items.length, 232 - 4);
    assert.equal(r.stats.itemsRejected, 4);
    const w = codes(r);
    assert.equal(w.filter(c => c === 'MISSING_NAME').length, 1);
    assert.equal(w.filter(c => c === 'INVALID_PRICE').length, 2);
    assert.ok(w.includes('INVALID_ITEM'));
    assert.ok(w.includes('INVALID_IMAGE_URL'));
    assert.ok(w.includes('INVALID_ORIGINAL_PRICE'));
    assert.ok(w.includes('INVALID_ITEM_ID'));
    const section = r.items.filter(i => i.categoryIndex === 0);
    assert.equal(section.find(i => i.price === 36.5)?.price, 36.5);
    assert.equal(section.find(i => i.originalPrice === 99)?.originalPrice, 99);
    assert.equal(section.find(i => i.platformItemId === undefined)?.positionInCategory !== undefined, true);
  });

  test('section problems and cross-section duplicates', () => {
    const html = withHeroProps(HTML.en, p => {
      realSection(p, 2).name = '';
      p.outlet.menu.push('junk');
      // List a Breakfast item again in the last section.
      p.outlet.menu[p.outlet.menu.length - 2].items.push({ ...realSection(p, 2).items[0] });
    });
    const r = parse('en', html);
    const w = codes(r);
    assert.ok(w.includes('INVALID_CATEGORY'));
    assert.ok(w.includes('DUPLICATE_ITEM_ID'));
    assert.equal(r.stats.duplicateItemEntries, 1);
    assert.equal(r.categories.some(c => c.platformCategoryId === BREAKFAST), false);
    assert.equal(r.items.length, 232);
    assert.ok(r.items.some(i => i.categoryIndex === undefined));
  });

  test('missing currency rejects every item; id/locale mismatches warn', () => {
    const r = parse('en', withHeroProps(HTML.en, p => { p.outlet.currencyCode = 'dirhams'; }));
    assert.equal(r.items.length, 0);
    assert.ok(codes(r).includes('MISSING_CURRENCY'));
    assert.throws(() => mapCareemMenu(r), (e: unknown) => e instanceof DiningMappingError && e.code === 'MISSING_CURRENCY');

    const mismatch = parse('en', withHeroProps(HTML.en, p => { p.outlet.id = 42; }));
    assert.ok(codes(mismatch).includes('RESTAURANT_ID_MISMATCH'));
    assert.ok(codes(parseCareemMenu(HTML.ar, { locale: 'en', sourceUrl: URLS.en })).includes('LOCALE_MISMATCH'));
  });

  test('unusable pages produce warnings and no menu', () => {
    for (const html of [AREA_LISTING, '', '<html><body>Blocked</body></html>', withRawHeroAttr(HTML.en, '{broken'), (null as unknown) as string]) {
      const r = parseCareemMenu(html, { locale: 'en', sourceUrl: URLS.en });
      assert.equal(r.dataSource, 'none');
      assert.equal(r.items.length, 0);
      assert.ok(codes(r).includes('MENU_DATA_UNAVAILABLE'));
      assert.ok(codes(r).includes('NO_ITEMS'));
      assert.ok(codes(r).includes('MISSING_RESTAURANT_NAME'));
      assert.throws(() => mapCareemMenu(r), (e: unknown) => e instanceof DiningMappingError && e.code === 'MISSING_RESTAURANT_NAME');
    }
    assert.throws(() => parseCareemMenu(HTML.en, { locale: 'fr' as DiningLocale, sourceUrl: URLS.en }), /Unsupported locale/);
  });
});

// ─── Mapper ──────────────────────────────────────────────────────────────────

describe('careem mapper', () => {
  test('EN restaurant DTO', () => {
    const m = careemMapper.map(parse('en'));
    assert.equal(m.platform, 'careem');
    assert.equal(m.locale, 'en');
    assert.deepEqual(m.restaurant, {
      platform: 'careem',
      sourceKey: RESTAURANT_KEY,
      sourceKeyKind: 'id',
      platformRestaurantId: '1037932',
      slug: 'barbar-1037932',
      name: { en: 'Barbar' },
      url: { en: URLS.en },
      cuisines: ['Lebanese', 'Arabic', 'Sandwiches'],
      location: { city: 'Dubai', area: 'Business Bay' },
      rating: 4.8,
      ratingCount: 9166,
      currency: 'AED',
      imageUrl: 'https://partner-mot-prod.media.careem.com/merchants/merchant-media/barbar-1300x600px-5-isogfdgkr3.jpg',
    });
    assert.deepEqual(m.completeness, { complete: true, reasons: [], itemsSeen: 232, itemsMapped: 232, itemsRejected: 0 });
    assert.deepEqual(m.warnings, []);
  });

  test('categories and items: numeric AED prices, images, valid keys, popularity', () => {
    const m = mapCareemMenu(parse('en'));
    assert.equal(m.categories.length, 29);
    assert.deepEqual(m.categories[1], {
      sourceKey: `${RESTAURANT_KEY}:category:id:${BREAKFAST}`, sourceKeyKind: 'id', platformCategoryId: BREAKFAST,
      name: { en: 'Breakfast' }, sortOrder: 1,
    });
    assert.equal(m.items.length, 232);
    for (const item of m.items) {
      assert.equal(typeof item.price, 'number');
      assert.equal(item.currency, 'AED');
      assert.equal(item.availabilityStatus, 'unknown');
      assert.equal(item.isAvailable, undefined);
      assert.equal(parseSourceKey(item.sourceKey)?.entity, 'item');
      assert.ok(item.categorySourceKey?.startsWith(`${RESTAURANT_KEY}:category:id:`));
    }
    assert.equal(new Set(m.items.map(i => i.sourceKey)).size, 232);
    assert.ok(m.items.filter(i => i.imageUrl).length > 200);

    const burger = m.items.find(i => i.platformItemId === LEBANESE_BURGER)!;
    assert.deepEqual(burger, {
      sourceKey: `${RESTAURANT_KEY}:item:id:${LEBANESE_BURGER}`,
      sourceKeyKind: 'id',
      platformItemId: LEBANESE_BURGER,
      categorySourceKey: `${RESTAURANT_KEY}:category:id:1098001122`,
      categoryName: { en: 'Burgers' },
      name: { en: 'Lebanese Burger' },
      description: { en: 'Beef burger patty with ketchup, coleslaw and fries' },
      price: 36,
      currency: 'AED',
      imageUrl: 'https://careem-catalog-media.media.careem.com/catalogs/c7f8fadfcf40a8c5138cdd6fd34f5efa.png',
      availabilityStatus: 'unknown',
      isPopular: true,
      sourceUrl: { en: URLS.en },
      clear: ['originalPrice'],
    });
    assert.equal(m.items.filter(i => i.isPopular).length, 8);
    assert.deepEqual(m.items[0].clear, ['description', 'originalPrice', 'isPopular']);
  });

  test('AR mapping: only ar fields, no locale-neutral fields, same keys as EN', () => {
    const en = mapCareemMenu(parse('en'));
    const ar = mapCareemMenu(parse('ar'));
    assert.equal(ar.restaurant.sourceKey, RESTAURANT_KEY);
    assert.deepEqual(ar.restaurant.name, { ar: 'Barbar' });
    assert.deepEqual(ar.restaurant.url, { ar: URLS.ar });
    assert.equal(ar.restaurant.cuisines, undefined);
    assert.equal(ar.restaurant.location, undefined);
    assert.deepEqual(ar.categories.map(c => c.sourceKey), en.categories.map(c => c.sourceKey));
    assert.deepEqual(ar.items.map(i => i.sourceKey), en.items.map(i => i.sourceKey));
    assert.ok(ar.items.every(i => Object.keys(i.name).join() === 'ar' && i.sourceUrl.ar === URLS.ar));
  });

  test('closed outlet maps isOpen=false; no Bestsellers means isPopular is never cleared', () => {
    const m = mapCareemMenu(parseCareemMenu(CLOSED_HTML, { locale: 'en', sourceUrl: CLOSED_URL }));
    assert.equal(m.restaurant.isOpen, false);
    assert.equal(m.restaurant.sourceKey, 'careem:restaurant:id:1027697');
    assert.equal(m.items.length, 111);
    assert.ok(m.items.every(i => !i.clear.includes('isPopular') && i.isPopular === undefined));
    assert.equal(m.completeness.complete, true);
  });

  test('too many rejected items makes the mapping incomplete', () => {
    const html = withHeroProps(HTML.en, p => {
      for (const s of p.outlet.menu.slice(1, 6)) for (const i of s.items) i.price = null;
    });
    const m = mapCareemMenu(parse('en', html));
    assert.equal(m.completeness.complete, false);
    assert.ok(m.completeness.reasons.includes('TOO_MANY_REJECTED_ITEMS'));
  });
});

// ─── Listing ─────────────────────────────────────────────────────────────────

describe('careem listing', () => {
  test('area listing: 24 outlet cards with id, name, menu URL, rating, cuisines', () => {
    const page = parseCareemListing(AREA_LISTING, AREA_URL)!;
    assert.equal(page.locale, 'en');
    assert.equal(page.citySlug, 'dubai');
    assert.equal(page.areaSlug, 'downtown-dubai');
    assert.equal(page.title, 'Downtown Dubai');
    assert.equal(page.page, 1);
    assert.equal(page.nextPageUrl, `${AREA_URL}?page=2`);
    assert.equal(page.prevPageUrl, undefined);
    assert.equal(page.outlets.length, 24);
    assert.equal(new Set(page.outlets.map(o => o.outletId)).size, 24);
    assert.deepEqual(page.outlets[0], {
      outletId: '1103748',
      name: "McDonald's",
      slug: 'mcdonald-s-1103748',
      menuPath: '/en-ae/food/city/dubai/outlet/mcdonald-s-1103748/',
      menuUrl: 'https://www.careem.com/en-ae/food/city/dubai/outlet/mcdonald-s-1103748/',
      imageUrl: page.outlets[0].imageUrl,
      rating: 4.7,
      ratingCount: 1953,
      deliveryTimeMinutes: 10,
      distanceKm: 1.6,
      cuisines: ['American', 'Fast Food', 'Breakfast', 'Burger'],
    });
    assert.match(page.outlets[0].imageUrl!, /^https:\/\/partner-mot-prod\.media\.careem\.com\//);
    for (const o of page.outlets) {
      assert.equal(isCareemMenuUrl(o.menuUrl), true);
      assert.ok(o.rating !== undefined && o.ratingCount !== undefined && o.cuisines.length > 0, o.name);
    }
  });

  test('city listing parses the same way; page number comes from the URL', () => {
    const page = parseCareemListing(CITY_LISTING, `${CITY_URL}?page=3`)!;
    assert.equal(page.outlets.length, 24);
    assert.equal(page.areaSlug, undefined);
    assert.equal(page.citySlug, 'dubai');
    assert.equal(page.page, 3);
    assert.ok(page.outlets.some(o => o.outletId === '1036429' && o.name === 'Barbar'));
  });

  test('candidatesFromCareemListing returns import candidates in the DiscoveredPage shape', () => {
    const out = candidatesFromCareemListing(AREA_LISTING, AREA_URL)!;
    assert.equal(out.candidates.length, 24);
    assert.deepEqual(out.excluded, []);
    assert.equal(out.totalVendors, undefined);
    assert.deepEqual(out.candidates[1], {
      platform: 'careem',
      platformRestaurantId: '1057451',
      name: 'Boga SuperFoods',
      url: 'https://www.careem.com/en-ae/food/city/dubai/outlet/boga-superfoods-1057451/',
      slug: 'boga-superfoods-1057451',
      rating: 4.9,
      ratingCount: 12370,
      cuisines: ['Sandwiches', 'Healthy', 'Breakfast'],
      sourceUrl: AREA_URL,
    });
    // Obvious non-restaurants are excluded by name, as for Deliveroo.
    const shop = AREA_LISTING.replace(">McDonald&#x27;s</h3>", '>Carrefour Market</h3>');
    const withShop = candidatesFromCareemListing(shop, AREA_URL)!;
    assert.deepEqual(withShop.excluded, [{ name: 'Carrefour Market', reason: 'NOT_A_RESTAURANT' }]);
    assert.equal(withShop.candidates.length, 23);
  });

  test('cards from an Arabic page still yield English menu URLs; broken cards are skipped', () => {
    const arabic = AREA_LISTING.replace(/href="\/en-ae\/food/g, 'href="/ar-ae/food');
    const page = parseCareemListing(arabic, AREA_URL.replace('/en-ae/', '/ar-ae/'))!;
    assert.equal(page.locale, 'ar');
    assert.equal(page.outlets[0].menuUrl, 'https://www.careem.com/en-ae/food/city/dubai/outlet/mcdonald-s-1103748/');

    const broken = AREA_LISTING.replace('href="/en-ae/food/city/dubai/outlet/mcdonald-s-1103748/"', 'href="/en-ae/food/city/dubai/outlet/no-id/"');
    assert.equal(parseCareemListing(broken, AREA_URL)!.outlets.length, 23);
  });

  test('non-listing input returns null instead of throwing', () => {
    assert.equal(parseCareemListing('', AREA_URL), null);
    assert.equal(parseCareemListing('<html><body>Blocked</body></html>', AREA_URL), null);
    assert.equal(parseCareemListing((undefined as unknown) as string), null);
    assert.equal(candidatesFromCareemListing('<p>nothing</p>', AREA_URL), null);
  });
});
