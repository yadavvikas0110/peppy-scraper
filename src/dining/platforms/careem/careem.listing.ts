import * as cheerio from 'cheerio';
import type { DiscoveredPage } from '../../bulk/bulk.discover';
import { isLikelyRestaurantName } from '../../bulk/bulk.discover';
import type { DiningLocale } from '../../dining.types';
import { isCareemMenuUrl, toCareemLocaleUrl } from './careem.adapter';
import { parseCareemNumber, readCareemUrlIdentity } from './careem.parser';

/*
 * A Careem Food listing page, either an area (https://www.careem.com/en-ae/food/city/dubai/l/downtown-dubai/)
 * or a whole city (https://www.careem.com/en-ae/food/city/dubai/). Unlike the outlet page, the cards are plain
 * server-rendered HTML (no island payload): 24 per page,
 *
 *   <a href="/en-ae/food/city/dubai/outlet/mcdonald-s-1103748/" data-outlet-id="1103748">
 *     <img src="…hero.jpg"> <h3>McDonald's</h3>
 *     <span><svg/><span>4.7</span></span> <span>(1953)</span> · <span>10 min</span> · <span>1.6 km</span>
 *     <p>American, Fast Food, Breakfast, Burger</p>
 *   </a>
 *
 * Pagination: <a rel="next" href="…?page=2"> / <a rel="prev">; no total count is shown. Delivery time and
 * distance are computed for the page's default pin, not a customer address. Each outlet is one branch:
 * the same brand appears under several outlet ids (Barbar 1037932, 1036429, …).
 */

export interface CareemListingOutlet {
  // The id at the end of the outlet URL and in data-outlet-id: the platform restaurant id of the menu page.
  outletId: string;
  name: string;
  // e.g. "mcdonald-s-1103748"
  slug: string;
  // e.g. /en-ae/food/city/dubai/outlet/mcdonald-s-1103748/
  menuPath: string;
  // Absolute English menu URL.
  menuUrl: string;
  imageUrl?: string;
  rating?: number;
  ratingCount?: number;
  deliveryTimeMinutes?: number;
  distanceKm?: number;
  cuisines: string[];
}

export interface CareemListingPage {
  locale?: DiningLocale;
  url?: string;
  citySlug?: string;
  // Area slug from /l/<area>/ (absent on a city page).
  areaSlug?: string;
  // Last breadcrumb ("Downtown Dubai" / "Dubai").
  title?: string;
  page: number;
  nextPageUrl?: string;
  prevPageUrl?: string;
  outlets: CareemListingOutlet[];
}

const BASE = 'https://www.careem.com';

function clean(value: string | undefined): string | undefined {
  const text = value?.replace(/[‎‏‪-‮⁦-⁩]/g, '').replace(/\s+/g, ' ').trim();
  return text ? text : undefined;
}

function absolute(href: string | undefined, base: string): string | undefined {
  if (!href) return undefined;
  try {
    return new URL(href, base).toString();
  } catch {
    return undefined;
  }
}

function pageNumber(url: string | undefined): number {
  if (!url) return 1;
  try {
    const n = Number(new URL(url, BASE).searchParams.get('page'));
    return Number.isInteger(n) && n > 0 ? n : 1;
  } catch {
    return 1;
  }
}

function readBreadcrumbTitle($: cheerio.CheerioAPI): string | undefined {
  let title: string | undefined;
  $('script[type="application/ld+json"]').each((_, el) => {
    if (title) return;
    try {
      const data = JSON.parse($(el).text()) as { '@type'?: string; itemListElement?: Array<{ name?: string }> };
      if (data['@type'] === 'BreadcrumbList' && Array.isArray(data.itemListElement)) {
        title = clean(data.itemListElement[data.itemListElement.length - 1]?.name);
      }
    } catch {
      // Malformed JSON-LD only loses the title.
    }
  });
  return title;
}

function parseCard($: cheerio.CheerioAPI, el: Parameters<cheerio.CheerioAPI>[0], baseUrl: string): CareemListingOutlet | null {
  const $a = $(el);
  const href = $a.attr('href');
  const menuUrlAny = absolute(href, baseUrl);
  if (!menuUrlAny || !isCareemMenuUrl(menuUrlAny)) return null;
  const fromUrl = readCareemUrlIdentity(menuUrlAny);
  const attrId = clean($a.attr('data-outlet-id'));
  const outletId = fromUrl.outletId ?? (attrId && /^[1-9]\d*$/.test(attrId) ? attrId : undefined);
  const name = clean($a.find('h3').first().text());
  if (!outletId || !name || !fromUrl.slug) return null;

  let rating: number | undefined;
  let ratingCount: number | undefined;
  let deliveryTimeMinutes: number | undefined;
  let distanceKm: number | undefined;
  // The rating is the text next to the star icon.
  const star = clean($a.find('span:has(> svg) > span').first().text());
  const r = parseCareemNumber(star);
  if (r !== undefined && r > 0 && r <= 5) rating = r;
  $a.find('span').each((_, s) => {
    if ($(s).children('span,svg').length) return;
    const text = clean($(s).text());
    if (!text) return;
    const count = /^\(\s*([\d,٠-٩]+)\s*\)$/.exec(text);
    if (count) {
      const n = parseCareemNumber(count[1]);
      if (n !== undefined && Number.isInteger(n) && n > 0) ratingCount = n;
      return;
    }
    const km = /^([\d.٠-٩٫]+)\s*(km|كم)$/i.exec(text);
    if (km) {
      distanceKm = parseCareemNumber(km[1]);
      return;
    }
    const min = /^([\d٠-٩]+)\s*(min|mins|دقيقة|دقائق|د)$/i.exec(text);
    if (min) deliveryTimeMinutes = parseCareemNumber(min[1]);
  });

  const cuisineText = clean($a.find('p').last().text());
  const menuPath = new URL(menuUrlAny).pathname;
  let menuUrl: string;
  try {
    menuUrl = toCareemLocaleUrl(menuUrlAny, 'en');
  } catch {
    menuUrl = menuUrlAny;
  }
  const img = $a.find('img').first().attr('src');
  return {
    outletId,
    name,
    slug: fromUrl.slug,
    menuPath,
    menuUrl,
    imageUrl: img && /^https?:\/\//.test(img) ? img : undefined,
    rating,
    ratingCount,
    deliveryTimeMinutes,
    distanceKm,
    cuisines: cuisineText ? cuisineText.split(/\s*[,،]\s*/).filter(Boolean) : [],
  };
}

// null when the HTML is not a Careem listing page at all (no outlet cards and no pagination).
export function parseCareemListing(html: string, listingUrl?: string): CareemListingPage | null {
  if (typeof html !== 'string' || html === '') return null;
  const $ = cheerio.load(html);
  const canonical = $('link[rel="canonical"]').attr('href');
  const baseUrl = absolute(listingUrl, BASE) ?? canonical ?? BASE;

  const outlets: CareemListingOutlet[] = [];
  const seen = new Set<string>();
  $('a[data-outlet-id], a[href*="/outlet/"]').each((_, el) => {
    const outlet = parseCard($, el, baseUrl);
    if (!outlet || seen.has(outlet.outletId)) return;
    seen.add(outlet.outletId);
    outlets.push(outlet);
  });

  const nextPageUrl = absolute($('a[rel="next"]').first().attr('href'), baseUrl);
  const prevPageUrl = absolute($('a[rel="prev"]').first().attr('href'), baseUrl);
  if (outlets.length === 0 && !nextPageUrl && !prevPageUrl) return null;

  const pageUrl = listingUrl ?? canonical;
  const path = (() => {
    try {
      return new URL(pageUrl ?? '', BASE).pathname.split('/').filter(Boolean);
    } catch {
      return [];
    }
  })();
  const areaAt = path.indexOf('l');
  const urlIdentity = readCareemUrlIdentity(pageUrl);
  return {
    locale: urlIdentity.locale,
    url: pageUrl,
    citySlug: urlIdentity.citySlug,
    areaSlug: areaAt >= 0 ? path[areaAt + 1] : undefined,
    title: readBreadcrumbTitle($),
    page: pageNumber(pageUrl),
    nextPageUrl,
    prevPageUrl,
    outlets,
  };
}

// Bulk discovery: a Careem listing page → import candidates (same shape as the Deliveroo/Talabat ones).
export function candidatesFromCareemListing(html: string, listingUrl: string): DiscoveredPage | null {
  const page = parseCareemListing(html, listingUrl);
  if (!page) return null;
  const out: DiscoveredPage = { candidates: [], excluded: [] };
  for (const o of page.outlets) {
    if (!isLikelyRestaurantName(o.name)) {
      out.excluded.push({ name: o.name, reason: 'NOT_A_RESTAURANT' });
      continue;
    }
    out.candidates.push({
      platform: 'careem',
      platformRestaurantId: o.outletId,
      name: o.name,
      url: o.menuUrl,
      slug: o.slug,
      rating: o.rating,
      ratingCount: o.ratingCount,
      cuisines: o.cuisines,
      sourceUrl: listingUrl,
    });
  }
  return out;
}
