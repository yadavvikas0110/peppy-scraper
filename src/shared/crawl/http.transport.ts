import { Agent, buildConnector, Dispatcher, fetch, Headers, ProxyAgent, Response, Socks5ProxyAgent } from 'undici';
import type { CrawlConfig } from './crawl.config';
import { CrawlError, CrawlErrorCategory } from './crawl.errors';
import type { ProxyEndpoint } from './crawl.proxy';
import { isRefusalPage } from './crawl.refusal';
import type { CrawlMethod, CrawlProviderName, CrawlRequest } from './crawl.types';

/**
 * Sends single HTTP requests, directly or through a proxy, and says what an answer means. Used by our HTTP client and by
 * our browser, whose page requests are sent from here too. Follows no redirect and knows no limits: the callers do.
 */

export const MAX_BODY_BYTES = 20 * 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

type FailureDetail = { status?: number; retryable?: boolean; retryAfterMs?: number };
export type Failure = (category: CrawlErrorCategory, message: string, detail?: FailureDetail) => CrawlError;
export const failureOf = (provider: CrawlProviderName): Failure => (category, message, detail = {}) => new CrawlError({ category, message, provider, ...detail });

export interface HttpAsk {
  method?: CrawlMethod | 'HEAD';
  url: URL;
  headers: Record<string, string>;
  body?: string | Buffer;
  /** Until the last byte of the answer */
  timeoutMs: number;
  connectTimeoutMs: number;
  signal?: AbortSignal;
  endpoint?: ProxyEndpoint;
  maxBytes: number;
}

export interface HttpAnswer {
  status: number;
  headers: Headers;
  bytes: Buffer;
  /** Decoded with the charset the server names */
  text(): string;
}

export interface HttpTransport {
  request(ask: HttpAsk): Promise<HttpAnswer>;
  close(): Promise<void>;
}

class TooLarge extends Error { constructor(readonly maxBytes: number, readonly status: number) { super('Response too large'); } }
class NoAnswer extends Error {}

export function createHttpTransport(): HttpTransport {
  // One connection pool per route (direct or proxy) and connect timeout
  const direct = new Map<number, Dispatcher>();
  const viaProxy = new Map<ProxyEndpoint, Map<number, Dispatcher>>();

  function dispatcherFor(endpoint: ProxyEndpoint | undefined, timeout: number): Dispatcher {
    let pool = direct;
    if (endpoint) {
      pool = viaProxy.get(endpoint) ?? new Map();
      viaProxy.set(endpoint, pool);
    }
    let d = pool.get(timeout);
    if (!d) {
      d = endpoint ? proxyDispatcher(endpoint, timeout) : new Agent({ connect: { timeout } });
      pool.set(timeout, d);
    }
    return d;
  }

  return {
    async request({ method = 'GET', url, headers, body, timeoutMs, connectTimeoutMs, signal, endpoint, maxBytes }) {
      const timeout = AbortSignal.timeout(timeoutMs);
      try {
        const res = await fetch(url, {
          method, headers, body, redirect: 'manual',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          dispatcher: dispatcherFor(endpoint, connectTimeoutMs),
        });
        if (isRedirect(res)) {
          await res.body?.cancel();
          return { status: res.status, headers: res.headers, bytes: Buffer.alloc(0), text: () => '' };
        }
        const bytes = await readBody(res, maxBytes);
        return { status: res.status, headers: res.headers, bytes, text: () => decode(bytes, res.headers.get('content-type')) };
      } catch (e) {
        if (timeout.aborted && !signal?.aborted && !(e instanceof TooLarge)) throw new NoAnswer('No answer');
        throw e;
      }
    },
    async close() {
      const all = [...direct.values(), ...[...viaProxy.values()].flatMap(m => [...m.values()])];
      direct.clear();
      viaProxy.clear();
      await Promise.all(all.map(d => d.close()));
    },
  };
}

const isRedirect = (res: Pick<HttpAnswer, 'status' | 'headers'>) => REDIRECTS.has(res.status) && !!res.headers.get('location');

/** Where the answer sends us, or null when it is not a redirect */
export function redirectTarget(res: Pick<HttpAnswer, 'status' | 'headers'>, from: URL, fail: Failure): URL | null {
  if (!isRedirect(res)) return null;
  try { return new URL(res.headers.get('location')!, from); } catch { throw fail('client_error', `${from.host} sent an invalid redirect`, { status: res.status }); }
}

/** How long the whole platform has to rest after this error; 0 = it does not */
export function pauseAfter(err: CrawlError, config: Pick<CrawlConfig, 'refusalPauseMs' | 'breakerCooldownMs'>): number {
  if (err.category === 'blocked') return config.refusalPauseMs;
  return err.retryAfterMs ?? (err.category === 'rate_limited' ? config.breakerCooldownMs : 0);
}

/** Retry-After as seconds or an HTTP date */
export function parseRetryAfterMs(value: string | null, now: number): number | undefined {
  if (!value?.trim()) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

export function checkStatus(fail: Failure, { status, headers }: Pick<HttpAnswer, 'status' | 'headers'>, body: string, host: string, now: number, viaProxy: boolean): void {
  const retryAfterMs = parseRetryAfterMs(headers.get('retry-after'), now);
  if (status === 407 && viaProxy) throw fail('proxy', 'The proxy refused our credentials (407)', { status });
  if (status === 429) throw fail('rate_limited', `${host} is rate-limiting us (429)`, { status, retryAfterMs });
  // Before the 5xx rule: a challenge page often comes as 503, and retrying it is pointless
  if (isRefusalPage(body)) throw fail('blocked', `${host} answered with an anti-bot page (HTTP ${status})`, { status });
  if (status >= 200 && status < 300) return;
  if (status === 401) throw fail('auth', `${host} requires a login (401)`, { status });
  if (status === 403) throw fail('blocked', `${host} refused the request (403)`, { status });
  if (status === 404 || status === 410) throw fail('not_found', `HTTP ${status} from ${host}`, { status });
  if (status === 408) throw fail('timeout', `HTTP 408 from ${host}`, { status, retryable: true });
  if (status >= 500) throw fail('server_error', `HTTP ${status} from ${host}`, { status, retryable: true, retryAfterMs });
  throw fail('client_error', `HTTP ${status} from ${host}`, { status });
}

export function checkPage(fail: Failure, request: Pick<CrawlRequest, 'page'>, body: string, finalUrl: string, status: number): void {
  if (!body.trim()) throw fail('unusable', 'Empty response', { status });
  if (!request.page?.isUsable) return;
  let usable: boolean;
  try {
    usable = request.page.isUsable(body, finalUrl);
  } catch (e) {
    throw fail('unusable', `Parser error: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`, { status });
  }
  if (!usable) throw fail('unusable', 'Page without the expected data', { status });
}

/** Text in the charset the server declares (UTF-8 when it names none or one we do not know) */
function decode(bytes: Buffer, contentType: string | null): string {
  const charset = /charset\s*=\s*"?([\w-]+)/i.exec(contentType ?? '')?.[1];
  if (charset && !/^utf-?8$/i.test(charset)) {
    try { return new TextDecoder(charset).decode(bytes); } catch { /* unknown charset */ }
  }
  return bytes.toString('utf8');
}

async function readBody(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new TooLarge(maxBytes, res.status);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Error code and text of a failed fetch; undici puts the real reason in (nested) `cause`. */
function reasonOf(e: unknown): { code: string; text: string } {
  let code = '';
  let text = '';
  for (let x: unknown = e, i = 0; x instanceof Error && i < 5; x = (x as { cause?: unknown }).cause, i++) {
    text += ` ${x.message}`;
    if ('code' in x && typeof x.code === 'string') code = x.code;
  }
  return { code, text };
}

const TEMPORARY_NETWORK = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET',
]);

/** Library messages are read here but never passed on. */
export function classifyThrown(fail: Failure, e: unknown, host: string, viaProxy: boolean, timeoutMs?: number): CrawlError {
  if (e instanceof CrawlError) return e;
  if (e instanceof TooLarge) return fail('unusable', `Response is larger than ${e.maxBytes / 1024} KB`, { status: e.status });
  if (e instanceof NoAnswer) return fail('timeout', `${host} did not answer within ${timeoutMs} ms`, { retryable: true });
  const { code, text } = reasonOf(e);
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') {
    return viaProxy ? fail('proxy', 'Connecting through the proxy timed out', { retryable: true })
      : fail('timeout', `Connecting to ${host} timed out`, { retryable: true });
  }
  if (viaProxy) {
    if (code.startsWith('UND_ERR_SOCKS5_AUTH') || /407|proxy authentication/i.test(text)) return fail('proxy', 'The proxy refused our credentials');
    if (code.startsWith('UND_ERR_SOCKS5') || /proxy/i.test(text) || code === 'ECONNREFUSED' || code === 'ENOTFOUND') {
      return fail('proxy', `The proxy failed (${code || 'refused'})`, { retryable: true });
    }
  }
  if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') return fail('timeout', `${host} timed out`, { retryable: true });
  // Anything else (bad certificate, redirect loop, protocol error) will not change by asking again
  return fail('network', `Network error contacting ${host} (${code || 'unknown'})`, { retryable: TEMPORARY_NETWORK.has(code) });
}

export function targetOf(request: Pick<CrawlRequest, 'url' | 'query'>, fail: Failure): URL {
  let url: URL;
  try { url = new URL(request.url); } catch { throw fail('config', 'The URL is not valid'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw fail('config', 'The URL must use http or https');
  for (const [k, v] of Object.entries(request.query ?? {})) url.searchParams.append(k, String(v));
  return url;
}

function proxyDispatcher(endpoint: ProxyEndpoint, timeout: number): Dispatcher {
  const login = endpoint.credentials;
  if (endpoint.protocol === 'socks5') {
    return new Socks5ProxyAgent(endpoint.url, { connect: buildConnector({ timeout }), ...(login ?? {}) });
  }
  return new ProxyAgent({
    uri: endpoint.url, proxyTls: { timeout }, requestTls: { timeout },
    ...(login ? { token: `Basic ${Buffer.from(`${login.username}:${login.password}`).toString('base64')}` } : {}),
  });
}
