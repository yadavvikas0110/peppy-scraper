import { connectRedis } from '../redis/redis.client';
import { createScrapeDoClient } from '../scrapedo/scrapedo.client';
import {
  ProfiledFetchOptions, ScrapeDoAccountError, ScrapeDoCircuitOpenError, ScrapeDoNotFoundError, ScrapeDoUnreadablePageError, sharedProfiledFetcher,
} from '../scrapedo/scrapedo.fetcher';
import { profileForUrl } from '../scrapedo/scrapedo.profiles';
import { loadCrawlConfig } from './crawl.config';
import { createCoordinator, Held, LockedJob } from './crawl.coordination';
import { CoordinationError, CrawlError } from './crawl.errors';
import { createCrawlLimits } from './crawl.limits';
import { CrawlCounters, createCrawlMetrics, formatCrawlEvent } from './crawl.metrics';
import { fixedProxySource, parseProxyUrl } from './crawl.proxy';
import { createCrawlRouter } from './crawl.router';
import type { CrawlRequest, CrawlResponse } from './crawl.types';
import { createHttpTransport } from './http.transport';
import { createInternalHttpProvider } from './internal-http.provider';
import { createPlaywrightProvider } from './playwright.provider';
import { createScrapeDoProvider } from './scrapedo.provider';

/**
 * Where the shopping and grocery pipelines get their pages. Same call shape as the Scrape.do profiled fetcher they
 * used before, with the provider chosen per platform behind it.
 */

export interface PageFetchOptions extends ProfiledFetchOptions {
  /** Settings to use when the host alone does not tell the pipeline (Carrefour shopping / Carrefour Now) */
  platform?: string;
}

export interface PageFetcher {
  fetch(url: string, opts: PageFetchOptions): Promise<{ html: string; finalUrl: string }>;
}

/**
 * The errors the pipelines already act on (stop the run, pause the platform, drop the product). They are named after
 * Scrape.do but mean the same for any provider; Scrape.do's and the worker budget's own errors pass through untouched.
 */
export function toPipelineError(e: unknown): unknown {
  if (!(e instanceof CrawlError)) return e;
  if (e.original) return e.original;
  // Our other processes are using the platform normally: this one page failed, the platform is not paused
  if (e instanceof CoordinationError && e.reason === 'busy') return e;
  switch (e.category) {
    case 'budget': case 'config': case 'account': return new ScrapeDoAccountError(e.message);
    case 'not_found': return new ScrapeDoNotFoundError(e.message);
    case 'unusable': return new ScrapeDoUnreadablePageError(e.message);
    // Platform-wide: pause it and leave its products untouched. One disallowed or login URL is an ordinary failed page.
    case 'blocked': case 'rate_limited': case 'circuit_open': case 'disabled': case 'policy_unknown': case 'unavailable': return new ScrapeDoCircuitOpenError(e.message);
    default: return e;
  }
}

export function createPageFetcher(getRouter: () => { fetch(request: CrawlRequest): Promise<CrawlResponse> }): PageFetcher {
  return {
    async fetch(url, { platform, signal, ...page }) {
      try {
        const res = await getRouter().fetch({ platform: platform ?? profileForUrl(url)?.key ?? 'default', url, signal, page });
        return { html: res.body, finalUrl: res.finalUrl };
      } catch (e) {
        throw toPipelineError(e);
      }
    },
  };
}

export type CrawlEnvironment = ReturnType<typeof createCrawlEnvironment>;

/** Everything wired from the environment. */
export function createCrawlEnvironment(env: NodeJS.ProcessEnv = process.env, logger: Pick<Console, 'log' | 'warn'> = console, options: { maxRequests?: number } = {}) {
  const config = loadCrawlConfig(env);
  const { distributed } = config;
  // Connects in the background; until Redis answers, no request is let through
  const coordinator = distributed ? createCoordinator({ redis: connectRedis(distributed.redis, logger), settings: distributed, config, logger }) : undefined;
  if (coordinator) logger.log(`[crawl] coordination=on worker=${coordinator.workerId} prefix=${distributed!.keyPrefix}`);
  const limits = createCrawlLimits(config, { global: coordinator, maxRequests: options.maxRequests });
  // Plain Scrape.do successes and failures were never logged per page; they are only counted, unless asked for
  const logAll = env.CRAWL_LOG_ALL === 'true';
  const metrics = createCrawlMetrics([e => {
    if (logAll || e.isFallback || e.provider !== 'scrape-do') logger.log(formatCrawlEvent(e));
  }]);
  const proxies = config.proxy ? fixedProxySource(parseProxyUrl(config.proxy.url, config.proxy.id), config.proxy.maxConnections) : undefined;
  const transport = createHttpTransport();
  const http = createInternalHttpProvider({ config, limits, proxies, transport });
  // Starts no browser before the first page asks for one
  const browser = config.browser ? createPlaywrightProvider({ config, browser: config.browser, limits, proxies, transport, http, logger }) : undefined;
  const router = createCrawlRouter({
    config, limits, metrics, logger, coordinator,
    providers: {
      'internal-http': http,
      ...(browser ? { playwright: browser } : {}),
      'scrape-do': createScrapeDoProvider({ pages: sharedProfiledFetcher(), client: createScrapeDoClient() }),
    },
  });
  return {
    fetch: router.fetch,
    /** State of our browsers; null while they are switched off */
    browsers: () => browser?.stats() ?? null,
    /** Limits and locks shared with the other processes; undefined while switched off */
    coordinator,
    async close() {
      await browser?.close();
      await coordinator?.close();
      await transport.close();
    },
    usage: (): CrawlUsage => Object.fromEntries(Object.entries(metrics.snapshot()).map(([key, counters]) => {
      const [platform, provider] = key.split('/');
      // The budget is one per platform, so it is reported once
      const main = config.forPlatform(platform).provider;
      return [key, provider !== 'scrape-do' && (main === 'scrape-do' || main === provider) ? { ...counters, budgetUsed: limits.sent(platform) } : counters];
    })),
  };
}

/** Counters by "platform/provider". budgetUsed: requests counted against our own limits, robots.txt included. */
export type CrawlUsage = Record<string, CrawlCounters & { budgetUsed?: number }>;

let shared: CrawlEnvironment | null = null;
/** One per process, so limits, breakers and counters are shared. Created on first use, after .env is loaded. */
export function sharedCrawl(): CrawlEnvironment {
  return (shared ??= createCrawlEnvironment());
}

/** Counters of this process so far; empty when nothing was fetched yet. */
export const crawlUsage = (): CrawlUsage => shared?.usage() ?? {};

/** Ends our browsers and connections. The next fetch would start new ones. */
export async function closeSharedCrawl(): Promise<void> {
  const crawl = shared;
  shared = null;
  await crawl?.close();
}

const isDistributed = () => !['', 'false'].includes(process.env.CRAWL_DISTRIBUTED_LIMITER_ENABLED?.trim() ?? '');

/** At program start: checks the settings and shows the process in the worker list. Does nothing while the shared limits are off. */
export function startSharedCrawl(): void {
  if (isDistributed()) sharedCrawl();
}

const NO_LOCK: Held = { signal: new AbortController().signal, lost: false, release: async () => {} };

/**
 * One run of `job` for each scope across all servers; null when another process has one of them. Rejects without Redis: a
 * job that cannot be locked is not started. While the shared limits are off there is nothing to lock, and the lock
 * files of the jobs apply alone, as before.
 */
export async function takeJobLock(job: LockedJob, scopes: readonly string[]): Promise<Held | null> {
  const coordinator = isDistributed() ? sharedCrawl().coordinator : undefined;
  return coordinator ? coordinator.lock(job, scopes) : NO_LOCK;
}

/** Runs `job` under its lock, or answers null like the jobs do when their lock file is taken. `onLost` must make it stop. */
export async function withJobLock<T>(job: LockedJob, scopes: readonly string[], onLost: () => void, run: () => Promise<T>): Promise<T | null> {
  const lock = await takeJobLock(job, scopes);
  if (!lock) return null;
  lock.signal.addEventListener('abort', onLost, { once: true });
  try { return await run(); } finally {
    lock.signal.removeEventListener('abort', onLost);
    await lock.release();
  }
}

const pageFetcher = createPageFetcher(sharedCrawl);
export const sharedPageFetcher = (): PageFetcher => pageFetcher;
