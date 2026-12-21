import { Semaphore } from '../../utils/semaphore';
import { CrawlError, CrawlErrorCategory } from './crawl.errors';

/**
 * Proxies for our own HTTP client. The client's specification (gateway or IP list, protocol, how sessions, countries
 * and rotation are requested) is still open, so only the interface and one fixed endpoint exist. A rotating pool is
 * another ProxySource; nothing else has to change for it.
 */

export type ProxyProtocol = 'http' | 'https' | 'socks5';

/** One proxy server. Its credentials are private fields, so logging or serialising an endpoint cannot show them. */
export class ProxyEndpoint {
  #username: string;
  #password: string;
  constructor(readonly id: string, readonly protocol: ProxyProtocol, readonly host: string, readonly port: number, username = '', password = '') {
    this.#username = username;
    this.#password = password;
  }

  get credentials(): { username: string; password: string } | null {
    return this.#username ? { username: this.#username, password: this.#password } : null;
  }

  /** Without credentials */
  get url(): string {
    return `${this.protocol}://${this.host}:${this.port}`;
  }

  toJSON() { return { id: this.id, protocol: this.protocol }; }
}

const DEFAULT_PORT: Record<ProxyProtocol, number> = { http: 80, https: 443, socks5: 1080 };

export function parseProxyUrl(raw: string, id: string): ProxyEndpoint {
  // The value holds a password: errors must never repeat it
  const fail = (why: string) => new CrawlError({ category: 'config', provider: 'internal-http', message: `Proxy "${id}": ${why}` });
  let u: URL;
  try { u = new URL(raw); } catch { throw fail('the URL is not valid (expected protocol://user:password@host:port)'); }
  const protocol = u.protocol.slice(0, -1);
  if (protocol !== 'http' && protocol !== 'https' && protocol !== 'socks5') throw fail('the protocol must be http, https or socks5');
  if (!u.hostname) throw fail('the host is missing');
  try {
    return new ProxyEndpoint(id, protocol, u.hostname, Number(u.port) || DEFAULT_PORT[protocol], decodeURIComponent(u.username), decodeURIComponent(u.password));
  } catch {
    throw fail('the user name or password is not URL-encoded');
  }
}

/** What a request wants from the proxy. A source that cannot honour a wish must reject, not ignore it. */
export interface ProxyWish {
  platform: string;
  /** Keep the same exit IP for requests sharing this id */
  sessionId?: string;
  /** Two-letter exit country */
  country?: string;
}

/** 'ok' or why the request failed: input for health checks and rotation. */
export type ProxyOutcome = 'ok' | CrawlErrorCategory;

export interface ProxyLease {
  endpoint: ProxyEndpoint;
  /** Exactly once, when the request is over */
  release(outcome: ProxyOutcome): void;
}

export interface ProxySource {
  acquire(wish: ProxyWish): Promise<ProxyLease>;
}

/** One endpoint for every request, no rotation, at most `maxConnections` requests at once. */
export function fixedProxySource(endpoint: ProxyEndpoint, maxConnections: number): ProxySource {
  const slots = new Semaphore(maxConnections);
  return {
    async acquire(wish) {
      if (wish.sessionId || wish.country) {
        throw new CrawlError({ category: 'config', provider: 'internal-http', message: `Proxy "${endpoint.id}" has no session or country selection` });
      }
      await slots.acquire();
      return { endpoint, release: () => slots.release() };
    },
  };
}
