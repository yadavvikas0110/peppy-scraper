import { randomUUID } from 'crypto';
import type { Redis } from 'ioredis';
import * as path from 'path';
import { Semaphore } from '../../utils/semaphore';
import { redisProblem } from '../redis/redis.client';
import type { CrawlConfig, DistributedSettings } from './crawl.config';
import { withScripts } from './crawl.coordination.scripts';
import { CoordinationError, CrawlError } from './crawl.errors';
import { MAX_PAUSE_MS, orAbort } from './crawl.limits';
import type { CrawlProviderName } from './crawl.types';

/**
 * Limits shared by every crawler process on every server, kept in Redis (docs/REDIS_DISTRIBUTED_COORDINATION.md).
 *
 *   slot     pages of a platform at work at once. Held for the whole page, whichever provider fetches it.
 *   reserve  least time between two requests to a platform
 *   lock     one run of a job per platform
 *   workers  who is alive and what it is doing (information only; no decision depends on it)
 *
 * It never guesses: without Redis no slot, no request and no lock is given out. The limits of the process itself
 * (crawl.limits.ts) apply as well.
 */

/** A failing Redis is asked again for this long before work is refused; less when the acquire timeout is shorter */
const REDIS_GRACE_MS = 30_000;
const POLL_MIN_MS = 250;
const POLL_MAX_MS = 1000;
/** A waiting process that has not asked for this long loses its place in the queue */
const WAITER_MS = 10_000;

export interface Held {
  /** Aborts when the lease is lost: the work must stop, someone else may start */
  readonly signal: AbortSignal;
  readonly lost: boolean;
  /** Gives back this lease only; never one that somebody else holds by now */
  release(): Promise<void>;
}
export interface Slot extends Held {
  /** For the worker overview */
  using(provider: CrawlProviderName): void;
}

export interface WorkerInfo {
  workerId: string;
  serverId: string;
  pid: number;
  type: string;
  status: 'idle' | 'working' | 'stopping';
  /** Requests at work, all platforms */
  activeRequests: number;
  active: Record<string, { provider: CrawlProviderName | null; requests: number }>;
  /** "<job>:<scope>" */
  locks: string[];
  startedAt: string;
}

export interface CoordinationOverview {
  workers: Array<WorkerInfo & { lastHeartbeat: string }>;
  platforms: Array<{ platform: string; slots: Array<{ owner: string; expiresInMs: number }>; waiting: number; pausedForMs: number; startingForMs: number }>;
}

/** Jobs that run once per scope (a platform, or a platform's part of a split run) across all servers */
export type LockedJob = 'shopping-bulk' | 'grocery' | 'nightly-pipeline';

const cancelled = () => new CrawlError({ category: 'cancelled', provider: 'internal-http', message: 'Request cancelled' });
const clock = () => performance.now();

/** Unlike a bare timer this one ends with the signal, so nothing keeps the process alive. */
function nap(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(cancelled()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, Math.max(0, ms));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

const keysOf = (prefix: string) => ({
  platform: (platform: string) => `${prefix}:platform:${platform}`,
  lock: (job: string, scope: string) => `${prefix}:lock:${job}:${scope}`,
  workers: `${prefix}:workers`,
});

/** "shopping-bulk", "api", … from the name of the started script. Arguments are left out: they may hold anything. */
export const workerTypeOf = (script = process.argv[1] ?? ''): string => {
  const name = path.basename(script).replace(/\.[cm]?[jt]s$/, '').replace(/\.cli$/, '');
  return name === 'index' ? 'api' : name === 'worker' ? 'shopping-worker' : name || 'unknown';
};

export type Coordinator = ReturnType<typeof createCoordinator>;

export function createCoordinator(deps: {
  /** Closed by close() */
  redis: Redis;
  settings: DistributedSettings;
  config: Pick<CrawlConfig, 'forPlatform'>;
  workerType?: string;
  logger?: Pick<Console, 'log' | 'warn'>;
  graceMs?: number;
}) {
  const { settings, config } = deps;
  const logger = deps.logger ?? console;
  const graceMs = deps.graceMs ?? Math.min(REDIS_GRACE_MS, settings.acquireTimeoutMs);
  const redis = withScripts(deps.redis);
  const keys = keysOf(settings.keyPrefix);
  const workerId = `${settings.serverId}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const startedAt = new Date().toISOString();
  const queues = new Map<string, Semaphore>();
  const held = new Set<Held>();
  const active = new Map<Slot, { platform: string; provider: CrawlProviderName | null }>();
  const locked = new Set<string>();
  const announced = new Set<string>();
  let closed = false;

  // ── Redis failures ──
  let downSince: number | null = null;
  // Why there is no connection (wrong password, refused, …): the commands themselves only fail with "not connected"
  let connection = '';
  redis.on('error', e => { connection = redisProblem(e); });
  redis.on('ready', () => { connection = ''; });
  const problem = (e: unknown) => (redisProblem(e) === 'not connected' && connection) || redisProblem(e);
  const works = () => {
    if (downSince !== null) logger.log(`[crawl] coordination=restored after=${Math.round((clock() - downSince) / 1000)}s`);
    downSince = null;
  };
  const fails = (e: unknown) => {
    if (downSince !== null) return;
    downSince = clock();
    logger.warn(`[crawl] coordination=failing reason="${problem(e)}" action="no new requests until Redis answers"`);
  };

  /** Asks until Redis answers. Gives up once it has been failing for the grace time; then at once, for every caller. */
  async function ask<T>(command: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let wait = POLL_MIN_MS; ; wait = Math.min(wait * 2, 2000)) {
      if (signal?.aborted) throw cancelled();
      if (closed) throw new CoordinationError('redis', 'The crawler is shutting down');
      try {
        const answer = await command();
        works();
        return answer;
      } catch (e) {
        fails(e);
        if (clock() - (downSince ?? 0) >= graceMs) {
          throw new CoordinationError('redis', `Redis cannot be used (${problem(e)}), so the shared crawl limits cannot be checked: nothing is fetched`);
        }
        await nap(wait * (0.5 + Math.random() / 2), signal);
      }
    }
  }

  /**
   * Renews a lease every third of its time. When that fails, the work is told to stop shortly before Redis gives the
   * lease to somebody else, counted from the moment the last successful request for it was sent.
   */
  function keep(ttlMs: number, sentAt: number, what: string, renew: () => Promise<number>, release: () => Promise<unknown>): Held {
    const lost = new AbortController();
    let done = false;
    let timer: NodeJS.Timeout;
    let deadline: NodeJS.Timeout;
    const end = () => { done = true; clearTimeout(timer); clearTimeout(deadline); held.delete(lease); };
    const lose = (why: string) => {
      if (done) return;
      end();
      logger.warn(`[crawl] coordination=lease_lost ${what} reason="${why}" action="work stopped"`);
      lost.abort();
    };
    const expires = (from: number) => {
      clearTimeout(deadline);
      deadline = setTimeout(() => lose('not renewed in time'), Math.max(0, from + ttlMs - Math.min(5000, ttlMs / 10) - clock())).unref();
    };
    const plan = (ms: number) => { timer = setTimeout(async () => {
      const sent = clock();
      try {
        const ours = await renew();
        works();
        if (done) return;
        if (!ours) { lose('somebody else holds it'); return; }
        expires(sent);
        plan(ttlMs / 3);
      } catch (e) {
        fails(e);
        if (!done) plan(Math.min(2000, ttlMs / 12));
      }
    }, ms).unref(); };
    const lease: Held = {
      signal: lost.signal,
      get lost() { return lost.signal.aborted; },
      async release() {
        if (done) return;
        end();
        await release().then(works, fails); // if this fails, the lease expires by itself
      },
    };
    expires(sentAt);
    plan(ttlMs / 3);
    held.add(lease);
    return lease;
  }

  // ── Slots ──
  const { leaseTtlMs, acquireTimeoutMs, lockTtlMs, heartbeatMs } = settings;

  async function acquire(platform: string, signal?: AbortSignal): Promise<Slot> {
    // One request per platform asks at a time; the others wait here without touching Redis
    let queue = queues.get(platform);
    if (!queue) queues.set(platform, queue = new Semaphore(1));
    await orAbort(queue.acquire(), signal, () => queue.release());
    const key = keys.platform(platform);
    const token = randomUUID();
    let taken = false;
    try {
      const limit = config.forPlatform(platform).global.concurrency;
      let giveUpAt = clock() + acquireTimeoutMs;
      let sentAt = 0;
      for (let wait = POLL_MIN_MS; ;) {
        const [ok, state, ms] = await ask(() => { sentAt = clock(); return redis.crawlAcquire(key, leaseTtlMs, token, workerId, limit, workerId, WAITER_MS); }, signal);
        if (ok) break;
        if (state === 2) {
          if (!announced.has(platform)) logger.warn(`[crawl] platform=${platform} coordination=starting wait=${Math.ceil(ms / 1000)}s reason="Redis has no record of this platform; earlier requests may still be running"`);
          announced.add(platform);
          giveUpAt = clock() + ms + acquireTimeoutMs;
          await nap(Math.min(ms + 1, 5000), signal);
          continue;
        }
        const left = giveUpAt - clock();
        if (left <= 0) throw new CoordinationError('busy', `${platform}: all ${limit} global slot(s) stayed in use for ${Math.round(acquireTimeoutMs / 1000)} s`);
        await nap(Math.min(wait * (0.75 + Math.random() / 2), left, ms + 1), signal);
        wait = Math.min(wait * 1.5, POLL_MAX_MS);
      }
      if (signal?.aborted) throw cancelled();
      announced.delete(platform);
      const lease = keep(leaseTtlMs, sentAt, `platform=${platform}`, () => redis.crawlRenew(key, leaseTtlMs, token, workerId), () => redis.hdel(key, `l:${token}`));
      taken = true;
      const release = lease.release;
      const slot: Slot = Object.assign(lease, {
        using(provider: CrawlProviderName) { active.set(slot, { platform, provider }); },
        release() { active.delete(slot); return release(); },
      });
      active.set(slot, { platform, provider: null });
      return slot;
    } finally {
      // Also the lease: the answer to a successful request may have been lost
      if (!taken && !closed) void redis.hdel(key, `l:${token}`, `w:${workerId}`).catch(() => {});
      queue.release();
    }
  }

  // ── Workers ──
  const heartbeatTtlMs = heartbeatMs * 3;
  let stopping = false;
  function describe(): WorkerInfo {
    const byPlatform: WorkerInfo['active'] = {};
    for (const { platform, provider } of active.values()) byPlatform[platform] = { provider, requests: (byPlatform[platform]?.requests ?? 0) + 1 };
    return {
      workerId, serverId: settings.serverId, pid: process.pid, type: deps.workerType ?? workerTypeOf(), startedAt,
      status: stopping ? 'stopping' : active.size ? 'working' : 'idle', activeRequests: active.size, active: byPlatform, locks: [...locked],
    };
  }
  const beat = () => redis.crawlBeat(keys.workers, workerId, heartbeatTtlMs, JSON.stringify(describe())).then(works, fails);
  const beats = setInterval(beat, heartbeatMs).unref();
  redis.once('ready', beat);
  if (redis.status === 'ready') void beat();

  return {
    workerId,
    /** Waits for one of the platform's global slots. Rejects with a CoordinationError, or when cancelled. */
    acquire,

    /**
     * Reserves the platform's next free moment and waits for it. Resolves with the ms the platform still pauses after a
     * refusal met by any process (nothing is reserved then), else with 0.
     */
    async reserve(platform: string, signal?: AbortSignal): Promise<number> {
      const interval = config.forPlatform(platform).global.minIntervalMs;
      const [pausedMs, waitMs] = await ask(() => redis.crawlReserve(keys.platform(platform), leaseTtlMs, interval), signal);
      if (!pausedMs && waitMs) await nap(waitMs, signal);
      return pausedMs;
    },

    /** The site refused us: every process holds back */
    pause(platform: string, ms: number): void {
      void ask(() => redis.crawlPause(keys.platform(platform), leaseTtlMs, Math.min(Math.ceil(ms), MAX_PAUSE_MS))).catch(() => {});
    },

    /** One run of `job` for these scopes: all of them or none. null when another process runs one of them. */
    async lock(job: LockedJob, scopes: readonly string[]): Promise<Held | null> {
      const locks: Held[] = [];
      const names = scopes.map(s => `${job}:${s}`);
      const releaseAll = async () => { names.forEach(n => locked.delete(n)); await Promise.all(locks.map(l => l.release())); };
      try {
        for (const scope of [...new Set(scopes)].sort()) {
          const key = keys.lock(job, scope);
          const value = `${randomUUID()}|${workerId}`;
          let sentAt = 0;
          // The same value again: our first request may have worked although its answer was lost
          const ours = await ask(async () => {
            sentAt = clock();
            return await redis.set(key, value, 'PX', lockTtlMs, 'NX') === 'OK' || await redis.get(key) === value;
          });
          if (!ours) {
            const owner = (await ask(() => redis.get(key)))?.split('|')[1] ?? 'a process that has just ended';
            logger.warn(`[crawl] coordination=locked job=${job} scope=${scope} owner=${owner}`);
            await releaseAll();
            return null;
          }
          locks.push(keep(lockTtlMs, sentAt, `job=${job} scope=${scope}`, () => redis.crawlLockRenew(key, value, lockTtlMs), () => redis.crawlLockRelease(key, value)));
        }
      } catch (e) {
        await releaseAll();
        throw e;
      }
      names.forEach(n => locked.add(n));
      const signal = AbortSignal.any(locks.map(l => l.signal));
      return { signal, get lost() { return signal.aborted; }, release: releaseAll };
    },

    /** Gives back what this process still holds and leaves the worker list */
    async close(): Promise<void> {
      if (closed) return;
      stopping = true;
      clearInterval(beats);
      await Promise.all([...held].map(l => l.release()));
      closed = true;
      await redis.hdel(keys.workers, workerId).catch(() => {});
      redis.disconnect();
    },
  };
}

/** Everything the coordination currently holds, for `npm run crawl:workers`. Changes nothing but expired worker entries. */
export async function readCoordination(client: Redis, prefix: string, platforms: readonly string[], heartbeatMs: number): Promise<CoordinationOverview> {
  const redis = withScripts(client);
  const keys = keysOf(prefix);
  const [seconds] = await redis.time();
  const now = Number(seconds) * 1000;
  const [, workers] = await redis.crawlWorkers(keys.workers);
  const states = await Promise.all(platforms.map(async platform => ({ platform, fields: await redis.hgetall(keys.platform(platform)) })));
  const left = (text: string | undefined) => Math.max(0, Number(/^\d+/.exec(text ?? '')?.[0] ?? 0) - now);
  return {
    workers: workers.map(text => {
      const at = text.indexOf('|');
      return { ...JSON.parse(text.slice(at + 1)) as WorkerInfo, lastHeartbeat: new Date(Number(text.slice(0, at)) - heartbeatMs * 3).toISOString() };
    }).sort((a, b) => a.workerId.localeCompare(b.workerId)),
    platforms: states.filter(s => s.fields.v).map(({ platform, fields }) => ({
      platform,
      slots: Object.entries(fields).filter(([k, v]) => k.startsWith('l:') && left(v)).map(([, v]) => ({ owner: v.split('|')[1], expiresInMs: left(v) })),
      waiting: Object.entries(fields).filter(([k, v]) => k.startsWith('w:') && left(v.split('|')[1])).length,
      pausedForMs: left(fields.pausedUntil),
      startingForMs: left(fields.resumeAt),
    })),
  };
}
