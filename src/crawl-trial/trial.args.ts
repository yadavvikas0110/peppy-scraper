import * as fs from 'fs';

/** Command line of the crawler trial. No other import on purpose: this is read before anything else is loaded. */

export type TrialProvider = 'internal-http' | 'scrape-do';
export type TrialPageKind = 'product' | 'listing';
export interface TrialTarget { url: string; kind: TrialPageKind }

export interface TrialArgs {
  retailer: 'amazon';
  providers: TrialProvider[];
  targets: TrialTarget[];
  /** Every request of the run counts: both providers, redirects and robots.txt */
  maxRequests: number;
  concurrency: number;
  delayMs: number;
  live: boolean;
  /** Where the permission for this run is recorded (ticket, e-mail, contract clause) */
  authorization: string | null;
}

/** The size of the pilot. Constants on purpose: a larger trial needs a reviewed change, not an option. */
export const MAX_URLS = 20;
export const MAX_REQUESTS = 45;
const LIMITS = { 'max-requests': [1, MAX_REQUESTS], concurrency: [1, 3], 'delay-ms': [1000, 600_000] } as const;

export const USAGE = `Usage: npm run crawl:trial -- --retailer amazon --provider internal-http|scrape-do|both --max-requests N
         (--url URL ... | --urls FILE) [--concurrency 1] [--delay-ms 5000]
         [--live --authorization "REFERENCE"]
Without --live nothing is sent: the plan is checked and printed.`;

/** Only pages both providers can be compared on: a product page or a search page of amazon.ae */
export function targetOf(raw: string): TrialTarget {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`Not a URL: ${raw}`); }
  if (u.protocol !== 'https:' || u.host !== 'www.amazon.ae' || u.username) throw new Error(`Only https://www.amazon.ae pages can be tried: ${raw}`);
  if (/^\/dp\/[A-Z0-9]{10}\/?$/.test(u.pathname)) return { url: u.href, kind: 'product' };
  if (u.pathname === '/s' && u.searchParams.get('k')) return { url: u.href, kind: 'listing' };
  throw new Error(`Only product (/dp/ASIN) and search (/s?k=...) pages can be tried: ${raw}`);
}

export function parseTrialArgs(argv: string[], readFile: (path: string) => string = p => fs.readFileSync(p, 'utf8')): TrialArgs {
  const values = new Map<string, string>();
  const urls: string[] = [];
  let live = false;
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '');
    if (argv[i] === '--live') { live = true; continue; }
    if (!argv[i].startsWith('--') || !['retailer', 'provider', 'url', 'urls', 'authorization', ...Object.keys(LIMITS)].includes(name)) throw new Error(`Unknown option ${argv[i]}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
    if (name === 'url') urls.push(value);
    else if (values.has(name)) throw new Error(`--${name} is given twice`);
    else values.set(name, value);
  }

  const int = (name: keyof typeof LIMITS, fallback?: number): number => {
    const raw = values.get(name);
    if (raw === undefined) {
      if (fallback === undefined) throw new Error(`--${name} is required`);
      return fallback;
    }
    const [min, max] = LIMITS[name];
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} must be a whole number from ${min} to ${max}`);
    return n;
  };

  if (values.get('retailer') !== 'amazon') throw new Error('--retailer is required (only "amazon" is supported)');
  const provider = values.get('provider');
  if (provider !== 'internal-http' && provider !== 'scrape-do' && provider !== 'both') throw new Error('--provider is required: internal-http, scrape-do or both');
  const file = values.get('urls');
  if (file) urls.push(...readFile(file).split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')));
  const targets = [...new Set(urls)].map(targetOf);
  if (!targets.length) throw new Error('No pages: give --url or --urls');
  if (targets.length > MAX_URLS) throw new Error(`Too many pages (${targets.length}); a trial takes at most ${MAX_URLS}`);

  return {
    retailer: 'amazon',
    providers: provider === 'both' ? ['internal-http', 'scrape-do'] : [provider],
    targets, live,
    maxRequests: int('max-requests'),
    concurrency: int('concurrency', 1),
    delayMs: int('delay-ms', 5000),
    authorization: values.get('authorization')?.trim() || null,
  };
}
