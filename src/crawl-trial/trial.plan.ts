import { CrawlConfig, loadCrawlConfig } from '../shared/crawl/crawl.config';
import { assertAllowedUrl } from '../shared/crawl/crawl.policy';
import type { TrialArgs } from './trial.args';
import type { Machine } from './trial.machine';
import { AUTHORIZATION, productToken } from '../shared/crawl/live-run';

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
/** Names many machines share, and IP addresses, do not designate a server */
const isHostname = (name: string) => HOSTNAME.test(name) && !/^localhost(\.|$)|^[\d.]+$/i.test(name);

/** Both the name and the machine must match: two servers can share a hostname, or a copied .env. */
export function machineBlockers(env: NodeJS.ProcessEnv, machine: Machine): string[] {
  const out: string[] = [];
  const name = env.CRAWL_TRIAL_HOST?.trim() ?? '';
  const id = env.CRAWL_TRIAL_HOST_ID?.trim() ?? '';
  if (!name) out.push('CRAWL_TRIAL_HOST is not set: name the one server the trial may run on');
  else if (!isHostname(name)) out.push('CRAWL_TRIAL_HOST is not a usable hostname');
  if (!isHostname(machine.host)) out.push('This server has no usable hostname');
  else if (isHostname(name) && name !== machine.host) out.push(`This server is "${machine.host}"; the trial may only run on "${name}" (CRAWL_TRIAL_HOST)`);
  if (!/^[0-9a-f]{16}$/.test(id)) out.push('CRAWL_TRIAL_HOST_ID is not set or not valid: use the hostId a dry run prints on the designated server');
  if (!machine.id) out.push('This server cannot be identified (/etc/machine-id is missing or empty; in a container, mount it from the host)');
  else if (/^[0-9a-f]{16}$/.test(id) && id !== machine.id) out.push('This is another machine than the designated one (CRAWL_TRIAL_HOST_ID)');
  return out;
}

/** Settings a trial never takes from the environment: no retry, no fallback, robots.txt required, two kinds of page. */
export function trialConfig(args: Pick<TrialArgs, 'concurrency'>, env: NodeJS.ProcessEnv): CrawlConfig {
  return loadCrawlConfig({
    ...Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('CRAWL_'))),
    CRAWL_PROVIDER: 'amazon:internal-http',
    CRAWL_FALLBACK: 'none',
    CRAWL_DISTRIBUTED_LIMITER_ENABLED: '', // the trial never uses them; liveBlockers refuses to run beside them
    CRAWL_ROBOTS: 'required',
    CRAWL_ROBOTS_AGENT: productToken(env.CRAWL_HTTP_USER_AGENT) ?? '*',
    CRAWL_ALLOWED_DOMAINS: 'amazon:www.amazon.ae',
    CRAWL_ALLOWED_PATHS: 'amazon:/dp/|/*/dp/|/s?',
    CRAWL_HTTP_MAX_RETRIES: '0',
    CRAWL_HTTP_CONCURRENCY: String(args.concurrency),
    CRAWL_HTTP_DAILY_BUDGET: '',
    CRAWL_HTTP_MIN_INTERVAL_MS: '0', // the trial spaces both providers' requests together (trial.run.ts)
  });
}

/** Why a live run may not start. Empty = it may. */
export function liveBlockers(args: TrialArgs, env: NodeJS.ProcessEnv, machine: Machine, config: CrawlConfig): string[] {
  const out = machineBlockers(env, machine);
  if (env.pm_id !== undefined) out.push('Started by PM2: a trial is started by hand only');
  if (!args.authorization) out.push('--authorization is missing: say where the permission for this run is recorded');
  else if (!AUTHORIZATION.test(args.authorization)) out.push('--authorization must name the written permission: 8-200 plain characters with its number or date');
  if (!productToken(env.CRAWL_HTTP_USER_AGENT)) out.push('CRAWL_HTTP_USER_AGENT must identify us and give a contact, e.g. "ExampleBot/1.0 (+https://example.com/bot)"');
  if (args.providers.includes('scrape-do') && !env.SCRAPE_DO_TOKEN?.trim()) out.push('SCRAPE_DO_TOKEN is not set');
  if (/(^|,)\s*(amazon\s*:\s*)?(internal-http|playwright)/i.test(env.CRAWL_PROVIDER ?? '')) {
    out.push('CRAWL_PROVIDER already sends Amazon pages through our own client here; its limits do not count the trial\'s requests');
  }
  if (!['', 'false'].includes(env.CRAWL_DISTRIBUTED_LIMITER_ENABLED?.trim() ?? '')) out.push('CRAWL_DISTRIBUTED_LIMITER_ENABLED is on: the trial does not take part in the shared limits, so other processes could exceed them together with it');
  for (const t of args.targets) {
    try { assertAllowedUrl(config, args.retailer, new URL(t.url)); } catch (e) { out.push(`${t.url}: ${e instanceof Error ? e.message : e}`); }
  }
  return [...new Set(out)];
}

export function plannedRequests(args: TrialArgs) {
  const pages = args.targets.length * args.providers.length;
  const requests = pages + 1; // robots.txt
  return {
    pages, requestsWithoutRedirects: requests, cap: args.maxRequests, fitsInCap: requests <= args.maxRequests,
    minimumDurationSeconds: Math.round(((Math.min(requests, args.maxRequests) - 1) * args.delayMs) / 1000),
  };
}
