import type { DiningLocale } from '../../dining.types';

/*
 * noon Food URL shapes (UAE).
 *
 *   Outlet page   https://food.noon.com/[<site>/]outlet/<outletCode>/
 *                 <site> is noon's Next.js locale: uae-en (default; /outlet/… and /en-ae/… redirect there) or uae-ar.
 *   Menu API      POST https://food.noon.com/_svc/mp-food-api-mpnoon/consumer/restaurant/outlet/details/guest
 *   Zone listing  https://food.noon.com/[<site>/]zone/<Zone>/   (page)
 *                 GET https://food.noon.com/_svc/mp-food-api-catalog/api/canonical-zone/<Zone>   (its JSON)
 *
 * Optional `?lat=<deg>&lng=<deg>` on an outlet URL is this scraper's own convention for the guest delivery
 * point sent to the menu API (noon ignores unknown query parameters); without it a central Dubai point is used.
 */

export const NOON_FOOD_HOST = 'food.noon.com';
export const NOON_FOOD_ORIGIN = `https://${NOON_FOOD_HOST}`;
export const NOON_FOOD_MENU_API_URL = `${NOON_FOOD_ORIGIN}/_svc/mp-food-api-mpnoon/consumer/restaurant/outlet/details/guest`;
export const NOON_FOOD_ZONE_API_BASE = `${NOON_FOOD_ORIGIN}/_svc/mp-food-api-catalog/api/canonical-zone/`;
export const NOON_FOOD_IMAGE_BASE = 'https://f.nooncdn.com/food_production/';

// noon's web app default location (Downtown Dubai) when no address is selected.
export const NOON_FOOD_DEFAULT_POINT = { lat: 25.1998495, lng: 55.2715985 } as const;

const SITE_SEGMENTS: Record<string, DiningLocale> = {
  'uae-en': 'en', 'uae-ar': 'ar', 'en-ae': 'en', 'ar-ae': 'ar',
};
const SITE_FOR_LOCALE: Record<DiningLocale, string> = { en: 'uae-en', ar: 'uae-ar' };
// noon outlet codes are upper-case alphanumerics (e.g. TMTCRSYYA2, TDRNK6ZJTL).
const OUTLET_CODE_RE = /^[A-Z0-9]{6,20}$/;

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function isNoonFoodHost(parsed: URL): boolean {
  return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === NOON_FOOD_HOST;
}

function pathSegments(parsed: URL): { site?: string; rest: string[] } {
  const segments = parsed.pathname.split('/').filter(Boolean);
  const first = segments[0]?.toLowerCase();
  if (first && SITE_SEGMENTS[first]) return { site: first, rest: segments.slice(1) };
  return { rest: segments };
}

export function isNoonFoodOutletCode(value: unknown): value is string {
  return typeof value === 'string' && OUTLET_CODE_RE.test(value);
}

// The outlet code of an outlet page URL, or undefined when the URL is not one.
export function readNoonFoodOutletCode(url: string | undefined): string | undefined {
  const parsed = url ? parseUrl(url) : null;
  if (!parsed || !isNoonFoodHost(parsed)) return undefined;
  const { rest } = pathSegments(parsed);
  if (rest.length !== 2 || rest[0] !== 'outlet') return undefined;
  return isNoonFoodOutletCode(rest[1]) ? rest[1] : undefined;
}

export function isNoonFoodMenuUrl(url: string): boolean {
  return readNoonFoodOutletCode(url) !== undefined;
}

export function detectNoonFoodLocale(url: string, fallback: DiningLocale = 'en'): DiningLocale {
  const parsed = parseUrl(url);
  if (!parsed) return fallback;
  const { site } = pathSegments(parsed);
  // No site segment is noon's default English site.
  return site ? SITE_SEGMENTS[site] : 'en';
}

// Canonical outlet URL for a locale: https://food.noon.com/uae-<en|ar>/outlet/<code>/ (query string kept).
export function toNoonFoodLocaleUrl(url: string, locale: DiningLocale): string {
  const parsed = parseUrl(url);
  const code = readNoonFoodOutletCode(url);
  if (!parsed || !code) throw new Error('Invalid noon Food outlet URL');
  return `${NOON_FOOD_ORIGIN}/${SITE_FOR_LOCALE[locale]}/outlet/${code}/${parsed.search}`;
}

export function noonFoodOutletUrl(outletCode: string, locale: DiningLocale = 'en'): string {
  return `${NOON_FOOD_ORIGIN}/${SITE_FOR_LOCALE[locale]}/outlet/${outletCode}/`;
}

// The guest delivery point for the menu API, in degrees: `?lat=&lng=` on the URL when valid, else central Dubai.
export function readNoonFoodDeliveryPoint(url: string): { lat: number; lng: number } {
  const parsed = parseUrl(url);
  const lat = Number(parsed?.searchParams.get('lat') ?? NaN);
  const lng = Number(parsed?.searchParams.get('lng') ?? NaN);
  if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0)) {
    return { lat, lng };
  }
  return { ...NOON_FOOD_DEFAULT_POINT };
}

// Zone name from a zone page URL (/[site/]zone/<Zone>/…) or a canonical-zone API URL.
export function readNoonFoodZone(url: string): string | undefined {
  const parsed = parseUrl(url);
  if (!parsed || !isNoonFoodHost(parsed)) return undefined;
  const { rest } = pathSegments(parsed);
  let zone: string | undefined;
  if (rest[0] === 'zone' && rest[1]) zone = rest[1];
  const apiAt = rest.indexOf('canonical-zone');
  if (apiAt >= 0 && rest[apiAt + 1]) zone = rest[apiAt + 1];
  if (!zone) return undefined;
  try {
    return decodeURIComponent(zone);
  } catch {
    return undefined;
  }
}

// The JSON the zone page loads (GET; one plain Scrape.do request). It returns up to 60 outlets near the zone centre.
export function noonFoodZoneApiUrl(zone: string): string {
  return `${NOON_FOOD_ZONE_API_BASE}${encodeURIComponent(zone)}`;
}

// Media keys ("food/menu/M…/x.jpg") → the original CDN asset (no resize query).
export function noonFoodImageUrl(key: unknown): string | undefined {
  if (typeof key !== 'string') return undefined;
  const k = key.trim();
  if (!k || /\s/.test(k)) return undefined;
  if (/^https?:\/\//i.test(k)) {
    const parsed = parseUrl(k);
    return parsed && parsed.pathname !== '/' ? `${parsed.origin}${parsed.pathname}` : undefined;
  }
  return `${NOON_FOOD_IMAGE_BASE}${k.replace(/^\/+/, '').split('?')[0]}`;
}
