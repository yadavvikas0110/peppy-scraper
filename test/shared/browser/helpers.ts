/// <reference types="node" />
import * as fs from 'fs';
import type { Browser, LaunchOptions } from 'playwright';
import { chromium } from 'playwright';
import { createBrowserPool } from '../../../src/shared/crawl/browser.pool';
import { residentMb } from '../../../src/shared/crawl/browser.memory';
import { loadCrawlConfig } from '../../../src/shared/crawl/crawl.config';
import { createCrawlLimits } from '../../../src/shared/crawl/crawl.limits';
import type { ProxySource } from '../../../src/shared/crawl/crawl.proxy';
import { createHttpTransport } from '../../../src/shared/crawl/http.transport';
import { createInternalHttpProvider } from '../../../src/shared/crawl/internal-http.provider';
import { createPlaywrightProvider } from '../../../src/shared/crawl/playwright.provider';

/** Real Chromium, headless, one at a time; every site is a local server. */
const CHROME = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
export const BROWSER_PATH: string | undefined = (() => {
  if (process.env.CRAWL_BROWSER_PATH) return process.env.CRAWL_BROWSER_PATH;
  const own = chromium.executablePath();
  // Playwright's own: undefined lets it pick the small headless build. Only the latter may be installed.
  if (fs.existsSync(own) || fs.existsSync(own.replace(/chromium-(\d+).*/, 'chromium_headless_shell-$1'))) return undefined;
  const found = CHROME.find(p => fs.existsSync(p));
  if (!found) throw new Error('These tests need a browser: npx playwright install chromium-headless-shell');
  return found;
})();

export const AGENT = 'ExampleBot/1.0 (+https://example.com/bot)';
export const ENV = {
  CRAWL_BROWSER_ENABLED: 'true', CRAWL_PROVIDER: 'amazon:playwright', CRAWL_FALLBACK: 'none', CRAWL_HTTP_USER_AGENT: AGENT,
  CRAWL_ALLOWED_DOMAINS: '127.0.0.1', CRAWL_ROBOTS: 'ignore', CRAWL_HTTP_MIN_INTERVAL_MS: '0', CRAWL_BROWSER_MAX_RETRIES: '0',
  CRAWL_BROWSER_TIMEOUT_MS: '15000', CRAWL_BROWSER_MIN_FREE_MB: '0', ...(BROWSER_PATH ? { CRAWL_BROWSER_PATH: BROWSER_PATH } : {}),
};

export function browserSetup(env: NodeJS.ProcessEnv = {}, more: { proxies?: ProxySource; memory?: { residentMb?: typeof residentMb; availableMb?: () => number } } = {}) {
  const config = loadCrawlConfig({ ...ENV, ...env });
  const lines: string[] = [];
  const launches: LaunchOptions[] = [];
  const real: Browser[] = [];
  const logger = { log: (l: string) => { lines.push(l); }, warn: (l: string) => { lines.push(l); } };
  const limits = createCrawlLimits(config);
  const transport = createHttpTransport();
  const http = createInternalHttpProvider({ config, limits, transport, proxies: more.proxies });
  const pool = createBrowserPool({
    limits: config.browser!, userAgent: config.userAgent, logger,
    launch: async options => { launches.push(options); const started = await chromium.launch(options); real.push(started); return started; },
    memory: { residentMb, availableMb: () => 8000, ...more.memory },
  });
  const slept: number[] = [];
  const provider = createPlaywrightProvider({ config, browser: config.browser!, limits, transport, http, pool, proxies: more.proxies, logger, sleep: async ms => { slept.push(ms); } });
  const get = (url: string, extra = {}) => provider.fetch({ platform: 'amazon', url, ...extra });
  /** What Chromium itself has open, not what the pool believes */
  const open = () => real.flatMap(r => r.contexts()).reduce((n, c) => [n[0] + 1, n[1] + c.pages().length], [0, 0]);
  return { open, config, limits, http, pool, provider, get, lines, launches, slept, close: async () => { await pool.close(0); await transport.close(); } };
}
export type BrowserSetup = ReturnType<typeof browserSetup>;

export const isRunning = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
export const until = async (done: () => boolean, ms = 8000): Promise<void> => {
  for (const end = Date.now() + ms; !done();) {
    if (Date.now() > end) throw new Error('Waited too long');
    await new Promise(r => setTimeout(r, 20));
  }
};
