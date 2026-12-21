/// <reference types="node" />
import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';
import { CrawlError } from '../../../src/shared/crawl/crawl.errors';
import { fixedProxySource, parseProxyUrl } from '../../../src/shared/crawl/crawl.proxy';
import { AGENT, browserSetup, BrowserSetup, until } from './helpers';
import { LocalServer, localServer } from '../crawl/helpers';

type Handler = (q: http.IncomingMessage, r: http.ServerResponse) => void;
type Page = string | [status: number, body: string, headers?: http.OutgoingHttpHeaders] | Handler;
const servers: LocalServer[] = [];
const setups: BrowserSetup[] = [];
afterEach(async () => {
  await Promise.all(setups.splice(0).map(s => s.close()));
  await Promise.all(servers.splice(0).map(s => s.close()));
});

async function site(pages: Record<string, Page>) {
  const s = await localServer((q, r) => {
    const page = pages[q.url!] ?? pages[q.url!.split('?')[0]];
    if (typeof page === 'function') { page(q, r); return; }
    const [status, body, headers] = page === undefined ? [404, 'none'] as const : typeof page === 'string' ? [200, page] as const : page;
    r.writeHead(status, { 'content-type': q.url!.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8', ...headers });
    r.end(body);
  });
  servers.push(s);
  return Object.assign(s, { paths: () => s.hits.map(h => h.url!) });
}
const own = (env: NodeJS.ProcessEnv = {}, more = {}) => { const s = browserSetup(env, more); setups.push(s); return s; };
const fails = async (p: Promise<unknown>, category: string, message?: RegExp): Promise<CrawlError> => {
  const e = await p.then(() => assert.fail(`expected ${category}`), x => x);
  assert.ok(e instanceof CrawlError, String(e?.stack ?? e));
  assert.equal(e.category, category, e.message);
  if (message) assert.match(e.message, message);
  return e;
};

const SHOP = '<!doctype html><html><title>Shop</title><div id="app"></div><script src="/app.js"></script></html>';
const APP = "fetch('/api/product').then(r=>r.json()).then(p=>{document.querySelector('#app').innerHTML='<h1 id=name>'+p.name+'</h1>'})";
const PRODUCT = { '/p/1': SHOP, '/app.js': APP, '/api/product': [200, '{"name":"Phone X"}', { 'content-type': 'application/json' }] as Page };

// One browser for all tests that need nothing special from it
describe('pages', () => {
  let shared: BrowserSetup;
  before(() => { shared = browserSetup(); });
  after(async () => {
    const { browsers, contexts, pages, crashed } = shared.pool.stats();
    await shared.close();
    assert.deepEqual([browsers, contexts, pages, crashed], [1, 0, 0, 0], 'one browser served every test and nothing was left open');
  });

  test('returns the page as JavaScript built it, with status, headers, address and timing', async () => {
    const s = await site({ ...PRODUCT, '/p/1': [200, SHOP, { 'x-shop': 'yes' }] });
    const res = await shared.get(`${s.url}/p/1`, { wait: { selector: '#name' } });
    assert.match(res.body, /<h1 id="name">Phone X<\/h1>/);
    assert.deepEqual([res.status, res.headers['x-shop'], res.finalUrl, res.provider, res.retries], [200, 'yes', `${s.url}/p/1`, 'playwright', 0]);
    assert.deepEqual([res.tally?.requests, s.paths()], [3, ['/p/1', '/app.js', '/api/product']]);
    assert.ok(res.durationMs > 0 && res.tally!.requestMs > 0);
    assert.ok(s.hits.every(h => h.headers['user-agent'] === AGENT), 'no request pretends to be another browser');
  });

  test('wait conditions: load, network idle, and an element that never comes', async () => {
    const s = await site({ ...PRODUCT, '/api/product': (_q, r) => { setTimeout(() => { r.setHeader('content-type', 'application/json'); r.end('{"name":"Late"}'); }, 200); } });
    assert.ok(!(await shared.get(`${s.url}/p/1`, { wait: { until: 'load' } })).body.includes('Late'));
    assert.ok((await shared.get(`${s.url}/p/1`, { wait: { until: 'networkidle' } })).body.includes('Late'));
    await fails(shared.get(`${s.url}/p/1`, { wait: { selector: '#never' }, timeoutMs: 3000 }), 'unusable', /expected element/);
  });

  test("the caller's own check decides whether the page is usable", async () => {
    const s = await site(PRODUCT);
    const page = (isUsable: (h: string) => boolean) => ({ page: { kind: 'product', isUsable }, wait: { selector: '#name' } });
    assert.ok(await shared.get(`${s.url}/p/1`, page(h => h.includes('Phone X'))));
    await fails(shared.get(`${s.url}/p/1`, page(() => false)), 'unusable');
  });

  test('cookies: kept across redirects and requests of one fetch, gone in the next', async () => {
    const s = await site({
      '/start': (q, r) => { if (q.headers.cookie?.includes('seen=1')) r.end('<title>In</title><script>fetch("/api")</script>'); else { r.writeHead(302, { location: '/start', 'set-cookie': ['seen=1; HttpOnly; Path=/', 'evil=1; Domain=example.com'] }); r.end(); } },
      '/api': '{}',
    });
    for (let i = 0; i < 2; i++) assert.match((await shared.get(`${s.url}/start`, { wait: { until: 'networkidle' } })).body, /<title>In/);
    assert.deepEqual(s.hits.map(h => h.headers.cookie), [undefined, 'seen=1', 'seen=1', undefined, 'seen=1', 'seen=1']);
  });

  test('failures get the categories the router knows; an error page is never rendered', async () => {
    const boom = '<script>fetch("/ran")</script>';
    const s = await site({ '/500': [500, boom], '/404': [404, boom], '/403': [403, boom], '/401': [401, boom], '/429': [429, boom, { 'retry-after': '1' }], '/pdf': [200, 'x', { 'content-type': 'application/pdf' }], '/file': [200, 'x', { 'content-disposition': 'attachment; filename=x.html' }] });
    const e = await fails(shared.get(`${s.url}/500`), 'server_error');
    assert.deepEqual([e.status, e.retryable], [500, true]);
    await fails(shared.get(`${s.url}/404`), 'not_found');
    await fails(shared.get(`${s.url}/pdf`), 'unusable', /download/);
    await fails(shared.get(`${s.url}/file`), 'unusable', /download/);
    await fails(shared.get(`${s.url}/401`), 'auth');
    await fails(own().get(`${s.url}/429`), 'rate_limited');
    await fails(own().get(`${s.url}/403`), 'blocked');
    assert.ok(!s.paths().includes('/ran'));
    await s.close();
    await fails(shared.get(`${s.url}/500`), 'network');
  });

  test('only GET', async () => {
    await fails(shared.get('http://127.0.0.1/', { method: 'POST', body: 'x' }), 'config');
  });

  test('popups, dialogs, WebSockets, workers, frames and images do no harm', async () => {
    const other = await site({ '/x': 'x' });
    const s = await site({
      '/busy': `<title>Busy</title><img src="/i.png"><iframe src="/frame"></iframe><link rel=preconnect href="${other.url}"><script>
        window.open('/popup'); window.open('${other.url}/x','_blank','noopener'); alert('a'); confirm('b');
        try { new WebSocket('${other.url.replace('http', 'ws')}/x') } catch {}
        try { new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${other.port}'}]}).createOffer({offerToReceiveAudio:true}) } catch {}
        new Worker(URL.createObjectURL(new Blob(["fetch('${other.url.replace('127.0.0.1', 'localhost')}/x')"])));
        navigator.sendBeacon('/beacon','x'); document.body.append('done')</script>`,
    });
    const res = await shared.get(`${s.url}/busy`, { wait: { until: 'networkidle' } });
    assert.match(res.body, /done/);
    assert.deepEqual([s.paths(), other.hits.length], [['/busy'], 0]);
  });
});

describe('where a page may go', () => {
  test('nothing is sent for an address outside the allowed domains, paths or robots.txt', async () => {
    const s = await site({ '/robots.txt': 'User-agent: *\nDisallow: /private', '/ok': '<p>ok</p>', '/private/x': 'no' });
    const b = own({ CRAWL_ROBOTS: 'required', CRAWL_ALLOWED_PATHS: '/ok|/private' });
    await fails(b.get('https://example.com/'), 'disallowed');
    await fails(b.get(`${s.url}/other`), 'disallowed');
    await fails(b.get(`${s.url}/private/x`), 'disallowed', /robots/);
    assert.deepEqual([s.paths(), b.launches.length], [['/robots.txt'], 0], 'no browser is started for them');
    await b.get(`${s.url}/ok`);
    const unreadable = await site({ '/robots.txt': [500, ''] });
    await fails(own({ CRAWL_ROBOTS: 'required', CRAWL_HTTP_MAX_RETRIES: '0' }).get(`${unreadable.url}/ok`), 'policy_unknown');
    assert.deepEqual(unreadable.paths(), ['/robots.txt']);
  });

  test('robots.txt also holds for the data a page loads', async () => {
    const s = await site({ '/robots.txt': 'User-agent: *\nDisallow: /api/', ...PRODUCT });
    await fails(own({ CRAWL_ROBOTS: 'required' }).get(`${s.url}/p/1`, { wait: { selector: '#name' }, timeoutMs: 3000 }), 'unusable', /1 of its requests were not sent/);
    assert.ok(!s.paths().includes('/api/product'));
  });

  test('redirects and pages opened by scripts are checked like the first address', async () => {
    const other = await site({ '/x': 'x', '/data': 'x' });
    const outside = other.url.replace('127.0.0.1', 'localhost');
    const s = await site({
      '/robots.txt': 'User-agent: *\nDisallow: /private',
      '/r-out': [302, '', { location: `${outside}/x` }], '/js-out': `<script>location.href='${outside}/x'</script>`,
      '/r-login': [302, '', { location: '/ap/signin?x' }], '/js-login': "<script>location.href='/login'</script>", '/push-login': "<script>history.pushState({},'','/login')</script>",
      '/r-private': [302, '', { location: '/private/x' }], '/form': '<form method=post action=/post><input name=a></form><script>document.forms[0].submit()</script>',
      '/loop': (q, r) => { r.writeHead(302, { location: `/loop?${s.hits.length}` }); r.end(); },
      '/r-ok': [302, '', { location: '/js-ok' }], '/js-ok': "<script>location.replace('/end')</script>", '/end': '<title>End</title>',
      '/data-out': `<script>fetch('/r-data').catch(()=>document.title='stopped')</script>`, '/r-data': [302, '', { location: `${outside}/data` }],
    });
    const b = own({ CRAWL_ROBOTS: 'required', CRAWL_BROWSER_WAIT_UNTIL: 'networkidle' });
    for (const p of ['/r-out', '/js-out']) await fails(b.get(s.url + p), 'disallowed', /not an allowed domain/);
    for (const p of ['/r-login', '/js-login', '/push-login']) await fails(b.get(s.url + p), 'auth');
    await fails(b.get(`${s.url}/r-private`), 'disallowed', /robots/);
    await fails(b.get(`${s.url}/form`), 'disallowed', /form/);
    await fails(b.get(`${s.url}/loop`), 'client_error');
    const ok = await b.get(`${s.url}/r-ok`);
    assert.deepEqual([ok.finalUrl, ok.tally?.requests], [`${s.url}/end`, 3]);
    assert.match((await b.get(`${s.url}/data-out`)).body, /stopped/);
    assert.equal(other.hits.length, 0);
    for (const never of ['/ap/signin?x', '/login', '/private/x', '/post']) assert.ok(!s.paths().includes(never), never);
  });

  test('scripts from another host load only when it is named', async () => {
    const cdn = await site({ '/lib.js': [200, "document.title='from cdn'", { 'content-type': 'text/javascript' }] });
    const s = await site({ '/': `<script src="${cdn.url.replace('127.0.0.1', 'localhost')}/lib.js"></script>` });
    assert.ok(!(await own().get(`${s.url}/`)).body.includes('from cdn'));
    assert.equal(cdn.hits.length, 0);
    // "localhost" has no dot, so the setting refuses it; it stands in for a CDN name here
    const b = own();
    const forPlatform = b.config.forPlatform;
    b.config.forPlatform = p => { const c = forPlatform(p); return { ...c, browser: { ...c.browser, resourceDomains: ['localhost'] } }; };
    assert.match((await b.get(`${s.url}/`)).body, /from cdn/);
    await fails(b.get(`${cdn.url.replace('127.0.0.1', 'localhost')}/lib.js`), 'disallowed');
  });

  test('requests per page and per day are capped', async () => {
    const s = await site({ '/many': '<script>for(let i=0;i<50;i++)fetch("/d?"+i).catch(()=>{})</script>', '/d': '{}' });
    const b = own({ CRAWL_BROWSER_MAX_REQUESTS_PER_PAGE: '10', CRAWL_BROWSER_WAIT_UNTIL: 'networkidle' });
    assert.equal((await b.get(`${s.url}/many`)).tally?.requests, 10);
    assert.equal(s.hits.length, 10);
    const daily = own({ CRAWL_HTTP_DAILY_BUDGET: '5', CRAWL_BROWSER_WAIT_UNTIL: 'networkidle' });
    await fails(daily.get(`${s.url}/many`), 'budget');
    assert.ok(s.hits.length > 10 && s.hits.length <= 15, 'the last one counted may be cancelled before it is sent');
    assert.deepEqual(daily.limits.usage('amazon'), { used: 5, limit: 5 });
  });
});

describe('refusals inside a page', () => {
  const CAPTCHA = '<title>Shop</title><form action="/errors/validateCaptcha"></form>';
  test('an anti-bot page, delivered or drawn by a script, pauses the platform', async () => {
    const s = await site({ '/c': CAPTCHA, '/drawn': `<script>document.body.innerHTML='<form action="/errors/validateCaptcha"></form>'</script>`, '/xhr': '<script>fetch("/c")</script>' });
    for (const p of ['/c', '/drawn', '/xhr']) {
      const b = own({ CRAWL_BROWSER_WAIT_UNTIL: 'networkidle' });
      await fails(b.get(s.url + p), 'blocked');
      const before = s.hits.length;
      await fails(b.get(s.url + p), 'rate_limited', /paused/);
      assert.equal(s.hits.length, before, p);
    }
  });

  test('a 429 for its data ends the page; a 403 does when the page needed that data', async () => {
    const s = await site({ ...PRODUCT, '/api/product': [429, '', { 'retry-after': '600' }], '/extra': '<title>Fine</title><script>fetch("/api/403")</script>', '/api/403': [403, 'no'] });
    const e = await fails(own().get(`${s.url}/p/1`, { wait: { selector: '#name' } }), 'rate_limited');
    assert.equal(e.retryAfterMs, 600_000);
    const b = own({ CRAWL_BROWSER_WAIT_UNTIL: 'networkidle' });
    assert.equal((await b.get(`${s.url}/extra`)).tally?.http403, 1);
    await fails(b.get(`${s.url}/extra`, { wait: { selector: '#never' }, timeoutMs: 3000 }), 'blocked', /403/);
  });
});

describe('time and cancellation', () => {
  test('a page that does not answer, never finishes loading or blocks its own process times out; the browser stays usable', async () => {
    const s = await site({ '/silent': () => {}, '/slow': '<script src="/never.js"></script>', '/never.js': () => {}, '/hang': '<script>for(;;);</script>', '/ok': '<p>ok</p>' });
    const b = own();
    for (const p of ['/silent', '/slow', '/hang']) {
      const started = Date.now();
      const e = await fails(b.get(s.url + p, { timeoutMs: 1000 }), 'timeout');
      assert.deepEqual([e.retryable, e.tally?.timeouts], [true, 1], p);
      assert.ok(Date.now() - started < 8000, p);
    }
    assert.ok(await b.get(`${s.url}/ok`));
    assert.deepEqual([b.pool.stats().contexts, b.pool.stats().pages], [0, 0]);
  });

  test('time spent waiting for our own limits is not the page\'s', async () => {
    const s = await site({ '/a': '<p>a</p>' });
    const b = own({ CRAWL_HTTP_MIN_INTERVAL_MS: '1500' });
    await b.get(`${s.url}/a`);
    await b.get(`${s.url}/a`, { timeoutMs: 1000 });
  });

  test('temporary failures are repeated as often as allowed', async () => {
    let n = 0;
    const s = await site({ '/a': (_q, r) => { r.writeHead(++n < 2 ? 502 : 200, { 'content-type': 'text/html' }); r.end('<p>a</p>'); } });
    const b = own({ CRAWL_BROWSER_MAX_RETRIES: '1' });
    const res = await b.get(`${s.url}/a`);
    assert.deepEqual([res.retries, res.tally?.requests, b.slept.length], [1, 2, 1]);
  });

  test('cancelling ends the request and frees everything, at any stage', async () => {
    let dropped = 0;
    const s = await site({ '/silent': (q) => { q.socket.on('close', () => { dropped++; }); }, '/wait': '<p>x</p>' });
    const b = own();
    const early = new AbortController();
    early.abort();
    await fails(b.get(`${s.url}/silent`, { signal: early.signal }), 'cancelled');
    assert.equal(b.launches.length, 0);
    const launching = new AbortController();
    const p = b.get(`${s.url}/silent`, { signal: launching.signal });
    await until(() => b.launches.length === 1);
    launching.abort();
    await fails(p, 'cancelled');
    for (const [path, wait] of [['/silent', {}], ['/wait', { selector: '#never' }]] as const) {
      const abort = new AbortController();
      const before = s.hits.length;
      const running = b.get(s.url + path, { signal: abort.signal, wait });
      await until(() => s.hits.length > before);
      abort.abort();
      await fails(running, 'cancelled');
    }
    await until(() => dropped === 1 && b.pool.stats().contexts === 0);
    assert.equal(b.pool.stats().pages, 0);
  });
});

describe('proxy', () => {
  const PASSWORD = 'p@ss:w0rd';
  async function proxyServer() {
    const seen: string[] = [];
    const server = http.createServer();
    server.on('connect', (q, client) => {
      client.on('error', () => {});
      seen.push(q.url!);
      if (q.headers['proxy-authorization'] !== `Basic ${Buffer.from(`client:${PASSWORD}`).toString('base64')}`) { client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return; }
      const target = require('net').connect(Number(q.url!.split(':')[1]), '127.0.0.1', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); target.pipe(client); client.pipe(target); });
      target.on('error', () => client.destroy());
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    return { port, seen, close: () => { server.close(); server.closeAllConnections(); } };
  }

  test('every request goes through it; the browser never learns address or login', async () => {
    const proxy = await proxyServer();
    try {
      const s = await site(PRODUCT);
      const run = (password: string) => {
        const url = `http://client:${encodeURIComponent(password)}@127.0.0.1:${proxy.port}`;
        return own({ CRAWL_PROXY_PLATFORMS: 'amazon', CRAWL_PROXY_URL: url, CRAWL_PROXY_ID: 'gate' }, { proxies: fixedProxySource(parseProxyUrl(url, 'gate'), 3) });
      };
      const b = run(PASSWORD);
      const res = await b.get(`${s.url}/p/1`, { wait: { selector: '#name' } });
      assert.deepEqual([res.proxyId, res.tally?.requests, s.hits.length], ['gate', 3, 3]);
      assert.ok(proxy.seen.length >= 1);
      assert.ok(!/p@ss|p%40ss|client:|127\.0\.0\.1:\d+@/.test(JSON.stringify(b.launches) + b.lines.join()));
      const wrong = run('wrong');
      const e = await fails(wrong.get(`${s.url}/p/1`), 'proxy');
      assert.deepEqual([e.retryable, s.hits.length], [false, 3], 'never sent directly instead');
      assert.ok(!e.message.includes('wrong'));
    } finally { proxy.close(); }
  });

  test('a platform that needs a proxy without one fails', async () => {
    const s = await site(PRODUCT);
    await fails(own({ CRAWL_PROXY_PLATFORMS: 'amazon', CRAWL_PROXY_URL: 'http://127.0.0.1:9' }).get(`${s.url}/p/1`), 'config');
    assert.equal(s.hits.length, 0);
  });
});
