/// <reference types="node" />
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createCrawlMetrics, CrawlEvent, p95FromLatency } from '../../../src/shared/crawl/crawl.metrics';
import { createScrapeDoProvider } from '../../../src/shared/crawl/scrapedo.provider';
import { CrawlError } from '../../../src/shared/crawl/crawl.errors';
import { createScrapeDoClient, ScrapeDoHttp } from '../../../src/shared/scrapedo/scrapedo.client';
import { createProfiledFetcher } from '../../../src/shared/scrapedo/scrapedo.fetcher';
import { usageDelta } from '../../../src/shopping/shopping-bulk.cli';
import { dailyIncrements, recordBulkRun, withFetchSummary } from '../../../src/shopping/shopping-bulk.store';
import { printDaily } from '../../../src/shopping/shopping-stats.cli';

const quiet = { log() {}, warn() {} };
const event = (e: Partial<CrawlEvent> & { ms?: number }): CrawlEvent => ({
  platform: 'amazon', provider: 'internal-http', host: 'www.amazon.ae', ok: true, isFallback: false, durationMs: 9999, retries: 0,
  tally: { requests: 1, http403: 0, http429: 0, timeouts: 0, requestMs: e.ms ?? 100 }, ...e,
});
const report = (crawl?: object): any => ({
  startedAt: '2026-12-21T08:00:00.000Z', finishedAt: '2026-12-21T09:00:00.000Z', dryRun: false, status: 'complete',
  totals: { scraped: 5, failedPages: 0, bundles: 5, comparisons: 0, inserted: 5, updated: 0, matchedExisting: 0, imagesUploaded: 0, imagesFailed: 0 },
  scrapeDo: { pages: 2, credits: 3, byPlatform: { amazon: { pages: 2, credits: 3 } }, images: { images: 0, credits: 0 } },
  categories: [{ key: 'tv', status: 'complete', siteResults: [{ site: 'amazon', status: 'complete', links: 5, scraped: 5, failed: 0 }] }],
  ...(crawl ? { crawl } : {}),
});

/** What MongoDB does with $inc and dotted names, enough to read the stored row back */
function applyInc(doc: any, inc: Record<string, number>) {
  for (const [path, n] of Object.entries(inc)) {
    const keys = path.split('.');
    const last = keys.pop()!;
    const at = keys.reduce((o, k) => (o[k] ??= {}), doc);
    at[last] = (at[last] ?? 0) + n;
  }
}

describe('counters', () => {
  test('both providers are counted with the same fields', () => {
    const m = createCrawlMetrics();
    m.record(event({ ok: false, status: 429, error: 'rate_limited', retries: 1, tally: { requests: 2, http403: 0, http429: 2, timeouts: 0, requestMs: 300 } }));
    m.record(event({ provider: 'scrape-do', isFallback: true, credits: 10 }));
    m.record(event({ ok: false, error: 'circuit_open', tally: undefined }));
    const { 'amazon/internal-http': ours, 'amazon/scrape-do': theirs } = m.snapshot();
    assert.deepEqual(Object.keys(ours), Object.keys(theirs));
    assert.deepEqual([ours.ok, ours.failed, ours.requests, ours.http429, ours.retries, ours.timed, ours.totalMs], [0, 2, 2, 2, 1, 1, 300]);
    assert.deepEqual([theirs.ok, theirs.fallbacks, theirs.credits], [1, 1, 10]);
  });

  test('p95 comes from counts that can be added across runs', () => {
    assert.equal(p95FromLatency({ le250: 95, le10000: 5 }), 250);
    assert.equal(p95FromLatency({ le250: 94, le10000: 6 }), 10_000);
    assert.equal(p95FromLatency({ leMore: 1 }), null);
    assert.equal(p95FromLatency({}), null);
    assert.equal(p95FromLatency(undefined), null);
  });

  test("Scrape.do: every option tried is counted, with the shop's 403 and 429, also when the page fails in the end", async () => {
    const reply = (status: number, data: string, headers: Record<string, string> = {}) => ({ status, data, headers }) as unknown as Awaited<ReturnType<ScrapeDoHttp>>;
    const run = async (http: ScrapeDoHttp) => {
      const client = createScrapeDoClient({ http, env: { SCRAPE_DO_TOKEN: 't' }, sleep: async () => {}, logger: quiet });
      const provider = createScrapeDoProvider({ client, pages: createProfiledFetcher({ client, logger: quiet, sleep: async () => {} }) });
      return provider.fetch({ platform: 'amazon', url: 'https://www.amazon.ae/dp/B0', page: { kind: 'product', isUsable: h => h.includes('Phone') } }).catch((e: CrawlError) => e);
    };
    let n = 0;
    const steps = [reply(403, 'x', { 'scrape.do-initial-status-code': '403' }), reply(429, 'x', { 'scrape.do-initial-status-code': '429' }), reply(200, 'Phone', { 'scrape.do-request-cost': '10' })];
    const ok = await run(async () => steps[n++]);
    assert.deepEqual([ok.tally?.requests, ok.tally?.http403, ok.tally?.http429, ok.credits], [3, 1, 1, 10]);
    const bad = await run(async () => reply(200, 'empty shell', { 'scrape.do-request-cost': '1' }));
    assert.ok(bad instanceof CrawlError);
    assert.deepEqual([bad.category, bad.tally?.requests, bad.credits], ['unusable', 2, 2], 'pages paid for but unusable are not lost');
  });
});

describe('daily statistics', () => {
  const usage = (): Record<string, any> => {
    const m = createCrawlMetrics();
    for (let i = 0; i < 19; i++) m.record(event({ ms: 200 }));
    m.record(event({ ok: false, status: 403, error: 'blocked', ms: 4800, tally: { requests: 1, http403: 1, http429: 0, timeouts: 0, requestMs: 4800 } }));
    m.record(event({ provider: 'scrape-do', isFallback: true, credits: 3, ms: 900 }));
    const s = m.snapshot();
    return { ...s, 'amazon/internal-http': { ...s['amazon/internal-http'], budgetUsed: 21 } };
  };

  test('the fields that exist today keep their names and values', () => {
    const before = dailyIncrements(report());
    const after = dailyIncrements(report(usage()));
    for (const [k, v] of Object.entries(before.byPlatform.amazon)) assert.equal(after.byPlatform.amazon[k], v, k);
    for (const [k, v] of Object.entries(before.all)) assert.equal(after.all[k], v, k);
    const added = Object.keys(after.byPlatform.amazon).filter(k => !(k in before.byPlatform.amazon));
    assert.ok(added.length && added.every(k => k.startsWith('fetch.')));
    assert.deepEqual([after.byPlatform.amazon.credits, after.byPlatform.amazon.pages], [3, 2]);
  });

  test('two runs of a day add up, and a stored row gives average, p95 and budget per provider', async () => {
    const rows: Record<string, any> = {};
    const runs: any[] = [];
    const cols = {
      runs: { insertOne: async (d: any) => { runs.push(d); }, updateOne: async () => {} },
      daily: { insertOne: async () => {}, updateOne: async (f: any, u: any) => { applyInc(rows[f.platform] ??= { ...f }, u.$inc); } },
    };
    for (let i = 0; i < 2; i++) assert.equal(await recordBulkRun(cols, report(usage())), true);
    assert.equal(runs[0].crawl['amazon/internal-http'].ok, 19);
    for (const platform of ['amazon', '_all']) {
      const f = withFetchSummary(rows[platform]).fetch['internal-http'];
      assert.deepEqual([f.pages, f.ok, f.failed, f.requests, f.http403, f.budgetUsed, f.avgMs, f.p95Ms, f.errors.blocked], [40, 38, 2, 40, 2, 42, 430, 250, 2], platform);
    }
    assert.deepEqual([rows.amazon.fetch['scrape-do'].fallbacks, rows.amazon.fetch['scrape-do'].credits, rows.amazon.credits], [2, 6, 6]);
  });

  test('rows stored before this change are returned as they are', () => {
    const old: any = { day: '2026-12-01', platform: 'amazon', scraped: 4, credits: 9 };
    assert.deepEqual(withFetchSummary(old), old);
  });

  test('a run stores only what it added', () => {
    const first = usage();
    const m = structuredClone(first);
    m['amazon/internal-http'].ok += 5;
    m['noon/scrape-do'] = { ...first['amazon/scrape-do'], ok: 7 };
    const d = usageDelta(m, first);
    assert.deepEqual([d['amazon/internal-http'].ok, d['amazon/internal-http'].requests, d['noon/scrape-do'].ok], [5, 0, 7]);
  });

  test('the printed table shows old and new rows', () => {
    const lines: string[] = [];
    const { log } = console;
    console.log = (l: string) => { lines.push(l); };
    try {
      const row: any = { day: 'd1', platform: 'amazon', scraped: 5, failed: 0, credits: 3 };
      applyInc(row, Object.fromEntries(Object.entries(dailyIncrements(report(usage())).byPlatform.amazon).filter(([k]) => k.startsWith('fetch.'))));
      printDaily([withFetchSummary(row), { day: 'd0', platform: 'noon', scraped: 1, failed: 1, credits: 1 }]);
    } finally { console.log = log; }
    assert.match(lines.join('\n'), /amazon internal-http\s+20\s+19\s+1\s+20\s+1\s+0\s+0\s+0\s+0\s+430\s+250\s+21 req/);
    assert.match(lines.join('\n'), /noon\s+0\s+1\s+1\s+50%/);
  });
});
