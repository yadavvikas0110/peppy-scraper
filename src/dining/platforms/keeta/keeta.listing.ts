import { isPlainRecord } from '../../dining.object';
import type { DiningLocale } from '../../dining.types';
import type { PlatformParseWarning } from '../platform.types';
import type {
  KeetaCity,
  KeetaListingCuisine,
  KeetaListingMerchant,
  KeetaListingPage,
  KeetaListingPlace,
  KeetaListingStatus,
} from './keeta.types';

/*
 * Keeta store listings: https://www.keeta-global.com/<REGION>/<en|ar>/wst/restaurants/<cityId>/<citySlug>
 *   [/<areaId>/<areaSlug>][/<categoryId>/<categorySlug>] [?page=N][&categoryId=<id>]
 *
 * 18 stores per page. Page 1 has no `page` parameter (its canonical URL), page N adds ?page=N. The country landing
 * page (/AE/en/wst) links every city. A plain Scrape.do request (geoCode=ae, no render, no super) returns the full
 * server-rendered page at 1 credit.
 *
 * Keeta has no web menu pages (see keeta.types.ts): a listing gives store ids, names and card facts only.
 */

export const KEETA_HOSTS = ['keeta-global.com'] as const;
export const KEETA_LISTING_PAGE_SIZE = 18;

const ARABIC_DIGITS: Record<string, string> = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9', '٫': '.', '،': ',',
};

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function str(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  // Card texts use non-breaking spaces ("AED\u00a07.9").
  return typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim() : undefined;
}

function num(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

function toLatinDigits(text: string): string {
  return text.replace(/[٠-٩٫،]/g, c => ARABIC_DIGITS[c] ?? c);
}

// All decimal numbers in a card text ("59–69 min" → [59, 69], "AED 7.9" → [7.9], "٧٫٩ د.إ" → [7.9]).
export function parseKeetaNumbers(text: string | undefined): number[] {
  if (!text) return [];
  return (toLatinDigits(text).match(/\d+(?:\.\d+)?/g) ?? []).map(Number).filter(Number.isFinite);
}

export function normalizeKeetaImageUrl(url: unknown): string | undefined {
  const s = str(url);
  if (!s) return undefined;
  const fixed = s.startsWith('//') ? `https:${s}` : s.replace(/^http:\/\//i, 'https://');
  return /^https:\/\//i.test(fixed) ? fixed : undefined;
}

// ─── URLs ────────────────────────────────────────────────────────────────────

export interface KeetaListingUrlParts {
  region: string;
  locale: DiningLocale;
  cityId: string;
  citySlug: string;
  // Path segments after the city (area and/or category id/slug pairs), as given.
  extraSegments: string[];
  page: number;
  categoryId?: string;
}

export function readKeetaListingUrl(url: string): KeetaListingUrlParts | null {
  const parsed = parseUrl(url);
  if (!parsed || parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (!KEETA_HOSTS.some(h => host === h || host === `www.${h}`)) return null;
  const s = parsed.pathname.split('/').filter(Boolean);
  if (s.length < 6 || !/^[A-Z]{2}$/.test(s[0]) || (s[1] !== 'en' && s[1] !== 'ar') || s[2] !== 'wst' || s[3] !== 'restaurants') return null;
  if (!/^\d+$/.test(s[4]) || !s[5]) return null;
  const extra = s.slice(6);
  if (extra.length % 2 !== 0 || extra.length > 4) return null;
  for (let i = 0; i < extra.length; i += 2) if (!/^\d+$/.test(extra[i]) || !extra[i + 1]) return null;
  const pageParam = parsed.searchParams.get('page');
  const page = pageParam && /^[1-9]\d*$/.test(pageParam) ? Number(pageParam) : 1;
  return {
    region: s[0],
    locale: s[1],
    cityId: s[4],
    citySlug: s[5],
    extraSegments: extra,
    page,
    categoryId: parsed.searchParams.get('categoryId') ?? undefined,
  };
}

export function isKeetaListingUrl(url: string): boolean {
  return readKeetaListingUrl(url) !== null;
}

export function detectKeetaLocale(url: string, fallback: DiningLocale = 'en'): DiningLocale {
  const second = parseUrl(url)?.pathname.split('/').filter(Boolean)[1];
  return second === 'ar' ? 'ar' : second === 'en' ? 'en' : fallback;
}

// /AE/en/… ↔ /AE/ar/… (verified: the AR listing lists the same shop ids in the same order).
export function toKeetaLocaleUrl(url: string, locale: DiningLocale): string {
  const parsed = parseUrl(url);
  if (!parsed) throw new Error('Invalid Keeta URL');
  const s = parsed.pathname.split('/').filter(Boolean);
  if (s.length < 2 || (s[1] !== 'en' && s[1] !== 'ar')) throw new Error('Keeta URL has no locale segment');
  s[1] = locale;
  parsed.pathname = `/${s.join('/')}`;
  return parsed.toString();
}

// Page N of a listing: page 1 drops the parameter (the canonical URL), other query parameters are kept.
export function keetaListingPageUrl(url: string, page: number): string {
  if (!Number.isInteger(page) || page < 1) throw new Error('Keeta listing page must be a positive integer');
  const parsed = parseUrl(url);
  if (!parsed || !isKeetaListingUrl(url)) throw new Error('Not a Keeta listing URL');
  parsed.hash = '';
  if (page === 1) parsed.searchParams.delete('page');
  else parsed.searchParams.set('page', String(page));
  // Keep `page` first, as Keeta's own links do (?page=2&categoryId=4001).
  const rest = [...parsed.searchParams.entries()].filter(([k]) => k !== 'page');
  const params = new URLSearchParams(page === 1 ? rest : [['page', String(page)], ...rest]);
  parsed.search = params.toString() ? `?${params.toString()}` : '';
  return parsed.toString();
}

// Whether to fetch the page after `listing`. totalPages is only a hint that can lag (Dubai page 1 reported 2 pages,
// page 2 reported 3), so a full page also continues; an empty or short page ends. Callers de-duplicate by shop id
// and should also stop when a page brings no new ids.
export function hasNextKeetaListingPage(listing: Pick<KeetaListingPage, 'page' | 'totalPages' | 'merchants' | 'status'>): boolean {
  if (listing.status !== 'success' || listing.merchants.length === 0) return false;
  if (listing.totalPages !== undefined && listing.page < listing.totalPages) return true;
  return listing.merchants.length >= KEETA_LISTING_PAGE_SIZE;
}

// ─── Embedded data ───────────────────────────────────────────────────────────

const INITIAL_PROPS_MARKER = /window\.INITIAL_PROPS\s*=\s*/;

// The JSON object literal assigned to window.INITIAL_PROPS (balanced-brace scan; strings are skipped).
export function extractKeetaInitialProps(html: string): Record<string, unknown> | null {
  const m = INITIAL_PROPS_MARKER.exec(html);
  if (!m) return null;
  const start = m.index + m[0].length;
  if (html[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        const value: unknown = JSON.parse(html.slice(start, i + 1));
        return isPlainRecord(value) ? value : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function prefetchData(html: string): Record<string, unknown> | null {
  const props = extractKeetaInitialProps(html);
  return props && isPlainRecord(props._prefetchData) ? props._prefetchData : null;
}

function readJsonLdMerchants(html: string): Array<{ id: string; name: string; imageUrl?: string }> {
  const out: Array<{ id: string; name: string; imageUrl?: string }> = [];
  const re = /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    let data: unknown;
    try {
      data = JSON.parse(m[1]);
    } catch {
      continue;
    }
    const graph = isPlainRecord(data) && Array.isArray(data['@graph']) ? data['@graph'] : Array.isArray(data) ? data : [data];
    for (const node of graph) {
      if (!isPlainRecord(node) || node['@type'] !== 'ItemList' || !Array.isArray(node.itemListElement)) continue;
      for (const el of node.itemListElement) {
        // Only store entries: other ItemLists (e.g. the landing page's cuisine list) are not merchants.
        const item = isPlainRecord(el) && isPlainRecord(el.item) && el.item['@type'] === 'Restaurant' ? el.item : null;
        const id = item ? str(item.identifier) : undefined;
        const name = item ? str(item.name) : undefined;
        if (id && name) out.push({ id, name, imageUrl: normalizeKeetaImageUrl(item?.image) });
      }
    }
  }
  return out;
}

function readLinkHref(html: string, rel: string, hreflang?: string): string | undefined {
  const re = /<link\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const tag = m[0];
    if (!new RegExp(`\\brel="${rel}"`).test(tag)) continue;
    if (hreflang && !new RegExp(`\\bhreflang="${hreflang}"`).test(tag)) continue;
    const href = /\bhref="([^"]+)"/.exec(tag)?.[1];
    if (href) return href.replace(/&amp;/g, '&');
  }
  return undefined;
}

function readPlace(id: unknown, slug: unknown, name?: unknown): KeetaListingPlace | undefined {
  const i = str(id);
  return i ? { id: i, slug: str(slug), name: str(name) } : undefined;
}

function parseMerchant(raw: unknown, position: number, warnings: PlatformParseWarning[]): KeetaListingMerchant | null {
  if (!isPlainRecord(raw)) {
    warnings.push({ scope: 'restaurant', code: 'INVALID_ITEM', itemIndex: position, message: 'Listing entry is not an object' });
    return null;
  }
  const id = str(raw.id);
  const name = str(raw.name);
  if (!id || !/^\d+$/.test(id)) {
    warnings.push({ scope: 'restaurant', code: 'UNRESOLVED_IDENTITY', field: 'id', itemIndex: position, message: 'Listing entry has no numeric shop id' });
    return null;
  }
  if (!name) {
    warnings.push({ scope: 'restaurant', code: 'MISSING_NAME', field: 'name', itemIndex: position, message: `Shop ${id} has no name` });
    return null;
  }
  const deliveryTimeText = str(raw.deliveryTime);
  const times = parseKeetaNumbers(deliveryTimeText);
  const deliveryFeeText = str(raw.deliveryFee);
  const isFreeDelivery = typeof raw.isFreeDelivery === 'boolean' ? raw.isFreeDelivery : undefined;
  const fee = parseKeetaNumbers(deliveryFeeText)[0];
  const distanceText = str(raw.distance);
  const distance = parseKeetaNumbers(distanceText)[0];
  const meters = distanceText !== undefined && /(?:^|[\d\s])(?:m|م)$/i.test(distanceText.trim());
  return {
    id,
    position,
    name,
    imageUrl: normalizeKeetaImageUrl(raw.imageUrl),
    deliveryTimeText,
    deliveryTimeMin: times[0],
    deliveryTimeMax: times[1] ?? times[0],
    deliveryFeeText,
    deliveryFee: isFreeDelivery === true ? 0 : fee,
    isFreeDelivery,
    distanceText,
    distanceKm: distance === undefined ? undefined : meters ? distance / 1000 : distance,
  };
}

function statusOf(routeKind: string | undefined, resultKind: string | undefined): KeetaListingStatus {
  if (routeKind === 'NOT_FOUND' || routeKind === 'BLOCKED') return 'not-found';
  if (resultKind === 'success' || resultKind === 'empty' || resultKind === 'unavailable') return resultKind;
  return 'unknown';
}

export function parseKeetaListing(html: string, sourceUrl: string, locale?: DiningLocale): KeetaListingPage {
  const warnings: PlatformParseWarning[] = [];
  const text = typeof html === 'string' ? html : '';
  const urlParts = readKeetaListingUrl(sourceUrl);
  const htmlLang = /<html[^>]*\blang="(en|ar)/.exec(text)?.[1] as DiningLocale | undefined;
  const pageLocale: DiningLocale = locale ?? htmlLang ?? detectKeetaLocale(sourceUrl);
  const alternateUrls: Partial<Record<DiningLocale, string>> = {};
  for (const l of ['en', 'ar'] as const) {
    const href = readLinkHref(text, 'alternate', l);
    if (href) alternateUrls[l] = href;
  }

  const page: KeetaListingPage = {
    platform: 'keeta',
    locale: pageLocale,
    region: urlParts?.region,
    sourceUrl,
    canonicalUrl: readLinkHref(text, 'canonical'),
    alternateUrls,
    dataSource: 'none',
    status: 'unknown',
    page: urlParts?.page ?? 1,
    merchants: [],
    cuisines: [],
    warnings,
  };

  const data = prefetchData(text);
  if (data) {
    const route = isPlainRecord(data.route) ? data.route : {};
    const params = isPlainRecord(route.pathParams) ? route.pathParams : {};
    const result = isPlainRecord(data.result) ? data.result : {};
    const listing = isPlainRecord(result.listing) ? result.listing : null;
    const market = isPlainRecord(data.market) ? data.market : {};
    page.dataSource = 'initial-props';
    page.routeKind = str(route.kind);
    page.status = statusOf(page.routeKind, str(result.kind));
    page.region = str(params.region) ?? str(market.region) ?? page.region;
    page.page = num(data.page) ?? page.page;
    page.totalPages = num(data.totalPages) ?? num(listing?.totalPages);
    page.categoryId = str(params.categoryId) ?? urlParts?.categoryId;
    const cities = Array.isArray(market.cities) ? market.cities.filter(isPlainRecord) : [];
    const city = cities.find(c => str(c.id) === str(params.cityId));
    page.city = readPlace(params.cityId, params.citySlug, city?.name);
    const areas = city && Array.isArray(city.areas) ? city.areas.filter(isPlainRecord) : [];
    page.area = readPlace(params.areaId, params.areaSlug, areas.find(a => str(a.id) === str(params.areaId))?.name);

    if (listing && Array.isArray(listing.merchants)) {
      const seen = new Set<string>();
      listing.merchants.forEach((raw, i) => {
        const m = parseMerchant(raw, i, warnings);
        if (!m) return;
        if (seen.has(m.id)) {
          warnings.push({ scope: 'restaurant', code: 'DUPLICATE_SOURCE_KEY', itemIndex: i, message: `Shop ${m.id} is listed twice` });
          return;
        }
        seen.add(m.id);
        page.merchants.push(m);
      });
    } else if (page.status === 'success') {
      warnings.push({ scope: 'page', code: 'PARSE_ERROR', field: 'result.listing.merchants', message: 'Listing result has no merchants array' });
    }

    const cuisines = listing && Array.isArray(listing.categories) ? listing.categories : [];
    for (const raw of cuisines) {
      if (!isPlainRecord(raw)) continue;
      const id = str(raw.id);
      const name = str(raw.name);
      if (id && name) page.cuisines.push({ id, slug: str(raw.slug), name, imageUrl: normalizeKeetaImageUrl(raw.imageUrl) } satisfies KeetaListingCuisine);
    }
    // A recognised route (incl. HOME, which is not a listing) is authoritative: no JSON-LD fallback.
    if (page.routeKind || page.merchants.length > 0) return page;
  } else if (INITIAL_PROPS_MARKER.test(text)) {
    warnings.push({ scope: 'page', code: 'PARSE_ERROR', field: 'INITIAL_PROPS', message: 'window.INITIAL_PROPS is present but not valid JSON' });
  }

  // Fallback: the JSON-LD ItemList (no card facts).
  const ld = readJsonLdMerchants(text);
  if (ld.length) {
    const seen = new Set<string>();
    page.dataSource = 'json-ld';
    page.status = 'success';
    ld.forEach((m, position) => {
      if (seen.has(m.id)) return;
      seen.add(m.id);
      page.merchants.push({ id: m.id, position, name: m.name, imageUrl: m.imageUrl });
    });
    warnings.push({ scope: 'page', code: 'FALLBACK_JSON_LD', message: 'Listing read from JSON-LD: no delivery time, fee or distance' });
  } else if (page.dataSource === 'none') {
    warnings.push({ scope: 'page', code: 'NO_LISTING_DATA', message: 'Neither window.INITIAL_PROPS nor a JSON-LD ItemList was found' });
  }
  return page;
}

// Whether a fetched page carries listing data at all (false → retry with a costlier Scrape.do request).
export function isUsableKeetaListingPage(html: string): boolean {
  if (typeof html !== 'string' || !html) return false;
  const data = prefetchData(html);
  if (data && isPlainRecord(data.route) && typeof data.route.kind === 'string') return true;
  return readJsonLdMerchants(html).length > 0;
}

// Every city on a country landing page (https://www.keeta-global.com/AE/en/wst), as page-1 listing URLs.
export function parseKeetaCities(html: string, origin = 'https://www.keeta-global.com'): KeetaCity[] {
  const data = prefetchData(typeof html === 'string' ? html : '');
  if (!data) return [];
  const market = isPlainRecord(data.market) ? data.market : {};
  const region = str(market.region);
  const locale = str(market.locale);
  if (!region || !/^[A-Z]{2}$/.test(region) || (locale !== 'en' && locale !== 'ar')) return [];
  const out: KeetaCity[] = [];
  const seen = new Set<string>();
  for (const c of Array.isArray(market.cities) ? market.cities : []) {
    if (!isPlainRecord(c)) continue;
    const id = str(c.id);
    const slug = str(c.slug);
    if (!id || !/^\d+$/.test(id) || !slug || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, slug, name: str(c.name) ?? slug, url: `${origin}/${region}/${locale}/wst/restaurants/${id}/${encodeURIComponent(slug)}` });
  }
  return out;
}

// A stable reference for a shop on a listing: the page's own JSON-LD @id (<listing URL>#restaurant-<id>).
export function keetaShopRef(listingUrl: string, shopId: string): string {
  const parsed = parseUrl(listingUrl);
  if (!parsed) throw new Error('Invalid Keeta URL');
  parsed.search = '';
  parsed.hash = `restaurant-${shopId}`;
  return parsed.toString();
}

// The app deep link a store card opens (for reference only: Keeta has no web menu page).
export function keetaAppShopLink(shopId: string, region = 'AE', locale: DiningLocale = 'en'): string {
  const params = new URLSearchParams([['mach_bundle_name', 'mach_pro_sailor_c_shop'], ['shopId', shopId], ['region', region], ['locale', locale]]);
  return `sailorc://keeta.com/marketTransfer/machpro?${params.toString()}`;
}
