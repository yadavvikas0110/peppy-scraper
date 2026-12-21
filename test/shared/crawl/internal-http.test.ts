/// <reference types="node" />
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as net from 'net';
import { CrawlError } from '../../../src/shared/crawl/crawl.errors';
import { setCrawlRequestGate } from '../../../src/shared/crawl/crawl.limits';
import { parseRetryAfterMs } from '../../../src/shared/crawl/http.transport';
import { internal, LocalServer, localServer, PAGE } from './helpers';

let server: LocalServer | undefined;
afterEach(async () => { await server?.close(); server = undefined; setCrawlRequestGate(null); });

const failsWith = (category: string, more: Partial<CrawlError> = {}) => (e: unknown) => {
  assert.ok(e instanceof CrawlError, String(e));
  assert.equal(e.category, category);
  for (const [k, v] of Object.entries(more)) assert.equal(e[k as keyof CrawlError], v, k);
  return true;
};
const answer = (status: number, body = PAGE, headers: Record<string, string> = {}) => async () => {
  server = await localServer((_q, r) => { r.writeHead(status, headers); r.end(body); });
  return server;
};

describe('internal HTTP: success', () => {
  test('GET returns body, status, headers, final URL and timing', async () => {
    server = await localServer((q, r) => {
      if (q.url!.startsWith('/old')) { r.writeHead(302, { location: '/new?x=1' }); r.end(); return; }
      r.writeHead(200, { 'content-type': 'text/html', 'x-shop': 'yes' }); r.end(PAGE);
    });
    const { provider } = internal();
    const res = await provider.fetch({ platform: 'amazon', url: `${server.url}/old?a=1`, query: { page: 2, q: 'a b' }, headers: { 'Accept-Language': 'ar' } });
    assert.equal(server.hits[0].url, '/old?a=1&page=2&q=a+b');
    assert.equal(server.hits[0].headers['accept-language'], 'ar');
    assert.equal(res.status, 200);
    assert.equal(res.body, PAGE);
    assert.equal(res.headers['x-shop'], 'yes');
    assert.equal(res.finalUrl, `${server.url}/new?x=1`);
    assert.equal(res.provider, 'internal-http');
    assert.equal(res.retries, 0);
    assert.equal(typeof res.durationMs, 'number');
  });

  test('POST sends its body', async () => {
    let got = '';
    server = await localServer((q, r) => { q.on('data', d => { got += d; }); q.on('end', () => r.end('{"ok":true}')); });
    const res = await internal().provider.fetch({ platform: 'amazon', url: server.url, method: 'POST', body: '{"q":1}', headers: { 'content-type': 'application/json' } });
    assert.equal(server.hits[0].method, 'POST');
    assert.equal(got, '{"q":1}');
    assert.equal(res.body, '{"ok":true}');
  });
});

describe('internal HTTP: failures', () => {
  test('5xx is retried with growing waits, up to the limit', async () => {
    const s = await answer(502)();
    const { provider, slept } = internal({ CRAWL_HTTP_MAX_RETRIES: '2' });
    await assert.rejects(provider.fetch({ platform: 'amazon', url: s.url }), failsWith('server_error', { status: 502, retries: 2, retryable: true }));
    assert.equal(s.hits.length, 3);
    assert.equal(slept.length, 2);
    assert.ok(slept[1] > slept[0]);
  });

  test('a temporary failure that recovers succeeds and reports the retry', async () => {
    server = await localServer((_q, r, hit) => { r.writeHead(hit === 1 ? 503 : 200); r.end(PAGE); });
    assert.equal((await internal().provider.fetch({ platform: 'amazon', url: server.url })).retries, 1);
  });

  for (const [status, category] of [[400, 'client_error'], [401, 'auth'], [403, 'blocked'], [404, 'not_found'], [410, 'not_found'], [422, 'client_error']] as const) {
    test(`${status} is permanent: one request, ${category}`, async () => {
      const s = await answer(status)();
      await assert.rejects(internal().provider.fetch({ platform: 'amazon', url: s.url }), failsWith(category, { status, retryable: false }));
      assert.equal(s.hits.length, 1);
    });
  }

  test('an anti-bot page is a refusal, whatever its status, and is not retried', async () => {
    for (const status of [200, 503]) {
      const s = await answer(status, '<title>Just a moment...</title>')();
      await assert.rejects(internal().provider.fetch({ platform: 'amazon', url: s.url }), failsWith('blocked', { retryable: false }));
      assert.equal(s.hits.length, 1);
      await s.close();
    }
  });

  test('a page the parser cannot use is rejected without a retry', async () => {
    const s = await answer(200)();
    const page = { kind: 'product' as const, isUsable: () => false };
    await assert.rejects(internal().provider.fetch({ platform: 'amazon', url: s.url, page }), failsWith('unusable'));
    assert.equal(s.hits.length, 1);
  });

  test('a refused connection is a temporary network error', async () => {
    const s = await answer(200)();
    await s.close();
    await assert.rejects(internal({ CRAWL_HTTP_MAX_RETRIES: '1' }).provider.fetch({ platform: 'amazon', url: s.url }), failsWith('network', { retries: 1, retryable: true }));
  });

  test('no answer, and a body that stalls, both time out', async () => {
    server = await localServer((q, r) => { if (q.url === '/stall') { r.writeHead(200); r.write('<html>'); } });
    for (const path of ['/silent', '/stall']) {
      await assert.rejects(internal({ CRAWL_HTTP_MAX_RETRIES: '0' }).provider.fetch({ platform: 'amazon', url: server.url + path, timeoutMs: 150 }), failsWith('timeout', { retryable: true }));
    }
  });

  test('a POST is sent once unless it is marked idempotent', async () => {
    const s = await answer(500)();
    const { provider } = internal();
    await assert.rejects(provider.fetch({ platform: 'amazon', url: s.url, method: 'POST', body: 'x' }));
    assert.equal(s.hits.length, 1);
    await assert.rejects(provider.fetch({ platform: 'amazon', url: s.url, method: 'POST', body: 'x', idempotent: true }));
    assert.equal(s.hits.length, 4);
  });

  test('a URL that is not http(s) is refused', async () => {
    await assert.rejects(internal().provider.fetch({ platform: 'amazon', url: 'file:///etc/passwd' }), failsWith('config'));
  });
});

describe('internal HTTP: 429 and Retry-After', () => {
  test('a 429 is not retried; the next page waits as long as asked', async () => {
    server = await localServer((_q, r, hit) => { r.writeHead(hit === 1 ? 429 : 200, hit === 1 ? { 'retry-after': '7' } : {}); r.end(PAGE); });
    const { provider, slept } = internal();
    await assert.rejects(provider.fetch({ platform: 'amazon', url: server.url }), failsWith('rate_limited', { retries: 0, retryable: false, retryAfterMs: 7000 }));
    assert.deepEqual([server.hits.length, slept], [1, []]);
    await provider.fetch({ platform: 'amazon', url: server.url });
    assert.deepEqual(slept, [7000]);
  });

  test('a 5xx is retried after its Retry-After', async () => {
    server = await localServer((_q, r, hit) => { r.writeHead(hit === 1 ? 503 : 200, hit === 1 ? { 'retry-after': '7' } : {}); r.end(PAGE); });
    const { provider, slept } = internal();
    assert.equal((await provider.fetch({ platform: 'amazon', url: server.url })).retries, 1);
    assert.ok(slept.reduce((a, b) => a + b, 0) >= 7000);
  });

  test('a Retry-After longer than an hour is respected in full', async () => {
    server = await localServer((_q, r) => { r.writeHead(429, { 'retry-after': String(5 * 3600) }); r.end(); });
    const { provider, clock } = internal();
    await assert.rejects(provider.fetch({ platform: 'amazon', url: server.url }));
    clock.t += 4.9 * 3_600_000;
    await assert.rejects(provider.fetch({ platform: 'amazon', url: server.url }), failsWith('rate_limited'));
    assert.equal(server.hits.length, 1);
  });

  test('requests already queued are not sent once the site has refused one', async () => {
    // Waiting for the platform's own slot, and for a slot of the whole process
    for (const env of [{ CRAWL_HTTP_CONCURRENCY: '1' }, { CRAWL_HTTP_CONCURRENCY: '5', CRAWL_HTTP_TOTAL_CONCURRENCY: '1' }]) for (const status of [403, 429]) {
      const s = await localServer((_q, r) => { r.writeHead(status); r.end(); });
      const { provider } = internal(env);
      const all = await Promise.allSettled(Array.from({ length: 5 }, () => provider.fetch({ platform: 'amazon', url: s.url })));
      await s.close();
      assert.ok(all.every(r => r.status === 'rejected'));
      assert.equal(s.hits.length, 1, String(status));
    }
  });

  test('a long Retry-After fails at once and holds back later requests to that platform only', async () => {
    server = await localServer((_q, r, hit) => { r.writeHead(hit === 1 ? 429 : 200, { 'retry-after': '600' }); r.end(PAGE); });
    const { provider, clock } = internal();
    await assert.rejects(provider.fetch({ platform: 'amazon', url: server.url }), failsWith('rate_limited', { status: 429, retryAfterMs: 600_000 }));
    await assert.rejects(provider.fetch({ platform: 'amazon', url: server.url }), failsWith('rate_limited'));
    assert.equal(server.hits.length, 1);
    await provider.fetch({ platform: 'noon', url: server.url });
    clock.t += 601_000;
    await provider.fetch({ platform: 'amazon', url: server.url });
    assert.equal(server.hits.length, 3);
  });

  test('reads seconds and HTTP dates', () => {
    const now = Date.parse('2026-12-21T10:00:00Z');
    assert.equal(parseRetryAfterMs('5', now), 5000);
    assert.equal(parseRetryAfterMs('Mon, 21 Dec 2026 10:00:20 GMT', now), 20_000);
    assert.equal(parseRetryAfterMs('soon', now), undefined);
    assert.equal(parseRetryAfterMs(null, now), undefined);
  });
});

describe('internal HTTP: cancellation', () => {
  test('an abort ends the request in flight and is not retried', async () => {
    const abort = new AbortController();
    server = await localServer(() => abort.abort());
    await assert.rejects(internal().provider.fetch({ platform: 'amazon', url: server.url, signal: abort.signal }), failsWith('cancelled'));
    assert.equal(server.hits.length, 1);
  });

  test('an abort while waiting for a slot leaves the slot usable', async () => {
    let release = () => {};
    server = await localServer((_q, r, hit) => { if (hit === 1) release = () => r.end(PAGE); else r.end(PAGE); });
    const { provider } = internal({ CRAWL_HTTP_CONCURRENCY: '1' });
    const first = provider.fetch({ platform: 'amazon', url: server.url });
    while (!server.hits.length) await new Promise(r => setTimeout(r, 5));
    const abort = new AbortController();
    const second = provider.fetch({ platform: 'amazon', url: server.url, signal: abort.signal });
    abort.abort();
    await assert.rejects(second, failsWith('cancelled'));
    release();
    await first;
    await provider.fetch({ platform: 'amazon', url: server.url });
    assert.equal(server.hits.length, 2);
  });

  test('an already cancelled request is never sent', async () => {
    const s = await answer(200)();
    await assert.rejects(internal().provider.fetch({ platform: 'amazon', url: s.url, signal: AbortSignal.abort() }), failsWith('cancelled'));
    assert.equal(s.hits.length, 0);
  });
});

describe('internal HTTP: limits', () => {
  test('never more requests at once than allowed, per platform and in total', async () => {
    const running: Record<string, number> = { amazon: 0, noon: 0 };
    const peak = { amazon: 0, noon: 0, all: 0 };
    server = await localServer((q, r) => {
      const p = q.url!.slice(1) as 'amazon' | 'noon';
      running[p]++;
      peak[p] = Math.max(peak[p], running[p]);
      peak.all = Math.max(peak.all, running.amazon + running.noon);
      setTimeout(() => { running[p]--; r.end(PAGE); }, 20);
    });
    const { provider } = internal({ CRAWL_HTTP_CONCURRENCY: '2,noon:4', CRAWL_HTTP_TOTAL_CONCURRENCY: '5' });
    await Promise.all(['amazon', 'noon'].flatMap(p => Array.from({ length: 12 }, () => provider.fetch({ platform: p, url: `${server!.url}/${p}` }))));
    assert.deepEqual(peak, { amazon: 2, noon: peak.noon, all: 5 });
    assert.ok(peak.noon <= 4);
  });

  test('request starts are spaced by the minimum interval', async () => {
    const s = await answer(200)();
    const { provider, slept } = internal({ CRAWL_HTTP_MIN_INTERVAL_MS: '500' });
    await provider.fetch({ platform: 'amazon', url: s.url });
    await provider.fetch({ platform: 'amazon', url: s.url });
    assert.deepEqual(slept, [500]);
  });

  test('the daily budget counts retries, stops further requests and resets the next day', async () => {
    const s = await answer(500)();
    const { provider, limits, clock } = internal({ CRAWL_HTTP_DAILY_BUDGET: 'amazon:2' });
    await assert.rejects(provider.fetch({ platform: 'amazon', url: s.url }), failsWith('budget'));
    assert.equal(s.hits.length, 2);
    assert.deepEqual(limits.usage('amazon'), { used: 2, limit: 2 });
    clock.t += 24 * 3_600_000;
    assert.deepEqual(limits.usage('amazon'), { used: 0, limit: 2 });
  });

  test("the shopping worker's budget is asked before every request and can refuse it", async () => {
    const s = await answer(200)();
    const { BudgetExhaustedError } = await import('../../../src/worker/worker.budget');
    let left = 1;
    setCrawlRequestGate(async () => { if (left-- <= 0) throw new BudgetExhaustedError('2026-12-21', 1); });
    const { provider } = internal();
    await provider.fetch({ platform: 'amazon', url: s.url });
    await assert.rejects(provider.fetch({ platform: 'amazon', url: s.url }), (e: unknown) => failsWith('budget')(e) && (e as CrawlError).original instanceof BudgetExhaustedError);
    assert.equal(s.hits.length, 1);
  });
});

test('a server that closes the connection mid-answer is a temporary network error', async () => {
  const raw = net.createServer(c => { c.on('error', () => {}); c.once('data', () => c.destroy()); });
  await new Promise<void>(r => raw.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(raw.address() as net.AddressInfo).port}`;
    await assert.rejects(internal({ CRAWL_HTTP_MAX_RETRIES: '0' }).provider.fetch({ platform: 'amazon', url }), failsWith('network', { retryable: true }));
  } finally { raw.close(); }
});
