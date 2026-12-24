// Must stay the first import: several modules read process.env when they are loaded
import 'dotenv/config';
import express from 'express';
import * as http from 'http';
import cron from 'node-cron';
import * as fs from 'fs';
import * as path from 'path';
import { scrapeProduct, scrapeCategory } from './services/scrape.do.service';
import { scrapeBulk, closeBrowser, withoutEmbeddings } from './services/playwright.service';
import { SiteKey } from './config/sites';
import { runFullPipeline } from './cron/cron-runner';
import { runDemoPipeline } from './cron/demo-runner';
import { runGroceryCrawlJob, type GroceryCrawlProgress } from './grocery/grocery-crawl';
import { runDeliverooGroceryJob } from './grocery/deliveroo-grocery.collector';
import { runNoonMinutesJob } from './grocery/noon-minutes.collector';
import { attachLogServer, interceptConsole, getLogs } from './logger';
import {
  LOCK_FILE, STOP_FILE,
  DELIVEROO_LOCK_FILE, DELIVEROO_STOP_FILE,
  NOON_LOCK_FILE, NOON_STOP_FILE,
  readLock,
} from './utils/stop-signal';
import { requireScraperApiKey, isApiKeyEnforced, isOpenWithoutKey } from './utils/api-key';
import { siteSupport, UnsupportedSitesError } from './config/transport-policy';
import { withGroceryObs } from './grocery/grocery-obs';
import { scrapeDoEnabledFor } from './services/scrapedo-transport';
import { QUERIES } from '../scrape-master';
import { customConfig, customStatus, stopCustomRun, triggerCustomRun } from './custom/custom.control';
import { shoppingAuto } from './shopping/shopping-bulk.control';
import { shoppingEnricher } from './shopping/shopping-enrich';
import { enrichAuto } from './shopping/shopping-enrich.control';
import { groceryAuto } from './grocery/grocery.control';
import { diningAuto } from './dining/bulk/dining-auto.control';

interceptConsole();

const app = express();
const PORT = process.env.PORT || 4000;

app.use(express.json());
app.get('/', async (req, res) => {

    res.json({status:"peppy cron is running"});

});

// Everything below `/` spends scraping credits or exposes logs
app.use(requireScraperApiKey);
if (!isApiKeyEnforced()) {
  console.warn(isOpenWithoutKey()
    ? '[auth] SCRAPER_ALLOW_NO_KEY=true — scraper endpoints are open to anyone who can reach this port.'
    : '[auth] SCRAPER_API_KEY is not set — every endpoint except / answers 503 until it is (same value as in the backend).');
}

app.get('/scrape', async (req, res) => {
  const { url } = req.query;

  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'Please provide a valid url as a query parameter (e.g. /scrape?url=https://amazon.ae/...)' });
  }

  try {
    const productData = await scrapeProduct(url);
    res.json(productData);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/scrape-category', async (req, res) => {
  const urlParamIndex = req.originalUrl.indexOf('url=');
  if (urlParamIndex === -1) {
    return res.status(400).json({ error: 'Please provide a valid url as a query parameter' });
  }

  let rawUrlStr = req.originalUrl.substring(urlParamIndex + 4);
  let targetUrl = rawUrlStr;
  let limitNum = 5;

  if (req.query.limit) {
    limitNum = parseInt(req.query.limit as string, 10);
    const limitMatch = targetUrl.match(/&limit=\d+/);
    if (limitMatch) {
      targetUrl = targetUrl.replace(limitMatch[0], '');
    }
  }

  targetUrl = decodeURIComponent(targetUrl);

  try {
    const productsData = await scrapeCategory(targetUrl, limitNum);
    res.json({ count: productsData.length, products: productsData });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

const VALID_SITES: SiteKey[] = ['amazon', 'noon', 'carrefour', 'sharafdg', 'jumbo', 'mumzworld', 'namshi', 'letstango'];

app.post('/scrape-bulk', async (req, res) => {
  const { site, sites: sitesParam, category, categoryKey, broadCategory, subCategory, count, allowPartial } = req.body;

  // Accept `sites` (array) or `site` (single string, backward compat)
  let requestedSites: string[] = [];
  if (sitesParam) {
    requestedSites = Array.isArray(sitesParam) ? sitesParam : [sitesParam];
  } else if (site) {
    requestedSites = [site];
  }

  if (requestedSites.length === 0) {
    return res.status(400).json({
      error: `Provide "sites" (array) or "site" (string). Valid values: ${VALID_SITES.join(', ')}`,
    });
  }

  const invalidSites = requestedSites.filter(s => !VALID_SITES.includes(s as SiteKey));
  if (invalidSites.length > 0) {
    return res.status(400).json({
      error: `Invalid site(s): ${invalidSites.join(', ')}. Must be one of: ${VALID_SITES.join(', ')}`,
    });
  }

  if (!category || typeof category !== 'string' || category.trim() === '') {
    return res.status(400).json({ error: 'category must be a non-empty string' });
  }
  if (!count || typeof count !== 'number' || count < 1 || count > 500) {
    return res.status(400).json({ error: 'count must be a number between 1 and 500' });
  }

  try {
    const result = await scrapeBulk({
      sites: requestedSites as SiteKey[],
      category: category.trim(),
      categoryKey: typeof categoryKey === 'string' && categoryKey.trim() ? categoryKey.trim() : undefined,
      broadCategory: typeof broadCategory === 'string' ? broadCategory.trim() : undefined,
      subCategory: typeof subCategory === 'string' ? subCategory.trim() : undefined,
      count,
      allowUnsupported: allowPartial === true,
    });
    // complete → 200; partial → 207 (some sites failed/unsupported); stopped → 409 (resumable); failed → 502
    const httpStatus = { complete: 200, partial: 207, stopped: 409, failed: 502 }[result.status];
    res.status(httpStatus).json({
      success: result.status === 'complete',
      status: result.status,
      siteResults: result.siteResults,
      matchReviewCount: result.matchReviews.length,
      jobId: result.jobId,
      resumed: result.resumed,
      sites: result.sites,
      category: result.category,
      broadCategory: result.broadCategory,
      subCategory: result.subCategory,
      requestedCountPerSite: result.requestedCountPerSite,
      totalScraped: result.totalScraped,
      bundleCount: result.bundleCount,
      errorCount: result.errors.length,
      outputFile: result.outputFile,
      bundles: withoutEmbeddings(result.bundles),
    });
  } catch (error: any) {
    if (error instanceof UnsupportedSitesError) {
      return res.status(422).json({
        success: false,
        error: error.message,
        unsupported: error.unsupported,
        hint: 'Remove these sites, or pass "allowPartial": true to scrape the others and report these as unsupported.',
      });
    }
    res.status(500).json({ error: error.message });
  }
});

// ─── Manual trigger + status ──────────────────────────────────────────────────

app.get('/api/status', (_req, res) => {
  const lock = readLock();
  if (lock) {
    return res.json({ running: true, startedAt: lock.startedAt, pid: lock.pid, mode: lock.mode || 'full' });
  }
  res.json({ running: false });
});

// ─── Pipeline configuration (read-only; feeds the admin "Scraper Control Center") ─────────────
// Single source of truth for what this service scrapes, so the admin panel never hard-codes it.
/** Transport label for the admin: Scrape.do when it covers the site, else the Bright Data method below. */
function siteMethod(site: SiteKey): string {
  if (site === 'letstango') return SITE_METHODS.letstango; // Shopify feed, no paid transport
  return scrapeDoEnabledFor(site) ? 'Scrape.do' : SITE_METHODS[site];
}
const SITE_METHODS: Record<SiteKey, string> = {
  amazon: 'Bright Data Unlocker (HTTP)',
  noon: 'Bright Data Browser (CDP)',
  carrefour: 'Bright Data Browser + Sitemap',
  sharafdg: 'Bright Data Unlocker → Browser fallback',
  jumbo: 'Bright Data Browser (CDP)',
  mumzworld: 'Bright Data Unlocker (HTTP)',
  namshi: 'Bright Data Browser (CDP)',
  letstango: 'Shopify products.json (direct)',
  ounass: 'Scrape.do only (needs SCRAPE_DO_TOKEN)',
  centrepoint: 'Scrape.do only (needs SCRAPE_DO_TOKEN)',
  homecentre: 'Scrape.do only (needs SCRAPE_DO_TOKEN)',
};

// Shopping bulk pipeline: day-by-day statistics (UAE calendar day) — scraped / failed / credits per platform,
// products written per day. ?days=30 (max 365). Behind the same x-api-key as every other route.
app.get('/api/shopping/daily-stats', async (req, res) => {
  try {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const { readDailyStats } = await import('./shopping/shopping-bulk.store');
    const { getMongoDb } = await import('./shared/db/mongo');
    const rows = await readDailyStats(await getMongoDb(), days);
    const byDay: Record<string, { day: string; total: any; platforms: any[] }> = {};
    for (const r of rows) {
      const d = (byDay[r.day] ??= { day: r.day, total: null, platforms: [] });
      if (r.platform === '_all') d.total = r; else d.platforms.push(r);
    }
    res.json({ success: true, days, data: Object.values(byDay) });
  } catch (e: any) {
    res.status(500).json({ success: false, error: String(e?.message ?? e).slice(0, 200) });
  }
});

app.get('/api/config', (_req, res) => {
  const queriesByCategory: Record<string, number> = {};
  for (const q of QUERIES) {
    queriesByCategory[q.broadCategory] = (queriesByCategory[q.broadCategory] ?? 0) + 1;
  }

  let shoppingQueries: { total: number; enabled: number } | null = null;
  try {
    const file = process.env.SHOPPING_QUERIES_FILE || path.join(process.cwd(), 'config', 'shopping-queries.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list: Array<{ enabled?: boolean }> = Array.isArray(parsed) ? parsed : parsed.queries ?? [];
    shoppingQueries = { total: list.length, enabled: list.filter(q => q.enabled !== false).length };
  } catch { /* worker config not present on this host */ }

  res.json({
    service: 'peppy-scraper',
    subsystems: {
      ecommerce: {
        label: 'Shopping (E-commerce)',
        queryCount: QUERIES.length,
        queriesByCategory,
        cron: { enabled: process.env.ENABLE_CRON === 'true', schedule: process.env.SCRAPE_CRON || '0 2 * * *' },
        sites: VALID_SITES.map(site => {
          const support = siteSupport(site);
          return {
            key: site,
            method: siteMethod(site),
            supported: support.supported,
            reason: support.supported ? undefined : support.reason,
          };
        }),
      },
      grocery: {
        label: 'Grocery (Dubai)',
        platforms: [
          { key: 'talabat', name: 'Talabat Mart', method: 'Bright Data Unlocker (HTTP)' },
          { key: 'deliveroo', name: 'Deliveroo Hop', method: 'Bright Data Unlocker (HTTP)' },
          { key: 'noon', name: 'noon Minutes', method: 'Bright Data Browser (CDP)' },
        ],
      },
      dining: {
        label: 'Dining (Restaurants)',
        platforms: [
          { key: 'deliveroo', name: 'Deliveroo', method: 'Scrape.do' },
          { key: 'talabat', name: 'Talabat', method: 'Scrape.do' },
        ],
        note: 'Runs in the separate dining service (DINING_PORT).',
      },
      shopping: {
        label: 'Shopping Worker (Amazon 24/7)',
        platforms: [{ key: 'amazon', name: 'Amazon UAE', method: 'Bright Data Unlocker (HTTP)' }],
        queries: shoppingQueries,
        note: 'Separate long-running worker process (status-only; managed via PM2/systemd).',
      },
      custom: customConfig(),
    },
  });
});

// ─── Shopping bulk pipeline, 24/7 mode ────────────────────────────────────────
// start: full pass over every enabled category × platform, wait SHOPPING_BULK_INTERVAL_HOURS, repeat until stop.
// Body (all optional, otherwise SHOPPING_BULK_* env): { count, categories, platforms, categoryConcurrency,
// productConcurrency, maxPages, freshHours, intervalHours }. Survives service restarts until stopped.
app.post('/api/shopping/bulk/start', (req, res) => {
  const r = shoppingAuto().start(req.body ?? {});
  res.status(r.started ? 200 : 409).json(r);
});

app.post('/api/shopping/bulk/stop', (_req, res) => {
  const r = shoppingAuto().stop();
  res.status(r.stopped ? 200 : 409).json(r);
});

// Listing-only products: read the product page(s) now (the backend calls this when such a product is opened)
app.post('/api/shopping/enrich', (req, res) => {
  const r = shoppingEnricher().enqueue(req.body?.productId);
  res.status(r.queued ? 202 : r.reason === 'invalid-id' ? 400 : r.reason === 'queue-full' ? 429 : 200).json(r);
});

app.get('/api/shopping/enrich/status', (_req, res) => {
  res.json(shoppingEnricher().status());
});

// Background enrichment, 24/7: product pages of search-card products under a daily credit cap, S3 images, and
// cross-retailer merges for price comparison. Body (start, optional): { dailyCredits, intervalHours }
app.post('/api/shopping/enrich/auto/start', (req, res) => {
  const r = enrichAuto().start(req.body ?? {});
  res.status(r.started ? 200 : 409).json(r);
});
app.post('/api/shopping/enrich/auto/stop', (_req, res) => {
  const r = enrichAuto().stop();
  res.status(r.stopped ? 200 : 409).json(r);
});
app.get('/api/shopping/enrich/auto/status', (_req, res) => {
  res.json(enrichAuto().status());
});

app.get('/api/shopping/bulk/status', (_req, res) => {
  res.json(shoppingAuto().status());
});

// ─── Grocery and dining, 24/7 mode (same contract as shopping) ────────────────
// grocery: every grocery platform in parallel each pass. Body: { platforms?, intervalHours? }
// dining:  next areas of config/dining-areas.json each pass. Body: { areas?, platforms?, areasPerPass?, perPlatform?,
//          pages?, maxCredits?, concurrency?, intervalHours? }
for (const [name, ctl] of [['grocery', groceryAuto], ['dining', diningAuto]] as const) {
  app.post(`/api/${name}/auto/start`, (req, res) => {
    const r = ctl().start(req.body ?? {});
    res.status(r.started ? 200 : 409).json(r);
  });
  app.post(`/api/${name}/auto/stop`, (_req, res) => {
    const r = ctl().stop();
    res.status(r.stopped ? 200 : 409).json(r);
  });
  app.get(`/api/${name}/auto/status`, (_req, res) => {
    res.json(ctl().status());
  });
}

// One call for the admin panel: all three pipelines' 24/7 status
app.get('/api/auto/status', (_req, res) => {
  res.json({ shopping: shoppingAuto().status(), grocery: groceryAuto().status(), dining: diningAuto().status(), enrich: enrichAuto().status() });
});

// ─── Custom scraper (own transport, no third party) ───────────────────────────
// Runs as a child process with its own lock/stop signal, so it never blocks or is blocked by
// the Bright Data pipelines. Body: { sites?: string[], categories?: string[], limit?: number, push?: boolean }
app.get('/api/custom/status', (_req, res) => {
  res.json(customStatus());
});

app.post('/api/custom/trigger', (req, res) => {
  // Same contract as the other triggers: 200 with triggered:false + reason, which the admin panel shows
  res.json(triggerCustomRun(req.body ?? {}));
});

app.post('/api/custom/stop', (_req, res) => {
  res.json(stopCustomRun());
});

app.post('/api/trigger', (_req, res) => {
  const lock = readLock();
  if (lock) {
    return res.json({ triggered: false, reason: 'Pipeline already running', startedAt: lock.startedAt, mode: lock.mode || 'full' });
  }
  res.json({ triggered: true });
  runFullPipeline(undefined, { trigger: 'manual' }).catch(e => console.error('[trigger] Pipeline failed:', e.message));
});

app.post('/api/demo', (_req, res) => {
  const lock = readLock();
  if (lock) {
    return res.json({ triggered: false, reason: 'Pipeline already running', startedAt: lock.startedAt, mode: lock.mode || 'full' });
  }
  res.json({ triggered: true });
  runDemoPipeline().catch(e => console.error('[demo] Pipeline failed:', e.message));
});

// ─── Talabat grocery crawl (Dubai) ────────────────────────────────────────────
// Query params (all optional):
//   smoke=1            → crawl a single store (cheap live validation)
//   maxStores=<n>      → limit stores crawled
//   maxRequests=<n>    → hard Bright Data request cap (budget guard)
//   dryRun=1           → scrape + map but write nothing to the DB
let lastGroceryProgress: (GroceryCrawlProgress & { finishedAt: string }) | null = null;

app.post('/api/grocery/trigger', (req, res) => {
  const lock = readLock();
  if (lock) {
    return res.json({ triggered: false, reason: 'Pipeline already running', startedAt: lock.startedAt, mode: lock.mode || 'full' });
  }
  const q = req.query;
  const num = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
  const opts = {
    dryRun: q.dryRun === '1' || q.dryRun === 'true',
    maxStores: q.smoke === '1' || q.smoke === 'true' ? 1 : num(q.maxStores),
    maxRequests: num(q.maxRequests),
  };
  res.json({ triggered: true, mode: 'grocery', options: opts });
  withGroceryObs('talabat', () => runGroceryCrawlJob(opts), p => ({
    itemsSeen: p.itemsSeen,
    productsPushed: p.productsPushed,
    warnings: [],
    errors: p.errors,
    stopped: p.stopped,
  }))
    .then(p => { if (p) lastGroceryProgress = { ...p, finishedAt: new Date().toISOString() }; })
    .catch(e => console.error('[grocery] crawl failed:', e?.message ?? e));
});

// Deliveroo (Hop) grocery pilot. Query: dryRun=1 (default write), maxRequests=<n>.
// Uses a Deliveroo-specific lock so it runs CONCURRENTLY with the Talabat crawl / e-commerce
// pipeline — only a second simultaneous Deliveroo run is blocked.
app.post('/api/grocery/deliveroo/trigger', (req, res) => {
  const lock = readLock(DELIVEROO_LOCK_FILE);
  if (lock) {
    return res.json({ triggered: false, reason: 'Deliveroo run already in progress', startedAt: lock.startedAt, mode: lock.mode || 'grocery' });
  }
  const q = req.query;
  const num = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
  const opts = { dryRun: !(q.push === '1' || q.push === 'true'), max: num(q.maxRequests) };
  res.json({ triggered: true, mode: 'grocery', platform: 'deliveroo', options: opts });
  withGroceryObs('deliveroo', () => runDeliverooGroceryJob(opts), r => ({
    itemsSeen: r.itemsSeen,
    productsPushed: r.productsPushed,
    warnings: r.warnings,
    errors: [],
    stopped: false,
  })).catch(e => console.error('[deliveroo] job failed:', e?.message ?? e));
});

// Stop a running Deliveroo grocery crawl (platform-specific signal — never touches other runs).
app.post('/api/grocery/deliveroo/stop', (_req, res) => {
  if (!fs.existsSync(DELIVEROO_LOCK_FILE)) {
    return res.json({ stopped: false, reason: 'Deliveroo grocery run not running' });
  }
  try {
    fs.mkdirSync(path.dirname(DELIVEROO_STOP_FILE), { recursive: true });
    fs.writeFileSync(DELIVEROO_STOP_FILE, JSON.stringify({ requestedAt: new Date().toISOString() }));
    console.log('[deliveroo] Stop signal written — run will end after the current page.');
    res.json({ stopped: true });
  } catch (e: any) {
    res.status(500).json({ stopped: false, reason: e.message });
  }
});

// noon Minutes (Dubai) grocery crawl via Scraping Browser. Uses a noon-specific lock → runs
// concurrently with Talabat/Deliveroo. Query: push=1 to write (default dry-run), maxRequests=<n>.
app.post('/api/grocery/noon/trigger', (req, res) => {
  const lock = readLock(NOON_LOCK_FILE);
  if (lock) {
    return res.json({ triggered: false, reason: 'Noon run already in progress', startedAt: lock.startedAt, mode: lock.mode || 'grocery' });
  }
  const q = req.query;
  const num = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
  const opts = { dryRun: !(q.push === '1' || q.push === 'true'), max: num(q.maxRequests) };
  res.json({ triggered: true, mode: 'grocery', platform: 'noon-minutes', options: opts });
  withGroceryObs('noon-minutes', () => runNoonMinutesJob(opts), r => ({
    itemsSeen: r.itemsSeen,
    productsPushed: r.productsPushed,
    warnings: r.warnings,
    errors: [],
    stopped: false,
  })).catch(e => console.error('[noon] job failed:', e?.message ?? e));
});

// Stop a running noon Minutes grocery crawl (platform-specific signal).
app.post('/api/grocery/noon/stop', (_req, res) => {
  if (!fs.existsSync(NOON_LOCK_FILE)) {
    return res.json({ stopped: false, reason: 'Noon grocery run not running' });
  }
  try {
    fs.mkdirSync(path.dirname(NOON_STOP_FILE), { recursive: true });
    fs.writeFileSync(NOON_STOP_FILE, JSON.stringify({ requestedAt: new Date().toISOString() }));
    console.log('[noon] Stop signal written — run will end after the current page.');
    res.json({ stopped: true });
  } catch (e: any) {
    res.status(500).json({ stopped: false, reason: e.message });
  }
});

app.get('/api/grocery/status', (_req, res) => {
  const lock = readLock();
  const deliverooLock = readLock(DELIVEROO_LOCK_FILE);
  const noonLock = readLock(NOON_LOCK_FILE);
  res.json({
    running: !!lock && lock.mode === 'grocery',
    startedAt: lock?.startedAt ?? null,
    lastRun: lastGroceryProgress,
    deliveroo: { running: !!deliverooLock, startedAt: deliverooLock?.startedAt ?? null },
    noon: { running: !!noonLock, startedAt: noonLock?.startedAt ?? null },
  });
});

app.get('/api/logs', (_req, res) => {
  res.json({ logs: getLogs() });
});

app.post('/api/stop', (_req, res) => {
  if (!fs.existsSync(LOCK_FILE)) {
    return res.json({ stopped: false, reason: 'Pipeline not running' });
  }
  try {
    fs.mkdirSync(path.dirname(STOP_FILE), { recursive: true });
    fs.writeFileSync(STOP_FILE, JSON.stringify({ requestedAt: new Date().toISOString() }));
    console.log('[stop] Stop signal written — pipeline will abort at next checkpoint.');
    res.json({ stopped: true });
  } catch (e: any) {
    res.status(500).json({ stopped: false, reason: e.message });
  }
});

// ─── Cron schedule ────────────────────────────────────────────────────────────
if (process.env.ENABLE_CRON === 'true') {
  const schedule = process.env.SCRAPE_CRON || '0 2 * * *';
  if (!cron.validate(schedule)) {
    console.error(`[cron] Invalid SCRAPE_CRON expression: "${schedule}". Cron not started.`);
  } else {
    cron.schedule(schedule, async () => {
      console.log('[cron] Trigger — starting scheduled pipeline...');
      await runFullPipeline(undefined, { trigger: 'cron' }).catch(e => console.error('[cron] Pipeline failed:', e.message));
    });
    console.log(`[cron] Scheduled: "${schedule}" (set ENABLE_CRON=false to disable)`);
  }
}

const server = http.createServer(app);
attachLogServer(server);

server.listen(PORT, () => {
  console.log(`Scraper service running on http://localhost:${PORT}`);
  console.log(`WebSocket logs:     WS   ws://localhost:${PORT}/ws/logs`);
  console.log(`Product endpoint:   GET  http://localhost:${PORT}/scrape?url=<product_url>`);
  console.log(`Category endpoint:  GET  http://localhost:${PORT}/scrape-category?url=<category_url>&limit=3`);
  console.log(`Bulk endpoint:      POST http://localhost:${PORT}/scrape-bulk`);
  console.log(`                         Body: { "sites": ["amazon","noon","carrefour","sharafdg"], "category": "...", "count": N }`);
  console.log(`                         (or "site": "amazon" for single-site backward compat)`);
  console.log(`Shopping 24/7:      POST /api/shopping/bulk/start | POST /api/shopping/bulk/stop | GET /api/shopping/bulk/status`);
  console.log(`Grocery 24/7:       POST /api/grocery/auto/start | POST /api/grocery/auto/stop | GET /api/grocery/auto/status`);
  console.log(`Dining 24/7:        POST /api/dining/auto/start  | POST /api/dining/auto/stop  | GET /api/dining/auto/status`);
  console.log(`Enrichment 24/7:    POST /api/shopping/enrich/auto/start | POST …/stop | GET …/status`);
  shoppingAuto().resume();
  groceryAuto().resume();
  diningAuto().resume();
  enrichAuto().resume();
});

async function shutdown() {
  console.log('\nShutting down...');
  await Promise.all([shoppingAuto().shutdown(), groceryAuto().shutdown(), diningAuto().shutdown(), enrichAuto().shutdown()]);
  await closeBrowser();
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
