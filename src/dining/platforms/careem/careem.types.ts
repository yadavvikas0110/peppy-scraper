import type { DiningLocale } from '../../dining.types';
import type { PlatformParseWarning } from '../platform.types';

// Raw DTOs: what a Careem Food outlet page actually provides, in the page's own language.
// Optional means "not reliably present on the source"; nothing is filled with guessed values.

// `astro-props` → <astro-island component-export="OutletHero" props="…"> → outlet (the only menu source).
// `none`        → the island is missing/unusable; only page metadata (canonical, hreflang, title) is
//                 read and no menu items are produced. The server-rendered item cards are not parsed.
export type CareemDataSource = 'astro-props' | 'none';

// outlet.live: present on some outlet pages only. Times, distance and fee are computed for the page's
// default delivery pin (the city centre, `twin.pin`), not for a customer address.
export interface CareemRawLive {
  isAvailable?: boolean;
  statusMessage?: string;
  prepTimeMinutes?: number;
  deliveryTimeMin?: number;
  deliveryTimeMax?: number;
  deliveryTimeUnit?: string;
  distanceKm?: number;
  deliveryFee?: number;
}

export interface CareemRawLocation {
  // outlet.location: the outlet's own area ("Business Bay" / "الخليج التجاري"), localized.
  area?: string;
  // twin.city.name or the service area of the page (localized).
  city?: string;
  // City slug from the URL / service area (e.g. "dubai"); locale-neutral.
  citySlug?: string;
  platformCityId?: number;
}

export interface CareemRawRestaurant {
  // Careem outlet ID (`outlet.id`, also the number at the end of the URL slug), identical on the
  // /en-ae and /ar-ae pages. This is the source restaurant identity.
  platformRestaurantId?: string;
  // Brand slug (`outlet.slug`, e.g. "barbar"), shared by every outlet of the brand. Never an identity.
  brandSlug?: string;
  // URL slug segment including the ID (e.g. "barbar-1037932"); locale-neutral.
  slug?: string;
  // Outlet display name (`outlet.name`, e.g. "Barbar"). Careem shows the branch area separately.
  name?: string;
  // Locale-specific canonical page URL (link[rel=canonical]).
  url?: string;
  sourceUrl: string;
  alternateUrls: Partial<Record<DiningLocale, string>>;
  currency?: string;
  // Cuisine labels in the page language ("Lebanese" / "لبناني").
  cuisines: string[];
  rating?: number;
  ratingCount?: number;
  imageUrl?: string;
  logoUrl?: string;
  isCareemPlus?: boolean;
  // outlet.promotion, kept raw: no fetched page carried one, so its shape is unverified.
  promotionRaw?: unknown;
  live?: CareemRawLive;
  location: CareemRawLocation;
}

export interface CareemRawCategory {
  // Careem menu section ID (`menu[].id`).
  platformCategoryId?: string;
  name: string;
  // 0-based display order among real menu sections (synthetic sections excluded).
  sortOrder: number;
}

export interface CareemRawMenuItem {
  // Position of the entry in the page's section → item traversal.
  sourceIndex: number;
  // Careem item ID (`items[].id`).
  platformItemId?: string;
  categoryIndex?: number;
  platformCategoryId?: string;
  categoryName?: string;
  positionInCategory?: number;
  name: string;
  description?: string;
  // Major currency units (AED 36 → 36), as displayed.
  price: number;
  // Only when the payload reports a higher pre-discount price.
  originalPrice?: number;
  discountPercentage?: number;
  currency: string;
  imageUrl?: string;
  calories?: number;
  // items[].tags as given (always empty on the captured pages; meaning unverified, not mapped).
  tags: string[];
  // Listed in the synthetic "Bestsellers" section.
  isBestseller?: boolean;
  sourceUrl: string;
}

export interface CareemParseStats {
  itemsSeen: number;
  itemsParsed: number;
  itemsRejected: number;
  // Entries in synthetic sections (e.g. "Bestsellers", id 2): duplicates of real items, skipped.
  syntheticSectionEntries: number;
  // Repeated item IDs across real sections (the first occurrence is kept).
  duplicateItemEntries: number;
}

export interface CareemParseResult {
  platform: 'careem';
  locale: DiningLocale;
  // Locale declared by the page (<html lang="en-AE">), when present.
  detectedLocale?: DiningLocale;
  sourceUrl: string;
  dataSource: CareemDataSource;
  restaurant: CareemRawRestaurant | null;
  categories: CareemRawCategory[];
  items: CareemRawMenuItem[];
  warnings: PlatformParseWarning[];
  stats: CareemParseStats;
}
