import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { alertSettings, alertsEnabled, evaluateHealth, planMessages, type PlatformHealth } from '../../src/observability/scrape-alerts';

const s = { ...alertSettings({}), slackWebhookUrl: undefined };
const h = (over: Partial<PlatformHealth>): PlatformHealth => ({ area: 'grocery', platform: 'noon-minutes', runs: 4, attempts: 100, ok: 95, blocked: 0, yieldPerRun: 1000, baselineYield: 1000, ...over });
const NOW = new Date('2026-12-23T12:00:00Z');

describe('platform health alerts', () => {
  test('a healthy platform raises nothing', () => {
    assert.deepEqual(evaluateHealth([h({})], s), []);
  });
  test('block rate, parse success and yield each alert on their own', () => {
    assert.deepEqual(evaluateHealth([h({ blocked: 30, ok: 65 })], s).map(a => a.kind), ['block_rate']);
    assert.deepEqual(evaluateHealth([h({ ok: 50 })], s).map(a => a.kind), ['parse_success']);
    assert.deepEqual(evaluateHealth([h({ yieldPerRun: 300 })], s).map(a => a.kind), ['yield']);
  });
  test('too little data gives no verdict; a platform without a baseline has no yield alert', () => {
    assert.deepEqual(evaluateHealth([h({ attempts: 5, ok: 0 })], s), []);
    assert.deepEqual(evaluateHealth([h({ yieldPerRun: 1, baselineYield: undefined })], s), []);
  });
  test('an open alert is not re-sent before the repeat time; a cleared one sends a recovery', () => {
    const [a] = evaluateHealth([h({ ok: 50 })], s);
    const open = [{ _id: a.key, open: true, sentAt: new Date(NOW.getTime() - 3600_000), text: a.text }];
    assert.equal(planMessages([a], open, NOW, s).fire.length, 0);
    const old = [{ ...open[0], sentAt: new Date(NOW.getTime() - 13 * 3600_000) }];
    assert.equal(planMessages([a], old, NOW, s).fire.length, 1);
    assert.deepEqual(planMessages([], open, NOW, s).recovered.map(r => r._id), [a.key]);
    assert.equal(planMessages([a], [], NOW, s).fire.length, 1);
  });
  test('thresholds come from env', () => {
    const t = alertSettings({ ALERT_MAX_BLOCK_RATE: '0.05', ALERT_WINDOW_HOURS: '2' });
    assert.equal(t.maxBlockRate, 0.05);
    assert.equal(t.windowHours, 2);
  });
});

describe('alerting flag', () => {
  test('off unless SCRAPE_ALERTS_ENABLED is set', () => {
    assert.equal(alertsEnabled({} as any), false);
    assert.equal(alertsEnabled({ SCRAPE_ALERTS_ENABLED: '0' } as any), false);
    assert.equal(alertsEnabled({ SCRAPE_ALERTS_ENABLED: '1' } as any), true);
    assert.equal(alertsEnabled({ SCRAPE_ALERTS_ENABLED: 'true' } as any), true);
  });
});
