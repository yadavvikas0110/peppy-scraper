import { DINING_LOCALES, DiningLocale } from '../../dining.types';
import type { PlatformParseContext, PlatformParseWarning } from '../platform.types';
import type {
  NoonFoodParseResult,
  NoonFoodRawCategory,
  NoonFoodRawMenuItem,
  NoonFoodRawModifierGroup,
  NoonFoodRawRestaurant,
} from './noon-food.types';
import {
  isNoonFoodOutletCode,
  noonFoodImageUrl,
  readNoonFoodOutletCode,
  toNoonFoodLocaleUrl,
} from './noon-food.urls';

/*
 * Pure noon Food menu parser: outlet details JSON in, raw DTOs + warnings out.
 * No network, no database, no globals; the same input always yields the same output.
 *
 * Source: the outlet details response {status: "success", data}:
 *   data.outletCode / restaurantCode / name / cuisines / ratingScore / ratingCount / media / address / outletLat,Lng
 *   data.menu.categories[]  display order; categoryType "trending" is the synthetic "Bestselling" category;
 *                           each lists its item codes (`items: string[]`)
 *   data.menu.items[]       every item of the menu: itemType "main" (dishes) and "modifier" (option items),
 *                           price in major units, image key, isOos, modifier group codes
 *   data.menu.modifiers[]   modifier groups (min/max, options → modifier item codes + extra price)
 * Categories decide what is on the menu: main items no listed category shows (inactive categories) are not imported.
 * Anything else (the HTML shell, an error body) gives dataSource "none" and no items.
 */

type Obj = Record<string, unknown>;

const BIDI_CONTROLS = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const ARABIC_RE = /[\u0600-\u06FF]/;
// Private-use icon-font glyphs noon uses for symbols (e.g. the dirham sign); never meaningful text.
const ICON_GLYPHS = /[\uE000-\uF8FF]/g;
const CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const COUNTRY_CURRENCY: Record<string, string> = { ae: 'AED', sa: 'SAR', eg: 'EGP' };
const SYNTHETIC_CATEGORY_TYPES = new Set(['trending']);

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(BIDI_CONTROLS, '').replace(ICON_GLYPHS, '').replace(/\s+/g, ' ').trim();
  return text === '' ? undefined : text;
}

function code(value: unknown): string | undefined {
  return typeof value === 'string' && CODE_RE.test(value.trim()) ? value.trim() : undefined;
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

function coordinate(value: unknown, limit: number): number | undefined {
  const n = num(value);
  if (n === undefined || n === 0) return undefined;
  // noon sends degrees × 1e7 as integers.
  const deg = Math.abs(n) > 1000 ? n / 1e7 : n;
  return Math.abs(deg) <= limit ? Math.round(deg * 1e7) / 1e7 : undefined;
}

// Parses the response body; null when it is not the outlet details JSON.
export function readNoonFoodOutletData(body: string): Obj | null {
  if (typeof body !== 'string') return null;
  const text = body.trim();
  if (!text.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(parsed) || !isObj(parsed.data)) return null;
  if (parsed.status !== undefined && parsed.status !== 'success') return null;
  const data = parsed.data;
  if (!isObj(data.menu) || !Array.isArray(data.menu.categories) || !Array.isArray(data.menu.items)) return null;
  return data;
}

export function hasNoonFoodMenuData(body: string): boolean {
  const data = readNoonFoodOutletData(body);
  return !!data && ((data.menu as Obj).items as unknown[]).length > 0;
}

function alternateUrls(outletUrl: string | undefined): Partial<Record<DiningLocale, string>> {
  if (!outletUrl) return {};
  const out: Partial<Record<DiningLocale, string>> = {};
  for (const l of DINING_LOCALES) out[l] = toNoonFoodLocaleUrl(outletUrl, l).split('?')[0];
  return out;
}

function parseRestaurant(data: Obj, ctx: PlatformParseContext, warnings: PlatformParseWarning[]): NoonFoodRawRestaurant {
  const outletCode = code(data.outletCode);
  const urlCode = readNoonFoodOutletCode(ctx.sourceUrl);
  if (!outletCode || !isNoonFoodOutletCode(outletCode)) {
    warnings.push({ scope: 'restaurant', code: 'MISSING_RESTAURANT_ID', field: 'data.outletCode', message: 'Outlet code not found in the menu response' });
  } else if (urlCode && urlCode !== outletCode) {
    warnings.push({
      scope: 'restaurant', code: 'RESTAURANT_ID_MISMATCH', field: 'data.outletCode',
      message: `Response outlet ${outletCode} differs from the requested outlet ${urlCode}`,
    });
  }
  const platformRestaurantId = outletCode && isNoonFoodOutletCode(outletCode) ? outletCode : urlCode;

  const countryCode = cleanText(data.countryCode)?.toLowerCase();
  const currency = countryCode ? COUNTRY_CURRENCY[countryCode] : undefined;
  if (!currency) {
    warnings.push({ scope: 'restaurant', code: 'MISSING_CURRENCY', field: 'data.countryCode', message: `Menu currency unknown for country "${countryCode ?? ''}"` });
  }

  const media = isObj(data.media) ? data.media : {};
  const firstImage = Array.isArray(media.images) ? media.images[0] : undefined;
  const rating = num(data.ratingScore);
  const ratingCount = num(data.ratingCount);
  const url = platformRestaurantId
    ? toNoonFoodLocaleUrl(`https://food.noon.com/outlet/${platformRestaurantId}/`, ctx.locale)
    : undefined;

  const location = {
    address: cleanText(data.address),
    cityCode: cleanText(data.cityCode) ?? cleanText(data.cityName),
    lat: coordinate(data.outletLat, 90),
    lng: coordinate(data.outletLng, 180),
  };
  if ((location.lat === undefined) !== (location.lng === undefined)) {
    location.lat = undefined;
    location.lng = undefined;
    warnings.push({ scope: 'restaurant', code: 'INVALID_COORDINATES', field: 'data.outletLat', message: 'Outlet coordinates are incomplete' });
  }

  return {
    platformRestaurantId,
    platformBrandId: code(data.restaurantCode) ?? code(data.brandIdentifier),
    menuCode: code(data.menuCode),
    name: cleanText(data.name),
    url,
    sourceUrl: ctx.sourceUrl,
    alternateUrls: alternateUrls(url),
    currency,
    countryCode,
    cuisines: Array.isArray(data.cuisines) ? data.cuisines.map(cleanText).filter((c): c is string => c !== undefined) : [],
    rating: rating !== undefined && rating > 0 && rating <= 5 ? rating : undefined,
    ratingCount: ratingCount !== undefined && Number.isInteger(ratingCount) && ratingCount > 0 ? ratingCount : undefined,
    ratingCountText: cleanText(data.ratingDisplayCount),
    deliveryFeeRaw: num(data.deliveryFee),
    minimumOrderRaw: num(data.minOrder),
    deliveryTimeRaw: cleanText(data.minutesToDeliver),
    isServiceableRaw: typeof data.isServiceable === 'boolean' ? data.isServiceable : undefined,
    isAcceptingOrdersRaw: typeof data.isAcceptingOrders === 'boolean' ? data.isAcceptingOrders : undefined,
    operatingStatusCode: cleanText(data.operatingStatusCode),
    priceRange: cleanText(data.priceRange),
    imageUrl: noonFoodImageUrl(media.heroImage) ?? noonFoodImageUrl(firstImage),
    logoUrl: noonFoodImageUrl(media.logoImage),
    location,
  };
}

function parseModifierGroups(
  groupCodes: unknown,
  ctx: { groups: Map<string, Obj>; items: Map<string, Obj>; sourceIndex: number },
  warnings: PlatformParseWarning[]
): { groups: NoonFoodRawModifierGroup[]; referenced: boolean } {
  const codes = Array.isArray(groupCodes) ? groupCodes.map(code).filter((c): c is string => c !== undefined) : [];
  const groups: NoonFoodRawModifierGroup[] = [];
  for (const groupId of codes) {
    const g = ctx.groups.get(groupId);
    const name = g ? cleanText(g.name) : undefined;
    if (!g || !name) {
      warnings.push({ scope: 'item', itemIndex: ctx.sourceIndex, code: 'MODIFIER_GROUP_NOT_FOUND', field: 'modifiers', message: `Modifier group ${groupId} is not in the menu response` });
      continue;
    }
    const options = (Array.isArray(g.options) ? g.options : []).filter(isObj).flatMap(o => {
      const optionId = code(o.itemCode);
      const optionItem = optionId ? ctx.items.get(optionId) : undefined;
      const optionName = optionItem ? cleanText(optionItem.name) : undefined;
      if (!optionName) return [];
      const priceDelta = num(o.price) ?? num(optionItem?.price);
      return [{
        optionId,
        name: optionName,
        priceDelta: priceDelta !== undefined && priceDelta >= 0 ? priceDelta : undefined,
        isAvailable: typeof optionItem?.isOos === 'boolean' ? !optionItem.isOos : undefined,
      }];
    });
    const min = num(g.minTotalOptions);
    const max = num(g.maxTotalOptions);
    groups.push({
      groupId,
      name,
      description: cleanText(g.modifierDesc),
      minSelections: min !== undefined && Number.isInteger(min) && min >= 0 ? min : undefined,
      maxSelections: max !== undefined && Number.isInteger(max) && max >= 1 ? max : undefined,
      options,
    });
  }
  return { groups, referenced: codes.length > 0 };
}

function parseItem(
  raw: Obj,
  ctx: { sourceIndex: number; currency: string | undefined; sourceUrl: string; groups: Map<string, Obj>; items: Map<string, Obj> },
  warnings: PlatformParseWarning[]
): NoonFoodRawMenuItem | { reject: { field: string; code: string; message: string } } {
  const name = cleanText(raw.name);
  if (!name) return { reject: { field: 'name', code: 'MISSING_NAME', message: 'Item has no name' } };

  const listed = num(raw.price);
  if (listed === undefined || listed < 0) {
    return { reject: { field: 'price', code: 'INVALID_PRICE', message: 'Item price is missing or not a non-negative number' } };
  }
  if (!ctx.currency) {
    return { reject: { field: 'price', code: 'INVALID_PRICE', message: 'Item price has no known currency' } };
  }

  // noon reports a discount as discountPrice (the price to pay) next to the regular price.
  let price = listed;
  let originalPrice: number | undefined;
  if (raw.discountPrice !== undefined && raw.discountPrice !== null) {
    const discounted = num(raw.discountPrice);
    if (discounted === undefined || discounted < 0) {
      warnings.push({ scope: 'item', itemIndex: ctx.sourceIndex, field: 'discountPrice', code: 'INVALID_DISCOUNT_PRICE', message: 'Discount price ignored: not a non-negative number' });
    } else if (discounted < listed) {
      price = discounted;
      originalPrice = listed;
    }
  }

  const imageUrl = noonFoodImageUrl(raw.image);
  if (!imageUrl && cleanText(raw.image)) {
    warnings.push({ scope: 'item', itemIndex: ctx.sourceIndex, field: 'image', code: 'INVALID_IMAGE_URL', message: 'Item image key is not a valid asset path' });
  }

  const dietaryTags = [
    cleanText(raw.dietType),
    ...(Array.isArray(raw.dietTags) ? raw.dietTags.map(cleanText) : []),
  ].filter((t): t is string => t !== undefined);

  const { groups, referenced } = parseModifierGroups(raw.modifiers, ctx, warnings);
  if (price === 0 && groups.some(g => (g.minSelections ?? 0) > 0)) {
    // e.g. "Sweet Corn Soup" 0 with a required Vegetable +20 / Chicken +22 choice: the real price is in the options.
    warnings.push({ scope: 'item', itemIndex: ctx.sourceIndex, field: 'price', code: 'PRICE_IN_REQUIRED_OPTIONS', message: 'Item price is 0; the price comes from a required option' });
  }

  return {
    sourceIndex: ctx.sourceIndex,
    platformItemId: code(raw.itemCode),
    name,
    description: cleanText(raw.itemDesc),
    price,
    originalPrice,
    currency: ctx.currency,
    imageUrl,
    isAvailable: typeof raw.isOos === 'boolean' ? !raw.isOos : undefined,
    dietaryTags: [...new Set(dietaryTags)],
    modifiers: groups,
    hasModifiers: referenced,
    sourceUrl: ctx.sourceUrl,
  };
}

function detectLocale(result: NoonFoodParseResult): DiningLocale | undefined {
  const texts = [result.restaurant?.name, ...result.categories.map(c => c.name), ...result.items.slice(0, 20).map(i => i.name)]
    .filter((t): t is string => !!t);
  if (texts.length === 0) return undefined;
  const arabic = texts.filter(t => ARABIC_RE.test(t)).length;
  if (arabic / texts.length >= 0.6) return 'ar';
  if (arabic / texts.length <= 0.1) return 'en';
  return undefined;
}

function parseMenu(data: Obj, ctx: PlatformParseContext, result: NoonFoodParseResult): void {
  const warnings = result.warnings;
  const restaurant = parseRestaurant(data, ctx, warnings);
  result.restaurant = restaurant;
  result.discounts = Array.isArray(data.discounts) ? data.discounts : [];

  const menu = data.menu as Obj;
  const rawItems = menu.items as unknown[];
  const items = new Map<string, Obj>();
  for (const it of rawItems) {
    const c = isObj(it) ? code(it.itemCode) : undefined;
    if (c && !items.has(c)) items.set(c, it as Obj);
  }
  const groups = new Map<string, Obj>();
  for (const g of Array.isArray(menu.modifiers) ? menu.modifiers : []) {
    const c = isObj(g) ? code(g.modifierCode) : undefined;
    if (c && !groups.has(c)) groups.set(c, g as Obj);
  }
  if (menu.isPartial === true || data.isPartialCategories === true) {
    warnings.push({ scope: 'page', code: 'PARTIAL_MENU', field: 'menu.isPartial', message: 'noon reports this menu response as partial' });
  }

  const popular = new Set<string>();
  const shown = new Set<string>();
  let sourceIndex = 0;

  (menu.categories as unknown[]).forEach((section, sectionIndex) => {
    if (!isObj(section)) {
      warnings.push({ scope: 'category', code: 'INVALID_CATEGORY', message: `Category #${sectionIndex} is not an object` });
      return;
    }
    const entries = Array.isArray(section.items) ? section.items : [];
    if (section.nextPageToken !== undefined && section.nextPageToken !== null) {
      warnings.push({ scope: 'category', code: 'CATEGORY_PAGINATED', field: 'nextPageToken', message: `Category #${sectionIndex} has more items than the response lists` });
    }
    const type = cleanText(section.categoryType);
    if (type && SYNTHETIC_CATEGORY_TYPES.has(type)) {
      result.stats.syntheticCategoryEntries += entries.length;
      for (const e of entries) {
        const c = code(typeof e === 'string' ? e : isObj(e) ? e.itemCode : undefined);
        if (c) popular.add(c);
      }
      return;
    }
    if (section.isActive === false) return;

    const categoryName = cleanText(section.name);
    const platformCategoryId = code(section.categoryCode);
    let categoryIndex: number | undefined;
    if (!categoryName) {
      warnings.push({ scope: 'category', code: 'INVALID_CATEGORY', field: 'name', message: `Category #${sectionIndex} has no name; its items are kept without a category` });
    } else {
      if (!platformCategoryId) {
        warnings.push({ scope: 'category', categoryIndex: result.categories.length, code: 'MISSING_CATEGORY_ID', field: 'categoryCode', message: `Category "${categoryName}" has no noon code` });
      }
      categoryIndex = result.categories.length;
      const category: NoonFoodRawCategory = { platformCategoryId, name: categoryName, sortOrder: categoryIndex };
      result.categories.push(category);
    }

    let position = 0;
    for (const entry of entries) {
      const index = sourceIndex++;
      result.stats.itemsSeen++;
      const reject = (field: string, errCode: string, message: string) => {
        result.stats.itemsRejected++;
        warnings.push({ scope: 'item', itemIndex: index, field, code: errCode, message });
      };
      try {
        const itemCode = code(typeof entry === 'string' ? entry : isObj(entry) ? entry.itemCode : undefined);
        const raw = itemCode ? items.get(itemCode) : isObj(entry) ? entry : undefined;
        if (!raw) {
          reject('item', 'INVALID_ITEM', itemCode ? `Item ${itemCode} is listed but missing from menu.items` : 'Category entry is not an item code');
          continue;
        }
        if (itemCode && shown.has(itemCode)) {
          result.stats.duplicateItemEntries++;
          warnings.push({ scope: 'item', itemIndex: index, field: 'itemCode', code: 'DUPLICATE_ITEM_ID', message: `Item ${itemCode} is listed in more than one category; the first is kept` });
          continue;
        }
        const parsed = parseItem(raw, { sourceIndex: index, currency: restaurant.currency, sourceUrl: ctx.sourceUrl, groups, items }, warnings);
        if ('reject' in parsed) {
          reject(parsed.reject.field, parsed.reject.code, parsed.reject.message);
          continue;
        }
        if (itemCode) shown.add(itemCode);
        if (categoryIndex !== undefined) {
          parsed.categoryIndex = categoryIndex;
          parsed.platformCategoryId = platformCategoryId;
          parsed.categoryName = categoryName;
          parsed.positionInCategory = position++;
        }
        if (parsed.hasModifiers) result.stats.itemsWithModifiers++;
        result.items.push(parsed);
      } catch (err) {
        reject('item', 'PARSE_ERROR', (err as Error).message);
      }
    }
  });

  for (const item of result.items) {
    if (item.platformItemId && popular.has(item.platformItemId)) item.isPopular = true;
  }

  let hidden = 0;
  for (const [c, raw] of items) if (raw.itemType === 'main' && !shown.has(c)) hidden++;
  result.stats.hiddenItems = hidden;
  if (hidden) {
    warnings.push({ scope: 'page', code: 'ITEMS_OUTSIDE_CATEGORIES', field: 'menu.items', message: `${hidden} main item(s) are in no listed category (hidden on the menu) and were not parsed` });
  }
}

// ─── Entry point ─────────────────────────────────────────────────────────────

export function parseNoonFoodMenu(body: string, ctx: PlatformParseContext): NoonFoodParseResult {
  if (!(DINING_LOCALES as readonly string[]).includes(ctx.locale)) {
    throw new Error(`Unsupported locale: ${String(ctx.locale)}`);
  }

  const result: NoonFoodParseResult = {
    platform: 'noon-food',
    locale: ctx.locale,
    sourceUrl: ctx.sourceUrl,
    dataSource: 'api-json',
    restaurant: null,
    categories: [],
    items: [],
    discounts: [],
    warnings: [],
    stats: { itemsSeen: 0, itemsParsed: 0, itemsRejected: 0, syntheticCategoryEntries: 0, duplicateItemEntries: 0, hiddenItems: 0, itemsWithModifiers: 0 },
  };

  const data = readNoonFoodOutletData(typeof body === 'string' ? body : '');
  if (data) {
    parseMenu(data, ctx, result);
  } else {
    result.dataSource = 'none';
    result.warnings.push({ scope: 'page', code: 'MENU_JSON_UNAVAILABLE', message: 'Response is not the noon Food outlet details JSON; no menu items can be extracted' });
    const urlCode = readNoonFoodOutletCode(ctx.sourceUrl);
    const url = urlCode ? toNoonFoodLocaleUrl(ctx.sourceUrl, ctx.locale).split('?')[0] : undefined;
    result.restaurant = { platformRestaurantId: urlCode, url, sourceUrl: ctx.sourceUrl, alternateUrls: alternateUrls(url), cuisines: [], location: {} };
  }

  result.detectedLocale = detectLocale(result);
  if (result.detectedLocale && result.detectedLocale !== ctx.locale) {
    result.warnings.push({
      scope: 'page', code: 'LOCALE_MISMATCH', field: 'x-locale',
      message: `Response text is "${result.detectedLocale}" but "${ctx.locale}" was requested`,
    });
  }
  if (!result.restaurant?.name) {
    result.warnings.push({ scope: 'restaurant', code: 'MISSING_RESTAURANT_NAME', field: 'name', message: 'Restaurant name not found' });
  }
  if (result.items.length === 0) {
    result.warnings.push({ scope: 'page', code: 'NO_ITEMS', message: 'No menu items were parsed' });
  }
  result.stats.itemsParsed = result.items.length;
  return result;
}
