/// <reference types="node" />
/**
 * Dec 2026 throughput work: the write path (no collection-scan lookup, bulk updates, no-op skips, listing claims for
 * parallel writers), the mapping throttle, background images, discovery yield, run statistics and settings.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import {
  buildCandidateQuery, createIdentityClaims, createMappingThrottle, findExistingDocument, listingKeys, mergeProduct,
  planUpdate, sameOffers, toMongoProduct, writeProducts, ProductsCollection, MongoProduct, pushToDatabase,
} from '../../src/cron/push-pipeline';
import { BundledProduct, RetailerOffer } from '../../src/parsers/types';
import { mostlyKnown } from '../../src/services/playwright.service';
import { nextStats, prioritizeCategories, scoreOf, DEFAULT_QUERY_POLICY, QueryStats, queryPolicyFromEnv, statsKeysFor } from '../../src/shopping/shopping-query-stats';
import { perPlatformYield } from '../../src/shopping/shopping-bulk';
import { CatalogCategory, createLimiter } from '../../src/shopping/shopping-bulk';
import { scaleSettings } from '../../src/shopping/shopping-bulk.cli';
import { dailyIncrements } from '../../src/shopping/shopping-bulk.store';
import { prepareBundleImagesDeferred } from '../../src/services/shopping-images';
import { ImageRehoster } from '../../src/custom/core/images-s3';
import { applyUploads, imageWorkerSettings, runImagePass, startImageWorker } from '../../src/shopping/shopping-image-worker';
import { trendingTerm, termsFromSitemap, buildLexicon, taxonomyForTerm, buildTrendingCatalog } from '../../src/shopping/catalog-trending.cli';
import { BudgetStore, createSharedBudget, scrapeDoProcessMax } from '../../src/shared/scrapedo/scrapedo.budget';

delete process.env.OPENAI_API_KEY;
const SEEN = '2026-12-10T10:00:00.000Z';
const NOW = new Date('2026-12-10T12:00:00.000Z');
const CDN = 'https://cdn.peppy.test/products/images/';
const own = (u: string) => u.startsWith(CDN);

function offer(retailerId: string, price: number | null, extra: Partial<RetailerOffer> = {}): RetailerOffer {
  return {
    retailerId, retailerName: retailerId, price, currency: 'AED', inStock: true,
    productUrl: `https://www.${retailerId}.ae/dp/${extra.externalId ?? 'B000000001'}`, imageUrl: null,
    ratings: null, reviewCount: null, observedAt: SEEN, ...extra,
  };
}
function bundle(name: string, retailers: RetailerOffer[], extra: Partial<BundledProduct> = {}): BundledProduct {
  return {
    name, description: null, category: 'q', broadCategory: 'Electronics', subCategory: 'Smartphones', tags: ['smartphone'],
    images: [`${CDN}1.jpg`], lowestPrice: null, highestPrice: null, rating: null, reviewCount: null,
    retailerCount: retailers.length, retailers, ...extra,
  };
}
const product = (b: BundledProduct) => toMongoProduct(b)!;
/** Deep copy that keeps ObjectId and Date (structuredClone turns an ObjectId into a plain object). */
function clone<T>(v: T): T {
  if (v instanceof ObjectId || v === null || typeof v !== 'object') return v;
  if (v instanceof Date) return new Date(v.getTime()) as any;
  if (Array.isArray(v)) return v.map(clone) as any;
  return Object.fromEntries(Object.entries(v as any).map(([k, x]) => [k, clone(x)])) as any;
}

/** products_clean stand-in: optional unique name index, bulkWrite, write counters. */
class Products implements ProductsCollection {
  docs: any[] = [];
  writes = 0;
  bulkCalls = 0;
  constructor(private opts: { uniqueName?: boolean; bulk?: boolean } = {}) {}
  find(filter: any) {
    return { toArray: async () => {
      if (filter?._id?.$in) { const ids = new Set(filter._id.$in.map(String)); return clone(this.docs.filter(d => ids.has(String(d._id)))); }
      return clone(this.docs);
    } };
  }
  async insertMany(docs: any[]) {
    const writeErrors: any[] = [];
    let n = 0;
    docs.forEach((d, index) => {
      if (this.opts.uniqueName && this.docs.some(x => x.name === d.name)) { writeErrors.push({ index, code: 11000, errmsg: 'E11000 duplicate key error index: name_1' }); return; }
      this.docs.push({ _id: d._id ?? new ObjectId(), ...clone(d) });
      n++;
    });
    this.writes += n;
    if (writeErrors.length) throw Object.assign(new Error('E11000'), { writeErrors, insertedCount: n });
    return { insertedCount: n };
  }
  private apply(filter: any, update: any) {
    const doc = this.docs.find(d => String(d._id) === String(filter._id));
    const same = doc && (filter.updatedAt === null ? doc.updatedAt == null : doc.updatedAt?.getTime?.() === filter.updatedAt?.getTime?.());
    if (!same) return 0;
    Object.assign(doc, clone(update.$set));
    this.writes++;
    return 1;
  }
  async updateOne(filter: any, update: any) {
    const n = this.apply(filter, update);
    return { matchedCount: n, modifiedCount: n };
  }
  get bulkWrite() {
    if (!this.opts.bulk) return undefined as any;
    return async (ops: any[]) => {
      this.bulkCalls++;
      let n = 0;
      for (const op of ops) n += this.apply(op.updateOne.filter, op.updateOne.update);
      return { matchedCount: n, modifiedCount: n };
    };
  }
}

/** product_offer_identity stand-in: unique _id. */
class Identity {
  docs = new Map<string, any>();
  async insertMany(docs: any[]) {
    const writeErrors: any[] = [];
    docs.forEach((d, index) => { if (this.docs.has(d._id)) writeErrors.push({ index, code: 11000 }); else this.docs.set(d._id, { ...d }); });
    if (writeErrors.length) throw Object.assign(new Error('E11000'), { writeErrors });
  }
  find(f: any) { return { toArray: async () => f._id.$in.map((k: string) => this.docs.get(k)).filter(Boolean) }; }
  async updateOne(f: any, u: any) {
    const d = this.docs.get(f._id);
    if (!d || String(d.productId) !== String(f.productId)) return { matchedCount: 0 };
    Object.assign(d, u.$set); return { matchedCount: 1 };
  }
  async deleteMany(f: any) {
    const ids = new Set(f.productId.$in.map(String));
    for (const [k, d] of this.docs) if (ids.has(String(d.productId))) this.docs.delete(k);
  }
}

describe('candidate lookup', () => {
  test('uses only indexed clauses — no unanchored ASIN regex (it scanned all 536k documents)', () => {
    const q = buildCandidateQuery([product(bundle('Phone', [offer('amazon', 100, { externalId: 'B0ABCDEFGH' })]))]);
    assert.doesNotMatch(JSON.stringify(q), /\$regex/);
    assert.ok((q.$or as any[]).some(c => c['retailers.externalId']));
  });

  test('a stored row without externalId is still matched by the ASIN in its tagged URL (in memory)', () => {
    const p = product(bundle('Phone', [offer('amazon', 100, { externalId: 'B0ABCDEFGH' })]));
    const stored = { _id: 's1', name: 'Other title', retailers: [{ retailerId: 'amazon', productUrl: 'https://www.amazon.ae/dp/B0ABCDEFGH?tag=x-21' }] };
    assert.equal(findExistingDocument(p, [stored]), stored);
  });
});

describe('same title, different listing', () => {
  const stored = { _id: 's1', name: 'USB-C Cable 1m', retailers: [{ retailerId: 'amazon', externalId: 'B0AAAAAAAA', price: 20 }] };
  const incoming = product(bundle('USB-C Cable 1m', [offer('amazon', 25, { externalId: 'B0BBBBBBBB' })]));

  test('is not merged into the stored product (that would overwrite its Amazon offer)', () => {
    assert.equal(findExistingDocument(incoming, [stored]), null);
  });
  test('still merges when the stored product has no listing of that retailer, or the same one', () => {
    assert.equal(findExistingDocument(incoming, [{ ...stored, retailers: [{ retailerId: 'noon', externalId: 'N1' }] }])?._id, 's1');
    assert.equal(findExistingDocument(incoming, [{ ...stored, retailers: [{ retailerId: 'amazon', externalId: 'B0BBBBBBBB' }] }])?._id, 's1');
  });
  test('grocery keeps its old name merge (distinctListings: false)', () => {
    assert.equal(findExistingDocument(incoming, [stored], { distinctListings: false })?._id, 's1');
  });
  test('with a unique name index the clash is counted, not thrown', async () => {
    const col = new Products({ uniqueName: true });
    col.docs.push({ ...stored, _id: new ObjectId(), updatedAt: new Date(SEEN) });
    const r = await writeProducts(col, [incoming], NOW);
    assert.equal(r.inserted, 0);
    assert.equal(r.nameCollisions, 1);
    assert.equal(col.docs[0].retailers[0].externalId, 'B0AAAAAAAA', 'stored offer untouched');
  });
});

describe('change detection', () => {
  const base = { _id: 'x', name: 'Phone', tags: ['smartphone'], ingestMappingStatus: 'mapped', retailers: [{ retailerId: 'amazon', price: 100, lastSeenAt: new Date(SEEN) }] };

  test('nothing changed → no write', () => {
    assert.equal(planUpdate(base, { name: 'Phone', tags: ['smartphone'], retailers: [{ retailerId: 'amazon', price: 100, lastSeenAt: new Date(SEEN) }], updatedAt: NOW, ingestMappingStatus: 'pending' }, NOW), null);
  });
  test('only lastSeenAt moved, by less than the refresh window → no write; by more → offers written, no re-mapping', () => {
    const later = (h: number) => ({ retailers: [{ retailerId: 'amazon', price: 100, lastSeenAt: new Date(new Date(SEEN).getTime() + h * 3600e3) }] });
    assert.equal(planUpdate(base, later(2), NOW), null);
    const set = planUpdate(base, later(7), NOW)!;
    assert.ok(set.retailers);
    assert.equal(set.ingestMappingStatus, undefined, 'a price/stock refresh does not re-run variant grouping');
    assert.equal(set.updatedAt, NOW);
  });
  test('a price change writes the offers only; a mapping input (tags) re-flags the product', () => {
    const priced = planUpdate(base, { retailers: [{ retailerId: 'amazon', price: 90, lastSeenAt: new Date(SEEN) }] }, NOW)!;
    assert.deepEqual(Object.keys(priced).sort(), ['retailers', 'updatedAt']);
    const tagged = planUpdate(base, { tags: ['smartphone', 'brand-apple'] }, NOW)!;
    assert.equal(tagged.ingestMappingStatus, 'pending');
    assert.equal(tagged.ingestPendingAt, NOW);
  });
  test('a product stored before hasPriceDrop existed is not rewritten just to add "false"; a real drop is', () => {
    assert.equal(planUpdate(base, { hasPriceDrop: false }, NOW), null);
    assert.equal(planUpdate(base, { hasPriceDrop: true }, NOW)!.hasPriceDrop, true);
    assert.equal(planUpdate({ ...base, hasPriceDrop: true }, { hasPriceDrop: false }, NOW)!.hasPriceDrop, false);
  });
  test('offer order does not count as a change', () => {
    const a = [{ retailerId: 'amazon', price: 1 }, { retailerId: 'noon', price: 2 }];
    assert.ok(sameOffers(a, [...a].reverse(), 0));
  });
});

describe('writeProducts', () => {
  test('a repeat of the same scrape writes nothing the second time', async () => {
    const col = new Products({ bulk: true });
    const p = product(bundle('Phone', [offer('amazon', 100, { externalId: 'B0ABCDEFGH' })]));
    const first = await writeProducts(col, [p], NOW);
    const writesAfterFirst = col.writes;
    const second = await writeProducts(col, [p], new Date(NOW.getTime() + 3600e3));
    assert.equal(first.inserted, 1);
    assert.deepEqual([second.inserted, second.updated, second.unchanged], [0, 0, 1]);
    assert.equal(col.writes, writesAfterFirst);
  });

  test('updates of a batch go in one bulkWrite; a lost race is re-read and retried', async () => {
    const col = new Products({ bulk: true });
    for (const id of ['B0AAAAAAA1', 'B0AAAAAAA2']) {
      col.docs.push({ _id: new ObjectId(), name: id, updatedAt: new Date(SEEN), ingestMappingStatus: 'mapped', images: [`${CDN}x.jpg`], retailers: [{ retailerId: 'amazon', externalId: id, price: 10 }] });
    }
    // A concurrent edit of the first document lands between the read and the bulk write
    const realBulk = col.bulkWrite;
    let interfered = false;
    (col as any).__defineGetter__('bulkWrite', () => async (ops: any[]) => {
      if (!interfered) { interfered = true; col.docs[0].updatedAt = new Date('2026-12-10T11:59:00.000Z'); }
      return realBulk(ops);
    });
    const ps = ['B0AAAAAAA1', 'B0AAAAAAA2'].map(id => product(bundle(id, [offer('amazon', 20, { externalId: id })])));
    const r = await writeProducts(col, ps, NOW);
    assert.equal(r.conflicts, 1);
    assert.equal(r.updated, 2, 'the conflicting one succeeds on the retry');
    assert.deepEqual(col.docs.map(d => d.retailers[0].price), [20, 20]);
  });

  test('parallel writers with listing claims insert a new listing exactly once', async () => {
    const col = new Products({ bulk: true });
    const identity = createIdentityClaims(new Identity() as any, col as any, () => NOW);
    // Both writers read "not stored yet" before either inserts
    const ps = [0, 1].map(() => product(bundle(`Kettle 1.7L`, [offer('amazon', 50, { externalId: 'B0KETTLE01' })])));
    const results = await Promise.all(ps.map(p => writeProducts(col, [p], NOW, { identity })));
    assert.equal(col.docs.length, 1);
    assert.equal(results.reduce((n, r) => n + r.inserted, 0), 1);
  });

  test('a claim left behind by a crashed insert is taken over after 10 minutes', async () => {
    const idCol = new Identity();
    idCol.docs.set('amazon:id:B0ORPHAN01', { _id: 'amazon:id:B0ORPHAN01', productId: new ObjectId(), at: new Date(NOW.getTime() - 11 * 60e3) });
    const col = new Products();
    const identity = createIdentityClaims(idCol as any, col as any, () => NOW);
    const r = await writeProducts(col, [product(bundle('Orphan', [offer('amazon', 5, { externalId: 'B0ORPHAN01' })]))], NOW, { identity });
    assert.equal(r.inserted, 1);
    assert.equal(String(idCol.docs.get('amazon:id:B0ORPHAN01').productId), String(col.docs[0]._id));
  });

  test('listingKeys: one key per retailer listing, upper-cased', () => {
    assert.deepEqual(listingKeys({ retailers: [{ retailerId: 'amazon', externalId: 'b0abc' }, { retailerId: 'noon', productUrl: 'x' }] }), ['amazon:id:B0ABC']);
  });

  test('pushToDatabase does not touch Chroma unless CHROMA_PUSH_ENABLED (Chroma Cloud is read-only)', async () => {
    process.env.OPENAI_API_KEY = 'x';
    try {
      const r = await pushToDatabase([bundle('Phone', [offer('amazon', 100)])], { collection: new Products(), now: NOW, requestMapping: async () => ({ ok: true, message: 't' }) });
      assert.equal(r.errors.length, 0);
    } finally { delete process.env.OPENAI_API_KEY; }
  });
});

describe('mapping throttle', () => {
  test('parallel pushes share one call; requests in between fold into one trailing call', async () => {
    let calls = 0;
    let release!: () => void;
    const request = () => { calls++; return new Promise<any>(r => { release = () => r({ ok: true, message: 'mapped' }); }); };
    let t = 0;
    const m = createMappingThrottle(request, 60_000, () => t);
    const first = m.request();
    void m.request(); void m.request();
    assert.equal(calls, 1);
    release(); await first;
    t = 1000;
    const flushed = m.flush();
    await new Promise(r => setImmediate(r));
    assert.equal(calls, 2, 'flush runs the folded request at once');
    release(); assert.equal((await flushed).ok, true);
    assert.equal(calls, 2);
  });
});

describe('discovery', () => {
  test('mostlyKnown: stop after N pages in a row below the share', () => {
    assert.equal(mostlyKnown([0.5, 0.1, 0.05], 0.15, 2), true);
    assert.equal(mostlyKnown([0.1, 0.5], 0.15, 2), false);
    assert.equal(mostlyKnown([0.01], 0.15, 2), false);
    assert.equal(mostlyKnown([0, 0], 0, 2), false, '0 = off');
  });

  test('yield EMA, low-yield back-off doubling, and reset when a search recovers', () => {
    const p = DEFAULT_QUERY_POLICY;
    let s = nextStats(null, 'k', { pages: 10, found: 400, inserted: 300 }, NOW, p);
    assert.equal(s.ema, 30);
    assert.equal(s.restUntil, null);
    s = nextStats(s, 'k', { pages: 10, found: 10, inserted: 0 }, NOW, p);
    assert.equal(s.ema, 15);
    assert.equal(s.lowStreak, 1);
    assert.equal(s.restUntil!.getTime() - NOW.getTime(), 24 * 3600e3);
    s = nextStats(s, 'k', { pages: 5, found: 0, inserted: 0 }, NOW, p);
    assert.equal(s.restUntil!.getTime() - NOW.getTime(), 48 * 3600e3);
    s = nextStats(s, 'k', { pages: 5, found: 100, inserted: 50 }, NOW, p);
    assert.deepEqual([s.lowStreak, s.restUntil], [0, null]);
    const resumed = nextStats(s, 'k', { pages: 0, found: 0, inserted: 0 }, NOW, p);
    assert.equal(resumed.ema, s.ema, 'a run without listing pages leaves the yield alone');
  });

  test('prioritize: resting searches are skipped, the rest ordered by yield, unexplored ones get the prior', () => {
    const c = (key: string): CatalogCategory => ({ key, label: key, category: key, broadCategory: 'Electronics', subCategory: 'Smartphones', count: 1, platforms: ['amazon'] });
    const st = (key: string, ema: number, restUntil: Date | null = null): QueryStats => ({ _id: key, runs: 1, pages: 1, found: 1, inserted: 1, ema, lowStreak: 0, restUntil, lastRunAt: NOW });
    const stats = new Map([['low@amazon', st('low@amazon', 2)], ['high@amazon', st('high@amazon', 20)], ['rest@amazon', st('rest@amazon', 0, new Date(NOW.getTime() + 3600e3))]]);
    const r = prioritizeCategories(['low', 'new', 'rest', 'high'].map(c), stats, NOW);
    assert.deepEqual(r.categories.map(x => x.key), ['high', 'new', 'low']);
    assert.deepEqual([r.resting, r.unexplored], [1, 1]);
    assert.equal(scoreOf(undefined), DEFAULT_QUERY_POLICY.prior);
    assert.throws(() => queryPolicyFromEnv({ SHOPPING_QUERY_MIN_YIELD: '-1' }), /SHOPPING_QUERY_MIN_YIELD/);
  });

  const cat = (key: string, platforms: CatalogCategory['platforms'], extra: Partial<CatalogCategory> = {}): CatalogCategory =>
    ({ key, label: key, category: key, broadCategory: 'Electronics', subCategory: 'Smartphones', count: 1, platforms, ...extra });
  const stat = (id: string, ema: number, restUntil: Date | null = null): [string, QueryStats] =>
    [id, { _id: id, runs: 1, pages: 1, found: 1, inserted: 1, ema, lowStreak: 0, restUntil, lastRunAt: NOW }];
  const later = new Date(NOW.getTime() + 3600e3);

  test('fair share: platforms take turns, so high-yield Noon pages never starve Amazon searches', () => {
    // 4 Noon category pages with a high yield (bare legacy keys, single-platform listing URLs), then 3 Amazon searches
    const noon = ['n1', 'n2', 'n3', 'n4'].map(k => cat(k, ['noon'], { listingUrl: `https://www.noon.com/uae-en/${k}/` }));
    const amazon = ['a1', 'a2', 'a3'].map(k => cat(k, ['amazon']));
    const stats = new Map([stat('n1', 40), stat('n2', 30), stat('n3', 25), stat('n4', 20), stat('a1@amazon', 2), stat('a3@amazon', 9)]);
    const r = prioritizeCategories([...noon, ...amazon], stats, NOW);
    assert.deepEqual(r.categories.map(x => x.key), ['n1', 'a3', 'n2', 'a2', 'n3', 'a1', 'n4'], 'alternating, each platform best-first');
    assert.deepEqual(statsKeysFor([noon[0], amazon[0]]).sort(), ['a1@amazon', 'n1', 'n1@noon']);
  });

  test('per platform: low yield on Noon does not rest the same search on Amazon; old mixed stats are ignored', () => {
    const shared = cat('kettle', ['amazon', 'noon']);
    // The bare-key document was written while only Noon ran: it must not rest the search for Amazon
    const stats = new Map([stat('kettle', 0, later), stat('kettle@noon', 0, later)]);
    const r = prioritizeCategories([shared], stats, NOW);
    assert.deepEqual(r.categories.map(x => [x.key, x.platforms]), [['kettle', ['amazon']]], 'runs on Amazon only');
    assert.deepEqual([r.resting, r.restingPlatforms], [0, 1]);
    const both = prioritizeCategories([shared], new Map([stat('kettle@noon', 0, later), stat('kettle@amazon', 0, later)]), NOW);
    assert.deepEqual([both.categories.length, both.resting], [0, 1], 'resting on every platform → left out');
  });

  test('per-platform yield: new products shared by products collected; platforms without listing pages record nothing', () => {
    const out = perPlatformYield([
      { site: 'amazon', status: 'complete', scraped: 300, failed: 0, listingPages: 10 },
      { site: 'noon', status: 'complete', scraped: 100, failed: 0, listingPages: 5 },
      { site: 'carrefour', status: 'complete', scraped: 0, failed: 0, listingPages: 0 },
    ] as any, 200);
    assert.deepEqual(out, [
      { site: 'amazon', outcome: { pages: 10, found: 300, inserted: 150 } },
      { site: 'noon', outcome: { pages: 5, found: 100, inserted: 50 } },
    ]);
    assert.deepEqual(perPlatformYield([{ site: 'noon', status: 'complete', scraped: 0, failed: 0, listingPages: 3 }] as any, 0)[0].outcome, { pages: 3, found: 0, inserted: 0 });
  });
});

describe('bulk runner helpers', () => {
  test('createLimiter never runs more than the limit at once', async () => {
    const limit = createLimiter(2);
    let active = 0; let peak = 0;
    await Promise.all(Array.from({ length: 6 }, () => limit(async () => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 5)); active--; })));
    assert.equal(peak, 2);
  });

  test('scaleSettings: defaults follow the mode; bad values are refused', () => {
    assert.deepEqual(scaleSettings({ listingOnly: true, newOnly: true }, {}), {
      writeConcurrency: 4, asyncImages: true, prioritize: true, minNewShare: 0.15, lowYieldPages: 2, lastSeenRefreshHours: 6, mappingIntervalSeconds: 60,
    });
    const full = scaleSettings({ listingOnly: false, newOnly: false }, { SHOPPING_WRITE_CONCURRENCY: '1' });
    assert.deepEqual([full.asyncImages, full.prioritize, full.writeConcurrency], [false, false, 1]);
    assert.equal(scaleSettings({ listingOnly: true, newOnly: false }, { SHOPPING_IMAGES_ASYNC: 'false' }).asyncImages, false);
    assert.throws(() => scaleSettings({ listingOnly: true, newOnly: false }, { SHOPPING_WRITE_CONCURRENCY: '0' }), /SHOPPING_WRITE_CONCURRENCY/);
  });

  test('daily stats attribute new products to the platform of single-platform searches', () => {
    const cat = (key: string, sites: any[], inserted: number) => ({
      key, status: 'complete', platforms: sites.map(s => s.site), siteResults: sites, scraped: 0, failedPages: 0, bundles: 0, comparisons: 0, matchReviews: 0,
      outputFile: null, durationMs: 1, listingPages: sites.reduce((n: number, s: any) => n + (s.listingPages ?? 0), 0),
      timings: { scrapeMs: 10, imagesMs: 1, writeMs: 5 },
      push: { mongoInserted: inserted, mongoUpdated: 0, matchedExisting: 0, skipped: 0, unchanged: 3, nameCollisions: 1, errors: [], mapped: true },
    });
    const inc = dailyIncrements({
      startedAt: NOW.toISOString(), finishedAt: NOW.toISOString(), dryRun: false, status: 'complete',
      categories: [
        cat('a', [{ site: 'amazon', status: 'complete', scraped: 40, failed: 0, listingPages: 2 }], 30),
        cat('b', [{ site: 'amazon', status: 'complete', scraped: 5, failed: 0 }, { site: 'noon', status: 'complete', scraped: 5, failed: 0 }], 7),
      ] as any,
      totals: { scraped: 50, failedPages: 0, bundles: 50, comparisons: 0, inserted: 37, updated: 0, matchedExisting: 0, imagesUploaded: 0, imagesFailed: 0 },
    });
    assert.equal(inc.byPlatform.amazon.inserted, 30);
    assert.equal(inc.byPlatform.noon.inserted, 0, 'mixed searches are not attributed');
    assert.equal(inc.byPlatform.amazon.listingPages, 2);
    assert.deepEqual([inc.all.unchanged, inc.all.nameCollisions, inc.all.writeMs, inc.all.listingPages], [6, 2, 10, 2]);
  });
});

describe('background images', () => {
  const rehoster = (fail: string[] = []) => new ImageRehoster(async url => {
    if (fail.includes(url)) throw Object.assign(new Error('boom'), { response: { status: 500 } });
    return `${CDN}${url.split('/').pop()}`;
  }, own, 4, { warn() {} });

  test('known images are swapped in now, others keep the retailer URL and are counted as deferred', async () => {
    const r = rehoster();
    r.seed('https://m.media-amazon.com/known.jpg', `${CDN}known.jpg`);
    const b = bundle('Kettle', [offer('amazon', 50, { imageUrl: 'https://m.media-amazon.com/new.jpg' })], {
      images: ['https://m.media-amazon.com/known.jpg', 'https://m.media-amazon.com/new.jpg'],
    });
    const carrefour = bundle('Rice', [offer('carrefour', 9, { imageUrl: 'https://cdn.mafrservices.com/rice.jpg' })], { images: ['https://cdn.mafrservices.com/rice.jpg'] });
    const stats = await prepareBundleImagesDeferred([b, carrefour], r, null, u => u.includes('mafrservices'));
    assert.deepEqual(b.images, [`${CDN}known.jpg`, 'https://m.media-amazon.com/new.jpg']);
    assert.deepEqual(carrefour.images, [`${CDN}rice.jpg`], 'hosts that refuse direct downloads are still uploaded first');
    assert.equal(stats.deferred, 1);
  });

  test('a product still holding retailer images is flagged imagesPending; the flag clears once all are ours', () => {
    const p = product(bundle('Kettle', [offer('amazon', 50, { imageUrl: 'https://m.media-amazon.com/a.jpg' })], { images: ['https://m.media-amazon.com/a.jpg'] }));
    const doc = mergeProduct(null, p, NOW, { isOwnImage: own, deferImages: true });
    assert.equal(doc.imagesPending, true);
    assert.equal(mergeProduct(null, p, NOW, { isOwnImage: own }).imagesPending, undefined, 'off without deferImages');
    const later = product(bundle('Kettle', [offer('amazon', 50, { imageUrl: `${CDN}a.jpg` })], { images: [`${CDN}a.jpg`] }));
    const upd = mergeProduct({ ...doc, images: [`${CDN}a.jpg`] }, later, NOW, { isOwnImage: own, deferImages: true });
    assert.equal(upd.imagesPending, false);
  });

  test('applyUploads: swaps what uploaded, keeps transient failures for a retry, drops given-up ones but never empties the gallery', () => {
    const uploaded = new Map<string, string | null>([['https://r/a.jpg', `${CDN}a.jpg`], ['https://r/b.jpg', null]]);
    const doc = { images: ['https://r/a.jpg', 'https://r/b.jpg'], retailers: [{ retailerId: 'amazon', imageUrl: 'https://r/b.jpg' }] };
    const retry = applyUploads(doc, uploaded, own, () => false);
    assert.deepEqual(retry.images, [`${CDN}a.jpg`, 'https://r/b.jpg']);
    assert.equal(retry.stillPending, true);
    const done = applyUploads(doc, uploaded, own, () => true);
    assert.deepEqual([done.images, done.retailers[0].imageUrl, done.stillPending], [[`${CDN}a.jpg`], `${CDN}a.jpg`, false]);
    const none = applyUploads({ images: ['https://r/b.jpg'] }, uploaded, own, () => true);
    assert.deepEqual([none.images, none.allFailed], [['https://r/b.jpg'], true]);
  });

  test('runImagePass uploads, writes guarded on updatedAt, and finishes the product', async () => {
    const id = new ObjectId();
    const docs = [{ _id: id, imagesPending: true, updatedAt: new Date(SEEN), images: ['https://r/a.jpg'], retailers: [{ retailerId: 'amazon', imageUrl: 'https://r/a.jpg' }] }];
    const updates: any[] = [];
    const products = {
      find: () => ({ toArray: async () => clone(docs) }),
      updateOne: async (f: any, u: any) => { updates.push({ f, u }); return { matchedCount: 1 }; },
    };
    const r = await runImagePass({ products, rehoster: rehoster(), now: () => NOW }, { batchSize: 10 });
    assert.deepEqual([r.picked, r.completed, r.retried], [1, 1, 0]);
    assert.equal(String(updates[0].f._id), String(id));
    assert.equal(updates[0].f.updatedAt.getTime(), new Date(SEEN).getTime());
    assert.deepEqual(updates[0].u.$set.images, [`${CDN}a.jpg`]);
    assert.equal(updates[0].u.$set.imagesPending, false);
  });

  test('worker lanes run at the same time and never take the same product twice', async () => {
    // An in-memory backlog that honours the worker's filter (imagesPending, _id $nin), sort (updatedAt) and limit
    const backlog = Array.from({ length: 40 }, (_, i) => ({
      _id: new ObjectId(), imagesPending: true, updatedAt: new Date(Date.parse(SEEN) + i),
      images: [`https://r/${i}.jpg`], retailers: [{ retailerId: 'amazon', imageUrl: `https://r/${i}.jpg` }],
    }));
    const picked: string[] = [];
    let busy = 0; let maxBusy = 0;
    const products = {
      find: (f: any, o: any) => ({
        toArray: async () => {
          const skip = new Set((f._id?.$nin ?? []).map(String));
          const out = backlog.filter(d => d.imagesPending && !skip.has(String(d._id)))
            .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime()).slice(0, o.limit).map(clone);
          picked.push(...out.map(d => String(d._id)));
          return out;
        },
      }),
      updateOne: async (f: any, u: any) => {
        const d = backlog.find(x => String(x._id) === String(f._id))!;
        Object.assign(d, u.$set);
        return { matchedCount: 1 };
      },
    };
    const slow = new ImageRehoster(async url => {
      busy++; maxBusy = Math.max(maxBusy, busy);
      await new Promise(r => setTimeout(r, 5));
      busy--;
      return `${CDN}${url.split('/').pop()}`;
    }, own, 8, { warn() {} });
    const worker = startImageWorker({ products, rehoster: slow, now: () => NOW, log: { log() {}, warn() {} } }, { batchSize: 5, lanes: 4, idleMs: 5 });
    for (let i = 0; i < 200 && backlog.some(d => d.imagesPending); i++) await new Promise(r => setTimeout(r, 5));
    await worker.stop();
    assert.equal(backlog.filter(d => d.imagesPending).length, 0, 'whole backlog done');
    assert.equal(new Set(picked).size, picked.length, 'no product picked by two lanes');
    assert.equal(worker.totals.completed, 40);
    assert.ok(maxBusy > 5, `uploads from several lanes overlap (max ${maxBusy} at once)`);
    assert.ok(maxBusy <= 8, 'never more uploads at once than the rehoster allows');
  });

  test('worker settings: defaults, env overrides and caps', () => {
    assert.deepEqual(imageWorkerSettings({}), { batchSize: 200, lanes: 4, concurrency: 32 });
    assert.deepEqual(imageWorkerSettings({ SHOPPING_IMAGE_WORKER_BATCH: '500', SHOPPING_IMAGE_WORKER_LANES: '8', SHOPPING_IMAGE_WORKER_CONCURRENCY: '64' }), { batchSize: 500, lanes: 8, concurrency: 64 });
    assert.deepEqual(imageWorkerSettings({ SHOPPING_IMAGE_WORKER_BATCH: '99999', SHOPPING_IMAGE_WORKER_LANES: '0', SHOPPING_IMAGE_WORKER_CONCURRENCY: 'x' }), { batchSize: 2000, lanes: 4, concurrency: 32 });
  });
});

describe('trending searches catalog', () => {
  test('terms come from Noon trending URLs only', () => {
    assert.equal(trendingTerm('https://www.noon.com/uae-en/ts-ae-en-kids-sunscreen/'), 'kids sunscreen');
    assert.equal(trendingTerm('https://www.noon.com/uae-en/some-category/'), null);
    assert.deepEqual(termsFromSitemap('<loc>https://www.noon.com/uae-en/ts-ae-en-air-fryer/</loc><loc>https://www.noon.com/uae-en/ts-ae-en-air-fryer/</loc>'), ['air fryer']);
  });

  test('taxonomy: longest multi-word catalog search, then keyword rules, then the last-word noun; otherwise left out', () => {
    const c = (category: string, broadCategory: string, subCategory: string): CatalogCategory => ({ key: category.replace(/\W+/g, '-'), label: category, category, broadCategory, subCategory, count: 1, platforms: ['amazon'] });
    const lex = buildLexicon([
      c('robot vacuum', 'Home & Kitchen', 'Cleaning Appliances'), c('shoes', 'Fashion', 'Footwear'), c('tiger', 'Electronics', 'Gaming'),
    ]);
    assert.equal(taxonomyForTerm('xiaomi robot vacuum cleaner', lex)?.subCategory, 'Cleaning Appliances');
    assert.equal(taxonomyForTerm('onitsuka tiger shoes', lex)?.subCategory, 'Footwear');
    assert.equal(taxonomyForTerm('galaxy watch ultra', lex)?.subCategory, 'Wearables');
    assert.equal(taxonomyForTerm('gender reveal', lex), null);
    const { entries, unmatched } = buildTrendingCatalog(['onitsuka tiger shoes', 'gender reveal', 'shoes'], lex, new Set(['shoes']));
    assert.deepEqual([entries.map(e => e.category), unmatched], [['onitsuka tiger shoes'], ['gender reveal']]);
    assert.equal(entries[0].variants, false);
  });
});

describe('Scrape.do per-process cap', () => {
  test('SCRAPE_DO_PROCESS_MAX_CONCURRENCY holds a process to its cap and leaves the rest to others', async () => {
    assert.equal(scrapeDoProcessMax({ SCRAPE_DO_PROCESS_MAX_CONCURRENCY: '60' }), 60);
    assert.equal(scrapeDoProcessMax({}), undefined);
    const docs = new Map<string, any>();
    const store: BudgetStore = {
      async report(id, demand, running, at) { docs.set(id, { _id: id, demand, running, at }); },
      async readActive(since) { return [...docs.values()].filter(d => d.at >= since); },
      async remove(id) { docs.delete(id); }, async close() {},
    };
    const quiet = { log() {}, warn() {} };
    const grocery = createSharedBudget({ total: 190, store, id: 'grocery', now: () => 1, logger: quiet, autoStart: false, maxShare: 60 });
    const releases: Array<() => void> = [];
    const calls = Array.from({ length: 500 }, () => grocery.wrap(() => new Promise<void>(r => releases.push(r))));
    await new Promise(r => setImmediate(r));
    await grocery.sync();
    assert.equal(grocery.size, 60);
    assert.equal(docs.get('grocery').demand, 60, 'reports only what it may use');
    while (releases.length) { releases.splice(0).forEach(r => r()); await new Promise(r => setImmediate(r)); }
    await Promise.all(calls);
  });
});
