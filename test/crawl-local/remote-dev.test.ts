/// <reference types="node" />
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as https from 'https';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as tls from 'tls';
import { MongoClient } from 'mongodb';
import { localProblems } from '../../src/local/local-guard';
import { assertNotProduction, fingerprint, knownProduction, LEAKED, looksProduction, Production, redisProblem } from '../../src/local/remote-dev';

const ROOT = path.join(__dirname, '..', '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-dev-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const PROD: Production = { hosts: ['prod.example.com'], databases: ['shopdata_dev_old'] };
const problems = (env: NodeJS.ProcessEnv, production = PROD) => localProblems(env, () => production);

describe('remote development database', () => {
  const OK = { MONGODB_URI: 'mongodb://u:s3cret@dev.example.com:27017/peppy_dev?authSource=admin', LOCAL_APPROVED_MONGODB_HOST: 'dev.example.com', LOCAL_APPROVED_MONGODB_DB: 'peppy_dev' };
  const refused = (over: NodeJS.ProcessEnv, reason: RegExp, production = PROD) => {
    const found = problems({ ...OK, ...over }, production);
    assert.equal(found.length, 1, `${JSON.stringify(over)}: ${found.join('; ')}`);
    assert.match(found[0], reason);
    assert.doesNotMatch(found[0], /s3cret|example\.com/);
  };

  test('exactly the approved host and database', () => {
    assert.deepEqual(problems(OK), []);
    assert.deepEqual(problems({ ...OK, MONGODB_URI: 'mongodb://dev.example.com/', MONGODB_DB: 'peppy_dev' }), []);
  });

  test('missing approval', () => {
    refused({ LOCAL_APPROVED_MONGODB_HOST: '', LOCAL_APPROVED_MONGODB_DB: '' }, /on this machine.*LOCAL_APPROVED_MONGODB_HOST and LOCAL_APPROVED_MONGODB_DB/);
    refused({ LOCAL_APPROVED_MONGODB_HOST: '' }, /name its host in LOCAL_APPROVED_MONGODB_HOST/);
    refused({ LOCAL_APPROVED_MONGODB_DB: '' }, /LOCAL_APPROVED_MONGODB_DB is missing/);
  });

  test('wrong host, wildcard, list, several hosts, srv', () => {
    refused({ LOCAL_APPROVED_MONGODB_HOST: 'other.example.com' }, /not the one in/);
    refused({ LOCAL_APPROVED_MONGODB_HOST: 'example.com' }, /not the one in/);
    for (const h of ['*', '*.example.com', 'dev.example.com,x.example.com', 'dev.example.com:27017', 'dev']) refused({ LOCAL_APPROVED_MONGODB_HOST: h }, /exactly one host/);
    refused({ MONGODB_URI: 'mongodb://u:s3cret@dev.example.com,evil.example.com/peppy_dev' }, /one host/);
    refused({ MONGODB_URI: 'mongodb://127.0.0.1,dev.example.com/peppy_dev' }, /one host/);
    refused({ MONGODB_URI: 'mongodb+srv://u:s3cret@dev.example.com/peppy_dev' }, /mongodb:\/\/ form/);
    refused({ MONGODB_URI: 'mongodb://dev.example.com@evil.example.com/peppy_dev' }, /not the one in/);
  });

  test('wrong database, and names that are or may be production', () => {
    refused({ LOCAL_APPROVED_MONGODB_DB: 'other_dev' }, /not the one in LOCAL_APPROVED_MONGODB_DB/);
    refused({ MONGODB_DB: 'other_dev' }, /not the one in LOCAL_APPROVED_MONGODB_DB/);
    for (const db of ['prod', 'production', 'peppy_prod', 'peppyprod', 'pre-prod', 'dev_production', 'live', 'peppy-live']) refused({ MONGODB_DB: db, LOCAL_APPROVED_MONGODB_DB: db }, /production database is never/);
    for (const db of ['peppy', 'admin', 'local', 'config']) refused({ MONGODB_DB: db, LOCAL_APPROVED_MONGODB_DB: db }, /recognizable as development/);
    refused({ MONGODB_DB: 'shopdata_dev_old', LOCAL_APPROVED_MONGODB_DB: 'shopdata_dev_old' }, /production database is never/);
    for (const db of ['dev', 'products_dev', 'peppy_test', 'delivery_dev', 'staging']) assert.equal(looksProduction(db), false, db);
  });

  test('a production server is refused also for its development database, and when production is unknown', () => {
    refused({}, /also holds production/, { hosts: ['dev.example.com'], databases: ['prod'] });
    refused({}, /LOCAL_PRODUCTION_HOSTS/, { hosts: [], databases: [] });
  });

  test('the custom import target and CONFIRM_PRODUCTION_DB stay closed', () => {
    refused({ CUSTOM_MONGODB_URI: OK.MONGODB_URI }, /CUSTOM_MONGODB_URI must be a database on this machine/);
    refused({ CONFIRM_PRODUCTION_DB: 'yes' }, /CONFIRM_PRODUCTION_DB/);
  });
});

describe('remote development Redis', () => {
  const OK = { CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'true', REDIS_URL: 'rediss://u:s3cret@redis.example.com:6380', LOCAL_APPROVED_REDIS_HOST: 'redis.example.com', CRAWL_REDIS_KEY_PREFIX: 'peppy:crawl:local' };
  const refused = (over: NodeJS.ProcessEnv, reason: RegExp, production = PROD) => {
    const found = problems({ ...OK, ...over }, production);
    assert.equal(found.length, 1, found.join('; '));
    assert.match(found[0], reason);
    assert.doesNotMatch(found[0], /s3cret|example\.com/);
  };
  test('exact host, TLS, password, own prefix, not production', () => {
    assert.deepEqual(problems(OK), []);
    refused({ LOCAL_APPROVED_REDIS_HOST: '' }, /LOCAL_APPROVED_REDIS_HOST/);
    refused({ LOCAL_APPROVED_REDIS_HOST: 'other.example.com' }, /not the one in/);
    refused({ LOCAL_APPROVED_REDIS_HOST: '*.example.com' }, /exactly one host/);
    refused({ REDIS_URL: 'redis://u:s3cret@redis.example.com:6380' }, /needs TLS/);
    refused({ NODE_TLS_REJECT_UNAUTHORIZED: '0' }, /could not be verified/);
    refused({ REDIS_URL: 'rediss://redis.example.com:6380' }, /needs a password/);
    for (const p of ['', 'peppy:crawl', 'peppy:crawl:localhost', 'peppy:']) refused({ CRAWL_REDIS_KEY_PREFIX: p }, /CRAWL_REDIS_KEY_PREFIX/);
    refused({}, /also holds production/, { hosts: ['redis.example.com'], databases: [] });
    refused({}, /LOCAL_PRODUCTION_HOSTS/, { hosts: [], databases: [] });
  });

  test('a password that was committed is refused, encoded and on this machine too', () => {
    const leaked = new Set([fingerprint('g0ne/pass')]);
    for (const url of ['rediss://u:g0ne%2Fpass@redis.example.com:6380', 'redis://:g0ne%2Fpass@127.0.0.1:6379']) {
      const found = redisProblem({ ...OK, REDIS_URL: url }, () => PROD, leaked);
      assert.match(found!, /committed to GitHub/);
      assert.doesNotMatch(found!, /g0ne/);
    }
    assert.equal(redisProblem({ ...OK, REDIS_URL: 'rediss://u:new@redis.example.com:6380' }, () => PROD, leaked), null);
  });
});

describe('where production is', () => {
  test('read from the settings files that name a production database, and from LOCAL_PRODUCTION_HOSTS', () => {
    const root = path.join(dir, 'a/scraper');
    const backend = path.join(dir, 'a/shikhar-peppy-backend');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(backend);
    fs.writeFileSync(path.join(root, '.env'), 'MONGODB_URI=mongodb://u:s3cret@dev.example.com/peppy_dev\n');
    assert.deepEqual(knownProduction({}, root), { hosts: [], databases: [] });
    fs.writeFileSync(path.join(root, '.env.prod'), 'MONGODB_URI=mongodb://u:s3cret@A.example.com:27017,b.example.com/\nMONGODB_DB=shop\n');
    fs.writeFileSync(path.join(backend, '.env'), 'MONGODB_URI=mongodb+srv://u:s3cret@c.example.com/prod\nREDIS_URL=rediss://u:s3cret@r.example.com:6380\n');
    assert.deepEqual(knownProduction({ LOCAL_PRODUCTION_HOSTS: ' X.example.com ' }, root), { hosts: ['x.example.com', 'a.example.com', 'b.example.com', 'c.example.com', 'r.example.com'], databases: ['shop', 'prod'] });
  });

  test('another name for a production server is refused, and so is a failed lookup', () => {
    // Addresses are "looked up" without asking anyone
    const s = (host: string) => [{ name: 'MONGODB_URI', host }];
    assert.throws(() => assertNotProduction(s('203.0.113.1'), { hosts: ['203.0.113.1'], databases: [] }), /also holds production/);
    assert.throws(() => assertNotProduction(s('127.0.0.1'), { hosts: ['203.0.113.1'], databases: [] }), /leads to this machine/);
    assert.doesNotThrow(() => assertNotProduction(s('203.0.113.2'), { hosts: ['203.0.113.1'], databases: [] }));
    assert.doesNotThrow(() => assertNotProduction([], { hosts: [], databases: [] }));
  });
});

const freePort = () => new Promise<number>(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => r(port)); }); });
const ADDRESSES = { 'dev.example.com': '203.0.113.1', 'alias.example.com': '203.0.113.9', 'prod.example.com': '203.0.113.9', 'redis.example.com': '203.0.113.2' };

/** A real process in local mode, with the made-up hosts */
function start(script: string[], settings: string, env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; out: string; err: string }> {
  const file = path.join(dir, `${Math.random()}.env`);
  fs.writeFileSync(file, settings);
  const cwd = path.join(dir, 'run');
  fs.mkdirSync(cwd, { recursive: true });
  const requires = [require.resolve('ts-node/register'), path.join(__dirname, 'remote-stub.ts'), path.join(ROOT, 'src/local/preload.ts')].flatMap(r => ['--require', r]);
  const p = spawn(process.execPath, [...requires, ...script], { cwd, env: {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: dir, TS_NODE_TRANSPILE_ONLY: 'true', TS_NODE_COMPILER_OPTIONS: '{"rootDir":"."}', TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json'),
    TEST_ADDRESSES: JSON.stringify(ADDRESSES), LOCAL_ENV_FILE: file, ...env,
  } });
  let out = '', err = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { err += d; });
  return new Promise(r => p.on('close', code => r({ code, out, err })));
}

const mongod = process.env.MONGOD_PATH;
describe('a process with an approved database', { skip: mongod ? false : 'MONGOD_PATH is not set' }, () => {
  let server: ReturnType<typeof spawn>;
  let port: number;
  let client: MongoClient;
  let settings: (host?: string, db?: string) => string;
  before(async () => {
    port = await freePort();
    fs.mkdirSync(path.join(dir, 'db'));
    server = spawn(mongod!, ['--dbpath', path.join(dir, 'db'), '--port', String(port), '--bind_ip', '127.0.0.1', '--nounixsocket'], { stdio: 'ignore' });
    process.once('exit', () => server.kill('SIGKILL'));
    client = await new MongoClient(`mongodb://127.0.0.1:${port}/x`, { serverSelectionTimeoutMS: 20_000 }).connect();
    await client.db('prod').collection('products_clean').insertOne({ name: 'keep' });
    settings = (host = 'dev.example.com', db = 'peppy_dev') => `MONGODB_URI=mongodb://${host}:${port}/${db}\nLOCAL_APPROVED_MONGODB_HOST=${host}\nLOCAL_APPROVED_MONGODB_DB=${db}\nLOCAL_PRODUCTION_HOSTS=prod.example.com\n`;
  });
  after(async () => { await client?.close(); server?.kill('SIGKILL'); await new Promise(r => server.once('close', r)); });

  test('the command saves there after verifying it, and production data stays as it was', async () => {
    const r = await start([path.join(ROOT, 'src/crawl-local/local-test.cli.ts'), '--retailer', 'ounass', '--html', path.join(ROOT, 'test/ecommerce/fixtures/ounass-product.html'), '--url', 'https://www.ounass.ae/shop-x-1_1.html', '--save'], settings());
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /verified: database "peppy_dev" on the approved development server/);
    assert.match(r.err, /not encrypted/);
    assert.deepEqual([JSON.parse(r.out).pages[0].saved.database, JSON.parse(r.out).pages[0].saved.readBack], ['peppy_dev', 1]);
    assert.equal(await client.db('peppy_dev').collection('products_clean').countDocuments(), 1);
    assert.deepEqual((await client.db('prod').collection('products_clean').find().toArray()).map(d => d.name), ['keep']);
  });

  test('no other database, server or port can be reached, whatever code asks', async () => {
    const script = `const { MongoClient } = require(${JSON.stringify(path.join(ROOT, 'node_modules/mongodb'))}); const o = { serverSelectionTimeoutMS: 400 };
      const t = async (n, f) => { try { await f(); console.log(n, 'DONE'); } catch (e) { console.log(n, e.message); } };
      (async () => {
        const c = new MongoClient(process.env.MONGODB_URI, o);
        await t('unconnected', () => c.db('peppy_dev').collection('a').insertOne({ x: 1 }));
        await t('prod', () => c.db('prod').collection('products_clean').deleteMany({}));
        await t('default', () => new MongoClient('mongodb://dev.example.com:${port}/', o).db().collection('a').insertOne({}));
        await t('host', () => new MongoClient('mongodb://prod.example.com:${port}/peppy_dev', o).connect());
        await t('port', () => new MongoClient('mongodb://dev.example.com:1/peppy_dev', o).connect());
        await t('tunnel', async () => { const x = await new MongoClient('mongodb://127.0.0.1:${port}/', o).connect(); try { await x.db('prod').collection('a').insertOne({}); } finally { await x.close(); } });
        await c.close();
        await t('again', async () => { await c.connect(); await c.db().collection('a').countDocuments(); await c.close(); });
      })();`;
    const r = await start(['-e', script], settings());
    assert.match(r.out, /^unconnected DONE$/m, r.out + r.err);
    assert.match(r.out, /^prod Local mode: database "prod" is not approved$/m);
    assert.match(r.out, /^default Local mode: database/m);
    assert.match(r.out, /^host Local mode: this MongoDB server is not approved$/m);
    assert.match(r.out, /^port Local mode: this MongoDB server is not approved$/m);
    assert.match(r.out, /^tunnel Local mode: this MongoDB server is not approved$/m);
    assert.match(r.out, /^again DONE$/m);
    assert.equal(await client.db('prod').collection('products_clean').countDocuments(), 1);
  });

  test('the database on this machine is checked the same way, and only the configured one opens', async () => {
    const script = `const { MongoClient } = require(${JSON.stringify(path.join(ROOT, 'node_modules/mongodb'))}); const { getMongoDb, closeMongo } = require(${JSON.stringify(path.join(ROOT, 'src/shared/db/mongo.ts'))});
      const t = async (n, f) => { try { await f(); console.log(n, 'DONE'); } catch (e) { console.log(n, e.message); } };
      (async () => {
        await t('own', async () => { await (await getMongoDb()).collection('a').insertOne({ x: 1 }); });
        await t('other', async () => { await (await getMongoDb('prod')).collection('products_clean').deleteMany({}); });
        await t('port', () => new MongoClient('mongodb://127.0.0.1:1/peppy_local').connect());
        await t('remote', () => new MongoClient('mongodb://dev.example.com:${port}/peppy_local').connect());
        await closeMongo();
      })();`;
    const r = await start(['-e', script], `MONGODB_URI=mongodb://127.0.0.1:${port}/peppy_local\n`);
    assert.match(r.err, /verified: database "peppy_local" on this machine/);
    assert.match(r.out, /^own DONE$/m, r.out);
    assert.match(r.out, /^other Local mode: database "prod" is not approved$/m);
    for (const n of ['port', 'remote']) assert.match(r.out, new RegExp(`^${n} Local mode: this MongoDB server is not approved$`, 'm'));
    assert.equal(await client.db('peppy_local').collection('a').countDocuments(), 1);
    assert.equal(await client.db('prod').collection('products_clean').countDocuments(), 1);
  });

  test('a second name for the production server ends the program before anything runs', async () => {
    const r = await start(['-e', 'console.log("ran")'], settings('alias.example.com'));
    assert.deepEqual([r.code, r.out], [2, '']);
    assert.match(r.err, /MONGODB_URI leads to a server that also holds production/);
  });
});

describe('shared limits off', () => {
  // An address and a password as they stand in the user's files: a remote server, and one on this machine that would notice a visitor
  const REMOTE = 'rediss://default:c0mmitted@redis.example.com:6380';
  const CLI = path.join(ROOT, 'src/crawl-local/local-test.cli.ts');
  const DRY = [CLI, '--retailer', 'amazon', '--provider', 'internal-http', '--max-requests', '3'];
  const watch = { WATCH_REDIS: '1' };
  let visitors = 0;
  const trap = net.createServer(s => { visitors++; s.destroy(); });
  let here: string;
  before(async () => { await new Promise<void>(r => trap.listen(0, '127.0.0.1', r)); here = `redis://:c0mmitted@127.0.0.1:${(trap.address() as net.AddressInfo).port}`; });
  after(() => { trap.close(); });

  test('no Redis setting is looked at, whatever it says', () => {
    for (const off of [{}, { CRAWL_DISTRIBUTED_LIMITER_ENABLED: '' }, { CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'false' }]) {
      for (const url of [REMOTE, 'redis://production.example.com', 'nonsense']) assert.deepEqual(localProblems({ ...off, REDIS_URL: url }, () => { throw new Error('asked for production'); }), []);
    }
  });

  test('the leaked password stays refused as soon as they are on', () => {
    assert.ok(LEAKED.has('79c9f4ca'));
    const leaked = new Set([fingerprint('c0mmitted')]);
    const url = { REDIS_URL: REMOTE, LOCAL_APPROVED_REDIS_HOST: 'redis.example.com', CRAWL_REDIS_KEY_PREFIX: 'peppy:crawl:local' };
    assert.match(redisProblem({ ...url, CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'true' }, () => PROD, leaked)!, /committed to GitHub/);
    assert.equal(redisProblem({ ...url, CRAWL_DISTRIBUTED_LIMITER_ENABLED: 'false' }, () => PROD, leaked), null);
  });

  for (const [name, args] of [['--list', [CLI, '--list']], ['--report', [CLI, '--report']], ['a dry run', DRY]] as const) {
    test(`${name} works and opens no connection at all`, async () => {
      for (const url of [REMOTE, here]) {
        const r = await start([...args], `CRAWL_DISTRIBUTED_LIMITER_ENABLED=false\nREDIS_URL=${url}\nREDIS_TLS_CERT=broken\n`, { ...watch, REDIS_URL: url });
        assert.equal(r.code, 0, r.err);
        assert.ok(JSON.parse(r.out));
        assert.match(r.err, /REDIS_URL, REDIS_TLS_CERT ignored/);
        assert.doesNotMatch(r.out + r.err, /c0mmitted|REDIS-CONNECT|SOCKET/);
      }
      assert.equal(visitors, 0);
    });
  }

  test('programs and their children cannot find the address', async () => {
    const show = `console.log(Object.keys(process.env).filter(n => /^REDIS_/.test(n)).length, JSON.stringify(process.env).includes('c0mmitted'))`;
    const r = await start(['-e', `${show}; process.stdout.write(require('child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(show)}], { encoding: 'utf8' }))`], `REDIS_URL=${REMOTE}\n`, { REDIS_URL: REMOTE });
    assert.equal(r.out, '0 false\n0 false\n', r.err);
  });

  test('a complete live run against a stand-in shop keeps its limits in memory', async () => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', path.join(dir, 'shop.key'), '-out', path.join(dir, 'shop.pem'), '-subj', '/CN=www.amazon.ae', '-addext', 'subjectAltName=DNS:www.amazon.ae'], { stdio: 'ignore' });
    const shop = https.createServer({ key: fs.readFileSync(path.join(dir, 'shop.key')), cert: fs.readFileSync(path.join(dir, 'shop.pem')) }, (req, res) => {
      res.setHeader('content-type', req.url === '/robots.txt' ? 'text/plain' : 'text/html');
      res.end(req.url === '/robots.txt' ? 'User-agent: *\nAllow: /' : '<html><span id="productTitle">Phone X</span><div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">AED 9</span></span></div></html>');
    });
    await new Promise<void>(r => shop.listen(0, '127.0.0.1', r));
    const approvals = path.join(dir, 'approvals-off.json');
    fs.writeFileSync(approvals, JSON.stringify({ approvals: [{ retailer: 'amazon', authorization: 'Letter 2026-12-22', approvedBy: 'A. Person', expires: '2099-01-01', providers: ['internal-http'], maxRequests: 3, urls: [{ url: 'https://www.amazon.ae/dp/B0TEST0001', kind: 'product' }] }] }));
    try {
      const r = await start([...DRY, '--approvals', approvals, '--delay-ms', '3000', '--live'], `CRAWL_HTTP_USER_AGENT=ExampleBot/1.0 (+https://example.com/bot)\nCRAWL_DISTRIBUTED_LIMITER_ENABLED=false\nREDIS_URL=${here}\n`,
        { ...watch, TEST_SHOP_PORT: String((shop.address() as net.AddressInfo).port), NODE_EXTRA_CA_CERTS: path.join(dir, 'shop.pem') });
      assert.equal(r.code, 0, r.err);
      assert.deepEqual([JSON.parse(r.out).requestsSent, JSON.parse(r.out).plan.sharedLimits], [2, false]);
      assert.deepEqual([...new Set(r.err.match(/SOCKET \S+/g))], ['SOCKET www.amazon.ae']);
      assert.doesNotMatch(r.err, /REDIS-CONNECT/);
      assert.equal(visitors, 0);

      // The same run with shared limits does go to Redis: these checks would notice
      const on = await start([...DRY.slice(0, 1), '--list'], `CRAWL_DISTRIBUTED_LIMITER_ENABLED=true\nREDIS_URL=${here}\n`, watch);
      assert.equal(on.code, 0, on.err);
      const c = await start(['-e', `const r = require(${JSON.stringify(path.join(ROOT, 'src/shared/redis/redis.client.ts'))}); r.connectRedis(r.loadRedisSettings(process.env)); setTimeout(() => process.exit(0), 300)`], `CRAWL_DISTRIBUTED_LIMITER_ENABLED=true\nREDIS_URL=${here}\n`, watch);
      assert.match(c.err, /REDIS-CONNECT/);
      assert.match(c.err, /SOCKET 127\.0\.0\.1/);
      assert.ok(visitors > 0);
    } finally { shop.close(); shop.closeAllConnections(); }
  });
});

const redisServer = process.env.REDIS_SERVER_PATH;
describe('a run with an approved Redis', { skip: redisServer ? false : 'REDIS_SERVER_PATH is not set' }, () => {
  test('goes through TLS, writes only under peppy:crawl:local and leaves every other key alone', { timeout: 90_000 }, async () => {
    const { localRedis } = await import('../shared/redis/helpers');
    const redis = await localRedis('n3wpass');
    const alive = setInterval(() => {}, 1000); // the Redis helper does not keep this process running while it stops
    const cert = (host: string) => {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', path.join(dir, `${host}.key`), '-out', path.join(dir, `${host}.pem`), '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`], { stdio: 'ignore' });
      return { key: fs.readFileSync(path.join(dir, `${host}.key`)), cert: fs.readFileSync(path.join(dir, `${host}.pem`)) };
    };
    const redisCert = cert('redis.example.com');
    const sockets = new Set<net.Socket>();
    const front = tls.createServer(redisCert, s => {
      const back = net.connect(redis.port, '127.0.0.1');
      for (const x of [s, back]) { sockets.add(x); x.on('error', () => {}); }
      s.pipe(back).pipe(s);
    });
    front.on('tlsClientError', () => {});
    const shop = https.createServer(cert('www.amazon.ae'), (req, res) => {
      res.setHeader('content-type', req.url === '/robots.txt' ? 'text/plain' : 'text/html');
      res.end(req.url === '/robots.txt' ? 'User-agent: *\nAllow: /' : '<html><span id="productTitle">Phone X</span><div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">AED 9</span></span></div></html>');
    });
    for (const s of [front, shop]) await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
    const portOf = (s: net.Server) => (s.address() as net.AddressInfo).port;
    try {
      const other = { 'peppy:cache:products': 'a', 'peppy:crawl:server': 'b', 'peppy:crawl:localx': 'c', session: 'd' };
      await redis.admin.mset(other);
      const url = 'https://www.amazon.ae/dp/B0TEST0001';
      const approvals = path.join(dir, 'approvals.json');
      fs.writeFileSync(approvals, JSON.stringify({ approvals: [{ retailer: 'amazon', authorization: 'Letter 2026-12-22', approvedBy: 'A. Person', expires: '2099-01-01', providers: ['internal-http'], maxRequests: 3, urls: [{ url, kind: 'product' }] }] }));
      const settings = (pem: Buffer) => `CRAWL_HTTP_USER_AGENT=ExampleBot/1.0 (+https://example.com/bot)\nCRAWL_DISTRIBUTED_LIMITER_ENABLED=true\nREDIS_URL=rediss://:n3wpass@redis.example.com:${portOf(front)}\nLOCAL_APPROVED_REDIS_HOST=redis.example.com\nLOCAL_PRODUCTION_HOSTS=prod.example.com\nREDIS_TLS_CERT=${pem.toString('base64')}\nCRAWL_REDIS_KEY_PREFIX=peppy:crawl:local\nCRAWL_REDIS_LEASE_TTL_MS=15000\nCRAWL_REDIS_LOCK_TTL_MS=15000\nCRAWL_GLOBAL_CONCURRENCY=1\n`;
      const run = (pem: Buffer, tmp = dir) => start([path.join(ROOT, 'src/crawl-local/local-test.cli.ts'), '--retailer', 'amazon', '--provider', 'internal-http', '--max-requests', '3', '--approvals', approvals, '--delay-ms', '3000', '--live'], settings(pem), { TEST_SHOP_PORT: String(portOf(shop)), NODE_EXTRA_CA_CERTS: path.join(dir, 'www.amazon.ae.pem'), TMPDIR: tmp });

      // Another certificate than the server's: not that server, so nothing is asked and nothing is fetched
      const ownTmp = path.join(dir, 'tmp2'); // side by side with the good run, which holds the lock in dir
      fs.mkdirSync(ownTmp);
      const [wrong, r] = await Promise.all([run(cert('wrong.example.com').cert, ownTmp), run(redisCert.cert)]);
      assert.equal(wrong.code, 3);
      assert.deepEqual([JSON.parse(wrong.out).requestsSent, JSON.parse(wrong.out).pages[0].outcome], [0, 'local_problem']);
      assert.match(wrong.err, /SELF_SIGNED|CERT/);
      assert.equal(r.code, 0, r.err);
      const keys = (await redis.admin.keys('*')).filter(k => !(k in other));
      assert.ok(keys.length > 0 && keys.every(k => /^peppy:crawl:local[:{]/.test(k)), keys.join(' '));
      assert.deepEqual(await redis.admin.mget(Object.keys(other)), Object.values(other));
      assert.doesNotMatch(r.out + r.err + wrong.out + wrong.err, /n3wpass/);
    } finally {
      for (const s of sockets) s.destroy();
      front.close(); shop.close(); shop.closeAllConnections();
      await redis.close();
      clearInterval(alive);
    }
  });
});
