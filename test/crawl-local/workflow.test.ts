/// <reference types="node" />
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as https from 'https';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { MongoClient } from 'mongodb';
import { parseLocalArgs } from '../../src/crawl-local/local-test.args';
import { recentRefusal } from '../../src/crawl-local/local-test.report';
import { productToken } from '../../src/shared/crawl/live-run';

/** The commands of docs/LOCAL_CRAWLER_SETUP.md as a user runs them. The three shops are one server of this test; nothing leaves the machine. */

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'src/crawl-local/local-test.cli.ts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crawl-workflow-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const HOSTS = { amazon: 'www.amazon.ae', noon: 'www.noon.com', carrefour: 'www.carrefouruae.com' } as const;
type Shop = keyof typeof HOSTS;
const PRODUCT_URL = {
  amazon: (n: number) => `https://www.amazon.ae/dp/B0TEST000${n}`,
  noon: (n: number) => `https://www.noon.com/uae-en/phone-x/N7000000${n}A/p/`,
  carrefour: (n: number) => `https://www.carrefouruae.com/mafuae/en/phones/phone-x/p/10000${n}`,
};
const ld = (name: string, price: number) => `<html><head><title>${name}</title><script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Product', name, brand: { '@type': 'Brand', name: 'Acme' }, image: 'https://img.example.com/1.jpg', offers: { '@type': 'Offer', price, priceCurrency: 'AED', availability: 'https://schema.org/InStock' } })}</script></head><body><h1>${name}</h1></body></html>`;
const amazonPage = (name: string, price: number, image: boolean) => `<html><title>${name}</title><span id="productTitle">${name}</span><div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">AED ${price}</span></span></div><div id="availability">In stock</div>${image ? '<img id="landingImage" src="https://m.media-amazon.com/images/I/1.jpg">' : ''}</html>`;

interface Ended { code: number | null; out: string; err: string }
describe('the local workflow', () => {
  let shop: https.Server;
  let hits: string[] = [];
  let refuse: number | null = null;
  let robots = 'User-agent: *\nAllow: /';
  let runDir: string;
  let n = 0;
  let mongoUri = '';
  before(async () => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-subj', '/CN=shops', '-addext', `subjectAltName=${Object.values(HOSTS).map(h => `DNS:${h}`).join(',')}`], { stdio: 'ignore' });
    const cards = fs.readFileSync(path.join(ROOT, 'test/ecommerce/fixtures/amazon-search-cards.html'), 'utf8');
    shop = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (req, res) => {
      const url = `https://${req.headers.host}${req.url}`;
      hits.push(url);
      assert.match(String(req.headers['user-agent']), /^PeppyTest\/1\.0 /);
      if (req.url === '/robots.txt') { res.setHeader('content-type', 'text/plain'); res.end(robots); return; }
      res.setHeader('content-type', 'text/html');
      if (refuse) { res.statusCode = refuse; res.end('no'); return; }
      const id = Number(/(\d)(?:A\/p\/)?$/.exec(req.url!)?.[1]);
      if (req.url!.startsWith('/s?')) res.end(cards);
      else if (req.headers.host === HOSTS.amazon) res.end(amazonPage(`Phone Model ${id}00`, 100 + id, id !== 4));
      else res.end(ld(`Phone Model ${id}00`, 100 + id));
    });
    await new Promise<void>(r => shop.listen(0, '127.0.0.1', r));
  });
  after(() => { shop.close(); shop.closeAllConnections(); });
  beforeEach(() => { hits = []; refuse = null; robots = 'User-agent: *\nAllow: /'; runDir = path.join(dir, `run${n++}`); fs.mkdirSync(runDir); });

  const approve = (entries: Array<{ shop: Shop; urls: Array<[string, string]>; providers?: string[] }>) => fs.writeFileSync(path.join(runDir, 'approvals.json'), JSON.stringify({
    approvals: entries.map(e => ({ retailer: e.shop, authorization: 'Letter 2026-12-22', approvedBy: 'A. Person', expires: '2099-01-01', providers: e.providers ?? ['internal-http'], maxRequests: 10, urls: e.urls.map(([url, kind]) => ({ url, kind })) })),
  }));
  function cli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<Ended> {
    const file = path.join(runDir, 'local.env');
    fs.writeFileSync(file, `CRAWL_HTTP_USER_AGENT=PeppyTest/1.0 (+https://example.com/bot; contact: bot@example.com)\nCRAWL_DISTRIBUTED_LIMITER_ENABLED=false\n${mongoUri ? `MONGODB_URI=${mongoUri}\n` : ''}`);
    const requires = [require.resolve('ts-node/register'), path.join(__dirname, 'remote-stub.ts'), path.join(ROOT, 'src/local/preload.ts')].flatMap(r => ['--require', r]);
    const p = spawn(process.execPath, [...requires, CLI, ...args, ...(args.includes('--saved') || args.includes('--keywords') ? [] : ['--approvals', path.join(runDir, 'approvals.json'), '--delay-ms', '3000'])], { cwd: runDir, env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: runDir, TS_NODE_TRANSPILE_ONLY: 'true', TS_NODE_COMPILER_OPTIONS: '{"rootDir":"."}', TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json'),
      LOCAL_ENV_FILE: file, WATCH_REDIS: '1', TEST_SHOP_PORT: String((shop.address() as net.AddressInfo).port), NODE_EXTRA_CA_CERTS: path.join(dir, 'c.pem'), ...env,
    } });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    return new Promise(r => p.on('close', code => r({ code, out, err })));
  }
  const base = (s: Shop, max = 3) => ['--retailer', s, '--provider', 'internal-http', '--max-requests', String(max)];
  const sockets = (r: Ended) => [...new Set((r.err.match(/^SOCKET \S+/gm) ?? []).map(l => l.slice(7)))];

  for (const s of Object.keys(HOSTS) as Shop[]) {
    test(`${s}: one approved product is fetched by our own client and read by the shop's parser`, async () => {
      const url = PRODUCT_URL[s](1);
      approve([{ shop: s, urls: [[url, 'product']] }]);
      const r = await cli([...base(s), '--url', url, '--live']);
      assert.equal(r.code, 0, r.err);
      const report = JSON.parse(r.out);
      const [p] = report.pages;
      assert.deepEqual([p.outcome, p.provider, p.requests, p.products[0].name, p.products[0].price, p.products[0].currency], ['success', 'internal-http', 2, 'Phone Model 100', 101, 'AED']);
      assert.deepEqual([report.requestsSent, report.plan.scrapeDo, report.plan.fallback, report.plan.proxy], [2, 'not used', 'none', 'none']);
      assert.deepEqual(hits, [`https://${HOSTS[s]}/robots.txt`, url]);
      // Every socket the process opened: no paid service, no Redis, no database
      assert.deepEqual(sockets(r), [HOSTS[s]]);
      assert.doesNotMatch(r.out + r.err, /ViaScrapeDo|REDIS-CONNECT/);
    });
  }

  test('an approval counts for its own retailer only', async () => {
    approve([{ shop: 'amazon', urls: [[PRODUCT_URL.amazon(1), 'product']] }]);
    for (const s of ['noon', 'carrefour'] as const) {
      const r = await cli([...base(s), '--url', PRODUCT_URL[s](1), '--live']);
      assert.equal(r.code, 2);
      assert.match(r.err, /is not approved/);
    }
    const foreign = await cli([...base('amazon'), '--url', PRODUCT_URL.noon(1), '--live']);
    assert.notEqual(foreign.code, 0);
    assert.match(foreign.err, /does not belong to Amazon/);
    assert.deepEqual(hits, []);
  });

  test('a keyword of the catalog becomes its listing page; products found are listed, not fetched', async () => {
    const list = JSON.parse((await cli(['--retailer', 'amazon', '--keywords', '--match', 'air fryer'])).out);
    const url = list.shown.find((k: { key: string }) => k.key === 'air-fryers').url;
    assert.equal(url, 'https://www.amazon.ae/s?k=air%20fryer&page=1');

    approve([{ shop: 'amazon', urls: [[PRODUCT_URL.amazon(1), 'product']] }]);
    const refused = await cli([...base('amazon'), '--keyword', 'air fryer', '--live']);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /Not an approved page \(listing\)/);
    assert.deepEqual(hits, []);

    approve([{ shop: 'amazon', urls: [[url, 'listing']] }]);
    const r = await cli([...base('amazon', 10), '--keyword', 'air fryer', '--live']);
    assert.equal(r.code, 0, r.err);
    const [p] = JSON.parse(r.out).pages;
    assert.deepEqual([p.outcome, p.productsExtracted, p.discovered.length], ['success', 3, 3]);
    assert.match(p.discovered[0], /^https:\/\/www\.amazon\.ae\/.*\/?dp\//);
    assert.deepEqual(hits, ['https://www.amazon.ae/robots.txt', url]);
  });

  test('robots.txt excluding the page: only robots.txt was asked for', async () => {
    robots = 'User-agent: *\nDisallow: /dp/';
    approve([{ shop: 'amazon', urls: [[PRODUCT_URL.amazon(1), 'product']] }]);
    const r = await cli([...base('amazon'), '--live']);
    assert.deepEqual([r.code, JSON.parse(r.out).pages[0].outcome, hits], [3, 'robots_restricted', ['https://www.amazon.ae/robots.txt']]);
  });

  test('after a refusal the shop is left alone for a day, with the other provider too', async () => {
    refuse = 429;
    approve([{ shop: 'amazon', urls: [[PRODUCT_URL.amazon(1), 'product'], [PRODUCT_URL.amazon(2), 'product']], providers: ['internal-http', 'playwright'] }]);
    const first = await cli([...base('amazon', 5), '--live']);
    assert.equal(first.code, 3, first.err);
    assert.deepEqual([JSON.parse(first.out).pages.map((p: { outcome: string }) => p.outcome), hits.length], [['rate_limited_429', 'not_attempted'], 2]);
    refuse = null;
    for (const provider of ['internal-http', 'playwright']) {
      const again = await cli(['--retailer', 'amazon', '--provider', provider, '--max-requests', '5', '--live']);
      assert.equal(again.code, 2);
      assert.match(again.err, /refused us \(rate_limited_429\).*with any provider/);
    }
    assert.equal(hits.length, 2);
    const reports = path.join(runDir, 'output/local-crawl');
    assert.match(recentRefusal(['www.amazon.ae'], new Date(), reports)!, /refused us/);
    assert.equal(recentRefusal(['www.noon.com'], new Date(), reports), null);
    assert.equal(recentRefusal(['www.amazon.ae'], new Date(Date.now() + 25 * 3_600_000), reports), null);
  });

  test('--save without a running database: nothing is fetched', async () => {
    approve([{ shop: 'amazon', urls: [[PRODUCT_URL.amazon(1), 'product']] }]);
    mongoUri = 'mongodb://127.0.0.1:9/peppy_local';
    try {
      const r = await cli([...base('amazon'), '--live', '--save']);
      assert.deepEqual([r.code, r.out, hits], [1, '', []]);
      assert.match(r.err, /MongoDB does not answer/);
    } finally { mongoUri = ''; }
  });

  test('a paid provider cannot be chosen, and a keyword stands alone', () => {
    const p = (...a: string[]) => () => parseLocalArgs(['--retailer', 'amazon', '--max-requests', '3', '--provider', ...a]);
    assert.throws(p('scrape-do'), /never sends a paid request/);
    assert.throws(p('bright-data'), /internal-http or playwright/);
    assert.throws(p('internal-http', '--keyword', 'x', '--url', PRODUCT_URL.amazon(1)), /--keyword/);
    assert.throws(p('internal-http', '--keyword', 'x', '--kind', 'product'), /--keyword/);
  });

  test('the user agent may name an address and an email', () => {
    assert.equal(productToken('PeppyTest/1.0 (+https://example.com/bot; contact: bot@example.com)'), 'PeppyTest');
    for (const bad of ['PeppyTest/1.0 (+https://example.com/bot; Chrome/120)', 'PeppyTest/1.0 (+https://example.com/bot; contact: bot)', 'PeppyTest/1.0 (; contact: bot@example.com)', 'Mozilla/5.0 (+https://example.com/bot; contact: bot@example.com)']) assert.equal(productToken(bad), null, bad);
  });

  const mongod = process.env.MONGOD_PATH;
  describe('with a database', { skip: mongod ? false : 'MONGOD_PATH is not set' }, () => {
    let server: ReturnType<typeof spawn>;
    let client: MongoClient;
    before(async () => {
      const port = await new Promise<number>(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address() as net.AddressInfo; s.close(() => r(p)); }); });
      fs.mkdirSync(path.join(dir, 'db'));
      server = spawn(mongod!, ['--dbpath', path.join(dir, 'db'), '--port', String(port), '--bind_ip', '127.0.0.1', '--nounixsocket'], { stdio: 'ignore' });
      process.once('exit', () => server.kill('SIGKILL'));
      mongoUri = `mongodb://127.0.0.1:${port}/peppy_local`;
      client = await new MongoClient(mongoUri, { serverSelectionTimeoutMS: 20_000 }).connect();
    });
    after(async () => { mongoUri = ''; await client?.close(); server?.kill('SIGKILL'); await new Promise(r => server.once('close', r)); });

    test('a batch of approved products is saved once, however often it runs, and --saved shows it', async () => {
      approve([{ shop: 'amazon', urls: [[PRODUCT_URL.amazon(1), 'product'], [PRODUCT_URL.amazon(2), 'product'], [PRODUCT_URL.amazon(3), 'product'], ['https://www.amazon.ae/s?k=air%20fryer&page=1', 'listing']] }]);
      const batch = [...base('amazon', 5), '--kind', 'product', '--live', '--save'];
      const first = await cli(batch);
      assert.equal(first.code, 0, first.err);
      const saved = (r: Ended) => JSON.parse(r.out).pages.map((p: { saved: { inserted: number; readBack: number } }) => [p.saved.inserted, p.saved.readBack]);
      assert.deepEqual([saved(first), JSON.parse(first.out).requestsSent, hits.length], [[[1, 1], [1, 1], [1, 1]], 4, 4]);
      const second = await cli(batch);
      assert.deepEqual([second.code, saved(second)], [0, [[0, 1], [0, 1], [0, 1]]]);
      assert.deepEqual(sockets(second).sort(), ['127.0.0.1', 'www.amazon.ae']);

      const r = await cli(['--saved', '--retailer', 'amazon']);
      assert.equal(r.code, 0, r.err);
      const o = JSON.parse(r.out);
      assert.deepEqual([o.database, o.noDuplicates, o.collections[0].products, o.collections[0].listings], ['peppy_local', true, 3, 3]);
      assert.deepEqual(o.collections[0].latest.map((p: { externalId: string; price: number }) => [p.externalId, p.price]).sort(), [['B0TEST0001', 101], ['B0TEST0002', 102], ['B0TEST0003', 103]]);
      assert.deepEqual((await client.db().admin().listDatabases()).databases.map(d => d.name).filter(d => !['admin', 'config', 'local'].includes(d)), ['peppy_local']);
    });

    test('a product the pipeline does not store is reported, not passed over', async () => {
      approve([{ shop: 'amazon', urls: [[PRODUCT_URL.amazon(4), 'product']] }]);
      const r = await cli([...base('amazon'), '--live', '--save']);
      const [p] = JSON.parse(r.out).pages;
      assert.deepEqual([r.code, p.outcome, p.saved.skipped, p.saved.readBack], [3, 'success', 1, 0]);
      assert.match(p.saved.notes.join(), /only with a price and an image/);
      assert.match(r.err, /NOT SAVED=1/);
    });

    test('a listing stored twice is found', async () => {
      const col = client.db().collection('products_clean');
      const [copy] = await col.find({ 'retailers.externalId': 'B0TEST0001' }).project({ _id: 0 }).toArray();
      // As a damaged database would hold it: indexes that forbid it are not part of this test
      await col.dropIndexes().catch(() => {});
      const { insertedId } = await col.insertOne({ ...copy, name: 'copy' });
      const r = await cli(['--saved']);
      assert.equal(r.code, 3, r.err);
      assert.deepEqual(JSON.parse(r.out).collections[0].duplicates.map((d: { by: string; times: number }) => [d.by, d.times]), [['productUrl', 2], ['externalId', 2]]);
      await col.deleteOne({ _id: insertedId });
    });

    test('a keyword listing is saved with the category of the catalog', async () => {
      approve([{ shop: 'amazon', urls: [['https://www.amazon.ae/s?k=air%20fryer&page=1', 'listing']] }]);
      const r = await cli([...base('amazon'), '--keyword', 'air-fryers', '--live', '--save']);
      assert.equal(r.code, 0, r.err);
      assert.equal(JSON.parse(r.out).pages[0].saved.readBack, 3);
      const doc = await client.db().collection('products_clean').findOne({ name: /Nutricook/ });
      assert.match(JSON.stringify(doc), /Kitchen Appliances/);
    });
  });
});
