/// <reference types="node" />
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';
import { parseRobots } from '../../../src/custom/core/robots';
import { loadCrawlConfig } from '../../../src/shared/crawl/crawl.config';
import { CrawlError } from '../../../src/shared/crawl/crawl.errors';
import { createCrawlMetrics } from '../../../src/shared/crawl/crawl.metrics';
import { assertAllowedUrl } from '../../../src/shared/crawl/crawl.policy';
import { createCrawlRouter } from '../../../src/shared/crawl/crawl.router';
import type { CrawlProvider } from '../../../src/shared/crawl/crawl.types';
import { internal, LocalServer, localServer, PAGE } from './helpers';

const servers: LocalServer[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(s => s.close())); });

type Reply = (res: http.ServerResponse, hit: number) => void;
const send = (status: number, body: string, headers: Record<string, string> = {}): Reply => r => { r.writeHead(status, headers); r.end(body); };
/** A shop with its own robots.txt; every other path answers from `pages`, or with PAGE. */
async function shop(robots: Reply, pages: Record<string, Reply> = {}): Promise<LocalServer> {
  let asked = 0;
  const s = await localServer((q, r, hit) => (q.url === '/robots.txt' ? robots(r, ++asked) : (pages[q.url!] ?? send(200, PAGE))(r, hit)));
  servers.push(s);
  return s;
}
const paths = (s: LocalServer) => s.hits.map(h => h.url);
const required = (env: NodeJS.ProcessEnv = {}) => internal({ CRAWL_ROBOTS: 'required', CRAWL_HTTP_MAX_RETRIES: '0', ...env });
const get = (c: ReturnType<typeof internal>, s: LocalServer, path: string, more = {}) => c.provider.fetch({ platform: 'amazon', url: s.url + path, ...more });
const refused = (category: string) => (e: unknown) => { assert.ok(e instanceof CrawlError, String(e)); assert.equal(e.category, category); return true; };

describe('robots.txt', () => {
  test('is required unless a platform is configured otherwise', () => {
    const c = loadCrawlConfig({ CRAWL_ROBOTS: 'noon:optional' });
    assert.deepEqual([c.forPlatform('amazon').robots, c.forPlatform('noon').robots], ['required', 'optional']);
  });

  test('is read once, before the first page; a disallowed page is never requested', async () => {
    const s = await shop(send(200, 'User-agent: *\nDisallow: /private\nAllow: /private/ok'));
    const c = required();
    await get(c, s, '/a');
    await get(c, s, '/private/ok');
    await assert.rejects(get(c, s, '/private/x'), refused('disallowed'));
    assert.deepEqual(paths(s), ['/robots.txt', '/a', '/private/ok']);
  });

  test('pages asked for at the same time share one download', async () => {
    const s = await shop(r => { setTimeout(() => r.end('User-agent: *\nDisallow:'), 20); });
    const c = required({ CRAWL_HTTP_CONCURRENCY: '1' });
    await Promise.all(['/a', '/b', '/c'].map(p => get(c, s, p)));
    assert.equal(paths(s).filter(p => p === '/robots.txt').length, 1);
  });

  test('is read again after it expires, and new rules apply', async () => {
    const s = await shop((r, asked) => { r.end(asked === 1 ? 'User-agent: *\nDisallow:' : 'User-agent: *\nDisallow: /'); });
    const c = required({ CRAWL_ROBOTS_TTL_MS: '60000' });
    await get(c, s, '/a');
    c.clock.t += 59_000;
    await get(c, s, '/a');
    c.clock.t += 2000;
    await assert.rejects(get(c, s, '/a'), refused('disallowed'));
  });

  for (const [what, reply] of [
    ['503', send(503, 'x')], ['403', send(403, 'x')], ['401', send(401, 'x')], ['429', send(429, 'x')],
    ['a web page instead of rules', send(200, '<html><title>Sorry</title></html>')],
    ['a file that is too large', send(200, '#'.repeat(600 * 1024))],
    ['a redirect to another domain', send(302, '', { location: 'http://localhost:9/robots.txt' })],
    ['a dropped connection', (r: http.ServerResponse) => { r.destroy(); }],
  ] as Array<[string, Reply]>) {
    test(`fails closed on ${what}; the answer is remembered only briefly`, async () => {
      const s = await shop(reply);
      const c = required({ CRAWL_ROBOTS_RETRY_MS: '60000' });
      await assert.rejects(get(c, s, '/a'), refused('policy_unknown'));
      await assert.rejects(get(c, s, '/a'), refused('policy_unknown'));
      assert.deepEqual(paths(s), ['/robots.txt']);
      c.clock.t += 3_700_000; // also past the pause a 429 causes
      await assert.rejects(get(c, s, '/a'));
      assert.deepEqual(paths(s), ['/robots.txt', '/robots.txt']);
    });
  }

  test('missing (404) or empty means no rules', async () => {
    for (const reply of [send(404, 'nope'), send(200, '')]) {
      const s = await shop(reply);
      assert.equal((await get(required(), s, '/a')).body, PAGE);
    }
  });

  test('optional: unreadable rules do not stop the platform, readable ones are obeyed', async () => {
    const down = await shop(send(503, 'x'));
    assert.equal((await get(required({ CRAWL_ROBOTS: 'optional' }), down, '/a')).body, PAGE);
    const strict = await shop(send(200, 'User-agent: *\nDisallow: /'));
    await assert.rejects(get(required({ CRAWL_ROBOTS: 'optional' }), strict, '/a'), refused('disallowed'));
  });

  test('its request counts in the daily budget; an empty budget is not mistaken for unreadable rules', async () => {
    const s = await shop(send(200, ''));
    const c = required({ CRAWL_HTTP_DAILY_BUDGET: '1' });
    await assert.rejects(get(c, s, '/a'), refused('budget'));
    assert.deepEqual([paths(s), c.limits.usage('amazon').used, c.limits.sent('amazon')], [['/robots.txt'], 1, 1]);
    c.clock.t += 24 * 3_600_000;
    await assert.rejects(get(c, s, '/a'), refused('budget')); // asked again (the failure was not remembered), then nothing is left
    assert.equal(paths(s).length, 2);
  });

  test('our own group applies when the file has one, the general group otherwise', () => {
    const text = 'User-agent: ExampleBot\nDisallow: /bots\n\nUser-agent: *\nDisallow: /all';
    assert.deepEqual(parseRobots(text, 'ExampleBot').disallow, ['/bots']);
    assert.deepEqual(parseRobots(text, 'OtherBot').disallow, ['/all']);
    assert.deepEqual(parseRobots(text).disallow, ['/all']);
    assert.deepEqual(parseRobots('User-agent: ExampleBot\nDisallow:\n\nUser-agent: *\nDisallow: /', 'examplebot'), { allow: [], disallow: [] });
  });
});

describe('allowed domains, paths and the switch', () => {
  const check = (env: NodeJS.ProcessEnv, platform: string, url: string) => {
    try { assertAllowedUrl(loadCrawlConfig(env), platform, new URL(url)); return 'ok'; } catch (e) { return (e as CrawlError).category; }
  };

  test("without settings a platform may only use its own shop's domain", () => {
    assert.equal(check({}, 'amazon', 'https://www.amazon.ae/dp/B0'), 'ok');
    for (const url of ['https://www.amazon.com/dp/B0', 'https://amazon.ae.evil.com/', 'https://www.noon.com/']) assert.equal(check({}, 'amazon', url), 'disallowed', url);
    assert.equal(check({}, 'noon', 'https://minutes.noon.com/'), 'disallowed');
    assert.equal(check({}, 'carrefour-now', 'https://www.carrefouruae.com/x'), 'ok');
    assert.equal(check({}, 'default', 'https://example.com/'), 'disallowed', 'an unknown shop needs an explicit domain');
  });

  test('explicit domains and paths', () => {
    const env = { CRAWL_ALLOWED_DOMAINS: 'default:example.com', CRAWL_ALLOWED_PATHS: 'amazon:/dp/|/*/dp/|/s?' };
    assert.equal(check(env, 'default', 'https://shop.example.com/x'), 'ok');
    assert.equal(check(env, 'default', 'https://badexample.com/x'), 'disallowed');
    for (const p of ['/dp/B0', '/Some-Name/dp/B0?th=1', '/s?k=tv']) assert.equal(check(env, 'amazon', `https://www.amazon.ae${p}`), 'ok', p);
    for (const p of ['/', '/gp/cart', '/sitemap', '/ap/signin']) assert.equal(check(env, 'amazon', `https://www.amazon.ae${p}`), 'disallowed', p);
  });

  test('a platform that is switched off sends nothing through any provider', async () => {
    let calls = 0;
    const provider = (name: 'internal-http' | 'scrape-do'): CrawlProvider => ({ name, fetch: async () => { calls++; throw new Error('sent'); } });
    for (const CRAWL_PROVIDER of ['scrape-do', 'internal-http']) {
      const config = loadCrawlConfig({ CRAWL_PROVIDER, CRAWL_ENABLED: 'amazon:false' });
      const router = createCrawlRouter({ config, metrics: createCrawlMetrics(), providers: { 'internal-http': provider('internal-http'), 'scrape-do': provider('scrape-do') } });
      await assert.rejects(router.fetch({ platform: 'amazon', url: 'https://www.amazon.ae/dp/B0' }), refused('disabled'));
    }
    assert.equal(calls, 0);
  });

  test('a disallowed page never reaches Scrape.do, not even while our client is resting', async () => {
    const s = await shop(send(200, 'User-agent: *\nDisallow: /private'), { '/slow': send(502, 'x') });
    const c = required({ CRAWL_PROVIDER: 'amazon:internal-http', CRAWL_BREAKER_FAILURES: '1' });
    const urls: string[] = [];
    const scrapeDo: CrawlProvider = { name: 'scrape-do', fetch: async r => { urls.push(new URL(r.url).pathname); return { status: 200, headers: {}, body: PAGE, finalUrl: r.url, provider: 'scrape-do', durationMs: 1, retries: 0 }; } };
    const metrics = createCrawlMetrics();
    const router = createCrawlRouter({ config: c.config, metrics, providers: { 'internal-http': c.provider, 'scrape-do': scrapeDo }, now: () => c.clock.t, logger: { warn() {} } });
    const go = (path: string) => router.fetch({ platform: 'amazon', url: s.url + path });
    await go('/slow'); // our client fails and rests, Scrape.do serves
    await assert.rejects(go('/private'), refused('disallowed'));
    assert.deepEqual(urls, ['/slow']);
    assert.equal(metrics.snapshot()['amazon/internal-http'].errors.disallowed, 1);
  });
});

describe('redirects', () => {
  test('every hop is checked: another domain, a disallowed path or a login page is not requested', async () => {
    const elsewhere = await shop(send(200, ''));
    const s = await shop(send(200, 'User-agent: *\nDisallow: /private'), {
      '/away': send(302, '', { location: elsewhere.url.replace('127.0.0.1', 'localhost') }),
      '/hidden': send(302, '', { location: '/private/x' }),
      '/account': send(302, '', { location: '/ap/signin?x=1' }),
      '/file': send(302, '', { location: 'ftp://127.0.0.1/x' }),
    });
    const c = required();
    await assert.rejects(get(c, s, '/away'), refused('disallowed'));
    await assert.rejects(get(c, s, '/hidden'), refused('disallowed'));
    await assert.rejects(get(c, s, '/account'), refused('auth'));
    await assert.rejects(get(c, s, '/file'), refused('client_error'));
    assert.deepEqual(paths(s), ['/robots.txt', '/away', '/hidden', '/account', '/file']);
    assert.equal(elsewhere.hits.length, 0);
  });

  test('every hop counts in the budget and is spaced; a loop ends', async () => {
    const s = await shop(send(200, ''), { '/a': send(302, '', { location: '/b' }), '/loop': send(302, '', { location: '/loop' }) });
    const c = internal({ CRAWL_HTTP_MIN_INTERVAL_MS: '500' });
    const r = await get(c, s, '/a');
    assert.deepEqual([r.finalUrl, r.tally?.requests, c.limits.sent('amazon'), c.slept], [`${s.url}/b`, 2, 2, [500]]);
    await assert.rejects(get(c, s, '/loop'), refused('client_error'));
    assert.equal(paths(s).filter(p => p === '/loop').length, 6);
  });

  test('a login header stays with its origin, and the answer to a POST is fetched with GET', async () => {
    const other = await shop(send(200, ''));
    const s = await shop(send(200, ''), { '/out': send(307, '', { location: `${other.url}/in` }), '/form': send(303, '', { location: '/done' }) });
    const c = internal();
    await get(c, s, '/out', { headers: { Cookie: 'session=1', Authorization: 'x', 'x-locale': 'ae' } });
    const { cookie, authorization, 'x-locale': locale } = other.hits[0].headers;
    assert.deepEqual([cookie, authorization, locale], [undefined, undefined, 'ae']);
    await get(c, s, '/form', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    const last = s.hits[s.hits.length - 1];
    assert.deepEqual([last.url, last.method, last.headers['content-type']], ['/done', 'GET', undefined]);
  });
});

describe('answers', () => {
  test("Amazon's own captcha page is a refusal although its title is ordinary", async () => {
    const captcha = '<html><title>Amazon.ae</title><form action="/errors/validateCaptcha"><p>Enter the characters you see below</p></form></html>';
    const s = await shop(send(200, ''), { '/dp/B0': send(200, captcha) });
    await assert.rejects(get(internal(), s, '/dp/B0', { page: { kind: 'product', isUsable: () => false } }), refused('blocked'));
    assert.equal(s.hits.length, 1);
  });

  test('text is read in the charset the server names', async () => {
    const s = await localServer((_q, r) => { r.writeHead(200, { 'content-type': 'text/html; charset=windows-1256' }); r.end(Buffer.from([0xd3, 0xda, 0xd1])); });
    servers.push(s);
    assert.equal((await get(internal(), s, '/')).body, 'سعر');
  });

  test('403, 429 and timeouts are counted per request, also when a retry succeeds', async () => {
    const s = await localServer((_q, r, hit) => { r.writeHead(hit === 1 ? 502 : hit === 2 ? 200 : 429); r.end(PAGE); });
    servers.push(s);
    const { tally, retries } = await get(internal(), s, '/');
    assert.deepEqual([retries, tally?.requests, tally?.http429, tally?.http403, tally?.timeouts], [1, 2, 0, 0, 0]);
    await assert.rejects(get(internal(), s, '/'), (e: unknown) => e instanceof CrawlError && e.tally?.requests === 1 && e.tally.http429 === 1);
  });
});
