import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { areaComplete, areasForPass, discoverArea, loadAreas, markListed, parseAreas, recentlyListedAreas, runArea, runAreas, type DiningArea, type ListingSource } from '../../src/dining/bulk/dining-auto';
import { parseDiningAutoArgs } from '../../src/dining/bulk/dining-auto.cli';
import { diningArgsFor, parseDiningAutoOptions } from '../../src/dining/bulk/dining-auto.control';
import { selectForBatch } from '../../src/dining/bulk/bulk.select';

// Minimal in-memory stand-in for the two collections runArea touches (queue + restaurants).
function matches(doc: any, filter: any): boolean {
  return Object.entries(filter).every(([k, v]: [string, any]) => {
    if (k === '$or') return (v as any[]).some(f => matches(doc, f));
    if (v && typeof v === 'object' && '$in' in v) return v.$in.includes(doc[k]);
    if (v && typeof v === 'object' && '$nin' in v) return !v.$nin.includes(doc[k]);
    if (v && typeof v === 'object' && '$ne' in v) return doc[k] !== v.$ne;
    return doc[k] === v;
  });
}
function fakeCollection(docs: any[] = []) {
  return {
    docs,
    find(filter: any) { return { toArray: async () => docs.filter(d => matches(d, filter)) }; },
    async updateOne(filter: any, update: any, opts: any = {}) {
      let d = docs.find(x => matches(x, filter));
      let upserted = 0;
      if (!d && opts.upsert) { d = { _id: `id${docs.length + 1}`, ...filter, ...(update.$setOnInsert ?? {}) }; docs.push(d); upserted = 1; }
      if (d) Object.assign(d, update.$set ?? {});
      return { upsertedCount: upserted, modifiedCount: d ? 1 : 0, matchedCount: d ? 1 : 0 };
    },
    async bulkWrite(ops: any[]) {
      let upsertedCount = 0;
      for (const { updateOne: o } of ops) upsertedCount += (await this.updateOne(o.filter, o.update, { upsert: o.upsert })).upsertedCount;
      return { upsertedCount };
    },
    async updateMany(filter: any, update: any) {
      const hit = docs.filter(x => matches(x, filter));
      for (const d of hit) Object.assign(d, update.$set ?? {});
      return { modifiedCount: hit.length };
    },
  };
}

const area: DiningArea = {
  key: 'business-bay', name: 'Business Bay',
  listings: { deliveroo: { url: 'https://d.example/list' }, talabat: { url: 'https://t.example/list', pages: 3 } },
};

function sources(pagesByPlatform: Record<string, string[][]>): Partial<Record<string, ListingSource>> {
  const mk = (platform: any): ListingSource => ({
    platform,
    fetchOptions: () => ({}),
    pageUrl: (base, p) => `${base}?page=${p}`,
    parse: (html, url) => {
      const names: string[] = JSON.parse(html);
      return { candidates: names.map(n => ({ platform, platformRestaurantId: `${platform}-${n}`, name: n, url: `https://${platform}/${n}`, sourceUrl: url, ratingCount: 10 })), excluded: [] };
    },
  });
  return Object.fromEntries(Object.keys(pagesByPlatform).map(p => [p, mk(p)]));
}

function harness(pages: Record<string, string[][]>, known: any[] = []) {
  const queue = fakeCollection();
  const restaurants = fakeCollection(known);
  const fetched: string[] = [];
  const calls: string[] = [];
  const deps = {
    db: { collection: () => restaurants } as any,
    queue: queue as any,
    sources: sources(pages) as any,
    shouldStop: () => false,
    logger: { log: () => {}, warn: () => {} },
    fetchHtml: async (url: string) => {
      fetched.push(url);
      const platform = url.includes('d.example') ? 'deliveroo' : 'talabat';
      const p = Number(new URL(url).searchParams.get('page')) - 1;
      return { html: JSON.stringify(pages[platform]?.[p] ?? []) };
    },
    runImport: async (batch: string) => { calls.push(`run:${batch}`); return { imported: queue.docs.filter(d => d.status === 'queued').length, partial: 0, failed: 0, creditsUsed: 7 }; },
    link: async (batch: string) => { calls.push(`link:${batch}`); return { restaurants: 3, groupsWithTwoPlatforms: 1 }; },
  };
  return { deps, queue, fetched, calls };
}

describe('dining auto-import', () => {
  test('one area: discover every platform, import only new restaurants, then link', async () => {
    const h = harness(
      { deliveroo: [['kfc', 'barbar']], talabat: [['kfc', 'operation-falafel'], ['zaatar'], []] },
      [{ platform: 'talabat', platformRestaurantId: 'talabat-zaatar' }], // already imported
    );
    const r = await runArea(area, h.deps as any, { batchId: 'auto-x', perPlatform: 10 });
    assert.deepEqual(r.discovered, { deliveroo: 2, talabat: 3 });
    assert.equal(h.fetched.filter(u => u.includes('t.example')).length, 3); // stopped at the empty page
    assert.equal(r.queued, 4);
    assert.equal(h.queue.docs.find(d => d.platformRestaurantId === 'talabat-zaatar').status, 'skipped');
    assert.deepEqual(h.calls, ['run:auto-x', 'link:auto-x']);
    assert.equal(r.imported, 4);
    assert.equal(r.groupsWithTwoPlatforms, 1);
  });

  test('nothing new → no import and no link', async () => {
    const h = harness({ deliveroo: [['kfc']] }, [{ platform: 'deliveroo', platformRestaurantId: 'deliveroo-kfc' }]);
    const r = await runArea({ ...area, listings: { deliveroo: { url: 'https://d.example/list' } } }, h.deps as any, { batchId: 'b', perPlatform: 10 });
    assert.equal(r.queued, 0);
    assert.deepEqual(h.calls, []);
  });

  test('a platform without a listing parser is reported, the others still run', async () => {
    const h = harness({ deliveroo: [['kfc']] });
    const r = await runArea({ ...area, listings: { deliveroo: { url: 'https://d.example/list' }, keeta: { url: 'https://k.example' } } }, h.deps as any, { batchId: 'b', perPlatform: 10 });
    assert.ok(r.listingErrors.some(e => /keeta: no listing parser/.test(e)));
    assert.equal(r.queued, 1);
  });

  test('a stop request after discovery imports nothing', async () => {
    const h = harness({ deliveroo: [['kfc']] });
    let n = 0;
    h.deps.shouldStop = () => ++n > 1;
    const r = await runArea({ ...area, listings: { deliveroo: { url: 'https://d.example/list' } } }, h.deps as any, { batchId: 'b', perPlatform: 10 });
    assert.equal(r.stopped, 'STOP_REQUESTED');
    assert.deepEqual(h.calls, []);
  });

  test('passes rotate through the areas and wrap around', () => {
    const areas = ['a', 'b', 'c', 'd'].map(k => ({ key: k, name: k, listings: { talabat: { url: 'https://x' } } })) as DiningArea[];
    areas[1].enabled = false;
    assert.deepEqual(areasForPass(areas, 0, 2).picked.map(a => a.key), ['a', 'c']);
    const second = areasForPass(areas, 2, 2);
    assert.deepEqual(second.picked.map(a => a.key), ['d', 'a']);
    assert.equal(second.nextCursor, 1);
    assert.deepEqual(areasForPass(areas, 5, 9, ['d']).picked.map(a => a.key), ['d']);
  });

  test('area config is validated; the shipped config is valid', () => {
    assert.throws(() => parseAreas({ areas: [{ key: 'Bad Key', name: '', listings: {} }] }), /3 problem/);
    assert.throws(() => parseAreas({ areas: [{ key: 'a', name: 'A', listings: { talabat: { url: 'http://x' } } }] }), /https/);
    const shipped = loadAreas();
    assert.ok(shipped.length >= 30);
    assert.ok(shipped.every(a => a.listings.deliveroo));
    // Talabat has no area page for these two
    assert.deepEqual(shipped.filter(a => !a.listings.talabat).map(a => a.key), ['bluewaters-island', 'city-walk']);
  });

  test('selection fills every platform with a quota, not only Deliveroo/Talabat', () => {
    const c = (platform: any, id: string) => ({ platform, platformRestaurantId: id, name: `R ${id}`, ratingCount: 5 });
    const picks = selectForBatch([c('careem', '1'), c('careem', '2'), c('noon-food', '3'), c('talabat', '4')], { quota: { careem: 1, 'noon-food': 5, talabat: 5 } });
    assert.deepEqual(picks.map(p => p.platform).sort(), ['careem', 'noon-food', 'talabat']);
  });

  test('CLI and API options', () => {
    const a = parseDiningAutoArgs(['--areas', 'jlt,jvc', '--per-platform', '10', '--platforms', 'talabat'], { DINING_AUTO_MAX_CREDITS_PER_AREA: '900' });
    assert.deepEqual([a.areas, a.perPlatform, a.platforms, a.maxCredits, a.areasPerPass], [['jlt', 'jvc'], 10, ['talabat'], 900, 3]);
    assert.throws(() => parseDiningAutoArgs(['--platforms', 'ubereats']), /Unknown platform/);
    const o = parseDiningAutoOptions({ areasPerPass: 5, platforms: ['deliveroo'], intervalHours: 0.5 });
    assert.ok('options' in o);
    assert.deepEqual(diningArgsFor((o as any).options), ['--platforms', 'deliveroo', '--areas-per-pass', '5']);
    assert.match((parseDiningAutoOptions({ perPlatform: 0 }) as any).error, /perPlatform/);
    // Talabat pages to the end of big areas (Business Bay: 543 pages of 15), so up to 1000 listing pages are allowed
    assert.equal((parseDiningAutoOptions({ pages: 600 }) as any).options.pages, 600);
    assert.match((parseDiningAutoOptions({ pages: 1001 }) as any).error, /pages/);
    assert.equal(parseDiningAutoArgs(['--pages', '600'], {}).pages, 600);
    assert.equal(parseDiningAutoArgs([], { DINING_AUTO_PAGES: '600' }).pages, 600);
  });
});

import { runBulkImport } from '../../src/dining/bulk/bulk.run';

describe('bulk import never crashes the batch', () => {
  // Minimal queue for runBulkImport (status transitions only)
  function memQueue(items: any[]) {
    const docs = items.map((d, i) => ({ _id: `q${i}`, attempts: 0, creditsUsed: 0, locales: {}, ...d }));
    const match = (d: any, f: any) => Object.entries(f).every(([k, v]: any) => (v && typeof v === 'object' && '$lt' in v ? true : d[k] === v));
    return {
      docs,
      async updateMany() { return { modifiedCount: 0 }; },
      async countDocuments(f: any) { return docs.filter(d => match(d, f)).length; },
      async findOne(f: any) { return docs.find(d => match(d, f)) ?? null; },
      async findOneAndUpdate(f: any, u: any) { const d = docs.find(x => match(x, f)); if (!d) return null; Object.assign(d, u.$set); d.attempts++; return { ...d }; },
      async updateOne(f: any, u: any) { const d = docs.find(x => match(x, f)); if (d) Object.assign(d, u.$set ?? {}); return {}; },
    };
  }

  test('a noon Food entry (its fetch options need a real URL) and a bad URL fail alone; the batch finishes', async () => {
    const queue = memQueue([
      { batchId: 'b', status: 'queued', platform: 'noon-food', platformRestaurantId: 'X1', name: 'Bad URL', url: '' },
      { batchId: 'b', status: 'queued', platform: 'careem', platformRestaurantId: 'C1', name: 'Bad URL too', url: 'not a url' },
    ]);
    const summary = await runBulkImport(
      { queue: queue as any, scrapeContext: {} as any, logger: { log: () => {}, warn: () => {} } },
      { batchId: 'b', concurrency: 2, maxCredits: 1000, reserveCredits: 0 },
    );
    assert.equal(summary.attempted, 2);
    assert.equal(summary.failed, 2);
    assert.ok(queue.docs.every(d => d.status === 'failed'), 'nothing left "running"');
  });
});

import { selectBatch } from '../../src/dining/bulk/dining-auto';

describe('dining refresh after N hours', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600 * 1000);
  const cand = (platform: string, id: string) => ({ platform, platformRestaurantId: id, name: `R${id}`, url: `https://${platform}/${id}`, sourceUrl: 'x' }) as any;

  test('stored restaurants with a menu older than the window are re-queued (oldest first, both locales again); recent ones are not', async () => {
    const queue = fakeCollection([
      { _id: 'a', platform: 'talabat', platformRestaurantId: 'old', status: 'imported', batchId: 'auto-old', locales: { en: { status: 'succeeded' } } },
      { _id: 'b', platform: 'talabat', platformRestaurantId: 'older', status: 'imported', batchId: 'auto-old', locales: { en: { status: 'succeeded' } } },
      { _id: 'c', platform: 'talabat', platformRestaurantId: 'recent', status: 'imported', batchId: 'auto-old', locales: {} },
      { _id: 'd', platform: 'talabat', platformRestaurantId: 'new1', name: 'New One', status: 'discovered', locales: {} },
    ]);
    const restaurants = fakeCollection([
      { platform: 'talabat', platformRestaurantId: 'old', lastScrapedAtByLocale: { en: hoursAgo(200) } },
      { platform: 'talabat', platformRestaurantId: 'older', lastScrapedAtByLocale: { en: hoursAgo(400) } },
      { platform: 'talabat', platformRestaurantId: 'recent', lastScrapedAtByLocale: { en: hoursAgo(10) } },
    ]);
    const db = { collection: () => restaurants } as any;
    const r = await selectBatch(db, queue as any, ['old', 'older', 'recent', 'new1'].map(id => cand('talabat', id)), 'auto-now', { perPlatform: 10, refreshHours: 168, refreshPerPlatform: 1, now });
    assert.deepEqual(r, { added: 1, refreshed: 1 });
    const byId = Object.fromEntries(queue.docs.map(d => [d.platformRestaurantId, d]));
    assert.equal(byId.new1.status, 'queued');
    assert.equal(byId.older.status, 'queued'); // the oldest menu wins the single refresh slot
    assert.deepEqual(byId.older.locales, {});
    assert.equal(byId.older.batchId, 'auto-now');
    assert.equal(byId.old.status, 'imported'); // over the per-platform refresh limit this time
    assert.equal(byId.recent.status, 'imported');
  });

  test('refreshHours 0 never refreshes; restaurants left queued by an earlier batch are carried over', async () => {
    const queue = fakeCollection([
      { _id: 'a', platform: 'careem', platformRestaurantId: 'left', status: 'queued', batchId: 'auto-yesterday', locales: {} },
      { _id: 'b', platform: 'careem', platformRestaurantId: 'stale', status: 'imported', locales: {} },
    ]);
    const restaurants = fakeCollection([{ platform: 'careem', platformRestaurantId: 'stale', lastScrapedAtByLocale: { en: hoursAgo(999) } }]);
    const r = await selectBatch({ collection: () => restaurants } as any, queue as any, [cand('careem', 'left'), cand('careem', 'stale')], 'auto-today', { perPlatform: 5, refreshHours: 0, now });
    assert.deepEqual(r, { added: 1, refreshed: 0 });
    assert.equal(queue.docs[0].batchId, 'auto-today');
    assert.equal(queue.docs[1].status, 'imported');
  });

  test('CLI and API carry the refresh settings (default weekly)', () => {
    assert.equal(parseDiningAutoArgs([], {}).refreshHours, 168);
    assert.equal(parseDiningAutoArgs(['--refresh-hours', '0'], {}).refreshHours, 0);
    assert.equal(parseDiningAutoArgs([], { DINING_REFRESH_HOURS: '72', DINING_AUTO_REFRESH_PER_PLATFORM: '5' }).refreshPerPlatform, 5);
    const o = parseDiningAutoOptions({ refreshHours: 48, refreshPerPlatform: 10 });
    assert.deepEqual(diningArgsFor((o as any).options), ['--refresh-hours', '48', '--refresh-per-platform', '10']);
  });
});

import { Semaphore } from '../../src/utils/semaphore';

describe('several areas at once', () => {
  const areasOf = (...keys: string[]) => keys.map(key => ({ ...area, key })) as DiningArea[];
  const result = (over: any = {}) => ({ area: 'x', batchId: 'b', discovered: {}, listingErrors: [], queued: 1, imported: 1, partial: 0, failed: 0, creditsUsed: 1, linked: 0, groupsWithTwoPlatforms: 0, ...over });
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

  test('runs up to `concurrency` areas together; an area that is only linking frees its place', async () => {
    let scraping = 0, most = 0, linking = 0, scrapedWhileLinking = false;
    const r = await runAreas(areasOf('a', 'b', 'c', 'd'), {
      concurrency: 2, target: 10, shouldStop: () => false,
      run: async (_a, scrapeDone) => {
        most = Math.max(most, ++scraping);
        if (linking) scrapedWhileLinking = true;
        await wait(5);
        scraping--; linking++;
        scrapeDone();
        await wait(20);
        linking--;
        return result();
      },
    });
    assert.deepEqual([most, scrapedWhileLinking, r.results.length, r.handled, r.active], [2, true, 4, 4, 4]);
  });

  test('a Scrape.do limit ends the pass and the cursor stays on the first unfinished area; a budget stop does not', async () => {
    const run = async (a: DiningArea) => result(a.key === 'b' ? { stopped: 'SCRAPE_DO_QUOTA: none left' } : a.key === 'a' ? { stopped: 'BUDGET_REACHED (1 of 1 credits)' } : {});
    const r = await runAreas(areasOf('a', 'b', 'c', 'd'), { concurrency: 1, target: 10, shouldStop: () => false, run });
    assert.equal(r.handled, 1);
    assert.match(r.stopped!, /QUOTA/);
    assert.equal(r.results.length, 2);
  });

  test('two areas listing the same restaurant import it once', async () => {
    const h = harness({ deliveroo: [['kfc', 'barbar']], talabat: [['kfc'], []] });
    const shared = { ...h.deps, selectLock: new Semaphore(1), activeBatches: new Set<string>(), runImport: async (batch: string) => { await wait(10); return { imported: h.queue.docs.filter(d => d.batchId === batch).length, partial: 0, failed: 0, creditsUsed: 0 }; } };
    const [a, b] = await Promise.all(['a', 'b'].map(k => runArea({ ...area, key: k }, shared as any, { batchId: `auto-${k}`, perPlatform: 10 })));
    assert.equal(a.queued + b.queued, 3);
    assert.equal(a.imported + b.imported, 3);
  });

  test('listing pages: reads to the last page, and stops when a site repeats its last page', async () => {
    const pages = Array.from({ length: 8 }, (_, i) => [`r${i}`]);
    const h = harness({ talabat: pages });
    const only = { ...area, listings: { talabat: { url: 'https://t.example/list' } } } as DiningArea;
    const r = await discoverArea(only, h.deps as any, { defaultPages: 100 });
    assert.equal(r.found.length, 8);
    assert.equal(h.fetched.length, 11, 'page 1, then windows of 5 until one is past the end');
    const repeat = harness({ talabat: [['x']] });
    repeat.deps.fetchHtml = async (url: string) => { repeat.fetched.push(url); return { html: JSON.stringify(['x']) }; };
    const r2 = await discoverArea(only, repeat.deps as any, { defaultPages: 100 });
    assert.deepEqual([r2.found.length, repeat.fetched.length], [1, 6]);
  });

  test('an area counts as complete only when nothing listed is left over', async () => {
    const h = harness({ deliveroo: [['a', 'b', 'c']] });
    const only = { ...area, listings: { deliveroo: { url: 'https://d.example/list' } } } as DiningArea;
    const r = await runArea(only, h.deps as any, { batchId: 'b', perPlatform: 2 });
    assert.equal(r.leftover, 1);
    assert.equal(areaComplete(r), false);
    assert.equal(areaComplete({ ...r, leftover: 0 }), true);
  });

  test('leftovers no pass picks, menu refreshes and an empty platform do not make an area read again', () => {
    assert.equal(areaComplete(result({ queued: 0, imported: 0, leftover: 5 })), true);
    assert.equal(areaComplete(result({ queued: 3, refreshQueued: 3, leftover: 5 })), true);
    assert.equal(areaComplete(result({ listingErrors: ['deliveroo: no restaurants found on https://d.example'] })), true);
    assert.equal(areaComplete(result({ stopped: 'BUDGET_REACHED (1 of 1 credits)' })), false);
  });

  test('names without a Latin brand word and a third branch of a chain are imported too, so nothing is left over', async () => {
    const h = harness({ deliveroo: [['Cafe 68', '67 - Burger-Wings', 'ذا لاست باستا - The Last Pasta', 'KFC, A', 'KFC, B', 'KFC, C']], talabat: [['Cafe 2020'], []] });
    const r = await runArea(area, h.deps as any, { batchId: 'b', perPlatform: 10 });
    assert.deepEqual([r.queued, r.leftover, areaComplete(r)], [7, 0, true]);
    assert.ok(h.queue.docs.every(d => d.pairKey === undefined), 'names without a brand are never paired');
  });

  test('an area with failed listing pages rests 1 hour, others the whole window', async () => {
    const h = harness({ deliveroo: [['kfc']] });
    h.deps.fetchHtml = async () => { throw new Error('502'); };
    const r = await runArea({ ...area, listings: { deliveroo: { url: 'https://d.example/list' } } }, h.deps as any, { batchId: 'b', perPlatform: 10 });
    assert.equal(r.pagesFailed, 1);
    const docs = new Map<string, any>();
    const db = { collection: () => ({
      updateOne: async (f: any, u: any) => { docs.set(f._id, { ...docs.get(f._id), ...u.$set }); },
      find: (f: any) => ({ toArray: async () => [...docs.values()].filter(d => d.listedAt >= f.listedAt.$gte) }),
    }) } as any;
    const t0 = new Date('2026-12-21T06:00:00Z');
    const at = (hours: number) => new Date(t0.getTime() + hours * 3600 * 1000);
    await markListed(db, 'bad', t0, r.pagesFailed);
    await markListed(db, 'good', t0, 0);
    assert.deepEqual([...await recentlyListedAreas(db, 6, at(0.5))], ['bad', 'good']);
    assert.deepEqual([...await recentlyListedAreas(db, 6, at(2))], ['good']);
    assert.deepEqual([...await recentlyListedAreas(db, 6, at(7))], []);
    await markListed(db, 'bad', at(2), 0);
    assert.deepEqual([...await recentlyListedAreas(db, 6, at(4))], ['bad', 'good'], 'a clean read clears the early retry');
  });

  test('new options reach the CLI', () => {
    const a = parseDiningAutoArgs([], { DINING_AUTO_AREA_CONCURRENCY: '12', DINING_AUTO_LISTING_FRESH_HOURS: '3', DINING_AUTO_PAGES: '100', DINING_AUTO_CONCURRENCY: '300' });
    assert.deepEqual([a.areaConcurrency, a.listingHours, a.pages, a.concurrency], [12, 3, 100, 300]);
    const o = parseDiningAutoOptions({ areaConcurrency: 8, listingHours: 0 });
    assert.deepEqual(diningArgsFor((o as any).options), ['--area-concurrency', '8', '--listing-hours', '0']);
  });
});
