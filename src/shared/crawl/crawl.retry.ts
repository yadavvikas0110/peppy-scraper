import type { CrawlError } from './crawl.errors';
import { MAX_RETRY_AFTER_WAIT_MS, orAbort } from './crawl.limits';
import type { CrawlRequest, CrawlResponse, CrawlTally } from './crawl.types';

const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 30_000;

export interface RetryDeps {
  request: Pick<CrawlRequest, 'method' | 'idempotent' | 'signal'>;
  tally: CrawlTally;
  maxRetries: number;
  classify: (e: unknown) => CrawlError;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** Repeats `once` after temporary failures only, with growing waits, and reports what all attempts sent. */
export async function withRetries({ request, tally, maxRetries, classify, sleep, now }: RetryDeps, once: () => Promise<CrawlResponse>): Promise<CrawlResponse> {
  const repeatable = (request.method ?? 'GET') === 'GET' || !!request.idempotent;
  const started = now();
  for (let retries = 0; ; retries++) {
    try {
      return { ...await once(), retries, durationMs: now() - started, tally };
    } catch (e) {
      const err = classify(e);
      err.retries = retries;
      err.tally = tally;
      const tooLong = (err.retryAfterMs ?? 0) > MAX_RETRY_AFTER_WAIT_MS;
      if (!err.retryable || !repeatable || tooLong || retries >= maxRetries) throw err;
      const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** retries) * (0.75 + Math.random() / 2);
      await orAbort(sleep(Math.max(backoff, err.retryAfterMs ?? 0)), request.signal);
    }
  }
}
