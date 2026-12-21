/// <reference types="node" />
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseTrialArgs, TrialProvider, TrialTarget } from '../../src/crawl-trial/trial.args';
import { liveBlockers, trialConfig } from '../../src/crawl-trial/trial.plan';
import { readMachine } from '../../src/crawl-trial/trial.machine';
import { redact } from '../../src/shared/crawl/live-run';
import { compare, readPage, summarize } from '../../src/crawl-trial/trial.report';
import { runTrial, TrialDeps, TrialPage } from '../../src/crawl-trial/trial.run';
import { loadCrawlConfig } from '../../src/shared/crawl/crawl.config';
import { createScrapeDoClient, ScrapeDoHttp } from '../../src/shared/scrapedo/scrapedo.client';
import { LocalServer, localServer } from '../shared/crawl/helpers';

const ROOT = path.join(__dirname, '..', '..');
const CARDS = fs.readFileSync(path.join(ROOT, 'test/ecommerce/fixtures/amazon-search-cards.html'), 'utf8');
const ASIN = (n: number) => `B0TEST${String(n).padStart(4, '0')}`;
const product = (price: number, more = '') => `<html><title>x</title><span id="productTitle">Phone X</span><div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">AED ${price}</span></span></div><div id="availability">In stock</div>${more}</html>`;
const CAPTCHA = '<html><title>Amazon.ae</title><form action="/errors/validateCaptcha"></form></html>';

const BASE = ['--retailer', 'amazon', '--provider', 'both', '--max-requests', '20', '--url', `https://www.amazon.ae/dp/${ASIN(1)}`];
const without = (name: string) => { const i = BASE.indexOf(name); return [...BASE.slice(0, i), ...BASE.slice(i + 2)]; };

describe('command line', () => {
  test('retailer, provider, request cap and pages must be given; nothing is live by default', () => {
    for (const name of ['--retailer', '--provider', '--max-requests', '--url']) assert.throws(() => parseTrialArgs(without(name)), Error, name);
    const a = parseTrialArgs(BASE);
    assert.deepEqual([a.live, a.concurrency, a.delayMs, a.maxRequests], [false, 1, 5000, 20]);
    assert.deepEqual(a.providers, ['internal-http', 'scrape-do']);
  });

  test('limits, typing mistakes and other pages are refused', () => {
    for (const extra of [['--max-requests', '9'], ['--concurrency', '4'], ['--delay-ms', '0'], ['--max-refusals', '3'], ['--force'], ['--no-robots'], ['--lvie'], ['--delay-ms'], ['--concurrency', '1.5']]) {
      assert.throws(() => parseTrialArgs([...BASE, ...extra]), Error, extra.join(' '));
    }
    assert.throws(() => parseTrialArgs([...without('--max-requests'), '--max-requests', '46']), /from 1 to 45/);
    for (const url of ['https://www.amazon.com/dp/B012345678', 'http://www.amazon.ae/dp/B012345678', 'https://www.amazon.ae/gp/bestsellers', 'https://www.amazon.ae/s', 'https://u:p@www.amazon.ae/dp/B012345678']) {
      assert.throws(() => parseTrialArgs([...BASE, '--url', url]), Error, url);
    }
  });

  test('a file of pages: comments and repeats are dropped, more than 20 pages is refused', () => {
    const args = [...without('--url'), '--urls', 'f'];
    const u = (n: number) => `https://www.amazon.ae/dp/${ASIN(n)}`;
    assert.equal(parseTrialArgs(args, () => `# list\n${u(1)}\n\n${u(1)}\nhttps://www.amazon.ae/s?k=air+fryer\n`).targets.length, 2);
    assert.throws(() => parseTrialArgs(args, () => Array.from({ length: 21 }, (_, i) => u(i)).join('\n')), /at most 20/);
  });
});

const AGENT = 'ExampleBot/1.0 (+https://example.com/bot)';
const MACHINE_ID = '0123456789abcdef0123456789abcdef';
const machine = readMachine(() => `${MACHINE_ID}\n`, 'crawl-1');

describe('before a live run', () => {
  const args = parseTrialArgs([...BASE, '--live', '--authorization', 'Contract 2026-14, section 3']);
  const ready = { CRAWL_TRIAL_HOST: 'crawl-1', CRAWL_TRIAL_HOST_ID: machine.id!, CRAWL_HTTP_USER_AGENT: AGENT, SCRAPE_DO_TOKEN: 't' };
  const blockers = (env: NodeJS.ProcessEnv, a = args, m = machine) => liveBlockers(a, env, m, trialConfig(a, env));
  const only = (found: string[], reason: RegExp) => { assert.equal(found.length, 1, found.join('; ')); assert.match(found[0], reason); };

  test('each condition blocks on its own', () => {
    assert.deepEqual(blockers(ready), []);
    only(blockers({ ...ready, SCRAPE_DO_TOKEN: '' }), /SCRAPE_DO_TOKEN/);
    only(blockers({ ...ready, pm_id: '0' }), /PM2/);
    only(blockers({ ...ready, CRAWL_PROVIDER: 'amazon:internal-http' }), /CRAWL_PROVIDER/);
    only(blockers({ ...ready, CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'true', REDIS_URL: 'redis://localhost' }), /does not take part in the shared limits/);
    only(blockers({ ...ready, CRAWL_PROVIDER: 'amazon:playwright', CRAWL_BROWSER_ENABLED: 'true' }), /CRAWL_PROVIDER/);
    only(blockers({ ...ready, CRAWL_ENABLED: 'amazon:false' }), /switched off/);
    assert.deepEqual(blockers({ ...ready, CRAWL_PROVIDER: 'noon:internal-http' }), []);
  });

  test('the server: name and machine id must both be given, well-formed and right', () => {
    for (const name of ['', ' ', 'localhost', 'localhost.localdomain', '127.0.0.1', '10.0.0.4', '*', 'crawl 1', 'crawl_1', '-crawl', 'crawl-1.', 'a..b', 'undefined\n']) {
      only(blockers({ ...ready, CRAWL_TRIAL_HOST: name }), /CRAWL_TRIAL_HOST/);
    }
    only(blockers({ ...ready, CRAWL_TRIAL_HOST: 'crawl-2' }), /may only run on "crawl-2"/);
    for (const id of ['', 'x', MACHINE_ID, machine.id!.toUpperCase().replace(/\d/g, 'Z')]) only(blockers({ ...ready, CRAWL_TRIAL_HOST_ID: id }), /CRAWL_TRIAL_HOST_ID is not set or not valid/);
    // The same name on another server, for example with a copied .env
    only(blockers(ready, args, readMachine(() => MACHINE_ID.replace('0', '1'), 'crawl-1')), /another machine/);
    for (const raw of ['', 'uninitialized', '0'.repeat(32)]) only(blockers(ready, args, readMachine(() => raw, 'crawl-1')), /cannot be identified/);
    only(blockers(ready, args, readMachine(() => { throw new Error('ENOENT'); }, 'crawl-1')), /cannot be identified/);
    // Two missing or malformed names never count as a match
    for (const name of ['', 'localhost', 'undefined']) assert.ok(blockers({ ...ready, CRAWL_TRIAL_HOST: name }, args, { host: name, id: machine.id }).length >= (name === 'undefined' ? 0 : 2), name);
  });

  test('the authorization names a document; the user agent says who we are', () => {
    only(blockers(ready, { ...args, authorization: null }), /--authorization is missing/);
    for (const a of ['yes', 'x', 'approved by client', '12345678', '--------']) only(blockers(ready, { ...args, authorization: a }), /--authorization must name/);
    for (const ua of ['', 'ExampleBot', 'ExampleBot/1.0', 'ExampleBot/1.0 (contact)', 'Mozilla/5.0 (+https://example.com/bot)', 'Googlebot/2.1 (+https://example.com/bot)', `${AGENT} Chrome/120`, 'ExampleBot/1.0 (+http://example.com)']) {
      only(blockers({ ...ready, CRAWL_HTTP_USER_AGENT: ua }), /CRAWL_HTTP_USER_AGENT/);
    }
    assert.deepEqual(blockers({ ...ready, CRAWL_HTTP_USER_AGENT: 'ExampleBot/1.0 (bot@example.com)' }), []);
  });

  test('the environment cannot loosen the rules of a trial', () => {
    const s = trialConfig(args, { CRAWL_ROBOTS: 'ignore', CRAWL_ALLOWED_DOMAINS: 'amazon:example.com', CRAWL_ALLOWED_PATHS: '/', CRAWL_HTTP_MAX_RETRIES: '5', CRAWL_HTTP_CONCURRENCY: '50', CRAWL_FALLBACK: 'scrape-do' }).forPlatform('amazon');
    assert.equal(trialConfig(args, { CRAWL_HTTP_USER_AGENT: AGENT, CRAWL_ROBOTS_AGENT: 'other' }).robotsAgent, 'ExampleBot');
    assert.deepEqual([s.robots, s.allowedDomains, s.maxRetries, s.concurrency, s.fallback], ['required', ['www.amazon.ae'], 0, 1, null]);
  });
});

/** The trial against a local shop: `site` answers our client, `viaScrapeDo` stands in for api.scrape.do. */
const open: LocalServer[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map(s => s.close())); });

interface Setup { pages?: number; providers?: TrialProvider[]; site?: (path: string) => [number, string, Record<string, string>?]; viaScrapeDo?: (path: string) => [number, string, Record<string, string>?]; robots?: string; robotsStatus?: number; options?: Partial<TrialDeps['args']>; onPage?: (p: TrialPage) => void; signal?: AbortSignal; client?: TrialDeps['scrapeDo'] }
async function trial(o: Setup) {
  const site = await localServer((q, r) => {
    const [status, body, headers] = q.url === '/robots.txt' ? [o.robotsStatus ?? 200, o.robots ?? 'User-agent: *\nDisallow: /private', {}] as const : (o.site ?? (() => [200, product(100)] as [number, string]))(q.url!);
    r.writeHead(status, headers); r.end(body);
  });
  open.push(site);
  const paid: string[] = [];
  const http: ScrapeDoHttp = async c => {
    const u = new URL(c.url!);
    const target = new URL(u.searchParams.get('url')!);
    assert.equal(u.searchParams.get('disableRetry'), 'true');
    assert.equal(u.searchParams.get('super'), null);
    paid.push(target.pathname);
    assert.equal(u.searchParams.get('disableRedirection'), 'true');
    assert.equal(c.maxRedirects, 0);
    const [status, data, headers] = (o.viaScrapeDo ?? (() => [200, product(100)] as [number, string]))(target.pathname);
    return { status, data, headers: { 'scrape.do-initial-status-code': String(status), ...(status === 200 ? { 'scrape.do-request-cost': '1' } : {}), ...headers } } as unknown as Awaited<ReturnType<ScrapeDoHttp>>;
  };
  const targets: TrialTarget[] = Array.from({ length: o.pages ?? 1 }, (_, i) => ({ url: `${site.url}/dp/${ASIN(i)}`, kind: 'product' }));
  const clock = { t: 1_800_000_000_000 };
  const slept: number[] = [];
  const args = { retailer: 'amazon' as const, providers: o.providers ?? ['internal-http', 'scrape-do'] as TrialProvider[], targets, maxRequests: 50, concurrency: 1, delayMs: 5000, ...o.options };
  const result = await runTrial({
    args, signal: o.signal ?? new AbortController().signal, onPage: o.onPage,
    config: loadCrawlConfig({ CRAWL_ALLOWED_DOMAINS: '127.0.0.1', CRAWL_HTTP_MAX_RETRIES: '0', CRAWL_HTTP_MIN_INTERVAL_MS: '0', CRAWL_HTTP_CONCURRENCY: String(args.concurrency) }),
    scrapeDo: o.client ?? createScrapeDoClient({ http, env: { SCRAPE_DO_TOKEN: 'secret-token' }, logger: { log() {}, warn() {} } }),
    now: () => clock.t, sleep: async ms => { slept.push(ms); clock.t += ms; },
  });
  return { result, slept, sent: site.hits.length + paid.length, own: site.hits.map(h => h.url!), paid };
}

describe('running a trial', () => {
  test('fetches every page once per provider, spaced, with robots.txt first', async () => {
    const { result, own, paid, slept, sent } = await trial({ pages: 2 });
    assert.deepEqual([result.stopReason, result.requestsSent, sent], [null, 5, 5]);
    assert.equal(own[0], '/robots.txt');
    assert.equal(paid.length, 2);
    assert.deepEqual(slept, [5000, 5000, 5000, 5000]);
    assert.deepEqual(result.pages.map(p => p.provider), ['internal-http', 'scrape-do', 'scrape-do', 'internal-http'], 'taking turns going first');
  });

  test('never sends more than the cap, whatever the concurrency, redirects included', async () => {
    for (const [maxRequests, concurrency] of [[1, 1], [4, 1], [7, 3], [10, 3]]) {
      const { result, sent } = await trial({ pages: 12, options: { maxRequests, concurrency }, site: p => (p.endsWith('?r') ? [200, product(1)] : [302, '', { location: `${p}?r` }]) });
      assert.ok(sent <= maxRequests, `${sent} > ${maxRequests}`);
      assert.equal(result.stopReason, 'cap_reached');
      assert.equal(result.pages.length, 24, 'every page is reported');
    }
  });

  test('at the cap, a request that was already sent may finish', async () => {
    const { result } = await trial({ pages: 6, providers: ['internal-http'], options: { maxRequests: 4, concurrency: 3 } });
    assert.deepEqual([result.stopReason, result.pages.filter(p => p.outcome === 'fetched').length], ['cap_reached', 3]);
  });

  const REFUSALS: Array<[name: string, answer: [number, string, Record<string, string>?], error: string]> = [
    ['403', [403, 'no'], 'blocked'], ['captcha', [200, CAPTCHA], 'blocked'], ['challenge as 503', [503, '<title>Just a moment...</title>'], 'blocked'],
    ['login 401', [401, 'no'], 'auth'], ['429', [429, 'slow down'], 'rate_limited'],
  ];
  for (const [name, answer, error] of REFUSALS) {
    test(`the first ${name} ends the run for both providers`, async () => {
      for (const providers of [['internal-http', 'scrape-do'], ['scrape-do', 'internal-http']] as TrialProvider[][]) {
        const { result, own, paid } = await trial({ pages: 10, providers, site: () => answer, viaScrapeDo: () => answer });
        assert.deepEqual([result.stopReason, own.length + paid.length, result.pages.length], ['refused', 2, 20], 'robots.txt and one page');
        assert.deepEqual([result.pages[0].provider, result.pages[0].outcome, result.pages[0].error], [providers[0], 'failed', error]);
        assert.ok(result.pages.slice(1).every(p => p.outcome === 'not_attempted'));
      }
    });
  }

  test('a redirect to a login page ends the run; the page is not opened', async () => {
    const ours = await trial({ pages: 5, providers: ['internal-http'], site: () => [302, '', { location: '/ap/signin?openid=1' }] });
    assert.deepEqual([ours.result.stopReason, ours.own.length], ['refused', 2]);
    const theirs = await trial({ pages: 5, providers: ['scrape-do'], viaScrapeDo: () => [302, '', { 'scrape.do-target-redirected-location': 'https://www.amazon.ae/ap/signin' }] });
    assert.deepEqual([theirs.result.stopReason, theirs.paid.length, theirs.result.pages[0].error], ['refused', 1, 'auth']);
  });

  test('robots.txt refused with 403 or 429 ends the run before any page', async () => {
    for (const status of [403, 429]) {
      const { result, own, paid } = await trial({ pages: 5, robotsStatus: status });
      assert.deepEqual([result.stopReason, own, paid], ['policy', ['/robots.txt'], []]);
    }
  });

  test('a redirect is followed only inside the allowed domains and what robots.txt allows', async () => {
    const outside = await trial({ site: () => [302, '', { location: 'http://localhost:1/dp/x' }], viaScrapeDo: () => [302, '', { 'scrape.do-target-redirected-location': 'https://example.com/' }] });
    assert.deepEqual(outside.result.pages.map(p => p.error), ['disallowed', 'disallowed']);
    assert.equal(outside.sent, 3);
    const inside = await trial({ providers: ['internal-http'], site: () => [302, '', { location: '/private/x' }] });
    assert.deepEqual([inside.result.pages[0].error, inside.own.length], ['disallowed', 2]);
    const viaService = await trial({ providers: ['scrape-do'], viaScrapeDo: () => [302, '', { 'scrape.do-target-redirected-location': '/dp/other' }] });
    assert.deepEqual([viaService.result.pages[0].error, viaService.paid.length], ['client_error', 1], 'reported, not followed');
  });

  test('a refusal also ends requests that are still open and pages that are waiting', async () => {
    const site = await localServer((q, r, hit) => {
      if (q.url === '/robots.txt') r.end('');
      else if (hit === 2) { /* never answered */ } else { r.writeHead(403); r.end(); }
    });
    open.push(site);
    const started = Date.now();
    const result = await runTrial({
      args: { retailer: 'amazon', providers: ['internal-http'], targets: Array.from({ length: 8 }, (_, i) => ({ url: `${site.url}/dp/${ASIN(i)}`, kind: 'product' as const })), maxRequests: 20, concurrency: 3, delayMs: 50 },
      config: loadCrawlConfig({ CRAWL_ALLOWED_DOMAINS: '127.0.0.1', CRAWL_HTTP_MIN_INTERVAL_MS: '0', CRAWL_HTTP_CONCURRENCY: '3', CRAWL_HTTP_MAX_RETRIES: '0' }), signal: new AbortController().signal,
    });
    assert.deepEqual([result.stopReason, site.hits.length], ['refused', 3]);
    assert.ok(Date.now() - started < 5000);
  });

  test("Scrape.do's own limit is not reported as the shop refusing us", async () => {
    const http: ScrapeDoHttp = async () => ({ status: 429, data: 'too many concurrent requests', headers: {} }) as unknown as Awaited<ReturnType<ScrapeDoHttp>>;
    const client = createScrapeDoClient({ http, env: { SCRAPE_DO_TOKEN: 't' }, logger: { log() {}, warn() {} } });
    const { result } = await trial({ providers: ['scrape-do'], client });
    assert.deepEqual([result.stopReason, summarize(result.pages, 'scrape-do').refusals.total], ['account', 0]);
  });

  test('a page robots.txt excludes is asked from neither provider', async () => {
    const { result, own, paid } = await trial({ robots: 'User-agent: *\nDisallow: /dp/' });
    assert.deepEqual([own, paid], [['/robots.txt'], []]);
    assert.deepEqual(result.pages.map(p => [p.outcome, p.error]), [['not_attempted', 'disallowed'], ['not_attempted', 'disallowed']]);
    const unreadable = await trial({ pages: 3, robots: '<html>' });
    assert.deepEqual([unreadable.result.stopReason, unreadable.sent], ['policy', 1]);
  });

  test('cancelling ends it at once and keeps what was fetched', async () => {
    const abort = new AbortController();
    const { result, sent } = await trial({ pages: 5, signal: abort.signal, onPage: () => abort.abort() });
    assert.deepEqual([result.stopReason, sent, result.pages.length], ['cancelled', 2, 10]);
    assert.deepEqual(result.pages.map(p => p.outcome).slice(0, 2), ['fetched', 'not_attempted']);
  });

  test('a cancelled run does not sit out its delay', async () => {
    const site = await localServer((q, r) => r.end(q.url === '/robots.txt' ? '' : product(1)));
    open.push(site);
    const abort = new AbortController();
    const started = Date.now();
    const done = runTrial({
      args: { retailer: 'amazon', providers: ['internal-http'], targets: [{ url: `${site.url}/dp/${ASIN(1)}`, kind: 'product' }], maxRequests: 5, concurrency: 1, delayMs: 600_000 },
      config: loadCrawlConfig({ CRAWL_ALLOWED_DOMAINS: '127.0.0.1', CRAWL_HTTP_MIN_INTERVAL_MS: '0' }), signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 100);
    assert.equal((await done).stopReason, 'cancelled');
    assert.ok(Date.now() - started < 5000);
  });
});

describe('the comparison', () => {
  test('same fields, different prices and one-sided fields are told apart; nothing is ranked', async () => {
    const { result } = await trial({
      pages: 3,
      site: p => (p.includes(ASIN(2)) ? [404, 'no'] : [200, product(100, '<span id="acrPopover" title="4.5 out of 5"></span>')]),
      viaScrapeDo: p => [200, product(p.includes(ASIN(1)) ? 120 : 100)],
    });
    const c = compare(result.pages);
    assert.deepEqual([c.product.pages, c.product.items], [2, 2]);
    assert.deepEqual(c.product.fields.price, { compared: 2, same: 1, different: 1, onlyInternal: 0, onlyScrapeDo: 0, missingInBoth: 0 });
    assert.equal(c.product.fields.ratings.onlyInternal, 2);
    assert.equal(c.product.fields.gtin.missingInBoth, 2);
    assert.deepEqual(c.differences.map(d => [d.asin, d.field, d.internal, d.scrapeDo]), [[ASIN(1), 'price', 100, 120]]);
    assert.deepEqual(c.notComparable.map(n => n.reason), ['internal-http: not_found']);
    const [ours, theirs] = [summarize(result.pages, 'internal-http'), summarize(result.pages, 'scrape-do')];
    assert.deepEqual([ours.fetchSuccessRate, ours.usableRate, ours.statuses, ours.errors, ours.refusals.total], [0.667, 0.667, { 200: 2, 404: 1 }, { not_found: 1 }, 0]);
    assert.deepEqual([theirs.cost.credits, theirs.cost.creditsPerUsablePage, theirs.latency.p95Ms], [3, 1, null]);
    assert.equal(ours.productFields.fields.ratings.rate, 1);
    assert.ok(!/better|winner|recommend/i.test(JSON.stringify({ ours, theirs, c })));
  });

  test('an answer without a product is fetched but not usable, and is not compared', async () => {
    const { result } = await trial({ site: () => [200, '<html><title>Shell</title></html>'] });
    const s = summarize(result.pages, 'internal-http');
    assert.deepEqual([s.fetchSuccessRate, s.usableRate], [1, 0]);
    assert.deepEqual(compare(result.pages).notComparable[0].reason, 'internal-http: page without the expected data');
  });

  test('search pages are compared card by card, by ASIN', () => {
    const all = readPage('listing', CARDS, 'https://www.amazon.ae/s?k=x');
    const [first] = Object.keys(all.items);
    assert.ok(all.usable && Object.keys(all.items).length === 3);
    const fewer = structuredClone(all);
    delete fewer.items[first];
    const page = (provider: TrialProvider, extract: typeof all): TrialPage => ({ url: 'u', kind: 'listing', provider, outcome: 'fetched', requests: 1, extract });
    const { listing } = compare([page('internal-http', all), page('scrape-do', fewer)]);
    assert.deepEqual([listing.pages, listing.items, listing.cardsOnlyInternal, listing.cardsOnlyScrapeDo, listing.fields.price.different], [1, 2, 1, 0, 0]);
  });
});

describe('the command itself', () => {
  // As a real process: offline-guard fails any connection that leaves this machine
  function command(argv: string[], env: NodeJS.ProcessEnv = {}, script = 'src/crawl-trial/trial.cli.ts'): Promise<{ code: number | null; out: string; err: string }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crawl-trial-'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crawl-trial-tmp-'));
    const child = spawn(process.execPath, ['--require', require.resolve('ts-node/register/transpile-only'), '--require', path.join(ROOT, 'test/offline-guard.ts'), '--require', path.join(ROOT, 'test/crawl-trial/machine-stub.ts'), path.join(ROOT, script), ...argv], {
      cwd: dir, env: { PATH: process.env.PATH, TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json'), TS_NODE_COMPILER_OPTIONS: JSON.stringify({ rootDir: ROOT }), TMPDIR: tmp, ...env },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    return new Promise(r => child.on('close', code => {
      const wrote = fs.readdirSync(dir);
      for (const d of [dir, tmp]) fs.rmSync(d, { recursive: true });
      r({ code, out, err: err + (wrote.length ? ` wrote ${wrote}` : '') });
    }));
  }

  test('without --live it prints its plan as JSON, sends nothing and writes nothing', async () => {
    const { code, out, err } = await command(BASE);
    const plan = JSON.parse(out);
    assert.deepEqual([code, plan.mode, plan.status, plan.requestsSent, err], [0, 'dry-run', 'planned', 0, '']);
    assert.deepEqual([plan.plan.pages, plan.plan.requestsWithoutRedirects, plan.plan.fitsInCap], [2, 3, true]);
    assert.ok(plan.liveBlockers.length >= 4);
  });

  const LIVE = [...BASE, '--live', '--authorization', 'Contract 2026-14, section 3'];
  // As machine-stub.ts makes this computer look. Two barriers besides offline-guard: a local proxy and a local
  // Scrape.do address where nobody listens.
  const READY = {
    CRAWL_TRIAL_HOST: 'trial-test-host', CRAWL_TRIAL_HOST_ID: machine.id!, CRAWL_HTTP_USER_AGENT: AGENT, SCRAPE_DO_TOKEN: 'secret-token',
    CRAWL_PROXY_PLATFORMS: 'amazon', CRAWL_PROXY_URL: 'http://user:proxy-secret@127.0.0.1:9', SCRAPE_DO_BASE_URL: 'http://127.0.0.1:9/',
  };

  test('--live is refused, and sends nothing, when any single condition is missing', async () => {
    const without = (name: keyof typeof READY) => ({ ...READY, [name]: '' });
    const cases: Array<[string[], NodeJS.ProcessEnv]> = [
      [LIVE.slice(0, -2), READY], [LIVE, without('CRAWL_TRIAL_HOST')], [LIVE, without('CRAWL_TRIAL_HOST_ID')], [LIVE, without('CRAWL_HTTP_USER_AGENT')], [LIVE, without('SCRAPE_DO_TOKEN')],
      [LIVE, { ...READY, CRAWL_TRIAL_HOST: 'other-server' }],
    ];
    for (const [argv, env] of cases) {
      const { code, out, err } = await command(argv, env);
      const report = JSON.parse(out);
      assert.deepEqual([code, report.status, report.requestsSent, report.liveBlockers.length], [2, 'refused', 0, 1], JSON.stringify(report.liveBlockers));
      assert.ok(!/secret-token|proxy-secret/.test(out + err));
    }
  });

  test('a live run stops at an unreadable robots.txt and still prints its report', async () => {
    const { code, out, err } = await command(LIVE, READY);
    const report = JSON.parse(out);
    assert.deepEqual([code, report.mode, report.status, report.stopReason], [3, 'live', 'ended_early', 'policy']);
    assert.ok(report.requestsSent <= 1 && !/secret-token|proxy-secret/.test(out + err));
  });

  test('secrets are removed from anything printed or saved, also inside URLs', () => {
    const env = { SCRAPE_DO_TOKEN: 'tok"en/1', CRAWL_PROXY_URL: 'http://user-name:p%40ss-word@proxy:1', MONGODB_URI: 'mongodb://db-user:db-pass@h/x', SHORT_KEY: 'ab', PATH: '/usr/bin' };
    const text = redact(JSON.stringify({ a: env.SCRAPE_DO_TOKEN, b: `?token=${encodeURIComponent(env.SCRAPE_DO_TOKEN)}`, c: 'login user-name p@ss-word p%40ss-word', d: env.MONGODB_URI, e: 'about /usr/bin' }), env);
    assert.ok(!/tok|user-name|ss-word|db-user|db-pass/.test(text.replace('?token=', '')), text);
    assert.match(text, /about \/usr\/bin/);
    assert.doesNotThrow(() => JSON.parse(text));
  });

  test('a wrong command line explains itself', async () => {
    const { code, out, err } = await command(['--retailer', 'noon']);
    assert.deepEqual([code, out], [2, '']);
    assert.match(err, /Usage: npm run crawl:trial/);
  });

  test('no storage or pipeline code belongs to the trial, and nothing starts it', () => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const m of fs.readFileSync(file, 'utf8').replace(/^import type .*$/gm, '').matchAll(/(?:from|import\()\s*'(\.[^']+)'/g)) {
        const next = [`${m[1]}.ts`, `${m[1]}/index.ts`].map(p => path.join(path.dirname(file), p)).find(p => fs.existsSync(p));
        if (next) visit(next);
      }
    };
    visit(path.join(ROOT, 'src/crawl-trial/trial.cli.ts'));
    const used = [...seen].map(f => path.relative(ROOT, f));
    // db/mongo is reachable only as an import of the Scrape.do budget, which stays off: the trial blanks MONGODB_URI
    assert.deepEqual(used.filter(f => /src\/(shopping|grocery|dining|worker|services|observability|cron)\/|store|s3|bundle/i.test(f)), []);
    const starters: string[] = [];
    const walk = (dir: string) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) walk(f); else if (!f.includes('crawl-trial') && /crawl-trial\/trial|crawl:trial/.test(fs.readFileSync(f, 'utf8'))) starters.push(f); } };
    walk(path.join(ROOT, 'src'));
    assert.deepEqual(starters, []);
  });
});
