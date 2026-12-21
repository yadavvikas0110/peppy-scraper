/// <reference types="node" />
import * as http from 'http';
import * as net from 'net';
import { loadCrawlConfig } from '../../../src/shared/crawl/crawl.config';
import { createCrawlLimits } from '../../../src/shared/crawl/crawl.limits';
import { createInternalHttpProvider } from '../../../src/shared/crawl/internal-http.provider';
import type { ProxySource } from '../../../src/shared/crawl/crawl.proxy';

/** Every server in these tests listens on 127.0.0.1; nothing reaches a shop or Scrape.do. */
export interface LocalServer { url: string; port: number; hits: http.IncomingMessage[]; close(): Promise<void> }

export async function localServer(handler: (req: http.IncomingMessage, res: http.ServerResponse, hit: number) => void): Promise<LocalServer> {
  const hits: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => { hits.push(req); handler(req, res, hits.length); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as net.AddressInfo;
  return { url: `http://127.0.0.1:${port}`, port, hits, close: () => new Promise(r => { server.close(() => r()); server.closeAllConnections(); }) };
}

/** The local server stands in for a shop that allows everything; policy.test.ts covers the access policy itself. */
export const FAST = { CRAWL_HTTP_MIN_INTERVAL_MS: '0', CRAWL_ALLOWED_DOMAINS: '127.0.0.1', CRAWL_ROBOTS: 'ignore' };

/** The real provider with the real limits; only waiting is replaced (and recorded). */
export function internal(env: NodeJS.ProcessEnv = {}, proxies?: ProxySource) {
  const slept: number[] = [];
  const clock = { t: Date.now() };
  const sleep = async (ms: number) => { slept.push(ms); clock.t += ms; };
  const now = () => clock.t;
  const config = loadCrawlConfig({ ...FAST, ...env });
  const limits = createCrawlLimits(config, { now, sleep });
  return { provider: createInternalHttpProvider({ config, limits, proxies, sleep, now }), config, limits, slept, clock };
}

export const PAGE = '<html><title>Phone</title><h1>Phone X</h1></html>';
