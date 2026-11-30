import type { ScrapeDoRequestOptions } from '../../../shared/scrapedo/scrapedo.types';
import type { DiningLocale } from '../../dining.types';
import type { PlatformParseWarning } from '../platform.types';

/*
 * Raw DTOs: what a noon Food outlet menu provides, in the response's own language.
 * Optional means "not reliably present on the source" — never filled with guessed values.
 *
 * Source: the outlet page (https://food.noon.com/uae-en/outlet/<outletCode>/) is a client-rendered Next.js
 * shell; its __NEXT_DATA__ carries only translations. The menu comes from the site's own JSON endpoint
 *   POST https://food.noon.com/_svc/mp-food-api-mpnoon/consumer/restaurant/outlet/details/guest
 *   body {addressLat, addressLng (degrees × 1e7), deliveryType: "default", outletCode}
 *   headers x-locale (en-ae | ar-ae), x-mp: noon, x-experience: food, x-platform: web, x-content: desktop
 * whose response body ({status: "success", data: {...}}) is what the parser reads.
 */

// `api-json` → the outlet details JSON (the only menu source).
// `none`     → anything else (the HTML shell, an error body, malformed JSON): no menu is produced.
export type NoonFoodDataSource = 'api-json' | 'none';

export interface NoonFoodRawLocation {
  // Street address as noon shows it (the AR response also returns it in English).
  address?: string;
  // noon city code ("auh", "dxb"…), not a display name.
  cityCode?: string;
  // Outlet coordinates (outletLat/outletLng are degrees × 1e7).
  lat?: number;
  lng?: number;
}

export interface NoonFoodRawRestaurant {
  // noon outlet code (`data.outletCode`, the code in /outlet/<code>/), identical in EN and AR. Source identity.
  platformRestaurantId?: string;
  // Brand-level code (`data.restaurantCode`), shared by every outlet of the brand. Never an identity.
  platformBrandId?: string;
  menuCode?: string;
  name?: string;
  // Locale-specific outlet page URL (built from the outlet code; noon publishes no hreflang links).
  url?: string;
  sourceUrl: string;
  alternateUrls: Partial<Record<DiningLocale, string>>;
  currency?: string;
  countryCode?: string;
  // Cuisine labels in the response language (e.g. "Arabic" / "عربي").
  cuisines: string[];
  // ratingScore is null for outlets with few ratings.
  rating?: number;
  ratingCount?: number;
  ratingCountText?: string;
  // Everything below depends on the delivery address in the request (a fixed guest location), kept raw, not mapped.
  deliveryFeeRaw?: number;
  minimumOrderRaw?: number;
  deliveryTimeRaw?: string;
  isServiceableRaw?: boolean;
  isAcceptingOrdersRaw?: boolean;
  // e.g. "open", "closed", "not_serviceable_pickup_available".
  operatingStatusCode?: string;
  priceRange?: string;
  imageUrl?: string;
  logoUrl?: string;
  location: NoonFoodRawLocation;
}

export interface NoonFoodRawCategory {
  // noon category code (`menu.categories[].categoryCode`, e.g. "C561788447A").
  platformCategoryId?: string;
  name: string;
  // 0-based display order among real menu categories (the synthetic "trending" category is excluded).
  sortOrder: number;
}

export interface NoonFoodRawModifierOption {
  // The option's own item code (itemType "modifier").
  optionId?: string;
  name: string;
  // Extra charge on top of the item price, in major units (0 = included).
  priceDelta?: number;
  isAvailable?: boolean;
}

export interface NoonFoodRawModifierGroup {
  groupId?: string;
  name: string;
  description?: string;
  minSelections?: number;
  maxSelections?: number;
  options: NoonFoodRawModifierOption[];
}

export interface NoonFoodRawMenuItem {
  // Position of the entry in the page's category → item traversal.
  sourceIndex: number;
  // noon item code (`menu.items[].itemCode`, e.g. "I637260921A"), identical in EN and AR.
  platformItemId?: string;
  categoryIndex?: number;
  platformCategoryId?: string;
  categoryName?: string;
  positionInCategory?: number;
  name: string;
  description?: string;
  // Major currency units (AED 73 → 73). The discounted price when noon reports one.
  price: number;
  originalPrice?: number;
  currency: string;
  imageUrl?: string;
  // `isOos`: noon's own out-of-stock flag. undefined when the field is absent.
  isAvailable?: boolean;
  // Listed in noon's synthetic "Bestselling" (categoryType "trending") category.
  isPopular?: boolean;
  // `dietType` ("veg", "non_veg", "egg") plus any string dietTags.
  dietaryTags: string[];
  modifiers: NoonFoodRawModifierGroup[];
  // The item references modifier groups (true even if a referenced group is missing from the response).
  hasModifiers: boolean;
  sourceUrl: string;
}

export interface NoonFoodParseStats {
  // Item entries listed in real categories.
  itemsSeen: number;
  itemsParsed: number;
  itemsRejected: number;
  // Entries of the synthetic "trending" category (duplicates of real items).
  syntheticCategoryEntries: number;
  // Item codes repeated across real categories (the first occurrence is kept).
  duplicateItemEntries: number;
  // Main items in menu.items that no listed category shows (hidden/inactive categories); not imported.
  hiddenItems: number;
  itemsWithModifiers: number;
}

export interface NoonFoodParseResult {
  platform: 'noon-food';
  locale: DiningLocale;
  // Locale inferred from the response text (Arabic script in names), when it is clear.
  detectedLocale?: DiningLocale;
  sourceUrl: string;
  dataSource: NoonFoodDataSource;
  restaurant: NoonFoodRawRestaurant | null;
  categories: NoonFoodRawCategory[];
  items: NoonFoodRawMenuItem[];
  // Raw `data.discounts` entries, for extractOffers.
  discounts: unknown[];
  warnings: PlatformParseWarning[];
  stats: NoonFoodParseStats;
}

/*
 * What a noon Food menu request needs on top of the current ScrapeDoRequestOptions: an HTTP method and a
 * JSON body. Until the shared Scrape.do client forwards `method`/`body`, these fields are ignored there (see
 * the wiring notes in noon-food.adapter.ts).
 */
export interface NoonFoodRequestOptions extends ScrapeDoRequestOptions {
  method: 'POST';
  body: string;
}
