import { HostRateLimiter } from '../../custom/core/http';
import { Semaphore } from '../../utils/semaphore';
import type { CrawlConfig } from './crawl.config';
import type { Coordinator } from './crawl.coordination';
import { CrawlError } from './crawl.errors';

/**
 * Every request of our own HTTP client and every page of our browser passes here, retries included: platform slot → Retry-After pause → rate limit
 * → rate limit of all processes (crawl.coordination.ts, when on) → external budget (the shopping worker's) → process slot → daily budget → send.
 * The other limits are per process. Scrape.do keeps its own shared budget (scrapedo.budget.ts); the two never mix.
 */

/** Longer waits than this fail at once instead of keeping a slot busy. */
export const MAX_RETRY_AFTER_WAIT_MS = 30_000;
export const MAX_PAUSE_MS = 24 * 3_600_000;

/** Reserves one request in a budget kept elsewhere; throws when it is used up. */
export type CrawlRequestGate = () => Promise<void>;
let externalGate: CrawlRequestGate | null = null;
/** Same role as setProviderRequestGate (Bright Data): the shopping worker counts our requests in its daily budget. */
export function setCrawlRequestGate(gate: CrawlRequestGate | null): void {
  externalGate = gate;
}

const paused = (platform: string, ms: number) => new CrawlError({
  category: 'rate_limited', provider: 'internal-http', retryAfterMs: ms, message: `${platform} is paused for ${Math.ceil(ms / 1000)} s more: it refused us or asked us to wait`,
});
const cancelled = () => new CrawlError({ category: 'cancelled', provider: 'internal-http', message: 'Request cancelled' });

/** Waits for `p` or the abort, whichever is first. `onLate` undoes `p` when it still succeeds after the abort. */
export function orAbort<T>(p: Promise<T>, signal?: AbortSignal, onLate?: (value: T) => void): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    let aborted = false;
    const abort = () => { aborted = true; reject(cancelled()); };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    p.then(
      v => { signal.removeEventListener('abort', abort); if (aborted) onLate?.(v); else resolve(v); },
      e => { signal.removeEventListener('abort', abort); reject(e); },
    );
  });
}

export interface BudgetUsage { used: number; limit: number | null }

export interface CrawlLimits {
  run<T>(platform: string, signal: AbortSignal | undefined, send: () => Promise<T>): Promise<T>;
  /** The platform refused us or asked us to wait: holds back every request to it, also those already queued */
  pause(platform: string, ms: number): void;
  /** Counts a script or data request of a page: pause and daily budget apply, slot, spacing and the worker's budget do not */
  count(platform: string): void;
  usage(platform: string): BudgetUsage;
  /** Requests sent since the process started (robots.txt included). Unlike usage(), never reset. */
  sent(platform: string): number;
}

export function createCrawlLimits(config: CrawlConfig, deps: {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Used instead of the process-wide gate (setCrawlRequestGate) */
  gate?: CrawlRequestGate;
  /** Limits shared with the other processes */
  global?: Pick<Coordinator, 'reserve' | 'pause'>;
  /** Requests of all platforms together until the process ends; never starts again, unlike the daily budget */
  maxRequests?: number;
} = {}): CrawlLimits {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const processSlots = new Semaphore(config.totalConcurrency);
  const platforms = new Map<string, { slots: Semaphore; rate: HostRateLimiter; pausedUntil: number; day: string; used: number; sent: number }>();

  const stateOf = (platform: string) => {
    let s = platforms.get(platform);
    if (!s) {
      const { concurrency, minIntervalMs } = config.forPlatform(platform);
      s = { slots: new Semaphore(concurrency), rate: new HostRateLimiter(minIntervalMs, now, sleep), pausedUntil: 0, day: '', used: 0, sent: 0 };
      platforms.set(platform, s);
    }
    const today = new Date(now()).toISOString().slice(0, 10);
    if (s.day !== today) { s.day = today; s.used = 0; }
    return s;
  };

  let total = 0;
  const assertBudget = (platform: string) => {
    if (deps.maxRequests !== undefined && total >= deps.maxRequests) {
      throw new CrawlError({ category: 'budget', provider: 'internal-http', message: `The cap of ${deps.maxRequests} requests is reached` });
    }
    const { dailyBudget } = config.forPlatform(platform);
    if (dailyBudget !== null && stateOf(platform).used >= dailyBudget) {
      throw new CrawlError({ category: 'budget', provider: 'internal-http', message: `Internal crawler: daily request budget for ${platform} is used up (${dailyBudget})` });
    }
  };

  async function waitOutPause(platform: string, signal: AbortSignal | undefined): Promise<void> {
    const wait = stateOf(platform).pausedUntil - now();
    if (wait > MAX_RETRY_AFTER_WAIT_MS) throw paused(platform, wait);
    if (wait > 0) await orAbort(sleep(wait), signal);
  }

  /** The next moment free among all processes. A pause another process met counts here too. */
  async function reserveGlobally(platform: string, signal: AbortSignal | undefined): Promise<void> {
    for (let pausedMs; deps.global && (pausedMs = await deps.global.reserve(platform, signal)) > 0;) {
      hold(platform, pausedMs);
      await waitOutPause(platform, signal);
    }
  }

  const hold = (platform: string, ms: number) => {
    const state = stateOf(platform);
    state.pausedUntil = Math.max(state.pausedUntil, now() + Math.min(ms, MAX_PAUSE_MS));
  };

  async function reserveExternally(): Promise<void> {
    try {
      await (deps.gate ?? externalGate)?.();
    } catch (e) {
      const original = e instanceof Error ? e : new Error(String(e));
      throw new CrawlError({ category: 'budget', provider: 'internal-http', message: original.message, original });
    }
  }

  async function inSlot<T>(slots: Semaphore, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    await orAbort(slots.acquire(), signal, () => slots.release());
    try { return await fn(); } finally { slots.release(); }
  }

  return {
    run(platform, signal, send) {
      const state = stateOf(platform);
      return inSlot(state.slots, signal, async () => {
        assertBudget(platform);
        await waitOutPause(platform, signal);
        await orAbort(state.rate.wait(platform), signal);
        await reserveGlobally(platform, signal);
        await orAbort(reserveExternally(), signal);
        return inSlot(processSlots, signal, async () => {
          // While we waited, the site may have refused another request, or others may have used the rest of the budget
          await waitOutPause(platform, signal);
          assertBudget(platform);
          state.used++;
          state.sent++;
          total++;
          return send();
        });
      });
    },
    count(platform) {
      const state = stateOf(platform);
      const wait = state.pausedUntil - now();
      if (wait > 0) throw paused(platform, wait);
      assertBudget(platform);
      state.used++;
      state.sent++;
      total++;
    },
    pause(platform, ms) {
      hold(platform, ms);
      deps.global?.pause(platform, ms);
    },
    sent: platform => platforms.get(platform)?.sent ?? 0,
    usage: platform => ({ used: stateOf(platform).used, limit: config.forPlatform(platform).dailyBudget }),
  };
}
