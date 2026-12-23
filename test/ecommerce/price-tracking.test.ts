import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { toMongoProduct, writeProducts, type ProductsCollection } from '../../src/cron/push-pipeline';
import { createPriceHistorySink, priceObservations, priceHistorySettings, type PriceObservation } from '../../src/services/price-history';
import { createPriceGuard, guardOffers, priceGuardSettings, suspectReason, type PriceSuspect } from '../../src/services/price-guard';
import type { BundledProduct, RetailerOffer } from '../../src/parsers/types';

const T0 = new Date('2026-12-20T10:00:00.000Z');
const hours = (h: number) => new Date(T0.getTime() + h * 3600_000);

function offer(retailerId: string, price: number, seen: Date, extra: Partial<RetailerOffer> = {}): RetailerOffer {
  return { retailerId, retailerName: retailerId, price, currency: 'AED', inStock: true, productUrl: `https://${retailerId}.test/p`, imageUrl: null,
    ratings: null, reviewCount: null, observedAt: seen.toISOString(), ...extra };
}
function bundle(retailers: RetailerOffer[]): BundledProduct {
  return { name: 'Phone X', description: null, category: 'q', broadCategory: 'Electronics', subCategory: 'Smartphones', tags: ['smartphone'],
    images: ['https://img.test/1.jpg'], lowestPrice: null, highestPrice: null, rating: null, reviewCount: null, retailerCount: retailers.length, retailers };
}

class FakeCollection implements ProductsCollection {
  docs: any[] = [];
  private n = 1;
  find() { return { toArray: async () => structuredClone(this.docs) }; }
  async insertMany(docs: any[]) { for (const d of docs) { d._id ??= `id${this.n++}`; this.docs.push(structuredClone(d)); } return { insertedCount: docs.length }; }
  async updateOne(filter: any, update: any) {
    const doc = this.docs.find(d => d._id === filter._id);
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(doc, structuredClone(update.$set));
    return { matchedCount: 1, modifiedCount: 1 };
  }
}

const memoryHistory = () => { const points: PriceObservation[] = []; return { points, sink: { record: async (p: PriceObservation[]) => { points.push(...p); } } }; };
const holdGuard = (reported: PriceSuspect[] = []) => {
  const g = createPriceGuard(null, { ...priceGuardSettings({ PRICE_GUARD_MODE: 'hold' }), confirmMs: 6 * 3600_000 }, { log: { warn() {} } });
  return { ...g, report: async (s: PriceSuspect[]) => { reported.push(...s); } };
};
const write = (col: FakeCollection, offers: RetailerOffer[], now: Date, opts: any) => writeProducts(col, [toMongoProduct(bundle(offers))!], now, { lastSeenRefreshMs: 0, ...opts });

describe('price history', () => {
  test('is off by default; points only for new offers and real changes', () => {
    assert.equal(priceHistorySettings({}).enabled, false);
    const before = [{ retailerId: 'amazon', price: 100, inStock: true }, { retailerId: 'noon', price: 90, inStock: true }];
    const after = [{ retailerId: 'amazon', price: 100, inStock: true }, { retailerId: 'noon', price: 85, originalPrice: 90, inStock: true }, { retailerId: 'carrefour', price: 99 }];
    const pts = priceObservations('p1', before, after, 'products_clean', T0);
    assert.deepEqual(pts.map(p => [p.meta.r, p.price, p.originalPrice]), [['noon', 85, 90], ['carrefour', 99, undefined]]);
    assert.deepEqual(priceObservations(null, [], after, 'x', T0), []);
  });

  test('writeProducts records the first price and later changes, not unchanged sightings', async () => {
    const col = new FakeCollection();
    const h = memoryHistory();
    await write(col, [offer('amazon', 100, hours(0))], hours(0), { priceHistory: h.sink, priceGuard: null });
    await write(col, [offer('amazon', 100, hours(1))], hours(1), { priceHistory: h.sink, priceGuard: null });
    await write(col, [offer('amazon', 95, hours(2))], hours(2), { priceHistory: h.sink, priceGuard: null });
    assert.deepEqual(h.points.map(p => p.price), [100, 95]);
    assert.equal(h.points[0].meta.p, col.docs[0]._id);
  });

  test('a database failure inside the real sink never breaks the write', async () => {
    const col = new FakeCollection();
    const broken: any = { listCollections: () => ({ toArray: async () => { throw new Error('db down'); } }) };
    const sink = createPriceHistorySink(broken, { enabled: true, retentionDays: 400 }, { warn() {} });
    const r = await write(col, [offer('amazon', 100, hours(0))], hours(0), { priceHistory: sink, priceGuard: null });
    assert.equal(r.inserted, 1);
    await write(col, [offer('amazon', 90, hours(1))], hours(1), { priceHistory: sink, priceGuard: null });
    assert.equal(col.docs[0].retailers[0].price, 90);
  });
});

describe('price check', () => {
  test('flags implausible moves only', () => {
    const s = priceGuardSettings({ PRICE_GUARD_MODE: 'log' });
    assert.equal(priceGuardSettings({}).mode, 'off');
    assert.equal(suspectReason(1000, 900, s), null);
    assert.equal(suspectReason(1000, 50, s), 'drop_95pct');
    assert.equal(suspectReason(10, 120, s), 'rise_12.0x');
    assert.equal(suspectReason(10, 0.1, s), 'below_min_price');
  });

  test('off mode and log mode never change what is written', async () => {
    const base = { _id: 'p', retailers: [{ retailerId: 'amazon', price: 1000 }] };
    const next = [{ retailerId: 'amazon', price: 50 }];
    assert.equal((await guardOffers(base, next, T0, priceGuardSettings({}))).retailers, null);
    const logged = await guardOffers(base, next, T0, priceGuardSettings({ PRICE_GUARD_MODE: 'log' }));
    assert.equal(logged.retailers, null);
    assert.equal(logged.suspects[0].action, 'logged');
  });

  test('hold keeps the stored price until the new one is seen again after the confirm time', async () => {
    const col = new FakeCollection();
    const reported: PriceSuspect[] = [];
    const guard = holdGuard(reported);
    const h = memoryHistory();
    await write(col, [offer('amazon', 1000, hours(0))], hours(0), { priceGuard: guard, priceHistory: h.sink });
    await write(col, [offer('amazon', 49, hours(1), { inStock: false })], hours(1), { priceGuard: guard, priceHistory: h.sink });
    let stored = col.docs[0].retailers[0];
    assert.equal(stored.price, 1000, 'price held');
    assert.equal(stored.inStock, false, 'stock still written');
    assert.equal(stored.pendingPrice.price, 49);
    assert.equal(col.docs[0].lowestPrice, null, 'derived pricing follows the written offers (out of stock)');
    await write(col, [offer('amazon', 49, hours(3))], hours(3), { priceGuard: guard, priceHistory: h.sink });
    assert.equal(col.docs[0].retailers[0].price, 1000, 'still held before the confirm time');
    await write(col, [offer('amazon', 49, hours(8))], hours(8), { priceGuard: guard, priceHistory: h.sink });
    stored = col.docs[0].retailers[0];
    assert.equal(stored.price, 49, 'accepted once confirmed');
    assert.equal(stored.pendingPrice, undefined);
    assert.deepEqual(reported.map(r => r.action), ['held', 'held', 'confirmed']);
    // the held price is not a point; the stock changes on the held offer are
    assert.deepEqual(h.points.map(p => [p.price, p.inStock]), [[1000, true], [1000, false], [1000, true], [49, true]]);
  });

  test('a misread that goes away clears the pending price; a sale ending is accepted at once', async () => {
    const col = new FakeCollection();
    const guard = holdGuard();
    await write(col, [offer('amazon', 1000, hours(0))], hours(0), { priceGuard: guard, priceHistory: null });
    await write(col, [offer('amazon', 10, hours(1))], hours(1), { priceGuard: guard, priceHistory: null });
    await write(col, [offer('amazon', 1000, hours(2))], hours(2), { priceGuard: guard, priceHistory: null });
    assert.equal(col.docs[0].retailers[0].pendingPrice, undefined);

    const sale = await guardOffers({ _id: 'p', retailers: [{ retailerId: 'noon', price: 20, originalPrice: 100 }] }, [{ retailerId: 'noon', price: 100 }], T0,
      priceGuardSettings({ PRICE_GUARD_MODE: 'hold' }));
    assert.equal(sale.suspects.length, 0);
  });

  test('a price close to the history median is accepted', async () => {
    const out = await guardOffers({ _id: 'p', retailers: [{ retailerId: 'amazon', price: 1000 }] }, [{ retailerId: 'amazon', price: 200 }], T0,
      priceGuardSettings({ PRICE_GUARD_MODE: 'hold' }), async () => 210);
    assert.equal(out.suspects.length, 0);
    assert.equal(out.retailers, null);
  });
});
