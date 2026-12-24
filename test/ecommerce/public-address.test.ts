/// <reference types="node" />
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { assertPublicUrl, isPublicAddress, publicLookup } from '../../src/utils/public-address';
import { isTransientDownloadError, uploadImageFromUrl } from '../../src/utils/s3.util';

const lookup = (found: { address: string; family: number }[], options: any = {}) => new Promise<any>((resolve, reject) => {
  publicLookup('img.example', options, (err, address, family) => (err ? reject(err) : resolve(options.all ? address : { address, family })),
    ((_h: string, _o: any, cb: any) => cb(null, found)) as any);
});

describe('image downloads stay on the public internet', () => {
  test('addresses', () => {
    for (const ok of ['8.8.8.8', '104.16.1.1', '172.15.0.1', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPublicAddress(ok), true, ok);
    for (const no of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::',
      'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', 'name']) assert.equal(isPublicAddress(no), false, no);
  });

  test('URLs', () => {
    for (const ok of ['https://f.nooncdn.com/p/x.jpg?width=800', 'http://m.media-amazon.com/images/I/1.jpg', 'https://8.8.8.8/x.png']) assertPublicUrl(ok);
    for (const no of ['http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd', 'ftp://x.example/a.jpg', 'not a url']) assert.throws(() => assertPublicUrl(no), /non-public/, no);
  });

  test('names: private answers are dropped, in both forms Node asks for', async () => {
    const mixed = [{ address: '10.0.0.1', family: 4 }, { address: '8.8.8.8', family: 4 }];
    assert.deepEqual(await lookup(mixed), { address: '8.8.8.8', family: 4 });
    assert.deepEqual(await lookup(mixed, { all: true }), [{ address: '8.8.8.8', family: 4 }]);
    await assert.rejects(lookup([{ address: '127.0.0.1', family: 4 }]), /non-public/);
    await assert.rejects(lookup([{ address: '::1', family: 6 }], { all: true }), /non-public/);
  });

  describe('against a server on this machine', () => {
    let server: http.Server; let port: number; let hits = 0;
    before(async () => {
      server = http.createServer((_q, r) => { hits++; r.setHeader('Content-Type', 'image/png'); r.end('x'); });
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
      port = (server.address() as AddressInfo).port;
    });
    after(() => { server.close(); });

    test('neither its address nor its name is reached, and it is not tried again', async () => {
      for (const host of ['127.0.0.1', 'localhost']) {
        const started = Date.now();
        await assert.rejects(uploadImageFromUrl(`http://${host}:${port}/a.png`), (e: any) => /non-public/.test(e.message) && !isTransientDownloadError(e));
        assert.ok(Date.now() - started < 390, 'a refused address must not be retried');
      }
      assert.equal(hits, 0);
    });
  });
});
