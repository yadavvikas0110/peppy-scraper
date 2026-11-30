/// <reference types="node" />
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { DiningLocale } from '../../src/dining/dining.types';
import { validateModifierGroup } from '../../src/dining/dining.validator';
import { DiningMappingError } from '../../src/dining/platforms/platform.mapper';
import {
  extractNoonFoodOffers,
  getNoonFoodFetchOptions,
  getNoonFoodFetchUrl,
  getNoonFoodIdentityInputs,
  noonFoodAdapter,
  noonFoodMenuRequestBody,
} from '../../src/dining/platforms/noon-food/noon-food.adapter';
import { candidatesFromNoonFoodListing, noonFoodListingApiUrl, parseNoonFoodListing } from '../../src/dining/platforms/noon-food/noon-food.listing';
import { mapNoonFoodMenu, noonFoodMapper } from '../../src/dining/platforms/noon-food/noon-food.mapper';
import { hasNoonFoodMenuData, parseNoonFoodMenu } from '../../src/dining/platforms/noon-food/noon-food.parser';
import type { NoonFoodParseResult } from '../../src/dining/platforms/noon-food/noon-food.types';
import {
  detectNoonFoodLocale,
  isNoonFoodMenuUrl,
  noonFoodImageUrl,
  NOON_FOOD_MENU_API_URL,
  readNoonFoodDeliveryPoint,
  readNoonFoodZone,
  toNoonFoodLocaleUrl,
} from '../../src/dining/platforms/noon-food/noon-food.urls';

// Fixtures: real Scrape.do captures (2026-11-27) of the outlet details JSON (EN + AR) and a zone listing JSON,
// trimmed only of per-item recommendations and delivery slots. No network access.

const FIXTURES = join(__dirname, 'fixtures', 'noon-food');
const read = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');
const BODY: Record<DiningLocale, string> = { en: read('outlet-TMTCRSYYA2-en.json'), ar: read('outlet-TMTCRSYYA2-ar.json') };
const BODY_B = read('outlet-TDRNK6ZJTL-en.json');
const SHELL = read('outlet-page-shell-en.html');
const LISTING = read('zone-Deira-en.json');

const OUTLET = 'TMTCRSYYA2';
const URLS: Record<DiningLocale, string> = {
  en: `https://food.noon.com/uae-en/outlet/${OUTLET}/`,
  ar: `https://food.noon.com/uae-ar/outlet/${OUTLET}/`,
};
const HALLOUMI = 'I715388452A'; // Hot Appertizers, AED 33, one required choice group
const HUMMUS = 'I651059794A'; // first item of the first real category
const BESTSELLER = 'I733859671A'; // listed in "Bestselling" (trending) and in Grills
const COLD_APPETIZERS = 'C561788447A';

function parse(locale: DiningLocale, body = BODY[locale], sourceUrl = URLS[locale]): NoonFoodParseResult {
  return parseNoonFoodMenu(body, { locale, sourceUrl });
}

// Mutates a copy of the real fixture payload (to exercise malformed/missing-field paths).
function withData(body: string, mutate: (data: any) => void): string {
  const json = JSON.parse(body);
  mutate(json.data);
  return JSON.stringify(json);
}

const codes = (r: { warnings: Array<{ code: string }> }) => r.warnings.map(w => w.code);

describe('noon Food URLs', () => {
  test('outlet URLs with and without a site segment', () => {
    for (const url of [
      'https://food.noon.com/outlet/TDRNK6ZJTL/',
      'https://food.noon.com/en-ae/outlet/TMTCRSYYA2',
      'https://food.noon.com/uae-en/outlet/TMTCRSYYA2/',
      'https://food.noon.com/uae-ar/outlet/TMTCRSYYA2/?lat=25.2&lng=55.3',
    ]) assert.equal(isNoonFoodMenuUrl(url), true, url);
    for (const url of [
      'http://food.noon.com/uae-en/outlet/TMTCRSYYA2/',
      'https://www.noon.com/uae-en/outlet/TMTCRSYYA2/',
      'https://food.noon.com/uae-en/zone/Deira/',
      'https://food.noon.com/uae-en/outlet/tmtcrsyya2/',
      'https://food.noon.com/uae-en/outlet/TMTCRSYYA2/extra',
      'not a url',
    ]) assert.equal(isNoonFoodMenuUrl(url), false, url);
  });

  test('locale detection and conversion', () => {
    assert.equal(detectNoonFoodLocale('https://food.noon.com/outlet/TDRNK6ZJTL/'), 'en');
    assert.equal(detectNoonFoodLocale('https://food.noon.com/uae-ar/outlet/TDRNK6ZJTL/'), 'ar');
    assert.equal(detectNoonFoodLocale('https://food.noon.com/ar-ae/outlet/TDRNK6ZJTL/'), 'ar');
    assert.equal(toNoonFoodLocaleUrl('https://food.noon.com/en-ae/outlet/TMTCRSYYA2', 'ar'), URLS.ar);
    assert.equal(toNoonFoodLocaleUrl(URLS.ar, 'en'), URLS.en);
    assert.equal(toNoonFoodLocaleUrl(`${URLS.en}?lat=24.5&lng=54.4`, 'ar'), `${URLS.ar}?lat=24.5&lng=54.4`);
    assert.throws(() => toNoonFoodLocaleUrl('https://food.noon.com/uae-en/zone/Deira/', 'en'));
  });

  test('guest delivery point: URL convention or central Dubai', () => {
    assert.deepEqual(readNoonFoodDeliveryPoint(`${URLS.en}?lat=24.4953947&lng=54.3841873`), { lat: 24.4953947, lng: 54.3841873 });
    assert.deepEqual(readNoonFoodDeliveryPoint(URLS.en), { lat: 25.1998495, lng: 55.2715985 });
    assert.deepEqual(readNoonFoodDeliveryPoint(`${URLS.en}?lat=999&lng=55`), { lat: 25.1998495, lng: 55.2715985 });
  });

  test('zones and images', () => {
    assert.equal(readNoonFoodZone('https://food.noon.com/zone/Deira/search/?content=offers'), 'Deira');
    assert.equal(readNoonFoodZone('https://food.noon.com/uae-en/zone/Dubai%20Marina/'), 'Dubai Marina');
    assert.equal(readNoonFoodZone('https://food.noon.com/_svc/mp-food-api-catalog/api/canonical-zone/Deira'), 'Deira');
    assert.equal(noonFoodListingApiUrl('https://food.noon.com/uae-en/zone/Dubai%20Marina/'), 'https://food.noon.com/_svc/mp-food-api-catalog/api/canonical-zone/Dubai%20Marina');
    assert.equal(noonFoodImageUrl('food/menu/M1/x_0.jpg'), 'https://f.nooncdn.com/food_production/food/menu/M1/x_0.jpg');
    assert.equal(noonFoodImageUrl('https://f.nooncdn.com/food_production/a.jpg?width=200'), 'https://f.nooncdn.com/food_production/a.jpg');
    assert.equal(noonFoodImageUrl(''), undefined);
    assert.equal(noonFoodImageUrl(null), undefined);
  });
});

describe('noon Food adapter', () => {
  test('fetch request: menu API, super + UAE, app headers, JSON body', () => {
    assert.equal(getNoonFoodFetchUrl(URLS.en, 'en'), NOON_FOOD_MENU_API_URL);
    const en = getNoonFoodFetchOptions(URLS.en, 'en');
    assert.equal(en.super, true);
    assert.equal(en.geoCode, 'ae');
    assert.equal(en.render, undefined);
    assert.equal(en.method, 'POST');
    assert.equal(en.targetHeaders?.mode, 'extra');
    assert.equal(en.targetHeaders?.headers['x-locale'], 'en-ae');
    assert.equal(en.targetHeaders?.headers['Content-Type'], 'application/json');
    assert.equal(getNoonFoodFetchOptions(URLS.ar, 'ar').targetHeaders?.headers['x-locale'], 'ar-ae');
    assert.deepEqual(JSON.parse(en.body), { addressLat: 251998495, addressLng: 552715985, deliveryType: 'default', outletCode: OUTLET });
    assert.deepEqual(JSON.parse(noonFoodMenuRequestBody(`${URLS.en}?lat=24.4953947&lng=54.3841873`)).addressLat, 244953947);
    assert.throws(() => noonFoodMenuRequestBody('https://food.noon.com/uae-en/zone/Deira/'));
  });

  test('adapter contract', () => {
    assert.equal(noonFoodAdapter.platform, 'noon-food');
    assert.equal(noonFoodMapper.platform, 'noon-food');
    assert.equal(noonFoodAdapter.matchesUrl(URLS.ar), true);
    assert.equal(noonFoodAdapter.detectLocale(URLS.ar), 'ar');
    assert.deepEqual(noonFoodAdapter.getAlternateUrls!(parse('en')), { en: URLS.en, ar: URLS.ar });
  });

  test('unusable responses are detected', () => {
    assert.equal(noonFoodAdapter.isUsablePage!(BODY.en), true);
    assert.equal(hasNoonFoodMenuData(BODY.ar), true);
    // The outlet HTML page is a client-rendered shell without menu data.
    assert.equal(hasNoonFoodMenuData(SHELL), false);
    assert.equal(hasNoonFoodMenuData('{"error":"Something went wrong on our end. Please try again in a few minutes"}'), false);
    assert.equal(hasNoonFoodMenuData('{"status":"error","data":{"menu":{"items":[1],"categories":[]}}}'), false);
    assert.equal(hasNoonFoodMenuData('{"status":"success","data":{"menu":{"items":[],"categories":[]}}}'), false);
    assert.equal(hasNoonFoodMenuData('{broken'), false);
    assert.equal(hasNoonFoodMenuData(''), false);
  });
});

describe('noon Food parser (real fixtures)', () => {
  test('EN: restaurant', () => {
    const r = parse('en');
    assert.equal(r.dataSource, 'api-json');
    assert.equal(r.detectedLocale, 'en');
    const rest = r.restaurant!;
    assert.equal(rest.platformRestaurantId, OUTLET);
    assert.equal(rest.platformBrandId, 'R5239944002605687785543981A');
    assert.equal(rest.name, 'Automatic');
    assert.equal(rest.url, URLS.en);
    assert.equal(rest.currency, 'AED');
    assert.deepEqual(rest.cuisines, ['Arabic', 'Lebanese', 'Grill']);
    assert.equal(rest.rating, undefined); // ratingScore null: too few ratings
    assert.equal(rest.ratingCount, 8);
    assert.equal(rest.location.lat, 24.4953947);
    assert.equal(rest.location.lng, 54.3841873);
    assert.match(rest.location.address!, /Abu Dhabi Mall/);
    assert.equal(rest.imageUrl, 'https://f.nooncdn.com/food_production/food/restaurant/partner_36989/automatic_dishes_croppedpng_31Oct2025103612.png');
    assert.match(rest.logoUrl!, /^https:\/\/f\.nooncdn\.com\/food_production\/food\/restaurant\//);
    assert.equal(rest.operatingStatusCode, 'not_serviceable_pickup_available');
  });

  test('EN: categories and items', () => {
    const r = parse('en');
    // 13 categories in the response; the synthetic "Bestselling 🔥" (trending) one is skipped.
    assert.equal(r.categories.length, 12);
    assert.deepEqual(r.categories[0], { platformCategoryId: COLD_APPETIZERS, name: 'Cold Appertizers', sortOrder: 0 });
    assert.ok(!r.categories.some(c => /Bestselling/.test(c.name)));
    assert.equal(r.items.length, 79);
    assert.equal(r.stats.syntheticCategoryEntries, 4);
    assert.equal(r.stats.itemsRejected, 0);
    // 114 main items in menu.items; 35 are in no listed category (hidden on the page).
    assert.equal(r.stats.hiddenItems, 35);
    assert.ok(codes(r).includes('ITEMS_OUTSIDE_CATEGORIES'));

    const hummus = r.items[0];
    assert.equal(hummus.platformItemId, HUMMUS);
    assert.equal(hummus.platformCategoryId, COLD_APPETIZERS);
    assert.equal(hummus.positionInCategory, 0);
    assert.equal(hummus.price, 24);
    assert.equal(hummus.currency, 'AED');
    assert.equal(hummus.isAvailable, true);
    assert.equal(hummus.imageUrl, 'https://f.nooncdn.com/food_production/food/menu/M9306580478490814637554158A/rzoimtpp_0.jpg');

    assert.equal(r.items.filter(i => i.isPopular).length, 4);
    assert.equal(r.items.find(i => i.platformItemId === BESTSELLER)!.isPopular, true);

    const halloumi = r.items.find(i => i.platformItemId === HALLOUMI)!;
    assert.equal(halloumi.price, 33);
    assert.equal(halloumi.hasModifiers, true);
    assert.equal(halloumi.modifiers[0].minSelections, 1);
    assert.equal(halloumi.modifiers[0].maxSelections, 1);
    assert.ok(halloumi.modifiers[0].options.length >= 2);
    assert.ok(halloumi.modifiers[0].options.every(o => o.optionId && o.name && o.priceDelta !== undefined));
  });

  test('AR: same identities, Arabic text', () => {
    const en = parse('en');
    const ar = parse('ar');
    assert.equal(ar.detectedLocale, 'ar');
    assert.ok(!codes(ar).includes('LOCALE_MISMATCH'));
    assert.equal(ar.restaurant!.name, 'اوتوماتيك');
    assert.equal(ar.restaurant!.url, URLS.ar);
    assert.deepEqual(ar.restaurant!.cuisines, ['عربي', 'لبناني', 'مشاوي']);
    assert.equal(ar.categories[0].name, 'المقبلات الباردة');
    assert.deepEqual(ar.items.map(i => i.platformItemId), en.items.map(i => i.platformItemId));
    assert.deepEqual(ar.categories.map(c => c.platformCategoryId), en.categories.map(c => c.platformCategoryId));
    assert.deepEqual(ar.items.map(i => i.price), en.items.map(i => i.price));
    assert.equal(ar.items[0].name, 'طبق حمص من اوتوماتيك');
  });

  test('second outlet: ratings, diet tags, price carried by a required option', () => {
    const r = parse('en', BODY_B, 'https://food.noon.com/uae-en/outlet/TDRNK6ZJTL/');
    assert.equal(r.restaurant!.name, 'Eat & Drink');
    assert.equal(r.restaurant!.rating, 4.6);
    assert.equal(r.restaurant!.ratingCount, 265);
    assert.equal(r.restaurant!.ratingCountText, '100+');
    assert.equal(r.categories.length, 15);
    assert.equal(r.items.length, 102);
    assert.ok(r.items.some(i => i.dietaryTags.includes('veg')));
    const soup = r.items[0];
    assert.equal(soup.name, 'Sweet Corn Soup');
    assert.equal(soup.price, 0);
    assert.ok(r.warnings.some(w => w.code === 'PRICE_IN_REQUIRED_OPTIONS' && w.itemIndex === soup.sourceIndex));
  });

  test('locale mismatch is reported', () => {
    assert.ok(codes(parse('en', BODY.ar, URLS.en)).includes('LOCALE_MISMATCH'));
  });

  test('rejects unsupported locales', () => {
    assert.throws(() => parseNoonFoodMenu(BODY.en, { locale: 'fr' as DiningLocale, sourceUrl: URLS.en }));
  });
});

describe('noon Food identity inputs', () => {
  test('outlet code, category codes and item codes; identical for EN and AR', () => {
    const en = getNoonFoodIdentityInputs(parse('en'));
    const ar = getNoonFoodIdentityInputs(parse('ar'));
    assert.deepEqual(en.restaurant, { kind: 'id', value: OUTLET });
    assert.deepEqual(en.categories[0], { categoryIndex: 0, identity: { kind: 'id', value: COLD_APPETIZERS } });
    assert.deepEqual(en.items[0], { itemIndex: 0, identity: { kind: 'id', value: HUMMUS }, categoryIndex: 0 });
    assert.equal(en.unresolvedItemIndexes.length, 0);
    assert.deepEqual(ar, en);
  });

  test('position fallbacks when codes are missing', () => {
    const body = withData(BODY.en, d => {
      const cat = d.menu.categories.find((c: any) => c.categoryCode === COLD_APPETIZERS);
      cat.categoryCode = null;
      const hummus = d.menu.items.find((i: any) => i.itemCode === HUMMUS);
      // The category still lists the item by code, so the entry resolves; only the item's own code is gone.
      hummus.itemCode = 'has space';
    });
    const r = parse('en', body);
    const inputs = getNoonFoodIdentityInputs(r);
    assert.deepEqual(inputs.categories[0].identity, { kind: 'position', value: 0 });
    assert.ok(codes(r).includes('MISSING_CATEGORY_ID'));
  });
});

describe('noon Food mapper', () => {
  test('EN: restaurant DTO', () => {
    const m = mapNoonFoodMenu(parse('en'));
    assert.equal(m.platform, 'noon-food');
    assert.equal(m.restaurant.sourceKey, 'noon-food:restaurant:id:TMTCRSYYA2');
    assert.equal(m.restaurant.platformRestaurantId, OUTLET);
    assert.deepEqual(m.restaurant.name, { en: 'Automatic' });
    assert.deepEqual(m.restaurant.url, { en: URLS.en });
    assert.equal(m.restaurant.currency, 'AED');
    assert.deepEqual(m.restaurant.cuisines, ['Arabic', 'Lebanese', 'Grill']);
    assert.deepEqual(m.restaurant.location, {
      address: '1 Al Maiyani St - Al Zahiyah - Abu Dhabi Mall, Food Court. Abu Dhabi - United Arab Emirates',
      lat: 24.4953947, lng: 54.3841873,
    });
    // Address-dependent facts of the guest request are not mapped.
    assert.equal(m.restaurant.deliveryFee, undefined);
    assert.equal(m.restaurant.minimumOrder, undefined);
    assert.equal(m.restaurant.isOpen, undefined);
    assert.deepEqual(m.completeness, { complete: true, reasons: [], itemsSeen: 79, itemsMapped: 79, itemsRejected: 0 });
  });

  test('EN: categories and items (AED numbers, images, availability, modifiers)', () => {
    const m = mapNoonFoodMenu(parse('en'));
    assert.equal(m.categories.length, 12);
    assert.deepEqual(m.categories[0], {
      sourceKey: 'noon-food:restaurant:id:TMTCRSYYA2:category:id:C561788447A',
      sourceKeyKind: 'id', platformCategoryId: COLD_APPETIZERS, name: { en: 'Cold Appertizers' }, sortOrder: 0,
    });
    assert.equal(m.items.length, 79);
    const hummus = m.items[0];
    assert.equal(hummus.sourceKey, `noon-food:restaurant:id:TMTCRSYYA2:item:id:${HUMMUS}`);
    assert.equal(hummus.categorySourceKey, m.categories[0].sourceKey);
    assert.deepEqual(hummus.categoryName, { en: 'Cold Appertizers' });
    assert.equal(typeof hummus.price, 'number');
    assert.equal(hummus.price, 24);
    assert.equal(hummus.currency, 'AED');
    assert.equal(hummus.availabilityStatus, 'available');
    assert.equal(hummus.isAvailable, true);
    assert.match(hummus.imageUrl!, /^https:\/\/f\.nooncdn\.com\/food_production\/food\/menu\//);
    assert.deepEqual(hummus.clear, ['originalPrice', 'isPopular', 'hasModifiers']);
    assert.ok(m.items.every(i => i.currency === 'AED' && Number.isFinite(i.price) && i.price >= 0));

    const halloumi = m.items.find(i => i.platformItemId === HALLOUMI)!;
    assert.equal(halloumi.hasModifiers, true);
    assert.ok(halloumi.modifiers!.length >= 1);
    for (const g of halloumi.modifiers!) assert.equal(validateModifierGroup(g).valid, true);
    assert.equal(halloumi.modifiers![0].required, true);
    assert.equal(halloumi.modifiers![0].options[0].currency, 'AED');
    assert.equal(m.items.find(i => i.platformItemId === BESTSELLER)!.isPopular, true);
  });

  test('AR: same keys; locale-neutral fields only from EN', () => {
    const en = mapNoonFoodMenu(parse('en'));
    const ar = mapNoonFoodMenu(parse('ar'));
    assert.equal(ar.restaurant.sourceKey, en.restaurant.sourceKey);
    assert.deepEqual(ar.restaurant.name, { ar: 'اوتوماتيك' });
    assert.equal(ar.restaurant.cuisines, undefined);
    assert.equal(ar.restaurant.location, undefined);
    assert.deepEqual(ar.items.map(i => i.sourceKey), en.items.map(i => i.sourceKey));
    assert.deepEqual(ar.categories.map(c => c.sourceKey), en.categories.map(c => c.sourceKey));
    assert.deepEqual(ar.items[0].name, { ar: 'طبق حمص من اوتوماتيك' });
    assert.deepEqual(ar.items[0].sourceUrl, { ar: URLS.ar });
  });

  test('discounts, out of stock and missing images', () => {
    const body = withData(BODY.en, d => {
      const hummus = d.menu.items.find((i: any) => i.itemCode === HUMMUS);
      hummus.discountPrice = 19.2;
      hummus.isOos = true;
      hummus.image = '';
      hummus.itemDesc = '';
    });
    const m = mapNoonFoodMenu(parse('en', body));
    const hummus = m.items[0];
    assert.equal(hummus.price, 19.2);
    assert.equal(hummus.originalPrice, 24);
    assert.equal(hummus.availabilityStatus, 'unavailable');
    assert.equal(hummus.isAvailable, false);
    assert.equal(hummus.imageUrl, undefined);
    assert.equal(hummus.description, undefined);
    assert.deepEqual(hummus.clear, ['description', 'imageUrl', 'isPopular', 'hasModifiers']);
  });

  test('unusable response: no menu, mapping fails cleanly', () => {
    const r = parse('en', SHELL);
    assert.equal(r.dataSource, 'none');
    assert.equal(r.items.length, 0);
    assert.equal(r.restaurant!.platformRestaurantId, OUTLET);
    assert.ok(codes(r).includes('MENU_JSON_UNAVAILABLE'));
    assert.ok(codes(r).includes('NO_ITEMS'));
    assert.throws(() => mapNoonFoodMenu(r), (err: unknown) => err instanceof DiningMappingError && err.code === 'MISSING_RESTAURANT_NAME');
  });

  test('menu without items is incomplete', () => {
    const body = withData(BODY.en, d => {
      d.menu.categories = [];
    });
    const m = mapNoonFoodMenu(parse('en', body));
    assert.equal(m.completeness.complete, false);
    assert.ok(m.completeness.reasons.includes('NO_ITEMS'));
  });

  test('no outlet code anywhere → NO_RESTAURANT_IDENTITY', () => {
    const body = withData(BODY.en, d => {
      d.outletCode = null;
    });
    const r = parse('en', body, 'https://food.noon.com/uae-en/zone/Deira/');
    assert.throws(() => mapNoonFoodMenu(r), (err: unknown) => err instanceof DiningMappingError && err.code === 'NO_RESTAURANT_IDENTITY');
  });
});

describe('noon Food malformed input → warnings, not crashes', () => {
  test('bad items, categories and modifier references', () => {
    const body = withData(BODY.en, d => {
      const byCode = (c: string) => d.menu.items.find((i: any) => i.itemCode === c);
      byCode(HUMMUS).name = '   ';
      const cold = d.menu.categories.find((x: any) => x.categoryCode === COLD_APPETIZERS);
      byCode(cold.items[1]).price = -1;
      byCode(BESTSELLER).discountPrice = 'cheap';
      d.menu.categories[1].items.push('I000000000Z'); // listed but missing from menu.items
      d.menu.categories[1].items.push(42);
      d.menu.categories.splice(2, 0, 'not a category', { name: '', categoryCode: 'CX', items: [] });
      d.menu.modifiers = d.menu.modifiers.filter((g: any) => g.modifierCode !== byCode(HALLOUMI).modifiers[0]);
      d.menu.categories[3].items.push(cold.items[2]); // duplicate across categories (the nameless one)
    });
    const r = parse('en', body);
    const c = codes(r);
    for (const expected of ['MISSING_NAME', 'INVALID_PRICE', 'INVALID_DISCOUNT_PRICE', 'INVALID_ITEM', 'INVALID_CATEGORY', 'MODIFIER_GROUP_NOT_FOUND', 'DUPLICATE_ITEM_ID']) {
      assert.ok(c.includes(expected), expected);
    }
    assert.equal(r.items.find(i => i.platformItemId === HUMMUS), undefined);
    assert.equal(r.items.find(i => i.platformItemId === HALLOUMI)!.hasModifiers, true);
    assert.equal(r.items.find(i => i.platformItemId === BESTSELLER)!.originalPrice, undefined);
    assert.equal(r.stats.itemsRejected, 4);
    assert.equal(r.stats.duplicateItemEntries, 1);

    const m = mapNoonFoodMenu(r);
    assert.equal(m.items.length, r.items.length);
    assert.equal(m.completeness.itemsRejected, 4);
  });

  test('outlet mismatch, unknown country, partial menu', () => {
    const body = withData(BODY.en, d => {
      d.outletCode = 'OTHER12345';
      d.countryCode = 'zz';
      d.menu.isPartial = true;
    });
    const r = parse('en', body);
    const c = codes(r);
    assert.ok(c.includes('RESTAURANT_ID_MISMATCH'));
    assert.ok(c.includes('MISSING_CURRENCY'));
    assert.ok(c.includes('PARTIAL_MENU'));
    assert.equal(r.items.length, 0);
    assert.equal(r.stats.itemsRejected, 79);
    assert.throws(() => mapNoonFoodMenu(r), (err: unknown) => err instanceof DiningMappingError && err.code === 'MISSING_CURRENCY');
  });

  test('garbage bodies never throw', () => {
    for (const body of ['', 'null', '[]', '{', '{"status":"success","data":null}', '{"status":"success","data":{"menu":{}}}', '<html></html>']) {
      const r = parse('en', body);
      assert.equal(r.dataSource, 'none', body);
      assert.equal(r.items.length, 0);
    }
    assert.equal(parseNoonFoodMenu(undefined as unknown as string, { locale: 'en', sourceUrl: URLS.en }).dataSource, 'none');
  });
});

describe('noon Food offers', () => {
  test('auto-applied offers only; coupon codes skipped', () => {
    const offers = extractNoonFoodOffers(BODY.en, { locale: 'en', sourceUrl: URLS.en })!;
    assert.equal(offers.platformRestaurantId, OUTLET);
    assert.deepEqual(offers.offers, [{ type: 'FREE_DELIVERY', platformTypeName: 'delivery', currency: 'AED', title: 'Free Delivery' }]);
    assert.equal(extractNoonFoodOffers(BODY.ar, { locale: 'ar', sourceUrl: URLS.ar })!.offers[0].title, 'توصيل مجاني');
    const auto = withData(BODY.en, d => {
      d.discounts[0].isAutoapplied = true;
    });
    const all = extractNoonFoodOffers(auto, { locale: 'en', sourceUrl: URLS.en })!.offers;
    assert.deepEqual(all[0], {
      type: 'PERCENT_OFF_MENU', percentage: 30, platformTypeName: 'percentage', minimumOrderValue: 30, maxDiscount: 20,
      currency: 'AED', title: '30% off | code: TASTY30',
    });
    assert.equal(extractNoonFoodOffers(SHELL, { locale: 'en', sourceUrl: URLS.en }), null);
  });
});

describe('noon Food zone listing', () => {
  const LISTING_URL = 'https://food.noon.com/uae-en/zone/Deira/';

  test('parses outlet rows and skips banner rows', () => {
    const page = parseNoonFoodListing(LISTING, LISTING_URL)!;
    assert.equal(page.zone, 'Deira');
    assert.equal(page.page, 1);
    assert.equal(page.nbPages, 1);
    assert.equal(page.nbHits, 60);
    assert.equal(page.outlets.length, 60);
    const first = page.outlets[0];
    assert.equal(first.outletCode, 'LBKLGHITM3');
    assert.equal(first.name, 'ALBAIK - Al Ghurair');
    assert.deepEqual(first.cuisines, ['Fried Chicken', 'Fast Food', 'Seafood', 'Sandwiches']);
    assert.equal(first.rating, 4.5);
    assert.equal(first.ratingCount, 34493);
    assert.equal(first.minimumOrder, 10);
    assert.equal(first.deliveryTime, '35-45');
    assert.deepEqual(first.offerLabels, ['10 Double Baik Combo', 'Free Delivery']);
    assert.equal(new Set(page.outlets.map(o => o.outletCode)).size, 60);
  });

  test('candidates', () => {
    const out = candidatesFromNoonFoodListing(LISTING, LISTING_URL)!;
    assert.equal(out.candidates.length + out.excluded.length, 60);
    assert.equal(out.totalVendors, 60);
    const c = out.candidates[0];
    assert.deepEqual(c, {
      platform: 'noon-food',
      platformRestaurantId: 'LBKLGHITM3',
      name: 'ALBAIK - Al Ghurair',
      url: 'https://food.noon.com/uae-en/outlet/LBKLGHITM3/',
      rating: 4.5,
      ratingCount: 34493,
      cuisines: ['Fried Chicken', 'Fast Food', 'Seafood', 'Sandwiches'],
      sourceUrl: LISTING_URL,
      offerLabels: ['10 Double Baik Combo', 'Free Delivery'],
    });
    assert.ok(out.candidates.every(x => noonFoodAdapter.matchesUrl(x.url)));
  });

  test('non-listing input → null', () => {
    assert.equal(parseNoonFoodListing(SHELL), null);
    assert.equal(parseNoonFoodListing('{broken'), null);
    assert.equal(parseNoonFoodListing('{"results":{}}'), null);
    assert.equal(candidatesFromNoonFoodListing(BODY.en, LISTING_URL), null);
    assert.deepEqual(parseNoonFoodListing('{"results":[{"type":"outlet","outletCode":"bad code"},{"type":"outlet","name":"x"}, 5]}')!.outlets, []);
  });
});
