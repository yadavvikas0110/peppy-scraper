/**
 * "Already scraped recently" check for the bulk pipeline, so a run does not pay again for products it
 * (or an earlier run, on any machine) observed within the freshness window.
 *
 * Built from products_clean: every offer with lastSeenAt inside the window, keyed by retailer +
 * marketplace id (ASIN / SKU / product id) and by retailer + canonical URL — the same identities the
 * push uses to merge, so URL variants (tracking params, slugs) are recognised too.
 */
import { canonicalProductUrl, marketplaceIdFor } from '../services/product-identity';

const idKey = (retailerId: string, id: string) => `${retailerId}:id:${String(id).toUpperCase()}`;
const urlKey = (retailerId: string, url: string) => `${retailerId}:url:${url}`;

export function offerKeys(retailerId: string, productUrl?: string | null, externalId?: string | null, canonicalUrl?: string | null): string[] {
  const keys: string[] = [];
  const id = externalId ?? marketplaceIdFor(retailerId, productUrl);
  if (id) keys.push(idKey(retailerId, id));
  const canonical = canonicalUrl ?? canonicalProductUrl(productUrl);
  if (canonical) keys.push(urlKey(retailerId, canonical));
  return keys;
}

export interface FreshIndex {
  size: number;
  isFresh(site: string, url: string): boolean;
}

/**
 * Per-platform skip windows on top of SHOPPING_BULK_FRESH_HOURS (default 168 h = weekly for every platform).
 * Override with SHOPPING_BULK_FRESH_HOURS_BY_PLATFORM="homecentre:336,noon:72".
 */
export const DEFAULT_PLATFORM_FRESH_HOURS: Record<string, number> = {};

export function parsePlatformFreshHours(raw: string | undefined, defaults: Record<string, number> = DEFAULT_PLATFORM_FRESH_HOURS): Record<string, number> {
  const out: Record<string, number> = { ...defaults };
  for (const part of (raw ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const [k, v] = part.split(':').map(s => s.trim());
    const n = Number(v);
    if (!k || !Number.isFinite(n) || n < 0 || n > 24 * 30) throw new Error(`SHOPPING_BULK_FRESH_HOURS_BY_PLATFORM: bad entry "${part}" (use platform:hours, hours 0–720)`);
    out[k.toLowerCase()] = n;
  }
  return out;
}

/** Skip window of one platform: its own entry, else the general window — never shorter than the general one is not required. */
export function freshHoursFor(retailerId: string, generalHours: number, perPlatform: Record<string, number> = {}): number {
  return perPlatform[retailerId] ?? generalHours;
}

export function buildFreshIndex(docs: any[], cutoff: Date | ((retailerId: string) => Date)): FreshIndex {
  const cutoffFor = typeof cutoff === 'function' ? cutoff : () => cutoff;
  const keys = new Set<string>();
  for (const d of docs) {
    for (const r of d?.retailers ?? []) {
      if (!r?.retailerId || !r.lastSeenAt || r.isStale === true || new Date(r.lastSeenAt) < cutoffFor(r.retailerId)) continue;
      for (const k of offerKeys(r.retailerId, r.productUrl, r.externalId, r.canonicalUrl)) keys.add(k);
    }
  }
  return {
    size: keys.size,
    isFresh: (site, url) => offerKeys(site, url).some(k => keys.has(k)),
  };
}

export async function loadFreshIndex(
  col: { find(filter: object, options?: object): { toArray(): Promise<any[]> } },
  freshForHours: number,
  now: Date = new Date(),
  perPlatformHours: Record<string, number> = {},
): Promise<FreshIndex> {
  const hoursOf = (id: string) => freshHoursFor(id, freshForHours, perPlatformHours);
  const cutoffOf = (id: string) => new Date(now.getTime() - hoursOf(id) * 3600 * 1000);
  // Read back as far as the longest window; each offer is then judged by its own platform's window
  const longest = Math.max(freshForHours, ...Object.values(perPlatformHours));
  const earliest = new Date(now.getTime() - longest * 3600 * 1000);
  const docs = await col.find(
    { retailers: { $elemMatch: { lastSeenAt: { $gte: earliest }, isStale: { $ne: true } } } },
    { projection: { 'retailers.retailerId': 1, 'retailers.productUrl': 1, 'retailers.externalId': 1, 'retailers.canonicalUrl': 1, 'retailers.lastSeenAt': 1, 'retailers.isStale': 1 } },
  ).toArray();
  return buildFreshIndex(docs, cutoffOf);
}

/**
 * New-only mode (SHOPPING_BULK_NEW_ONLY=true): every offer already stored — however old, stale or not — counts as
 * known, so a pass pays only for products that are not in the database yet. Refreshes are off until the flag is unset.
 */
export async function loadKnownIndex(
  col: { find(filter: object, options?: object): { toArray(): Promise<any[]> } },
): Promise<FreshIndex> {
  const docs = await col.find(
    { 'retailers.0': { $exists: true } },
    { projection: { 'retailers.retailerId': 1, 'retailers.productUrl': 1, 'retailers.externalId': 1, 'retailers.canonicalUrl': 1 } },
  ).toArray();
  const keys = new Set<string>();
  for (const d of docs) {
    for (const r of d?.retailers ?? []) {
      if (!r?.retailerId) continue;
      for (const k of offerKeys(r.retailerId, r.productUrl, r.externalId, r.canonicalUrl)) keys.add(k);
    }
  }
  return { size: keys.size, isFresh: (site, url) => offerKeys(site, url).some(k => keys.has(k)) };
}

/** "true" / "1" / "yes" (any case) */
export function envFlag(v: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((v ?? '').trim());
}
