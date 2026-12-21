/// <reference types="node" />
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';
import { CrawlError } from '../../../src/shared/crawl/crawl.errors';
import { createCrawlMetrics, CrawlEvent } from '../../../src/shared/crawl/crawl.metrics';
import { createCrawlRouter } from '../../../src/shared/crawl/crawl.router';
import type { CrawlProvider } from '../../../src/shared/crawl/crawl.types';
import { createCrawlEnvironment, createPageFetcher } from '../../../src/shared/crawl/page-fetcher';
import { ScrapeDoCircuitOpenError } from '../../../src/shared/scrapedo/scrapedo.fetcher';
import { browserSetup, BrowserSetup, ENV } from './helpers';
import { LocalServer, localServer } from '../crawl/helpers';

/** The real browser behind the real router. When may another provider fetch what it could not? Only after an outage. */
const quiet = { log() {}, warn() {} };
const servers: LocalServer[] = [];
const setups: BrowserSetup[] = [];
afterEach(async () => {
  await Promise.all(setups.splice(0).map(s => s.close()));
  await Promise.all(servers.splice(0).map(s => s.close()));
});

async function routed(handler: (q: http.IncomingMessage, r: http.ServerResponse) => void, env: NodeJS.ProcessEnv = {}) {
  const s = await localServer((q, r) => { r.setHeader('content-type', 'text/html'); handler(q, r); });
  servers.push(s);
  const b = browserSetup({ CRAWL_FALLBACK: 'scrape-do', CRAWL_BROWSER_WAIT_UNTIL: 'networkidle', ...env });
  setups.push(b);
  const paid: string[] = [];
  const events: CrawlEvent[] = [];
  const scrapeDo: CrawlProvider = { name: 'scrape-do', async fetch(r) { paid.push(r.url); return { status: 200, headers: {}, body: 'theirs', finalUrl: r.url, provider: 'scrape-do', durationMs: 1, retries: 0 }; } };
  const router = createCrawlRouter({
    config: b.config, limits: b.limits, metrics: createCrawlMetrics([e => { events.push(e); }]), logger: quiet,
    providers: { playwright: b.provider, 'internal-http': b.http, 'scrape-do': scrapeDo },
  });
  const get = (path = '/') => router.fetch({ platform: 'amazon', url: s.url + path }).then(r => r.provider as string, e => { assert.ok(e instanceof CrawlError, String(e)); return e.category as string; });
  return { get, s, b, paid, events, router };
}

describe('the browser behind the router', () => {
  test('refusals never reach another provider and pause the platform at once', async () => {
    const captcha = '<title>x</title><form action="/errors/validateCaptcha"></form>';
    const cases: Array<[string, (r: http.ServerResponse) => void]> = [
      ['blocked', r => { r.writeHead(403); r.end(); }],
      ['blocked', r => { r.end(captcha); }],
      ['blocked', r => { r.writeHead(503); r.end('<title>Just a moment...</title>'); }],
      ['blocked', r => { r.end(`<script>document.title='Just a moment...'</script>`); }],
      ['rate_limited', r => { r.writeHead(429, { 'retry-after': '600' }); r.end(); }],
    ];
    for (const [category, answer] of cases) {
      const { get, s, paid, b } = await routed((_q, r) => answer(r));
      assert.deepEqual([await get(), await get()], [category, 'circuit_open']);
      assert.deepEqual([s.hits.length, paid.length], [1, 0]);
      await b.close();
    }
    const login = await routed((q, r) => { if (q.url === '/') { r.writeHead(302, { location: '/login' }); r.end(); } else r.end('no'); });
    assert.equal(await login.get(), 'auth');
    assert.deepEqual([login.s.hits.length, login.paid.length], [1, 0]);
  });

  test('an outage falls back once; our own trouble and rules do not', async () => {
    const down = await routed((_q, r) => { r.writeHead(502); r.end(); }, { CRAWL_BROWSER_MAX_RETRIES: '1' });
    assert.equal(await down.get(), 'scrape-do');
    assert.deepEqual([down.s.hits.length, down.paid.length], [2, 1]);
    assert.deepEqual(down.events.map(e => [e.provider, e.ok, e.isFallback, e.error, e.budget?.used]), [['playwright', false, false, 'server_error', 2], ['scrape-do', true, true, undefined, undefined]]);
    const { get, router, paid, b } = await routed((_q, r) => { r.end('<p>ok</p>'); }, { CRAWL_ALLOWED_PATHS: '/ok' });
    assert.deepEqual([await get('/ok'), await get('/no')], ['playwright', 'disallowed']);
    await assert.rejects(router.fetch({ platform: 'amazon', url: 'https://example.com/ok' }));
    b.pool.withPage = async () => { throw new CrawlError({ category: 'unavailable', provider: 'playwright', message: 'x', retryable: true }); };
    assert.equal(await get('/ok'), 'unavailable');
    assert.equal(paid.length, 0);
  });

  test('wired from the environment: page, log line, usage, shutdown', async () => {
    const s = await localServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end('<div id=a></div><script>a.textContent="built "+(1+1)</script>'); });
    servers.push(s);
    const lines: string[] = [];
    const log = (l: string) => { lines.push(l); };
    const crawl = createCrawlEnvironment({ ...ENV, CRAWL_PROVIDER: 'default:playwright' }, { log, warn: log });
    try {
      assert.equal(crawl.browsers()?.browsers, 0, 'none is started before a page needs it');
      const pages = createPageFetcher(() => crawl);
      assert.match((await pages.fetch(`${s.url}/x`, { kind: 'product', isUsable: h => h.includes('built 2') })).html, /built 2/);
      assert.match(lines.join('\n'), /\[crawl\] platform=default provider=playwright host=127\.0\.0\.1:\d+ result=ok status=200 ms=\d+ retries=0 budget=1\/unlimited/);
      assert.deepEqual([crawl.usage()['default/playwright'].requests, crawl.usage()['default/playwright'].budgetUsed], [1, 1]);
    } finally { await crawl.close(); }
    assert.equal(crawl.browsers()?.browsers, 0);
    const low = createCrawlEnvironment({ ...ENV, CRAWL_PROVIDER: 'default:playwright', CRAWL_BROWSER_MIN_FREE_MB: '64000' }, { log, warn: log });
    await assert.rejects(createPageFetcher(() => low).fetch(`${s.url}/x`, { kind: 'product' }), ScrapeDoCircuitOpenError, 'the pipelines pause the platform; products are not marked as gone');
    await low.close();
    assert.equal(createCrawlEnvironment({}).browsers(), null);
  });
});
