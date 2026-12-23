import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { assignTiers, refreshOffers, refreshSettings, runRefreshPass, tierSettings, type RefreshDeps } from '../../src/shopping/popular-refresh';

const s = { ...tierSettings({}), tier1Size: 2, tier2Size: 2 };

describe('popularity tiers', () => {
  test('ranks by score into tier 1 and 2, drops zero scores, stable on ties', () => {
    const t = assignTiers([{ id: 'b', score: 5 }, { id: 'a', score: 5 }, { id: 'c', score: 9 }, { id: 'd', score: 1 }, { id: 'e', score: 0.5 }, { id: 'z', score: 0 }], s);
    assert.deepEqual(t.map(x => [x._id, x.tier]), [['c', 1], ['a', 1], ['b', 2], ['d', 2]]);
    assert.equal(t[0].intervalHours, 6);
    assert.equal(t[2].intervalHours, 24);
  });
  test('refresh is off by default and only reads scrapable offers', () => {
    assert.equal(refreshSettings({}).dailyCredits, 0);
    const offers = refreshOffers({ retailers: [{ retailerId: 'amazon', productUrl: 'https://amazon.ae/dp/1' }, { retailerId: 'some-shop', productUrl: 'https://x' }, { retailerId: 'noon' }] });
    assert.deepEqual(offers.map(o => o.site), ['amazon']);
  });
});

function fakeDeps(entries: any[], opts: { creditsPerPage?: number } = {}) {
  let credits = 0;
  let daily = 0;
  const products = new Map(entries.map(e => [e._id, { _id: new ObjectId(e._id), name: 'P', category: 'Electronics', retailers: [{ retailerId: 'amazon', productUrl: `https://amazon.ae/dp/${e._id}` }] }]));
  const pushed: any[] = [];
  const deps: RefreshDeps = {
    popular: {
      find: (f: any) => ({ toArray: async () => entries.filter(e => e.nextRefreshAt <= f.nextRefreshAt.$lte).sort((a, b) => a.tier - b.tier).slice(0, 4) }),
      updateOne: async (f: any, u: any) => {
        const e = entries.find(x => x._id === f._id && (!('nextRefreshAt' in f) || x.nextRefreshAt === f.nextRefreshAt));
        if (!e) return { matchedCount: 0 };
        Object.assign(e, u.$set);
        return { matchedCount: 1 };
      },
    },
    products: { findOne: async (f: any) => products.get(String(f._id)) ?? null },
    scrapeProduct: async () => { credits += opts.creditsPerPage ?? 1; return { productName: 'P', price: 10, currency: 'AED', inStock: true } as any; },
    rehost: async () => {},
    push: async b => { pushed.push(...b); return { updated: 1, errors: [] }; },
    creditsUsed: () => credits,
    daily: { spent: async () => daily, add: async (_d, inc) => { daily += inc.credits ?? 0; } },
    accountCredits: async () => null,
    now: () => new Date('2026-12-23T12:00:00Z'),
    shouldStop: () => false,
    log: { log() {}, warn() {} },
  };
  return { deps, pushed, spent: () => daily };
}

describe('popular refresh pass', () => {
  const due = (n: number, tier = 1) => Array.from({ length: n }, () => ({ _id: String(new ObjectId()), tier, intervalHours: 6, nextRefreshAt: new Date('2026-12-23T00:00:00Z') }));

  test('does nothing while the daily cap is 0', async () => {
    const f = fakeDeps(due(3));
    const r = await runRefreshPass(f.deps, { ...refreshSettings({}), dailyCredits: 0 });
    assert.equal(r.end, 'off');
    assert.equal(f.pushed.length, 0);
  });

  test('refreshes due products once and schedules the next refresh by tier', async () => {
    const entries = due(3);
    const f = fakeDeps(entries);
    const r = await runRefreshPass(f.deps, { ...refreshSettings({}), dailyCredits: 1000, concurrency: 2 });
    assert.equal(r.refreshed, 3);
    assert.equal(r.end, 'nothing_due');
    assert.ok(entries.every(e => e.nextRefreshAt.getTime() === new Date('2026-12-23T18:00:00Z').getTime()));
  });

  test('stops at the daily credit cap', async () => {
    const f = fakeDeps(due(10), { creditsPerPage: 10 });
    const r = await runRefreshPass(f.deps, { ...refreshSettings({}), dailyCredits: 25, concurrency: 1 });
    assert.equal(r.end, 'daily_cap');
    assert.equal(r.refreshed, 3);
  });
});
