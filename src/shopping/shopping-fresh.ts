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

/**
 * Offer keys held as 53-bit hashes in one sorted Float64Array (8 bytes a key) instead of a Set of strings.
 * products_clean holds millions of offers: the string Set (and the documents read with toArray before it)
 * went past the heap limit and the bulk pass died before scraping anything. A hash collision only makes one
 * product look already scraped for one pass (chance about n / 2^53 a lookup).
 */
export function keyHash(key: string): number {
  let h1 = 0x811c9dc5, h2 = 0x9747b28c;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
    h2 ^= h2 >>> 15;
  }
  return (h2 >>> 11) * 4294967296 + (h1 >>> 0); // 21 + 32 bits: an exact integer below 2^53
}

export class OfferKeySet {
  private buf = new Float64Array(1 << 16);
  private n = 0;
  private sorted: Float64Array | null = null;

  add(key: string): void {
    if (this.sorted) throw new Error('OfferKeySet: add after seal');
    if (this.n === this.buf.length) { const next = new Float64Array(this.buf.length * 2); next.set(this.buf); this.buf = next; }
    this.buf[this.n++] = keyHash(key);
  }

  /** Sort and drop duplicates; called once, after the last add. */
  seal(): this {
    const a = this.buf.subarray(0, this.n).sort();
    let w = 0;
    for (let i = 0; i < a.length; i++) if (i === 0 || a[i] !== a[w - 1]) a[w++] = a[i];
    this.sorted = a.slice(0, w);
    this.buf = new Float64Array(0);
    return this;
  }

  get size(): number { return this.sorted ? this.sorted.length : this.n; }

  has(key: string): boolean {
    const a = this.sorted ?? this.seal().sorted!;
    const h = keyHash(key);
    let lo = 0, hi = a.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (a[mid] === h) return true;
      if (a[mid] < h) lo = mid + 1; else hi = mid - 1;
    }
    return false;
  }
}

function indexOf(keys: OfferKeySet): FreshIndex {
  keys.seal();
  return { size: keys.size, isFresh: (site, url) => offerKeys(site, url).some(k => keys.has(k)) };
}

/** Documents one at a time: the driver cursor (batches) when there is one, else toArray (test stubs). */
export async function* eachDoc(found: any, batchSize = 5000): AsyncGenerator<any> {
  if (found && typeof found[Symbol.asyncIterator] === 'function') {
    if (typeof found.batchSize === 'function') found.batchSize(batchSize);
    for await (const d of found) yield d;
    return;
  }
  for (const d of await found.toArray()) yield d;
}

function addFreshOffers(keys: OfferKeySet, d: any, cutoffFor: (retailerId: string) => Date): void {
  for (const r of d?.retailers ?? []) {
    if (!r?.retailerId || !r.lastSeenAt || r.isStale === true || new Date(r.lastSeenAt) < cutoffFor(r.retailerId)) continue;
    for (const k of offerKeys(r.retailerId, r.productUrl, r.externalId, r.canonicalUrl)) keys.add(k);
  }
}

export function buildFreshIndex(docs: any[], cutoff: Date | ((retailerId: string) => Date)): FreshIndex {
  const cutoffFor = typeof cutoff === 'function' ? cutoff : () => cutoff;
  const keys = new OfferKeySet();
  for (const d of docs) addFreshOffers(keys, d, cutoffFor);
  return indexOf(keys);
}

type FindCol = { find(filter: object, options?: object): any };

export async function loadFreshIndex(
  col: FindCol,
  freshForHours: number,
  now: Date = new Date(),
  perPlatformHours: Record<string, number> = {},
): Promise<FreshIndex> {
  const hoursOf = (id: string) => freshHoursFor(id, freshForHours, perPlatformHours);
  const cutoffOf = (id: string) => new Date(now.getTime() - hoursOf(id) * 3600 * 1000);
  // Read back as far as the longest window; each offer is then judged by its own platform's window
  const longest = Math.max(freshForHours, ...Object.values(perPlatformHours));
  const earliest = new Date(now.getTime() - longest * 3600 * 1000);
  const keys = new OfferKeySet();
  const found = col.find(
    { retailers: { $elemMatch: { lastSeenAt: { $gte: earliest }, isStale: { $ne: true } } } },
    { projection: { _id: 0, 'retailers.retailerId': 1, 'retailers.productUrl': 1, 'retailers.externalId': 1, 'retailers.canonicalUrl': 1, 'retailers.lastSeenAt': 1, 'retailers.isStale': 1 } },
  );
  for await (const d of eachDoc(found)) addFreshOffers(keys, d, cutoffOf);
  return indexOf(keys);
}

/**
 * New-only mode (SHOPPING_BULK_NEW_ONLY=true): every offer already stored — however old, stale or not — counts as
 * known, so a pass pays only for products that are not in the database yet. Refreshes are off until the flag is unset.
 */
export async function loadKnownIndex(col: FindCol): Promise<FreshIndex> {
  const keys = new OfferKeySet();
  const found = col.find(
    { 'retailers.0': { $exists: true } },
    { projection: { _id: 0, 'retailers.retailerId': 1, 'retailers.productUrl': 1, 'retailers.externalId': 1, 'retailers.canonicalUrl': 1 } },
  );
  for await (const d of eachDoc(found)) {
    for (const r of d?.retailers ?? []) {
      if (!r?.retailerId) continue;
      for (const k of offerKeys(r.retailerId, r.productUrl, r.externalId, r.canonicalUrl)) keys.add(k);
    }
  }
  return indexOf(keys);
}

/** "true" / "1" / "yes" (any case) */
export function envFlag(v: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((v ?? '').trim());
}
