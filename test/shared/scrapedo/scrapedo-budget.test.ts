import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateShares,
  BudgetStore,
  createSharedBudget,
  getSharedScrapeDoBudget,
  ResizableLimiter,
  scrapeDoTotalConcurrency,
} from '../../../src/shared/scrapedo/scrapedo.budget';

const quiet = { log() {}, warn() {} };

function memoryStore() {
  const docs = new Map<string, { _id: string; demand: number; at: Date }>();
  let closed = 0;
  const store: BudgetStore = {
    async report(id, demand, running, at) { docs.set(id, { _id: id, demand, running, at } as any); },
    async readActive(since) { return [...docs.values()].filter(d => d.at >= since); },
    async remove(id) { docs.delete(id); },
    async close() { closed++; },
  };
  return { store, docs, closed: () => closed };
}

/** Starts `n` calls that stay open until released */
function hold(budget: { wrap<T>(fn: () => Promise<T>): Promise<T> }, n: number) {
  const releases: Array<() => void> = [];
  let started = 0;
  const done = Array.from({ length: n }, () => budget.wrap(() => { started++; return new Promise<void>(r => releases.push(r)); }));
  return {
    started: () => started,
    running: () => releases.length,
    /** Finish the calls running now (queued ones then start) */
    finishRunning: () => releases.splice(0).forEach(r => r()),
    release: async () => { while (releases.length) { releases.splice(0).forEach(r => r()); await tick(); } return Promise.all(done); },
  };
}
const tick = () => new Promise(r => setImmediate(r));

describe('Scrape.do shared concurrency budget', () => {
  test('SCRAPE_DO_TOTAL_CONCURRENCY: off when unset, capped at the plan\'s 200', () => {
    assert.equal(scrapeDoTotalConcurrency({}), 0);
    assert.equal(scrapeDoTotalConcurrency({ SCRAPE_DO_TOTAL_CONCURRENCY: '190' }), 190);
    assert.equal(scrapeDoTotalConcurrency({ SCRAPE_DO_TOTAL_CONCURRENCY: '500' }), 200);
    assert.equal(scrapeDoTotalConcurrency({ SCRAPE_DO_TOTAL_CONCURRENCY: 'x' }), 0);
  });

  test('a lone busy process gets the whole budget', () => {
    assert.deepEqual(allocateShares(190, { shop: 5000 }), { shop: 190 });
  });

  test('slots a process does not need go to the busy ones', () => {
    const s = allocateShares(190, { shop: 5000, grocery: 120, dining: 20 });
    assert.equal(s.dining, 20);
    assert.equal(s.grocery, 85);
    assert.equal(s.shop, 85);
    assert.equal(s.shop + s.grocery + s.dining, 190);
  });

  test('busy processes split evenly and never exceed the total', () => {
    const s = allocateShares(190, { a: 1000, b: 1000, c: 1000 });
    assert.ok(s.a + s.b + s.c <= 190);
    assert.ok(Math.max(s.a, s.b, s.c) - Math.min(s.a, s.b, s.c) <= 1);
  });

  test('resizable limiter starts waiting calls when it grows', async () => {
    const lim = new ResizableLimiter(2);
    const h = hold(lim, 5);
    await tick();
    assert.equal(h.started(), 2);
    assert.equal(lim.waiting, 3);
    lim.setCapacity(5);
    await tick();
    assert.equal(h.started(), 5);
    await h.release();
    assert.equal(lim.running, 0);
  });

  test('two processes share the budget by demand without ever exceeding it', async () => {
    let t = 1_000_000;
    const now = () => t;
    const { store } = memoryStore();
    const shop = createSharedBudget({ total: 190, store, id: 'shop', now, logger: quiet, autoStart: false });
    const groc = createSharedBudget({ total: 190, store, id: 'grocery', now, logger: quiet, autoStart: false });
    const inFlight = () => hs.running() + hg.running();

    // Shopping alone: takes all 190
    const hs = hold(shop, 1000);
    await tick(); await shop.sync(); await tick();
    assert.equal(shop.size, 190);
    assert.equal(hs.running(), 190);

    // Grocery joins while shopping's 190 are in flight: it waits for free slots instead of going over 200
    const hg = hold(groc, 40);
    await tick(); await groc.sync(); await tick();
    assert.equal(groc.size, 1);
    assert.ok(inFlight() <= 191);
    await shop.sync(); await tick();
    assert.equal(shop.size, 150, 'shopping shrinks to its share');

    // As shopping's running requests finish, it refills only to 150 and grocery grows into the freed slots
    hs.finishRunning(); await tick();
    assert.equal(hs.running(), 150);
    await shop.sync(); await groc.sync(); await tick();
    assert.equal(groc.size, 40);
    assert.equal(inFlight(), 190, 'all 190 slots in use, none over');

    // Grocery finishes and goes quiet: its heartbeat goes stale and shopping takes the whole budget again
    await hg.release();
    t += 15_000;
    await shop.sync();
    assert.equal(shop.size, 190);
    await hs.release();
  });

  test('an idle process leaves the budget and closes its connection', async () => {
    let t = 0;
    const m = memoryStore();
    const b = createSharedBudget({ total: 190, store: m.store, id: 'p', now: () => t, logger: quiet, autoStart: false });
    await b.wrap(async () => {});
    await b.sync();
    assert.ok(m.docs.has('p'));
    t += 25_000;
    await b.sync();
    assert.equal(m.docs.has('p'), false);
    assert.equal(m.closed(), 1);
  });

  test('a failing database keeps the current size', async () => {
    const store: BudgetStore = {
      report: async () => { throw new Error('down'); }, readActive: async () => { throw new Error('down'); }, remove: async () => {}, close: async () => {},
    };
    const b = createSharedBudget({ total: 190, store, id: 'p', logger: quiet, autoStart: false });
    const before = b.size;
    const h = hold(b, 3);
    await b.sync();
    assert.equal(b.size, before);
    await h.release();
  });

  test('off without SCRAPE_DO_TOTAL_CONCURRENCY or a database: requests pass straight through', async () => {
    const b = getSharedScrapeDoBudget({ SCRAPE_DO_TOTAL_CONCURRENCY: '190' });
    assert.equal(b.enabled, false);
    assert.equal(await b.wrap(async () => 7), 7);
  });
});
