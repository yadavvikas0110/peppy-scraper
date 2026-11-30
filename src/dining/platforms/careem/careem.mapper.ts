import { buildCategorySourceKey, buildMenuItemSourceKey, buildRestaurantSourceKey } from '../../dining.source-key';
import type { DiningLocale, DiningLocation, LocalizedText } from '../../dining.types';
import { stripUndefined } from '../../dining.object';
import {
  DiningMappedMenu,
  DiningMappingError,
  DiningMenuCategoryDto,
  DiningMenuItemClearableField,
  DiningMenuItemDto,
  DiningPlatformMapper,
  DiningRestaurantDto,
} from '../platform.mapper';
import type { PlatformParseWarning } from '../platform.types';
import { getCareemIdentityInputs } from './careem.adapter';
import type { CareemParseResult, CareemRawMenuItem } from './careem.types';

/*
 * Careem raw parse result → canonical Dining DTOs for the parse locale. Pure: no I/O.
 *
 *   - Keys: outlet ID, section ID, item ID (getCareemIdentityInputs + source-key helpers); never names.
 *   - `name` is the outlet name as Careem shows it ("Barbar"); the branch area ("Business Bay") goes to
 *     location.area. Careem shows no separate brand name.
 *   - Cuisines and location (area, city) come from the reference locale (EN) only.
 *   - Prices are major units (AED). `originalPrice` only when the payload reports a higher one.
 *   - Items in the synthetic "Bestsellers" section → isPopular. When the page has that section, the
 *     other items clear isPopular.
 *   - Item availability is not on the page: availabilityStatus 'unknown'. Restaurant isOpen comes from
 *     outlet.live.isAvailable when the page carries it.
 *   - Not mapped: delivery fee / delivery time / distance (computed for the city-centre default pin, not
 *     an address), modifiers (not on the page), item tags (always empty; meaning unverified).
 */

export const CAREEM_REFERENCE_LOCALE: DiningLocale = 'en';
export const CAREEM_MAX_REJECTED_RATIO = 0.1;

function localized(locale: DiningLocale, value: string | undefined): LocalizedText | undefined {
  return value === undefined ? undefined : { [locale]: value };
}

function mapRestaurant(result: CareemParseResult, warnings: PlatformParseWarning[]): DiningRestaurantDto {
  const r = result.restaurant;
  if (!r) throw new DiningMappingError('NO_RESTAURANT', 'No restaurant data was parsed from the page');
  if (!r.name) throw new DiningMappingError('MISSING_RESTAURANT_NAME', 'Restaurant name is missing');

  const identity = getCareemIdentityInputs(result).restaurant;
  if (!identity) throw new DiningMappingError('NO_RESTAURANT_IDENTITY', 'Restaurant has neither a Careem outlet ID nor a URL slug');
  let sourceKey: string;
  try {
    sourceKey = buildRestaurantSourceKey('careem', identity);
  } catch (err) {
    throw new DiningMappingError('INVALID_RESTAURANT_IDENTITY', (err as Error).message);
  }

  const itemCurrencies = new Set(result.items.map(i => i.currency));
  const currency = r.currency ?? (itemCurrencies.size === 1 ? [...itemCurrencies][0] : undefined);
  if (!currency) throw new DiningMappingError('MISSING_CURRENCY', 'Restaurant currency could not be determined');
  if (identity.kind === 'anchor') {
    warnings.push({ scope: 'restaurant', code: 'RESTAURANT_ANCHOR_IDENTITY', message: 'No Careem outlet ID on the page; identified by URL slug' });
  }

  const locale = result.locale;
  const isReference = locale === CAREEM_REFERENCE_LOCALE;
  const location: DiningLocation = stripUndefined({ city: r.location.city, area: r.location.area });

  return stripUndefined({
    platform: 'careem' as const,
    sourceKey,
    sourceKeyKind: identity.kind,
    platformRestaurantId: identity.kind === 'id' ? identity.value : undefined,
    slug: r.slug,
    name: { [locale]: r.name },
    url: { [locale]: r.url ?? result.sourceUrl },
    cuisines: isReference && r.cuisines.length ? [...r.cuisines] : undefined,
    location: isReference && Object.keys(location).length ? location : undefined,
    rating: r.rating,
    ratingCount: r.ratingCount,
    currency,
    isOpen: r.live?.isAvailable,
    imageUrl: r.imageUrl,
  });
}

function itemClearFields(item: CareemRawMenuItem, hasCategory: boolean): DiningMenuItemClearableField[] {
  // Every payload item carries description, originalPrice and imageUrl keys (empty = [0]), so absence is evidence.
  const clear: DiningMenuItemClearableField[] = [];
  if (item.description === undefined) clear.push('description');
  if (item.originalPrice === undefined) clear.push('originalPrice');
  if (item.imageUrl === undefined) clear.push('imageUrl');
  if (item.isBestseller === false) clear.push('isPopular');
  if (!hasCategory) clear.push('categoryId');
  return clear;
}

export function mapCareemMenu(result: CareemParseResult): DiningMappedMenu {
  const warnings: PlatformParseWarning[] = [...result.warnings];
  const locale = result.locale;
  const restaurant = mapRestaurant(result, warnings);
  const identity = getCareemIdentityInputs(result);
  const restaurantUrl = result.restaurant?.url ?? result.sourceUrl;

  const categoryKeys: Array<string | undefined> = [];
  const categories: DiningMenuCategoryDto[] = [];
  for (const { categoryIndex, identity: catIdentity } of identity.categories) {
    const c = result.categories[categoryIndex];
    try {
      const sourceKey = buildCategorySourceKey(restaurant.sourceKey, catIdentity);
      categoryKeys[categoryIndex] = sourceKey;
      categories.push(stripUndefined({
        sourceKey,
        sourceKeyKind: catIdentity.kind,
        platformCategoryId: catIdentity.kind === 'id' ? catIdentity.value : undefined,
        name: { [locale]: c.name },
        sortOrder: c.sortOrder,
      }));
    } catch (err) {
      warnings.push({ scope: 'category', categoryIndex, code: 'INVALID_CATEGORY_IDENTITY', message: (err as Error).message });
    }
  }

  let mapperRejected = 0;
  const reject = (item: CareemRawMenuItem, code: string, message: string) => {
    mapperRejected++;
    warnings.push({ scope: 'item', itemIndex: item.sourceIndex, code, message });
  };
  for (const index of identity.unresolvedItemIndexes) {
    reject(result.items[index], 'UNRESOLVED_IDENTITY', 'Item has no Careem ID and no category position');
  }

  const items: DiningMenuItemDto[] = [];
  const seenKeys = new Set<string>();
  for (const { itemIndex, identity: itemIdentity, categoryIndex } of identity.items) {
    const item = result.items[itemIndex];
    const categorySourceKey = categoryIndex !== undefined ? categoryKeys[categoryIndex] : undefined;
    let sourceKey: string;
    try {
      sourceKey = buildMenuItemSourceKey(restaurant.sourceKey, itemIdentity, categorySourceKey);
    } catch (err) {
      reject(item, 'INVALID_ITEM_IDENTITY', (err as Error).message);
      continue;
    }
    if (seenKeys.has(sourceKey)) {
      reject(item, 'DUPLICATE_SOURCE_KEY', `Another item on the page already uses ${sourceKey}`);
      continue;
    }
    seenKeys.add(sourceKey);

    items.push(stripUndefined({
      sourceKey,
      sourceKeyKind: itemIdentity.kind,
      platformItemId: itemIdentity.kind === 'id' ? itemIdentity.value : undefined,
      categorySourceKey,
      categoryName: categorySourceKey ? localized(locale, item.categoryName) : undefined,
      name: { [locale]: item.name },
      description: localized(locale, item.description),
      price: item.price,
      originalPrice: item.originalPrice,
      currency: item.currency,
      imageUrl: item.imageUrl,
      availabilityStatus: 'unknown' as const,
      isPopular: item.isBestseller ? true : undefined,
      calories: item.calories,
      sourceUrl: { [locale]: restaurantUrl },
      clear: itemClearFields(item, categorySourceKey !== undefined),
    }));
  }

  const itemsSeen = result.stats.itemsSeen - result.stats.duplicateItemEntries;
  const itemsRejected = result.stats.itemsRejected + mapperRejected;
  const reasons: string[] = [];
  if (result.dataSource !== 'astro-props') reasons.push('NO_MENU_DATA');
  if (items.length === 0) reasons.push('NO_ITEMS');
  if (itemsSeen > 0 && itemsRejected / itemsSeen > CAREEM_MAX_REJECTED_RATIO) reasons.push('TOO_MANY_REJECTED_ITEMS');
  if (categories.length < result.categories.length) reasons.push('CATEGORY_IDENTITY_MISSING');

  return {
    platform: 'careem',
    locale,
    sourceUrl: result.sourceUrl,
    restaurant,
    categories,
    items,
    completeness: { complete: reasons.length === 0, reasons, itemsSeen, itemsMapped: items.length, itemsRejected },
    warnings,
  };
}

export type CareemMapper = DiningPlatformMapper<CareemParseResult>;

export const careemMapper: CareemMapper = {
  platform: 'careem',
  map: mapCareemMenu,
};
