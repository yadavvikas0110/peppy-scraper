/// <reference types="node" />
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';
import { requireScraperApiKey, isAuthorizedUpgrade } from '../../src/utils/api-key';

function run(headers: Record<string, string>) {
  let status = 200;
  let nextCalled = false;
  const req: any = { header: (n: string) => headers[n.toLowerCase()] };
  const res: any = { status(s: number) { status = s; return this; }, json() { return this; } };
  requireScraperApiKey(req, res, () => { nextCalled = true; });
  return { status, nextCalled };
}

const upgrade = (url: string, headers: Record<string, string> = {}) =>
  ({ url, headers } as unknown as http.IncomingMessage);

describe('scraper API key', () => {
  afterEach(() => { delete process.env.SCRAPER_API_KEY; delete process.env.SCRAPER_ALLOW_NO_KEY; });

  test('closed when SCRAPER_API_KEY is unset', () => {
    for (const value of [undefined, '', '1', 'false']) {
      if (value !== undefined) process.env.SCRAPER_ALLOW_NO_KEY = value;
      assert.deepEqual(run({ 'x-api-key': '' }), { status: 503, nextCalled: false });
      assert.equal(isAuthorizedUpgrade(upgrade('/ws/logs?key=')), false);
    }
  });

  test('open without a key only when that is asked for, and never once a key is set', () => {
    process.env.SCRAPER_ALLOW_NO_KEY = 'true';
    assert.deepEqual(run({}), { status: 200, nextCalled: true });
    assert.equal(isAuthorizedUpgrade(upgrade('/ws/logs')), true);
    process.env.SCRAPER_API_KEY = 'secret';
    assert.deepEqual(run({}), { status: 401, nextCalled: false });
    assert.equal(isAuthorizedUpgrade(upgrade('/ws/logs')), false);
  });

  test('rejects missing or wrong keys when set', () => {
    process.env.SCRAPER_API_KEY = 'secret';
    assert.deepEqual(run({}), { status: 401, nextCalled: false });
    assert.deepEqual(run({ 'x-api-key': 'nope' }), { status: 401, nextCalled: false });
    assert.deepEqual(run({ 'x-api-key': 'secret' }), { status: 200, nextCalled: true });
  });

  test('WebSocket accepts the key as header or ?key=', () => {
    process.env.SCRAPER_API_KEY = 'secret';
    assert.equal(isAuthorizedUpgrade(upgrade('/ws/logs')), false);
    assert.equal(isAuthorizedUpgrade(upgrade('/ws/logs?key=secret')), true);
    assert.equal(isAuthorizedUpgrade(upgrade('/ws/logs', { 'x-api-key': 'secret' })), true);
  });
});
