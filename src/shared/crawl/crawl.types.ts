import type { PageKind } from '../scrapedo/scrapedo.profiles';

/**
 * The contract every page source implements: our own HTTP client, our own browser (off unless CRAWL_BROWSER_ENABLED) and
 * Scrape.do.
 */
export type CrawlProviderName = 'internal-http' | 'scrape-do' | 'playwright';

export type CrawlMethod = 'GET' | 'POST';

export interface CrawlPageCheck {
  /** Which option ladder Scrape.do uses for this page */
  kind: PageKind;
  /** The page holds the data the caller needs. A provider never returns a page this rejects. */
  isUsable?: (body: string, finalUrl: string) => boolean;
}

export type BrowserWaitUntil = 'domcontentloaded' | 'load' | 'networkidle';
export interface BrowserWait {
  until: BrowserWaitUntil;
  /** CSS selector of an element that must exist */
  selector: string | null;
}

export interface CrawlRequest {
  /** Key of the platform's settings (crawl.config.ts), e.g. "amazon" */
  platform: string;
  url: string;
  method?: CrawlMethod;
  headers?: Record<string, string>;
  /** Added to the URL's own query string */
  query?: Record<string, string | number | boolean>;
  body?: string;
  /** Per attempt, response body included. Default: the platform's setting. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** A POST is sent once (no retry, no fallback) unless repeating it is known to be harmless. */
  idempotent?: boolean;
  page?: CrawlPageCheck;
  /** Our browser only: when the page counts as ready. Default: the platform's setting. */
  wait?: Partial<BrowserWait>;
  /** Set for a fallback: a refusal ends the fetch, the provider may not go on to other options or IP addresses */
  stopOnRefusal?: boolean;
  /** Scrape.do only: awaited before each attempt (the shared rate limit). Our own providers do this in crawl.limits.ts. */
  beforeAttempt?: () => Promise<void>;
}

/** What one fetch sent, counted per request: a 429 that was retried successfully still shows up here. */
export interface CrawlTally {
  /** Requests sent (retries and redirect hops included, robots.txt not) */
  requests: number;
  http403: number;
  http429: number;
  timeouts: number;
  /** Time spent on those requests, without waiting for our own limits */
  requestMs: number;
}

export interface CrawlResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  finalUrl: string;
  provider: CrawlProviderName;
  durationMs: number;
  /** Requests sent again after a temporary failure */
  retries: number;
  /** Non-sensitive id of the proxy used, if any */
  proxyId?: string;
  /** Provider credits charged (Scrape.do only) */
  credits?: number;
  tally?: CrawlTally;
}

export interface CrawlProvider {
  readonly name: CrawlProviderName;
  /** Resolves with a usable 2xx response; every failure rejects with a CrawlError. */
  fetch(request: CrawlRequest): Promise<CrawlResponse>;
  /** Rejects when the platform's access policy (crawl.policy.ts) does not allow the URL. May read robots.txt. */
  authorize?(request: Pick<CrawlRequest, 'platform' | 'url' | 'query' | 'signal'>): Promise<void>;
}
