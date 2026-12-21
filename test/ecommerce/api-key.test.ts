/// <reference types="node" />
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import WebSocket from 'ws';
import { apiKeyMode, apiListenHost } from '../../src/utils/api-key';

// ─── Mode decision ───────────────────────────────────────────────────────────

describe('scraper API key mode', () => {
  const OPT_OUT = { SCRAPER_ALLOW_UNAUTHENTICATED: 'true' };

  test('a configured key is always enforced, even with the opt-out set', () => {
    assert.equal(apiKeyMode({ SCRAPER_API_KEY: 'k' }), 'enforced');
    assert.equal(apiKeyMode({ SCRAPER_API_KEY: 'k', NODE_ENV: 'development', ...OPT_OUT }), 'enforced');
  });

  test('a missing or blank key blocks by default', () => {
    assert.equal(apiKeyMode({}), 'blocked');
    assert.equal(apiKeyMode({ SCRAPER_API_KEY: '   ' }), 'blocked');
    assert.equal(apiKeyMode({ NODE_ENV: 'development' }), 'blocked');
  });

  test('the opt-out works only with NODE_ENV=development', () => {
    assert.equal(apiKeyMode({ NODE_ENV: 'development', ...OPT_OUT }), 'open');
    for (const NODE_ENV of ['production', 'staging', 'test', 'Development', '', undefined]) {
      assert.equal(apiKeyMode({ NODE_ENV, ...OPT_OUT }), 'blocked', `NODE_ENV=${NODE_ENV}`);
    }
    for (const value of ['1', 'yes', 'false', '']) {
      assert.equal(apiKeyMode({ NODE_ENV: 'development', SCRAPER_ALLOW_UNAUTHENTICATED: value }), 'blocked', value);
    }
  });

  test('only the opt-out restricts the listener to loopback', () => {
    assert.equal(apiListenHost({ NODE_ENV: 'development', ...OPT_OUT }), '127.0.0.1');
    assert.equal(apiListenHost({ SCRAPER_API_KEY: 'k' }), undefined);
    assert.equal(apiListenHost({}), undefined);
  });
});

// ─── The real service (src/index.ts) ─────────────────────────────────────────
// Started as a child process in an empty directory: no .env, no saved 24/7 loop state to resume, no database,
// and no connection beyond this machine (test/db-guard.ts + test/offline-guard.ts).

const ROOT = path.join(__dirname, '..', '..');
const KEY = 'test-key-5f1c0a';
const WRONG = 'wrong-key-77aa01';

interface Service { url: string; port: number; output: () => string; stop: () => Promise<void> }

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen(0, () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

async function startService(env: NodeJS.ProcessEnv): Promise<Service> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'scraper-auth-'));
  const port = await freePort();
  // SCRAPER_API_KEY is blanked by db-guard, so the key travels under another name and a third preload sets it
  const setKey = path.join(cwd, 'set-key.js');
  fs.writeFileSync(setKey, "if (process.env.TEST_SCRAPER_API_KEY) process.env.SCRAPER_API_KEY = process.env.TEST_SCRAPER_API_KEY;\n");
  const child: ChildProcess = spawn(process.execPath, [
    '--require', require.resolve('ts-node/register/transpile-only'),
    '--require', path.join(ROOT, 'test', 'db-guard.ts'),
    '--require', path.join(ROOT, 'test', 'offline-guard.ts'),
    '--require', setKey,
    path.join(ROOT, 'src', 'index.ts'),
  ], {
    cwd,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME,
      TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json'), TS_NODE_COMPILER_OPTIONS: JSON.stringify({ rootDir: ROOT }),
      PORT: String(port), ENABLE_CRON: 'false', ENABLE_SCRAPE_OBS: 'false', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const stop = async () => {
    child.kill('SIGKILL');
    await exited;
    fs.rmSync(cwd, { recursive: true, force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Service did not start:\n${output}`)), 60_000);
      const onData = (d: Buffer) => {
        output += d;
        if (output.includes('Scraper service running')) { clearTimeout(timer); resolve(); }
      };
      child.stdout!.on('data', onData);
      child.stderr!.on('data', onData);
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Service exited (${code}):\n${output}`)); });
    });
  } catch (e) {
    await stop();
    throw e;
  }
  return { url: `http://127.0.0.1:${port}`, port, output: () => output, stop };
}

/** Every route registered in src/index.ts, so a new route is covered without editing this test. */
function registeredRoutes(): Array<{ method: string; path: string }> {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'index.ts'), 'utf8');
  return [...source.matchAll(/^\s*app\.(get|post|put|patch|delete|all)\(\s*(['"`])(.+?)\2/gm)].flatMap(m => {
    const method = m[1] === 'all' ? 'POST' : m[1].toUpperCase();
    return (m[3].includes('${name}') ? ['grocery', 'dining'] : ['']).map(n => ({ method, path: m[3].replace('${name}', n) }));
  });
}
const PROTECTED = registeredRoutes().filter(r => r.path !== '/');

async function call(s: Service, method: string, route: string, key?: string) {
  const res = await fetch(s.url + route, { method, headers: key ? { 'x-api-key': key } : {} });
  return { status: res.status, body: await res.text() };
}

function openLogs(s: Service, query = '', headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws/logs${query}`, { headers });
    ws.once('open', () => { ws.terminate(); resolve(101); });
    ws.once('unexpected-response', (_req, res) => { res.resume(); ws.terminate(); resolve(res.statusCode ?? 0); });
    ws.on('error', e => reject(e));
  });
}

async function assertAllRefused(s: Service, status: number, error: string, key?: string) {
  for (const r of PROTECTED) {
    const res = await call(s, r.method, r.path, key);
    assert.equal(res.status, status, `${r.method} ${r.path}`);
    assert.deepEqual(JSON.parse(res.body), { error }, `${r.method} ${r.path}`);
  }
}

async function assertHealthy(s: Service) {
  const res = await call(s, 'GET', '/');
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { status: 'peppy cron is running' });
}

test('route discovery sees the start, stop, status, logs and trigger endpoints', () => {
  const found = new Set(PROTECTED.map(r => `${r.method} ${r.path}`));
  for (const r of [
    'GET /scrape', 'GET /scrape-category', 'POST /scrape-bulk', 'GET /api/status', 'GET /api/logs', 'POST /api/stop',
    'POST /api/trigger', 'POST /api/demo', 'POST /api/shopping/bulk/start', 'POST /api/shopping/bulk/stop',
    'GET /api/shopping/bulk/status', 'POST /api/shopping/enrich', 'POST /api/custom/trigger', 'POST /api/custom/stop',
    'POST /api/grocery/auto/start', 'POST /api/dining/auto/start', 'POST /api/dining/auto/stop', 'GET /api/auto/status',
    'POST /api/grocery/trigger', 'POST /api/grocery/deliveroo/trigger', 'POST /api/grocery/noon/trigger',
  ]) assert.ok(found.has(r), r);
});

describe('service with SCRAPER_API_KEY set', () => {
  let s: Service;
  before(async () => { s = await startService({ NODE_ENV: 'production', TEST_SCRAPER_API_KEY: KEY }); });
  after(() => s?.stop());

  test('health check needs no key', () => assertHealthy(s));
  test('every other route refuses a missing key with 401', () => assertAllRefused(s, 401, 'Invalid or missing API key'));
  test('every other route refuses a wrong key with 401', () => assertAllRefused(s, 401, 'Invalid or missing API key', WRONG));

  test('a valid key reaches the handlers', async () => {
    const status = await call(s, 'GET', '/api/status', KEY);
    assert.equal(status.status, 200);
    assert.deepEqual(JSON.parse(status.body), { running: false });
    assert.equal((await call(s, 'GET', '/api/logs', KEY)).status, 200);
    assert.equal((await call(s, 'GET', '/api/auto/status', KEY)).status, 200);
    assert.equal((await call(s, 'GET', '/scrape', KEY)).status, 400); // the handler's own validation
  });

  test('JSON bodies are still parsed for authorized callers', async () => {
    const res = await fetch(`${s.url}/scrape-bulk`, {
      method: 'POST', headers: { 'x-api-key': KEY, 'content-type': 'application/json' }, body: JSON.stringify({ sites: ['nope'] }),
    });
    assert.equal(res.status, 400);
    assert.match((await res.json() as any).error, /Invalid site\(s\): nope/);
  });

  test('a body is not parsed before authentication', async () => {
    const res = await fetch(`${s.url}/scrape-bulk`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
    assert.equal(res.status, 401);
  });

  test('WebSocket logs need the key, as a header or ?key=', async () => {
    assert.equal(await openLogs(s), 401);
    assert.equal(await openLogs(s, `?key=${WRONG}`), 401);
    assert.equal(await openLogs(s, `?key=${KEY}`), 101);
    assert.equal(await openLogs(s, '', { 'x-api-key': KEY }), 101);
  });

  test('neither the key nor a wrong guess appears in the logs or in responses', async () => {
    const logs = (await call(s, 'GET', '/api/logs', KEY)).body;
    const refused = (await call(s, 'GET', '/api/status', WRONG)).body;
    for (const text of [s.output(), logs, refused]) {
      assert.ok(!text.includes(KEY));
      assert.ok(!text.includes(WRONG));
    }
  });
});

describe('service in production without SCRAPER_API_KEY', () => {
  let s: Service;
  before(async () => { s = await startService({ NODE_ENV: 'production', SCRAPER_ALLOW_UNAUTHENTICATED: 'true' }); });
  after(() => s?.stop());

  test('health check still answers', () => assertHealthy(s));
  test('every other route answers 503 although the opt-out is set', () => assertAllRefused(s, 503, 'Scraper API key is not configured'));
  test('sending any key does not help', () => assertAllRefused(s, 503, 'Scraper API key is not configured', WRONG));
  test('WebSocket logs answer 503', async () => { assert.equal(await openLogs(s), 503); });
  test('startup logs an error', () => assert.match(s.output(), /\[auth\] SCRAPER_API_KEY is not set/));
});

describe('service with NODE_ENV unset and no key', () => {
  let s: Service;
  before(async () => { s = await startService({ SCRAPER_ALLOW_UNAUTHENTICATED: 'true' }); });
  after(() => s?.stop());

  test('is blocked: the opt-out needs NODE_ENV=development', () => assertAllRefused(s, 503, 'Scraper API key is not configured'));
});

describe('service with the local development opt-out', () => {
  let s: Service;
  before(async () => { s = await startService({ NODE_ENV: 'development', SCRAPER_ALLOW_UNAUTHENTICATED: 'true' }); });
  after(() => s?.stop());

  test('routes and WebSocket logs work without a key', async () => {
    assert.equal((await call(s, 'GET', '/api/status')).status, 200);
    assert.equal(await openLogs(s), 101);
  });

  test('warns, and is not reachable from other machines', async () => {
    assert.match(s.output(), /authentication is OFF/);
    const external = Object.values(os.networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal);
    if (!external) return;
    await assert.rejects(fetch(`http://${external.address}:${s.port}/`));
  });
});
