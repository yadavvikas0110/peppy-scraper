import type { CrawlErrorCategory } from './crawl.errors';
import type { BudgetUsage } from './crawl.limits';
import type { CrawlProviderName, CrawlTally } from './crawl.types';

/** One provider's answer to one fetch (its retries included). Holds no URL path, header, cookie or credential. */
export interface CrawlEvent {
  platform: string;
  provider: CrawlProviderName;
  host: string;
  ok: boolean;
  /** This provider ran because the first one failed */
  isFallback: boolean;
  durationMs: number;
  retries: number;
  status?: number;
  error?: CrawlErrorCategory;
  proxyId?: string;
  credits?: number;
  tally?: CrawlTally;
  /** Our own client's daily budget */
  budget?: BudgetUsage;
}

/** Only sums, so counters of several processes, runs and days can be added up. */
export interface CrawlCounters {
  /** Pages */
  ok: number;
  failed: number;
  fallbacks: number;
  /** Requests: a page can take several */
  requests: number;
  retries: number;
  http403: number;
  http429: number;
  timeouts: number;
  /** Pages for which at least one request was sent, and the time those requests took */
  timed: number;
  totalMs: number;
  /** `timed` pages by response time, see LATENCY_BOUNDS_MS */
  latency: Record<string, number>;
  credits: number;
  errors: Partial<Record<CrawlErrorCategory, number>>;
}

/**
 * A stored p95 cannot be combined with another one, but counts per time range can. The p95 read from them is the upper
 * bound of the range it falls in.
 */
export const LATENCY_BOUNDS_MS = [250, 500, 750, 1000, 1500, 2000, 3000, 4000, 5000, 7500, 10_000, 15_000, 20_000, 30_000, 45_000, 60_000, 90_000, 120_000, 300_000];
const bucketOf = (ms: number) => `le${LATENCY_BOUNDS_MS.find(b => ms <= b) ?? 'More'}`;

/** Upper bound in ms, or null without data or above the last bound */
export function p95FromLatency(latency: Record<string, number> | undefined): number | null {
  const total = Object.values(latency ?? {}).reduce((a, b) => a + b, 0);
  let seen = 0;
  for (const bound of LATENCY_BOUNDS_MS) {
    seen += latency?.[`le${bound}`] ?? 0;
    if (total > 0 && seen >= total * 0.95) return bound;
  }
  return null;
}

export function formatCrawlEvent(e: CrawlEvent): string {
  const fields: Array<[string, string | number | undefined]> = [
    ['platform', e.platform], ['provider', e.provider], ['host', e.host], ['result', e.ok ? 'ok' : 'fail'], ['status', e.status],
    ['ms', e.durationMs], ['retries', e.retries], ['error', e.error], ['proxy', e.proxyId], ['credits', e.credits],
    ['budget', e.budget && `${e.budget.used}/${e.budget.limit ?? 'unlimited'}`], ['fallback', e.isFallback ? 'yes' : undefined],
  ];
  return `[crawl] ${fields.filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).join(' ')}`;
}

export type CrawlListener = (event: CrawlEvent) => void;

const emptyCounters = (): CrawlCounters => ({
  ok: 0, failed: 0, fallbacks: 0, requests: 0, retries: 0, http403: 0, http429: 0, timeouts: 0, timed: 0, totalMs: 0, latency: {}, credits: 0, errors: {},
});

export function createCrawlMetrics(listeners: CrawlListener[] = []) {
  const counters = new Map<string, CrawlCounters>();
  return {
    record(e: CrawlEvent): void {
      const key = `${e.platform}/${e.provider}`;
      let c = counters.get(key);
      if (!c) counters.set(key, c = emptyCounters());
      if (e.ok) c.ok++; else c.failed++;
      if (e.error) c.errors[e.error] = (c.errors[e.error] ?? 0) + 1;
      if (e.isFallback) c.fallbacks++;
      c.retries += e.retries;
      c.credits += e.credits ?? 0;
      if (e.tally?.requests) {
        c.requests += e.tally.requests;
        c.http403 += e.tally.http403;
        c.http429 += e.tally.http429;
        c.timeouts += e.tally.timeouts;
        c.timed++;
        c.totalMs += e.tally.requestMs;
        const bucket = bucketOf(e.tally.requestMs);
        c.latency[bucket] = (c.latency[bucket] ?? 0) + 1;
      }
      for (const l of listeners) {
        try { l(e); } catch { /* reporting must never fail a fetch */ }
      }
    },
    /** Totals since the process started, by "platform/provider" */
    snapshot: (): Record<string, CrawlCounters> => structuredClone(Object.fromEntries(counters)),
  };
}

export type CrawlMetrics = ReturnType<typeof createCrawlMetrics>;
