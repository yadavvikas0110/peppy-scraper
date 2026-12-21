import type { CrawlConfig } from './crawl.config';
import type { Coordinator, Slot } from './crawl.coordination';
import { canFallBack, CoordinationError, CrawlError, isRefusal, POLICY_CATEGORIES } from './crawl.errors';
import { CrawlLimits, MAX_PAUSE_MS } from './crawl.limits';
import type { CrawlMetrics } from './crawl.metrics';
import { assertEnabled } from './crawl.policy';
import type { CrawlProvider, CrawlProviderName, CrawlRequest, CrawlResponse } from './crawl.types';

/**
 * Sends a request to its platform's provider and, when that fails, to the fallback.
 *
 * Providers run one after the other and the caller gets exactly one response or one error, so a fallback can never
 * lead to a page being processed or written twice. The fallback only bridges outages (crawl.errors.ts, canFallBack);
 * after a 403 or captcha the platform rests at once, whichever provider met it.
 *
 * With the shared limits on, one global slot covers the whole page: robots.txt, redirects, retries and the fallback.
 */

interface Breaker {
  failures: number;
  /** Has paused and not yet succeeded since: the next request is a test */
  tripped: boolean;
  openUntil: number;
  /** Every failure of this row was an outage the fallback may bridge */
  outage: boolean;
}
const healthy = (): Breaker => ({ failures: 0, tripped: false, openUntil: 0, outage: true });

export interface CrawlRouterDeps {
  config: CrawlConfig;
  providers: Partial<Record<CrawlProviderName, CrawlProvider>>;
  metrics: CrawlMetrics;
  limits?: Pick<CrawlLimits, 'usage' | 'pause'>;
  /** Limits shared by all processes; absent = off */
  coordinator?: Pick<Coordinator, 'acquire' | 'reserve'>;
  now?: () => number;
  logger?: Pick<Console, 'warn'>;
}

/** Neither says anything about the platform's health. */
const NEUTRAL: ReadonlySet<string> = new Set(['cancelled', 'config', 'budget', ...POLICY_CATEGORIES]);

export function createCrawlRouter(deps: CrawlRouterDeps): { fetch(request: CrawlRequest): Promise<CrawlResponse> } {
  const { config, providers, metrics, limits, coordinator } = deps;
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? console;
  // Scrape.do has its own breaker in the profiled fetcher; this one spares a refusing site our own requests
  const breakers = new Map<string, Breaker>();

  function breakerFor(platform: string, name: CrawlProviderName) {
    if (name === 'scrape-do') return null;
    const key = `${platform}/${name}`;
    let b = breakers.get(key);
    if (!b) breakers.set(key, b = healthy());
    return b;
  }

  function rest(breaker: Breaker, platform: string, ms: number, why: string): void {
    breaker.tripped = true;
    breaker.openUntil = Math.max(breaker.openUntil, now() + ms);
    logger.warn(`[crawl] ${platform}: ${why} — our own requests rest for ${Math.round(ms / 1000)} s`);
  }

  /** The site refused us: 403 and captcha pause the platform, a 429 for as long as it asks. A login page concerns one URL. */
  function pauseFor(err: CrawlError, platform: string, breaker: Breaker): void {
    let ms = 0;
    if (err.category === 'blocked') ms = config.refusalPauseMs;
    else if (err.category === 'rate_limited' && err.status === 429) ms = Math.min(err.retryAfterMs ?? config.breakerCooldownMs, MAX_PAUSE_MS);
    if (!ms) return;
    limits?.pause(platform, ms); // also stops requests that are already queued
    rest(breaker, platform, ms, `refused by the site (${err.status ?? 'captcha'}), no fallback`);
  }

  const hostOf = (url: string) => { try { return new URL(url).host; } catch { return 'invalid-url'; } };
  const budgetOf = (name: CrawlProviderName, platform: string) => (name !== 'scrape-do' && limits ? { budget: limits.usage(platform) } : {});

  function failed(e: unknown, name: CrawlProviderName, request: CrawlRequest, isFallback: boolean, started: number): CrawlError {
    const err = e instanceof CrawlError ? e
      : new CrawlError({ category: 'network', provider: name, message: `Unexpected ${name} failure`, original: e instanceof Error ? e : undefined });
    metrics.record({
      platform: request.platform, provider: name, host: hostOf(request.url), ok: false, isFallback, durationMs: now() - started, retries: err.retries,
      status: err.status, error: err.category, proxyId: err.proxyId, credits: err.credits, tally: err.tally, ...budgetOf(name, request.platform),
    });
    return err;
  }

  /**
   * Scrape.do's turn in the shared rate limit. A platform that is on Scrape.do keeps its own way with refusals, so only
   * a fallback also waits for the pause that a refusal of our own requests caused.
   */
  function spaced(request: CrawlRequest, isFallback: boolean): Pick<CrawlRequest, 'beforeAttempt'> {
    const { platform, signal } = request;
    if (!coordinator || (!isFallback && !config.forPlatform(platform).global.minIntervalMs)) return {};
    return { beforeAttempt: async () => {
      const pausedMs = await coordinator.reserve(platform, signal);
      if (pausedMs && isFallback) throw new CrawlError({ category: 'rate_limited', provider: 'scrape-do', retryAfterMs: pausedMs, message: `${platform} is paused: it refused a request of another process` });
    } };
  }

  async function run(name: CrawlProviderName, request: CrawlRequest, isFallback: boolean, slot: Slot | null): Promise<CrawlResponse> {
    const { platform } = request;
    const provider = providers[name];
    if (!provider) throw new CrawlError({ category: 'config', provider: name, message: `Crawl provider "${name}" is not available` });
    const breaker = breakerFor(platform, name);
    const started = now();
    if (breaker && breaker.openUntil > started) {
      throw new CrawlError({
        category: 'circuit_open', provider: name, retryable: true, outage: breaker.outage,
        message: `${platform} paused for ${name}: ${breaker.outage ? `${breaker.failures} failed pages in a row` : 'the site refused us or its pages are unusable'} (resumes in ${Math.ceil((breaker.openUntil - started) / 1000)} s)`,
      });
    }
    // After the pause one request tests the site while the others keep waiting
    slot?.using(name);
    const isTest = !!breaker?.tripped;
    const testUntil = started + config.breakerCooldownMs;
    if (breaker && isTest) breaker.openUntil = testUntil;
    // A page that was already under way when the site refused us does not end the rest
    const close = () => { if (breaker && (!breaker.tripped || isTest)) Object.assign(breaker, healthy()); };

    try {
      const res = await provider.fetch({ ...request, ...(isFallback ? { stopOnRefusal: true } : {}), ...(name === 'scrape-do' ? spaced(request, isFallback) : {}) });
      if (isFallback && res.finalUrl !== request.url) {
        try {
          await providers['internal-http']?.authorize?.({ platform, url: res.finalUrl, signal: request.signal });
        } catch (e) {
          throw e instanceof CrawlError ? Object.assign(e, { credits: res.credits, tally: res.tally }) : e;
        }
      }
      close();
      metrics.record({
        platform, provider: name, host: hostOf(request.url), ok: true, isFallback, durationMs: res.durationMs, retries: res.retries,
        status: res.status, proxyId: res.proxyId, credits: res.credits, tally: res.tally, ...budgetOf(name, platform),
      });
      return res;
    } catch (e) {
      const err = failed(e, name, request, isFallback, started);
      if (err.category === 'not_found') close(); // the site answers normally
      else if (breaker && (NEUTRAL.has(err.category) || err instanceof CoordinationError)) {
        if (isTest && breaker.openUntil === testUntil) breaker.openUntil = 0; // told us nothing: the next request tests again
      } else if (breaker && !(err.category === 'rate_limited' && err.status === undefined)) { // without a status: still waiting, nothing was sent
        breaker.failures++;
        breaker.outage &&= canFallBack(err);
        pauseFor(err, platform, breaker);
        if (breaker.failures >= config.breakerFailures) rest(breaker, platform, config.breakerCooldownMs, `${breaker.failures} failed pages in a row`);
      }
      // Refused through the fallback: our own client must not simply carry on
      const { provider: main } = config.forPlatform(platform);
      const own = isFallback ? breakerFor(platform, main) : null;
      if (own && isRefusal(err.category)) {
        own.outage = false;
        pauseFor(err, platform, own);
      }
      throw err;
    }
  }

  async function fetchPage(request: CrawlRequest, slot: Slot | null): Promise<CrawlResponse> {
    const { provider, fallback } = config.forPlatform(request.platform);
    // Checked before the breaker: a URL we may not fetch must not reach the fallback while our client is resting
    if (provider !== 'scrape-do') {
      const started = now();
      try {
        await providers[provider]?.authorize?.(request);
      } catch (e) {
        throw failed(e, provider, request, false, started);
      }
    }
    const repeatable = (request.method ?? 'GET') === 'GET' || !!request.idempotent;
    try {
      return await run(provider, request, false, slot);
    } catch (e) {
      if (!fallback || !repeatable || request.signal?.aborted || !(e instanceof CrawlError) || !canFallBack(e)) throw e;
      // Another page was refused in the meantime
      const own = breakerFor(request.platform, provider);
      if (own && own.openUntil > now() && !own.outage) throw e;
      return run(fallback, request, true, slot);
    }
  }

  return {
    async fetch(request) {
      const { platform, signal } = request;
      assertEnabled(config, platform);
      if (!coordinator) return fetchPage(request, null);
      const { provider } = config.forPlatform(platform);
      const started = now();
      let slot: Slot;
      try {
        slot = await coordinator.acquire(platform, signal);
      } catch (e) {
        throw failed(e, provider, request, false, started);
      }
      try {
        // Without its lease the page has to stop: another process may already be using the slot
        return await fetchPage({ ...request, signal: signal ? AbortSignal.any([signal, slot.signal]) : slot.signal }, slot);
      } catch (e) {
        if (slot.lost && !signal?.aborted) throw new CoordinationError('lease_lost', `${platform}: the global slot could not be kept, so the request was ended`);
        throw e;
      } finally {
        await slot.release();
      }
    },
  };
}
