/// <reference types="node" />
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readCoordination } from '../../../src/shared/crawl/crawl.coordination';
import { CoordinationError, CrawlError } from '../../../src/shared/crawl/crawl.errors';
import { cable, child, known, LocalRedis, localRedis, sleep, until, worker } from './helpers';

let redis: LocalRedis;
const open: Array<{ close(): Promise<unknown> }> = [];
const start = (...args: Parameters<typeof worker> extends [string, ...infer R] ? R : never) => { const w = worker(redis.url, ...args); open.push(w); return w; };
const at = (url: string, ...args: Parameters<typeof worker> extends [string, ...infer R] ? R : never) => { const w = worker(url, ...args); open.push(w); return w; };
const reasonOf = (p: Promise<unknown>) => p.then(() => 'ok', e => (e instanceof CoordinationError ? e.reason : e instanceof CrawlError ? e.category : String(e)));
const slots = async (platform = 'amazon') => Object.keys(await redis.admin.hgetall(`test:platform:${platform}`)).filter(k => k.startsWith('l:')).length;
const waiting = async (platform = 'amazon') => Object.keys(await redis.admin.hgetall(`test:platform:${platform}`)).filter(k => k.startsWith('w:')).length;

before(async () => { redis = await localRedis(); });
after(() => redis.close());
beforeEach(async () => { await redis.admin.flushall(); await known(redis.admin, 'amazon', 'noon'); });
afterEach(async () => { await Promise.all(open.splice(0).map(o => o.close())); });

describe('slots', () => {
  test('two clients share one limit, platforms do not share', async () => {
    const [a, b] = [start(), start()];
    const first = await a.acquire('amazon');
    const second = await b.acquire('amazon');
    let third = false;
    const later = b.acquire('amazon').then(s => { third = true; return s; });
    await (await a.acquire('noon')).release();
    await sleep(600);
    assert.deepEqual([third, await slots()], [false, 2]);
    await first.release();
    const s = await later;
    assert.equal(await slots(), 2);
    await Promise.all([second.release(), s.release()]);
    assert.deepEqual([await slots(), await waiting()], [0, 0]);
  });

  test('never more than the limit with many clients at once, and everybody gets a turn', async () => {
    const clients = Array.from({ length: 5 }, () => start({ concurrency: 3 }, { acquireTimeoutMs: 20_000 }));
    let now = 0;
    let most = 0;
    const turns = clients.map(() => 0);
    const work = clients.flatMap((c, i) => Array.from({ length: 8 }, async () => {
      const slot = await c.acquire('amazon');
      most = Math.max(most, ++now);
      turns[i]++;
      await sleep(10 + Math.random() * 20);
      now--;
      await slot.release();
    }));
    await Promise.all(work);
    assert.deepEqual([most, turns], [3, [8, 8, 8, 8, 8]]);
  });

  test('a client that always wants more does not starve another', async () => {
    const [greedy, other] = [start({ concurrency: 1 }), start({ concurrency: 1 })];
    let stop = false;
    let rounds = 0;
    // Takes the slot again the moment it gives it back, so it is hardly ever free when somebody else asks
    const loop = (async () => { while (!stop) { const s = await greedy.acquire('amazon'); rounds++; await sleep(20); await s.release(); } })();
    await sleep(200);
    for (let i = 0; i < 3; i++) {
      await until(() => rounds > 0);
      const before = rounds;
      await (await other.acquire('amazon')).release();
      assert.ok(rounds - before <= 2, `${rounds - before} turns before the other one`);
    }
    stop = true;
    await loop;
  });

  test('a lease is renewed while the work goes on, and nobody else gets the slot', async () => {
    const [a, b] = [start({ concurrency: 1 }, { leaseTtlMs: 700 }), start({ concurrency: 1 }, { leaseTtlMs: 700, acquireTimeoutMs: 1800 })];
    const slot = await a.acquire('amazon');
    assert.equal(await reasonOf(b.acquire('amazon')), 'busy');
    assert.equal(slot.lost, false);
    await slot.release();
    assert.equal(await waiting(), 0);
  });

  test('releasing twice, or after losing the lease, never touches the slot of another process', async () => {
    const [a, b] = [start({ concurrency: 1 }), start({ concurrency: 1 })];
    const old = await a.acquire('amazon');
    await redis.admin.hdel('test:platform:amazon', ...Object.keys(await redis.admin.hgetall('test:platform:amazon')).filter(k => k.startsWith('l:')));
    const newer = await b.acquire('amazon');
    await until(() => old.lost);
    assert.match(a.lines.join(), /coordination=lease_lost platform=amazon reason="somebody else holds it"/);
    await old.release();
    await old.release();
    assert.equal(await slots(), 1);
    assert.equal(newer.lost, false);
    await newer.release();
  });

  test('cancelling while waiting ends at once and leaves nothing behind', async () => {
    const [a, b] = [start({ concurrency: 1 }), start({ concurrency: 1 })];
    const slot = await a.acquire('amazon');
    const stop = new AbortController();
    const waits = [b.acquire('amazon', stop.signal), b.acquire('amazon', stop.signal)].map(reasonOf);
    await until(async () => await waiting() === 1); // only one of them asks Redis
    const t = Date.now();
    stop.abort();
    assert.deepEqual(await Promise.all(waits), ['cancelled', 'cancelled']);
    assert.ok(Date.now() - t < 200);
    await until(async () => await waiting() === 0);
    await slot.release();
    await (await b.acquire('amazon')).release();
  });

  test('waiting asks Redis about once a second, however many requests wait', async () => {
    const [a, b] = [start({ concurrency: 1 }, { leaseTtlMs: 20_000, heartbeatMs: 60_000 }), start({ concurrency: 1 }, { leaseTtlMs: 20_000, heartbeatMs: 60_000 })];
    const slot = await a.acquire('amazon');
    const stop = new AbortController();
    const waits = Array.from({ length: 50 }, () => reasonOf(b.acquire('amazon', stop.signal)));
    await sleep(1500);
    const count = async () => Number(/cmdstat_evalsha:calls=(\d+)/.exec(await redis.admin.info('commandstats'))?.[1]);
    const from = await count();
    await sleep(3000);
    const calls = await count() - from;
    assert.ok(calls >= 2 && calls <= 5, `${calls} calls in 3 s`);
    stop.abort();
    await Promise.all(waits);
    await slot.release();
  });
});

describe('crashes and lost data', () => {
  test('a killed process gives its slot and its lock back when they expire, not before', async () => {
    const c = child('hold', { REDIS_URL: redis.url });
    await until(() => /holding/.test(c.out()) || c.p.exitCode !== null, 20_000);
    assert.match(c.out(), /holding/);
    const b = start({ concurrency: 1 });
    assert.equal(await b.lock('grocery', ['lulu']), null);
    await sleep(1600); // longer than the lease: it is being renewed
    assert.deepEqual([await slots(), await b.lock('grocery', ['lulu'])], [1, null]);
    c.p.kill('SIGKILL');
    await c.exit;
    const t = Date.now();
    const slot = await b.acquire('amazon');
    const waited = Date.now() - t;
    assert.ok(waited > 500 && waited < 3000, `${waited} ms`);
    let lock = null;
    await until(async () => (lock = await b.lock('grocery', ['lulu'])) !== null);
    await (lock! as { release(): Promise<void> }).release();
    await slot.release();
  });

  test('Redis loses its data: no new slot until old leases must have ended; a running one is kept', async () => {
    const [a, b] = [start(), start()];
    const slot = await a.acquire('amazon');
    await redis.admin.flushall();
    const t = Date.now();
    const next = await b.acquire('amazon');
    const waited = Date.now() - t;
    assert.ok(waited >= 1400, `only ${waited} ms`);
    assert.deepEqual([slot.lost, await slots()], [false, 2]);
    assert.match(b.lines.join(), /platform=amazon coordination=starting wait=2s/);
    await Promise.all([slot.release(), next.release()]);
  });

  test('with eviction, a platform is forgotten as a whole, never only its leases', async () => {
    const a = start();
    const slot = await a.acquire('amazon');
    await a.reserve('amazon');
    a.pause('amazon', 5000);
    await sleep(50);
    assert.deepEqual((await redis.admin.keys('test:*')).sort(), ['test:platform:amazon', 'test:platform:noon', 'test:workers']);
    await slot.release();
  });

  test('connection lost: work stops before the lease ends, nothing new starts, and it recovers', async () => {
    const wire = await cable(redis.port);
    open.push(wire);
    const a = at(wire.url, { concurrency: 1 }, {}, 600);
    const slot = await a.acquire('amazon');
    const t = Date.now();
    wire.cut();
    const b = start({ concurrency: 1 });
    const other = b.acquire('amazon').then(s => { assert.equal(slot.lost, true, 'the first one was told to stop before'); return s; });
    assert.equal(await reasonOf(a.acquire('noon')), 'redis');
    assert.equal(await reasonOf(a.reserve('noon')), 'redis');
    assert.equal(await reasonOf(a.lock('grocery', ['lulu'])), 'redis');
    await until(() => slot.lost);
    assert.ok(Date.now() - t < 1500);
    await (await other).release();
    assert.match(a.lines.join('\n'), /coordination=failing reason="[^"]+" action="no new requests until Redis answers"/);
    wire.mend();
    await until(async () => await reasonOf(a.acquire('noon').then(s => s.release())) === 'ok');
    assert.match(a.lines.join('\n'), /coordination=restored after=\d+s/);
  });

  test('a short interruption is waited out', async () => {
    const wire = await cable(redis.port);
    open.push(wire);
    const a = at(wire.url);
    await (await a.acquire('amazon')).release();
    wire.cut();
    const slot = a.acquire('amazon');
    await sleep(300);
    wire.mend();
    await (await slot).release();
  });

  test('Redis restarts empty: clients reconnect, load their scripts again and stay within the limit', async () => {
    const own = await localRedis();
    try {
      await known(own.admin, 'amazon');
      const [a, b] = [at(own.url, { concurrency: 1 }, { leaseTtlMs: 3000, lockTtlMs: 3000 }, 5000), at(own.url, { concurrency: 1 }, { leaseTtlMs: 3000, lockTtlMs: 3000, acquireTimeoutMs: 1000 }, 5000)];
      const slot = await a.acquire('amazon');
      const lock = await a.lock('grocery', ['lulu']);
      await own.stop();
      await own.start();
      assert.equal(await reasonOf(b.acquire('amazon')), 'busy');
      assert.deepEqual([slot.lost, lock!.lost], [false, false]);
      assert.equal(await b.lock('grocery', ['lulu']), null);
      await Promise.all([slot.release(), lock!.release()]);
      await (await b.acquire('amazon')).release();
      await Promise.all(open.splice(0).map(o => o.close()));
    } finally { await own.close(); }
  });

  test('a login Redis refuses is reported without the password', async () => {
    const own = await localRedis('right-one');
    try {
      const a = at(own.url.replace('right-one', 's3cret-wrong'), {}, {}, 300);
      const e = await a.acquire('amazon').then(() => null, x => x as Error);
      assert.match(e!.message, /Redis cannot be used \((WRONGPASS|NOAUTH)\)/);
      assert.doesNotMatch(e!.message + a.lines.join(), /s3cret|right-one/);
      await Promise.all(open.splice(0).map(o => o.close()));
    } finally { await own.close(); }
  });
});

describe('request rate', () => {
  test('all processes together keep the distance; platforms and slots are independent of it', async () => {
    const clients = Array.from({ length: 4 }, () => start({ concurrency: 10, minIntervalMs: 200 }));
    const times: number[] = [];
    await Promise.all(clients.flatMap(c => [1, 2].map(async () => { await c.reserve('amazon'); times.push(performance.now()); })));
    times.sort((x, y) => x - y);
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    assert.ok(gaps.every(g => g > 170), gaps.map(Math.round).join()); // measured here, after the network and a timer
    assert.ok(times[7] - times[0] >= 1370, String(times[7] - times[0]));
    const t = performance.now();
    await clients[0].reserve('noon');
    assert.ok(performance.now() - t < 100);
  });

  test('cancelling while waiting; a pause by one process holds for all', async () => {
    const [a, b] = [start({ minIntervalMs: 3000 }), start({ minIntervalMs: 3000 })];
    await a.reserve('amazon');
    const stop = new AbortController();
    const wait = reasonOf(b.reserve('amazon', stop.signal));
    await sleep(100);
    stop.abort();
    assert.equal(await wait, 'cancelled');
    a.pause('noon', 60_000);
    await sleep(50);
    const ms = await b.reserve('noon');
    assert.ok(ms > 59_000 && ms <= 60_000);
    a.pause('noon', 1000);
    await sleep(50);
    assert.ok(await b.reserve('noon') > 58_000, 'a shorter pause does not shorten it');
  });

  test('after a loss of data the first request keeps its distance too', async () => {
    const a = start({ minIntervalMs: 400 });
    await redis.admin.flushall();
    const t = Date.now();
    await a.reserve('amazon');
    assert.ok(Date.now() - t >= 390);
  });
});

describe('locks', () => {
  test('one run per job and platform; other jobs, platforms and requests go on', async () => {
    const [a, b] = [start(), start()];
    const lock = await a.lock('shopping-bulk', ['amazon', 'noon']);
    assert.equal(await b.lock('shopping-bulk', ['noon', 'ounass']), null);
    assert.equal(await redis.admin.exists('test:lock:shopping-bulk:ounass'), 0, 'all or nothing');
    const free = await Promise.all([b.lock('shopping-bulk', ['ounass']), b.lock('grocery', ['noon']), b.lock('shopping-bulk', ['noon.shard-1-of-2'])]);
    assert.ok(free.every(Boolean));
    await (await b.acquire('amazon')).release();
    await lock!.release();
    const again = await b.lock('shopping-bulk', ['noon', 'amazon']);
    await lock!.release(); // the old owner once more
    assert.equal(await a.lock('shopping-bulk', ['amazon']), null);
    await Promise.all([again, ...free].map(l => l!.release()));
    assert.deepEqual(await redis.admin.keys('test:lock:*'), []);
  });

  test('renewed while held; a lock taken over by someone else is lost and not released', async () => {
    const a = start({}, { lockTtlMs: 600 });
    const lock = await a.lock('grocery', ['lulu']);
    await sleep(900);
    assert.equal(await start().lock('grocery', ['lulu']), null);
    await redis.admin.set('test:lock:grocery:lulu', 'newer|someone', 'PX', 60_000);
    await until(() => lock!.lost);
    assert.equal(lock!.signal.aborted, true);
    await lock!.release();
    assert.equal(await redis.admin.get('test:lock:grocery:lulu'), 'newer|someone');
    // Also when the old owner has not noticed yet
    const second = await a.lock('grocery', ['kibsons']);
    await redis.admin.set('test:lock:grocery:kibsons', 'newer|someone', 'PX', 60_000);
    assert.equal(second!.lost, false);
    await second!.release();
    assert.equal(await redis.admin.get('test:lock:grocery:kibsons'), 'newer|someone');
  });

  test('ten processes start the same job at once: one runs it', async () => {
    const got = await Promise.all(Array.from({ length: 10 }, () => start().lock('nightly-pipeline', ['all'])));
    assert.equal(got.filter(Boolean).length, 1);
  });
});

describe('workers', () => {
  const list = () => readCoordination(redis.admin, 'test', ['amazon', 'noon'], 300);

  test('listed with what they do; gone after closing, and after silence', async () => {
    process.env.TEST_SECRET = 'do-not-show';
    const [a, b] = [start(), start({}, { serverId: 'server-2' })];
    const slot = await a.acquire('amazon');
    slot.using('internal-http');
    const lock = await a.lock('grocery', ['lulu']);
    await until(async () => (await list()).workers.some(w => w.activeRequests === 1 && w.locks.length === 1));
    const o = await list();
    const w = o.workers.find(x => x.workerId === a.workerId)!;
    assert.deepEqual([w.serverId, w.pid, w.type, w.status, w.active, w.locks], ['server-1', process.pid, 'test', 'working', { amazon: { provider: 'internal-http', requests: 1 } }, ['grocery:lulu']]);
    assert.ok(Math.abs(Date.parse(w.lastHeartbeat) - Date.now()) < 2000);
    assert.equal(o.workers.find(x => x.workerId === b.workerId)!.status, 'idle');
    assert.deepEqual(o.platforms.map(p => [p.platform, p.slots.map(s => s.owner)]), [['amazon', [a.workerId]], ['noon', []]]);
    assert.doesNotMatch(JSON.stringify(o), /do-not-show|redis:\/\//);
    await Promise.all([slot.release(), lock!.release()]);
    await a.close();
    assert.deepEqual((await list()).workers.map(x => x.workerId), [b.workerId]);
    const c = start();
    await until(async () => (await list()).workers.length === 2);
    b.redis.disconnect(); // falls silent without saying goodbye, while another one goes on
    await until(async () => (await list()).workers.map(x => x.workerId).join() === c.workerId, 3000);
  });

  test('keys do not grow: one per platform, one for the workers, all of them expire', async () => {
    const clients = [start({ concurrency: 5 }), start({ concurrency: 5 })];
    for (let i = 0; i < 10; i++) {
      await Promise.all(clients.flatMap(c => [1, 2, 3].map(async () => { const s = await c.acquire('amazon'); await c.reserve('amazon'); await s.release(); })));
      await (await clients[0].lock('grocery', ['lulu']))!.release();
    }
    await until(async () => await waiting() === 0);
    const keys = (await redis.admin.keys('*')).sort();
    assert.deepEqual(keys, ['test:platform:amazon', 'test:platform:noon', 'test:workers']);
    assert.ok(await redis.admin.pttl('test:platform:amazon') > 0 && await redis.admin.pttl('test:workers') > 0);
    assert.ok((await redis.admin.hlen('test:platform:amazon')) <= 4, JSON.stringify(await redis.admin.hgetall('test:platform:amazon')));
  });
});
