/// <reference types="node" />
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { runSettings } from '../../../src/crawl-local/local-test.plan';
import { readPage, runLocalTest } from '../../../src/crawl-local/local-test.run';
import { retailerOf } from '../../../src/crawl-local/retailers';
import { createCrawlEnvironment } from '../../../src/shared/crawl/page-fetcher';
import { localServer } from '../crawl/helpers';
import { AGENT, BROWSER_PATH } from './helpers';

const AMAZON = 'https://www.amazon.ae';
const SCRIPT = `document.body.innerHTML = '<span id="productTitle">Phone X</span><div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">AED 999</span></span></div><p>' + 'About this phone. '.repeat(60) + '</p>';`;
const SHELL = '<html><head><title>x</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';

describe('local test with the browser provider', () => {
  let shop: Awaited<ReturnType<typeof localServer>>;
  before(async () => {
    shop = await localServer((req, res) => {
      const [type, body] = req.url === '/robots.txt' ? ['text/plain', 'User-agent: *\nAllow: /'] : req.url === '/app.js' ? ['text/javascript', SCRIPT] : ['text/html', SHELL];
      res.writeHead(200, { 'content-type': type });
      res.end(body);
    });
  });
  after(() => shop.close());

  async function run(maxRequests: number) {
    shop.hits.length = 0;
    const real = retailerOf('amazon');
    const amazon: typeof real = { ...real, idOf: undefined, read: (page, kind) => real.read({ ...page, url: `${AMAZON}/dp/B0TEST0001`, finalUrl: `${AMAZON}/dp/B0TEST0001` }, kind) };
    const env = {
      ...runSettings({ provider: 'playwright', maxRequests, delayMs: 5000 }, amazon, [{ url: `${AMAZON}/dp/B0TEST0001`, kind: 'product' }], null, { CRAWL_HTTP_USER_AGENT: AGENT, CRAWL_BROWSER_MIN_FREE_MB: '0' }),
      CRAWL_ALLOWED_DOMAINS: '127.0.0.1', CRAWL_HTTP_MIN_INTERVAL_MS: '0', ...(BROWSER_PATH ? { CRAWL_BROWSER_PATH: BROWSER_PATH } : {}),
    };
    const crawl = createCrawlEnvironment(env, { log() {}, warn() {} }, { maxRequests });
    try { return await runLocalTest({ retailer: amazon, provider: 'playwright', targets: [{ url: `${shop.url}/a`, kind: 'product' }], crawl, signal: new AbortController().signal }); } finally { await crawl.close(); }
  }

  test('reads a page that JavaScript fills; over plain HTTP the report says a browser is needed', async () => {
    const plain = await readPage(retailerOf('amazon'), { url: `${AMAZON}/dp/B0TEST0001`, kind: 'product' }, { body: SHELL, finalUrl: `${AMAZON}/dp/B0TEST0001` }, 'internal-http');
    assert.deepEqual([plain.outcome, plain.needsBrowser], ['empty_result', 'likely']);
    const r = await run(20);
    assert.deepEqual([r.pages[0].outcome, r.pages[0].provider, r.pages[0].products[0]?.price], ['success', 'playwright', 999], r.pages[0].reason ?? '');
    assert.equal(r.requestsSent, shop.hits.length);
    assert.deepEqual(shop.hits.map(h => h.url), ['/robots.txt', '/a', '/app.js']);
  });

  test('scripts count towards the cap', async () => {
    const r = await run(2);
    assert.notEqual(r.pages[0].outcome, 'success');
    assert.deepEqual([shop.hits.map(h => h.url), r.requestsSent], [['/robots.txt', '/a'], 2]);
  });
});
