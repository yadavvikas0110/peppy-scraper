import { CrawlConfig } from '../shared/crawl/crawl.config';
import { CrawlError, CrawlErrorCategory, isRefusal } from '../shared/crawl/crawl.errors';
import { createCrawlLimits, orAbort } from '../shared/crawl/crawl.limits';
import { assertAllowedHost } from '../shared/crawl/crawl.policy';
import { fixedProxySource, parseProxyUrl } from '../shared/crawl/crawl.proxy';
import { isLoginUrl, isRefusalPage } from '../shared/crawl/crawl.refusal';
import { createInternalHttpProvider } from '../shared/crawl/internal-http.provider';
import { toCrawlError } from '../shared/crawl/scrapedo.provider';
import { createScrapeDoClient, ScrapeDoClient } from '../shared/scrapedo/scrapedo.client';
import type { ScrapeDoRequestOptions } from '../shared/scrapedo/scrapedo.types';
import type { TrialArgs, TrialProvider, TrialTarget } from './trial.args';
import { readPage, TrialExtract } from './trial.report';

/**
 * Fetches each page once per provider and reads it with the production parsers. Results stay in memory; nothing here
 * can reach a database, S3 or the shopping pipeline.
 */

/** One plain request per page: no option ladder, no residential IP, no retry on either side, no redirect followed unchecked. */
export const SCRAPE_DO_OPTIONS: ScrapeDoRequestOptions = { disableRetry: true, disableRedirection: true, client: { maxRetries: 0 } };

export interface TrialPage extends TrialTarget {
  provider: TrialProvider;
  /** not_attempted: no request was sent for this page */
  outcome: 'fetched' | 'failed' | 'not_attempted';
  at?: string;
  status?: number;
  error?: CrawlErrorCategory;
  message?: string;
  finalUrl?: string;
  /** Requests for this page (redirects included) and the time they took */
  requests: number;
  requestMs?: number;
  bytes?: number;
  credits?: number;
  extract?: TrialExtract;
}

export type StopReason = 'cap_reached' | 'cancelled' | 'refused' | 'account' | 'policy' | 'config';

export interface TrialResult {
  startedAt: string;
  finishedAt: string;
  stopReason: StopReason | null;
  requestsSent: number;
  pages: TrialPage[];
}

export interface TrialDeps {
  args: Pick<TrialArgs, 'retailer' | 'providers' | 'targets' | 'maxRequests' | 'concurrency' | 'delayMs'>;
  config: CrawlConfig;
  signal: AbortSignal;
  scrapeDo?: Pick<ScrapeDoClient, 'fetchHtml'>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onPage?: (page: TrialPage) => void;
}

/** Errors after which every further page would end the same way */
const FATAL: Partial<Record<CrawlErrorCategory, StopReason>> = {
  budget: 'cap_reached', cancelled: 'cancelled', account: 'account', disabled: 'policy', policy_unknown: 'policy', config: 'config',
};

export async function runTrial(deps: TrialDeps): Promise<TrialResult> {
  const { args, config } = deps;
  // Aborted by the caller, or by the run itself as soon as it has a reason to stop: ends waits and open requests too
  const halt = new AbortController();
  const signal = AbortSignal.any([deps.signal, halt.signal]);
  let stopReason: StopReason | null = null;
  const stop = (reason: StopReason) => { stopReason ??= reason; halt.abort(); };
  const now = deps.now ?? Date.now;
  // Ends with the run, so a cancelled trial does not sit out its delay
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  }));
  const startedAt = new Date(now()).toISOString();

  // Asked before every single request of either provider: this is the hard stop
  let sent = 0;
  let nextStart = 0;
  const gate = async () => {
    if (signal.aborted) throw new CrawlError({ category: 'cancelled', provider: 'internal-http', message: 'The run has ended' });
    if (sent >= args.maxRequests) throw new CrawlError({ category: 'budget', provider: 'internal-http', message: `The cap of ${args.maxRequests} requests is reached` });
    sent++;
    const t = now();
    const start = Math.max(t, nextStart);
    nextStart = start + args.delayMs;
    if (start > t) await sleep(start - t);
  };

  const internal = createInternalHttpProvider({
    config, now, sleep,
    limits: createCrawlLimits(config, { now, sleep, gate }),
    proxies: config.proxy ? fixedProxySource(parseProxyUrl(config.proxy.url, config.proxy.id), config.proxy.maxConnections) : undefined,
  });
  let scrapeDo = deps.scrapeDo;

  type Fetched = Pick<TrialPage, 'status' | 'finalUrl' | 'requests' | 'requestMs' | 'credits'> & { body: string };

  const fetchers: Record<TrialProvider, (url: string) => Promise<Fetched>> = {
    async 'internal-http'(url) {
      const r = await internal.fetch({ platform: args.retailer, url, signal });
      return { body: r.body, status: r.status, finalUrl: r.finalUrl, requests: r.tally?.requests ?? 1, requestMs: r.tally?.requestMs };
    },
    async 'scrape-do'(url) {
      // Same rules for both: a page we may not fetch ourselves is not fetched through someone else either
      await internal.authorize({ platform: args.retailer, url, signal });
      await orAbort(gate(), signal);
      if (signal.aborted) throw new CrawlError({ category: 'cancelled', provider: 'scrape-do', message: 'Request cancelled' });
      scrapeDo ??= createScrapeDoClient({ logger: { log() {}, warn() {} } });
      const started = now();
      const spent = { requests: 1, http403: 0, http429: 0, timeouts: 0 };
      let credits: number | undefined;
      const fail = (category: CrawlErrorCategory, message: string, status?: number) => new CrawlError({ category, provider: 'scrape-do', message, status });
      try {
        const r = await scrapeDo.fetchHtml(url, { ...SCRAPE_DO_OPTIONS, client: { ...SCRAPE_DO_OPTIONS.client, signal } });
        const requestMs = now() - started;
        credits = r.requestCost;
        if (r.redirectLocation !== undefined) {
          let to: URL | null = null;
          try { to = new URL(r.redirectLocation, url); } catch { /* reported below */ }
          if (to && isLoginUrl(to)) throw fail('auth', 'The page redirects to a login page', r.initialStatusCode);
          if (to) assertAllowedHost(config, args.retailer, to);
          throw fail('client_error', 'The page redirects; Scrape.do was told not to follow', r.initialStatusCode);
        }
        const final = new URL(r.finalUrl);
        assertAllowedHost(config, args.retailer, final);
        if (isLoginUrl(final)) throw fail('auth', `${final.host} answered with a login page`, r.statusCode);
        if (isRefusalPage(r.html)) throw fail('blocked', `${final.host} answered with an anti-bot page`, r.statusCode);
        return { body: r.html, status: r.statusCode, finalUrl: r.finalUrl, requests: 1, requestMs, credits };
      } catch (e) {
        const err = e instanceof CrawlError ? e : toCrawlError(e, signal);
        err.tally = { ...spent, requestMs: now() - started };
        err.credits = credits;
        throw err;
      }
    },
  };

  async function visit(target: TrialTarget, provider: TrialProvider): Promise<TrialPage> {
    const base = { ...target, provider, at: new Date(now()).toISOString() };
    try {
      const { body, ...r } = await fetchers[provider](target.url);
      return { ...base, ...r, outcome: 'fetched', bytes: Buffer.byteLength(body), extract: readPage(target.kind, body, r.finalUrl ?? target.url) };
    } catch (e) {
      const err = e instanceof CrawlError ? e : new CrawlError({ category: 'network', provider, message: 'Unexpected failure' });
      const requests = err.tally?.requests ?? 0;
      const reason = isRefusal(err.category) ? 'refused' : FATAL[err.category];
      // At the cap, requests that were already counted may finish
      if (reason === 'cap_reached') stopReason ??= reason;
      else if (reason) stop(reason);
      return {
        ...base, outcome: requests ? 'failed' : 'not_attempted', status: err.status, error: err.category, message: err.message,
        requests, requestMs: requests ? err.tally?.requestMs : undefined, credits: err.credits,
      };
    }
  }

  const pages: TrialPage[] = [];
  let next = 0;
  async function worker(): Promise<void> {
    while (next < args.targets.length) {
      const index = next++;
      const target = args.targets[index];
      // Take turns going first, so neither provider always meets the page second
      const order = index % 2 ? [...args.providers].reverse() : args.providers;
      if (deps.signal.aborted) stop('cancelled');
      // A page only one provider could still fetch would have nothing to be compared with
      if (args.maxRequests - sent < order.length) stopReason ??= 'cap_reached'; // open requests may finish
      for (const provider of order) {
        const page: TrialPage = stopReason ? { ...target, provider, outcome: 'not_attempted', requests: 0 } : await visit(target, provider);
        pages.push(page);
        deps.onPage?.(page);
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(args.concurrency, args.targets.length) }, worker));
  } finally {
    await internal.close();
  }
  return { startedAt, finishedAt: new Date(now()).toISOString(), stopReason, requestsSent: sent, pages };
}
