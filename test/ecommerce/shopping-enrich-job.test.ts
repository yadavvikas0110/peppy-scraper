/// <reference types="node" />
/**
 * Background enrichment: daily credit cap, selection and leasing, building the update from product pages,
 * cross-retailer merges for price comparison (and their undo on conflicts), and the gallery replacement.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import {
  buildEnrichBundle, dueFilter, enrichJobSettings, mergeCandidateQuery, mergeIntoSurvivor, MergeStore, pickMergePartner, settleUnfinishedMerges,
  planMerge, retryAt, runEnrichPass, uaeDay, EnrichJobDeps, DEFAULT_ENRICH_CATEGORIES,
} from '../../src/shopping/shopping-enrich-job';
import { mergeProduct, toMongoProduct } from '../../src/cron/push-pipeline';
import { parseEnrichAutoOptions, enrichArgsFor } from '../../src/shopping/shopping-enrich.control';
import { EXIT_FOR_END } from '../../src/shopping/shopping-enrich-job.cli';
import type { ProductData } from '../../src/parsers/types';

const NOW = new Date('2026-12-11T08:00:00.000Z');
/** Deep copy that keeps ObjectId and Date (structuredClone turns an ObjectId into a plain object). */
function clone<T>(v: T): T {
  if (v instanceof ObjectId || v === null || typeof v !== 'object') return v;
  if (v instanceof Date) return new Date(v.getTime()) as any;
  if (Array.isArray(v)) return v.map(clone) as any;
  return Object.fromEntries(Object.entries(v as any).map(([k, x]) => [k, clone(x)])) as any;
}
const CDN = 'https://cdn.peppy.test/products/images/';
const own = (u: string) => u.startsWith(CDN);

function page(extra: Partial<ProductData> = {}): ProductData {
  return {
    productName: 'Philips Airfryer XXL HD9650', productUrl: 'https://www.amazon.ae/dp/B0AIRFRY01', imageUrl: 'https://m.media-amazon.com/a1.jpg',
    imageUrls: ['https://m.media-amazon.com/a1.jpg', 'https://m.media-amazon.com/a2.jpg', 'https://m.media-amazon.com/a3.jpg'],
    price: 899, currency: 'AED', ratings: 4.6, reviewCount: 1200, description: 'Rapid air technology. 7.3 L.', inStock: true,
    category: 'q', brand: 'Philips', gtin: '8710103990321', ...extra,
  };
}
const listingDoc = (extra: any = {}) => ({
  _id: new ObjectId('6b1b00000000000000000001'), name: 'Airfryer XXL HD9650 Black', category: 'Home & Kitchen', subcategory: 'Kitchen Appliances',
  images: ['https://m.media-amazon.com/card.jpg'], tags: ['kitchen'], updatedAt: new Date('2026-12-10T00:00:00Z'),
  retailers: [{ retailerId: 'amazon', productUrl: 'https://www.amazon.ae/dp/B0AIRFRY01', externalId: 'B0AIRFRY01', price: 899, detailLevel: 'listing', imageUrl: 'https://m.media-amazon.com/card.jpg' }],
  ...extra,
});

describe('settings and selection', () => {
  test('defaults, overrides and refused values', () => {
    const s = enrichJobSettings({});
    assert.deepEqual([s.dailyCredits, s.minAccountCredits, s.concurrency, s.passMinutes, s.merge, s.maxAttempts], [50_000, 50_000, 16, 60, true, 3]);
    assert.deepEqual(s.categories, DEFAULT_ENRICH_CATEGORIES);
    assert.equal(enrichJobSettings({ SHOPPING_ENRICH_MERGE: 'false', SHOPPING_ENRICH_CATEGORIES: 'Electronics, Office' }).merge, false);
    assert.deepEqual(enrichJobSettings({ SHOPPING_ENRICH_CATEGORIES: 'Electronics, Office' }).categories, ['Electronics', 'Office']);
    assert.equal(enrichJobSettings({ SHOPPING_ENRICH_DAILY_CREDITS: '100' }, { dailyCredits: 7 }).dailyCredits, 7);
    assert.throws(() => enrichJobSettings({ SHOPPING_ENRICH_JOB_CONCURRENCY: '0' }), /SHOPPING_ENRICH_JOB_CONCURRENCY/);
  });

  test('due = still a search-card offer, and never tried or retry time reached', () => {
    assert.deepEqual(dueFilter(NOW), { 'retailers.detailLevel': 'listing', $or: [{ enrichNextAt: null }, { enrichNextAt: { $lte: NOW } }] });
  });

  test('retry: 6 h, 24 h, then 30 days; a removed listing waits 30 days at once', () => {
    const h = (d: Date) => (d.getTime() - NOW.getTime()) / 3600e3;
    assert.deepEqual([retryAt(NOW, 1, 3, false), retryAt(NOW, 2, 3, false), retryAt(NOW, 3, 3, false), retryAt(NOW, 1, 3, true)].map(h), [6, 24, 720, 720]);
  });

  test('UAE day boundary', () => {
    assert.equal(uaeDay(new Date('2026-12-10T19:59:59Z')), '2026-12-10');
    assert.equal(uaeDay(new Date('2026-12-10T20:00:00Z')), '2026-12-11');
  });

  test('24/7 loop options and exit codes', () => {
    assert.deepEqual(parseEnrichAutoOptions({ dailyCredits: 20000 }), { options: { dailyCredits: 20000 } });
    assert.ok('error' in parseEnrichAutoOptions({ dailyCredits: -1 }));
    assert.deepEqual(enrichArgsFor({ dailyCredits: 0 }), ['--daily-credits', '0']);
    assert.deepEqual([EXIT_FOR_END.daily_cap, EXIT_FOR_END.nothing_due, EXIT_FOR_END.time_limit, EXIT_FOR_END.account_error], [4, 4, 0, 3]);
  });
});

describe('update from the product page', () => {
  test('page data: description, brand, barcode, full gallery, rating; offer is page-level and keeps the stored listing id', () => {
    const doc = listingDoc();
    const b = buildEnrichBundle(doc, [{ site: 'amazon', data: { ...page(), productUrl: doc.retailers[0].productUrl } }]);
    assert.equal(b.description, 'Rapid air technology. 7.3 L.');
    assert.equal(b.brand, 'Philips');
    assert.equal(b.images.length, 3);
    assert.equal(b.tags.length, 0, 'no OpenAI tagging: the stored tags are kept by the merge');
    assert.equal(b.broadCategory, 'Home & Kitchen');
    const offer = b.retailers[0];
    assert.equal(offer.externalId, 'B0AIRFRY01');
    assert.equal(offer.gtin, '8710103990321');
    assert.equal(offer.detailLevel, undefined);
    const p = toMongoProduct(b)!;
    assert.deepEqual(p.gtins, ['8710103990321']);
  });

  test('merged into the stored document: card offer becomes page-level, gallery replaces the card image, tags kept', () => {
    const doc = listingDoc({ images: [`${CDN}card.jpg`], retailers: [{ ...listingDoc().retailers[0], imageUrl: `${CDN}card.jpg` }] });
    const b = buildEnrichBundle(doc, [{ site: 'amazon', data: page({ imageUrls: [`${CDN}g1.jpg`, `${CDN}g2.jpg`], imageUrl: `${CDN}g1.jpg` }) }]);
    const set: any = mergeProduct(doc, toMongoProduct(b)!, NOW, { isOwnImage: own, preferPageGallery: true });
    assert.deepEqual(set.images, [`${CDN}g1.jpg`, `${CDN}g2.jpg`], 'the uploaded card copy is not shown next to the gallery');
    assert.equal(set.retailers[0].detailLevel, undefined);
    assert.equal(set.description, 'Rapid air technology. 7.3 L.');
    assert.deepEqual(set.tags, ['kitchen']);
    assert.equal(set.name, doc.name, 'the stored title stays');
    const appended: any = mergeProduct(doc, toMongoProduct(b)!, NOW, { isOwnImage: own });
    assert.deepEqual(appended.images, [`${CDN}card.jpg`, `${CDN}g1.jpg`, `${CDN}g2.jpg`], 'without the option: old behaviour');
  });
});

describe('price comparison merge', () => {
  const amazon = () => ({
    _id: new ObjectId('6b1b00000000000000000002'), name: 'Philips Airfryer XXL HD9650/90 Black', brand: 'Philips', category: 'Home & Kitchen',
    gtins: ['8710103990321'], matchKeys: ['philips|hd9650'], images: [`${CDN}a.jpg`], tags: ['kitchen'], rating: 4.6, reviewCount: 1200,
    retailers: [{ retailerId: 'amazon', price: 899, stockStatus: 'available', externalId: 'B0AIRFRY01' }], createdAt: new Date('2026-12-01'), updatedAt: new Date('2026-12-10T01:00:00Z'),
  });
  const noon = (extra: any = {}) => ({
    _id: new ObjectId('6b1b00000000000000000009'), name: 'Philips Airfryer XXL HD9650 Black', category: 'Home & Kitchen',
    images: ['https://f.nooncdn.com/n.jpg'], imagesPending: true, tags: ['appliances'], rating: 4.4, reviewCount: 90,
    retailers: [{ retailerId: 'noon', price: 849, stockStatus: 'available', externalId: 'N123' }], createdAt: new Date('2026-12-10'), updatedAt: new Date('2026-12-10T02:00:00Z'),
    ...extra,
  });

  test('candidates are found by barcode or brand + model key', () => {
    const q: any = mergeCandidateQuery(amazon());
    assert.deepEqual(q.$or.map((c: any) => Object.keys(c)[0]), ['gtins', 'retailers.gtin', 'matchKeys']);
    assert.equal(mergeCandidateQuery({ ...amazon(), category: 'Groceries' }), null);
    assert.equal(mergeCandidateQuery({ _id: 1, name: 'Plain mug' }), null, 'nothing to match on: no query');
  });

  test('same barcode on another retailer → merge; same model by brand/title → merge; other variant, same retailer or wild price → no', () => {
    assert.equal(String(pickMergePartner(amazon(), [noon({ gtins: ['8710103990321'] })])?._id), String(noon()._id));
    assert.equal(String(pickMergePartner(amazon(), [noon()])?._id), String(noon()._id), 'guarded brand + model match');
    assert.equal(pickMergePartner(amazon(), [noon({ name: 'Philips Airfryer XXL HD9650 Protective Cover' })]), null, 'accessory');
    assert.equal(pickMergePartner(amazon(), [noon({ name: 'Philips Airfryer XXL HD9650 Replacement Basket', retailers: [{ retailerId: 'noon', price: 120, stockStatus: 'available' }] })]), null, 'part at a fraction of the price');
    assert.equal(pickMergePartner(amazon(), [noon({ name: 'Philips Airfryer XL HD9270 Black' })]), null, 'other model');
    assert.equal(pickMergePartner(amazon(), [noon({ gtins: ['8710103990321'], retailers: [{ retailerId: 'amazon', price: 849, externalId: 'B0OTHER' }] })]), null, 'same retailer');
    assert.equal(pickMergePartner(amazon(), [noon({ retailers: [{ retailerId: 'noon', price: 99, stockStatus: 'available' }] })]), null, 'price 9× apart');
  });

  test('merge plan: both offers, comparison pricing, best rating, galleries and tags combined, re-mapped', () => {
    const set: any = planMerge(amazon(), noon(), NOW);
    assert.deepEqual(set.retailers.map((r: any) => r.retailerId), ['amazon', 'noon']);
    assert.deepEqual([set.lowestPrice, set.highestPrice], [849, 899]);
    assert.deepEqual([set.rating, set.reviewCount], [4.6, 1200]);
    assert.deepEqual(set.images, [`${CDN}a.jpg`, 'https://f.nooncdn.com/n.jpg']);
    assert.equal(set.imagesPending, true, 'the image worker uploads the other retailer\'s image');
    assert.deepEqual(set.tags, ['kitchen', 'appliances']);
    assert.equal(set.ingestMappingStatus, 'pending');
    assert.equal(set.isTrending, true, 'two retailers + good rating');
    assert.equal(set.createdAt.toISOString(), new Date('2026-12-01').toISOString());
  });

  function memoryStore(docs: any[]) {
    const products = new Map(docs.map(d => [String(d._id), clone(d)]));
    const merges = new Map<string, any>();
    const claims: any[] = [];
    let interfere: ((id: string) => void) | null = null;
    const store: MergeStore = {
      products: {
        async findOne(f: any) { const d = products.get(String(f._id)); return d ? clone(d) : null; },
        async updateOne(f: any, u: any) {
          interfere?.(String(f._id));
          const d = products.get(String(f._id));
          if (!d || +(d.updatedAt ?? 0) !== +(f.updatedAt ?? 0)) return { matchedCount: 0 };
          Object.assign(d, u.$set); return { matchedCount: 1 };
        },
        async deleteOne(f: any) {
          const d = products.get(String(f._id));
          if (!d || +(d.updatedAt ?? 0) !== +(f.updatedAt ?? 0)) return { deletedCount: 0 };
          products.delete(String(f._id)); return { deletedCount: 1 };
        },
        async insertOne(d: any) { products.set(String(d._id), clone(d)); },
      },
      merges: {
        async insertOne(d: any) { if (merges.has(d._id)) throw new Error('E11000'); merges.set(d._id, d); },
        async updateOne(f: any, u: any) { Object.assign(merges.get(f._id) ?? {}, u.$set); },
        async deleteOne(f: any) { merges.delete(f._id); },
        find(f: any) { return { toArray: async () => [...merges.values()].filter(r => r.state === f.state && r.at < f.at.$lt) }; },
      },
      claims: { async updateMany(f: any, u: any) { claims.push([String(f.productId), String(u.$set.productId)]); } },
    };
    return { store, products, merges, claims, setInterfere: (fn: typeof interfere) => { interfere = fn; } };
  }

  test('merges into the OLDER document, records the removed one, moves listing claims', async () => {
    const m = memoryStore([amazon(), noon()]);
    const r = await mergeIntoSurvivor(m.store, noon(), amazon(), NOW, 'gtin');
    assert.equal(r.merged, true);
    assert.deepEqual([...m.products.keys()], [String(amazon()._id)]);
    const rec = m.merges.get(String(noon()._id));
    assert.equal(String(rec.into), String(amazon()._id));
    assert.equal(rec.loser.name, noon().name, 'full snapshot kept for undo and redirects');
    assert.deepEqual(m.claims, [[String(noon()._id), String(amazon()._id)]]);
    assert.equal(m.products.get(String(amazon()._id)).retailers.length, 2);
  });

  test('a document changed meanwhile is not merged; a survivor that never accepts gets the loser back', async () => {
    const changed = memoryStore([amazon(), noon()]);
    const r1 = await mergeIntoSurvivor(changed.store, amazon(), { ...noon(), updatedAt: new Date('2026-01-01') }, NOW, 'gtin');
    assert.equal(r1.merged, true, 'the loser is re-read, so a stale copy in hand is fine');

    const busy = memoryStore([amazon(), noon()]);
    busy.setInterfere(id => { const d = busy.products.get(id); if (d && id === String(amazon()._id)) d.updatedAt = new Date(Date.now() + Math.random() * 1e6); });
    const r2 = await mergeIntoSurvivor(busy.store, amazon(), noon(), NOW, 'gtin');
    assert.deepEqual(r2, { merged: false, reason: 'survivor_changed' });
    assert.equal(busy.products.size, 2, 'loser restored');
    assert.equal(busy.products.get(String(noon()._id)).name, noon().name);
    assert.equal(busy.merges.size, 0, 'no merge record left behind');
  });
  test("the other retailer's images are uploaded to S3 before the merge; a failed upload goes to the image worker", async () => {
    const carrefourImg = 'https://cdn.mafrservices.com/pim-content/UAE/media/product/1/x.jpg';
    const withOffer = (extra: any = {}) => noon({ imagesPending: undefined, images: ['https://f.nooncdn.com/n.jpg', carrefourImg],
      retailers: [{ retailerId: 'noon', price: 849, stockStatus: 'available', externalId: 'N123', imageUrl: carrefourImg }], ...extra });
    const uploaded: string[][] = [];
    const ok = memoryStore([amazon(), withOffer()]);
    ok.store.images = {
      isOwn: u => u.startsWith(CDN),
      async rehost(urls) { uploaded.push(urls); return new Map(urls.map(u => [u, `${CDN}s3-${urls.indexOf(u)}.jpg`])); },
    };
    assert.equal((await mergeIntoSurvivor(ok.store, amazon(), withOffer(), NOW, 'gtin')).merged, true);
    const d = ok.products.get(String(amazon()._id));
    assert.deepEqual(uploaded, [['https://f.nooncdn.com/n.jpg', carrefourImg]], 'only images not on S3, each once');
    assert.ok(d.images.every((u: string) => u.startsWith(CDN)), 'gallery all on S3');
    assert.ok(d.retailers.every((r: any) => !r.imageUrl || r.imageUrl.startsWith(CDN)), 'offer images on S3');
    assert.equal(d.imagesPending, undefined, 'nothing left for the worker');
    assert.equal(ok.merges.get(String(withOffer()._id)).loser.images[1], carrefourImg, 'snapshot keeps the original for undo');

    const half = memoryStore([amazon(), withOffer()]);
    half.store.images = { isOwn: u => u.startsWith(CDN), async rehost(urls) { return new Map([[urls[0], `${CDN}s3.jpg`]]); } };
    await mergeIntoSurvivor(half.store, amazon(), withOffer(), NOW, 'gtin');
    const h = half.products.get(String(amazon()._id));
    assert.equal(h.imagesPending, true, 'the failed one is uploaded later by the image worker');
    assert.ok(h.images.includes(carrefourImg));

    const down = memoryStore([amazon(), withOffer()]);
    down.store.images = { isOwn: u => u.startsWith(CDN), async rehost() { throw new Error('S3 down'); } };
    assert.equal((await mergeIntoSurvivor(down.store, amazon(), withOffer(), NOW, 'gtin')).merged, true, 'an upload error never blocks the merge');
    assert.equal(down.products.get(String(amazon()._id)).imagesPending, true);
  });

  describe('interrupted merges', () => {
    const LATER = new Date(NOW.getTime() + 60 * 60_000);
    const same = (d: any, f: any) => Object.entries(f).every(([k, v]) => (v instanceof Date ? +(d[k] ?? 0) === +v : v === null ? d[k] == null : String(d[k]) === String(v)));

    /** Products and merge records in memory; `failOn` makes one operation fail before or after it reached the database. */
    function store(docs: any[], failOn?: { op: string; after: boolean; times: number }) {
      const products = new Map(docs.map(d => [String(d._id), clone(d)]));
      const merges = new Map<string, any>();
      let left = failOn?.times ?? 0;
      const step = async <T>(op: string, fn: () => T): Promise<T> => {
        if (failOn && (op === failOn.op || failOn.op === '*') && left > 0) {
          left--;
          if (failOn.after) fn();
          throw new Error('connection closed');
        }
        return fn();
      };
      const find = (f: any) => [...products.values()].find(d => same(d, f));
      const s: MergeStore = {
        products: {
          findOne: f => step('findOne', () => { const d = find(f); return d ? clone(d) : null; }),
          updateOne: (f, u: any) => step('update', () => { const d = find(f); if (d) Object.assign(d, u.$set); return { matchedCount: d ? 1 : 0 }; }),
          deleteOne: f => step('delete', () => { const d = find(f); if (d) products.delete(String(d._id)); return { deletedCount: d ? 1 : 0 }; }),
          insertOne: (d: any) => step('insert', () => { products.set(String(d._id), clone(d)); }),
        },
        merges: {
          insertOne: async (d: any) => { if (merges.has(d._id)) throw new Error('E11000'); merges.set(d._id, clone(d)); },
          updateOne: async (f: any, u: any) => { Object.assign(merges.get(f._id) ?? {}, u.$set); },
          deleteOne: async (f: any) => { merges.delete(f._id); },
          find: (f: any) => ({ toArray: async () => [...merges.values()].filter(r => r.state === f.state && r.at < f.at.$lt) }),
        },
      };
      return { s, products, merges };
    }
    /** Every retailer offer is stored exactly once */
    const offers = (m: ReturnType<typeof store>) => [...m.products.values()].flatMap(d => d.retailers.map((r: any) => r.retailerId)).sort();

    for (const op of ['delete', 'update']) for (const after of [false, true]) {
      test(`${op} fails ${after ? 'after' : 'before'} reaching the database: no offer is lost`, async () => {
        const m = store([amazon(), noon()], { op, after, times: 1 });
        const r = await mergeIntoSurvivor(m.s, amazon(), noon(), NOW, 'gtin');
        assert.deepEqual(offers(m), ['amazon', 'noon']);
        const mergedNow = op === 'update' && after;
        assert.equal(r.merged, mergedNow);
        assert.equal(m.products.size, mergedNow ? 1 : 2);
        assert.deepEqual([...m.merges.values()].map(x => x.state), mergedNow ? ['done'] : []);
      });
    }

    test('the database stays away: the next pass settles the merge', async () => {
      const m = store([amazon(), noon()]);
      let down = false;
      const products = m.s.products;
      const flaky: MergeStore = { ...m.s, products: {
        findOne: f => (down ? Promise.reject(new Error('down')) : products.findOne(f)),
        updateOne: () => { down = true; return Promise.reject(new Error('down')); },
        deleteOne: products.deleteOne, insertOne: products.insertOne,
      } };
      await assert.rejects(mergeIntoSurvivor(flaky, amazon(), noon(), NOW, 'gtin'));
      assert.deepEqual(offers(m), ['amazon'], 'the noon product only exists in the merge record now');

      assert.equal(await settleUnfinishedMerges(m.s, new Date(NOW.getTime() + 60_000)), 0, 'a young record may be another process at work');
      assert.equal(await settleUnfinishedMerges(m.s, LATER), 1);
      assert.deepEqual(offers(m), ['amazon', 'noon']);
      assert.equal(m.merges.size, 0);
      assert.equal(m.products.get(String(noon()._id)).name, noon().name);
    });

    test('one record that cannot be settled does not hold up the others', async () => {
      const m = store([amazon()]);
      const at = new Date(NOW.getTime() - 60 * 60_000);
      m.merges.set('broken', { _id: 'broken', into: amazon()._id, at, state: 'started' });
      m.merges.set(String(noon()._id), { _id: String(noon()._id), into: amazon()._id, at, state: 'started', loser: noon() });
      const failed: string[] = [];
      assert.equal(await settleUnfinishedMerges(m.s, LATER, id => failed.push(id)), 1);
      assert.deepEqual(failed, ['broken']);
      assert.deepEqual(offers(m), ['amazon', 'noon']);
      assert.deepEqual([...m.merges.keys()], ['broken'], 'kept, so that it can be looked at');
    });

    test('settling leaves finished records alone, old ones without a state included', async () => {
      const m = store([amazon()]);
      m.merges.set('old', { _id: 'old', into: amazon()._id, at: new Date('2026-12-01'), loser: noon() });
      assert.equal(await settleUnfinishedMerges(m.s, LATER), 0);
      assert.deepEqual(offers(m), ['amazon']);
    });

    test('a merged canonical variant is replaced, so its group stays visible', async () => {
      const family = { variantGroupId: 'g1' };
      const sibling = noon({ _id: 'ffffffffffffffffffffffff', name: 'Sibling', ...family, isVariantCanonical: false, ingestMappingStatus: 'mapped' });
      const m = store([amazon(), noon({ ...family, isVariantCanonical: true }), sibling]);
      assert.equal((await mergeIntoSurvivor(m.s, amazon(), noon(), NOW, 'gtin')).merged, true);
      const s = m.products.get(String(sibling._id));
      assert.deepEqual([s.isVariantCanonical, s.ingestMappingStatus], [true, 'pending']);

      const other = store([amazon(), noon({ ...family, isVariantCanonical: false }), { ...sibling, isVariantCanonical: false }]);
      await mergeIntoSurvivor(other.s, amazon(), noon(), NOW, 'gtin');
      assert.equal(other.products.get(String(sibling._id)).isVariantCanonical, false, 'only a canonical one needs a replacement');
    });
  });
});

describe('enrichment pass', () => {
  function fakeDeps(docs: any[], opts: { creditsPerPage?: number; notFound?: Set<string>; accountLeft?: number | null; spent?: number } = {}) {
    const products = new Map(docs.map(d => [String(d._id), clone(d)]));
    let credits = 0;
    const daily: Record<string, any> = {};
    let pushes = 0;
    const deps: EnrichJobDeps = {
      products: {
        find(filter: any, o: any = {}) {
          return { toArray: async () => {
            const due = [...products.values()].filter(d => {
              if (filter._id?.$ne) return String(d._id) !== String(filter._id.$ne);
              const listing = (d.retailers ?? []).some((r: any) => r.detailLevel === 'listing');
              const at = d.enrichNextAt;
              return listing && (at == null || at <= NOW) && (!filter.category || d.category === filter.category);
            });
            return clone(due.slice(0, o.limit ?? 100));
          } };
        },
        async findOne(f: any) { const d = products.get(String(f._id)); return d ? clone(d) : null; },
        async updateOne(f: any, u: any) {
          const d = products.get(String(f._id));
          if (!d) return { matchedCount: 0 };
          if (f.$or && !(d.enrichNextAt == null || d.enrichNextAt <= NOW)) return { matchedCount: 0 };
          Object.assign(d, u.$set ?? {});
          for (const [k, v] of Object.entries(u.$inc ?? {})) d[k] = (d[k] ?? 0) + (v as number);
          for (const k of Object.keys(u.$unset ?? {})) delete d[k];
          return { matchedCount: 1 };
        },
      },
      async scrapeProduct(url) {
        credits += opts.creditsPerPage ?? 5;
        if (opts.notFound?.has(url)) throw Object.assign(new Error('gone'), { name: 'ScrapeDoNotFoundError' });
        return page({ productUrl: url });
      },
      async rehost() {},
      async push(bundles) {
        pushes++;
        for (const b of bundles) for (const d of products.values()) {
          if (d.retailers.some((r: any) => r.productUrl === b.retailers[0].productUrl)) {
            d.retailers = d.retailers.map((r: any) => ({ ...r, detailLevel: undefined }));
            d.description = b.description;
          }
        }
        return { updated: bundles.length, errors: [] };
      },
      creditsUsed: () => credits,
      daily: {
        async spent(day) { return daily[day]?.credits ?? opts.spent ?? 0; },
        async add(day, inc) { daily[day] ??= { credits: opts.spent ?? 0 }; for (const [k, v] of Object.entries(inc)) daily[day][k] = (daily[day][k] ?? 0) + (v as number); },
      },
      accountCredits: async () => opts.accountLeft ?? null,
      now: () => NOW,
      shouldStop: () => false,
      log: { log() {}, warn() {} },
    };
    return { deps, products, daily, pushes: () => pushes };
  }
  const mk = (i: number, category = 'Electronics') => listingDoc({
    _id: new ObjectId(`6b1b0000000000000000${String(100 + i).padStart(4, '0')}`), category,
    retailers: [{ retailerId: 'amazon', productUrl: `https://www.amazon.ae/dp/B0TEST${String(i).padStart(4, '0')}`, price: 10, detailLevel: 'listing' }],
  });
  const settings = (extra: any = {}) => enrichJobSettings({}, { concurrency: 2, merge: false, ...extra });

  test('enriches due products, priority categories first, then reports nothing due; credits counted per UAE day', async () => {
    const f = fakeDeps([mk(1, 'Fashion'), mk(2, 'Electronics'), mk(3, 'Electronics')]);
    const order: string[] = [];
    const scrape = f.deps.scrapeProduct;
    f.deps.scrapeProduct = async url => { order.push(url.slice(-4)); return scrape(url); };
    const r = await runEnrichPass(f.deps, settings());
    assert.equal(r.end, 'nothing_due');
    assert.equal(r.enriched, 3);
    assert.deepEqual(order.slice(0, 2).sort(), ['0002', '0003'], 'Electronics before Fashion');
    assert.equal(f.daily['2026-12-11'].credits, 15);
    assert.equal(f.daily['2026-12-11'].enriched, 3);
    const done = f.products.get(String(mk(2)._id));
    assert.ok(done.enrichedAt);
    assert.equal(done.enrichNextAt, undefined);
    assert.equal(done.description, 'Rapid air technology. 7.3 L.');
  });

  test('stops at the daily credit cap and leaves the rest for tomorrow', async () => {
    const f = fakeDeps(Array.from({ length: 20 }, (_, i) => mk(i)), { creditsPerPage: 10 });
    const r = await runEnrichPass(f.deps, settings({ dailyCredits: 50, concurrency: 1 }));
    assert.equal(r.end, 'daily_cap');
    assert.equal(r.enriched, 5);
    assert.equal(r.spentToday, 50);
    const already = fakeDeps([mk(1)], { spent: 50_000 });
    const r2 = await runEnrichPass(already.deps, settings());
    assert.deepEqual([r2.end, r2.picked], ['daily_cap', 0], 'cap already used today by another process');
  });

  test('stops when the Scrape.do account is below the floor', async () => {
    const f = fakeDeps([mk(1)], { accountLeft: 10_000 });
    const r = await runEnrichPass(f.deps, settings());
    assert.deepEqual([r.end, r.picked], ['account_floor', 0]);
  });

  test('a removed listing is parked for 30 days; a failure retries in 6 h', async () => {
    const f = fakeDeps([mk(1), mk(2)], { notFound: new Set(['https://www.amazon.ae/dp/B0TEST0001']) });
    const push = f.deps.push;
    f.deps.push = async b => (b[0].retailers[0].productUrl?.endsWith('0002') ? { updated: 0, errors: ['conflict'] } : push(b));
    const r = await runEnrichPass(f.deps, settings());
    assert.deepEqual([r.notFound, r.failed, r.enriched], [1, 1, 0]);
    const gone = f.products.get(String(mk(1)._id));
    const busy = f.products.get(String(mk(2)._id));
    assert.equal((gone.enrichNextAt - +NOW) / 3600e3, 720);
    assert.equal((busy.enrichNextAt - +NOW) / 3600e3, 6);
    assert.equal(gone.enrichAttempts, 1);
  });

  test('after enrichment the same product from another retailer is merged in (price comparison)', async () => {
    const mine = listingDoc({ _id: new ObjectId('6b1b00000000000000000003'), category: 'Home & Kitchen' });
    const other = {
      _id: new ObjectId('6b1b00000000000000000001'), name: 'Philips Airfryer XXL HD9650 Black', category: 'Home & Kitchen',
      gtins: ['8710103990321'], retailers: [{ retailerId: 'noon', price: 849, stockStatus: 'available' }], updatedAt: new Date('2026-12-09'),
    };
    const f = fakeDeps([mine, other]);
    const push = f.deps.push;
    f.deps.push = async b => { const r = await push(b); const d = f.products.get(String(mine._id)); d.gtins = ['8710103990321']; d.brand = 'Philips'; return r; };
    const merges: any[] = [];
    f.deps.merge = {
      products: {
        findOne: f.deps.products.findOne,
        updateOne: async (flt: any, u: any) => { const d = f.products.get(String(flt._id)); if (!d) return { matchedCount: 0 }; Object.assign(d, u.$set); return { matchedCount: 1 }; },
        deleteOne: async (flt: any) => ({ deletedCount: f.products.delete(String(flt._id)) ? 1 : 0 }),
        insertOne: async (d: any) => { f.products.set(String(d._id), d); },
      },
      merges: { insertOne: async (d: any) => { merges.push(d); }, updateOne: async () => {}, deleteOne: async () => {}, find: () => ({ toArray: async () => [] }) },
    };
    const r = await runEnrichPass(f.deps, settings({ merge: true }));
    assert.deepEqual([r.enriched, r.merged], [1, 1]);
    assert.deepEqual([...f.products.keys()], [String(other._id)], 'kept the older document');
    assert.deepEqual(f.products.get(String(other._id)).retailers.map((x: any) => x.retailerId).sort(), ['amazon', 'noon']);
    assert.equal(String(merges[0].into), String(other._id));
    assert.equal(f.daily['2026-12-11'].merged, 1);
  });
});
