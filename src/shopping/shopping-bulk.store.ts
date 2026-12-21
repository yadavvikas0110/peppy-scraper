/**
 * Persistent statistics for the shopping bulk pipeline (same database as products_clean).
 *
 *   shopping_bulk_runs   one document per run: status, times, per-category × platform results, credits
 *   shopping_bulk_daily  one document per (day, platform) + one per day with platform "_all":
 *                        counters added by every run that STARTED that day (Asia/Dubai calendar day)
 *
 * Daily per platform: links found, products scraped, pages failed, Scrape.do credits (pages + images).
 * Daily "_all": runs, categories, products written (new / updated / merged), cross-platform comparisons,
 * images uploaded / failed, credits.
 *
 * Every row can also hold `fetch.<provider>` ("internal-http", "scrape-do"): pages, requests, 403s, 429s, timeouts,
 * retries, fallbacks, response time and budget, counted the same way for both (shared/crawl/crawl.metrics.ts). Added
 * Dec 2026 next to the older fields, whose meaning is unchanged: `credits` and `pages` count Scrape.do only.
 *
 * Products are written once per category for all platforms together,
 * so new/updated counts exist per day and per category, not per platform.
 */
import { p95FromLatency } from '../shared/crawl/crawl.metrics';
import type { CrawlUsage } from '../shared/crawl/page-fetcher';
import type { BulkRunReport } from './shopping-bulk';

export const BULK_RUNS = 'shopping_bulk_runs';
export const BULK_DAILY = 'shopping_bulk_daily';

/** Calendar day in the UAE (UTC+4, no DST) — what the client means by "today". */
export function dubaiDay(d: Date): string {
  return new Date(d.getTime() + 4 * 3600 * 1000).toISOString().slice(0, 10);
}

export interface DailyIncrements {
  day: string;
  byPlatform: Record<string, Record<string, number>>;
  all: Record<string, number>;
}

/** "amazon/internal-http" counters → { "fetch.internal-http.ok": 12, … } per platform. Dotted names nest in MongoDB. */
function fetchIncrements(crawl: CrawlUsage): Array<{ platform: string; values: Record<string, number> }> {
  return Object.entries(crawl).map(([key, counters]) => {
    const [platform, provider] = key.split('/');
    const values: Record<string, number> = {};
    for (const [name, value] of Object.entries(counters)) {
      if (typeof value === 'number') values[`fetch.${provider}.${name}`] = value;
      else for (const [part, n] of Object.entries<number>(value ?? {})) values[`fetch.${provider}.${name}.${part}`] = n;
    }
    return { platform, values: Object.fromEntries(Object.entries(values).filter(([, n]) => n)) };
  }).filter(x => Object.keys(x.values).length > 0);
}

/** What one run adds to the daily counters. Pure, so it is tested without a database. */
export function dailyIncrements(report: BulkRunReport): DailyIncrements {
  const day = dubaiDay(new Date(report.startedAt));
  const byPlatform: Record<string, Record<string, number>> = {};
  const p = (site: string) => (byPlatform[site] ??= { links: 0, scraped: 0, failed: 0, pending: 0, credits: 0, pages: 0, categories: 0, inserted: 0, listingPages: 0 });
  for (const c of report.categories) {
    for (const s of c.siteResults ?? []) {
      const x = p(s.site);
      x.links += s.links ?? 0;
      x.scraped += s.scraped ?? 0;
      x.failed += s.failed ?? 0;
      x.pending += s.pending ?? 0;
      x.listingPages += s.listingPages ?? 0;
      x.categories += 1;
    }
    // New products are written per category for all its platforms together; a single-platform category (every
    // listing-only search is one) attributes them exactly, so the dashboard can show new products per credit per platform
    const producing = (c.siteResults ?? []).filter(s => (s.scraped ?? 0) > 0);
    if (producing.length === 1 && c.push) p(producing[0].site).inserted += c.push.mongoInserted ?? 0;
  }
  const sd: any = report.scrapeDo ?? {};
  for (const [site, u] of Object.entries<any>(sd.byPlatform ?? {})) {
    const x = p(site);
    x.credits += Number(u?.credits) || 0;
    x.pages += Number(u?.pages) || 0;
  }
  const imageCredits = Number(sd.images?.credits) || 0;
  // Images fetched through Scrape.do are Carrefour's CDN today; count them on Carrefour
  if (imageCredits) p('carrefour').credits += imageCredits;

  const t = report.totals;
  const all: Record<string, number> = {
    runs: 1,
    dryRuns: report.dryRun ? 1 : 0,
    categories: report.categories.length,
    categoriesComplete: report.categories.filter(c => c.status === 'complete').length,
    scraped: t.scraped,
    failed: t.failedPages ?? 0,
    products: t.bundles,
    comparisons: t.comparisons,
    inserted: t.inserted,
    updated: t.updated,
    merged: t.matchedExisting,
    imagesUploaded: t.imagesUploaded,
    imagesFailed: t.imagesFailed,
    imagesAlreadyOnS3: t.imagesAlreadyOnS3 ?? 0,
    imagesViaScrapeDo: Number(sd.images?.images) || 0,
    credits: (Number(sd.credits) || 0) + imageCredits,
    unchanged: report.categories.reduce((n, c) => n + (c.push?.unchanged ?? 0), 0),
    nameCollisions: report.categories.reduce((n, c) => n + (c.push?.nameCollisions ?? 0), 0),
    listingPages: report.categories.reduce((n, c) => n + (c.listingPages ?? 0), 0),
    scrapeMs: report.categories.reduce((n, c) => n + (c.timings?.scrapeMs ?? 0), 0),
    imagesMs: report.categories.reduce((n, c) => n + (c.timings?.imagesMs ?? 0), 0),
    writeMs: report.categories.reduce((n, c) => n + (c.timings?.writeMs ?? 0), 0),
    imagesDeferred: report.categories.reduce((n, c) => n + ((c.images as any)?.deferred ?? 0), 0),
  };
  for (const { platform, values } of fetchIncrements(report.crawl ?? {})) {
    const row = p(platform);
    for (const [name, n] of Object.entries(values)) {
      row[name] = (row[name] ?? 0) + n;
      all[name] = (all[name] ?? 0) + n;
    }
  }
  return { day, byPlatform, all };
}

export interface StatsCollection {
  insertOne(doc: any): Promise<unknown>;
  updateOne(filter: object, update: object, options?: object): Promise<unknown>;
}

/** Stores the run and adds it to the daily counters. Never throws: stats must not fail a scrape. */
export async function recordBulkRun(
  cols: { runs: StatsCollection; daily: StatsCollection },
  report: BulkRunReport,
  log: Pick<Console, 'warn'> = console,
): Promise<boolean> {
  try {
    const inc = dailyIncrements(report);
    await cols.runs.insertOne({
      startedAt: new Date(report.startedAt), finishedAt: new Date(report.finishedAt), day: inc.day,
      status: report.status, dryRun: report.dryRun, totals: report.totals, scrapeDo: report.scrapeDo,
      ...(report.crawl ? { crawl: report.crawl } : {}),
      ...(report.scrapeDoAccount ? { scrapeDoAccount: report.scrapeDoAccount } : {}),
      categories: report.categories.map(c => ({
        key: c.key, status: c.status, scraped: c.scraped, failedPages: c.failedPages, products: c.bundles, comparisons: c.comparisons,
        push: c.push, images: c.images, error: c.error, durationMs: c.durationMs, listingPages: c.listingPages ?? 0, timings: c.timings,
        sites: c.siteResults.map(s => ({ site: s.site, status: s.status, links: s.links ?? 0, scraped: s.scraped, failed: s.failed, pending: s.pending ?? 0, listingPages: s.listingPages ?? 0, reason: s.reason })),
      })),
    });
    const now = new Date();
    for (const [platform, values] of Object.entries(inc.byPlatform)) {
      await cols.daily.updateOne({ day: inc.day, platform }, { $inc: values, $set: { updatedAt: now } }, { upsert: true });
    }
    await cols.daily.updateOne({ day: inc.day, platform: '_all' }, { $inc: inc.all, $set: { updatedAt: now } }, { upsert: true });
    return true;
  } catch (e: any) {
    log.warn(`[bulk] run statistics not stored: ${e?.message ?? e}`);
    return false;
  }
}

/** Adds what can only be worked out from the sums: pages, average and p95 response time per provider. */
export function withFetchSummary<T extends { fetch?: Record<string, any> }>(row: T): T {
  if (!row.fetch) return row;
  const fetch = Object.fromEntries(Object.entries(row.fetch).map(([provider, c]) => [provider, {
    ...c,
    pages: (c.ok ?? 0) + (c.failed ?? 0),
    avgMs: c.timed ? Math.round((c.totalMs ?? 0) / c.timed) : null,
    p95Ms: p95FromLatency(c.latency),
  }]));
  return { ...row, fetch };
}

/** Daily rows for the last `days` days (newest first), for the stats CLI and the HTTP endpoint. */
export async function readDailyStats(db: { collection(name: string): any }, days = 30): Promise<any[]> {
  const since = dubaiDay(new Date(Date.now() - (days - 1) * 24 * 3600 * 1000));
  const rows: any[] = await db.collection(BULK_DAILY).find({ day: { $gte: since } }, { projection: { _id: 0 } }).sort({ day: -1, platform: 1 }).toArray();
  return rows.map(withFetchSummary);
}

export async function ensureStatsIndexes(db: { collection(name: string): any }): Promise<void> {
  await db.collection(BULK_DAILY).createIndex({ day: 1, platform: 1 }, { unique: true });
  await db.collection(BULK_RUNS).createIndex({ startedAt: -1 });
}
