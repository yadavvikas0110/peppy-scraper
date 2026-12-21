import type { BrowserContext, Page, Request, Route } from 'playwright';
import { getSetCookies } from 'undici';
import { Semaphore } from '../../utils/semaphore';
import { BrowserPool, BrowserPoolStats, createBrowserPool } from './browser.pool';
import type { BrowserLimits, CrawlConfig } from './crawl.config';
import { CrawlError } from './crawl.errors';
import { CrawlLimits, orAbort } from './crawl.limits';
import { isAllowedHost, isResourceHost } from './crawl.policy';
import type { ProxySource } from './crawl.proxy';
import { isLoginUrl, isRefusalPage } from './crawl.refusal';
import { withRetries } from './crawl.retry';
import type { CrawlProvider, CrawlRequest, CrawlResponse, CrawlTally } from './crawl.types';
import {
  checkPage, checkStatus, classifyThrown, failureOf, HttpAnswer, HttpAsk, HttpTransport, MAX_BODY_BYTES, pauseAfter, redirectTarget, targetOf,
} from './http.transport';
import type { InternalHttpProvider } from './internal-http.provider';

/**
 * Our own browser, for pages that need JavaScript. It renders; it does not hide, log in, click or solve anything.
 *
 * The browser has no network (browser.pool.ts). Each request a page makes arrives here, is checked, and is sent with the
 * same transport as our HTTP client: same limits, budget, proxy and access policy, redirects included. A refusal (403,
 * captcha, login page, 429) ends the fetch before its page is ever rendered.
 */

const NAME = 'playwright' as const;
const failure = failureOf(NAME);
/** Pages opened for one fetch: redirects and pages opened by scripts */
const MAX_DOCUMENTS = 6;
const MAX_RESOURCE_REDIRECTS = 5;
const MAX_PARALLEL_RESOURCES = 6;
/** All answers of one page together */
const MAX_PAGE_BYTES = 60 * 1024 * 1024;
/** What rendering needs. Images, fonts, media, frames, beacons and the rest are not requested at all. */
const RESOURCE_TYPES = new Set(['script', 'stylesheet', 'xhr', 'fetch']);
const METHODS = new Set(['GET', 'HEAD', 'POST']);
/** Set by the transport, or not valid for the decoded body */
const NOT_SENT = new Set(['host', 'connection', 'content-length', 'accept-encoding']);
const NOT_PASSED_ON = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie', 'alt-svc']);
/** Kept back from the wait condition so that the page can still be read */
const READ_MS = 2000;

export interface PlaywrightDeps {
  config: CrawlConfig;
  browser: BrowserLimits;
  limits: CrawlLimits;
  transport: HttpTransport;
  /** Reads and remembers robots.txt for both */
  http: Pick<InternalHttpProvider, 'authorize' | 'authorizeResource'>;
  proxies?: ProxySource;
  pool?: BrowserPool;
  logger?: Pick<Console, 'log' | 'warn'>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export type PlaywrightProvider = CrawlProvider & Required<Pick<CrawlProvider, 'authorize'>> & {
  stats(): BrowserPoolStats;
  close(graceMs?: number): Promise<void>;
};

/** Counts only the time the page itself takes: stopped while we wait for our own limits. */
class PageClock {
  private left: number;
  private holds = 0;
  private since = Date.now();
  private timer?: NodeJS.Timeout;
  constructor(ms: number, private readonly onEnd: () => void) { this.left = ms; this.run(); }
  private run() { this.since = Date.now(); this.timer = setTimeout(this.onEnd, this.left); }
  remaining(): number { return Math.max(0, this.holds ? this.left : this.left - (Date.now() - this.since)); }
  /** Returns the function that lets it go on */
  hold(): () => void {
    if (!this.holds) { this.left = this.remaining(); clearTimeout(this.timer); }
    this.holds++;
    let done = false;
    return () => { if (!done) { done = true; if (!--this.holds && this.left >= 0) this.run(); } };
  }
  stop() { this.left = -1; clearTimeout(this.timer); }
}

export function createPlaywrightProvider(deps: PlaywrightDeps): PlaywrightProvider {
  const { config, limits, transport, http, proxies } = deps;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const pool = deps.pool ?? createBrowserPool({ limits: deps.browser, userAgent: config.userAgent, logger: deps.logger });
  const platformSlots = new Map<string, Semaphore>();

  /** One request, through the proxy where the platform has one. Never directly instead: that would show the server's own address. */
  async function send(platform: string, ask: HttpAsk): Promise<HttpAnswer> {
    if (!config.forPlatform(platform).useProxy) return transport.request(ask);
    if (!proxies) throw failure('config', `${platform} needs a proxy but none is configured`);
    const lease = await orAbort(proxies.acquire({ platform }), ask.signal, late => late.release('cancelled'));
    try {
      const res = await transport.request({ ...ask, endpoint: lease.endpoint });
      lease.release('ok');
      return res;
    } catch (e) {
      const err = classifyThrown(failure, e, ask.url.host, true, ask.timeoutMs);
      err.proxyId = lease.endpoint.id;
      lease.release(err.category);
      throw err;
    }
  }

  async function render(request: CrawlRequest, url: URL, tally: CrawlTally, page: Page, context: BrowserContext): Promise<CrawlResponse> {
    const { platform } = request;
    const settings = config.forPlatform(platform);
    const { browser } = settings;
    const wait = { ...browser.wait, ...request.wait };
    const timeoutMs = request.timeoutMs ?? browser.timeoutMs;
    const started = now();

    // The first reason to stop decides the result and ends everything still open for this page
    const halt = new AbortController();
    const { signal } = halt;
    let verdict: CrawlError | null = null;
    const stop = (e: CrawlError) => { verdict ??= e; halt.abort(); };
    const cancel = () => stop(failure('cancelled', 'Request cancelled'));
    request.signal?.addEventListener('abort', cancel, { once: true });
    if (request.signal?.aborted) cancel();
    const clock = new PageClock(timeoutMs, () => stop(failure('timeout', `${url.host} was not ready within ${timeoutMs} ms`, { retryable: true })));

    let main: { status: number; headers: Record<string, string>; proxyId?: string } | null = null;
    let documents = 0;
    let opening: Promise<void> | null = null;
    let redirect: (to: URL) => void = () => {};
    let resources = 0;
    let refused = 0;
    /** Requests of the page that our rules did not let through */
    let skipped = 0;
    let bytes = 0;
    const parallel = new Semaphore(MAX_PARALLEL_RESOURCES);

    const viaProxy = settings.useProxy;
    const connectTimeoutMs = settings.connectTimeoutMs;

    async function storeCookies(from: URL, res: HttpAnswer): Promise<void> {
      for (const c of getSetCookies(res.headers as Parameters<typeof getSetCookies>[0])) {
        const domain = c.domain?.replace(/^\./, '').toLowerCase();
        if (domain && from.hostname !== domain && !from.hostname.endsWith(`.${domain}`)) continue;
        const expires = c.maxAge !== undefined ? now() / 1000 + c.maxAge : c.expires !== undefined ? new Date(c.expires).getTime() / 1000 : -1;
        if (expires !== -1 && !(expires > now() / 1000)) { await context.clearCookies({ name: c.name, domain: domain ? `.${domain}` : from.hostname }).catch(() => {}); continue; }
        await context.addCookies([{
          name: c.name, value: c.value, path: c.path?.startsWith('/') ? c.path : '/', domain: domain ? `.${domain}` : from.hostname,
          expires, httpOnly: !!c.httpOnly, secure: !!c.secure, ...(c.sameSite ? { sameSite: c.sameSite } : {}),
        }]).catch(() => {}); // a cookie the browser refuses is not our problem
      }
    }
    const cookiesFor = async (to: URL): Promise<Record<string, string>> => {
      const cookie = (await context.cookies(to.href)).map(c => `${c.name}=${c.value}`).join('; ');
      return cookie ? { cookie } : {};
    };
    const headersOf = (r: Request) => Object.fromEntries(Object.entries({ 'accept-language': 'en-US,en;q=0.9' }).concat(Object.entries(r.headers()).filter(([k]) => !NOT_SENT.has(k) && k !== 'cookie' && !k.startsWith(':'))));

    async function answer(route: Route, res: HttpAnswer): Promise<void> {
      const headers = Object.fromEntries([...res.headers].filter(([k]) => !NOT_PASSED_ON.has(k)));
      await route.fulfill({ status: res.status, headers, body: res.bytes });
    }

    /** Counts what the site answered, and lets the platform rest after a refusal while this request still holds its slot */
    function note(err: CrawlError): void {
      const pauseMs = pauseAfter(err, config);
      if (pauseMs) limits.pause(platform, pauseMs);
      if (err.status === 403) tally.http403++;
      if (err.status === 429) tally.http429++;
    }

    /** The page itself, a redirect target, or a page opened by a script: all the rules of our HTTP client apply. */
    async function openDocument(route: Route, r: Request): Promise<void> {
      const to = new URL(r.url());
      if (r.method() !== 'GET') throw failure('disallowed', 'The page tried to submit a form');
      if (++documents > MAX_DOCUMENTS) throw failure('client_error', `${url.host} sent us on more than ${MAX_DOCUMENTS - 1} times`);
      if (to.protocol !== 'https:' && to.protocol !== url.protocol) throw failure('client_error', `${url.host} sent us to a ${to.protocol} address, which is not followed`);
      if (isLoginUrl(to) && !isLoginUrl(url)) throw failure('auth', `${url.host} sent us to a login page`);
      let resume = clock.hold();
      try {
        await orAbort(http.authorize({ platform, url: to.href, signal }), signal);
        const res = await limits.run(platform, signal, async () => {
          resume();
          tally.requests++;
          try {
            const answered = await send(platform, {
              url: to, signal, timeoutMs, connectTimeoutMs, maxBytes: MAX_BODY_BYTES,
              headers: { ...headersOf(r), ...(to.origin === url.origin ? lowerCase(request.headers) : {}), ...await cookiesFor(to) },
            });
            if (!redirectTarget(answered, to, failure)) checkStatus(failure, answered, answered.text(), to.host, now(), viaProxy);
            return answered;
          } catch (e) {
            const err = classifyThrown(failure, e, to.host, viaProxy, timeoutMs);
            if (!signal.aborted) note(err);
            throw err;
          }
        });
        await storeCookies(to, res);
        const next = redirectTarget(res, to, failure);
        if (next) {
          redirect(next); // opened as a request of its own, so that it passes all the checks above
          await route.abort('aborted');
          return;
        }
        const type = res.headers.get('content-type') ?? 'text/html';
        if (!/html|xml|text\/plain/i.test(type) || /^\s*attachment/i.test(res.headers.get('content-disposition') ?? '')) {
          throw failure('unusable', `${to.host} answered with a download instead of a page`, { status: res.status });
        }
        main = { status: res.status, headers: Object.fromEntries(res.headers) };
        await answer(route, res);
      } finally {
        resume();
        resume = () => {};
      }
    }

    /** A script, style or data request. Hosts outside the platform and its resource domains are not contacted. */
    async function loadResource(route: Route, r: Request): Promise<void> {
      if (!RESOURCE_TYPES.has(r.resourceType()) || !METHODS.has(r.method())) { await route.abort(); return; }
      let method = r.method() as HttpAsk['method'];
      let body = r.postDataBuffer() ?? undefined;
      let to = new URL(r.url());
      for (let redirects = 0; ; redirects++) {
        const own = isAllowedHost(config, platform, to);
        const secure = to.protocol === 'https:' || (to.protocol === 'http:' && url.protocol === 'http:');
        if (!secure || (!own && !isResourceHost(config, platform, to)) || isLoginUrl(to)) { skipped++; await route.abort(); return; }
        if (++resources >= browser.maxRequestsPerPage || bytes > MAX_PAGE_BYTES) { skipped++; await route.abort(); return; }
        if (own) await orAbort(http.authorizeResource(platform, to, signal), signal).catch(e => { skipped++; throw e; });
        try { limits.count(platform); } catch (e) { stop(e as CrawlError); throw e; }
        tally.requests++;
        const res = await send(platform, {
          method, url: to, body, signal, timeoutMs: settings.timeoutMs, connectTimeoutMs, maxBytes: MAX_BODY_BYTES,
          headers: { ...headersOf(r), ...(redirects || r.headers().cookie ? await cookiesFor(to) : {}) },
        });
        bytes += res.bytes.byteLength;
        if (own) refuseResource(res, to);
        await storeCookies(to, res);
        const next = redirectTarget(res, to, failure);
        if (!next) { await answer(route, res); return; }
        if (redirects >= MAX_RESOURCE_REDIRECTS) { await route.abort(); return; }
        if (res.status === 303 || (res.status < 303 && method === 'POST')) { method = 'GET'; body = undefined; }
        to = next;
      }
    }

    /** A 429 or captcha in the background is a refusal like any other. A single 403 may be an unimportant extra: see explain(). */
    function refuseResource(res: HttpAnswer, from: URL): void {
      if (res.status === 403) { tally.http403++; refused++; return; }
      if (res.status !== 429 && !/html/i.test(res.headers.get('content-type') ?? '')) return;
      if (res.status !== 429 && !isRefusalPage(res.text())) return;
      try {
        checkStatus(failure, res, res.text(), from.host, now(), false);
      } catch (e) {
        note(e as CrawlError);
        stop(e as CrawlError);
        throw e;
      }
    }

    /** A page that stays empty because the site refused its data was refused; calling it an outage would open the way to the fallback. */
    function explain(err: CrawlError): CrawlError {
      if (err.category === 'unusable' && skipped) err.message += ` (${skipped} of its requests were not sent: other host, robots.txt or limit)`;
      if (!refused || (err.category !== 'timeout' && err.category !== 'unusable')) return err;
      const blocked = failure('blocked', `${url.host} refused ${refused} request(s) the page needs (403)`, { status: 403 });
      limits.pause(platform, config.refusalPauseMs);
      return blocked;
    }

    async function handle(route: Route): Promise<void> {
      const r = route.request();
      try {
        if (signal.aborted) { await route.abort(); return; }
        if (r.isNavigationRequest()) {
          if (r.frame() !== page.mainFrame()) { await route.abort(); return; } // frames: advertising, trackers, captchas
          const p = openDocument(route, r);
          opening = p.catch(() => {});
          await p.catch(e => {
            stop(verdict ?? classifyThrown(failure, e, url.host, viaProxy, timeoutMs));
            throw e;
          });
          return;
        }
        await parallel.wrap(() => loadResource(route, r));
      } catch {
        await route.abort().catch(() => {}); // the page is closed, or the reason is in `verdict`
      }
    }

    /** Resolves when the wait condition holds, for the last page if scripts opened others */
    async function ready(target: URL): Promise<void> {
      await page.goto(target.href, { waitUntil: 'commit', timeout: 0 });
      for (let seen = -1; seen !== documents;) {
        seen = documents;
        await page.waitForLoadState(wait.until, { timeout: 0 });
        if (wait.selector) await waitForSelector(wait.selector);
        await opening;
      }
    }

    async function waitForSelector(selector: string): Promise<void> {
      try {
        await page.waitForSelector(selector, { state: 'attached', timeout: Math.max(500, clock.remaining() - READ_MS) });
      } catch (e) {
        if (e instanceof Error && e.name === 'TimeoutError') return; // decided by what the page does show, in read()
        throw e;
      }
    }

    /** A script may open another page at any moment; then the new one is read. */
    async function content(): Promise<string> {
      for (let tries = 0; ; tries++) {
        try { return await page.content(); } catch (e) {
          if (tries >= 3 || page.isClosed()) throw e;
          await page.waitForLoadState('domcontentloaded', { timeout: 0 });
        }
      }
    }

    async function read(): Promise<CrawlResponse> {
      const html = await content();
      const final = new URL(page.url());
      const status = main?.status ?? 200;
      if (isLoginUrl(final) && !isLoginUrl(url)) throw failure('auth', `${final.host} showed a login page`, { status });
      if (isRefusalPage(html)) {
        const err = failure('blocked', `${final.host} showed an anti-bot page`, { status });
        note(err);
        throw err;
      }
      if (wait.selector && !(await page.$(wait.selector))) throw failure('unusable', 'Page without the expected element', { status });
      checkPage(failure, request, html, final.href, status);
      return {
        status, headers: main?.headers ?? {}, body: html, finalUrl: final.href, provider: NAME, durationMs: now() - started, retries: 0,
        ...(viaProxy && config.proxy ? { proxyId: config.proxy.id } : {}),
      };
    }

    page.on('crash', () => stop(failure('unavailable', 'The page crashed', { retryable: true })));
    page.on('popup', popup => { void popup.close().catch(() => {}); });
    page.on('dialog', dialog => { void dialog.dismiss().catch(() => {}); });
    page.on('close', () => stop(failure('unavailable', 'The browser ended while it was working on the page', { retryable: true })));

    try {
      await orAbort(page.route('**/*', handle), signal);
      await orAbort(page.routeWebSocket(/.*/, ws => { void ws.close(); }), signal);
      for (let target: URL | null = url; target;) {
        const moved = new Promise<URL>(resolve => { redirect = resolve; });
        const opened: Promise<null> = ready(target).then(() => null);
        opened.catch(() => {});
        target = await orAbort(Promise.race([opened, moved]), signal);
      }
      return await orAbort(read(), signal);
    } catch (e) {
      const err = explain(verdict ?? (e instanceof CrawlError ? e : failure('unavailable', 'The browser could not open the page', { retryable: true })));
      if (err.category === 'timeout') tally.timeouts++;
      throw err;
    } finally {
      halt.abort();
      clock.stop();
      request.signal?.removeEventListener('abort', cancel);
      tally.requestMs += now() - started;
    }
  }

  async function once(request: CrawlRequest, url: URL, tally: CrawlTally): Promise<CrawlResponse> {
    // Before a browser is started: most refused addresses never need one
    await http.authorize({ platform: request.platform, url: url.href, signal: request.signal });
    let slots = platformSlots.get(request.platform);
    if (!slots) platformSlots.set(request.platform, slots = new Semaphore(config.forPlatform(request.platform).browser.concurrency));
    const mine = slots;
    await orAbort(mine.acquire(), request.signal, () => mine.release());
    try {
      return await pool.withPage(request.platform, request.signal, ({ page, context }) => render(request, url, tally, page, context));
    } finally {
      mine.release();
    }
  }

  return {
    name: NAME,
    authorize: request => http.authorize(request),
    async fetch(request) {
      const url = targetOf(request, failure);
      if (request.signal?.aborted) throw failure('cancelled', 'Request cancelled');
      if ((request.method ?? 'GET') !== 'GET' || request.body !== undefined) throw failure('config', 'The browser only opens pages (GET)');
      const tally: CrawlTally = { requests: 0, http403: 0, http429: 0, timeouts: 0, requestMs: 0 };
      return withRetries({
        request, tally, maxRetries: config.forPlatform(request.platform).browser.maxRetries, sleep, now,
        classify: e => classifyThrown(failure, e, url.host, false),
      }, () => once(request, url, tally));
    },
    stats: () => pool.stats(),
    close: graceMs => pool.close(graceMs),
  };
}

const lowerCase = (headers: Record<string, string> = {}) => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
