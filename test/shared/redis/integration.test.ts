/// <reference types="node" />
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadCrawlConfig } from '../../../src/shared/crawl/crawl.config';
import { createCrawlLimits } from '../../../src/shared/crawl/crawl.limits';
import { createCrawlMetrics } from '../../../src/shared/crawl/crawl.metrics';
import { createCrawlRouter } from '../../../src/shared/crawl/crawl.router';
import { CoordinationError, CrawlError } from '../../../src/shared/crawl/crawl.errors';
import type { CrawlProvider } from '../../../src/shared/crawl/crawl.types';
import { createInternalHttpProvider } from '../../../src/shared/crawl/internal-http.provider';
import { createScrapeDoProvider } from '../../../src/shared/crawl/scrapedo.provider';
import { closeSharedCrawl, toPipelineError } from '../../../src/shared/crawl/page-fetcher';
import { onceAcrossServers } from '../../../src/grocery/grocery-all';
import { shouldStop } from '../../../src/utils/stop-signal';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ScrapeDoCircuitOpenError } from '../../../src/shared/scrapedo/scrapedo.fetcher';
import { formatOverview } from '../../../src/shared/crawl/crawl-workers.cli';
import { FAST, LocalServer, localServer, PAGE } from '../crawl/helpers';
import { child, known, LocalRedis, localRedis, QUIET, sleep, until, worker } from './helpers';

let redis: LocalRedis;
let site: LocalServer;
/** Per platform (first part of the path): requests at once now and at most, and when each arrived */
const seen = new Map<string, { now: number; most: number; times: number[] }>();
before(async () => {
  redis = await localRedis();
  site = await localServer(async (q, r) => {
    const [, platform, what] = q.url!.split('/');
    const s = seen.get(platform) ?? { now: 0, most: 0, times: [] };
    seen.set(platform, s);
    s.times.push(performance.now());
    s.most = Math.max(s.most, ++s.now);
    await sleep(what === 'slow' ? 1000 : 60);
    s.now--;
    r.writeHead(what === '403' ? 403 : what === '429' ? 429 : what === '500' ? 502 : 200, { 'content-type': 'text/html' });
    r.end(PAGE);
  });
});
after(async () => { await site.close(); await redis.close(); });
beforeEach(async () => { seen.clear(); await redis.admin.flushall(); await known(redis.admin, 'amazon', 'noon', 'ounass'); });

const ON = () => ({ ...FAST, CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'true', REDIS_URL: redis.url, CRAWL_REDIS_KEY_PREFIX: 'test', CRAWL_PROVIDER: 'internal-http', CRAWL_FALLBACK: 'none', CRAWL_HTTP_MAX_RETRIES: '0' });

describe('separate processes', () => {
  test('three processes share limits per platform, and each ends by itself', async () => {
    const env = {
      ...ON(), SITE: site.url, CRAWL_HTTP_CONCURRENCY: '10', CRAWL_GLOBAL_CONCURRENCY: 'amazon:2,noon:3,ounass:10', CRAWL_GLOBAL_MIN_INTERVAL_MS: 'ounass:250',
      URLS: [...Array(6).fill('/amazon/x'), ...Array(6).fill('/noon/x'), ...Array(3).fill('/ounass/x')].join(' '),
    };
    const children = [child('fetch', env), child('fetch', env), child('fetch', env)];
    assert.deepEqual(await Promise.all(children.map(c => c.exit)), [0, 0, 0], children.map(c => c.out()).join());
    for (const c of children) assert.match(c.out(), new RegExp(`\\["ok"${',"ok"'.repeat(14)}\\]`));
    const [amazon, noon, ounass] = ['amazon', 'noon', 'ounass'].map(p => seen.get(p)!);
    assert.deepEqual([amazon.times.length, amazon.most, noon.times.length, noon.most, ounass.times.length], [18, 2, 18, 3, 9]);
    const gaps = ounass.times.slice(1).map((t, i) => t - ounass.times[i]);
    assert.ok(gaps.every(g => g > 200), gaps.map(Math.round).join());
    assert.deepEqual(await redis.admin.hvals('test:workers'), [], 'every process signed off');
  });

  test('two processes start the nightly job at the same time: one runs it, the other skips', async () => {
    const jobs = [child('job', ON()), child('job', ON())];
    await Promise.all(jobs.map(j => j.exit));
    assert.deepEqual(jobs.map(j => /\b(ran|skipped)\b/.exec(j.out())?.[1]).sort(), ['ran', 'skipped'], jobs.map(j => j.out()).join());
  });

  test('a grocery run is told to stop when its lock is lost', async () => {
    const env = { ...ON(), CRAWL_REDIS_LOCK_TTL_MS: '15000' };
    const stopFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'peppy-stop-')), 'stop');
    Object.assign(process.env, env);
    try {
      assert.equal(await onceAcrossServers('lulu', stopFile, async () => 'done'), 'done');
      assert.equal(shouldStop(stopFile), false);
      await onceAcrossServers('lulu', stopFile, async () => {
        await redis.admin.set('test:lock:grocery:lulu', 'newer|other-server', 'PX', 60_000);
        await until(() => shouldStop(stopFile));
        return null;
      });
      assert.equal(await onceAcrossServers('lulu', stopFile, async () => 'must not run'), null);
      assert.equal(await redis.admin.get('test:lock:grocery:lulu'), 'newer|other-server');
    } finally {
      await closeSharedCrawl();
      for (const k of Object.keys(env)) delete process.env[k];
      fs.rmSync(path.dirname(stopFile), { recursive: true, force: true });
    }
  });

  test('without Redis no page is requested, the reason is clear, and the process ends', async () => {
    const c = child('fetch', { ...ON(), REDIS_URL: 'redis://user:s3cret@127.0.0.1:1', SITE: site.url, URLS: '/amazon/x /amazon/x', CRAWL_REDIS_ACQUIRE_TIMEOUT_MS: '1000', CRAWL_FALLBACK: 'scrape-do' });
    await until(() => c.p.exitCode !== null, 45_000);
    assert.match(c.out(), /ScrapeDoCircuitOpenError: Redis cannot be used \([^)]+\), so the shared crawl limits cannot be checked: nothing is fetched/);
    assert.match(c.out(), /error=unavailable/);
    assert.doesNotMatch(c.out(), /s3cret|provider=scrape-do/);
    assert.equal(seen.size, 0);
  });
});

describe('providers behind the shared limits', () => {
  /** The real router and HTTP client; the other providers are scripted. */
  function setup(env: NodeJS.ProcessEnv = {}, limits: Parameters<typeof worker>[1] = {}, more: Parameters<typeof worker>[2] = {}) {
    const config = loadCrawlConfig({ ...FAST, CRAWL_HTTP_MAX_RETRIES: '0', ...env });
    const w = worker(redis.url, limits, more, 500);
    const own = createCrawlLimits(config, { global: w });
    const paid: string[] = [];
    let during = async () => {};
    const attempts: number[] = [];
    const scrapeDo = createScrapeDoProvider({
      client: { fetchHtml: async () => { throw new Error('not used'); } },
      pages: { fetch: async (url, o) => {
        for (let i = 0; i < 2; i++) { await o.beforeAttempt?.(); attempts.push(performance.now()); }
        paid.push(url); await during();
        return { html: PAGE, statusCode: 200, finalUrl: url, platform: 'amazon', rung: 'x', credits: 1, attempts: [], durationMs: 1 } as never;
      } },
    });
    const playwright: CrawlProvider = { name: 'playwright', async fetch(r) { await during(); if (r.signal?.aborted) throw new CrawlError({ category: 'cancelled', provider: 'playwright', message: 'x' }); return { status: 200, headers: {}, body: PAGE, finalUrl: r.url, provider: 'playwright', durationMs: 1, retries: 0 }; } };
    const http = createInternalHttpProvider({ config, limits: own });
    const router = createCrawlRouter({ config, limits: own, coordinator: w, logger: QUIET, metrics: createCrawlMetrics(), providers: { 'internal-http': http, 'scrape-do': scrapeDo, playwright } });
    const get = (path = '/amazon/x', signal?: AbortSignal) => router.fetch({ platform: 'amazon', url: site.url + path, signal, page: { kind: 'product' } });
    const categoryOf = (p: Promise<{ provider: string }>) => p.then(r => r.provider, e => (e as CrawlError).category);
    return { w, get, paid, attempts, categoryOf, during: (f: () => Promise<void>) => { during = f; }, close: async () => { await w.close(); await http.close(); } };
  }
  const inUse = async () => (await redis.admin.hvals('test:platform:amazon')).filter(v => v.includes('|')).length;

  for (const name of ['internal-http', 'scrape-do', 'playwright'] as const) {
    test(`${name} holds one global slot for the whole page`, async () => {
      const b = { CRAWL_BROWSER_ENABLED: 'true', CRAWL_HTTP_USER_AGENT: 'ExampleBot/1.0' };
      const s = setup({ CRAWL_PROVIDER: name, ...b });
      let during = -1;
      s.during(async () => { during = await inUse(); });
      const page = s.get('/amazon/slow');
      if (name === 'internal-http') { await sleep(400); during = await inUse(); }
      assert.equal((await page).provider, name);
      assert.deepEqual([during, await inUse()], [1, 0]);
      await s.close();
    });
  }

  test('refusals still have no fallback, pause every process, and give the slot back', async () => {
    for (const [path, category] of [['/amazon/403', 'blocked'], ['/amazon/429', 'rate_limited']]) {
      await redis.admin.flushall();
      await known(redis.admin, 'amazon');
      seen.clear();
      const env = { CRAWL_PROVIDER: 'internal-http', CRAWL_FALLBACK: 'scrape-do' };
      const [a, b] = [setup(env), setup(env)];
      assert.equal(await a.categoryOf(a.get(path)), category);
      await until(async () => !!await redis.admin.hget('test:platform:amazon', 'pausedUntil'));
      const e = await b.get('/amazon/x').then(() => null, x => x);
      assert.ok(toPipelineError(e) instanceof ScrapeDoCircuitOpenError, String(e));
      assert.deepEqual([seen.get('amazon')!.times.length, a.paid.length, b.paid.length, await inUse()], [1, 0, 0, 0]);
      await Promise.all([a.close(), b.close()]);
    }
  });

  test('an outage still falls back, in the same slot; a pause met by another process stops the fallback', async () => {
    const s = setup({ CRAWL_PROVIDER: 'internal-http', CRAWL_FALLBACK: 'scrape-do' }, { concurrency: 1 });
    assert.equal((await s.get('/amazon/500')).provider, 'scrape-do');
    const other = worker(redis.url);
    const down = s.get('/amazon/500');
    await until(() => seen.get('amazon')!.now === 1);
    other.pause('amazon', 60_000);
    assert.equal(await s.categoryOf(down), 'rate_limited');
    assert.equal(s.paid.length, 1);
    await Promise.all([s.close(), other.close()]);
  });

  test('Scrape.do as the main provider: every attempt is spaced, and pauses of our own client do not concern it', async () => {
    const s = setup({ CRAWL_GLOBAL_MIN_INTERVAL_MS: '300' }, { minIntervalMs: 300 });
    s.w.pause('amazon', 60_000);
    await s.get();
    assert.equal(s.attempts.length, 2);
    await redis.admin.hdel('test:platform:amazon', 'pausedUntil');
    await s.get();
    assert.ok(s.attempts[3] - s.attempts[2] > 270);
    await s.close();
  });

  test('a page whose lease is lost ends without a result, and the breaker does not blame the site', async () => {
    const s = setup({ CRAWL_PROVIDER: 'internal-http', CRAWL_FALLBACK: 'scrape-do', CRAWL_BREAKER_FAILURES: '1' }, { concurrency: 1 }, { leaseTtlMs: 600 });
    const page = s.get('/amazon/slow').then(() => null, e => e);
    await until(async () => await inUse() === 1);
    const field = Object.keys(await redis.admin.hgetall('test:platform:amazon')).find(k => k.startsWith('l:'))!;
    await redis.admin.hdel('test:platform:amazon', field);
    const e = await page;
    assert.deepEqual([e.name, e.reason, e.category, s.paid.length], ['CoordinationError', 'lease_lost', 'unavailable', 0]);
    assert.equal((await s.get()).provider, 'internal-http');
    await s.close();
  });

  test('without Redis Scrape.do is not asked either', async () => {
    const s = setup({});
    s.w.redis.disconnect();
    assert.equal(await s.categoryOf(s.get()), 'unavailable');
    assert.deepEqual([s.attempts, s.paid], [[], []]);
    await s.close();
  });

  test('Redis failing in the middle of a page does not count against the site', async () => {
    const s = setup({ CRAWL_PROVIDER: 'internal-http', CRAWL_FALLBACK: 'scrape-do', CRAWL_BREAKER_FAILURES: '1' });
    const { reserve } = s.w;
    s.w.reserve = async () => { throw new CoordinationError('redis', 'x'); };
    assert.equal(await s.categoryOf(s.get()), 'unavailable');
    s.w.reserve = reserve;
    assert.equal(await s.categoryOf(s.get()), 'internal-http');
    assert.deepEqual(s.paid, []);
    await s.close();
  });

  test('busy slots fail one page, not the platform', async () => {
    const s = setup({}, { concurrency: 1 }, { acquireTimeoutMs: 300 });
    const other = worker(redis.url, { concurrency: 1 });
    const slot = await other.acquire('amazon');
    const e = await s.get().then(() => null, x => x);
    assert.deepEqual([e.reason, toPipelineError(e) === e], ['busy', true]);
    await slot.release();
    await s.get();
    await Promise.all([s.close(), other.close()]);
  });
});

describe('settings', () => {
  test('off by default, whatever else is set; nothing connects', () => {
    assert.equal(loadCrawlConfig({}).distributed, null);
    assert.equal(loadCrawlConfig({ CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'false', REDIS_URL: 'nonsense', CRAWL_GLOBAL_CONCURRENCY: '3' }).distributed, null);
  });

  test('defaults and platform values', () => {
    const c = loadCrawlConfig({ CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'true', REDIS_URL: 'redis://localhost', CRAWL_GLOBAL_CONCURRENCY: '3,noon:5', CRAWL_PROVIDER: 'noon:internal-http', CRAWL_SERVER_ID: 's1' });
    assert.deepEqual({ ...c.distributed, redis: undefined }, { redis: undefined, keyPrefix: 'peppy:crawl', leaseTtlMs: 120000, lockTtlMs: 120000, acquireTimeoutMs: 120000, heartbeatMs: 10000, serverId: 's1' });
    assert.deepEqual([c.forPlatform('noon').global, c.forPlatform('amazon').global], [{ concurrency: 5, minIntervalMs: 1000 }, { concurrency: 3, minIntervalMs: 0 }]);
    assert.deepEqual([c.forPlatform('amazon').provider, c.browser], ['scrape-do', null]);
  });

  test('mistakes stop the start, without showing the password', () => {
    const on = { CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'true', REDIS_URL: 'redis://u:s3cret@localhost' };
    const cases: Array<[NodeJS.ProcessEnv, RegExp]> = [
      [{ REDIS_URL: '' }, /REDIS_URL is not set/],
      [{ REDIS_URL: 'https://u:s3cret@x' }, /REDIS_URL is not a complete/],
      [{ REDIS_URL: 'rediss://u:{{s3cret}}@x' }, /REDIS_URL is not a complete/],
      [{ REDIS_TLS_CERT: 'abc' }, /REDIS_TLS_CERT must be/],
      [{ CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'yes' }, /must be true or false/],
      [{ CRAWL_GLOBAL_CONCURRENCY: '0' }, /CRAWL_GLOBAL_CONCURRENCY must be a whole number from 1/],
      [{ CRAWL_GLOBAL_CONCURRENCY: 'amazn:1' }, /unknown platform "amazn"/],
      [{ CRAWL_GLOBAL_CONCURRENCY_AMAZON: '1' }, /CRAWL_GLOBAL_CONCURRENCY_AMAZON is not a setting: write CRAWL_GLOBAL_CONCURRENCY=/],
      [{ CRAWL_GLOBAL_MIN_INTERVAL_MS: '-1' }, /CRAWL_GLOBAL_MIN_INTERVAL_MS/],
      [{ CRAWL_REDIS_LEASE_TTL_MS: '100' }, /CRAWL_REDIS_LEASE_TTL_MS/],
      [{ CRAWL_REDIS_KEY_PREFIX: 'a b' }, /CRAWL_REDIS_KEY_PREFIX/],
      [{ CRAWL_REDIS_LEASE_TTL_MS: '15000', REDIS_TIMEOUT_MS: '5000' }, /REDIS_TIMEOUT_MS is too long/],
    ];
    for (const [env, message] of cases) {
      assert.throws(() => loadCrawlConfig({ ...on, ...env }), e => { assert.match((e as Error).message, message); assert.doesNotMatch((e as Error).message, /s3cret/); return true; });
    }
  });

  test('the overview is readable', () => {
    const text = formatOverview({
      workers: [{ workerId: 's1:7:ab', serverId: 's1', pid: 7, type: 'api', status: 'working', activeRequests: 1, active: { noon: { provider: 'scrape-do', requests: 1 } }, locks: ['grocery:lulu'], startedAt: 'x', lastHeartbeat: 'T' }],
      platforms: [{ platform: 'noon', slots: [{ owner: 's1:7:ab', expiresInMs: 90_000 }], waiting: 1, pausedForMs: 5000, startingForMs: 0 }],
    }, () => 2);
    assert.equal(text, ['1 worker(s)', '  api  server s1  pid 7  working  1 active  last heartbeat T  (s1:7:ab)', '      noon: 1 via scrape-do', '      locks: grocery:lulu', '',
      'Platforms (slots in use / limit in this .env)', '  noon: 1/2  1 process(es) waiting, paused for 5 s', '      s1:7:ab, expires in 90 s'].join('\n'));
  });
});
