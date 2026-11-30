import * as cheerio from 'cheerio';
import { DINING_LOCALES, DiningLocale } from '../../dining.types';
import type { PlatformParseContext, PlatformParseWarning } from '../platform.types';
import type {
  CareemParseResult,
  CareemRawCategory,
  CareemRawLive,
  CareemRawMenuItem,
  CareemRawRestaurant,
} from './careem.types';

/*
 * Pure Careem Food outlet-page parser: HTML in, raw DTOs + warnings out. No network, no database.
 *
 * careem.com/food is an Astro site. The menu is server-rendered AND serialized into the props of the
 * hydrated island <astro-island component-export="OutletHero" props="…">:
 *   outlet.id / name / slug / location (area) / cuisines / rating{average,count} / currencyCode
 *   outlet.imageUrl / logoUrl / isCareemPlus / promotion / live{isAvailable, deliveryTime, …}
 *   outlet.menu[]  sections in display order: { id, name, items[]: { id, name, description, price,
 *                  originalPrice, discountPercentage, imageUrl, tags, calories } }
 *   twin.city      the page's city (localized name)
 * Astro serializes every value as [type, value]: 0 = plain value / object, 1 = array; [0] alone is
 * `undefined`. Other type codes (Date, Map, …) never occur in this payload and are read as undefined.
 *
 * The first section "Bestsellers" (id 2) repeats items listed in real sections (and is ordered
 * differently on /en-ae and /ar-ae); it is recognised as synthetic and its entries are skipped.
 */

type Obj = Record<string, unknown>;
type CheerioRoot = cheerio.CheerioAPI;

const BIDI_CONTROLS = /[‎‏‪-‮⁦-⁩]/g;
const ARABIC_INDIC_DIGITS = /[٠-٩]/g;
const CURRENCY_CODE = /^[A-Z]{3}$/;
export const CAREEM_HERO_ISLAND = 'OutletHero';
const HERO_SELECTOR = `astro-island[component-export="${CAREEM_HERO_ISLAND}"]`;

// ─── Small pure helpers ──────────────────────────────────────────────────────

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(BIDI_CONTROLS, '').replace(/\s+/g, ' ').trim();
  return text === '' ? undefined : text;
}

// Careem IDs are positive integers (outlet 1037932, section 1098001121, item 5429564929).
function idString(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  if (typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value.trim())) return value.trim();
  return undefined;
}

// Numbers and numeric strings, including Arabic-Indic digits and the Arabic decimal separator.
export function parseCareemNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const normalized = value
    .replace(BIDI_CONTROLS, '')
    .trim()
    .replace(ARABIC_INDIC_DIGITS, d => String(d.charCodeAt(0) - 0x0660))
    .replace(/٫/g, '.')
    .replace(/[٬,]/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) return undefined;
  const n = Number(normalized);
  return Number.isFinite(n) ? n : undefined;
}

export function normalizeCareemImageUrl(raw: unknown): string | undefined {
  const text = cleanText(raw);
  if (!text) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  if (parsed.pathname === '/' || /\s/.test(parsed.pathname)) return undefined;
  return parsed.toString();
}

// Astro island props: { key: [type, value] }. Returns plain JS values (see the header comment).
export function decodeAstroValue(value: unknown): unknown {
  if (!Array.isArray(value)) return undefined;
  const [type, inner] = value as [unknown, unknown];
  if (type === 0) {
    if (isObj(inner)) return decodeAstroProps(inner);
    return inner;
  }
  if (type === 1) return Array.isArray(inner) ? inner.map(decodeAstroValue) : undefined;
  return undefined;
}

export function decodeAstroProps(props: unknown): Obj {
  const out: Obj = {};
  if (!isObj(props)) return out;
  for (const [key, value] of Object.entries(props)) out[key] = decodeAstroValue(value);
  return out;
}

// Decoded props of the first island exporting `component`, or null when absent/malformed.
export function readAstroIsland($: CheerioRoot, component: string): Obj | null {
  const raw = $(`astro-island[component-export="${component}"]`).first().attr('props');
  if (!raw) return null;
  try {
    return decodeAstroProps(JSON.parse(raw));
  } catch {
    return null;
  }
}

function localeFromLang(lang: string | undefined): DiningLocale | undefined {
  const primary = lang?.toLowerCase().split('-')[0];
  return (DINING_LOCALES as readonly string[]).includes(primary ?? '') ? (primary as DiningLocale) : undefined;
}

function readAlternateUrls($: CheerioRoot): Partial<Record<DiningLocale, string>> {
  const out: Partial<Record<DiningLocale, string>> = {};
  $('link[rel="alternate"][hreflang]').each((_, el) => {
    const hreflang = $(el).attr('hreflang');
    if (!hreflang || hreflang === 'x-default') return;
    const locale = localeFromLang(hreflang);
    const href = $(el).attr('href');
    if (locale && href && !out[locale]) out[locale] = href;
  });
  return out;
}

export interface CareemUrlIdentity {
  // e.g. "en-ae"
  localeSegment?: string;
  locale?: DiningLocale;
  citySlug?: string;
  // "barbar-1037932"
  slug?: string;
  outletId?: string;
}

// /<lang>-<country>/food/[city/<city>/]outlet/<slug>-<outletId>/
export function readCareemUrlIdentity(url: string | undefined): CareemUrlIdentity {
  if (!url) return {};
  let segments: string[];
  try {
    segments = new URL(url, 'https://www.careem.com').pathname.split('/').filter(Boolean);
  } catch {
    return {};
  }
  const out: CareemUrlIdentity = {};
  if (segments[0] && /^(en|ar)-[a-z]{2}$/i.test(segments[0])) {
    out.localeSegment = segments[0].toLowerCase();
    out.locale = localeFromLang(out.localeSegment);
  }
  const cityAt = segments.indexOf('city');
  if (cityAt >= 0 && segments[cityAt + 1] && /^[a-z0-9-]+$/i.test(segments[cityAt + 1])) out.citySlug = segments[cityAt + 1].toLowerCase();
  const outletAt = segments.indexOf('outlet');
  const slug = outletAt >= 0 ? segments[outletAt + 1] : undefined;
  if (slug && /^[a-z0-9-]*-[1-9]\d*$/i.test(slug)) {
    out.slug = slug.toLowerCase();
    out.outletId = /-([1-9]\d*)$/.exec(slug)?.[1];
  }
  return out;
}

// Whether the page carries the outlet menu payload (the dining service retries once otherwise).
export function hasCareemMenuData(html: string): boolean {
  if (typeof html !== 'string' || !html.includes(`component-export="${CAREEM_HERO_ISLAND}"`)) return false;
  const outlet = readHeroOutlet(cheerio.load(html));
  return outlet !== null;
}

function readHeroOutlet($: CheerioRoot): { outlet: Obj; props: Obj } | null {
  if ($(HERO_SELECTOR).length === 0) return null;
  const props = readAstroIsland($, CAREEM_HERO_ISLAND);
  if (!props || !isObj(props.outlet) || !Array.isArray(props.outlet.menu)) return null;
  return { outlet: props.outlet, props };
}

function readServiceArea($: CheerioRoot): Obj | undefined {
  const raw = $('script#ssr-state').first().text();
  if (!raw) return undefined;
  try {
    const data: unknown = JSON.parse(raw);
    const area = isObj(data) && isObj(data.pageContext) ? data.pageContext.selectedServiceArea : undefined;
    return isObj(area) ? area : undefined;
  } catch {
    return undefined;
  }
}

// ─── Outlet / restaurant ─────────────────────────────────────────────────────

function parseLive(raw: unknown): CareemRawLive | undefined {
  if (!isObj(raw)) return undefined;
  const time = isObj(raw.deliveryTime) ? raw.deliveryTime : {};
  const fee = isObj(raw.deliveryFee) ? raw.deliveryFee : {};
  return {
    isAvailable: typeof raw.isAvailable === 'boolean' ? raw.isAvailable : undefined,
    statusMessage: cleanText(raw.statusMessage),
    prepTimeMinutes: parseCareemNumber(raw.prepTimeMinutes),
    deliveryTimeMin: parseCareemNumber(time.min),
    deliveryTimeMax: parseCareemNumber(time.max),
    deliveryTimeUnit: cleanText(time.unit),
    distanceKm: parseCareemNumber(raw.distanceKm),
    deliveryFee: parseCareemNumber(fee.amount),
  };
}

function parseRestaurant($: CheerioRoot, outlet: Obj, props: Obj, ctx: PlatformParseContext, warnings: PlatformParseWarning[]): CareemRawRestaurant {
  const canonical = $('link[rel="canonical"]').attr('href');
  const fromUrl = readCareemUrlIdentity(canonical ?? ctx.sourceUrl);
  const fromSource = readCareemUrlIdentity(ctx.sourceUrl);

  const outletId = idString(outlet.id);
  const urlId = fromSource.outletId ?? fromUrl.outletId;
  if (!outletId) {
    warnings.push({ scope: 'restaurant', code: 'MISSING_RESTAURANT_ID', field: 'outlet.id', message: 'Outlet ID not found in the menu payload' });
  } else if (urlId && urlId !== outletId) {
    warnings.push({ scope: 'restaurant', code: 'RESTAURANT_ID_MISMATCH', field: 'outlet.id', message: `Payload outlet ${outletId} differs from the page URL outlet ${urlId}` });
  }

  const currencyRaw = cleanText(outlet.currencyCode);
  const currency = currencyRaw && CURRENCY_CODE.test(currencyRaw) ? currencyRaw : undefined;
  if (!currency) warnings.push({ scope: 'restaurant', code: 'MISSING_CURRENCY', field: 'outlet.currencyCode', message: 'Menu currency not found' });

  const rating = isObj(outlet.rating) ? outlet.rating : {};
  const average = parseCareemNumber(rating.average);
  const count = parseCareemNumber(rating.count);
  const hasRatings = rating.hasRatings !== false;

  const twinCity = isObj(props.twin) && isObj(props.twin.city) ? props.twin.city : undefined;
  const serviceArea = readServiceArea($);
  const city = twinCity ?? serviceArea;

  return {
    platformRestaurantId: outletId ?? urlId,
    brandSlug: cleanText(outlet.slug),
    slug: fromUrl.slug ?? fromSource.slug,
    name: cleanText(outlet.name),
    url: canonical,
    sourceUrl: ctx.sourceUrl,
    alternateUrls: readAlternateUrls($),
    currency,
    cuisines: Array.isArray(outlet.cuisines) ? outlet.cuisines.map(cleanText).filter((c): c is string => c !== undefined) : [],
    rating: hasRatings && average !== undefined && average > 0 && average <= 5 ? average : undefined,
    ratingCount: hasRatings && count !== undefined && Number.isInteger(count) && count > 0 ? count : undefined,
    imageUrl: normalizeCareemImageUrl(outlet.imageUrl),
    logoUrl: normalizeCareemImageUrl(outlet.logoUrl),
    isCareemPlus: typeof outlet.isCareemPlus === 'boolean' ? outlet.isCareemPlus : undefined,
    promotionRaw: outlet.promotion ?? undefined,
    live: parseLive(outlet.live),
    location: {
      area: cleanText(outlet.location),
      city: cleanText(city?.displayName) ?? cleanText(city?.name),
      citySlug: fromUrl.citySlug ?? cleanText(city?.slug),
      platformCityId: Number.isSafeInteger(city?.id) ? (city?.id as number) : undefined,
    },
  };
}

// ─── Menu ────────────────────────────────────────────────────────────────────

function parseItem(
  raw: Obj,
  ctx: { sourceIndex: number; currency: string | undefined; sourceUrl: string },
  warnings: PlatformParseWarning[]
): CareemRawMenuItem | { reject: { field: string; code: string; message: string } } {
  const name = cleanText(raw.name);
  if (!name) return { reject: { field: 'name', code: 'MISSING_NAME', message: 'Item has no name' } };
  const price = parseCareemNumber(raw.price);
  if (price === undefined || price < 0) {
    return { reject: { field: 'price', code: 'INVALID_PRICE', message: 'Item price is missing or not a non-negative number' } };
  }
  if (!ctx.currency) return { reject: { field: 'price', code: 'INVALID_PRICE', message: 'Item price has no known currency' } };

  let originalPrice: number | undefined;
  if (raw.originalPrice !== undefined && raw.originalPrice !== null) {
    const old = parseCareemNumber(raw.originalPrice);
    if (old === undefined) {
      warnings.push({ scope: 'item', itemIndex: ctx.sourceIndex, field: 'originalPrice', code: 'INVALID_ORIGINAL_PRICE', message: 'Original price ignored: not a number' });
    } else if (old > price) {
      originalPrice = old;
    }
  }

  const imageUrl = normalizeCareemImageUrl(raw.imageUrl);
  if (!imageUrl && cleanText(raw.imageUrl)) {
    warnings.push({ scope: 'item', itemIndex: ctx.sourceIndex, field: 'imageUrl', code: 'INVALID_IMAGE_URL', message: 'Item image URL is not a valid http(s) URL' });
  }
  const calories = parseCareemNumber(raw.calories);
  const discount = parseCareemNumber(raw.discountPercentage);

  return {
    sourceIndex: ctx.sourceIndex,
    platformItemId: idString(raw.id),
    name,
    description: cleanText(raw.description),
    price,
    originalPrice,
    discountPercentage: discount !== undefined && discount > 0 && discount < 100 ? discount : undefined,
    currency: ctx.currency,
    imageUrl,
    calories: calories !== undefined && calories >= 0 ? calories : undefined,
    tags: Array.isArray(raw.tags) ? raw.tags.map(cleanText).filter((t): t is string => t !== undefined) : [],
    sourceUrl: ctx.sourceUrl,
  };
}

function sectionItemIds(section: unknown): string[] {
  if (!isObj(section) || !Array.isArray(section.items)) return [];
  return section.items.map(i => (isObj(i) ? idString(i.id) : undefined)).filter((id): id is string => id !== undefined);
}

// A section is synthetic when every one of its items is also listed in another (real) section,
// e.g. "Bestsellers". Checked in order, so of two identical sections only the first is dropped.
function findSyntheticSections(sections: unknown[]): Set<number> {
  const ids = sections.map(sectionItemIds);
  const synthetic = new Set<number>();
  sections.forEach((section, index) => {
    const own = ids[index];
    const entries = isObj(section) && Array.isArray(section.items) ? section.items.length : 0;
    if (own.length === 0 || own.length !== entries) return;
    const elsewhere = new Set<string>();
    ids.forEach((other, j) => {
      if (j !== index && !synthetic.has(j)) other.forEach(id => elsewhere.add(id));
    });
    if (own.every(id => elsewhere.has(id))) synthetic.add(index);
  });
  return synthetic;
}

function parseMenu($: CheerioRoot, data: { outlet: Obj; props: Obj }, ctx: PlatformParseContext, result: CareemParseResult): void {
  const warnings = result.warnings;
  const restaurant = parseRestaurant($, data.outlet, data.props, ctx, warnings);
  result.restaurant = restaurant;

  const sections = data.outlet.menu as unknown[];
  const synthetic = findSyntheticSections(sections);
  const bestsellerIds = new Set<string>();
  const seenItemIds = new Set<string>();
  let sourceIndex = 0;

  sections.forEach((section, sectionIndex) => {
    if (!isObj(section)) {
      warnings.push({ scope: 'category', code: 'INVALID_CATEGORY', message: `Section #${sectionIndex} is not an object` });
      return;
    }
    const entries = Array.isArray(section.items) ? section.items : [];
    if (synthetic.has(sectionIndex)) {
      result.stats.syntheticSectionEntries += entries.length;
      sectionItemIds(section).forEach(id => bestsellerIds.add(id));
      return;
    }
    if (!Array.isArray(section.items)) {
      warnings.push({ scope: 'category', code: 'INVALID_CATEGORY', field: 'items', message: `Section #${sectionIndex} has no item list` });
    }

    const categoryName = cleanText(section.name);
    const platformCategoryId = idString(section.id);
    let categoryIndex: number | undefined;
    if (!categoryName) {
      warnings.push({ scope: 'category', code: 'INVALID_CATEGORY', field: 'name', message: `Section #${sectionIndex} has no name; its items are kept without a category` });
    } else {
      if (!platformCategoryId) {
        warnings.push({ scope: 'category', categoryIndex: result.categories.length, code: 'MISSING_CATEGORY_ID', field: 'id', message: `Section "${categoryName}" has no Careem ID` });
      }
      categoryIndex = result.categories.length;
      const category: CareemRawCategory = { platformCategoryId, name: categoryName, sortOrder: categoryIndex };
      result.categories.push(category);
    }

    let position = 0;
    for (const entry of entries) {
      const index = sourceIndex++;
      result.stats.itemsSeen++;
      const reject = (field: string, code: string, message: string) => {
        result.stats.itemsRejected++;
        warnings.push({ scope: 'item', itemIndex: index, field, code, message });
      };
      try {
        if (!isObj(entry)) {
          reject('item', 'INVALID_ITEM', 'Item is not an object');
          continue;
        }
        const id = idString(entry.id);
        if (id && seenItemIds.has(id)) {
          result.stats.duplicateItemEntries++;
          warnings.push({ scope: 'item', itemIndex: index, field: 'id', code: 'DUPLICATE_ITEM_ID', message: `Item ${id} is listed in more than one section; the first is kept` });
          continue;
        }
        if (!id && entry.id !== undefined && entry.id !== null) {
          warnings.push({ scope: 'item', itemIndex: index, field: 'id', code: 'INVALID_ITEM_ID', message: 'Item ID is not a positive integer; falling back to its position' });
        }
        const parsed = parseItem(entry, { sourceIndex: index, currency: restaurant.currency, sourceUrl: ctx.sourceUrl }, warnings);
        if ('reject' in parsed) {
          reject(parsed.reject.field, parsed.reject.code, parsed.reject.message);
          continue;
        }
        if (id) seenItemIds.add(id);
        if (categoryIndex !== undefined) {
          parsed.categoryIndex = categoryIndex;
          parsed.platformCategoryId = platformCategoryId;
          parsed.categoryName = categoryName;
          parsed.positionInCategory = position++;
        }
        result.items.push(parsed);
      } catch (err) {
        reject('item', 'PARSE_ERROR', (err as Error).message);
      }
    }
  });

  if (synthetic.size > 0) {
    for (const item of result.items) item.isBestseller = !!item.platformItemId && bestsellerIds.has(item.platformItemId);
  }
}

// Page metadata only (canonical URL, hreflang, title). Produces no categories or items.
function parseWithoutMenu($: CheerioRoot, ctx: PlatformParseContext, result: CareemParseResult): void {
  const canonical = $('link[rel="canonical"]').attr('href');
  const fromUrl = readCareemUrlIdentity(canonical ?? ctx.sourceUrl);
  // The <title> ("Order from Barbar - Business Bay | Menu & Delivery | Careem") is not a name: none is set.
  result.restaurant = {
    platformRestaurantId: fromUrl.outletId,
    slug: fromUrl.slug,
    url: canonical,
    sourceUrl: ctx.sourceUrl,
    alternateUrls: readAlternateUrls($),
    cuisines: [],
    location: { citySlug: fromUrl.citySlug },
  };
}

// ─── Entry point ─────────────────────────────────────────────────────────────

export function parseCareemMenu(html: string, ctx: PlatformParseContext): CareemParseResult {
  if (!(DINING_LOCALES as readonly string[]).includes(ctx.locale)) {
    throw new Error(`Unsupported locale: ${String(ctx.locale)}`);
  }
  const result: CareemParseResult = {
    platform: 'careem',
    locale: ctx.locale,
    sourceUrl: ctx.sourceUrl,
    dataSource: 'astro-props',
    restaurant: null,
    categories: [],
    items: [],
    warnings: [],
    stats: { itemsSeen: 0, itemsParsed: 0, itemsRejected: 0, syntheticSectionEntries: 0, duplicateItemEntries: 0 },
  };

  const $ = cheerio.load(typeof html === 'string' ? html : '');
  result.detectedLocale = localeFromLang($('html').attr('lang'));
  if (result.detectedLocale && result.detectedLocale !== ctx.locale) {
    result.warnings.push({ scope: 'page', code: 'LOCALE_MISMATCH', field: 'html[lang]', message: `Page language is "${result.detectedLocale}" but "${ctx.locale}" was requested` });
  }

  const hero = readHeroOutlet($);
  if (hero) {
    parseMenu($, hero, ctx, result);
  } else {
    result.dataSource = 'none';
    result.warnings.push({ scope: 'page', code: 'MENU_DATA_UNAVAILABLE', message: 'OutletHero island payload missing or unusable; no menu items can be extracted' });
    parseWithoutMenu($, ctx, result);
  }

  if (!result.restaurant?.name) {
    result.warnings.push({ scope: 'restaurant', code: 'MISSING_RESTAURANT_NAME', field: 'name', message: 'Restaurant name not found' });
  }
  if (result.items.length === 0) result.warnings.push({ scope: 'page', code: 'NO_ITEMS', message: 'No menu items were parsed' });
  result.stats.itemsParsed = result.items.length;
  return result;
}
