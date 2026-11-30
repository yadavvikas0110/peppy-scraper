import type { DiscoveredPage } from '../../bulk/bulk.discover';
import { isLikelyRestaurantName } from '../../bulk/bulk.discover';
import type { ImportCandidate } from '../../bulk/bulk.types';
import { isPlainRecord } from '../../dining.object';
import { isNoonFoodOutletCode, noonFoodImageUrl, noonFoodOutletUrl, noonFoodZoneApiUrl, readNoonFoodZone } from './noon-food.urls';

/*
 * A noon Food zone listing. The zone page (https://food.noon.com/uae-en/zone/Deira/) is a client-rendered shell;
 * the outlets come from the JSON it loads:
 *   GET https://food.noon.com/_svc/mp-food-api-catalog/api/canonical-zone/<Zone>
 * (plain Scrape.do request, 1 credit). `results[]` mixes banner rows ({modules: […]}) with outlet rows
 * ({type: "outlet", outletCode, name, cuisines, rating, delivery, tag, …}), sorted by popularity.
 *
 * Pagination: the response reports nbPages 1 and returns at most 60 outlets (search.limit); `?page=2` and
 * …/canonical-zone/<Zone>/search?type=outlet&page=2 return the same 60 outlets. Coverage is widened by listing
 * more zones (GET …/mp-food-api-catalog/api/canonical-zones lists the zone names per city), not by paging.
 * Outlet rows carry no coordinates.
 */

export interface NoonFoodListingOutlet {
  outletCode: string;
  restaurantCode?: string;
  name: string;
  cuisines: string[];
  rating?: number;
  ratingCount?: number;
  ratingCountText?: string;
  deliveryFee?: number;
  minimumOrder?: number;
  deliveryTime?: string;
  // Metres from the zone centre.
  distance?: number;
  operatingStatusCode?: string;
  imageUrl?: string;
  // Offer badge text (e.g. "10 Double Baik Combo", "Free Delivery").
  offerLabels: string[];
}

export interface NoonFoodListingPage {
  zone?: string;
  page: number;
  nbPages?: number;
  nbHits?: number;
  outlets: NoonFoodListingOutlet[];
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

// noon renders some symbols (e.g. the dirham sign in "\uE001 10 …") with private-use icon-font glyphs; they are dropped.
const ICON_GLYPHS = /[\uE000-\uF8FF]/g;

function str(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(ICON_GLYPHS, '').replace(/\s+/g, ' ').trim();
  return text || undefined;
}

export function parseNoonFoodListing(body: string, listingUrl?: string): NoonFoodListingPage | null {
  if (typeof body !== 'string' || !body.trim().startsWith('{')) return null;
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isPlainRecord(data) || !Array.isArray(data.results)) return null;

  const outlets: NoonFoodListingOutlet[] = [];
  const seen = new Set<string>();
  // Some catalog responses list outlets in `hits` instead of `results`.
  const rows = [...data.results, ...(Array.isArray(data.hits) ? data.hits : [])];
  for (const raw of rows) {
    if (!isPlainRecord(raw) || raw.type !== 'outlet') continue;
    const outletCode = str(raw.outletCode);
    const name = str(raw.name);
    if (!outletCode || !isNoonFoodOutletCode(outletCode) || !name || seen.has(outletCode)) continue;
    seen.add(outletCode);
    const rating = isPlainRecord(raw.rating) ? raw.rating : {};
    const delivery = isPlainRecord(raw.delivery) ? raw.delivery : {};
    const media = isPlainRecord(raw.media) ? raw.media : {};
    const score = num(rating.score);
    const count = num(rating.count);
    outlets.push({
      outletCode,
      restaurantCode: str(raw.restaurantCode),
      name,
      cuisines: Array.isArray(raw.cuisines) ? raw.cuisines.map(str).filter((c): c is string => !!c) : [],
      rating: score !== undefined && score > 0 && score <= 5 ? score : undefined,
      ratingCount: count !== undefined && Number.isInteger(count) && count > 0 ? count : undefined,
      ratingCountText: str(rating.displayCount),
      deliveryFee: num(delivery.fee),
      minimumOrder: num(delivery.minOrder),
      deliveryTime: str(delivery.time),
      distance: num(raw.distance),
      operatingStatusCode: str(raw.operatingStatusCode),
      imageUrl: noonFoodImageUrl(media.heroImage),
      offerLabels: [...new Set([str(raw.tag), str(raw.extendedTag), str(delivery.tag)].filter((t): t is string => !!t))],
    });
  }

  const search = isPlainRecord(data.search) ? data.search : {};
  return {
    zone: listingUrl ? readNoonFoodZone(listingUrl) : undefined,
    page: num(search.page) ?? 1,
    nbPages: num(data.nbPages),
    nbHits: num(data.nbHits),
    outlets,
  };
}

// The listing JSON URL for a zone page URL (or a bare zone name).
export function noonFoodListingApiUrl(zoneOrPageUrl: string): string {
  const zone = /^https?:\/\//i.test(zoneOrPageUrl) ? readNoonFoodZone(zoneOrPageUrl) : zoneOrPageUrl.trim();
  if (!zone) throw new Error('Not a noon Food zone URL');
  return noonFoodZoneApiUrl(zone);
}

export function candidatesFromNoonFoodListing(html: string, listingUrl: string): DiscoveredPage | null {
  const page = parseNoonFoodListing(html, listingUrl);
  if (!page) return null;
  const out: DiscoveredPage = { candidates: [], excluded: [], totalVendors: page.nbHits };
  for (const o of page.outlets) {
    if (!isLikelyRestaurantName(o.name)) {
      out.excluded.push({ name: o.name, reason: 'NOT_A_RESTAURANT' });
      continue;
    }
    const candidate: ImportCandidate = {
      platform: 'noon-food',
      platformRestaurantId: o.outletCode,
      name: o.name,
      url: noonFoodOutletUrl(o.outletCode, 'en'),
      rating: o.rating,
      ratingCount: o.ratingCount,
      cuisines: o.cuisines,
      sourceUrl: listingUrl,
      offerLabels: o.offerLabels,
    };
    out.candidates.push(candidate);
  }
  return out;
}
