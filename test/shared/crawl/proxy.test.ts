/// <reference types="node" />
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';
import * as net from 'net';
import { inspect } from 'util';
import { CrawlError } from '../../../src/shared/crawl/crawl.errors';
import { formatCrawlEvent } from '../../../src/shared/crawl/crawl.metrics';
import { fixedProxySource, parseProxyUrl, ProxyOutcome, ProxySource } from '../../../src/shared/crawl/crawl.proxy';
import { internal, localServer, PAGE } from './helpers';

const USER = 'client-77';
const PASSWORD = 'p@ss:w0rd';
const LOGIN = `${encodeURIComponent(USER)}:${encodeURIComponent(PASSWORD)}`;
const ON = { CRAWL_PROXY_PLATFORMS: 'amazon', CRAWL_PROXY_URL: 'http://unused:1', CRAWL_HTTP_MAX_RETRIES: '0' };

/** A local HTTP CONNECT proxy that checks the login. */
async function connectProxy() {
  const seen: string[] = [];
  const server = http.createServer((_q, r) => { r.writeHead(400); r.end(); });
  server.on('connect', (req, client: net.Socket) => {
    client.on('error', () => {});
    seen.push(req.url!);
    if (req.headers['proxy-authorization'] !== `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      return;
    }
    const [host, port] = req.url!.split(':');
    const target = net.connect(Number(port), host, () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); target.pipe(client); client.pipe(target); });
    target.on('error', () => client.destroy());
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as net.AddressInfo).port, seen, close: () => server.close() };
}

/** A minimal local SOCKS5 proxy with user/password login. */
async function socksProxy() {
  const seen: string[] = [];
  const server = net.createServer(c => {
    c.on('error', () => {});
    c.once('data', () => {
      c.write(Buffer.from([5, 2]));
      c.once('data', (auth: Buffer) => {
        const u = auth.subarray(2, 2 + auth[1]).toString();
        const p = auth.subarray(3 + auth[1]).toString();
        const good = u === USER && p === PASSWORD;
        c.write(Buffer.from([1, good ? 0 : 1]));
        if (!good) { c.end(); return; }
        c.once('data', (req: Buffer) => {
          const port = req.readUInt16BE(req.length - 2);
          seen.push(String(port));
          const target = net.connect(port, '127.0.0.1', () => { c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])); target.pipe(c); c.pipe(target); });
          target.on('error', () => c.destroy());
        });
      });
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as net.AddressInfo).port, seen, close: () => server.close() };
}

const noSecrets = (text: string) => {
  for (const s of [PASSWORD, encodeURIComponent(PASSWORD), USER, Buffer.from(`${USER}:${PASSWORD}`).toString('base64')]) assert.ok(!text.includes(s), `leaks ${s}: ${text}`);
};

describe('proxy settings', () => {
  test('parses protocol, host, port and login; printing the endpoint never shows the login', () => {
    const p = parseProxyUrl(`http://${LOGIN}@gate.example:8000`, 'gate');
    assert.deepEqual(p.credentials, { username: USER, password: PASSWORD });
    assert.equal(p.url, 'http://gate.example:8000');
    for (const text of [inspect(p, { depth: 9, showHidden: true }), JSON.stringify(p), String(p), p.url]) noSecrets(text);
    assert.equal(parseProxyUrl('socks5://h', 'x').port, 1080);
  });

  test('errors about a bad proxy URL do not repeat it', () => {
    for (const raw of [`ftp://${LOGIN}@h:1`, `http://${LOGIN}@h:99999999`, `${LOGIN}@h`, `http://${USER}:%zz${PASSWORD.replace('@', '%40')}@h:1`]) {
      assert.throws(() => parseProxyUrl(raw, 'gate'), (e: unknown) => { noSecrets(inspect(e)); return e instanceof CrawlError && e.category === 'config'; });
    }
  });

  test('the fixed source limits connections and refuses session or country wishes it cannot honour', async () => {
    const source = fixedProxySource(parseProxyUrl('http://h:1', 'gate'), 1);
    const first = await source.acquire({ platform: 'amazon' });
    let second = false;
    const waiting = source.acquire({ platform: 'amazon' }).then(l => { second = true; return l; });
    await new Promise(r => setImmediate(r));
    assert.equal(second, false);
    first.release('ok');
    (await waiting).release('ok');
    await assert.rejects(source.acquire({ platform: 'amazon', country: 'ae' }), /no session or country/);
  });
});

describe('fetching through a proxy', () => {
  for (const [protocol, start] of [['http', connectProxy], ['socks5', socksProxy]] as const) {
    test(`${protocol}: only the chosen platform uses it, with its login, and only its id is reported`, async () => {
      const site = await localServer((_q, r) => r.end(PAGE));
      const proxy = await start();
      try {
        const { provider } = internal(ON, fixedProxySource(parseProxyUrl(`${protocol}://${LOGIN}@127.0.0.1:${proxy.port}`, 'gate-1'), 5));
        const res = await provider.fetch({ platform: 'amazon', url: site.url });
        assert.equal(res.body, PAGE);
        assert.equal(res.proxyId, 'gate-1');
        assert.equal(proxy.seen.length, 1);
        assert.equal(site.hits[0].headers['proxy-authorization'], undefined);
        assert.equal((await provider.fetch({ platform: 'noon', url: site.url })).proxyId, undefined);
        assert.equal(proxy.seen.length, 1);
        noSecrets(JSON.stringify(res));
      } finally { proxy.close(); await site.close(); }
    });

    test(`${protocol}: a refused login is a permanent proxy error without credentials, and the site is never contacted`, async () => {
      const site = await localServer((_q, r) => r.end(PAGE));
      const proxy = await start();
      const outcomes: ProxyOutcome[] = [];
      try {
        const fixed = fixedProxySource(parseProxyUrl(`${protocol}://${encodeURIComponent(USER)}:wrong-secret@127.0.0.1:${proxy.port}`, 'gate-1'), 5);
        const source: ProxySource = { async acquire(w) { const l = await fixed.acquire(w); return { ...l, release: o => { outcomes.push(o); l.release(o); } }; } };
        const { provider } = internal({ ...ON, CRAWL_HTTP_MAX_RETRIES: '2' }, source);
        await assert.rejects(provider.fetch({ platform: 'amazon', url: site.url }), (e: unknown) => {
          assert.ok(e instanceof CrawlError);
          assert.equal(e.category, 'proxy');
          assert.equal(e.retryable, false);
          assert.equal(e.proxyId, 'gate-1');
          assert.ok(!inspect(e).includes('wrong-secret'));
          noSecrets(inspect(e));
          return true;
        });
        assert.deepEqual(outcomes, ['proxy']);
        assert.equal(site.hits.length, 0);
      } finally { proxy.close(); await site.close(); }
    });
  }

  test('a dead proxy is a temporary proxy error; there is no silent direct request', async () => {
    const site = await localServer((_q, r) => r.end(PAGE));
    const proxy = await connectProxy();
    proxy.close();
    try {
      const { provider } = internal(ON, fixedProxySource(parseProxyUrl(`http://127.0.0.1:${proxy.port}`, 'gate-1'), 5));
      await assert.rejects(provider.fetch({ platform: 'amazon', url: site.url }), (e: unknown) => e instanceof CrawlError && e.category === 'proxy' && e.retryable);
      await assert.rejects(internal(ON).provider.fetch({ platform: 'amazon', url: site.url }), /needs a proxy but none is configured/);
      assert.equal(site.hits.length, 0);
    } finally { await site.close(); }
  });

  test('log lines carry the proxy id only', () => {
    const line = formatCrawlEvent({ platform: 'amazon', provider: 'internal-http', host: 'www.amazon.ae', ok: false, isFallback: false, durationMs: 12, retries: 1, status: 429, error: 'rate_limited', proxyId: 'gate-1', budget: { used: 3, limit: 100 } });
    assert.equal(line, '[crawl] platform=amazon provider=internal-http host=www.amazon.ae result=fail status=429 ms=12 retries=1 error=rate_limited proxy=gate-1 budget=3/100');
  });
});
