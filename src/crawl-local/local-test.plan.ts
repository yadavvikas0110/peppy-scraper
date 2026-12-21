import * as fs from 'fs';
import { AUTHORIZATION, productToken } from '../shared/crawl/live-run';
import { isLocalMode } from '../local/local-guard';
import { loadCrawlConfig } from '../shared/crawl/crawl.config';
import type { LocalProvider, LocalTestArgs } from './local-test.args';
import { assertRetailerUrl, PageKind, Retailer } from './retailers';

/** What may be fetched: the approvals file, and the settings of a run. */

export interface Target { url: string; kind: PageKind; /** Of the keyword that led here; without it the category is inferred from the name */ category?: { broad: string; sub: string } }

export interface Approval {
  retailer: string;
  /** Where the written permission is recorded */
  authorization: string;
  approvedBy: string;
  /** Last day (YYYY-MM-DD) */
  expires: string;
  providers: LocalProvider[];
  maxRequests: number;
  urls: Target[];
  /** Browser only: other hosts whose scripts and data the page needs */
  resourceDomains: string[];
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** One retailer's entry, or null. Throws when the file cannot be read as one: a mistake must not look like "nothing approved". */
export function readApproval(file: string, retailer: Retailer): Approval | null {
  if (!fs.existsSync(file)) return null;
  let parsed: { approvals?: unknown };
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error(`${file} is not valid JSON`); }
  const entries = list(parsed?.approvals).filter((a): a is Record<string, unknown> => !!a && typeof a === 'object').filter(a => text(a.retailer) === retailer.key);
  if (entries.length > 1) throw new Error(`${file} has more than one entry for ${retailer.key}`);
  const [a] = entries;
  if (!a) return null;
  return {
    retailer: retailer.key, authorization: text(a.authorization), approvedBy: text(a.approvedBy), expires: text(a.expires),
    providers: list(a.providers).filter((p): p is LocalProvider => p === 'internal-http' || p === 'playwright'),
    maxRequests: typeof a.maxRequests === 'number' ? a.maxRequests : 0,
    resourceDomains: list(a.resourceDomains).map(text).filter(Boolean),
    urls: list(a.urls).map(u => {
      const { url, kind } = (u ?? {}) as { url?: unknown; kind?: unknown };
      if (!retailer.kinds.includes(kind as PageKind)) throw new Error(`${file}: the kind of a ${retailer.key} page must be ${retailer.kinds.join(' or ')}`);
      return { url: assertRetailerUrl(retailer, text(url)), kind: kind as PageKind };
    }),
  };
}

export function targetsOf(args: LocalTestArgs, retailer: Retailer, approval: Approval | null): Target[] {
  if (!args.urls.length) return (approval?.urls ?? []).filter(t => !args.kind || t.kind === args.kind);
  return args.urls.map(raw => {
    const url = assertRetailerUrl(retailer, raw);
    const kind = args.kind ?? approval?.urls.find(t => t.url === url)?.kind ?? retailer.kinds[0];
    if (!retailer.kinds.includes(kind)) throw new Error(`${retailer.name} pages here are ${retailer.kinds.join(' or ')}, not ${kind}`);
    return { url, kind };
  });
}

/** Why a live run may not start. Empty = it may. */
export function liveBlockers(args: LocalTestArgs, retailer: Retailer, approval: Approval | null, targets: Target[], env: NodeJS.ProcessEnv, now = new Date()): string[] {
  const out: string[] = [];
  if (!isLocalMode()) out.push('Not in local mode: start it with npm run crawl:local-test');
  if (env.pm_id !== undefined) out.push('Started by PM2: a test is started by hand only');
  if (!productToken(env.CRAWL_HTTP_USER_AGENT)) out.push('CRAWL_HTTP_USER_AGENT in .env.local must say who we are and how to reach us, e.g. "ExampleBot/1.0 (+https://example.com/bot)"');
  if (!approval) out.push(`${retailer.name} is not approved: no entry in ${args.approvals}`);
  else {
    if (!AUTHORIZATION.test(approval.authorization)) out.push('authorization must name the written permission: 8-200 plain characters with its number or date');
    if (!approval.approvedBy) out.push('approvedBy is missing');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(approval.expires) || Number.isNaN(Date.parse(approval.expires))) out.push('expires must be a date (YYYY-MM-DD)');
    else if (approval.expires < now.toISOString().slice(0, 10)) out.push(`The approval expired on ${approval.expires}`);
    if (!approval.providers.includes(args.provider)) out.push(`The approval does not cover ${args.provider}`);
    if (args.maxRequests > approval.maxRequests) out.push(`The approval covers ${approval.maxRequests} requests, --max-requests asks for ${args.maxRequests}`);
    for (const t of targets) if (!approval.urls.some(a => a.url === t.url && a.kind === t.kind)) out.push(`Not an approved page (${t.kind}): ${t.url}`);
  }
  if (!targets.length) out.push('No URL to test');
  if (targets.length > 5) out.push('More than 5 URLs: choose some with --url');
  if (args.save) out.push(...saveBlockers(env));
  return out;
}

export const saveBlockers = (env: NodeJS.ProcessEnv): string[] =>
  !isLocalMode() ? ['Saving is possible in local mode only'] : env.MONGODB_URI?.trim() ? [] : ['--save: MONGODB_URI is not set in .env.local'];

/** Settings a test never takes from the environment: one provider, no fallback, no retry, no proxy, robots.txt required, one request at a time. */
export function runSettings(args: Pick<LocalTestArgs, 'provider' | 'maxRequests' | 'delayMs'>, retailer: Retailer, targets: Target[], approval: Pick<Approval, 'resourceDomains'> | null, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const settings: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(env).filter(([k]) => /^(CRAWL|REDIS)_/.test(k) && !/^CRAWL_(PROXY|HTTP_DAILY|BROWSER_RESOURCE)/.test(k))),
    CRAWL_PROVIDER: `${retailer.platform}:${args.provider}`,
    CRAWL_FALLBACK: 'none',
    CRAWL_ENABLED: 'true',
    CRAWL_ROBOTS: 'required',
    CRAWL_ROBOTS_AGENT: productToken(env.CRAWL_HTTP_USER_AGENT) ?? '*',
    CRAWL_ALLOWED_DOMAINS: `${retailer.platform}:${[...new Set(targets.map(t => new URL(t.url).hostname))].join('|') || 'invalid.invalid'}`,
    CRAWL_ALLOWED_PATHS: '',
    CRAWL_HTTP_MAX_RETRIES: '0', CRAWL_BROWSER_MAX_RETRIES: '0',
    CRAWL_HTTP_CONCURRENCY: '1', CRAWL_BROWSER_CONCURRENCY: '1',
    CRAWL_HTTP_MIN_INTERVAL_MS: String(args.delayMs),
    CRAWL_BROWSER_ENABLED: String(args.provider === 'playwright'),
    CRAWL_BROWSER_RESOURCE_DOMAINS: approval?.resourceDomains.length ? `${retailer.platform}:${approval.resourceDomains.join('|')}` : '',
  };
  loadCrawlConfig(settings); // a wrong setting ends the command here, not during the run
  return settings;
}
