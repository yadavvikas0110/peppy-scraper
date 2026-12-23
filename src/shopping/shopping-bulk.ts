/**
 * Shopping bulk pipeline — scrape many categories across many platforms in parallel, merge the same
 * product across platforms, re-host images on S3, and write to products_clean.
 *
 *   catalog (config/shopping-catalog.json)            one entry per category, with the platforms that sell it
 *        │
 *        ├─ category job ×N in parallel (categoryConcurrency)
 *        │     └─ scrapeBulk: one lane per platform, in parallel; productConcurrency pages at once per lane
 *        │           → in-memory cross-platform bundling (bundler: barcode, then guarded title match)
 *        │
 *        ├─ S3 image re-hosting (shared cache: an image is uploaded once per run; failed images are dropped)
 *        │
 *        └─ ONE writer at a time (pushes are serialised): pushToDatabase merges each product into the stored
 *           document of the same listing, the same barcode, the same name, or — guarded — the same product
 *           on another platform (services/cross-match.ts); then asks the backend to map categories.
 *
 * Every network/DB effect is injected (BulkRunDeps), so the orchestration is tested offline.
 * Checkpoints and stop/resume come from scrapeBulk: a stopped or credit-exhausted job publishes nothing
 * and resumes from its checkpoint on the next run.
 */
import * as fs from 'fs';
import * as path from 'path';
import { SiteKey, SITE_KEYS, SITES } from '../config/sites';
import { partitionSites } from '../config/transport-policy';
import { getBroadCategoryBaseTags } from '../config/taxonomy';
import type { BundledProduct } from '../parsers/types';
import type { BulkScrapeDeps, BundledBulkResult, JobStatus, SiteOutcome, scrapeBulk } from '../services/playwright.service';
import type { PushResult } from '../cron/push-pipeline';
import type { ImageRehoster } from '../custom/core/images-s3';
import { BundleImageStats, ImageMapStore, prepareBundleImagesDeferred, rehostBundleImages } from '../services/shopping-images';
import { platformStatsKey, type QueryOutcome } from './shopping-query-stats';

// ── Catalog ───────────────────────────────────────────────────────────────────

export interface CatalogCategory {
  /** Permanent id: names checkpoints and report rows */
  key: string;
  label: string;
  /** Search text, used on platforms without a category page for `categoryKey` */
  category: string;
  /** Key into each platform's SITES[...].categories (category browse pages) */
  categoryKey?: string;
  broadCategory: string;
  subCategory: string;
  /** Products per platform per run */
  count: number;
  platforms: SiteKey[];
  enabled?: boolean;
  /** Search order (SITES[p].searchSorts key) — set on the variants expandSortVariants adds */
  sort?: string;
  /** Price band "min-max" (AED) — set on the variants expandPriceBands adds */
  priceBand?: string;
  /**
   * A listing page to paginate instead of searching for `category` — e.g. a Noon category from its sitemap
   * (scripts/catalog-from-noon-sitemap.js). One platform only; `category` is then just a label for reports.
   */
  listingUrl?: string;
  /** false = no extra search orders or price bands for this entry (narrow searches, sitemap listings) */
  variants?: boolean;
}

const KEY_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Validates the catalog file. Throws with every problem listed, so a bad edit never half-runs. */
export function parseCatalog(raw: unknown, source = 'catalog'): CatalogCategory[] {
  const list: any[] = Array.isArray(raw) ? raw : (raw as any)?.categories;
  if (!Array.isArray(list)) throw new Error(`${source}: expected { "categories": [...] }`);
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const c of list) {
    const id = JSON.stringify(c?.key ?? c?.label ?? '?');
    for (const f of ['key', 'label', 'category', 'broadCategory', 'subCategory'] as const) {
      if (typeof c?.[f] !== 'string' || !c[f].trim()) problems.push(`${id}: missing "${f}"`);
    }
    if (typeof c?.key === 'string') {
      if (!KEY_RE.test(c.key)) problems.push(`${id}: key must be lowercase letters, digits and dashes`);
      if (seen.has(c.key)) problems.push(`${id}: duplicate key`);
      seen.add(c.key);
    }
    if (!Number.isInteger(c?.count) || c.count < 1 || c.count > 10000) problems.push(`${id}: count must be an integer 1–10000`);
    if (!Array.isArray(c?.platforms) || c.platforms.length === 0) problems.push(`${id}: platforms must list at least one site`);
    for (const p of c?.platforms ?? []) {
      if (!SITE_KEYS.includes(p)) problems.push(`${id}: unknown platform "${p}"`);
    }
    if (typeof c?.broadCategory === 'string' && typeof c?.subCategory === 'string'
      && getBroadCategoryBaseTags(c.broadCategory, c.subCategory).length === 0) {
      problems.push(`${id}: unknown taxonomy "${c.broadCategory} > ${c.subCategory}" (src/config/taxonomy.ts)`);
    }
    if (c?.listingUrl !== undefined) {
      let host = '';
      try { host = new URL(c.listingUrl).hostname.replace(/^www\./, ''); } catch { /* reported below */ }
      const site = Array.isArray(c?.platforms) && c.platforms.length === 1 ? SITES[c.platforms[0] as SiteKey] : null;
      if (!site) problems.push(`${id}: listingUrl needs exactly one platform`);
      else if (!/^https:\/\//.test(String(c.listingUrl)) || (host !== site.hostname && !host.endsWith(`.${site.hostname}`))) {
        problems.push(`${id}: listingUrl must be an https URL on ${site.hostname}`);
      }
    }
    // A platform without a category page for this key falls back to search — that must be intended
    if (c?.categoryKey) {
      const browsable = (c.platforms ?? []).filter((p: SiteKey) => SITES[p]?.categories?.[c.categoryKey]);
      if (browsable.length === 0) problems.push(`${id}: categoryKey "${c.categoryKey}" exists on none of its platforms`);
    }
  }
  if (problems.length) throw new Error(`${source} has ${problems.length} problem(s):\n  - ${problems.join('\n  - ')}`);
  return list as CatalogCategory[];
}

// src/shopping → ../../config ; dist/src/shopping → ../../../config
export const DEFAULT_CATALOG_FILE = [
  path.join(__dirname, '..', '..', 'config', 'shopping-catalog.json'),
  path.join(__dirname, '..', '..', '..', 'config', 'shopping-catalog.json'),
].find(p => fs.existsSync(p)) ?? path.join(process.cwd(), 'config', 'shopping-catalog.json');

/**
 * One catalog file, or several separated by commas ("config/shopping-catalog.json,config/shopping-catalog-noon.json");
 * relative paths resolve from the working directory. Keys must be unique across all files.
 */
export function loadCatalog(file = DEFAULT_CATALOG_FILE): CatalogCategory[] {
  const files = file.split(',').map(f => f.trim()).filter(Boolean);
  const all = files.flatMap(f => parseCatalog(JSON.parse(fs.readFileSync(path.resolve(f), 'utf8')), f));
  const seen = new Set<string>();
  const dup = all.filter(c => (seen.has(c.key) ? true : (seen.add(c.key), false))).map(c => c.key);
  if (dup.length) throw new Error(`Duplicate catalog key(s) across ${files.join(', ')}: ${[...new Set(dup)].slice(0, 10).join(', ')}`);
  return all;
}

/** Categories to run: enabled ones, optionally narrowed by key and by platform. */
export function selectCategories(
  catalog: CatalogCategory[],
  filter: { keys?: string[]; platforms?: SiteKey[]; includeDisabled?: boolean } = {},
): CatalogCategory[] {
  const unknown = (filter.keys ?? []).filter(k => !catalog.some(c => c.key === k));
  if (unknown.length) throw new Error(`Unknown category key(s): ${unknown.join(', ')}`);
  return catalog
    .filter(c => (filter.keys?.length ? filter.keys.includes(c.key) : filter.includeDisabled || c.enabled !== false))
    .map(c => ({ ...c, platforms: filter.platforms?.length ? c.platforms.filter(p => filter.platforms!.includes(p)) : c.platforms }))
    .filter(c => c.platforms.length > 0);
}

/**
 * "amazon:price-asc|price-desc|newest|reviews,noon:price-asc" → { amazon: [...], noon: [...] }.
 * Unknown platforms or orders are refused, so a typo never silently turns the variants off.
 */
export function parseSortVariants(raw: string | undefined): Partial<Record<SiteKey, string[]>> {
  const out: Partial<Record<SiteKey, string[]>> = {};
  for (const part of (raw ?? '').split(',').map(x => x.trim()).filter(Boolean)) {
    const [site, list = ''] = part.split(':').map(x => x.trim());
    const sorts = SITES[site as SiteKey]?.searchSorts;
    if (!sorts) throw new Error(`SHOPPING_BULK_SORTS: "${site}" has no search orders (known: ${SITE_KEYS.filter(k => SITES[k].searchSorts).join(', ')})`);
    const wanted = list.split('|').map(x => x.trim()).filter(Boolean);
    const bad = wanted.filter(w => !sorts[w]);
    if (bad.length) throw new Error(`SHOPPING_BULK_SORTS: unknown order(s) for ${site}: ${bad.join(', ')} (known: ${Object.keys(sorts).join(', ')})`);
    if (wanted.length) out[site as SiteKey] = wanted;
  }
  return out;
}

/** Default extra orders: Amazon stops at 7 pages per search, so its keywords also run sorted 4 other ways. */
export const DEFAULT_SORT_VARIANTS = 'amazon:price-asc|price-desc|newest|reviews';

/**
 * Adds, after each category, one variant per extra search order — `<key>--<order>`, only on the platforms that
 * search this category (not those browsing a category page) and support that order. Every variant is an ordinary
 * category job (own checkpoint, own stats row); products already in the database are still skipped by isFresh.
 */
export function expandSortVariants(categories: CatalogCategory[], variants: Partial<Record<SiteKey, string[]>>): CatalogCategory[] {
  const orders = [...new Set(Object.values(variants).flat())] as string[];
  if (!orders.length) return categories;
  const out: CatalogCategory[] = [];
  for (const c of categories) {
    out.push(c);
    if (c.sort || c.variants === false || c.listingUrl) continue;
    for (const order of orders) {
      const platforms = c.platforms.filter(p => variants[p]?.includes(order) && !(c.categoryKey && SITES[p].categories?.[c.categoryKey]));
      if (platforms.length) out.push({ ...c, key: `${c.key}--${order}`, label: `${c.label} (${order})`, platforms, sort: order });
    }
  }
  return out;
}

/**
 * "amazon:0-25|25-50|50-100" → { amazon: ['0-25', '25-50', '50-100'] }. Only sites with a price filter
 * (SITES[p].priceFilter) are accepted, and every band must be "min-max" with max > min.
 */
export function parsePriceBands(raw: string | undefined): Partial<Record<SiteKey, string[]>> {
  const out: Partial<Record<SiteKey, string[]>> = {};
  for (const part of (raw ?? '').split(',').map(x => x.trim()).filter(Boolean)) {
    const [site, list = ''] = part.split(':').map(x => x.trim());
    if (!SITES[site as SiteKey]?.priceFilter) {
      throw new Error(`SHOPPING_BULK_PRICE_BANDS: "${site}" has no price filter (known: ${SITE_KEYS.filter(k => SITES[k].priceFilter).join(', ')})`);
    }
    const bands = list.split('|').map(x => x.trim()).filter(Boolean);
    const bad = bands.filter(b => { const m = b.match(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/); return !m || Number(m[2]) <= Number(m[1]); });
    if (bad.length) throw new Error(`SHOPPING_BULK_PRICE_BANDS: bad band(s) for ${site}: ${bad.join(', ')} (use "min-max" in AED)`);
    if (bands.length) out[site as SiteKey] = [...new Set(bands)];
  }
  return out;
}

/** Default price bands (AED) for listing-only runs: 9 bands, so one Amazon keyword reaches up to 9 × 7 pages. */
export const DEFAULT_PRICE_BANDS = 'amazon:0-25|25-50|50-100|100-200|200-400|400-800|800-1600|1600-5000|5000-1000000';

/**
 * Adds, after each unsorted category, one variant per price band — `<key>--p<min>-<max>` — on the platforms that
 * search this category (not those browsing a category page) and have bands configured. Like sort variants, every
 * band is an ordinary category job with its own checkpoint and statistics row.
 */
export function expandPriceBands(categories: CatalogCategory[], bands: Partial<Record<SiteKey, string[]>>): CatalogCategory[] {
  const all = [...new Set(Object.values(bands).flat())] as string[];
  if (!all.length) return categories;
  const out: CatalogCategory[] = [];
  for (const c of categories) {
    out.push(c);
    if (c.sort || c.priceBand || c.variants === false || c.listingUrl) continue;
    for (const band of all) {
      const platforms = c.platforms.filter(p => bands[p]?.includes(band) && !(c.categoryKey && SITES[p].categories?.[c.categoryKey]));
      if (platforms.length) out.push({ ...c, key: `${c.key}--p${band}`, label: `${c.label} (AED ${band})`, platforms, priceBand: band });
    }
  }
  return out;
}

/** The catalog key a variant was made from ("air-fryers--price-asc" → "air-fryers"). */
export function baseCategoryKey(key: string): string {
  return key.split('--')[0];
}

/** "2/3" → { index: 2, total: 3 } (1-based); null for empty. Throws on anything else. */
export function parseShard(raw: string | undefined): { index: number; total: number } | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  const m = v.match(/^(\d+)\s*\/\s*(\d+)$/);
  const index = m ? Number(m[1]) : NaN;
  const total = m ? Number(m[2]) : NaN;
  if (!m || total < 1 || index < 1 || index > total) throw new Error(`SHOPPING_BULK_SHARD must look like "1/2" (got "${v}")`);
  return { index, total };
}

/**
 * This server's share of the categories: a stable hash of the base catalog key, so every server given the same
 * catalog and "i/n" takes a disjoint part, and all variants (sorts, price bands) of one keyword stay together.
 */
export function selectShard<T extends { key: string }>(categories: T[], shard: { index: number; total: number } | null): T[] {
  if (!shard || shard.total === 1) return categories;
  const bucket = (key: string) => {
    let h = 2166136261;
    for (const ch of baseCategoryKey(key)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    return h % shard.total;
  };
  return categories.filter(c => bucket(c.key) === shard.index - 1);
}

// ── Run ───────────────────────────────────────────────────────────────────────

export interface BulkRunOptions {
  categories: CatalogCategory[];
  /** Category jobs at once (default 2) */
  categoryConcurrency?: number;
  /** Product pages at once per platform lane (default 3) */
  productConcurrency?: number;
  /** Listing pages at once per platform lane (default 1) */
  listingConcurrency?: number;
  /** Override every category's count (pilots) */
  countPerPlatform?: number;
  /** Scrape and bundle only: no S3 upload, no database write */
  dryRun?: boolean;
  /**
   * Products scraped recently (any run, any machine) — skipped, and pagination goes deeper to find
   * new ones instead (see BulkScrapeDeps.discoverPastFresh). Omit to scrape everything found.
   */
  isFresh?: (site: SiteKey, url: string) => boolean;
  /** Listing pages per platform per category when isFresh is set (default 15) */
  maxListingPages?: number;
  /** Save search-result cards as products instead of opening every product page (see BulkScrapeDeps.listingOnly) */
  listingOnly?: boolean;
  /**
   * Category writes at once (default 1). Above 1 the push must be safe for parallel writers: optimistic updates plus
   * identity claims (pushToDatabase's `identity`), which the CLI wires in.
   */
  writeConcurrency?: number;
  /** Store retailer image URLs now and upload them in the background (see prepareBundleImagesDeferred) */
  asyncImages?: boolean;
  /** Early discovery stop (see BulkScrapeDeps.minNewShare / lowYieldPages) */
  minNewShare?: number;
  lowYieldPages?: number;
}

export interface BulkRunDeps {
  scrapeBulk: typeof scrapeBulk;
  /** Base deps for scrapeBulk (fetchers, bundler, checkpoints dir…); shouldStop/productConcurrency are set per run */
  bulkDeps: BulkScrapeDeps;
  /** Required unless dryRun */
  rehoster: ImageRehoster | null;
  /** Persistent source-URL → S3-URL map, so refreshed products do not upload their images again */
  imageMap?: ImageMapStore | null;
  /** Required unless dryRun */
  push: ((bundles: BundledProduct[]) => Promise<PushResult>) | null;
  shouldStop(): boolean;
  now(): Date;
  env: NodeJS.ProcessEnv;
  log: Pick<Console, 'log' | 'warn' | 'error'>;
  /** Credits/pages used by Scrape.do so far (for the report) */
  scrapeDoUsage?: () => unknown;
  /** With asyncImages: hosts whose images must still be uploaded before the write (no direct download) */
  mustUploadImageNow?: (url: string) => boolean;
  /** Discovery yield per catalog key and platform (shopping_query_stats, id "<key>@<platform>"); never throws */
  recordQuery?: (key: string, outcome: QueryOutcome) => Promise<void>;
}

export type CategoryStatus = JobStatus | 'skipped' | 'error';

export interface CategoryRunResult {
  key: string;
  status: CategoryStatus;
  platforms: SiteKey[];
  siteResults: SiteOutcome[];
  scraped: number;
  /** Product pages that failed (listed in the scrape output file) */
  failedPages: number;
  bundles: number;
  /** Bundles offered by two or more platforms — the price comparisons this run produced */
  comparisons: number;
  matchReviews: number;
  images?: BundleImageStats;
  push?: Pick<PushResult, 'mongoInserted' | 'mongoUpdated' | 'matchedExisting' | 'skipped' | 'errors' | 'unchanged' | 'nameCollisions'> & { mapped: boolean };
  outputFile: string | null;
  error?: string;
  durationMs: number;
  /** Listing pages paid for (all platforms) */
  listingPages?: number;
  /** Where the time went: scraping (fetch + parse + bundle), images, database write */
  timings?: { scrapeMs: number; imagesMs: number; writeMs: number };
}

export interface BulkRunReport {
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  /** complete: every category complete; partial: some data written; failed: nothing; stopped: interrupted */
  status: 'complete' | 'partial' | 'failed' | 'stopped';
  categories: CategoryRunResult[];
  totals: { scraped: number; failedPages: number; bundles: number; comparisons: number; inserted: number; updated: number; matchedExisting: number; imagesUploaded: number; imagesFailed: number; imagesAlreadyOnS3?: number };
  scrapeDo?: unknown;
  /** Scrape.do account at the start of the run (remaining credits, concurrency) — for the dashboard */
  scrapeDoAccount?: { remainingCredits: number; concurrency: number; at: string } | null;
  reportFile?: string;
}

/** Runs `fn` over items with at most `limit` in flight; results keep the input order. */
export async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** Serialises async calls: each waits for the previous to settle (a failure does not block the queue). */
export function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

/** Runs at most `limit` async calls at once; the rest wait in arrival order. */
export function createLimiter(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => { if (active < limit && queue.length) { active++; queue.shift()!(); } };
  return <T>(fn: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    queue.push(() => { fn().then(resolve, reject).finally(() => { active--; next(); }); });
    next();
  });
}

export function overallStatus(results: CategoryRunResult[], dryRun: boolean): BulkRunReport['status'] {
  if (results.some(r => r.status === 'stopped')) return 'stopped';
  const ran = results.filter(r => r.status !== 'skipped');
  if (ran.length && ran.every(r => r.status === 'complete')) return 'complete';
  const produced = ran.some(r => (r.status === 'complete' || r.status === 'partial') && (dryRun || (r.push && r.push.mongoInserted + r.push.mongoUpdated > 0)));
  return produced ? 'partial' : 'failed';
}

export async function runShoppingBulk(options: BulkRunOptions, deps: BulkRunDeps): Promise<BulkRunReport> {
  const dryRun = !!options.dryRun;
  if (!dryRun && (!deps.rehoster || !deps.push)) throw new Error('A write run needs an S3 rehoster and a push function (or use dryRun)');
  const startedAt = deps.now();
  const productConcurrency = Math.max(1, options.productConcurrency ?? 3);
  // Writes used to be strictly one at a time (createSerialQueue): with a 19 s lookup per 100 products that serial queue
  // was the whole pipeline's ceiling. Now a bounded number run together (identity claims keep parallel inserts safe).
  const writeSlot = createLimiter(Math.max(1, options.writeConcurrency ?? 1));
  const log = deps.log;

  log.log(`[bulk] ${options.categories.length} categor${options.categories.length === 1 ? 'y' : 'ies'}, ` +
    `${options.categoryConcurrency ?? 2} at a time, ${productConcurrency} pages at once per platform` +
    `${options.listingOnly ? ' — LISTING ONLY (products read from search pages)' : ''}${dryRun ? ' — DRY RUN (no S3, no DB)' : ''}`);

  const runOne = async (c: CatalogCategory): Promise<CategoryRunResult> => {
    const t0 = deps.now().getTime();
    const base = { key: c.key, platforms: c.platforms, siteResults: [] as SiteOutcome[], scraped: 0, failedPages: 0, bundles: 0, comparisons: 0, matchReviews: 0, outputFile: null as string | null };
    const done = (r: Partial<CategoryRunResult> & { status: CategoryStatus }): CategoryRunResult =>
      ({ ...base, ...r, durationMs: deps.now().getTime() - t0 });

    if (deps.shouldStop()) return done({ status: 'stopped', error: 'stop signal before start' });
    const { supported, unsupported } = partitionSites(c.platforms, deps.env);
    if (!supported.length) {
      const reason = unsupported.map(u => `${u.site}: ${u.reason}`).join('; ');
      log.warn(`[bulk:${c.key}] skipped — no platform has a data source (${reason})`);
      return done({ status: 'skipped', error: reason, siteResults: unsupported.map(u => ({ site: u.site, status: 'unsupported', scraped: 0, failed: 0, reason: u.reason })) });
    }

    let result: BundledBulkResult;
    try {
      result = await deps.scrapeBulk({
        sites: c.platforms,
        category: c.category,
        categoryKey: c.categoryKey,
        ...(c.sort ? { sort: c.sort } : {}),
        ...(c.priceBand ? { priceBand: c.priceBand } : {}),
        ...(c.listingUrl ? { listingUrl: c.listingUrl } : {}),
        broadCategory: c.broadCategory,
        subCategory: c.subCategory,
        count: options.countPerPlatform ?? c.count,
        allowUnsupported: true,
      }, {
        ...deps.bulkDeps, shouldStop: deps.shouldStop, productConcurrency, listingConcurrency: Math.max(1, options.listingConcurrency ?? 1),
        ...(options.listingOnly ? { listingOnly: true } : {}),
        ...(options.minNewShare !== undefined ? { minNewShare: options.minNewShare } : {}),
        ...(options.lowYieldPages !== undefined ? { lowYieldPages: options.lowYieldPages } : {}),
        ...(options.isFresh ? { shouldSkipUrl: options.isFresh, discoverPastFresh: true, maxListingPages: options.maxListingPages } : {}),
      });
    } catch (e: any) {
      log.error(`[bulk:${c.key}] scrape failed: ${e?.message ?? e}`);
      return done({ status: 'error', error: String(e?.message ?? e) });
    }

    const tScraped = deps.now().getTime();
    const listingPages = result.siteResults.reduce((n, r) => n + (r.listingPages ?? 0), 0);
    const scraped = {
      listingPages,
      siteResults: result.siteResults,
      scraped: result.totalScraped,
      failedPages: result.errors.length,
      bundles: result.bundles.length,
      comparisons: result.bundles.filter(b => new Set(b.retailers.map(r => r.retailerId)).size >= 2).length,
      matchReviews: result.matchReviews.length,
      outputFile: result.outputFile,
    };
    if (result.status === 'stopped' || result.status === 'failed') {
      log.warn(`[bulk:${c.key}] ${result.status} — nothing written${result.status === 'stopped' ? ' (checkpoint kept for resume)' : ''}`);
      return done({ status: result.status, ...scraped });
    }
    // Failed product pages make a category partial (same rule as the shopping worker)
    const scrapeStatus: CategoryStatus = result.status === 'complete' && result.errors.length > 0 ? 'partial' : result.status;
    if (dryRun) {
      log.log(`[bulk:${c.key}] ${result.status}: ${scraped.scraped} scraped → ${scraped.bundles} products (${scraped.comparisons} on 2+ platforms) — dry run, not written`);
      return done({ status: scrapeStatus, ...scraped });
    }

    try {
      const images = options.asyncImages
        ? await prepareBundleImagesDeferred(result.bundles, deps.rehoster!, deps.imageMap, deps.mustUploadImageNow ?? (() => false))
        : await rehostBundleImages(result.bundles, deps.rehoster!, deps.imageMap);
      const tImages = deps.now().getTime();
      const pushed = await writeSlot(() => deps.push!(result.bundles));
      const tWritten = deps.now().getTime();
      const timings = { scrapeMs: tScraped - t0, imagesMs: tImages - tScraped, writeMs: tWritten - tImages };
      for (const o of perPlatformYield(result.siteResults, pushed.mongoInserted)) await deps.recordQuery?.(platformStatsKey(c.key, o.site), o.outcome);
      log.log(`[bulk:${c.key}] ${result.status}: ${scraped.bundles} products (${scraped.comparisons} compared) → ` +
        `${pushed.mongoInserted} new, ${pushed.mongoUpdated} updated, ${pushed.matchedExisting} merged into existing; ` +
        `images (run so far) ${images.uploaded} uploaded, ${images.known ?? 0} already on S3, ${images.failed} failed`);
      const status: CategoryStatus = scrapeStatus === 'complete' && pushed.errors.length === 0 ? 'complete' : 'partial';
      return done({
        status, ...scraped, images, timings,
        push: {
          mongoInserted: pushed.mongoInserted, mongoUpdated: pushed.mongoUpdated, matchedExisting: pushed.matchedExisting, skipped: pushed.skipped,
          unchanged: pushed.unchanged ?? 0, nameCollisions: pushed.nameCollisions ?? 0, errors: pushed.errors, mapped: pushed.mapping.ok,
        },
      });
    } catch (e: any) {
      log.error(`[bulk:${c.key}] write failed: ${e?.message ?? e} (scraped data kept in ${result.outputFile ?? 'no file'})`);
      return done({ status: 'error', ...scraped, error: String(e?.message ?? e) });
    }
  };

  const categories = await mapPool(options.categories, Math.max(1, options.categoryConcurrency ?? 2), runOne);

  const sum = (f: (r: CategoryRunResult) => number) => categories.reduce((n, r) => n + f(r), 0);
  const report: BulkRunReport = {
    startedAt: startedAt.toISOString(),
    finishedAt: deps.now().toISOString(),
    dryRun,
    status: overallStatus(categories, dryRun),
    categories,
    totals: {
      scraped: sum(r => r.scraped),
      failedPages: sum(r => r.failedPages),
      bundles: sum(r => r.bundles),
      comparisons: sum(r => r.comparisons),
      inserted: sum(r => r.push?.mongoInserted ?? 0),
      updated: sum(r => r.push?.mongoUpdated ?? 0),
      matchedExisting: sum(r => r.push?.matchedExisting ?? 0),
      imagesUploaded: deps.rehoster?.stats.uploaded ?? 0,
      imagesFailed: deps.rehoster?.stats.failed ?? 0,
      imagesAlreadyOnS3: deps.rehoster?.stats.known ?? 0,
    },
    scrapeDo: deps.scrapeDoUsage?.(),
  };

  try {
    fs.mkdirSync(deps.bulkDeps.outputDir, { recursive: true });
    const file = path.join(deps.bulkDeps.outputDir, `shopping-bulk_${startedAt.toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    report.reportFile = file;
  } catch (e: any) {
    log.warn(`[bulk] report not written: ${e?.message ?? e}`);
  }
  log.log(`[bulk] ${report.status.toUpperCase()} — ${report.totals.scraped} scraped, ${report.totals.bundles} products, ` +
    `${report.totals.comparisons} compared across platforms; ${report.totals.inserted} new, ${report.totals.updated} updated` +
    (report.reportFile ? ` — report ${report.reportFile}` : ''));
  return report;
}

/**
 * One yield sample per platform of a category. The write reports only a total of new products, so it is shared out
 * in proportion to the products each platform collected (those not skipped as fresh), which is where new products
 * come from. Platforms that fetched no listing page (resumed, unsupported) record no yield.
 */
export function perPlatformYield(siteResults: SiteOutcome[], inserted: number): Array<{ site: SiteKey; outcome: QueryOutcome }> {
  const counted = siteResults.filter(r => (r.listingPages ?? 0) > 0);
  const total = counted.reduce((n, r) => n + Math.max(0, r.scraped), 0);
  return counted.map(r => ({
    site: r.site,
    outcome: {
      pages: r.listingPages ?? 0,
      found: r.scraped,
      inserted: total > 0 ? Math.round(inserted * Math.max(0, r.scraped) / total) : 0,
    },
  }));
}
