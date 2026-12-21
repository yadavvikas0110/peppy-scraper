import { ALLOW_ALL, isAllowed, parseRobots, RobotsRules } from '../../custom/core/robots';
import { profileForUrl } from '../scrapedo/scrapedo.profiles';
import type { CrawlConfig } from './crawl.config';
import { CrawlError, CrawlErrorCategory, isRefusal } from './crawl.errors';
import { orAbort } from './crawl.limits';

/**
 * What our own client may ask for: the platform must be switched on, the URL must be on its allowed domains and paths,
 * and robots.txt must allow it. Passing these checks is a technical minimum, not permission: robots.txt does not
 * replace the site's terms or the client's agreement with it.
 */

const refuse = (category: CrawlErrorCategory, message: string) => new CrawlError({ category, provider: 'internal-http', message });

export function assertEnabled(config: CrawlConfig, platform: string): void {
  if (!config.forPlatform(platform).enabled) throw refuse('disabled', `${platform} is switched off (CRAWL_ENABLED)`);
}

export function isAllowedHost(config: CrawlConfig, platform: string, url: URL): boolean {
  const { allowedDomains } = config.forPlatform(platform);
  const host = url.hostname.toLowerCase();
  if (allowedDomains) return allowedDomains.some(d => host === d || host.endsWith(`.${d}`));
  const owner = profileForUrl(url.href)?.key;
  return owner !== undefined && owner === (platform === 'carrefour-now' ? 'carrefour' : platform);
}

export function assertAllowedHost(config: CrawlConfig, platform: string, url: URL): void {
  if (!isAllowedHost(config, platform, url)) throw refuse('disallowed', `${url.host} is not an allowed domain for ${platform}`);
}

/** Hosts named in CRAWL_BROWSER_RESOURCE_DOMAINS: a page may load scripts and data from them. The operator vouches for them; their robots.txt is not read. */
export function isResourceHost(config: CrawlConfig, platform: string, url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return config.forPlatform(platform).browser.resourceDomains.some(d => host === d || host.endsWith(`.${d}`));
}

/** Everything that can be decided without a request */
export function assertAllowedUrl(config: CrawlConfig, platform: string, url: URL): void {
  assertEnabled(config, platform);
  assertAllowedHost(config, platform, url);
  const { allowedPaths } = config.forPlatform(platform);
  if (allowedPaths && !isAllowed({ allow: [...allowedPaths], disallow: ['/'] }, url.pathname + url.search)) {
    throw refuse('disallowed', `The path is not in the allowed paths of ${platform}`);
  }
}

/** The text of a robots.txt, or null when the site has none (404, 410). Rejects when it cannot be read. */
export type RobotsLoader = (platform: string, url: URL) => Promise<string | null>;

/** These say nothing about robots.txt itself, so they are passed on and not remembered. */
const NOT_ABOUT_ROBOTS: ReadonlySet<CrawlErrorCategory> = new Set(['budget', 'config', 'cancelled']);

/** Why robots.txt could not be evaluated. `refused`: the site turned us away, so "optional" does not help either. */
interface Unreadable { reason: string; refused: boolean }

export function createRobotsPolicy(config: CrawlConfig, load: RobotsLoader, now: () => number = Date.now) {
  const cache = new Map<string, { rules: Promise<RobotsRules | Unreadable>; until: number }>();

  async function read(platform: string, origin: string): Promise<RobotsRules | Unreadable> {
    try {
      const text = await load(platform, new URL('/robots.txt', origin));
      if (text === null) return ALLOW_ALL;
      // An error or challenge page served as 200 is not a policy
      return /^\s*</.test(text) ? { reason: 'not a robots.txt', refused: false } : parseRobots(text, config.robotsAgent);
    } catch (e) {
      if (e instanceof CrawlError && NOT_ABOUT_ROBOTS.has(e.category)) throw e;
      return e instanceof CrawlError ? { reason: e.category, refused: isRefusal(e.category) } : { reason: 'unknown', refused: false };
    }
  }

  function rulesFor(platform: string, origin: string): Promise<RobotsRules | Unreadable> {
    const key = `${platform} ${origin}`;
    const known = cache.get(key);
    if (known && known.until > now()) return known.rules;
    const entry = { rules: read(platform, origin), until: Infinity };
    cache.set(key, entry);
    entry.rules.then(
      rules => { entry.until = now() + ('allow' in rules ? config.robotsTtlMs : config.robotsRetryMs); },
      () => { cache.delete(key); },
    );
    return entry.rules;
  }

  return {
    async assertAllowed(platform: string, url: URL, signal?: AbortSignal): Promise<void> {
      const { robots } = config.forPlatform(platform);
      if (robots === 'ignore') return;
      if (signal?.aborted) throw refuse('cancelled', 'Request cancelled');
      // The download is shared by all callers, so one caller's abort only ends its own wait
      const rules = await orAbort(rulesFor(platform, url.origin), signal);
      if ('reason' in rules) {
        if (robots === 'optional' && !rules.refused) return;
        throw refuse('policy_unknown', `robots.txt of ${url.host} could not be evaluated (${rules.reason}); no page is requested without it`);
      }
      if (!isAllowed(rules, url.pathname + url.search)) throw refuse('disallowed', `robots.txt of ${url.host} disallows this URL`);
    },
  };
}
