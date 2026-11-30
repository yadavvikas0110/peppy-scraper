import { isLikelyRestaurantName, type DiscoveredPage } from '../../bulk/bulk.discover';
import { keetaShopRef, parseKeetaListing, toKeetaLocaleUrl } from './keeta.listing';

/*
 * Keeta listing page → bulk discovery candidates (same shape as candidatesFromTalabatListing).
 *
 * Keeta has no web menu page, so a candidate's `url` is NOT a menu URL: it is the EN listing's own JSON-LD @id for the
 * shop (<EN listing URL>#restaurant-<shopId>). Candidates are useful for coverage/pairing (names, ids, images), but there
 * is no dining adapter that can import them; do not queue them for a menu import.
 *
 * Cards carry no vertical/category, so groceries and shops are excluded by name (isLikelyRestaurantName).
 */
export function candidatesFromKeetaListing(html: string, listingUrl: string): DiscoveredPage | null {
  const page = parseKeetaListing(html, listingUrl);
  if (page.dataSource === 'none' || page.status === 'not-found' || page.status === 'unknown') return null;
  let enListingUrl: string;
  try {
    enListingUrl = toKeetaLocaleUrl(page.canonicalUrl ?? listingUrl, 'en');
  } catch {
    return null;
  }
  const out: DiscoveredPage = { candidates: [], excluded: [] };
  for (const m of page.merchants) {
    if (!isLikelyRestaurantName(m.name)) {
      out.excluded.push({ name: m.name, reason: 'NOT_A_RESTAURANT' });
      continue;
    }
    out.candidates.push({
      platform: 'keeta',
      platformRestaurantId: m.id,
      name: m.name,
      url: keetaShopRef(enListingUrl, m.id),
      sourceUrl: listingUrl,
      offerLabels: m.isFreeDelivery ? ['Free delivery'] : undefined,
    });
  }
  return out;
}
