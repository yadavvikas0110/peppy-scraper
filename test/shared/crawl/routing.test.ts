/// <reference types="node" />
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createCrawlMetrics, CrawlEvent } from '../../../src/shared/crawl/crawl.metrics';
import { CRAWL_PLATFORMS, loadCrawlConfig } from '../../../src/shared/crawl/crawl.config';
import { CrawlError, CrawlErrorCategory } from '../../../src/shared/crawl/crawl.errors';
import { createCrawlRouter } from '../../../src/shared/crawl/crawl.router';
import type { CrawlProvider, CrawlProviderName, CrawlRequest } from '../../../src/shared/crawl/crawl.types';
import { createCrawlEnvironment, createPageFetcher } from '../../../src/shared/crawl/page-fetcher';
import { createScrapeDoProvider } from '../../../src/shared/crawl/scrapedo.provider';
import { createScrapeDoClient, ScrapeDoHttp } from '../../../src/shared/scrapedo/scrapedo.client';
import {
  createProfiledFetcher, ScrapeDoAccountError, ScrapeDoCircuitOpenError, ScrapeDoNotFoundError, ScrapeDoUnreadablePageError,
} from '../../../src/shared/scrapedo/scrapedo.fetcher';
import { fetchListingViaScrapeDo, scrapeProductViaScrapeDo } from '../../../src/services/scrapedo-transport';
import { BudgetExhaustedError } from '../../../src/worker/worker.budget';
import { FAST, internal, localServer, PAGE } from './helpers';

const quiet = { log() {}, warn() {} };
const URL_ = 'https://www.amazon.ae/dp/B0';

type Step = string | CrawlErrorCategory | Error;
/** A provider that answers from a script; the last step repeats. */
function scripted(name: CrawlProviderName, ...steps: Array<{ body: string } | { fail: Step }>) {
  const calls: CrawlRequest[] = [];
  const provider: CrawlProvider = {
    name,
    async fetch(request) {
      const step = steps[Math.min(calls.push(request), steps.length) - 1];
      if ('body' in step) return { status: 200, headers: {}, body: step.body, finalUrl: request.url, provider: name, durationMs: 5, retries: 0 };
      throw step.fail instanceof Error ? step.fail : new CrawlError({ category: step.fail as CrawlErrorCategory, provider: name, message: `${name} ${step.fail}`, retryable: ['timeout', 'network', 'server_error', 'proxy'].includes(step.fail) });
    },
  };
  return { provider, calls };
}

function setup(env: NodeJS.ProcessEnv, http: ReturnType<typeof scripted>, scrapeDo: ReturnType<typeof scripted>) {
  const events: CrawlEvent[] = [];
  const clock = { t: 0 };
  const metrics = createCrawlMetrics([e => { events.push(e); }]);
  const router = createCrawlRouter({
    config: loadCrawlConfig(env), metrics, now: () => clock.t, logger: quiet,
    providers: { 'internal-http': http.provider, 'scrape-do': scrapeDo.provider },
  });
  return { router, events, clock, metrics, pages: createPageFetcher(() => router) };
}
const INTERNAL = { CRAWL_PROVIDER: 'amazon:internal-http' };
const BREAKER = { ...INTERNAL, CRAWL_BREAKER_FAILURES: '2', CRAWL_BREAKER_COOLDOWN_MS: '60000' };

describe('provider settings', () => {
  test('with nothing set every platform stays on Scrape.do without a fallback', () => {
    const c = loadCrawlConfig({});
    for (const p of CRAWL_PLATFORMS) {
      assert.equal(c.forPlatform(p).provider, 'scrape-do', p);
      assert.equal(c.forPlatform(p).fallback, null, p);
      assert.equal(c.forPlatform(p).useProxy, false, p);
    }
    assert.equal(c.proxy, null);
  });

  test('a platform is switched on its own, with Scrape.do as its default fallback', () => {
    const c = loadCrawlConfig(INTERNAL);
    assert.deepEqual([c.forPlatform('amazon').provider, c.forPlatform('amazon').fallback], ['internal-http', 'scrape-do']);
    assert.equal(c.forPlatform('noon').provider, 'scrape-do');
    assert.equal(loadCrawlConfig({ ...INTERNAL, CRAWL_FALLBACK: 'amazon:none' }).forPlatform('amazon').fallback, null);
  });

  test('general and per-platform values combine', () => {
    const c = loadCrawlConfig({ CRAWL_HTTP_CONCURRENCY: '3, amazon:7', CRAWL_HTTP_TIMEOUT_MS: 'noon:5000', CRAWL_HTTP_MAX_RETRIES: '0', CRAWL_HTTP_DAILY_BUDGET: 'amazon:500' });
    assert.deepEqual([c.forPlatform('amazon').concurrency, c.forPlatform('noon').concurrency], [7, 3]);
    assert.deepEqual([c.forPlatform('amazon').timeoutMs, c.forPlatform('noon').timeoutMs], [30_000, 5000]);
    assert.equal(c.forPlatform('amazon').maxRetries, 0);
    assert.deepEqual([c.forPlatform('amazon').dailyBudget, c.forPlatform('noon').dailyBudget], [500, null]);
  });

  test('mistakes are refused with the setting named', () => {
    for (const [env, message] of [
      [{ CRAWL_PROVIDER: 'amazn:internal-http' }, /CRAWL_PROVIDER: unknown platform "amazn"/],
      [{ CRAWL_PROVIDER: 'amazon:axios' }, /provider "axios" is not available/],
      [{ CRAWL_PROVIDER: 'amazon:playwright' }, /switched off \(CRAWL_BROWSER_ENABLED=true/],
      [{ CRAWL_PROVIDER: 'amazon:playwright', CRAWL_BROWSER_ENABLED: 'false', CRAWL_HTTP_USER_AGENT: 'x' }, /switched off/],
      [{ CRAWL_FALLBACK: 'noon:playwright', CRAWL_HTTP_USER_AGENT: 'x' }, /noon is set to playwright, which is switched off/],
      [{ CRAWL_PROVIDER: 'amazon:playwright', CRAWL_BROWSER_ENABLED: 'true' }, /CRAWL_HTTP_USER_AGENT must say who we are/],
      [{ CRAWL_BROWSER_WAIT_UNTIL: 'commit' }, /CRAWL_BROWSER_WAIT_UNTIL must be/],
      [{ CRAWL_BROWSER_ENABLED: 'true', CRAWL_BROWSER_MAX_BROWSERS: '50' }, /CRAWL_BROWSER_MAX_BROWSERS must be a whole number from 1 to 4/],
      [{ CRAWL_HTTP_CONCURRENCY: 'amazon:0' }, /CRAWL_HTTP_CONCURRENCY must be a whole number/],
      [{ CRAWL_PROXY_PLATFORMS: 'amazon' }, /CRAWL_PROXY_URL is not/],
      [{ CRAWL_ENABLED: 'amazon:no' }, /CRAWL_ENABLED must be true or false/],
      [{ CRAWL_ROBOTS: 'amazon:off' }, /CRAWL_ROBOTS must be required, optional or ignore/],
      [{ CRAWL_ALLOWED_DOMAINS: 'amazon:https://www.amazon.ae' }, /CRAWL_ALLOWED_DOMAINS: .* is not a list of domains/],
      [{ CRAWL_ALLOWED_PATHS: 'amazon:dp' }, /CRAWL_ALLOWED_PATHS: .* is not a list of paths/],
    ] as const) assert.throws(() => loadCrawlConfig(env), message);
  });

  test('the browser is off by default; switched on, only the named platform uses it', () => {
    assert.equal(loadCrawlConfig({}).browser, null);
    const on = { CRAWL_BROWSER_ENABLED: 'true', CRAWL_HTTP_USER_AGENT: 'ExampleBot/1.0' };
    for (const p of CRAWL_PLATFORMS) assert.equal(loadCrawlConfig(on).forPlatform(p).provider, 'scrape-do', p);
    const c = loadCrawlConfig({ ...on, CRAWL_PROVIDER: 'noon:playwright', CRAWL_BROWSER_CONCURRENCY: '1,noon:3', CRAWL_BROWSER_WAIT_SELECTOR: 'noon:a[href*="/p/"]' });
    assert.deepEqual([c.forPlatform('noon').provider, c.forPlatform('noon').fallback, c.forPlatform('amazon').provider], ['playwright', 'scrape-do', 'scrape-do']);
    assert.deepEqual([c.forPlatform('noon').browser.concurrency, c.forPlatform('amazon').browser.concurrency, c.forPlatform('noon').browser.wait.selector], [3, 1, 'a[href*="/p/"]']);
  });

  test('"scrapedo" is accepted for scrape-do', () => {
    const c = loadCrawlConfig({ CRAWL_PROVIDER: 'scrapedo,amazon:internal-http', CRAWL_FALLBACK: 'amazon:scrapedo' });
    assert.deepEqual([c.forPlatform('noon').provider, c.forPlatform('amazon').fallback], ['scrape-do', 'scrape-do']);
  });

  test('a proxy address alone does not switch the proxy on', () => {
    const c = loadCrawlConfig({ CRAWL_PROXY_URL: 'http://u:p@h:1' });
    assert.equal(c.proxy, null);
    assert.equal(c.forPlatform('amazon').useProxy, false);
  });
});

describe('routing and fallback', () => {
  test('each platform goes to its own provider', async () => {
    const http = scripted('internal-http', { body: 'ours' });
    const sd = scripted('scrape-do', { body: 'theirs' });
    const { router } = setup(INTERNAL, http, sd);
    assert.equal((await router.fetch({ platform: 'amazon', url: URL_ })).body, 'ours');
    assert.equal((await router.fetch({ platform: 'noon', url: 'https://www.noon.com/x' })).body, 'theirs');
    assert.deepEqual([http.calls.length, sd.calls.length], [1, 1]);
  });

  test('a failure falls back once and yields exactly one response', async () => {
    for (const fail of ['timeout', 'network', 'server_error', 'proxy'] as const) {
      const sd = scripted('scrape-do', { body: 'theirs' });
      const { router, events } = setup(INTERNAL, scripted('internal-http', { fail }), sd);
      assert.equal((await router.fetch({ platform: 'amazon', url: URL_ })).provider, 'scrape-do', fail);
      assert.equal(sd.calls.length, 1);
      assert.deepEqual(events.map(e => [e.provider, e.ok, e.isFallback, e.error]), [['internal-http', false, false, fail], ['scrape-do', true, true, undefined]]);
    }
  });

  test('everything else has no fallback', async () => {
    for (const fail of ['blocked', 'auth', 'rate_limited', 'disabled', 'disallowed', 'policy_unknown', 'not_found', 'client_error', 'unusable', 'budget', 'cancelled', 'config', 'account', 'unavailable', 'circuit_open'] as const) {
      const sd = scripted('scrape-do', { body: 'theirs' });
      const { router } = setup(INTERNAL, scripted('internal-http', { fail }), sd);
      await assert.rejects(router.fetch({ platform: 'amazon', url: URL_ }), (e: unknown) => e instanceof CrawlError && e.category === fail);
      assert.equal(sd.calls.length, 0, fail);
    }
  });

  test('a POST falls back only when repeating it is safe', async () => {
    const sd = scripted('scrape-do', { body: 'theirs' });
    const { router } = setup(INTERNAL, scripted('internal-http', { fail: 'timeout' }), sd);
    await assert.rejects(router.fetch({ platform: 'amazon', url: URL_, method: 'POST', body: '{}' }));
    assert.equal(sd.calls.length, 0);
    await router.fetch({ platform: 'amazon', url: URL_, method: 'POST', body: '{}', idempotent: true });
    assert.equal(sd.calls.length, 1);
  });

  test('after repeated failures our client rests and the fallback serves directly, then it is tried again', async () => {
    const http = scripted('internal-http', { fail: 'timeout' });
    const sd = scripted('scrape-do', { body: 'theirs' });
    const { router, clock } = setup(BREAKER, http, sd);
    for (let i = 0; i < 5; i++) await router.fetch({ platform: 'amazon', url: URL_ });
    assert.deepEqual([http.calls.length, sd.calls.length], [2, 5]);
    clock.t = 60_001;
    await router.fetch({ platform: 'amazon', url: URL_ });
    assert.equal(http.calls.length, 3);
  });

  test('while our client rests because the site refused us, nothing goes to the fallback either', async () => {
    const http = scripted('internal-http', { fail: 'blocked' });
    const sd = scripted('scrape-do', { body: 'theirs' });
    const { router } = setup(BREAKER, http, sd);
    for (let i = 0; i < 4; i++) await assert.rejects(router.fetch({ platform: 'amazon', url: URL_ }));
    assert.deepEqual([http.calls.length, sd.calls.length], [1, 0], 'the first refusal is enough');
  });

  test('after the rest a single request tests the site; its success opens it for everyone', async () => {
    let release = () => {};
    let calls = 0;
    const provider: CrawlProvider = {
      name: 'internal-http',
      async fetch(r) {
        if (++calls <= 2) throw new CrawlError({ category: 'timeout', provider: 'internal-http', message: 'x' });
        if (calls === 3) await new Promise<void>(ok => { release = ok; });
        return { status: 200, headers: {}, body: 'ours', finalUrl: r.url, provider: 'internal-http', durationMs: 1, retries: 0 };
      },
    };
    const { router, clock } = setup({ ...BREAKER, CRAWL_FALLBACK: 'none' }, { provider, calls: [] }, scripted('scrape-do', { body: '' }));
    const get = () => router.fetch({ platform: 'amazon', url: URL_ });
    for (let i = 0; i < 2; i++) await assert.rejects(get());
    clock.t = 60_001;
    const first = get();
    await new Promise(r => setImmediate(r));
    for (let i = 0; i < 3; i++) await assert.rejects(get(), (e: unknown) => e instanceof CrawlError && e.category === 'circuit_open');
    assert.equal(calls, 3);
    release();
    await first;
    await get();
    assert.equal(calls, 4);
  });

  test('counters add up per platform and provider', async () => {
    const { router, metrics } = setup(INTERNAL, scripted('internal-http', { fail: 'timeout' }, { body: 'ours' }), scripted('scrape-do', { body: 'theirs' }));
    await router.fetch({ platform: 'amazon', url: URL_ });
    await router.fetch({ platform: 'amazon', url: URL_ });
    const s = metrics.snapshot();
    assert.deepEqual([s['amazon/internal-http'].ok, s['amazon/internal-http'].failed, s['amazon/internal-http'].errors.timeout], [1, 1, 1]);
    assert.deepEqual([s['amazon/scrape-do'].ok, s['amazon/scrape-do'].fallbacks], [1, 1]);
  });
});

describe('errors the pipelines act on', () => {
  const nothing = scripted('scrape-do', { body: '' });
  const outcome = async (fail: Step) => {
    const { pages } = setup({ ...INTERNAL, CRAWL_FALLBACK: 'none' }, scripted('internal-http', { fail }), nothing);
    return pages.fetch(URL_, { kind: 'product' }).then(() => null, e => e);
  };

  test('our own failures become the errors they already know', async () => {
    assert.ok(await outcome('not_found') instanceof ScrapeDoNotFoundError);
    assert.ok(await outcome('budget') instanceof ScrapeDoAccountError);
    assert.ok(await outcome('config') instanceof ScrapeDoAccountError);
    assert.ok(await outcome('unusable') instanceof ScrapeDoUnreadablePageError);
    // These pause the platform and leave its products untouched; "not found" would mark them as gone
    for (const pause of ['circuit_open', 'disabled', 'policy_unknown', 'blocked', 'rate_limited', 'unavailable'] as const) assert.ok(await outcome(pause) instanceof ScrapeDoCircuitOpenError, pause);
    for (const page of ['disallowed', 'auth'] as const) assert.ok(await outcome(page) instanceof CrawlError, page);
    assert.ok(await outcome('timeout') instanceof CrawlError);
  });

  test("the worker budget's own error reaches the worker unchanged", async () => {
    const original = new BudgetExhaustedError('2026-12-21', 5);
    assert.equal(await outcome(new CrawlError({ category: 'budget', provider: 'internal-http', message: 'x', original })), original);
  });
});

describe('Scrape.do behind the contract', () => {
  const reply = (status: number, data: string, headers: Record<string, string> = {}) => ({ status, data, headers, statusText: '', config: {} }) as unknown as Awaited<ReturnType<ScrapeDoHttp>>;

  function scrapeDo(http: ScrapeDoHttp) {
    const client = createScrapeDoClient({ http, env: { SCRAPE_DO_TOKEN: 'tok-secret-1' }, sleep: async () => {}, logger: quiet });
    const fetcher = createProfiledFetcher({ client, logger: quiet, sleep: async () => {} });
    return { client, fetcher, provider: createScrapeDoProvider({ pages: fetcher, client }) };
  }

  test('pages go through the existing option ladder; the result and usage match a direct call', async () => {
    const http: ScrapeDoHttp = async c => (c.url!.includes('geoCode=ae') ? reply(200, PAGE, { 'scrape.do-request-cost': '1' }) : reply(502, 'bad', { 'scrape.do-initial-status-code': '502' }));
    const a = scrapeDo(http);
    const b = scrapeDo(http);
    const direct = await b.fetcher.fetch(URL_, { kind: 'product' });
    const { pages } = setup({}, scripted('internal-http', { fail: 'network' }), { provider: a.provider, calls: [] });
    assert.deepEqual(await pages.fetch(URL_, { kind: 'product' }), { html: direct.html, finalUrl: direct.finalUrl });
    assert.deepEqual(a.fetcher.usage(), b.fetcher.usage());
    const r = await a.provider.fetch({ platform: 'amazon', url: URL_, page: { kind: 'product' } });
    assert.deepEqual([r.status, r.retries, r.credits, r.provider], [200, 1, 1, 'scrape-do']);
  });

  test('its own errors reach the pipelines unchanged, by class', async () => {
    for (const [status, body, headers, type] of [
      [401, 'no credits', {}, ScrapeDoAccountError],
      [404, 'gone', { 'scrape.do-initial-status-code': '404' }, ScrapeDoNotFoundError],
    ] as const) {
      const { provider } = scrapeDo(async () => reply(status, body, headers));
      const { pages } = setup({}, scripted('internal-http', { fail: 'network' }), { provider, calls: [] });
      await assert.rejects(pages.fetch(URL_, { kind: 'product' }), type);
    }
  });

  test('other requests carry method, body, headers and query, and a POST is sent once', async () => {
    const sent: Array<Parameters<ScrapeDoHttp>[0]> = [];
    const { provider } = scrapeDo(async c => { sent.push(c); return reply(502, 'x', { 'scrape.do-initial-status-code': '502' }); });
    await assert.rejects(provider.fetch({ platform: 'noon', url: 'https://www.noon.com/api', method: 'POST', body: '{"q":1}', headers: { 'x-locale': 'en-ae' }, query: { page: 2 } }),
      (e: unknown) => e instanceof CrawlError && e.category === 'server_error' && !e.message.includes('tok-secret-1'));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].method, 'POST');
    assert.equal(sent[0].data, '{"q":1}');
    assert.equal((sent[0].headers as Record<string, string>)['sd-x-locale'], 'en-ae');
    assert.ok(sent[0].url!.includes(encodeURIComponent('https://www.noon.com/api?page=2')));
    assert.ok(sent[0].url!.includes('disableRetry=true'));
  });

  test('cancelling stops the option ladder and is not counted against the platform', async () => {
    const abort = new AbortController();
    let calls = 0;
    const { provider, fetcher } = scrapeDo(async c => { calls++; assert.equal(c.signal, abort.signal); abort.abort(); throw new Error('canceled'); });
    await assert.rejects(provider.fetch({ platform: 'amazon', url: URL_, page: { kind: 'product' }, signal: abort.signal }), (e: unknown) => e instanceof CrawlError && e.category === 'cancelled');
    assert.equal(calls, 1);
    assert.equal(fetcher.usage().failedPages, 0);
  });
});

describe('from a pipeline function to our own client', () => {
  test('a page our client cannot get comes back through Scrape.do, parsed once by the same parser', async () => {
    const site = await localServer((_q, r) => { r.writeHead(502); r.end('no'); });
    try {
      const { provider } = internal({ ...INTERNAL, CRAWL_HTTP_MAX_RETRIES: '0' });
      // Same request, pointed at the local server
      const http: CrawlProvider = { name: 'internal-http', fetch: r => provider.fetch({ ...r, url: site.url }) };
      const sd = scripted('scrape-do', { body: '<html><span id="productTitle">Phone X</span></html>' });
      const { pages } = setup(INTERNAL, { provider: http, calls: [] }, sd);
      const p = await scrapeProductViaScrapeDo(URL_, pages);
      assert.equal(p.productName, 'Phone X');
      assert.equal(p.productUrl, URL_);
      assert.deepEqual([site.hits.length, sd.calls.length], [1, 1]);
    } finally { await site.close(); }
  });

  test('Carrefour Now keeps its own provider when Carrefour shopping is switched', async () => {
    const http = scripted('internal-http', { body: PAGE });
    const sd = scripted('scrape-do', { body: PAGE });
    const { pages } = setup({ CRAWL_PROVIDER: 'carrefour:internal-http' }, http, sd);
    const url = 'https://www.carrefouruae.com/mafuae/en/c/F1';
    await fetchListingViaScrapeDo(url, pages, { platform: 'carrefour-now' });
    assert.deepEqual([http.calls.length, sd.calls.length], [0, 1]);
    await fetchListingViaScrapeDo(url, pages);
    assert.deepEqual([http.calls.length, sd.calls.length], [1, 1]);
  });

  test('wired from the environment: fetches, limits, logs, and falls back to Scrape.do', async () => {
    const site = await localServer((q, r) => { r.writeHead(q.url === '/ok' ? 200 : 502); r.end(PAGE); });
    const lines: string[] = [];
    try {
      const crawl = createCrawlEnvironment({ ...FAST, CRAWL_PROVIDER: 'default:internal-http', CRAWL_HTTP_DAILY_BUDGET: '9', CRAWL_HTTP_MAX_RETRIES: '0' }, { log: l => { lines.push(l); }, warn() {} });
      const pages = createPageFetcher(() => crawl);
      assert.equal((await pages.fetch(`${site.url}/ok`, { kind: 'listing' })).html, PAGE);
      assert.match(lines[0], /^\[crawl\] platform=default provider=internal-http host=127\.0\.0\.1:\d+ result=ok status=200 ms=\d+ retries=0 budget=1\/9$/);
      // db-guard blanks SCRAPE_DO_TOKEN, so the fallback stops at its own "not set" error without a request
      await assert.rejects(pages.fetch(`${site.url}/broken`, { kind: 'listing' }), ScrapeDoAccountError);
      assert.match(lines[2], /provider=scrape-do .*result=fail .*error=account credits=0 fallback=yes/);
    } finally { await site.close(); }
  });
});
