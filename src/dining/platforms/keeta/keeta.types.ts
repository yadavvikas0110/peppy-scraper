import type { DiningLocale } from '../../dining.types';
import type { PlatformParseWarning } from '../platform.types';

/*
 * Keeta (keeta-global.com) web pages, as captured through Scrape.do on 2026-11-27.
 *
 * The website is an SEO directory only. Its router knows four page kinds (HOME, CITY, AREA, CATEGORY), all
 * store listings; there is no restaurant or menu page. A store card is a <button> that opens the app through a
 * deep link (sailorc://keeta.com/marketTransfer/machpro?mach_bundle_name=mach_pro_sailor_c_shop&shopId=<id>),
 * so menus, items and prices are app-only. Only listings are parsed here.
 *
 * Listing data source: `window.INITIAL_PROPS = {…}` (server-side props) → _prefetchData, with the JSON-LD
 * ItemList (ids, names, images only) as a fallback.
 */

// `initial-props` → window.INITIAL_PROPS._prefetchData (full card data).
// `json-ld`       → the page's schema.org ItemList (id, name, image only).
// `none`          → neither is present/usable.
export type KeetaListingDataSource = 'initial-props' | 'json-ld' | 'none';

// _prefetchData.route.kind; the result kind tells whether the listing had stores.
export type KeetaRouteKind = 'HOME' | 'CITY' | 'AREA' | 'CATEGORY' | 'REDIRECT' | 'NOT_FOUND' | 'BLOCKED';
export type KeetaListingStatus = 'success' | 'empty' | 'unavailable' | 'not-found' | 'unknown';

export interface KeetaListingMerchant {
  // Keeta shop id (e.g. "1644167192"): the same on /en and /ar pages and the id the app deep link opens.
  id: string;
  // 0-based order on the page.
  position: number;
  // Display name in the page language (EN "Poke House, Jumeirah Lakes Towers - JLT" / AR "بوكي هاوس, ابراج بحيرات الجميرا").
  name: string;
  imageUrl?: string;
  // Card facts depend on the delivery location Keeta assumes for the page; raw text is kept with the parsed value.
  deliveryTimeText?: string;
  deliveryTimeMin?: number;
  deliveryTimeMax?: number;
  deliveryFeeText?: string;
  // AED; 0 when the card says free delivery.
  deliveryFee?: number;
  isFreeDelivery?: boolean;
  distanceText?: string;
  distanceKm?: number;
}

// Cuisine filters shown on a listing (?categoryId=<id> or …/<id>/<slug>).
export interface KeetaListingCuisine {
  id: string;
  slug?: string;
  name: string;
  imageUrl?: string;
}

export interface KeetaListingPlace {
  id: string;
  slug?: string;
  name?: string;
}

export interface KeetaListingPage {
  platform: 'keeta';
  locale: DiningLocale;
  // e.g. "AE"
  region?: string;
  sourceUrl: string;
  canonicalUrl?: string;
  alternateUrls: Partial<Record<DiningLocale, string>>;
  dataSource: KeetaListingDataSource;
  routeKind?: KeetaRouteKind | string;
  status: KeetaListingStatus;
  city?: KeetaListingPlace;
  area?: KeetaListingPlace;
  categoryId?: string;
  // 1-based.
  page: number;
  // As the page reports it. Not stable between requests (Dubai page 1 said 2, page 2 said 3), so it is a hint.
  totalPages?: number;
  merchants: KeetaListingMerchant[];
  cuisines: KeetaListingCuisine[];
  warnings: PlatformParseWarning[];
}

// A city link from the country landing page (/AE/en/wst → market.cities).
export interface KeetaCity {
  id: string;
  slug: string;
  name: string;
  // Page 1 listing URL in the landing page's locale.
  url: string;
}
