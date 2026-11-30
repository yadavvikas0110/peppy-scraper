import { stripUndefined } from '../../dining.object';
import {
  buildCategorySourceKey,
  buildMenuItemSourceKey,
  buildRestaurantSourceKey,
} from '../../dining.source-key';
import type { DiningLocale, DiningLocation, LocalizedText, MenuModifierGroup, MenuModifierOption } from '../../dining.types';
import { validateModifierGroup } from '../../dining.validator';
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
import { getNoonFoodIdentityInputs } from './noon-food.adapter';
import type { NoonFoodParseResult, NoonFoodRawMenuItem, NoonFoodRawModifierGroup } from './noon-food.types';

/*
 * noon Food raw parse result → canonical Dining DTOs for the parse locale. Pure: no I/O.
 *
 *   - Keys come from getNoonFoodIdentityInputs() + the source-key helpers (outlet code, category code, item code);
 *     never from names, prices or image URLs. Unkeyable items are rejected with a warning.
 *   - Localized fields contain only `result.locale`.
 *   - Cuisine labels and location (address, coordinates) come from the reference locale (EN) only.
 *   - Prices are in major units (AED). A discountPrice below the price becomes price + originalPrice.
 *   - Availability: noon's `isOos` → 'unavailable' / 'available'; no flag → 'unknown'.
 *   - Popularity: items in noon's "Bestselling" (trending) category are isPopular.
 *   - Modifiers: the response embeds the full groups (names, min/max, options with extra price), so they are mapped.
 *   - Not provided: delivery fee / minimum order / delivery time / serviceability (they depend on the guest delivery
 *     point of the request), calories.
 */

export const NOON_FOOD_REFERENCE_LOCALE: DiningLocale = 'en';
// More rejected items than this (share of items seen) makes a scrape incomplete.
export const NOON_FOOD_MAX_REJECTED_RATIO = 0.1;

function localized(locale: DiningLocale, value: string | undefined): LocalizedText | undefined {
  return value === undefined ? undefined : { [locale]: value };
}

function mapRestaurant(result: NoonFoodParseResult): DiningRestaurantDto {
  const r = result.restaurant;
  if (!r) throw new DiningMappingError('NO_RESTAURANT', 'No restaurant data was parsed from the response');
  if (!r.name) throw new DiningMappingError('MISSING_RESTAURANT_NAME', 'Restaurant name is missing');

  const identity = getNoonFoodIdentityInputs(result).restaurant;
  if (!identity) throw new DiningMappingError('NO_RESTAURANT_IDENTITY', 'Restaurant has no noon outlet code');

  let sourceKey: string;
  try {
    sourceKey = buildRestaurantSourceKey('noon-food', identity);
  } catch (err) {
    throw new DiningMappingError('INVALID_RESTAURANT_IDENTITY', (err as Error).message);
  }

  const itemCurrencies = new Set(result.items.map(i => i.currency));
  const currency = r.currency ?? (itemCurrencies.size === 1 ? [...itemCurrencies][0] : undefined);
  if (!currency) throw new DiningMappingError('MISSING_CURRENCY', 'Restaurant currency could not be determined');

  const locale = result.locale;
  const isReference = locale === NOON_FOOD_REFERENCE_LOCALE;
  const location: DiningLocation = stripUndefined({
    address: r.location.address,
    lat: r.location.lat,
    lng: r.location.lng,
  });
  const status = r.operatingStatusCode;

  return stripUndefined({
    platform: 'noon-food' as const,
    sourceKey,
    sourceKeyKind: identity.kind,
    platformRestaurantId: identity.value,
    name: { [locale]: r.name },
    url: { [locale]: r.url ?? result.sourceUrl },
    cuisines: isReference && r.cuisines.length ? [...r.cuisines] : undefined,
    location: isReference && Object.keys(location).length ? location : undefined,
    rating: r.rating,
    ratingCount: r.ratingCount,
    ratingCountText: r.ratingCountText && r.ratingCountText !== String(r.ratingCount ?? '') ? r.ratingCountText : undefined,
    currency,
    // Only the explicit states; "not_serviceable_…" describes the request's guest location, not the outlet.
    isOpen: status === 'open' ? true : status === 'closed' ? false : undefined,
    imageUrl: r.imageUrl,
  });
}

function mapModifiers(
  groups: NoonFoodRawModifierGroup[],
  locale: DiningLocale,
  currency: string,
  itemIndex: number,
  warnings: PlatformParseWarning[]
): MenuModifierGroup[] {
  const out: MenuModifierGroup[] = [];
  for (const g of groups) {
    const options: MenuModifierOption[] = g.options.map(o => stripUndefined({
      optionId: o.optionId,
      name: { [locale]: o.name },
      priceDelta: o.priceDelta,
      currency: o.priceDelta !== undefined ? currency : undefined,
      isAvailable: o.isAvailable,
    }));
    const group: MenuModifierGroup = stripUndefined({
      groupId: g.groupId,
      name: { [locale]: g.name },
      description: localized(locale, g.description),
      required: g.minSelections !== undefined ? g.minSelections > 0 : undefined,
      minSelections: g.minSelections,
      maxSelections: g.maxSelections,
      options,
    });
    const check = validateModifierGroup(group);
    if (!check.valid) {
      warnings.push({
        scope: 'item', itemIndex, code: 'INVALID_MODIFIER_GROUP', field: 'modifiers',
        message: `Modifier group ${g.groupId ?? g.name} dropped: ${check.issues.map(i => `${i.path} ${i.message}`).join('; ')}`,
      });
      continue;
    }
    out.push(group);
  }
  return out;
}

function itemClearFields(item: NoonFoodRawMenuItem, hasCategory: boolean): DiningMenuItemClearableField[] {
  // The response always carries itemDesc, discountPrice, image and the modifier list, so their absence is evidence.
  const clear: DiningMenuItemClearableField[] = [];
  if (item.description === undefined) clear.push('description');
  if (item.originalPrice === undefined) clear.push('originalPrice');
  if (item.imageUrl === undefined) clear.push('imageUrl');
  if (!item.isPopular) clear.push('isPopular');
  if (!item.hasModifiers) clear.push('hasModifiers');
  if (!hasCategory) clear.push('categoryId');
  return clear;
}

export function mapNoonFoodMenu(result: NoonFoodParseResult): DiningMappedMenu {
  const warnings: PlatformParseWarning[] = [...result.warnings];
  const locale = result.locale;
  const restaurant = mapRestaurant(result);
  const identity = getNoonFoodIdentityInputs(result);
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
  const reject = (item: NoonFoodRawMenuItem, code: string, message: string) => {
    mapperRejected++;
    warnings.push({ scope: 'item', itemIndex: item.sourceIndex, code, message });
  };
  for (const index of identity.unresolvedItemIndexes) {
    reject(result.items[index], 'UNRESOLVED_IDENTITY', 'Item has no noon item code and no category position');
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

    const modifiers = item.modifiers.length ? mapModifiers(item.modifiers, locale, item.currency, item.sourceIndex, warnings) : undefined;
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
      isAvailable: item.isAvailable,
      availabilityStatus: item.isAvailable === undefined ? 'unknown' as const : item.isAvailable ? 'available' as const : 'unavailable' as const,
      isPopular: item.isPopular || undefined,
      dietaryTags: item.dietaryTags.length ? [...item.dietaryTags] : undefined,
      modifiers: modifiers && modifiers.length ? modifiers : undefined,
      hasModifiers: item.hasModifiers || undefined,
      sourceUrl: { [locale]: restaurantUrl },
      clear: itemClearFields(item, categorySourceKey !== undefined),
    }));
  }

  const itemsSeen = result.stats.itemsSeen - result.stats.duplicateItemEntries;
  const itemsRejected = result.stats.itemsRejected + mapperRejected;
  const reasons: string[] = [];
  if (result.dataSource !== 'api-json') reasons.push('NO_MENU_DATA');
  if (items.length === 0) reasons.push('NO_ITEMS');
  if (itemsSeen > 0 && itemsRejected / itemsSeen > NOON_FOOD_MAX_REJECTED_RATIO) reasons.push('TOO_MANY_REJECTED_ITEMS');
  if (categories.length < result.categories.length) reasons.push('CATEGORY_IDENTITY_MISSING');
  if (result.warnings.some(w => w.code === 'PARTIAL_MENU' || w.code === 'CATEGORY_PAGINATED')) reasons.push('PARTIAL_MENU');
  if (result.warnings.some(w => w.code === 'RESTAURANT_ID_MISMATCH')) reasons.push('RESTAURANT_ID_MISMATCH');

  return {
    platform: 'noon-food',
    locale,
    sourceUrl: result.sourceUrl,
    restaurant,
    categories,
    items,
    completeness: { complete: reasons.length === 0, reasons, itemsSeen, itemsMapped: items.length, itemsRejected },
    warnings,
  };
}

export type NoonFoodMapper = DiningPlatformMapper<NoonFoodParseResult>;

export const noonFoodMapper: NoonFoodMapper = {
  platform: 'noon-food',
  map: mapNoonFoodMenu,
};
