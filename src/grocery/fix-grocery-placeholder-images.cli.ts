/**
 * CLI: remove placeholder pictures from stored grocery products (src/grocery/placeholder-images.ts): Deliveroo's
 * "no photo" pattern, store logos used for every item (Nesto, Grandiose), Talabat's blank image and noon Minutes badge
 * icons. Found 23 Dec 2026 on about 4,900 products; new scrapes already leave them out. Stored images win over scraped
 * ones on merge, so the ones already stored stay until this runs.
 *
 * Per product:
 *   • placeholders are removed from images[] and from every offer's imageUrl;
 *   • a product left with no image takes the real picture of another of its offers (merged items of other stores);
 *   • a product with no real picture anywhere is left as it is and counted, unless --delete-imageless deletes it
 *     (new scrapes no longer store such items, so its prices would never be refreshed).
 *
 *   node --env-file=.env.prod dist/src/grocery/fix-grocery-placeholder-images.cli.js            # DRY RUN, writes nothing
 *   CONFIRM_PRODUCTION_DB=yes node --env-file=.env.prod dist/src/grocery/fix-grocery-placeholder-images.cli.js --apply
 *   ... --apply --delete-imageless                                                             # also deletes those
 *
 * Every write is guarded on the document's updatedAt, so a product refreshed in between is left alone; a second run
 * finds nothing to change.
 */
import { MongoClient } from 'mongodb';
import { assertSafeWriteTarget, getMongoConfig, redactMongoUri } from '../shared/db/mongo';
import { GROCERY_COLLECTIONS } from './db/grocery.collections';
import { PLACEHOLDER_IMAGE_HASHES, isPlaceholderImage, realImages } from './placeholder-images';

/** Mongo regex (images[] / retailers.imageUrl) that finds every candidate; isPlaceholderImage decides. */
export const PLACEHOLDER_QUERY_REGEX = [
  `(${[...PLACEHOLDER_IMAGE_HASHES].join('|')})\\.`,
  '/placeholder\\.(svg|png|jpe?g|webp|gif)',
  '\\.svg([?#]|$)',
  'nooncdn\\.com/.*/cms-[0-9]+x[0-9]+/',
  'nooncdn\\.com/rn/instant/icons/',
].join('|');

export type PlaceholderFix =
  | { kind: 'none' }
  | { kind: 'update'; images: string[]; retailers: any[]; fromOffer: boolean }
  | { kind: 'imageless' };

/** What to do with one stored product. */
export function planPlaceholderFix(doc: { images?: string[]; retailers?: any[] }): PlaceholderFix {
  const stored = doc.images ?? [];
  const offers = doc.retailers ?? [];
  const offerHas = offers.some(r => isPlaceholderImage(r?.imageUrl));
  if (!stored.some(isPlaceholderImage) && !offerHas) return { kind: 'none' };
  const retailers = offers.map(r => (isPlaceholderImage(r?.imageUrl) ? { ...r, imageUrl: null } : r));
  let images = realImages(stored);
  let fromOffer = false;
  if (!images.length) {
    const real = [...new Set(retailers.map(r => r?.imageUrl).filter((u): u is string => !!u))];
    if (!real.length) return { kind: 'imageless' };
    images = real.slice(0, 1);
    fromOffer = true;
  }
  return { kind: 'update', images, retailers, fromOffer };
}

export interface PlaceholderReport {
  scanned: number; cleaned: number; tookOfferImage: number; imageless: number;
  written: number; deleted: number; conflicts: number;
  byRetailer: Record<string, number>;
  examples: string[];
}

export async function fixPlaceholderImages(
  col: any,
  opts: { apply: boolean; deleteImageless?: boolean; batchSize?: number; log?: Pick<Console, 'log'> },
): Promise<PlaceholderReport> {
  const log = opts.log ?? console;
  const batchSize = opts.batchSize ?? 500;
  const rep: PlaceholderReport = { scanned: 0, cleaned: 0, tookOfferImage: 0, imageless: 0, written: 0, deleted: 0, conflicts: 0, byRetailer: {}, examples: [] };
  const query = { $or: [{ images: { $regex: PLACEHOLDER_QUERY_REGEX } }, { 'retailers.imageUrl': { $regex: PLACEHOLDER_QUERY_REGEX } }] };
  const cursor = col.find(query, { projection: { name: 1, images: 1, retailers: 1, updatedAt: 1 } });
  let ops: any[] = [];
  const flush = async () => {
    if (!ops.length) return;
    if (opts.apply) {
      const r = await col.bulkWrite(ops, { ordered: false });
      rep.written += r.modifiedCount;
      rep.deleted += r.deletedCount;
      rep.conflicts += ops.length - r.modifiedCount - r.deletedCount;
      log.log(`[grocery-placeholders] ${rep.written} cleaned, ${rep.deleted} deleted so far`);
    }
    ops = [];
  };
  const now = new Date();
  for await (const doc of cursor) {
    rep.scanned++;
    const fix = planPlaceholderFix(doc);
    if (fix.kind === 'none') continue;
    const rid = String(doc.retailers?.[0]?.retailerId ?? '?');
    rep.byRetailer[rid] = (rep.byRetailer[rid] ?? 0) + 1;
    const guard = { _id: doc._id, updatedAt: doc.updatedAt ?? null };
    if (fix.kind === 'imageless') {
      rep.imageless++;
      if (opts.deleteImageless) ops.push({ deleteOne: { filter: guard } });
    } else {
      rep.cleaned++;
      if (fix.fromOffer) rep.tookOfferImage++;
      if (rep.examples.length < 3) rep.examples.push(`${doc.name}: ${(doc.images ?? [])[0]} → ${fix.images[0]}`);
      ops.push({ updateOne: { filter: guard, update: { $set: { images: fix.images, retailers: fix.retailers, updatedAt: now } } } });
    }
    if (ops.length >= batchSize) await flush();
  }
  await flush();
  return rep;
}

async function main(argv: string[]) {
  const apply = argv.includes('--apply');
  const deleteImageless = argv.includes('--delete-imageless');
  if (deleteImageless && !apply) console.log('[grocery-placeholders] --delete-imageless only acts with --apply; counting only.');
  const { uri, dbName } = apply ? assertSafeWriteTarget() : getMongoConfig();
  console.log(`[grocery-placeholders] ${apply ? 'APPLY (writes)' : 'DRY RUN (read-only)'} → ${redactMongoUri(uri)} ${dbName}.${GROCERY_COLLECTIONS.products}`);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  try {
    await client.connect();
    const col = client.db(dbName).collection(GROCERY_COLLECTIONS.products);
    const rep = await fixPlaceholderImages(col, { apply, deleteImageless });
    console.log(`\n[grocery-placeholders] ${rep.scanned} products with a placeholder picture`);
    console.log(`  cleaned (a real picture is left):  ${rep.cleaned}  (of which took another store's picture: ${rep.tookOfferImage})`);
    console.log(`  no real picture anywhere:          ${rep.imageless}${deleteImageless ? ' → deleted' : ' → left as they are (--delete-imageless deletes them)'}`);
    console.log(`  by first store: ${Object.entries(rep.byRetailer).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    for (const e of rep.examples) console.log(`  e.g. ${e}`);
    if (apply) console.log(`[grocery-placeholders] written ${rep.written}, deleted ${rep.deleted}, left alone (changed in between): ${rep.conflicts}`);
    else console.log('\n[grocery-placeholders] nothing written. Run again with --apply.');
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(e => { console.error(`[grocery-placeholders] ${e?.message ?? e}`); process.exit(1); });
}
