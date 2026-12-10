/**
 * Product-page enrichment for listing-only products (SHOPPING_BULK_LISTING_ONLY).
 *
 * Listing-only ingest saves products from search-result cards: title, price, one image, rating — offers carry
 * detailLevel 'listing'. When someone opens such a product, the backend calls POST /api/shopping/enrich
 * { productId }; this module fetches the product page of every listing-level offer (Scrape.do), and pushes the
 * result through the normal pipeline: description, brand, barcode and gallery are filled, the offer's detailLevel
 * is cleared (mergeOffer) and the product goes back to the backend's category mapping.
 *
 * Requests are de-duplicated (a product is attempted at most once per SHOPPING_ENRICH_COOLDOWN_MINUTES, default
 * 360), run SHOPPING_ENRICH_CONCURRENCY at a time (default 6) and the queue is capped (SHOPPING_ENRICH_MAX_QUEUE,
 * default 1000) so a traffic spike never turns into an unbounded credit spend.
 */
import { SITES, SiteKey, SITE_KEYS } from '../config/sites';
import type { BundledProduct, ProductData } from '../parsers/types';

export interface EnrichDeps {
  /** The stored product, or null */
  findProduct(id: string): Promise<any | null>;
  scrapeProduct(url: string): Promise<ProductData>;
  bundle(items: Array<{ site: SiteKey; data: ProductData }>, category: string, broadCategory: string, subCategory: string): Promise<BundledProduct[]>;
  /** S3 re-hosting of the bundles' images (in place) */
  rehost(bundles: BundledProduct[]): Promise<unknown>;
  push(bundles: BundledProduct[]): Promise<{ mongoInserted: number; mongoUpdated: number; errors: string[] }>;
  now(): Date;
  log?: Pick<Console, 'log' | 'warn'>;
}

export interface EnrichOptions {
  concurrency?: number;
  maxQueue?: number;
  cooldownMs?: number;
}

export type EnqueueResult =
  | { queued: true; position: number }
  | { queued: false; reason: 'invalid-id' | 'recently-attempted' | 'already-queued' | 'queue-full' };

/** Offers of a stored product whose page has not been read yet, on platforms we can scrape. */
export function listingOffers(doc: any): Array<{ site: SiteKey; url: string }> {
  return (doc?.retailers ?? [])
    .filter((r: any) => r?.detailLevel === 'listing' && typeof r.productUrl === 'string' && SITE_KEYS.includes(r.retailerId))
    .map((r: any) => ({ site: r.retailerId as SiteKey, url: r.productUrl as string }));
}

export function createEnricher(deps: EnrichDeps, opts: EnrichOptions = {}) {
  const concurrency = Math.max(1, opts.concurrency ?? 6);
  const maxQueue = Math.max(1, opts.maxQueue ?? 1000);
  const cooldownMs = Math.max(0, opts.cooldownMs ?? 6 * 3600_000);
  const log = deps.log ?? console;
  const queue: string[] = [];
  const queued = new Set<string>();
  const attemptedAt = new Map<string, number>();
  const stats = { enriched: 0, failed: 0, nothingToDo: 0 };
  let running = 0;

  const enrichOne = async (id: string): Promise<void> => {
    const doc = await deps.findProduct(id);
    const offers = listingOffers(doc);
    if (!doc || !offers.length) { stats.nothingToDo++; return; }
    const scrapedAt = deps.now().toISOString();
    const items: Array<{ site: SiteKey; data: ProductData }> = [];
    for (const o of offers) {
      try {
        const data = await deps.scrapeProduct(o.url);
        items.push({ site: o.site, data: { ...data, productUrl: o.url, scrapedAt, broadCategory: doc.category, subCategory: doc.subcategory } });
      } catch (e: any) {
        log.warn(`[enrich] ${o.site} ${o.url}: ${e?.message ?? e}`);
      }
    }
    if (!items.length) { stats.failed++; return; }
    const bundles = await deps.bundle(items, doc.name ?? '', doc.category ?? 'General', doc.subcategory ?? 'General');
    await deps.rehost(bundles);
    const r = await deps.push(bundles);
    stats.enriched++;
    log.log(`[enrich] ${id}: ${items.length}/${offers.length} page(s) read → ${r.mongoUpdated} updated, ${r.mongoInserted} new${r.errors.length ? `, ${r.errors.length} error(s)` : ''}`);
  };

  const pump = () => {
    while (running < concurrency && queue.length) {
      const id = queue.shift()!;
      queued.delete(id);
      running++;
      enrichOne(id)
        .catch(e => { stats.failed++; log.warn(`[enrich] ${id} failed: ${e?.message ?? e}`); })
        .finally(() => { running--; pump(); });
    }
  };

  return {
    enqueue(productId: unknown): EnqueueResult {
      const id = String(productId ?? '').trim();
      if (!/^[a-f0-9]{24}$/i.test(id)) return { queued: false, reason: 'invalid-id' };
      if (queued.has(id)) return { queued: false, reason: 'already-queued' };
      const last = attemptedAt.get(id);
      const now = deps.now().getTime();
      if (last !== undefined && now - last < cooldownMs) return { queued: false, reason: 'recently-attempted' };
      if (queue.length >= maxQueue) return { queued: false, reason: 'queue-full' };
      attemptedAt.set(id, now);
      // The map only needs ids inside the cooldown window
      if (attemptedAt.size > 50_000) for (const [k, t] of attemptedAt) if (now - t >= cooldownMs) attemptedAt.delete(k);
      queue.push(id);
      queued.add(id);
      pump();
      return { queued: true, position: queue.length };
    },
    status() {
      return { running, queued: queue.length, concurrency, maxQueue, cooldownMinutes: Math.round(cooldownMs / 60000), ...stats };
    },
  };
}

export type Enricher = ReturnType<typeof createEnricher>;

let singleton: Enricher | null = null;

/** The server's enricher, wired to Scrape.do, the bundler, S3 and products_clean. */
export function shoppingEnricher(env: NodeJS.ProcessEnv = process.env): Enricher {
  if (singleton) return singleton;
  const num = (v: string | undefined, d: number) => (v?.trim() && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  singleton = createEnricher({
    async findProduct(id) {
      const { getMongoDb } = await import('../shared/db/mongo');
      const { ObjectId } = await import('mongodb');
      return (await getMongoDb()).collection('products_clean').findOne({ _id: new ObjectId(id) });
    },
    async scrapeProduct(url) {
      const { defaultBulkScrapeDeps } = await import('../services/playwright.service');
      return defaultBulkScrapeDeps.scrapeProduct(url);
    },
    async bundle(items, category, broad, sub) {
      const { bundleProducts } = await import('../services/bundler.service');
      return bundleProducts(items, category, broad, sub);
    },
    async rehost(bundles) {
      const { createS3Rehoster, rehostBundleImages, createMongoImageMap } = await import('../services/shopping-images');
      const { getMongoDb } = await import('../shared/db/mongo');
      return rehostBundleImages(bundles, createS3Rehoster(), createMongoImageMap(await getMongoDb()));
    },
    async push(bundles) {
      const { pushToDatabase } = await import('../cron/push-pipeline');
      const { isOwnS3Url } = await import('../utils/s3.util');
      return pushToDatabase(bundles, { isOwnImage: isOwnS3Url });
    },
    now: () => new Date(),
  }, {
    concurrency: num(env.SHOPPING_ENRICH_CONCURRENCY, 6),
    maxQueue: num(env.SHOPPING_ENRICH_MAX_QUEUE, 1000),
    cooldownMs: num(env.SHOPPING_ENRICH_COOLDOWN_MINUTES, 360) * 60_000,
  });
  return singleton;
}

/** Sites whose search pages can be ingested listing-only (have a card parser). */
export const LISTING_ONLY_SITES = SITE_KEYS.filter(k => !!SITES[k].parseSearchCards);
