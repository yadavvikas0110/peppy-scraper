import type { ScrapeDoClient } from '../scrapedo/scrapedo.client';
import { ScrapeDoError, ScrapeDoErrorCategory } from '../scrapedo/scrapedo.errors';
import {
  AttemptLog, ProfiledFetcher, Refusal, ScrapeDoAccountError, ScrapeDoCircuitOpenError, ScrapeDoNotFoundError, ScrapeDoRefusedError, ScrapeDoUnreadablePageError,
} from '../scrapedo/scrapedo.fetcher';
import { CrawlError, CrawlErrorCategory } from './crawl.errors';
import { isLoginUrl, isRefusalPage } from './crawl.refusal';
import type { CrawlProvider, CrawlRequest, CrawlTally } from './crawl.types';

/**
 * The existing Scrape.do code behind the common contract; its behaviour is unchanged.
 *  - Requests with `page` use the profiled fetcher: option ladder, retries, circuit breaker and credit usage.
 *  - Other requests (custom headers, POST, …) use the plain client.
 * Concurrency stays with the client (SCRAPE_DO_CONCURRENCY / the shared SCRAPE_DO_TOTAL_CONCURRENCY budget).
 */

const NAME = 'scrape-do' as const;

const CATEGORY: Record<ScrapeDoErrorCategory, CrawlErrorCategory> = {
  config: 'account', auth: 'account', quota: 'account', blocked: 'blocked', timeout: 'timeout',
  target_4xx: 'client_error', target_5xx: 'server_error', network: 'network', response: 'unusable',
};

const refusalOf = (html: string, finalUrl: string): Refusal | null => (isLoginUrl(new URL(finalUrl)) ? 'auth' : isRefusalPage(html) ? 'blocked' : null);

export function toCrawlError(e: unknown, signal: AbortSignal | undefined, attempts: AttemptLog[] = []): CrawlError {
  const original = e instanceof Error ? e : new Error(String(e));
  const of = (category: CrawlErrorCategory, extra: { retryable?: boolean; status?: number; retryAfterMs?: number; retries?: number } = {}) =>
    new CrawlError({ category, provider: NAME, message: original.message, original, ...extra });
  if (signal?.aborted) return of('cancelled');
  if (e instanceof ScrapeDoRefusedError) {
    // Without `original`: the pipelines get the pause that belongs to the category
    return new CrawlError({ category: e.kind, provider: NAME, message: e.message, status: e.status, retryAfterMs: e.retryAfterMs });
  }
  if (e instanceof ScrapeDoAccountError) return of('account');
  if (e instanceof ScrapeDoNotFoundError) return of('not_found');
  if (e instanceof ScrapeDoUnreadablePageError) return of('unusable');
  if (e instanceof ScrapeDoCircuitOpenError) return of('circuit_open', { retryable: true });
  if (e instanceof ScrapeDoError) {
    const status = e.statusCode;
    // A 429 of category "quota" is Scrape.do's own concurrency limit, not the shop's
    const category = status === 404 || status === 410 ? 'not_found' : status === 429 && e.category !== 'quota' ? 'rate_limited'
      : e.antiBotPage && status !== 401 ? 'blocked' : status === 401 && e.category === 'target_4xx' ? 'auth' : CATEGORY[e.category];
    return of(category, { retryable: e.retryable, status, retryAfterMs: e.retryAfterMs, retries: Math.max(0, (e.attempts ?? 1) - 1) });
  }
  // The profiled fetcher tried every option without success; it was no outage if the shop refused any of them
  const refusal = attempts.find(a => a.targetStatus === 403 || a.targetStatus === 429 || a.reason === 'anti-bot page');
  if (refusal) return of(refusal.targetStatus === 429 ? 'rate_limited' : 'blocked', { status: refusal.targetStatus });
  return of('network', { retryable: true });
}

function tallyOf(attempts: AttemptLog[]): CrawlTally {
  const count = (test: (a: AttemptLog) => boolean) => attempts.filter(test).length;
  return {
    requests: attempts.length,
    http403: count(a => a.targetStatus === 403),
    http429: count(a => a.targetStatus === 429),
    timeouts: count(a => !!a.timedOut),
    requestMs: attempts.reduce((ms, a) => ms + a.ms, 0),
  };
}

export interface ScrapeDoProviderDeps {
  pages: Pick<ProfiledFetcher, 'fetch'>;
  client: Pick<ScrapeDoClient, 'fetchHtml'>;
}

export function createScrapeDoProvider({ pages, client }: ScrapeDoProviderDeps): CrawlProvider {
  return {
    name: NAME,
    async fetch(request: CrawlRequest) {
      const { signal, page, timeoutMs, stopOnRefusal, beforeAttempt } = request;
      const attempts: AttemptLog[] = [];
      const started = Date.now();
      try {
        signal?.throwIfAborted();
        const plain = !request.headers && !request.query && request.body === undefined && (request.method ?? 'GET') === 'GET';
        if (page && plain) {
          const r = await pages.fetch(request.url, { ...page, signal, onAttempt: a => attempts.push(a), ...(stopOnRefusal ? { refusalOf } : {}), ...(beforeAttempt ? { beforeAttempt } : {}) });
          return {
            status: r.statusCode ?? 200, headers: {}, body: r.html, finalUrl: r.finalUrl, provider: NAME,
            durationMs: r.durationMs, retries: r.attempts.length - 1, credits: r.credits, tally: tallyOf(attempts),
          };
        }
        const url = new URL(request.url);
        for (const [k, v] of Object.entries(request.query ?? {})) url.searchParams.append(k, String(v));
        const repeatable = (request.method ?? 'GET') === 'GET' || !!request.idempotent;
        await beforeAttempt?.();
        const r = await client.fetchHtml(url.href, {
          method: request.method,
          body: request.body,
          ...(request.headers ? { targetHeaders: { mode: 'extra' as const, headers: request.headers } } : {}),
          ...(timeoutMs ? { timeout: Math.min(120_000, Math.max(5000, timeoutMs)) } : {}),
          // Scrape.do retries inside its own service too: both are off for a request that must be sent once
          ...(repeatable ? {} : { disableRetry: true }),
          client: { signal, ...(repeatable && !stopOnRefusal ? {} : { maxRetries: 0 }) },
        });
        const kind = stopOnRefusal ? refusalOf(r.html, r.finalUrl) : null;
        if (kind) throw new ScrapeDoRefusedError(`${url.host} refused the page (captcha or login page)`, kind);
        if (page?.isUsable && !page.isUsable(r.html, r.finalUrl)) {
          throw new ScrapeDoUnreadablePageError(`${url.host}: page without the expected data`);
        }
        const headers: Record<string, string> = r.contentType ? { 'content-type': r.contentType } : {};
        return {
          status: r.statusCode, headers, body: r.html, finalUrl: r.finalUrl,
          provider: NAME, durationMs: r.durationMs, retries: r.attempts - 1, credits: r.requestCost,
          tally: { requests: r.attempts, http403: 0, http429: 0, timeouts: 0, requestMs: r.durationMs },
        };
      } catch (e) {
        const err = e instanceof CrawlError ? e : toCrawlError(e, signal, attempts);
        if (attempts.length) {
          err.tally = tallyOf(attempts);
          err.credits = attempts.reduce((sum, a) => sum + a.credits, 0);
          err.retries = attempts.length - 1;
        } else if (e instanceof ScrapeDoError && e.attempts) {
          // The plain client reports only its last answer, so earlier 403/429 of the same request are not counted
          const { status, category } = err;
          err.tally = {
            requests: e.attempts, http403: status === 403 ? 1 : 0, http429: category === 'rate_limited' ? 1 : 0,
            timeouts: category === 'timeout' ? 1 : 0, requestMs: Date.now() - started,
          };
        }
        throw err;
      }
    },
  };
}
