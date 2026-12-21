/// <reference types="node" />
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as net from 'net';
import { createCrawlMetrics } from '../../../src/shared/crawl/crawl.metrics';
import { canFallBack, CrawlError, CrawlErrorCategory } from '../../../src/shared/crawl/crawl.errors';
import { fixedProxySource, parseProxyUrl } from '../../../src/shared/crawl/crawl.proxy';
import { createCrawlRouter } from '../../../src/shared/crawl/crawl.router';
import type { CrawlProvider } from '../../../src/shared/crawl/crawl.types';
import { createScrapeDoProvider } from '../../../src/shared/crawl/scrapedo.provider';
import { createScrapeDoClient, ScrapeDoHttp } from '../../../src/shared/scrapedo/scrapedo.client';
import { createProfiledFetcher } from '../../../src/shared/scrapedo/scrapedo.fetcher';
import { internal, LocalServer, localServer, PAGE } from './helpers';

/**
 * When may another provider fetch a page our own client could not get? Only after an outage. The real client, limits,
 * router and Scrape.do code run here; the shop is a local server and api.scrape.do a function.
 */

const quiet = { log() {}, warn() {} };
const CAPTCHA = '<html><title>Amazon.ae</title><form action="/errors/validateCaptcha"></form></html>';
const HOUR = 3_600_000;
const open: LocalServer[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map(s => s.close())); });

type Answer = [status: number, body?: string, headers?: Record<string, string>];
interface Setup { shop: Answer | ((hit: number) => Answer) | 'silent' | 'down'; viaScrapeDo?: (call: number) => Answer; env?: NodeJS.ProcessEnv; proxy?: string }

async function setup({ shop, viaScrapeDo = () => [200, PAGE], env = {}, proxy }: Setup) {
  const site = await localServer((_q, r, hit) => {
    if (shop === 'silent') return;
    const [status, body = PAGE, headers] = typeof shop === 'function' ? shop(hit) : shop as Answer;
    r.writeHead(status, headers); r.end(body);
  });
  if (shop === 'down') await site.close(); else open.push(site);
  const own = internal({
    CRAWL_PROVIDER: 'amazon:internal-http', CRAWL_HTTP_MAX_RETRIES: '2', CRAWL_BREAKER_FAILURES: '3', CRAWL_BREAKER_COOLDOWN_MS: '60000',
    ...(proxy ? { CRAWL_PROXY_URL: proxy, CRAWL_PROXY_PLATFORMS: 'amazon' } : {}), ...env,
  }, proxy ? fixedProxySource(parseProxyUrl(proxy, 'p1'), 5) : undefined);
  const paid: URL[] = [];
  const http: ScrapeDoHttp = async c => {
    paid.push(new URL(c.url!));
    const [status, data = PAGE, headers = {}] = viaScrapeDo(paid.length);
    return { status, data, headers: { 'scrape.do-initial-status-code': String(status), 'scrape.do-request-cost': '1', ...headers } } as unknown as Awaited<ReturnType<ScrapeDoHttp>>;
  };
  const client = createScrapeDoClient({ http, env: { SCRAPE_DO_TOKEN: 't' }, sleep: async () => {}, logger: quiet });
  const scrapeDo = createScrapeDoProvider({ client, pages: createProfiledFetcher({ client, logger: quiet, sleep: async () => {} }) });
  const router = createCrawlRouter({
    config: own.config, limits: own.limits, metrics: createCrawlMetrics([]), now: () => own.clock.t, logger: quiet,
    providers: { 'internal-http': own.provider, 'scrape-do': scrapeDo },
  });
  const get = (path = '/dp/B0') => router.fetch({ platform: 'amazon', url: site.url + path, timeoutMs: 150, page: { kind: 'product' } })
    .then(r => r.provider as string, e => { assert.ok(e instanceof CrawlError, String(e)); return e.category as string; });
  return { get, hits: () => site.hits.length, paid, own };
}

describe('refused by the site: no fallback, and the platform pauses', () => {
  for (const [name, shop, category] of [
    ['403', [403], 'blocked'],
    ['captcha page', [200, CAPTCHA], 'blocked'],
    ['challenge page sent as 503', [503, '<title>Just a moment...</title>'], 'blocked'],
  ] as const) {
    test(name, async () => {
      const { get, hits, paid, own } = await setup({ shop: [...shop] as Answer });
      assert.equal(await get(), category);
      assert.equal(await get('/dp/B1'), 'circuit_open');
      own.clock.t += HOUR - 1000;
      assert.equal(await get('/dp/B2'), 'circuit_open');
      assert.deepEqual([hits(), paid.length], [1, 0], 'one request, never retried, nothing sent through Scrape.do');
      own.clock.t += 2000;
      assert.equal(await get('/dp/B3'), category);
      assert.deepEqual([hits(), paid.length], [2, 0], 'one test after the pause, which starts a new one');
      assert.equal(await get('/dp/B4'), 'circuit_open');
    });
  }

  test('429: paused for as long as Retry-After says', async () => {
    const { get, hits, paid, own } = await setup({ shop: hit => (hit === 1 ? [429, '', { 'retry-after': '7200' }] : [200]) });
    assert.equal(await get(), 'rate_limited');
    own.clock.t += 2 * HOUR - 1000;
    assert.equal(await get(), 'circuit_open');
    assert.deepEqual([hits(), paid.length], [1, 0]);
    own.clock.t += 2000;
    assert.equal(await get(), 'internal-http');
  });

  test('429 without Retry-After: paused for the breaker cool-down', async () => {
    const { get, hits, paid, own } = await setup({ shop: hit => (hit === 1 ? [429] : [200]) });
    assert.deepEqual([await get(), await get()], ['rate_limited', 'circuit_open']);
    own.clock.t += 61_000;
    assert.equal(await get(), 'internal-http');
    assert.deepEqual([hits(), paid.length], [2, 0]);
  });

  test('login (401 or a redirect to a sign-in page): no fallback', async () => {
    for (const shop of [[401], [302, '', { location: '/ap/signin?x=1' }]] as Answer[]) {
      const { get, hits, paid } = await setup({ shop });
      assert.equal(await get(), 'auth');
      assert.deepEqual([hits(), paid.length], [1, 0]);
      for (let i = 0; i < 4; i++) await get();
      assert.deepEqual([hits(), paid.length], [3, 0], 'repeated login pages pause the platform, still without a fallback');
    }
  });
});

describe('outages: a bounded number of retries, then the fallback', () => {
  test('5xx', async () => {
    const { get, hits, paid } = await setup({ shop: [502] });
    assert.equal(await get(), 'scrape-do');
    assert.deepEqual([hits(), paid.length], [3, 1]);
  });

  test('5xx with Retry-After: the site asked us to wait, so nobody asks again', async () => {
    const { get, paid } = await setup({ shop: [503, 'busy', { 'retry-after': '120' }] });
    assert.equal(await get(), 'server_error');
    assert.equal(await get(), 'rate_limited');
    assert.equal(paid.length, 0);
  });

  test('timeout', async () => {
    const { get, hits, paid } = await setup({ shop: 'silent', env: { CRAWL_HTTP_MAX_RETRIES: '1' } });
    assert.equal(await get(), 'scrape-do');
    assert.deepEqual([hits(), paid.length], [2, 1]);
  });

  test('refused connection', async () => {
    const { get, paid, own } = await setup({ shop: 'down' });
    assert.equal(await get(), 'scrape-do');
    assert.deepEqual([own.limits.sent('amazon'), paid.length], [3, 1]);
  });

  test('DNS failure', async () => {
    // Reserved name (RFC 2606): it cannot exist
    const { provider, limits } = internal({ CRAWL_ALLOWED_DOMAINS: 'shop.invalid', CRAWL_HTTP_MAX_RETRIES: '2' });
    const e = await provider.fetch({ platform: 'amazon', url: 'http://shop.invalid/dp/B0' }).catch(x => x);
    assert.ok(e instanceof CrawlError && e.category === 'network' && e.retries === 2 && canFallBack(e), String(e));
    assert.equal(limits.sent('amazon'), 3);
  });

  test('during the pause after repeated outages the fallback serves; one refusal among them ends that', async () => {
    const outage = await setup({ shop: [502], env: { CRAWL_HTTP_MAX_RETRIES: '0' } });
    for (let i = 0; i < 5; i++) assert.equal(await outage.get(), 'scrape-do');
    assert.deepEqual([outage.hits(), outage.paid.length], [3, 5]);
    const mixed = await setup({ shop: hit => (hit === 2 ? [401] : [502]), env: { CRAWL_HTTP_MAX_RETRIES: '0' } });
    assert.deepEqual([await mixed.get(), await mixed.get(), await mixed.get(), await mixed.get()], ['scrape-do', 'auth', 'server_error', 'circuit_open']);
  });
});

describe('our own reasons and page problems: no fallback', () => {
  test('missing page, other 4xx, empty page', async () => {
    for (const [shop, category] of [[[404], 'not_found'], [[422], 'client_error'], [[200, ' '], 'unusable']] as Array<[Answer, string]>) {
      const { get, hits, paid } = await setup({ shop });
      assert.equal(await get(), category);
      assert.deepEqual([hits(), paid.length], [1, 0], category);
    }
  });

  test('used-up budget', async () => {
    const { get, hits, paid } = await setup({ shop: [200], env: { CRAWL_HTTP_DAILY_BUDGET: '1' } });
    assert.deepEqual([await get(), await get()], ['internal-http', 'budget']);
    assert.deepEqual([hits(), paid.length], [1, 0]);
  });

  test('switched off, not an allowed domain, not an allowed path, robots.txt unreadable or refused', async () => {
    for (const [env, category] of [
      [{ CRAWL_ENABLED: 'amazon:false' }, 'disabled'], [{ CRAWL_ALLOWED_DOMAINS: 'example.com' }, 'disallowed'], [{ CRAWL_ALLOWED_PATHS: '/s?' }, 'disallowed'],
    ] as const) {
      const { get, hits, paid } = await setup({ shop: [200], env });
      assert.equal(await get(), category);
      assert.deepEqual([hits(), paid.length], [0, 0]);
    }
    for (const robots of ['required', 'optional']) {
      const { get, hits, paid } = await setup({ shop: [403], env: { CRAWL_ROBOTS: robots } });
      assert.deepEqual([await get(), await get()], ['policy_unknown', 'policy_unknown'], robots);
      assert.deepEqual([hits(), paid.length], [1, 0], 'only robots.txt was asked for');
    }
  });

  test('wrong settings: no proxy where one is required, or a proxy that refuses our login', async () => {
    const { provider } = internal({ CRAWL_PROXY_URL: 'http://u:p@127.0.0.1:9', CRAWL_PROXY_PLATFORMS: 'amazon' });
    const e = await provider.fetch({ platform: 'amazon', url: 'http://127.0.0.1/' }).catch(x => x);
    assert.ok(e instanceof CrawlError && e.category === 'config' && !canFallBack(e));
    const proxy = net.createServer(c => { c.on('error', () => {}); c.once('data', () => c.end('HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\n\r\n')); });
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r));
    try {
      const denied = await setup({ shop: [200], proxy: `http://u:p@127.0.0.1:${(proxy.address() as net.AddressInfo).port}` });
      assert.equal(await denied.get(), 'proxy');
      assert.deepEqual([denied.hits(), denied.paid.length], [0, 0]);
    } finally { proxy.close(); }
  });

  test('the rule itself: only these categories, only when temporary, never after a request to wait', () => {
    const all: CrawlErrorCategory[] = ['config', 'account', 'budget', 'cancelled', 'disabled', 'disallowed', 'policy_unknown', 'auth', 'blocked', 'rate_limited', 'not_found', 'client_error', 'server_error', 'timeout', 'network', 'proxy', 'unavailable', 'unusable', 'circuit_open'];
    const e = (category: CrawlErrorCategory, more = {}) => new CrawlError({ category, provider: 'internal-http', message: 'x', retryable: true, ...more });
    assert.deepEqual(all.filter(c => canFallBack(e(c))), ['server_error', 'timeout', 'network', 'proxy']);
    assert.deepEqual(all.filter(c => canFallBack(e(c, { retryable: false }))), []);
    assert.deepEqual(all.filter(c => canFallBack(e(c, { retryAfterMs: 1000 }))), []);
    assert.equal(canFallBack(e('circuit_open', { outage: true })), true);
  });
});

describe('Scrape.do as the fallback', () => {
  test('a refusal ends it at the first option, without residential IPs, and pauses the platform for both', async () => {
    for (const [answer, category] of [
      [[403], 'blocked'], [[429, '', { 'retry-after': '600' }], 'rate_limited'], [[401], 'auth'], [[200, CAPTCHA], 'blocked'], [[503, CAPTCHA], 'blocked'],
      [[200, PAGE, { 'scrape.do-resolved-url': 'https://www.amazon.ae/ap/signin' }], 'auth'],
    ] as Array<[Answer, string]>) {
      const { get, hits, paid } = await setup({ shop: [502], viaScrapeDo: () => answer, env: { CRAWL_HTTP_MAX_RETRIES: '0' } });
      assert.equal(await get(), category);
      assert.deepEqual([hits(), paid.length, paid[0].searchParams.get('super')], [1, 1, null], category);
      if (category === 'auth') continue;
      assert.equal(await get(), 'circuit_open', category);
      assert.deepEqual([hits(), paid.length], [1, 1], `${category}: neither provider goes on`);
    }
  });

  test('an outage there still moves on to its next option', async () => {
    const { get, paid } = await setup({ shop: [502], viaScrapeDo: call => (call === 1 ? [502] : [200]), env: { CRAWL_HTTP_MAX_RETRIES: '0' } });
    assert.equal(await get(), 'scrape-do');
    assert.equal(paid.length, 2);
  });

  test('a page it was redirected to outside the allowed domains is not used', async () => {
    const { get } = await setup({ shop: [502], viaScrapeDo: () => [200, PAGE, { 'scrape.do-resolved-url': 'https://example.com/x' }], env: { CRAWL_HTTP_MAX_RETRIES: '0' } });
    assert.equal(await get(), 'disallowed');
  });

  test('as the main provider it keeps its option ladder (production today)', async () => {
    const { get, hits, paid } = await setup({ shop: [200], viaScrapeDo: call => (call === 1 ? [403] : [200]), env: { CRAWL_PROVIDER: 'amazon:scrape-do' } });
    assert.equal(await get(), 'scrape-do');
    assert.deepEqual([hits(), paid.length], [0, 2]);
  });

  test('pages waiting for the fallback are dropped once another page was refused', async () => {
    const waiting: Array<() => void> = [];
    let calls = 0;
    const own: CrawlProvider = {
      name: 'internal-http',
      async fetch() {
        const category = ++calls === 1 ? 'timeout' as const : 'blocked' as const;
        await new Promise<void>(r => { waiting.push(r); });
        throw new CrawlError({ category, provider: 'internal-http', message: 'x', retryable: category === 'timeout' });
      },
    };
    let paid = 0;
    const router = createCrawlRouter({
      config: internal({ CRAWL_PROVIDER: 'amazon:internal-http' }).config, metrics: createCrawlMetrics([]), logger: quiet,
      providers: { 'internal-http': own, 'scrape-do': { name: 'scrape-do', async fetch() { paid++; throw new Error('not expected'); } } },
    });
    const pages = [1, 2].map(n => router.fetch({ platform: 'amazon', url: `https://www.amazon.ae/dp/${n}` }).catch(e => (e as CrawlError).category));
    while (waiting.length < 2) await new Promise(r => setImmediate(r));
    waiting[1]();
    await pages[1];
    waiting[0]();
    assert.deepEqual([await pages[0], paid], ['timeout', 0]);
  });
});
