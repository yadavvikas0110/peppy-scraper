import type { StableSourceIdentity } from '../../dining.source-key';
import type { DiningLocale } from '../../dining.types';
import type { NormalizedOffer, PlatformOffers } from '../../offers/offer.types';
import type { DiningPlatformAdapter, PlatformIdentityInputs, PlatformParseContext } from '../platform.types';
import { hasNoonFoodMenuData, parseNoonFoodMenu, readNoonFoodOutletData } from './noon-food.parser';
import type { NoonFoodParseResult, NoonFoodRequestOptions } from './noon-food.types';
import {
  detectNoonFoodLocale,
  isNoonFoodMenuUrl,
  NOON_FOOD_MENU_API_URL,
  readNoonFoodDeliveryPoint,
  readNoonFoodOutletCode,
  toNoonFoodLocaleUrl,
} from './noon-food.urls';

/*
 * noon Food (UAE) adapter.
 *
 * The outlet page is a client-rendered shell (its __NEXT_DATA__ holds only translations, and a rendered
 * Scrape.do browser stays on the loading spinner), so the menu is read from the JSON endpoint the page itself
 * calls: POST …/consumer/restaurant/outlet/details/guest. Measured with Scrape.do (2026-11-27):
 *   - datacenter (plain) POST with the app headers: 502 ROTATION_FAILED (not charged), twice
 *   - super=true + extraHeaders: 200 with the full menu, 10 credits per request (EN, AR and a second outlet)
 *   - POST without the app headers: 400 from noon (1 credit)
 * So the request is super=true + geoCode=ae + the app's own API headers (sent via Scrape.do extraHeaders) + JSON body.
 *
 * WIRING NOTE: the shared Scrape.do client only sends GETs to the URL the pipeline passes. Until it forwards
 * `method`/`body` and the pipeline fetches `getFetchUrl()` instead of the outlet URL, this adapter can parse and
 * map menus but the pipeline cannot fetch them. Discovery (noon-food.listing.ts) is a plain GET and works today.
 */

export const NOON_FOOD_API_LOCALE: Record<DiningLocale, string> = { en: 'en-ae', ar: 'ar-ae' };

// The site's own API client headers (noon web app: x-mp, x-experience, x-platform, x-content, x-locale).
export function noonFoodApiHeaders(locale: DiningLocale): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-locale': NOON_FOOD_API_LOCALE[locale],
    'x-mp': 'noon',
    'x-experience': 'food',
    'x-platform': 'web',
    'x-content': 'desktop',
  };
}

// The JSON body of the menu request. Coordinates are degrees × 1e7, as the web app sends them.
export function noonFoodMenuRequestBody(url: string): string {
  const outletCode = readNoonFoodOutletCode(url);
  if (!outletCode) throw new Error('Not a noon Food outlet URL');
  const point = readNoonFoodDeliveryPoint(url);
  return JSON.stringify({
    addressLat: Math.round(point.lat * 1e7),
    addressLng: Math.round(point.lng * 1e7),
    deliveryType: 'default',
    outletCode,
  });
}

// The URL Scrape.do must request for an outlet page URL (the menu API, not the HTML shell).
export function getNoonFoodFetchUrl(_url: string, _locale: DiningLocale): string {
  return NOON_FOOD_MENU_API_URL;
}

export function getNoonFoodFetchOptions(url: string, locale: DiningLocale): NoonFoodRequestOptions {
  return {
    super: true,
    geoCode: 'ae',
    targetHeaders: { mode: 'extra', headers: noonFoodApiHeaders(locale) },
    method: 'POST',
    body: noonFoodMenuRequestBody(url),
  };
}

// ─── Identity ────────────────────────────────────────────────────────────────
// Restaurant: noon outlet code (e.g. TMTCRSYYA2). The brand-level restaurantCode is shared by every outlet
//             of the brand and is never used.
// Category:   noon categoryCode → position. The synthetic "trending" (Bestselling) category is skipped.
// Item:       noon itemCode → position within its category. The same 160 item codes appear in the EN and AR
//             responses of the captured outlet.

export function getNoonFoodIdentityInputs(result: NoonFoodParseResult): PlatformIdentityInputs {
  const r = result.restaurant;
  const restaurant: StableSourceIdentity | null = r?.platformRestaurantId ? { kind: 'id', value: r.platformRestaurantId } : null;

  const categories = result.categories.map((c, categoryIndex) => ({
    categoryIndex,
    identity: c.platformCategoryId
      ? { kind: 'id' as const, value: c.platformCategoryId }
      : { kind: 'position' as const, value: c.sortOrder },
  }));

  const items: PlatformIdentityInputs['items'] = [];
  const unresolvedItemIndexes: number[] = [];
  result.items.forEach((item, itemIndex) => {
    if (item.platformItemId) {
      items.push({ itemIndex, identity: { kind: 'id', value: item.platformItemId }, categoryIndex: item.categoryIndex });
    } else if (item.categoryIndex !== undefined && item.positionInCategory !== undefined) {
      items.push({ itemIndex, identity: { kind: 'position', value: item.positionInCategory }, categoryIndex: item.categoryIndex });
    } else {
      unresolvedItemIndexes.push(itemIndex);
    }
  });

  return { restaurant, categories, items, unresolvedItemIndexes };
}

// ─── Offers ──────────────────────────────────────────────────────────────────
// data.discounts mixes restaurant offers with platform coupon codes (TASTY30, bank codes…). Only offers that
// apply without a code are restaurant offers; code coupons are skipped.

function stripMarkup(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/<[^>]*>/g, '').replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim();
  return text || undefined;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function extractNoonFoodOffers(body: string, context: PlatformParseContext): PlatformOffers | null {
  const data = readNoonFoodOutletData(body);
  if (!data) return null;
  const outletCode = typeof data.outletCode === 'string' ? data.outletCode : readNoonFoodOutletCode(context.sourceUrl);
  if (!outletCode) return null;
  const currency = data.countryCode === 'ae' ? 'AED' : undefined;
  const offers: NormalizedOffer[] = [];
  for (const d of Array.isArray(data.discounts) ? data.discounts : []) {
    if (typeof d !== 'object' || d === null) continue;
    const disc = d as Record<string, unknown>;
    const configs = (typeof disc.configs === 'object' && disc.configs !== null ? disc.configs : {}) as Record<string, unknown>;
    const generated = (typeof disc.generated === 'object' && disc.generated !== null ? disc.generated : {}) as Record<string, unknown>;
    const needsCode = disc.isAutoapplied !== true && typeof disc.couponCode === 'string' && disc.couponCode.trim() !== '';
    if (needsCode) continue;
    const type = typeof disc.discountType === 'string' ? disc.discountType : undefined;
    const percentage = positive(configs.percent);
    const base = {
      platformTypeName: type,
      minimumOrderValue: positive(configs.startPrice),
      maxDiscount: positive(configs.priceLimit),
      currency,
      title: stripMarkup(generated.displayMessage),
    };
    let offer: NormalizedOffer;
    if (type === 'delivery' && percentage === 100) offer = { type: 'FREE_DELIVERY', ...base };
    else if (type === 'percentage' && percentage !== undefined) offer = { type: 'PERCENT_OFF_MENU', percentage, ...base };
    else offer = { type: 'OTHER', percentage, ...base };
    offers.push(Object.fromEntries(Object.entries(offer).filter(([, v]) => v !== undefined)) as unknown as NormalizedOffer);
  }
  return { platformRestaurantId: outletCode, offers };
}

export type NoonFoodAdapter = DiningPlatformAdapter<NoonFoodParseResult> & {
  // Proposed hook: the URL Scrape.do fetches for a menu URL (see WIRING NOTE above).
  getFetchUrl(url: string, locale: DiningLocale): string;
  getFetchOptions(url: string, locale: DiningLocale): NoonFoodRequestOptions;
};

export const noonFoodAdapter: NoonFoodAdapter = {
  platform: 'noon-food',
  matchesUrl: isNoonFoodMenuUrl,
  detectLocale: detectNoonFoodLocale,
  toLocaleUrl: toNoonFoodLocaleUrl,
  getFetchUrl: getNoonFoodFetchUrl,
  getFetchOptions: getNoonFoodFetchOptions,
  // The plain request already uses super=true (the cheapest option that returned the menu); there is no costlier
  // request that helps, so no fallback is defined.
  isUsablePage: hasNoonFoodMenuData,
  parse: (body: string, context: PlatformParseContext) => parseNoonFoodMenu(body, context),
  getIdentityInputs: getNoonFoodIdentityInputs,
  getAlternateUrls: result => result.restaurant?.alternateUrls ?? {},
  extractOffers: extractNoonFoodOffers,
};
