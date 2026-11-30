import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { areasForPass, loadAreas, parseAreas, runArea, type DiningArea, type ListingSource } from '../../src/dining/bulk/dining-auto';
import { parseDiningAutoArgs } from '../../src/dining/bulk/dining-auto.cli';
import { diningArgsFor, parseDiningAutoOptions } from '../../src/dining/bulk/dining-auto.control';
import { selectForBatch } from '../../src/dining/bulk/bulk.select';

// Minimal in-memory stand-in for the two collections runArea touches (queue + restaurants).
function matches(doc: any, filter: any): boolean {
  return Object.entries(filter).every(([k, v]: [string, any]) => {
    if (k === '$or') return (v as any[]).some(f => matches(doc, f));
    if (v && typeof v === 'object' && '$in' in v) return v.$in.includes(doc[k]);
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
      return { upsertedCount: upserted, modifiedCount: d ? 1 : 0 };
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
    assert.ok(shipped.every(a => a.listings.talabat && a.listings.deliveroo));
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
