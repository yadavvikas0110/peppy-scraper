/// <reference types="node" />
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import * as path from 'path';
import { loadCrawlConfig } from '../../../src/shared/crawl/crawl.config';
import { CrawlError } from '../../../src/shared/crawl/crawl.errors';
import { createBrowserPool } from '../../../src/shared/crawl/browser.pool';
import { BROWSER_PATH, browserSetup, BrowserSetup, ENV, isRunning, until } from './helpers';
import { LocalServer, localServer } from '../crawl/helpers';

const servers: LocalServer[] = [];
const setups: BrowserSetup[] = [];
afterEach(async () => {
  await Promise.all(setups.splice(0).map(s => s.close()));
  await Promise.all(servers.splice(0).map(s => s.close()));
});
const own = (env: NodeJS.ProcessEnv = {}, more: Parameters<typeof browserSetup>[1] = {}) => { const s = browserSetup(env, more); setups.push(s); return s; };
/** Remembers the process ids of each measurement */
const watched = (rss: () => number = () => 200) => { const pids: number[] = []; return { pids, memory: { residentMb: async (p: number[]) => { pids.splice(0, pids.length, ...p); return rss(); } } }; };
const categoryOf = (p: Promise<unknown>) => p.then(() => 'ok', e => (e instanceof CrawlError ? e.category : String(e)));

/** Answers /slow only when told to; everything else at once */
async function site() {
  const held: Array<() => void> = [];
  const s = await localServer((q, r) => {
    r.setHeader('content-type', 'text/html');
    if (q.url!.startsWith('/slow')) held.push(() => r.end('<p>slow</p>')); else r.end('<p>ok</p>');
  });
  servers.push(s);
  return Object.assign(s, { held, release: () => { for (const h of held.splice(0)) h(); } });
}

describe('limits', () => {
  test('a finished page is closed even while another one keeps its context open', async () => {
    const b = own({ CRAWL_BROWSER_MAX_PAGES: '2', CRAWL_BROWSER_CONCURRENCY: '2' });
    let finish = () => {};
    let started = () => {};
    const ready = new Promise<void>(r => { started = r; });
    const long = b.pool.withPage('amazon', undefined, () => new Promise<void>(r => { finish = r; started(); }));
    await ready;
    await b.pool.withPage('amazon', undefined, async () => { assert.deepEqual(b.open(), [1, 2]); });
    assert.deepEqual(b.open(), [1, 1]);
    finish();
    await long;
    assert.deepEqual(b.open(), [0, 0]);
  });

  test('one browser serves many pages; contexts, pages and navigations stay within their limits', async () => {
    const s = await site();
    const b = own({ CRAWL_BROWSER_CONCURRENCY: '10', CRAWL_HTTP_CONCURRENCY: '10', CRAWL_BROWSER_MAX_CONTEXTS: '3', CRAWL_BROWSER_MAX_NAVIGATIONS: '2' });
    const all = Promise.all(Array.from({ length: 6 }, (_, i) => b.get(`${s.url}/slow${i}`)));
    let peak = 0;
    for (let done = 0; done < 6;) {
      await until(() => s.held.length > 0);
      await new Promise(r => setTimeout(r, 60));
      const { pages, browsers } = b.pool.stats();
      peak = Math.max(peak, pages);
      assert.ok(pages <= 2 && browsers === 1 && s.held.length <= 2);
      done += s.held.length;
      s.release();
    }
    await all;
    const { launched, pagesServed, pages, contexts, waiting } = b.pool.stats();
    assert.deepEqual([peak, launched, pagesServed, pages, contexts, waiting], [2, 1, 6, 0, 0, 0]);
    assert.deepEqual(b.open(), [0, 0]);
  });

  test('a second browser starts only when the first is full, and never a third', async () => {
    const s = await site();
    const b = own({ CRAWL_BROWSER_CONCURRENCY: '10', CRAWL_HTTP_CONCURRENCY: '10', CRAWL_BROWSER_MAX_BROWSERS: '2', CRAWL_BROWSER_MAX_CONTEXTS: '1', CRAWL_BROWSER_MAX_NAVIGATIONS: '10' });
    const all = Promise.all(Array.from({ length: 4 }, (_, i) => b.get(`${s.url}/slow${i}`)));
    await until(() => s.held.length === 2);
    assert.deepEqual([b.pool.stats().browsers, b.pool.stats().pages, b.pool.stats().waiting], [2, 2, 2]);
    s.release();
    await until(() => s.held.length === 2);
    s.release();
    await all;
    assert.equal(b.pool.stats().launched, 2);
  });

  test('pages of one platform can share a context; other platforms never do', async () => {
    const s = await site();
    const b = own({ CRAWL_PROVIDER: 'playwright', CRAWL_HTTP_CONCURRENCY: '10', CRAWL_BROWSER_CONCURRENCY: '10', CRAWL_BROWSER_MAX_PAGES: '2', CRAWL_BROWSER_MAX_CONTEXTS: '5', CRAWL_BROWSER_MAX_NAVIGATIONS: '10' });
    const all = Promise.all(['amazon', 'amazon', 'amazon', 'noon'].map((platform, i) => b.provider.fetch({ platform, url: `${s.url}/slow${i}` })));
    await until(() => s.held.length === 4);
    assert.deepEqual([b.pool.stats().contexts, b.pool.stats().pages], [3, 4]);
    s.release();
    await all;
    assert.deepEqual([b.pool.stats().contexts, b.pool.stats().pages], [0, 0]);
    assert.deepEqual(b.open(), [0, 0]);
  });

  test('a platform keeps to its own concurrency; a full queue ends in an error, not in waiting forever', async () => {
    const s = await site();
    const b = own({ CRAWL_BROWSER_CONCURRENCY: 'amazon:1' });
    const both = Promise.all([b.get(`${s.url}/slow1`), b.get(`${s.url}/slow2`)]);
    await until(() => s.held.length === 1);
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual([s.held.length, b.pool.stats().pages], [1, 1]);
    s.release();
    await until(() => s.held.length === 1);
    s.release();
    await both;
    const full = own({ CRAWL_BROWSER_CONCURRENCY: '2', CRAWL_BROWSER_MAX_NAVIGATIONS: '1', CRAWL_BROWSER_QUEUE_MS: '1000' });
    const first = full.get(`${s.url}/slow3`);
    await until(() => s.held.length === 1);
    assert.equal(await categoryOf(full.get(`${s.url}/slow4`)), 'unavailable');
    s.release();
    await first;
    assert.equal(full.pool.stats().waiting, 0);
  });
});

describe('the life of a browser', () => {
  test('its command line and environment: sandboxed, no network, none of our secrets; our signals stay ours', async () => {
    process.env.TEST_DB_PASSWORD = 'secret-value';
    try {
      const s = await site();
      const b = own();
      await b.get(`${s.url}/`);
      const [o] = b.launches;
      assert.deepEqual([o.headless, o.chromiumSandbox, o.handleSIGINT, o.handleSIGTERM, o.handleSIGHUP], [true, true, false, false, false]);
      assert.ok(o.args!.includes('--host-resolver-rules=MAP * ~NOTFOUND'));
      assert.ok(!JSON.stringify(o.env).includes('secret-value') && !('MONGODB_URI' in o.env!));
    } finally { delete process.env.TEST_DB_PASSWORD; }
  });

  test('idle: closed after its time, and started again when needed', async () => {
    const s = await site();
    const w = watched();
    const b = own({ CRAWL_BROWSER_IDLE_MS: '1000' }, w);
    await b.get(`${s.url}/1`);
    const [pid] = w.pids;
    assert.ok(isRunning(pid));
    await until(() => b.pool.stats().browsers === 0);
    await until(() => !isRunning(pid));
    await b.get(`${s.url}/2`);
    assert.deepEqual([b.pool.stats().launched, b.pool.stats().crashed], [2, 0]);
    assert.ok(b.lines.some(l => /^\[crawl\] browser=1 event=closed reason=idle pages=1 rssMb=200$/.test(l)), b.lines.join('\n'));
  });

  test('replaced after its number of pages, once the last one is done', async () => {
    const s = await site();
    const b = own({ CRAWL_BROWSER_MAX_USES: '2' });
    for (let i = 0; i < 5; i++) await b.get(`${s.url}/${i}`);
    const { launched, replaced, browsers, crashed } = b.pool.stats();
    assert.deepEqual([launched, replaced, browsers, crashed], [3, 2, 1, 0]);
  });

  test('replaced when it uses too much memory; ended at once when far too much', async () => {
    const s = await site();
    let rss = 200;
    const b = own({ CRAWL_BROWSER_MAX_MEMORY_MB: '500', CRAWL_BROWSER_CONCURRENCY: '2' }, watched(() => rss));
    const page = b.get(`${s.url}/slow1`);
    await until(() => s.held.length === 1);
    rss = 600;
    await b.pool.measure();
    assert.equal(b.pool.stats().browsers, 1, 'the page at work may finish');
    s.release();
    await page;
    await until(() => b.pool.stats().browsers === 0);
    rss = 200;
    const runaway = categoryOf(b.get(`${s.url}/slow2`));
    await until(() => s.held.length === 1);
    rss = 800;
    await b.pool.measure();
    assert.equal(await runaway, 'unavailable');
    rss = 200;
    assert.ok(await b.get(`${s.url}/3`));
    assert.deepEqual([b.pool.stats().replaced, b.pool.stats().peakRssMb], [2, 800]);
  });

  test('too little memory on the server: no page is opened, and an idle browser gives its memory back', async () => {
    const s = await site();
    let free = 4000;
    const b = own({ CRAWL_BROWSER_MIN_FREE_MB: '1000' }, { memory: { availableMb: () => free } });
    await b.get(`${s.url}/1`);
    free = 900;
    const e = await b.get(`${s.url}/2`).catch(x => x);
    assert.ok(e instanceof CrawlError && e.category === 'unavailable' && /900 MB available, 1000 MB/.test(e.message));
    await until(() => b.pool.stats().browsers === 0);
    assert.equal(s.hits.length, 1);
    free = 4000;
    await b.get(`${s.url}/3`);
  });

  test('real memory is measured', async () => {
    const s = await site();
    const b = own();
    await b.get(`${s.url}/1`);
    await b.pool.measure();
    const { rssMb } = b.pool.stats();
    assert.ok(rssMb! > 50 && rssMb! < 1500, String(rssMb));
  });
});

describe('when it goes wrong', () => {
  test('a crashed browser: the page fails, its retry gets a new browser, nothing stays behind', async () => {
    const s = await site();
    const w = watched();
    const b = own({ CRAWL_BROWSER_MAX_RETRIES: '1' }, w);
    const page = b.get(`${s.url}/slow`);
    await until(() => s.held.length === 1);
    process.kill(w.pids[0], 'SIGKILL');
    await until(() => s.held.length === 2);
    s.release();
    assert.equal((await page).retries, 1);
    const { crashed, launched, browsers, pages, contexts } = b.pool.stats();
    assert.deepEqual([crashed, launched, browsers, pages, contexts], [1, 2, 1, 0, 0]);
    assert.ok(b.lines.some(l => l.includes('event=crashed')));
  });

  test('a crashed page process: only that page fails', async () => {
    const s = await site();
    const b = own();
    const page = b.pool.withPage('amazon', undefined, async ({ page: p }) => {
      const crashed = new Promise<void>(r => { p.on('crash', () => r()); });
      p.goto('chrome://crash').catch(() => {});
      await crashed;
      return 'crashed';
    });
    assert.equal(await page, 'crashed');
    assert.ok(await b.get(`${s.url}/ok`));
    assert.deepEqual([b.pool.stats().launched, b.pool.stats().pages], [1, 0]);
  });

  test('a browser that cannot start says why, and takes no place', async () => {
    const { browser, userAgent } = loadCrawlConfig(ENV);
    for (const [message, category] of [["Executable doesn't exist at /x", 'config'], ['error while loading shared libraries: libnss3.so', 'config'], ['spawn ENOMEM', 'unavailable']]) {
      const pool = createBrowserPool({ limits: browser!, userAgent, logger: { log() {}, warn() {} }, launch: async () => { throw new Error(message); } });
      for (let i = 0; i < 3; i++) assert.equal(await categoryOf(pool.withPage('amazon', undefined, async () => 'x')), category);
      assert.deepEqual([pool.stats().browsers, pool.stats().pages], [0, 0]);
    }
  });

  test('an error in the work gives page and context back', async () => {
    const b = own();
    for (let i = 0; i < 4; i++) assert.equal(await categoryOf(b.pool.withPage('amazon', undefined, async () => { throw new Error('x'); })), 'unavailable');
    assert.deepEqual([b.pool.stats().contexts, b.pool.stats().pages, b.pool.stats().launched], [0, 0, 1]);
    assert.deepEqual(b.open(), [0, 0]);
  });
});

describe('shutdown', () => {
  test('the page at work may finish, waiting ones are refused, and no process stays', async () => {
    const s = await site();
    const w = watched();
    const b = own({ CRAWL_BROWSER_CONCURRENCY: '5', CRAWL_BROWSER_MAX_NAVIGATIONS: '1' }, w);
    const working = categoryOf(b.get(`${s.url}/slow1`));
    await until(() => s.held.length === 1);
    const waiting = categoryOf(b.get(`${s.url}/slow2`));
    await until(() => b.pool.stats().waiting === 1);
    const closed = b.provider.close(5000);
    assert.equal(await waiting, 'cancelled');
    s.release();
    assert.equal(await working, 'ok');
    await closed;
    await until(() => !w.pids.some(isRunning));
    assert.equal(await categoryOf(b.get(`${s.url}/3`)), 'cancelled');
  });

  test('a page that does not finish in time is ended', async () => {
    const s = await site();
    const b = own();
    const stuck = categoryOf(b.get(`${s.url}/slow`));
    await until(() => s.held.length === 1);
    await b.provider.close(200);
    assert.equal(await stuck, 'unavailable');
    assert.equal(b.pool.stats().browsers, 0);
  });

  test('when our process exits or is killed, its browser goes too', async t => {
    const root = path.join(__dirname, '..', '..', '..');
    for (const how of ['exit', 'SIGKILL'] as const) {
      const child = spawn(process.execPath, ['--require', 'ts-node/register', path.join(__dirname, 'child.ts')], { cwd: root, env: { ...process.env, HOW: how } });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { out += d; });
      await until(() => /pid=\d+/.test(out) || child.exitCode !== null, 30_000);
      const pid = Number(/pid=(\d+)/.exec(out)?.[1]);
      assert.ok(pid, out);
      if (how === 'SIGKILL') child.kill('SIGKILL');
      try {
        await until(() => !isRunning(pid));
      } catch (e) {
        process.kill(pid, 'SIGKILL');
        // A full Chrome (unlike the headless build used on servers) outlives a parent that was killed: see docs/PLAYWRIGHT_PROVIDER.md.
        if (how === 'exit' || !BROWSER_PATH) throw e;
        t.diagnostic('the installed Chrome outlived its killed parent, as documented');
      }
    }
  });
});
