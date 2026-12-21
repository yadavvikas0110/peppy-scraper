/// <reference types="node" />
import { ChildProcess, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Redis } from 'ioredis';
import { connectRedis } from '../../../src/shared/redis/redis.client';
import type { DistributedSettings } from '../../../src/shared/crawl/crawl.config';
import { createCoordinator } from '../../../src/shared/crawl/crawl.coordination';

/** A real Redis of our own on 127.0.0.1, without files, ended with the tests. Never the project's Redis. */
const BINARY = process.env.REDIS_SERVER_PATH || ['redis-server', 'valkey-server'].find(b => spawnSync(b, ['--version']).status === 0);

export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
export const until = async (done: () => boolean | Promise<boolean>, ms = 8000): Promise<void> => {
  for (const end = Date.now() + ms; !await done();) {
    if (Date.now() > end) throw new Error('Waited too long');
    await sleep(15);
  }
};
export const QUIET = { log() {}, warn() {} };

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as net.AddressInfo;
  await new Promise(r => s.close(r));
  return port;
}

const servers = new Set<ChildProcess>();
process.on('exit', () => { for (const s of servers) s.kill('SIGKILL'); });

export async function localRedis(password?: string) {
  if (!BINARY) throw new Error('These tests need a Redis: install redis-server, or set REDIS_SERVER_PATH');
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peppy-redis-'));
  const url = `redis://${password ? `:${password}@` : ''}127.0.0.1:${port}`;
  let child: ChildProcess;
  const start = async () => {
    child = spawn(BINARY, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no', '--dir', dir, ...(password ? ['--requirepass', password] : [])], { stdio: 'ignore' });
    servers.add(child);
    child.unref();
    const probe = new Redis(url, { retryStrategy: () => 30, maxRetriesPerRequest: null });
    probe.on('error', () => {});
    await probe.ping();
    probe.disconnect();
  };
  const stop = async () => {
    servers.delete(child);
    const gone = new Promise(r => child.once('exit', r)); child.kill('SIGKILL'); await gone;
  };
  await start();
  const admin = new Redis(url);
  admin.on('error', () => {});
  return { url, port, admin, start, stop, async close() { admin.disconnect(); await stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
export type LocalRedis = Awaited<ReturnType<typeof localRedis>>;

/** A cable between client and Redis that can be cut: the connection is lost, the data is not. */
export async function cable(port: number) {
  const open = new Set<net.Socket>();
  let cut = false;
  const server = net.createServer(a => {
    if (cut) { a.destroy(); return; }
    const b = net.connect(port, '127.0.0.1');
    for (const [x, y] of [[a, b], [b, a]]) { open.add(x); x.pipe(y); x.on('error', () => {}); x.on('close', () => { open.delete(x); y.destroy(); }); }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return {
    url: `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    cut() { cut = true; for (const s of open) s.destroy(); },
    mend() { cut = false; },
    close: () => new Promise(r => { for (const s of open) s.destroy(); server.close(r); }),
  };
}

export const settings = (url: string, more: Partial<DistributedSettings> = {}): DistributedSettings => ({
  redis: { url, tlsCert: null, timeoutMs: 500 }, keyPrefix: 'test', leaseTtlMs: 1500, lockTtlMs: 1500, acquireTimeoutMs: 5000, heartbeatMs: 300, serverId: 'server-1', ...more,
});

/** One "process": its own connection and identity */
export function worker(url: string, global: { concurrency?: number; minIntervalMs?: number } = {}, more: Partial<DistributedSettings> = {}, graceMs = 3000) {
  const lines: string[] = [];
  const s = settings(url, more);
  const redis = connectRedis(s.redis, QUIET);
  const c = createCoordinator({
    redis, settings: s, workerType: 'test', graceMs, logger: { log: l => { lines.push(l); }, warn: l => { lines.push(l); } },
    config: { forPlatform: () => ({ global: { concurrency: 2, minIntervalMs: 0, ...global } }) as never },
  });
  return Object.assign(c, { lines, redis });
}

/** Marks platforms as known, so that a test does not wait like after a loss of data */
export const known = (redis: Redis, ...platforms: string[]) => Promise.all(platforms.map(p => redis.hset(`test:platform:${p}`, 'v', '1')));

export function child(mode: string, env: NodeJS.ProcessEnv) {
  const p = spawn(process.execPath, ['--require', 'ts-node/register/transpile-only', '--require', './test/db-guard.ts', './test/shared/redis/child.ts'], {
    cwd: path.join(__dirname, '..', '..', '..'), env: { ...process.env, TS_NODE_COMPILER_OPTIONS: '{"rootDir":"."}', MODE: mode, CHILD_ENV: JSON.stringify(env) },
  });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { out += d; });
  const exit = new Promise<number | null>(r => p.once('exit', r));
  return { p, exit, out: () => out };
}
