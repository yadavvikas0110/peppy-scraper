import type { CrawlProviderName, CrawlTally } from './crawl.types';

export type CrawlErrorCategory =
  | 'config'        // our settings or request are wrong
  | 'account'       // the provider refused our account (token, credits)
  | 'budget'        // our own request budget is used up
  | 'cancelled'     // the caller aborted
  | 'disabled'      // the platform is switched off (CRAWL_ENABLED)
  | 'disallowed'    // robots.txt or our own allowed domains and paths exclude the URL
  | 'policy_unknown' // robots.txt could not be read, and the platform requires it
  | 'auth'          // target 401 or a login page
  | 'blocked'       // target 403, a captcha or an anti-bot page
  | 'rate_limited'  // 429
  | 'not_found'     // 404 / 410
  | 'client_error'  // any other 4xx
  | 'server_error'  // 5xx
  | 'timeout'
  | 'network'
  | 'proxy'         // the proxy refused or could not be reached
  | 'unavailable'   // our own browser (crashed, no free slot, too little memory) or the shared limits in Redis could not be used
  | 'unusable'      // delivered, but without the expected data
  | 'circuit_open'; // the platform is paused after repeated failures

export interface CrawlErrorInit {
  category: CrawlErrorCategory;
  message: string;
  provider: CrawlProviderName;
  retryable?: boolean;
  status?: number;
  retryAfterMs?: number;
  retries?: number;
  proxyId?: string;
  credits?: number;
  /** circuit_open: only temporary failures led to the pause, so the fallback may serve meanwhile */
  outage?: boolean;
  /** The provider's or budget's own error, which existing pipelines recognise by class or name. */
  original?: Error;
}

/** Messages are built from categories, codes and hosts only, never from raw library errors (these can hold credentials). */
export class CrawlError extends Error {
  readonly category: CrawlErrorCategory;
  readonly provider: CrawlProviderName;
  /** The same request may work later */
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly original?: Error;
  retries: number;
  proxyId?: string;
  readonly outage: boolean;
  credits?: number;
  tally?: CrawlTally;

  constructor(init: CrawlErrorInit) {
    super(init.message);
    this.name = 'CrawlError';
    this.category = init.category;
    this.provider = init.provider;
    this.retryable = init.retryable ?? false;
    this.status = init.status;
    this.retryAfterMs = init.retryAfterMs;
    this.retries = init.retries ?? 0;
    this.proxyId = init.proxyId;
    this.original = init.original;
    this.outage = init.outage ?? false;
    this.credits = init.credits;
  }
}

/**
 * The limits shared through Redis did not let the request go. Says nothing about the site, and never has a fallback.
 *   redis       Redis cannot be used, so the limits cannot be checked
 *   busy        other requests kept all global slots for too long
 *   lease_lost  the slot could not be kept, so the running request was ended
 */
export class CoordinationError extends CrawlError {
  constructor(readonly reason: 'redis' | 'busy' | 'lease_lost', message: string) {
    super({ category: 'unavailable', provider: 'internal-http', message });
    this.name = 'CoordinationError';
  }
}

/** The site said no to us: a block, a captcha, a login wall or a rate limit. */
export function isRefusal(category: CrawlErrorCategory): boolean {
  return category === 'blocked' || category === 'auth' || category === 'rate_limited';
}

/** Our own decision not to send the request */
export const POLICY_CATEGORIES: ReadonlySet<CrawlErrorCategory> = new Set(['disabled', 'disallowed', 'policy_unknown']);

/** Outages of the site, the network or the proxy. Everything else has no fallback, categories added later included. */
const TRANSIENT: ReadonlySet<CrawlErrorCategory> = new Set(['server_error', 'timeout', 'network', 'proxy']);

/**
 * A fallback bridges an outage. It is never a way around a refusal, a rate limit or our own rules: fetching the same page
 * through other IP addresses would be exactly that. A 5xx with Retry-After asks us to wait, so it has none either.
 */
export function canFallBack(e: CrawlError): boolean {
  if (e.category === 'circuit_open') return e.outage;
  return TRANSIENT.has(e.category) && e.retryable && e.retryAfterMs === undefined;
}
