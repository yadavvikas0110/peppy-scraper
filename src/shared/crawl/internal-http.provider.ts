import type { CrawlConfig } from './crawl.config';
import { CrawlError } from './crawl.errors';
import { CrawlLimits, orAbort } from './crawl.limits';
import { assertAllowedHost, assertAllowedUrl, assertEnabled, createRobotsPolicy } from './crawl.policy';
import type { ProxyEndpoint, ProxyLease, ProxySource } from './crawl.proxy';
import { isLoginUrl } from './crawl.refusal';
import { withRetries } from './crawl.retry';
import {
  checkPage, checkStatus, classifyThrown, createHttpTransport, failureOf, HttpTransport, MAX_BODY_BYTES, pauseAfter, redirectTarget, targetOf,
} from './http.transport';
import type { CrawlProvider, CrawlRequest, CrawlResponse, CrawlTally } from './crawl.types';

/**
 * Our own HTTP client. It asks for a page like any client and takes no for an answer: a 401, 403, captcha or
 * challenge page is reported as such, never retried and never worked around. Before every request, redirects
 * included, the URL must pass the platform's access policy (crawl.policy.ts).
 */

const NAME = 'internal-http' as const;
const MAX_ROBOTS_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;
const failure = failureOf(NAME);

export interface InternalHttpDeps {
  config: CrawlConfig;
  limits: CrawlLimits;
  /** Needed when a platform has useProxy */
  proxies?: ProxySource;
  /** Shared with our browser, which then also closes it */
  transport?: HttpTransport;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export type InternalHttpProvider = CrawlProvider & Required<Pick<CrawlProvider, 'authorize'>> & {
  /** Like authorize, for a script or data request of a page: allowed paths describe pages, so they do not apply */
  authorizeResource(platform: string, url: URL, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
};

/** One request to one URL. `isRobots` skips the checks that only make sense for pages. */
interface Hop { request: CrawlRequest; url: URL; tally: CrawlTally; isRobots?: boolean }

/** `asGet`: the answer to a POST is fetched with GET */
class Redirect { constructor(readonly to: URL, readonly asGet: boolean) {} }

const emptyTally = (): CrawlTally => ({ requests: 0, http403: 0, http429: 0, timeouts: 0, requestMs: 0 });

export function createInternalHttpProvider(deps: InternalHttpDeps): InternalHttpProvider {
  const { config, limits, proxies } = deps;
  const transport = deps.transport ?? createHttpTransport();
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));

  /** Sends one request. Resolves with the page, or with the address it redirects to. */
  async function send({ request, url, tally, isRobots }: Hop, endpoint: ProxyEndpoint | undefined): Promise<CrawlResponse | Redirect> {
    const settings = config.forPlatform(request.platform);
    const timeoutMs = request.timeoutMs ?? settings.timeoutMs;
    const started = now();
    tally.requests++;
    try {
      const res = await transport.request({
        method: request.method, url, body: request.body, timeoutMs, connectTimeoutMs: settings.connectTimeoutMs, signal: request.signal, endpoint,
        maxBytes: isRobots ? MAX_ROBOTS_BYTES : MAX_BODY_BYTES,
        headers: {
          'user-agent': config.userAgent,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'en-US,en;q=0.9',
          ...Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
        },
      });
      const to = redirectTarget(res, url, failure);
      if (to) return new Redirect(to, res.status === 303 || (res.status < 303 && request.method === 'POST'));
      const body = res.text();
      checkStatus(failure, res, body, url.host, now(), !!endpoint);
      if (!isRobots) checkPage(failure, request, body, url.href, res.status);
      return {
        status: res.status, headers: Object.fromEntries(res.headers), body, finalUrl: url.href,
        provider: NAME, durationMs: now() - started, retries: 0, ...(endpoint ? { proxyId: endpoint.id } : {}),
      };
    } catch (e) {
      if (request.signal?.aborted) throw failure('cancelled', 'Request cancelled');
      const err = classifyThrown(failure, e, url.host, !!endpoint, timeoutMs);
      // Here, while this request still holds its slot, so that no queued request slips out in between
      const pauseMs = pauseAfter(err, config);
      if (pauseMs) limits.pause(request.platform, pauseMs);
      if (err.status === 403) tally.http403++;
      if (err.status === 429) tally.http429++;
      if (err.category === 'timeout') tally.timeouts++;
      throw err;
    } finally {
      tally.requestMs += now() - started;
    }
  }

  /** One request inside the platform's limits and, when it uses one, through a proxy */
  async function sendWithinLimits(hop: Hop): Promise<CrawlResponse | Redirect> {
    const { request, url } = hop;
    const { useProxy } = config.forPlatform(request.platform);
    let lease: ProxyLease | undefined;
    if (useProxy) {
      // Never fall back to a direct request: that would expose the server's own address
      if (!proxies) throw failure('config', `${request.platform} needs a proxy but none is configured`);
      lease = await orAbort(proxies.acquire({ platform: request.platform }), request.signal, late => late.release('cancelled'));
    }
    try {
      const res = await limits.run(request.platform, request.signal, () => send(hop, lease?.endpoint));
      lease?.release('ok');
      return res;
    } catch (e) {
      const err = classifyThrown(failure, e, url.host, !!lease);
      lease?.release(err.category);
      err.proxyId = lease?.endpoint.id;
      throw err;
    }
  }

  /** Follows redirects. `check` runs before each request, outside any slot, because it may have to read robots.txt. */
  async function follow(first: Hop, check: (url: URL) => Promise<void>): Promise<CrawlResponse> {
    let hop = first;
    for (let redirects = 0; ; redirects++) {
      await check(hop.url);
      const res = await sendWithinLimits(hop);
      if (!(res instanceof Redirect)) return res;
      const { to } = res;
      if (redirects >= MAX_REDIRECTS) throw failure('client_error', `${hop.url.host} redirected more than ${MAX_REDIRECTS} times`);
      if (to.protocol !== 'https:' && to.protocol !== hop.url.protocol) throw failure('client_error', `${hop.url.host} redirected to a ${to.protocol} address, which is not followed`);
      if (isLoginUrl(to) && !isLoginUrl(first.url)) throw failure('auth', `${hop.url.host} sent us to a login page`);
      hop = { ...hop, url: to, request: redirected(hop.request, hop.url, res) };
    }
  }

  const fetchWithRetries = (hop: Hop, check: (url: URL) => Promise<void>): Promise<CrawlResponse> => withRetries({
    request: hop.request, tally: hop.tally, maxRetries: config.forPlatform(hop.request.platform).maxRetries, sleep, now,
    classify: e => classifyThrown(failure, e, hop.url.host, false),
  }, () => follow(hop, check));

  const robots = createRobotsPolicy(config, async (platform, url) => {
    try {
      const hop = { request: { platform, url: url.href }, url, tally: emptyTally(), isRobots: true };
      return (await fetchWithRetries(hop, async u => assertAllowedHost(config, platform, u))).body;
    } catch (e) {
      if (e instanceof CrawlError && e.category === 'not_found') return null;
      throw e;
    }
  }, now);

  const authorize = async (platform: string, url: URL, signal?: AbortSignal): Promise<void> => {
    assertAllowedUrl(config, platform, url);
    await robots.assertAllowed(platform, url, signal);
  };

  return {
    name: NAME,
    authorize: async request => authorize(request.platform, targetOf(request, failure), request.signal),
    async authorizeResource(platform, url, signal) {
      assertEnabled(config, platform);
      assertAllowedHost(config, platform, url);
      await robots.assertAllowed(platform, url, signal);
    },
    async fetch(request) {
      const url = targetOf(request, failure);
      if (request.signal?.aborted) throw failure('cancelled', 'Request cancelled');
      return fetchWithRetries({ request, url, tally: emptyTally() }, u => authorize(request.platform, u, request.signal));
    },
    async close() {
      if (!deps.transport) await transport.close();
    },
  };
}

/** Headers that must not follow a redirect to another origin */
const PRIVATE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

function redirected(request: CrawlRequest, from: URL, { to, asGet }: Redirect): CrawlRequest {
  const drop = (name: string) => (from.origin !== to.origin && PRIVATE_HEADERS.has(name)) || (asGet && name.startsWith('content-'));
  return {
    ...request,
    ...(asGet ? { method: 'GET' as const, body: undefined } : {}),
    headers: Object.fromEntries(Object.entries(request.headers ?? {}).filter(([k]) => !drop(k.toLowerCase()))),
  };
}
