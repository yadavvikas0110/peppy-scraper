import type { Browser, BrowserContext, LaunchOptions, Page } from 'playwright';
import { availableMb, residentMb } from './browser.memory';
import type { BrowserLimits } from './crawl.config';
import { CrawlError, CrawlErrorCategory } from './crawl.errors';
import { orAbort } from './crawl.limits';

/**
 * Our own Chromium processes: started when a page is needed, shared by all platforms, closed when idle.
 *
 *   browser (maxBrowsers) → context (maxContexts; one platform, own cookies) → page (maxPages; one fetch)
 *
 * A context lives as long as it has pages, so with one page per context every fetch starts without cookies. A browser is
 * replaced after maxUses pages, above maxMemoryMb, or when it no longer reacts: it gets no new page, and is closed
 * when its last page is done. Until then it counts against maxBrowsers, so there are never more than allowed.
 */

const NAME = 'playwright' as const;
/** Closing something that hangs must not hang us */
const CLEANUP_MS = 5000;
const LAUNCH_MS = 30_000;
const MONITOR_MS = 10_000;
const KILL_FACTOR = 1.5;

/**
 * The browser itself gets no network: every name and address fails to resolve. Pages work because the provider answers
 * each request itself (playwright.provider.ts), so whatever its rules do not see, redirects and WebSockets included, goes nowhere.
 */
const NO_NETWORK = ['--host-resolver-rules=MAP * ~NOTFOUND', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'];
/** The environment of this process holds database and API credentials; a browser needs none of them. */
const BROWSER_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LD_LIBRARY_PATH', 'FONTCONFIG_PATH', 'FONTCONFIG_FILE', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR'];

const fail = (category: CrawlErrorCategory, message: string, retryable = false) => new CrawlError({ category, provider: NAME, message, retryable });

interface ContextSlot { platform: string; pages: number; closing?: boolean; ready: Promise<BrowserContext> }
interface BrowserSlot {
  id: number;
  ready: Promise<Browser>;
  browser?: Browser;
  /** Process ids: the browser's own first */
  pids: number[];
  contexts: Set<ContextSlot>;
  uses: number;
  rssMb: number | null;
  /** Why it gets no new pages */
  retired?: string;
  idle?: NodeJS.Timeout;
  ending?: Promise<void>;
  gone: boolean;
}

export interface BrowserPoolStats {
  browsers: number; contexts: number; pages: number; waiting: number;
  launched: number; crashed: number; replaced: number; pagesServed: number;
  /** All browsers together, last measurement */
  rssMb: number | null; peakRssMb: number;
}

export interface BrowserPoolDeps {
  limits: BrowserLimits;
  userAgent: string;
  logger?: Pick<Console, 'log' | 'warn'>;
  launch?: (options: LaunchOptions) => Promise<Browser>;
  memory?: { residentMb(pids: number[]): Promise<number | null>; availableMb(): number };
}

export interface PageLease { page: Page; context: BrowserContext; browserId: number }

const within = <T>(p: Promise<T>, ms: number): Promise<T> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Timed out')), ms);
  p.then(resolve, reject).finally(() => clearTimeout(timer));
});

export function createBrowserPool({ limits, userAgent, logger = console, ...deps }: BrowserPoolDeps) {
  const memory = deps.memory ?? { residentMb, availableMb };
  // Loaded on first use, so a process that never opens a page does not pay for it
  const launch = deps.launch ?? (async (options: LaunchOptions) => (await import('playwright')).chromium.launch(options));
  const slots = new Set<BrowserSlot>();
  const owned = new WeakSet<Page>();
  const waiting = new Set<() => void>();
  const count = { launched: 0, crashed: 0, replaced: 0, pagesServed: 0, peakRssMb: 0 };
  let nextId = 1;
  let closing = false;
  let monitor: NodeJS.Timeout | undefined;

  const log = (level: 'log' | 'warn', slot: BrowserSlot, event: string, more: Record<string, string | number | null> = {}) => logger[level](
    `[crawl] browser=${slot.id} event=${event} ${Object.entries({ ...more, pages: slot.uses, rssMb: slot.rssMb }).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  const changed = () => { for (const wake of [...waiting]) wake(); };
  const pagesOf = (slot: BrowserSlot) => [...slot.contexts].reduce((n, c) => n + c.pages, 0);

  /** The slot is free again. Everything still using this browser fails with "closed". */
  function forget(slot: BrowserSlot): void {
    if (slot.gone) return;
    slot.gone = true;
    clearTimeout(slot.idle);
    slots.delete(slot);
    if (!slots.size) { clearInterval(monitor); monitor = undefined; }
    changed();
  }

  /** Only for a browser this pool started that does not close by itself */
  function kill(slot: BrowserSlot): void {
    if (slot.browser?.isConnected() && slot.pids[0]) {
      try { process.kill(slot.pids[0], 'SIGKILL'); } catch { /* already gone */ }
    }
  }

  function end(slot: BrowserSlot, reason: string): Promise<void> {
    if (slot.gone) return Promise.resolve();
    slot.retired ??= reason;
    return (slot.ending ??= shut(slot));
  }
  async function shut(slot: BrowserSlot): Promise<void> {
    log('log', slot, 'closed', { reason: slot.retired ?? null });
    try {
      await within(slot.ready.then(b => b.close()), CLEANUP_MS);
    } catch {
      kill(slot);
    }
    forget(slot);
  }

  function retire(slot: BrowserSlot, reason: string): void {
    if (slot.retired || slot.gone) return;
    slot.retired = reason;
    count.replaced++;
    if (!slot.contexts.size) void end(slot, reason);
  }

  async function start(slot: BrowserSlot): Promise<Browser> {
    let browser: Browser;
    try {
      browser = await launch({
        headless: true, chromiumSandbox: limits.sandbox, timeout: LAUNCH_MS, args: NO_NETWORK,
        ...(limits.executablePath ? { executablePath: limits.executablePath } : {}),
        env: Object.fromEntries(BROWSER_ENV.flatMap(k => (process.env[k] === undefined ? [] : [[k, process.env[k]!]]))),
        // Playwright would end this whole process on a signal; the pipelines save their checkpoints first
        handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      });
    } catch (e) {
      forget(slot);
      const text = e instanceof Error ? e.message : '';
      if (/executable doesn't exist/i.test(text)) throw fail('config', 'Chromium is not installed (npx playwright install --with-deps chromium-headless-shell)');
      if (/shared libraries|sandbox/i.test(text)) throw fail('config', 'Chromium cannot start on this server: system libraries or sandbox support are missing (docs/PLAYWRIGHT_PROVIDER.md)');
      throw fail('unavailable', 'Chromium did not start', true);
    }
    slot.browser = browser;
    count.launched++;
    browser.on('disconnected', () => {
      if (!slot.retired && !closing) { count.crashed++; log('warn', slot, 'crashed'); }
      forget(slot);
    });
    monitor ??= setInterval(() => { void measure(); }, MONITOR_MS).unref();
    await measureOne(slot);
    log('log', slot, 'launched');
    return browser;
  }

  async function measureOne(slot: BrowserSlot): Promise<void> {
    if (!slot.browser || slot.gone) return;
    try {
      const cdp = await within(slot.browser.newBrowserCDPSession(), CLEANUP_MS);
      const { processInfo } = await within(cdp.send('SystemInfo.getProcessInfo'), CLEANUP_MS);
      await cdp.detach().catch(() => {});
      slot.pids = processInfo.sort((a, b) => Number(b.type === 'browser') - Number(a.type === 'browser')).map(p => p.id);
      slot.rssMb = await memory.residentMb(slot.pids);
    } catch { return; /* closing, or measured next time */ }
    count.peakRssMb = Math.max(count.peakRssMb, slot.rssMb ?? 0);
    if ((slot.rssMb ?? 0) > limits.maxMemoryMb) {
      log('warn', slot, 'over_memory', { limitMb: limits.maxMemoryMb });
      retire(slot, 'memory');
      if ((slot.rssMb ?? 0) > limits.maxMemoryMb * KILL_FACTOR) await end(slot, 'memory');
    }
  }

  const lowMemory = () => limits.minFreeMemoryMb > 0 && memory.availableMb() < limits.minFreeMemoryMb;

  async function measure(): Promise<void> {
    await Promise.all([...slots].map(measureOne));
    // The API needs the memory more than an idle browser does
    if (lowMemory()) for (const slot of slots) if (!slot.contexts.size) retire(slot, 'server_memory');
  }

  /** Takes a place for one page, or returns null when all are taken. Synchronous, so two callers never take the same one. */
  function reserve(platform: string): { slot: BrowserSlot; context: ContextSlot } | null {
    const usable = [...slots].filter(s => !s.retired && !s.gone);
    for (const slot of usable) for (const context of slot.contexts) {
      if (context.platform === platform && !context.closing && context.pages < limits.maxPages) { context.pages++; slot.uses++; return used(slot, context); }
    }
    let slot = usable.find(s => s.contexts.size < limits.maxContexts);
    if (!slot) {
      if (slots.size >= limits.maxBrowsers) return null;
      const fresh: BrowserSlot = { id: nextId++, ready: Promise.resolve(null as never), pids: [], contexts: new Set(), uses: 0, rssMb: null, gone: false };
      slots.add(fresh);
      fresh.ready = start(fresh);
      slot = fresh;
    }
    clearTimeout(slot.idle);
    const context: ContextSlot = {
      platform, pages: 1,
      ready: slot.ready.then(async b => {
        const c = await within(b.newContext({ userAgent, locale: 'en-US', serviceWorkers: 'block', acceptDownloads: false }), CLEANUP_MS);
        // No route of a page of ours: a popup, for instance
        await c.route('**/*', route => route.abort());
        // A window the site opened without a link to its page. Ours are registered as soon as they exist.
        c.on('page', p => { setTimeout(() => { if (!owned.has(p)) void p.close().catch(() => {}); }, CLEANUP_MS).unref(); });
        return c;
      }),
    };
    context.ready.catch(() => {});
    slot.contexts.add(context);
    slot.uses++;
    return used(slot, context);
  }
  function used(slot: BrowserSlot, context: ContextSlot) {
    if (slot.uses >= limits.maxUses) retire(slot, 'uses');
    return { slot, context };
  }

  async function release(slot: BrowserSlot, context: ContextSlot, page: Page | undefined): Promise<void> {
    if (!slot.gone) {
      try {
        if (page) await within(page.close(), CLEANUP_MS);
        if (context.pages === 1) context.closing = true;
        if (context.closing) await within(context.ready.then(c => c.close(), () => {}), CLEANUP_MS);
      } catch {
        if (!slot.gone) { log('warn', slot, 'unresponsive'); retire(slot, 'unresponsive'); kill(slot); }
      }
    }
    context.pages--;
    if (!context.pages) slot.contexts.delete(context);
    if (!slot.contexts.size && !slot.gone) {
      if (slot.retired) await end(slot, slot.retired);
      else { clearTimeout(slot.idle); slot.idle = setTimeout(() => retireIdle(slot), limits.idleMs).unref(); }
    }
    changed();
  }
  const retireIdle = (slot: BrowserSlot) => { if (!slot.contexts.size) void end(slot, 'idle'); };

  /** Waits until a place may be free, the pool closes or the time is over */
  function nextChange(ms: number, signal: AbortSignal | undefined): Promise<void> {
    let wake = () => {};
    const p = new Promise<void>(resolve => {
      const timer = setTimeout(() => wake(), ms);
      wake = () => { clearTimeout(timer); waiting.delete(wake); resolve(); };
      waiting.add(wake);
    });
    return orAbort(p, signal).catch(e => { wake(); throw e; });
  }

  async function reserveOrWait(platform: string, signal: AbortSignal | undefined) {
    const until = Date.now() + limits.queueMs;
    for (;;) {
      if (signal?.aborted || closing) throw fail('cancelled', closing ? 'The browsers are shutting down' : 'Request cancelled');
      const [free, needed] = [memory.availableMb(), limits.minFreeMemoryMb];
      if (needed > 0 && free < needed) {
        for (const slot of slots) if (!slot.contexts.size) retire(slot, 'server_memory');
        throw fail('unavailable', `Too little memory for a browser page (${free} MB available, ${needed} MB must stay free)`, true);
      }
      const place = pagesInUse() < limits.maxNavigations ? reserve(platform) : null;
      if (place) return place;
      const left = until - Date.now();
      if (left <= 0) throw fail('unavailable', `No free browser page within ${limits.queueMs} ms`, true);
      await nextChange(left, signal);
    }
  }
  const pagesInUse = () => [...slots].reduce((n, s) => n + pagesOf(s), 0);

  return {
    /** Runs `work` with a new page and always gives page, context and place back, whatever happens. */
    async withPage<T>(platform: string, signal: AbortSignal | undefined, work: (lease: PageLease) => Promise<T>): Promise<T> {
      const { slot, context } = await reserveOrWait(platform, signal);
      let page: Page | undefined;
      try {
        const c = await orAbort(context.ready, signal);
        // A page that arrives after the abort goes down with its context
        page = await orAbort<Page>(within(c.newPage().then(p => { owned.add(p); return p; }), CLEANUP_MS), signal, late => { void late.close().catch(() => {}); });
        count.pagesServed++;
        return await work({ page: page!, context: c, browserId: slot.id });
      } catch (e) {
        if (e instanceof CrawlError) throw e;
        throw fail('unavailable', slot.gone ? 'The browser ended while it was working on the page' : 'The browser could not open the page', true);
      } finally {
        await release(slot, context, page);
      }
    },
    stats(): BrowserPoolStats {
      const rss = [...slots].map(s => s.rssMb).filter((v): v is number => v !== null);
      return {
        browsers: slots.size, contexts: [...slots].reduce((n, s) => n + s.contexts.size, 0), pages: pagesInUse(), waiting: waiting.size,
        ...count, rssMb: rss.length ? rss.reduce((a, b) => a + b, 0) : null,
      };
    },
    /** Measures now instead of at the next interval */
    measure,
    /** No new pages; those at work may finish within `graceMs`, then every browser is closed. */
    async close(graceMs = 10_000): Promise<void> {
      closing = true;
      changed();
      const until = Date.now() + graceMs;
      while (pagesInUse() && Date.now() < until) await nextChange(until - Date.now(), undefined);
      await Promise.all([...slots].map(s => end(s, 'shutdown')));
    },
  };
}

export type BrowserPool = ReturnType<typeof createBrowserPool>;
