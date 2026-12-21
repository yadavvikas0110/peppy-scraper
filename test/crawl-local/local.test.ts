/// <reference types="node" />
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import type * as http from 'http';
import * as https from 'https';
import type { AddressInfo } from 'net';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { MongoClient } from 'mongodb';
import { parseLocalArgs } from '../../src/crawl-local/local-test.args';
import { liveBlockers, readApproval, runSettings, targetsOf } from '../../src/crawl-local/local-test.plan';
import { groupOf } from '../../src/crawl-local/local-test.report';
import { outcomeOf, PageResult, readPage, runLocalTest } from '../../src/crawl-local/local-test.run';
import { assertRetailerUrl, retailerOf } from '../../src/crawl-local/retailers';
import { localProblems } from '../../src/local/local-guard';
import { loadCrawlConfig } from '../../src/shared/crawl/crawl.config';
import { CrawlError } from '../../src/shared/crawl/crawl.errors';
import { createCrawlEnvironment } from '../../src/shared/crawl/page-fetcher';
import { localServer } from '../shared/crawl/helpers';

const ROOT = path.join(__dirname, '..', '..');
const PRELOAD = path.join(ROOT, 'src/local/preload.ts');
const CLI = path.join(ROOT, 'src/crawl-local/local-test.cli.ts');
const AGENT = 'ExampleBot/1.0 (+https://example.com/bot)';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crawl-local-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = (name: string, content: string) => { const f = path.join(dir, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); return f; };

const PRODUCT = (price: string) => `<html><title>x</title><span id="productTitle">Phone X</span><div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">${price}</span></span></div><div id="availability">In stock</div><img id="landingImage" src="https://m.media-amazon.com/images/I/1.jpg"></html>`;
const ASIN = 'B0TEST0001';

interface Ended { code: number | null; out: string; err: string }
/** A real process with local mode loaded first, as the npm scripts start it */
function start(script: string[], env: NodeJS.ProcessEnv = {}, before: string[] = [], cwd = ROOT): Promise<Ended> {
  const requires = ['ts-node/register', ...before, PRELOAD].flatMap(r => ['--require', r === 'ts-node/register' ? require.resolve(r) : r]);
  const p = spawn(process.execPath, [...requires, ...script], {
    cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: dir, TS_NODE_TRANSPILE_ONLY: 'true', TS_NODE_COMPILER_OPTIONS: '{"rootDir":"."}', TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json'), ...env },
  });
  let out = '', err = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { err += d; });
  return new Promise(r => p.on('close', code => r({ code, out, err })));
}

describe('local mode', () => {
  test('refuses remote databases, tunnels to them, shared Redis and foreign credentials, without repeating them', () => {
    const problem = (env: NodeJS.ProcessEnv, reason: RegExp) => {
      const found = localProblems(env);
      assert.equal(found.length, 1, found.join('; '));
      assert.match(found[0], reason);
      assert.doesNotMatch(found[0], /s3cret/);
    };
    assert.deepEqual(localProblems({}), []);
    assert.deepEqual(localProblems({ MONGODB_URI: 'mongodb://127.0.0.1:27017/peppy_local', REDIS_URL: 'redis://localhost:6379' }), []);
    for (const uri of ['mongodb+srv://u:s3cret@x.mongodb.net/peppy_local', 'mongodb://u:s3cret@db.example.com/peppy_local', 'mongodb://127.0.0.1,db.example.com/peppy_local', 'mongodb://127.0.0.1@db.example.com/peppy_local', 'mongodb://localhost.example.com/peppy_local']) {
      problem({ MONGODB_URI: uri }, /on this machine/);
      problem({ CUSTOM_MONGODB_URI: uri }, /CUSTOM_MONGODB_URI/);
    }
    for (const env of [{ MONGODB_URI: 'mongodb://127.0.0.1/' }, { MONGODB_URI: 'mongodb://127.0.0.1/production' }, { MONGODB_URI: 'mongodb://127.0.0.1/a_local', MONGODB_DB: 'peppy' }]) problem(env, /_local/);
    const shared = { CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'true', REDIS_URL: 'rediss://u:s3cret@redis.example.com:6380' };
    problem(shared, /LOCAL_APPROVED_REDIS_HOST/);
    problem({ ...shared, LOCAL_APPROVED_REDIS_HOST: 'other.example.com' }, /LOCAL_APPROVED_REDIS_HOST/);
    const approved = { ...shared, LOCAL_APPROVED_REDIS_HOST: 'redis.example.com' };
    problem(approved, /CRAWL_REDIS_KEY_PREFIX/);
    problem({ ...approved, CRAWL_REDIS_KEY_PREFIX: 'peppy:crawl' }, /CRAWL_REDIS_KEY_PREFIX/);
    assert.deepEqual(localProblems({ ...approved, CRAWL_REDIS_KEY_PREFIX: 'peppy:crawl:local' }), []);
    problem({ ...approved, REDIS_URL: 'redis://u:s3cret@redis.example.com', CRAWL_REDIS_KEY_PREFIX: 'peppy:crawl:local' }, /TLS/);
    for (const name of ['SCRAPE_DO_TOKEN', 'CONFIRM_PRODUCTION_DB', 'CRAWL_PROXY_URL', 'S3_SECRET_ACCESS_KEY']) problem({ [name]: 's3cret' }, new RegExp(name));
  });

  test('.env and exported settings never get in, in child processes neither; nothing outside can be reached', async () => {
    const cwd = path.join(dir, 'project');
    file('project/.env', 'MONGODB_URI=mongodb://u:s3cret@db.example.com/production\nSCRAPE_DO_TOKEN=s3cret\nREDIS_URL=rediss://x:s3cret@redis.example.com\nCONFIRM_PRODUCTION_DB=yes\n');
    const show = `const seen = () => ['MONGODB_URI','SCRAPE_DO_TOKEN','REDIS_URL','CONFIRM_PRODUCTION_DB','PEPPY_BE_URL'].map(n => process.env[n] ?? '-').join(' ');`;
    const child = file('project/child.js', `require(${JSON.stringify(path.join(ROOT, 'node_modules/dotenv/config'))}); ${show} console.log('child', seen());`);
    const main = file('project/main.js', `
      const dotenv = require(${JSON.stringify(path.join(ROOT, 'node_modules/dotenv'))}); dotenv.config(); dotenv.config({ path: '.env', override: true }); ${show}
      console.log('main', seen());
      const { getMongoConfig } = require(${JSON.stringify(path.join(ROOT, 'src/shared/db/mongo.ts'))});
      try { getMongoConfig(); } catch (e) { console.log(e.message); }
      const { loadRedisSettings } = require(${JSON.stringify(path.join(ROOT, 'src/shared/redis/redis.client.ts'))});
      try { loadRedisSettings(process.env); } catch (e) { console.log(e.message); }
      (async () => {
        await fetch('https://shop.example.com').catch(e => console.log('fetch', e.cause.message));
        await new Promise(r => require('net').connect(443, 'api.scrape.do').on('error', e => { console.log('net', e.message); r(); }));
        await require(${JSON.stringify(path.join(ROOT, 'node_modules/axios'))}).get('https://api.scrape.do/').catch(e => console.log('axios', e.message));
        const { MongoClient } = require(${JSON.stringify(path.join(ROOT, 'node_modules/mongodb'))});
        await new MongoClient('mongodb://db.example.com/x', { serverSelectionTimeoutMS: 300 }).connect().catch(e => console.log('mongo', e.message));
        console.log(require('child_process').execFileSync(process.execPath, [${JSON.stringify(child)}], { encoding: 'utf8' }).trim());
      })();`);
    const r = await start([main], { MONGODB_URI: 'mongodb://exported.example.com/production', PEPPY_BE_URL: 'https://be.example.com', LOCAL_ENV_FILE: path.join(cwd, '.env.local') }, [], cwd);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^main - - - - -$/m);
    assert.match(r.out, /^child - - - - -$/m);
    assert.match(r.out, /MONGODB_URI is not set/);
    assert.match(r.out, /REDIS_URL is not set/);
    for (const who of ['fetch', 'net', 'axios']) assert.match(r.out, new RegExp(`^${who} .*Local mode: no connection to`, 'm'), r.out);
    assert.match(r.out, /^mongo Local mode: this MongoDB server is not approved$/m);
    assert.match(r.err, /does not exist: nothing is configured/);
    assert.doesNotMatch(r.out + r.err, /s3cret/);
  });

  test('a wrong .env.local ends the program before it does anything', async () => {
    const bad = file('bad.env', 'MONGODB_URI=mongodb://u:s3cret@db.example.com/production\n');
    const r = await start(['-e', 'console.log("ran")'], { LOCAL_ENV_FILE: bad });
    assert.equal(r.code, 2);
    assert.match(r.err, /MONGODB_URI must be a database on this machine/);
    assert.doesNotMatch(r.out + r.err, /ran|s3cret/);
  });

  test('the example file is accepted as it is', () => {
    const env = require('dotenv').parse(fs.readFileSync(path.join(ROOT, '.env.local.example')));
    assert.deepEqual(localProblems(env), []);
    assert.equal(loadCrawlConfig({ ...env, CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'true', REDIS_URL: 'redis://127.0.0.1:6379' }).distributed?.keyPrefix, 'peppy:crawl:local');
  });
});

const BASE = ['--retailer', 'amazon', '--provider', 'internal-http', '--max-requests', '3'];
const url = `https://www.amazon.ae/dp/${ASIN}`;

describe('command line and approvals', () => {
  test('a dry run by default; no paid provider, no large run', () => {
    const a = parseLocalArgs(BASE);
    assert.deepEqual([a.live, a.mode, a.maxRequests, a.delayMs], [false, 'test', 3, 5000]);
    assert.equal(parseLocalArgs([...BASE, '--dry-run']).live, false);
    for (const p of ['scrape-do', 'scrapedo']) assert.throws(() => parseLocalArgs(['--retailer', 'noon', '--provider', p, '--max-requests', '3']), /never sends a paid request/);
    for (const extra of [['--live', '--dry-run'], ['--force'], ['--no-robots'], ['--delay-ms', '100'], ['--save'], ['--max-requests', '1']]) assert.throws(() => parseLocalArgs([...BASE, ...extra]), Error, extra.join(' '));
    assert.throws(() => parseLocalArgs(['--retailer', 'amazon', '--provider', 'internal-http', '--max-requests', '11']), /from 1 to 10/);
    assert.throws(() => parseLocalArgs(['--retailer', 'amazon', '--provider', 'internal-http']), /--max-requests is required/);
    assert.throws(() => parseLocalArgs([...BASE, ...Array.from({ length: 6 }, (_, i) => ['--url', `${url}?${i}`]).flat()]), /At most 5/);
  });

  test('only pages of the retailer itself', () => {
    const amazon = retailerOf('amazon');
    for (const bad of ['http://www.amazon.ae/dp/B0TEST0001', 'https://www.amazon.com/dp/B0TEST0001', 'https://amazon.ae.example.com/', 'https://u:p@www.amazon.ae/', 'https://www.amazon.ae:8443/', 'https://127.0.0.1/', 'x']) {
      assert.throws(() => targetsOf(parseLocalArgs([...BASE, '--url', bad]), amazon, null), Error, bad);
    }
    assert.throws(() => targetsOf(parseLocalArgs(['--retailer', 'careem-dining', '--provider', 'internal-http', '--max-requests', '2', '--url', 'https://www.careem.com/en-ae/rides/']), retailerOf('careem-dining'), null), /Not a page the .* pipeline reads/);
    assert.throws(() => retailerOf('noon-food'), /cannot be tested here/);
    assert.throws(() => retailerOf('ebay'), /Unknown retailer/);
  });

  const entry = { retailer: 'amazon', authorization: 'Letter 2026-12-22', approvedBy: 'A. Person', expires: '2027-01-31', providers: ['internal-http'], maxRequests: 3, urls: [{ url, kind: 'product' }] };
  const amazon = retailerOf('amazon');
  const blockers = (over: object, extra: string[] = [], env: NodeJS.ProcessEnv = { CRAWL_HTTP_USER_AGENT: AGENT }) => {
    const f = file('approvals.json', JSON.stringify({ approvals: [{ ...entry, ...over }] }));
    const args = parseLocalArgs([...BASE, '--live', '--approvals', f, ...extra]);
    const approval = readApproval(f, amazon);
    return liveBlockers(args, amazon, approval, targetsOf(args, amazon, approval), env, new Date('2026-12-22'))
      .filter(b => !b.startsWith('Not in local mode')); // this test process is not; the command itself is tested below
  };

  test('each missing piece of an approval blocks on its own', () => {
    const only = (found: string[], reason: RegExp) => { assert.equal(found.length, 1, found.join('; ')); assert.match(found[0], reason); };
    assert.deepEqual(blockers({}), []);
    only(blockers({ authorization: '' }), /authorization/);
    only(blockers({ authorization: 'yes it is ok' }), /authorization/);
    only(blockers({ approvedBy: ' ' }), /approvedBy/);
    only(blockers({ expires: '2026-12-21' }), /expired/);
    only(blockers({ expires: 'never' }), /date/);
    only(blockers({ providers: ['playwright'] }), /does not cover internal-http/);
    only(blockers({ maxRequests: 2 }), /covers 2 requests/);
    only(blockers({ urls: [] }), /No URL/);
    only(blockers({}, ['--url', 'https://www.amazon.ae/dp/B0TEST0002']), /Not an approved page/);
    only(blockers({}, ['--url', url, '--kind', 'listing']), /Not an approved page/);
    only(blockers({}, [], {}), /CRAWL_HTTP_USER_AGENT/);
    only(blockers({}, [], { CRAWL_HTTP_USER_AGENT: 'Mozilla/5.0 (+https://example.com)' }), /CRAWL_HTTP_USER_AGENT/);
    assert.match(liveBlockers(parseLocalArgs(BASE), amazon, null, [], {}).join(), /Not in local mode.*not approved/);
  });

  test('the example approves nothing; a damaged file is an error, not "nothing approved"', () => {
    const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/local-crawl-approvals.example.json'), 'utf8')).approvals[0];
    assert.ok(blockers(example).length >= 3);
    assert.throws(() => readApproval(file('broken.json', '{'), amazon), /not valid JSON/);
    assert.throws(() => readApproval(file('twice.json', JSON.stringify({ approvals: [entry, entry] })), amazon), /more than one/);
    assert.throws(() => readApproval(file('host.json', JSON.stringify({ approvals: [{ ...entry, urls: [{ url: 'https://example.com/', kind: 'product' }] }] })), amazon), /does not belong/);
  });

  test('the environment cannot loosen a run', () => {
    const s = runSettings(parseLocalArgs(BASE), amazon, [{ url, kind: 'product' }], null, {
      CRAWL_PROVIDER: 'scrape-do', CRAWL_FALLBACK: 'scrape-do', CRAWL_ROBOTS: 'ignore', CRAWL_HTTP_MAX_RETRIES: '5', CRAWL_HTTP_CONCURRENCY: '50',
      CRAWL_HTTP_MIN_INTERVAL_MS: '0', CRAWL_ALLOWED_DOMAINS: 'example.com', CRAWL_PROXY_PLATFORMS: 'amazon', CRAWL_PROXY_URL: 'http://p.example.com', CRAWL_HTTP_USER_AGENT: AGENT,
    });
    const c = loadCrawlConfig(s);
    const p = c.forPlatform('amazon');
    assert.deepEqual([p.provider, p.fallback, p.robots, p.maxRetries, p.concurrency, p.minIntervalMs, p.useProxy, c.proxy, c.browser, c.robotsAgent], ['internal-http', null, 'required', 0, 1, 5000, false, null, null, 'ExampleBot']);
    assert.deepEqual(p.allowedDomains, ['www.amazon.ae']);
  });
});

describe('what a page means', () => {
  const amazon = retailerOf('amazon');
  const read = (body: string, finalUrl = url, kind: 'product' | 'listing' = 'product') => readPage(amazon, { url, kind }, { body, finalUrl }, 'internal-http');

  test('success needs a product with a price; a page alone is not success', async () => {
    const good = await read(PRODUCT('AED 999'));
    assert.deepEqual([good.outcome, good.products[0].name, good.products[0].price, good.products[0].externalId], ['success', 'Phone X', 999, ASIN]);
    assert.equal(good.products[0].originalPrice, null);
    assert.equal(good.products[0].variant, null);
    assert.equal(good.missingFields.originalPrice, 1);
    assert.equal((await read(PRODUCT(''))).outcome, 'incomplete');
    assert.equal((await read('<html><title>Welcome</title><p>Hello</p></html>')).outcome, 'empty_result');
    assert.equal((await read(`<html><title>x</title><b class="new">AED 999</b></html>`)).outcome, 'parser_failed');
    const shell = await read('<html><div id="root"></div><script src="/app.js"></script></html>');
    assert.deepEqual([shell.outcome, shell.needsBrowser], ['empty_result', 'likely']);
  });

  test('another product than the one asked for is not a success and is never saved', async () => {
    const save = async () => { throw new Error('saved'); };
    const r = await readPage(amazon, { url, kind: 'product' }, { body: PRODUCT('AED 5'), finalUrl: 'https://www.amazon.ae/dp/B0TEST0009' }, 'internal-http', save);
    assert.equal(r.outcome, 'wrong_page');
    assert.equal((await readPage(amazon, { url, kind: 'product' }, { body: PRODUCT(''), finalUrl: url }, 'internal-http', save)).outcome, 'incomplete');
    const other = await read(PRODUCT('AED 5').replace('<title>', '<link rel="canonical" href="https://www.amazon.ae/x/dp/B0TEST0007"><title>'));
    assert.match(other.warnings.join(), /B0TEST0007/);
  });

  test('a parser that throws, and a listing with links only', async () => {
    const broken = { ...amazon, read: async () => { throw new Error('x is undefined'); } };
    const r = await readPage(broken, { url, kind: 'product' }, { body: PRODUCT('AED 1'), finalUrl: url }, 'internal-http');
    assert.equal(r.outcome, 'parser_failed');
    assert.match(r.reason!, /x is undefined/);
    const body = fs.readFileSync(path.join(ROOT, 'test/ecommerce/fixtures/homecentre-listing.html'), 'utf8');
    const l = await readPage(retailerOf('homecentre'), { url: 'https://www.homecentre.com/ae/en/c/x', kind: 'listing' }, { body, finalUrl: 'https://www.homecentre.com/ae/en/c/x' }, 'file');
    assert.deepEqual([l.outcome, l.productsExtracted, l.linksFound > 0, groupOf([l])], ['links_only', 0, true, 'not_tested']);
  });

  test('pages saved from real shops still pass through each pipeline', async () => {
    const F = 'test/ecommerce/fixtures', G = 'test/grocery/fixtures', D = 'test/dining/fixtures';
    const cases: Array<[string, 'product' | 'listing' | 'menu', string, string]> = [
      ['ounass', 'product', `${F}/ounass-product.html`, 'https://www.ounass.ae/shop-x-1_1.html'],
      ['centrepoint', 'product', `${F}/centrepoint-product.html`, 'https://www.centrepointstores.com/ae/en/x/p/169238442'],
      ['homecentre', 'product', `${F}/homecentre-product.html`, 'https://www.homecentre.com/ae/en/x/p/1'],
      ['amazon', 'listing', `${F}/amazon-search-cards.html`, 'https://www.amazon.ae/s?k=x'],
      ['noon', 'listing', `${F}/noon-search-cards.html`, 'https://www.noon.com/uae-en/search/?q=x'],
      ['noon-minutes', 'listing', `${G}/noon-minutes-milk.html`, 'https://minutes.noon.com/uae-en/search/?f%5Bcategory%5D=milk'],
      ['carrefour-now', 'listing', `${G}/carrefour-now/frozen-F6000000-page1.html`, 'https://www.carrefouruae.com/mafuae/en/c/F6000000'],
      ['talabat-mart', 'listing', `${G}/talabat-grocery-bananas.html`, 'https://www.talabat.com/uae/grocery/690014/x/bananas/local?aid=1172'],
      ['deliveroo-hop', 'listing', `${G}/deliveroo-hop.html`, 'https://deliveroo.ae/en/menu/dubai/x/y'],
      ['talabat-dining', 'menu', `${D}/talabat-en.html`, 'https://www.talabat.com/uae/restaurant/1/x?aid=1'],
      ['deliveroo-dining', 'menu', `${D}/deliveroo-en.html`, 'https://deliveroo.ae/en/menu/dubai/x/y'],
      ['careem-dining', 'menu', `${D}/careem/careem-outlet-en.html`, 'https://www.careem.com/en-ae/food/city/dubai/outlet/barbar-1037932/'],
    ];
    for (const [key, kind, f, u] of cases) {
      assert.ok(assertRetailerUrl(retailerOf(key), u));
      const r = await readPage(retailerOf(key), { url: u, kind }, { body: fs.readFileSync(path.join(ROOT, f), 'utf8'), finalUrl: u }, 'file');
      assert.equal(r.outcome, 'success', `${key}: ${r.reason}`);
      assert.ok(r.products[0].name && r.products[0].price, key);
    }
  });

  test('failures keep their own names', () => {
    const of = (category: CrawlError['category'], message = '', status?: number) => outcomeOf(new CrawlError({ category, provider: 'internal-http', message, status }));
    assert.equal(of('timeout'), 'network_failure');
    assert.equal(of('server_error', '', 503), 'http_error');
    assert.equal(of('blocked', 'x refused the request (403)', 403), 'forbidden_403');
    assert.equal(of('blocked', 'x answered with an anti-bot page (HTTP 403)', 403), 'captcha');
    assert.equal(of('auth', '', 401), 'login_required');
    assert.equal(of('rate_limited', '', 429), 'rate_limited_429');
    assert.equal(of('disallowed', 'x is not an allowed domain for amazon'), 'access_policy');
  });
});

describe('a run against a local server', () => {
  type Answer = (req: http.IncomingMessage, res: http.ServerResponse) => void;
  const answer = (body: string, status = 200, headers = {}): Answer => (_, res) => { res.writeHead(status, { 'content-type': 'text/html', ...headers }); res.end(body); };
  async function run(routes: Record<string, Answer>, paths: string[], maxRequests = 10, robots = 'User-agent: *\nDisallow: /private') {
    const shop = await localServer((req, res) => (req.url === '/robots.txt' ? answer(robots, 200, { 'content-type': 'text/plain' }) : routes[req.url!] ?? answer('', 404))(req, res));
    // The parsers choose by host name, and this server has another one
    const real = retailerOf('amazon');
    const amazon: typeof real = { ...real, idOf: undefined, read: (page, kind) => real.read({ ...page, url: page.url.replace(shop.url, 'https://www.amazon.ae'), finalUrl: page.finalUrl.replace(shop.url, 'https://www.amazon.ae') }, kind) };
    const targets = paths.map(p => ({ url: shop.url + p, kind: 'product' as const }));
    const env = { ...runSettings({ provider: 'internal-http', maxRequests, delayMs: 5000 }, amazon, [{ url, kind: 'product' }], null, { CRAWL_HTTP_USER_AGENT: AGENT }), CRAWL_ALLOWED_DOMAINS: '127.0.0.1', CRAWL_HTTP_MIN_INTERVAL_MS: '0' };
    const crawl = createCrawlEnvironment(env, { log() {}, warn() {} }, { maxRequests });
    try {
      const r = await runLocalTest({ retailer: amazon, provider: 'internal-http', targets, crawl, signal: new AbortController().signal });
      return { ...r, hits: shop.hits.map(h => h.url), agents: new Set(shop.hits.map(h => h.headers['user-agent'])) };
    } finally { await crawl.close(); await shop.close(); }
  }
  const outcomes = (r: { pages: PageResult[] }) => r.pages.map(p => p.outcome);

  test('ordinary failures concern one page; every request is counted', async () => {
    const r = await run({ '/a': answer(PRODUCT('AED 10')), '/b': answer('', 500), '/d': answer('<html><p>Hi</p></html>') }, ['/a', '/b', '/private', '/d', '/gone']);
    assert.deepEqual(outcomes(r), ['success', 'http_error', 'robots_restricted', 'empty_result', 'http_error']);
    assert.deepEqual(r.pages.map(p => [p.status, p.robots, p.requests]), [[200, 'allowed', 2], [500, 'allowed', 1], [null, 'disallowed', 0], [200, 'allowed', 1], [404, 'allowed', 1]]);
    assert.deepEqual(r.hits, ['/robots.txt', '/a', '/b', '/d', '/gone']);
    assert.deepEqual([r.requestsSent, [...r.agents]], [5, [AGENT]]);
  });

  for (const [name, reply, expected] of [
    ['403', answer('no', 403), 'forbidden_403'], ['429', answer('slow down', 429), 'rate_limited_429'],
    ['captcha', answer('<html><form action="/errors/validateCaptcha"></form></html>'), 'captcha'],
    ['login', answer('', 302, { location: '/ap/signin' }), 'login_required'],
  ] as const) {
    test(`${name}: the run ends, nothing else is asked`, async () => {
      const r = await run({ '/a': reply, '/b': answer(PRODUCT('AED 1')) }, ['/a', '/b']);
      assert.deepEqual(outcomes(r), [expected, 'not_attempted']);
      assert.deepEqual(r.hits, ['/robots.txt', '/a']);
      assert.equal(groupOf(r.pages), 'blocked_or_restricted');
    });
  }

  test('an unreadable robots.txt ends the run before any page', async () => {
    const r = await run({ '/a': answer(PRODUCT('AED 1')) }, ['/a', '/b'], 10, '<html>error</html>');
    assert.deepEqual([outcomes(r), r.hits, r.pages[0].robots], [['robots_restricted', 'not_attempted'], ['/robots.txt'], 'unreadable']);
  });

  test('the cap holds, redirects and robots.txt included', async () => {
    const r = await run({ '/a': answer('', 302, { location: '/a2' }), '/a2': answer('', 302, { location: '/a3' }), '/a3': answer(PRODUCT('AED 1')) }, ['/a', '/b'], 3);
    assert.deepEqual([outcomes(r), r.hits, r.requestsSent], [['request_cap', 'not_attempted'], ['/robots.txt', '/a', '/a2'], 3]);
  });

  test('a redirect to another site is not followed', async () => {
    const r = await run({ '/a': answer('', 302, { location: 'https://shop.example.com/' }) }, ['/a']);
    assert.deepEqual([outcomes(r), r.hits.length], [['access_policy'], 2]);
  });
});

describe('the whole live command, with a stand-in for the shop', () => {
  let shop: https.Server;
  let hits: string[] = [];
  let mode: 'ok' | 'refuse' = 'ok';
  let env: NodeJS.ProcessEnv;
  let approvals: string;
  before(async () => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'), '-subj', '/CN=www.amazon.ae', '-addext', 'subjectAltName=DNS:www.amazon.ae'], { stdio: 'ignore' });
    shop = https.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) }, (req, res) => {
      hits.push(req.url!);
      if (req.url === '/robots.txt') { res.setHeader('content-type', 'text/plain'); res.end('User-agent: *\nAllow: /'); return; }
      res.writeHead(mode === 'ok' ? 200 : 403, { 'content-type': 'text/html' });
      res.end(mode === 'ok' ? PRODUCT('AED 1,299.00') : 'no');
    });
    await new Promise<void>(r => shop.listen(0, '127.0.0.1', r));
    approvals = file('live.json', JSON.stringify({ approvals: [{ retailer: 'amazon', authorization: 'Letter 2026-12-22', approvedBy: 'A. Person', expires: '2099-01-01', providers: ['internal-http'], maxRequests: 3, urls: [{ url, kind: 'product' }] }] }));
    env = { TEST_SHOP_PORT: String((shop.address() as AddressInfo).port), NODE_EXTRA_CA_CERTS: path.join(dir, 'cert.pem') };
  });
  after(() => { shop.close(); shop.closeAllConnections(); });
  const settings = (more = '') => file('live.env', `CRAWL_HTTP_USER_AGENT=${AGENT}\n${more}`);
  const live = (extra: string[] = [], local = settings()) => {
    hits = [];
    const cwd = path.join(dir, 'run');
    fs.mkdirSync(cwd, { recursive: true });
    return start([CLI, ...BASE, '--approvals', approvals, '--delay-ms', '3000', ...extra], { ...env, LOCAL_ENV_FILE: local }, [path.join(__dirname, 'shop-stub.ts')], cwd);
  };

  test('nothing is sent without --live', async () => {
    const r = await live();
    assert.equal(r.code, 0, r.err);
    const report = JSON.parse(r.out);
    assert.deepEqual([report.mode, report.requestsSent, report.liveBlockers, hits], ['dry-run', 0, [], []]);
  });

  test('approved: robots.txt, the page, the product; the report is kept and grouped', async () => {
    const r = await live(['--live', '--keep-html']);
    assert.equal(r.code, 0, r.err);
    const report = JSON.parse(r.out);
    assert.deepEqual(hits, ['/robots.txt', `/dp/${ASIN}`]);
    const [p] = report.pages;
    assert.deepEqual([p.outcome, p.status, p.provider, p.robots, p.requests, p.products[0].price, p.products[0].currency], ['success', 200, 'internal-http', 'allowed', 2, 1299, 'AED']);
    const kept = fs.readdirSync(path.join(dir, 'run/output/local-crawl'));
    assert.deepEqual(kept.map(f => path.extname(f)).sort(), ['.html', '.json']);
    const groups = JSON.parse((await start([CLI, '--report'], { LOCAL_ENV_FILE: settings() }, [], path.join(dir, 'run'))).out);
    assert.deepEqual([groups.successfully_tested.map((g: { retailer: string }) => g.retailer), groups.requires_authorization.length > 10], [['amazon'], true]);
  });

  test('refused with 403: exit code 3, no second provider, and the summary says so', async () => {
    mode = 'refuse';
    try {
      const r = await live(['--live']);
      assert.equal(r.code, 3, r.err);
      assert.deepEqual([JSON.parse(r.out).pages[0].outcome, hits.length], ['forbidden_403', 2]);
    } finally { mode = 'ok'; }
  });

  test('not approved: refused before any request', async () => {
    approvals = file('none.json', '{"approvals":[]}');
    const r = await live(['--live', '--url', url]);
    assert.deepEqual([r.code, hits], [2, []]);
    assert.match(r.err, /not approved/);
  });
});

// A real MongoDB on this machine: MONGOD_PATH=/path/to/mongod
const mongod = process.env.MONGOD_PATH;
describe('saving', { skip: mongod ? false : 'MONGOD_PATH is not set' }, () => {
  let server: ReturnType<typeof spawn>;
  let uri: string;
  let client: MongoClient;
  before(async () => {
    const port = await new Promise<number>(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => r(p)); }); });
    fs.mkdirSync(path.join(dir, 'db'));
    server = spawn(mongod!, ['--dbpath', path.join(dir, 'db'), '--port', String(port), '--bind_ip', '127.0.0.1', '--nounixsocket'], { stdio: 'ignore' });
    process.once('exit', () => server.kill('SIGKILL'));
    uri = `mongodb://127.0.0.1:${port}/peppy_local`;
    client = await new MongoClient(uri, { serverSelectionTimeoutMS: 20_000 }).connect();
  });
  after(async () => { await client?.close(); server?.kill('SIGKILL'); await new Promise(r => server.once('close', r)); });

  const save = async (retailer: string, kind: string, html: string, u: string, local = uri) => {
    const r = await start([CLI, '--retailer', retailer, '--kind', kind, '--html', html, '--url', u, '--save'], { LOCAL_ENV_FILE: file('save.env', local ? `MONGODB_URI=${local}\n` : '') });
    return { ...r, saved: r.out ? JSON.parse(r.out).pages[0].saved : null };
  };
  const fixture = (f: string) => path.join(ROOT, 'test', f);

  test('shopping, grocery and dining go to their own collections; a second run adds nothing', async () => {
    const cases = [
      ['ounass', 'product', 'ecommerce/fixtures/ounass-product.html', 'https://www.ounass.ae/shop-x-1_1.html', 'products_clean', 1],
      ['amazon', 'listing', 'ecommerce/fixtures/amazon-search-cards.html', 'https://www.amazon.ae/s?k=x', 'products_clean', 3],
      ['carrefour-now', 'listing', 'grocery/fixtures/carrefour-now/frozen-F6000000-page1.html', 'https://www.carrefouruae.com/mafuae/en/c/F6000000', 'grocery_products', 11],
      ['careem-dining', 'menu', 'dining/fixtures/careem/careem-outlet-en.html', 'https://www.careem.com/en-ae/food/city/dubai/outlet/barbar-1037932/', 'dining_menu_items', 232],
    ] as const;
    for (const [key, kind, f, u, collection, n] of cases) {
      const first = await save(key, kind, fixture(f), u);
      assert.equal(first.code, 0, first.err);
      assert.deepEqual([first.saved.database, first.saved.collection, first.saved.inserted, first.saved.readBack], ['peppy_local', collection, n, n], key);
      const count = await client.db().collection(collection).countDocuments();
      const again = await save(key, kind, fixture(f), u);
      assert.deepEqual([again.code, again.saved.inserted, await client.db().collection(collection).countDocuments()], [0, 0, count], key);
    }
    const doc = await client.db().collection('products_clean').findOne({ 'retailers.retailerId': 'ounass' });
    assert.deepEqual([doc?.brand, doc?.retailers[0].price, doc?.retailers[0].originalPrice, doc?.retailers[0].currency], ['SKIMS', 165, 280, 'AED']);
  });

  test('two variants with the same title stay apart or are reported, never merged', async () => {
    const page = (id: string, price: string) => file(`${id}.html`, PRODUCT(price).replace('Phone X', 'Phone X Variant Test'));
    const a = await save('amazon', 'product', page('B0VARIANT1', 'AED 10'), 'https://www.amazon.ae/dp/B0VARIANT1');
    const b = await save('amazon', 'product', page('B0VARIANT2', 'AED 20'), 'https://www.amazon.ae/dp/B0VARIANT2');
    assert.equal(a.saved.inserted, 1);
    const docs = await client.db().collection('products_clean').find({ name: 'Phone X Variant Test' }).toArray();
    assert.ok(docs.every(d => d.retailers.length === 1));
    assert.equal(docs.find(d => d.retailers[0].externalId === 'B0VARIANT1')?.retailers[0].price, 10);
    assert.ok(b.saved.inserted === 1 || /same title/.test(b.saved.notes.join()), JSON.stringify(b.saved));
  });

  test('without MONGODB_URI, or with an unreachable one, it says so', async () => {
    const f = fixture('ecommerce/fixtures/ounass-product.html');
    const none = await save('ounass', 'product', f, 'https://www.ounass.ae/shop-x-1_1.html', '');
    assert.equal(none.code, 2);
    assert.match(none.err, /MONGODB_URI is not set in \.env\.local/);
    const down = await save('ounass', 'product', f, 'https://www.ounass.ae/shop-x-1_1.html', 'mongodb://127.0.0.1:9/peppy_local');
    assert.equal(down.code, 1);
    assert.match(down.err, /does not answer/);
  });
});
