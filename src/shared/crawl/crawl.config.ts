import * as os from 'os';
import { loadRedisSettings, RedisSettings } from '../redis/redis.client';
import { SCRAPE_DO_PROFILES } from '../scrapedo/scrapedo.profiles';
import { CrawlError } from './crawl.errors';
import type { BrowserWait, BrowserWaitUntil, CrawlProviderName } from './crawl.types';

/**
 * Which provider fetches each platform, and the limits of our own HTTP client and browser. The only place that reads CRAWL_*.
 *
 * Every setting takes one value for all platforms, per-platform values, or both:
 *   CRAWL_PROVIDER=amazon:internal-http            Amazon through our client, everything else unchanged
 *   CRAWL_HTTP_CONCURRENCY=2,amazon:4              2 at once per platform, 4 for Amazon
 * With nothing set, every platform stays on Scrape.do exactly as before.
 */

export interface PlatformCrawlSettings {
  provider: CrawlProviderName;
  fallback: CrawlProviderName | null;
  /** Per attempt, response body included */
  timeoutMs: number;
  connectTimeoutMs: number;
  maxRetries: number;
  /** Requests at once for this platform in this process */
  concurrency: number;
  /** Least time between two request starts for this platform in this process */
  minIntervalMs: number;
  /** Requests per UTC day in this process; null = no cap */
  dailyBudget: number | null;
  useProxy: boolean;
  /** false: nothing is fetched for this platform, by any provider */
  enabled: boolean;
  /** Hosts our own client may contact, subdomains included. null = the platform's own (scrapedo.profiles.ts) */
  allowedDomains: readonly string[] | null;
  /** robots.txt-style patterns ("/dp/", "/s?"). null = any path */
  allowedPaths: readonly string[] | null;
  robots: RobotsMode;
  browser: PlatformBrowserSettings;
  /** Limits of all processes on all servers together; used only while `distributed` is on */
  global: { concurrency: number; minIntervalMs: number };
}

/** Coordination of all crawler processes through Redis (crawl.coordination.ts) */
export interface DistributedSettings {
  redis: RedisSettings;
  keyPrefix: string;
  /** A slot of a process that crashed is free again after this time */
  leaseTtlMs: number;
  lockTtlMs: number;
  /** Longest wait for a global slot, counted from when a request is next in line in its process */
  acquireTimeoutMs: number;
  heartbeatMs: number;
  /** Name of this server in the worker list */
  serverId: string;
}

export interface PlatformBrowserSettings {
  /** Pages open at once for this platform in this process */
  concurrency: number;
  /** For one page: navigation, scripts and wait condition, without the time spent waiting for our own limits */
  timeoutMs: number;
  maxRetries: number;
  wait: BrowserWait;
  /** Other hosts whose scripts, styles and data a page may load, subdomains included. Never opened as a page. */
  resourceDomains: readonly string[];
  /** Requests one page may cause, its own included */
  maxRequestsPerPage: number;
}

/** Limits of our own browsers in this process */
export interface BrowserLimits {
  maxBrowsers: number;
  /** Per browser */
  maxContexts: number;
  /** Per context. All pages of a context belong to one platform and share its cookies. */
  maxPages: number;
  /** Pages at work at once, all browsers together */
  maxNavigations: number;
  /** A browser without pages is closed after this time */
  idleMs: number;
  /** Pages after which a browser is replaced */
  maxUses: number;
  /** Memory of one browser with all its processes, above which it is replaced; at 1.5 times this it is ended at once */
  maxMemoryMb: number;
  /** Memory the server must have left, or no page is opened. 0 = do not check */
  minFreeMemoryMb: number;
  /** Longest wait for a free page */
  queueMs: number;
  sandbox: boolean;
  /** An installed Chromium or Chrome instead of Playwright's own */
  executablePath: string | null;
}

/**
 * required  obey robots.txt; when it cannot be read, fetch nothing (default)
 * optional  obey robots.txt; when it cannot be read, continue
 * ignore    do not read it (only with the site's written permission)
 */
export type RobotsMode = 'required' | 'optional' | 'ignore';

export interface CrawlConfig {
  forPlatform(platform: string): PlatformCrawlSettings;
  /** Requests at once for all platforms together in this process */
  totalConcurrency: number;
  userAgent: string;
  robotsTtlMs: number;
  /** How long an unreadable robots.txt is remembered before it is asked for again */
  robotsRetryMs: number;
  /** Product token whose robots.txt group applies to us; "*" = the general group */
  robotsAgent: string;
  breakerFailures: number;
  breakerCooldownMs: number;
  /** How long a platform rests after a 403 or captcha */
  refusalPauseMs: number;
  proxy: { url: string; id: string; maxConnections: number } | null;
  /** null = switched off (default) */
  browser: BrowserLimits | null;
  /** null = switched off (default): only the limits of each process apply */
  distributed: DistributedSettings | null;
}

/** Scrape.do profile keys, plus Carrefour's grocery pages (same host as its shopping pages, separate pipeline). */
export const CRAWL_PLATFORMS: readonly string[] = [...Object.keys(SCRAPE_DO_PROFILES), 'carrefour-now', 'default'];

const AVAILABLE: readonly CrawlProviderName[] = ['internal-http', 'scrape-do', 'playwright'];
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const bad = (message: string) => new CrawlError({ category: 'config', provider: 'internal-http', message });

type Parse<T> = (raw: string, name: string) => T;

/** "2,amazon:4" → platform => 4 for amazon, 2 for the others */
function setting<T>(env: NodeJS.ProcessEnv, name: string, fallback: T, parse: Parse<T>): (platform: string) => T {
  let general = fallback;
  const own = new Map<string, T>();
  for (const part of (env[name] ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const at = part.indexOf(':');
    if (at < 0) { general = parse(part, name); continue; }
    const platform = part.slice(0, at).trim().toLowerCase();
    if (!CRAWL_PLATFORMS.includes(platform)) throw bad(`${name}: unknown platform "${platform}" (known: ${CRAWL_PLATFORMS.join(', ')})`);
    own.set(platform, parse(part.slice(at + 1).trim(), name));
  }
  return platform => (own.has(platform) ? own.get(platform)! : general);
}

const int = (min: number, max: number): Parse<number> => (raw, name) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${name} must be a whole number from ${min} to ${max}`);
  return n;
};

const provider: Parse<CrawlProviderName> = (raw, name) => {
  const p = AVAILABLE.find(a => a === raw.toLowerCase().replace(/^scrapedo$/, 'scrape-do'));
  if (!p) throw bad(`${name}: provider "${raw}" is not available (use ${AVAILABLE.join(', ')})`);
  return p;
};

const flag: Parse<boolean> = (raw, name) => {
  if (raw !== 'true' && raw !== 'false') throw bad(`${name} must be true or false`);
  return raw === 'true';
};

const robotsMode: Parse<RobotsMode> = (raw, name) => {
  if (raw !== 'required' && raw !== 'optional' && raw !== 'ignore') throw bad(`${name} must be required, optional or ignore`);
  return raw;
};

/** "a|b" → checked list */
const list = (valid: RegExp, what: string): Parse<string[]> => (raw, name) => {
  const items = raw.split('|').map(s => s.trim()).filter(Boolean);
  if (!items.length || items.some(i => !valid.test(i))) throw bad(`${name}: "${raw}" is not a list of ${what}`);
  return items;
};
const domains = list(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'domains (amazon.ae|www.amazon.ae)');
const waitUntil: Parse<BrowserWaitUntil> = (raw, name) => {
  if (raw !== 'domcontentloaded' && raw !== 'load' && raw !== 'networkidle') throw bad(`${name} must be domcontentloaded, load or networkidle`);
  return raw;
};
const paths = list(/^\/\S*$/, 'paths (/dp/|/s?)');

const single = (env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number =>
  env[name]?.trim() ? int(min, max)(env[name]!.trim(), name) : fallback;

function browserLimits(env: NodeJS.ProcessEnv): BrowserLimits {
  return {
    maxBrowsers: single(env, 'CRAWL_BROWSER_MAX_BROWSERS', 1, 1, 4),
    maxContexts: single(env, 'CRAWL_BROWSER_MAX_CONTEXTS', 2, 1, 10),
    maxPages: single(env, 'CRAWL_BROWSER_MAX_PAGES', 1, 1, 5),
    maxNavigations: single(env, 'CRAWL_BROWSER_MAX_NAVIGATIONS', 2, 1, 20),
    idleMs: single(env, 'CRAWL_BROWSER_IDLE_MS', 60_000, 1000, 3_600_000),
    maxUses: single(env, 'CRAWL_BROWSER_MAX_USES', 100, 1, 10_000),
    maxMemoryMb: single(env, 'CRAWL_BROWSER_MAX_MEMORY_MB', 1000, 300, 16_000),
    minFreeMemoryMb: single(env, 'CRAWL_BROWSER_MIN_FREE_MB', 1024, 0, 64_000),
    queueMs: single(env, 'CRAWL_BROWSER_QUEUE_MS', 120_000, 1000, 600_000),
    sandbox: env.CRAWL_BROWSER_SANDBOX?.trim() ? flag(env.CRAWL_BROWSER_SANDBOX.trim(), 'CRAWL_BROWSER_SANDBOX') : true,
    executablePath: env.CRAWL_BROWSER_PATH?.trim() || null,
  };
}

function distributedSettings(env: NodeJS.ProcessEnv): DistributedSettings {
  // A misspelled limit must not silently become the default
  for (const name of Object.keys(env)) {
    if (/^CRAWL_GLOBAL_(CONCURRENCY|MIN_INTERVAL_MS)_/.test(name)) throw bad(`${name} is not a setting: write CRAWL_GLOBAL_CONCURRENCY=2,amazon:1`);
  }
  let redis: RedisSettings;
  try { redis = loadRedisSettings(env); } catch (e) { throw bad(`CRAWL_DISTRIBUTED_LIMITER_ENABLED=true: ${(e as Error).message}`); }
  const text = (name: string, fallback: string, valid: RegExp) => {
    const value = env[name]?.trim() || fallback;
    if (!valid.test(value)) throw bad(`${name} may only contain letters, digits and : . _ - (at most 80)`);
    return value;
  };
  const leaseTtlMs = single(env, 'CRAWL_REDIS_LEASE_TTL_MS', 120_000, 15_000, 600_000);
  const lockTtlMs = single(env, 'CRAWL_REDIS_LOCK_TTL_MS', 120_000, 15_000, 3_600_000);
  if (redis.timeoutMs * 6 > Math.min(leaseTtlMs, lockTtlMs)) throw bad('REDIS_TIMEOUT_MS is too long: a lease must allow several attempts to renew it (at most a sixth of the lease and lock TTL)');
  return {
    redis, leaseTtlMs, lockTtlMs,
    keyPrefix: text('CRAWL_REDIS_KEY_PREFIX', 'peppy:crawl', /^[\w:.-]{1,80}$/),
    acquireTimeoutMs: single(env, 'CRAWL_REDIS_ACQUIRE_TIMEOUT_MS', 120_000, 1000, 3_600_000),
    heartbeatMs: single(env, 'CRAWL_REDIS_HEARTBEAT_MS', 10_000, 1000, 300_000),
    serverId: text('CRAWL_SERVER_ID', os.hostname().replace(/[^\w:.-]/g, '-').slice(0, 80) || 'server', /^[\w:.-]{1,80}$/),
  };
}

export function loadCrawlConfig(env: NodeJS.ProcessEnv = process.env): CrawlConfig {
  const providerOf = setting(env, 'CRAWL_PROVIDER', 'scrape-do' as CrawlProviderName, provider);
  const fallbackOf = setting<CrawlProviderName | null | undefined>(env, 'CRAWL_FALLBACK', undefined,
    (raw, name) => (raw.toLowerCase() === 'none' ? null : provider(raw, name)));
  const timeoutMs = setting(env, 'CRAWL_HTTP_TIMEOUT_MS', 30_000, int(1000, 120_000));
  const connectTimeoutMs = setting(env, 'CRAWL_HTTP_CONNECT_TIMEOUT_MS', 10_000, int(500, 60_000));
  const maxRetries = setting(env, 'CRAWL_HTTP_MAX_RETRIES', 2, int(0, 5));
  const concurrency = setting(env, 'CRAWL_HTTP_CONCURRENCY', 2, int(1, 50));
  const minIntervalMs = setting(env, 'CRAWL_HTTP_MIN_INTERVAL_MS', 1000, int(0, 600_000));
  const dailyBudget = setting<number | null>(env, 'CRAWL_HTTP_DAILY_BUDGET', null, int(1, 10_000_000));

  const enabled = setting(env, 'CRAWL_ENABLED', true, flag);
  const allowedDomains = setting<string[] | null>(env, 'CRAWL_ALLOWED_DOMAINS', null, domains);
  const allowedPaths = setting<string[] | null>(env, 'CRAWL_ALLOWED_PATHS', null, paths);
  const robots = setting<RobotsMode>(env, 'CRAWL_ROBOTS', 'required', robotsMode);

  const browserConcurrency = setting(env, 'CRAWL_BROWSER_CONCURRENCY', 1, int(1, 10));
  const browserTimeoutMs = setting(env, 'CRAWL_BROWSER_TIMEOUT_MS', 45_000, int(3000, 180_000));
  const browserRetries = setting(env, 'CRAWL_BROWSER_MAX_RETRIES', 1, int(0, 3));
  const browserUntil = setting<BrowserWaitUntil>(env, 'CRAWL_BROWSER_WAIT_UNTIL', 'load', waitUntil);
  const browserSelector = setting<string | null>(env, 'CRAWL_BROWSER_WAIT_SELECTOR', null, raw => raw);
  const resourceDomains = setting<string[]>(env, 'CRAWL_BROWSER_RESOURCE_DOMAINS', [], domains);
  const maxRequestsPerPage = setting(env, 'CRAWL_BROWSER_MAX_REQUESTS_PER_PAGE', 60, int(1, 500));
  const browser = env.CRAWL_BROWSER_ENABLED?.trim() && flag(env.CRAWL_BROWSER_ENABLED.trim(), 'CRAWL_BROWSER_ENABLED') ? browserLimits(env) : null;
  for (const p of CRAWL_PLATFORMS) {
    if (providerOf(p) !== 'playwright' && fallbackOf(p) !== 'playwright') continue;
    if (!browser) throw bad(`${p} is set to playwright, which is switched off (CRAWL_BROWSER_ENABLED=true switches it on)`);
    // Our default imitates a desktop browser. A real browser of ours has to say whose it is.
    if (!env.CRAWL_HTTP_USER_AGENT?.trim()) throw bad(`${p} is set to playwright: CRAWL_HTTP_USER_AGENT must say who we are`);
  }

  const globalConcurrency = setting(env, 'CRAWL_GLOBAL_CONCURRENCY', 2, int(1, 500));
  const globalIntervalMs = setting<number | null>(env, 'CRAWL_GLOBAL_MIN_INTERVAL_MS', null, int(0, 600_000));
  const distributed = env.CRAWL_DISTRIBUTED_LIMITER_ENABLED?.trim() && flag(env.CRAWL_DISTRIBUTED_LIMITER_ENABLED.trim(), 'CRAWL_DISTRIBUTED_LIMITER_ENABLED')
    ? distributedSettings(env) : null;

  const proxied = new Set((env.CRAWL_PROXY_PLATFORMS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  for (const p of proxied) if (!CRAWL_PLATFORMS.includes(p)) throw bad(`CRAWL_PROXY_PLATFORMS: unknown platform "${p}"`);
  const proxyUrl = env.CRAWL_PROXY_URL?.trim();
  if (proxied.size && !proxyUrl) throw bad('CRAWL_PROXY_PLATFORMS is set but CRAWL_PROXY_URL is not');

  return {
    browser, distributed,
    totalConcurrency: single(env, 'CRAWL_HTTP_TOTAL_CONCURRENCY', 20, 1, 500),
    userAgent: env.CRAWL_HTTP_USER_AGENT?.trim() || DEFAULT_USER_AGENT,
    robotsTtlMs: single(env, 'CRAWL_ROBOTS_TTL_MS', 24 * 3_600_000, 60_000, 7 * 24 * 3_600_000),
    robotsRetryMs: single(env, 'CRAWL_ROBOTS_RETRY_MS', 5 * 60_000, 1000, 24 * 3_600_000),
    robotsAgent: env.CRAWL_ROBOTS_AGENT?.trim() || '*',
    breakerFailures: single(env, 'CRAWL_BREAKER_FAILURES', 5, 1, 1000),
    refusalPauseMs: single(env, 'CRAWL_REFUSAL_PAUSE_MS', 3_600_000, 60_000, 7 * 24 * 3_600_000),
    breakerCooldownMs: single(env, 'CRAWL_BREAKER_COOLDOWN_MS', 5 * 60_000, 1000, 24 * 3_600_000),
    proxy: proxied.size && proxyUrl
      ? { url: proxyUrl, id: env.CRAWL_PROXY_ID?.trim() || 'proxy-1', maxConnections: single(env, 'CRAWL_PROXY_MAX_CONNECTIONS', 10, 1, 1000) }
      : null,
    forPlatform(platform) {
      const primary = providerOf(platform);
      const configured = fallbackOf(platform);
      // Scrape.do backs up our own client unless told otherwise; Scrape.do itself has no fallback by default
      const fallback = configured === undefined ? (primary === 'scrape-do' ? null : 'scrape-do') : configured;
      return {
        provider: primary,
        fallback: fallback === primary ? null : fallback,
        timeoutMs: timeoutMs(platform), connectTimeoutMs: connectTimeoutMs(platform), maxRetries: maxRetries(platform),
        concurrency: concurrency(platform), minIntervalMs: minIntervalMs(platform), dailyBudget: dailyBudget(platform),
        useProxy: proxied.has(platform), enabled: enabled(platform),
        allowedDomains: allowedDomains(platform), allowedPaths: allowedPaths(platform), robots: robots(platform),
        browser: {
          concurrency: browserConcurrency(platform), timeoutMs: browserTimeoutMs(platform), maxRetries: browserRetries(platform),
          wait: { until: browserUntil(platform), selector: browserSelector(platform) },
          resourceDomains: resourceDomains(platform), maxRequestsPerPage: maxRequestsPerPage(platform),
        },
        global: {
          concurrency: globalConcurrency(platform),
          // Our own requests keep their distance across processes too; Scrape.do's are spaced only on request, as today
          minIntervalMs: globalIntervalMs(platform) ?? (primary === 'scrape-do' ? 0 : minIntervalMs(platform)),
        },
      };
    },
  };
}
