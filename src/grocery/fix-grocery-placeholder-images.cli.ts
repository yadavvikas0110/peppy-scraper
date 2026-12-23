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
 *   ... --apply --borrow-images     # image-less products take the photo of a product with the same name and size
 *                                   (another grocery product first, then the shopping catalogue)
 *   ... --apply --delete-imageless                                                             # also deletes those
 *
 * Every write is guarded on the document's updatedAt, so a product refreshed in between is left alone; a second run
 * finds nothing to change.
 */
import { MongoClient } from 'mongodb';
import { assertSafeWriteTarget, getMongoConfig, redactMongoUri } from '../shared/db/mongo';
import { GROCERY_COLLECTIONS } from './db/grocery.collections';
import { isOwnS3Url } from '../utils/s3.util';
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
  | { kind: 'update'; images: string[]; retailers: any[]; fromOffer: boolean; borrowed?: boolean }
  | { kind: 'imageless' };

/** What to do with one stored product. */
/** Name key for borrowing a photo: same words and size, case and punctuation ignored. */
export const nameKey = (name: unknown): string => String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function planPlaceholderFix(doc: { images?: string[]; retailers?: any[] }, borrowed?: string): PlaceholderFix {
  const stored = doc.images ?? [];
  const offers = doc.retailers ?? [];
  const offerHas = offers.some(r => isPlaceholderImage(r?.imageUrl));
  if (!stored.some(isPlaceholderImage) && !offerHas) return { kind: 'none' };
  const retailers = offers.map(r => (isPlaceholderImage(r?.imageUrl) ? { ...r, imageUrl: null } : r));
  let images = realImages(stored);
  let fromOffer = false;
  if (!images.length) {
    const real = [...new Set(retailers.map(r => r?.imageUrl).filter((u): u is string => !!u))];
    if (!real.length) {
      if (!borrowed) return { kind: 'imageless' };
      return { kind: 'update', images: [borrowed], retailers, fromOffer: false, borrowed: true };
    }
    images = real.slice(0, 1);
    fromOffer = true;
  }
  return { kind: 'update', images, retailers, fromOffer };
}

export interface PlaceholderReport {
  scanned: number; cleaned: number; tookOfferImage: number; borrowed: number; imageless: number;
  written: number; deleted: number; conflicts: number;
  byRetailer: Record<string, number>;
  examples: string[];
}

export async function fixPlaceholderImages(
  col: any,
  opts: {
    apply: boolean; deleteImageless?: boolean; batchSize?: number; log?: Pick<Console, 'log'>;
    /** Real photo of another product with the same name key (see findBorrowableImages) */
    borrow?: Map<string, string>;
  },
): Promise<PlaceholderReport> {
  const log = opts.log ?? console;
  const batchSize = opts.batchSize ?? 500;
  const rep: PlaceholderReport = { scanned: 0, cleaned: 0, tookOfferImage: 0, borrowed: 0, imageless: 0, written: 0, deleted: 0, conflicts: 0, byRetailer: {}, examples: [] };
  const query = { $or: [{ images: { $regex: PLACEHOLDER_QUERY_REGEX } }, { 'retailers.imageUrl': { $regex: PLACEHOLDER_QUERY_REGEX } }] };
  const cursor = col.find(query, { projection: { name: 1, images: 1, retailers: 1, updatedAt: 1 } });
  cursor.maxTimeMS?.(10 * QUERY_MS);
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
    const fix = planPlaceholderFix(doc, opts.borrow?.get(nameKey(doc.name)));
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
      if (fix.borrowed) rep.borrowed++;
      if (rep.examples.length < 3) rep.examples.push(`${doc.name}: ${(doc.images ?? [])[0]} → ${fix.images[0]}`);
      ops.push({ updateOne: { filter: guard, update: { $set: { images: fix.images, retailers: fix.retailers, updatedAt: now } } } });
    }
    if (ops.length >= batchSize) await flush();
  }
  await flush();
  return rep;
}

const QUERY_MS = 60_000;

/**
 * For each image-less product: the real photo of another product with the same name key, from grocery_products, then
 * products_clean (exact name on its name index). Light on the database: each grocery document is read once, and the
 * shopping lookups go 200 names at a time through the index, with a time limit on every query.
 */
export async function findBorrowableImages(db: any, log: Pick<Console, 'log'> = console): Promise<Map<string, string>> {
  const col = db.collection(GROCERY_COLLECTIONS.products);
  const need = new Map<string, string>(); // name key → stored name
  const query = { $or: [{ images: { $regex: PLACEHOLDER_QUERY_REGEX } }, { 'retailers.imageUrl': { $regex: PLACEHOLDER_QUERY_REGEX } }] };
  for await (const d of col.find(query, { projection: { name: 1, images: 1, retailers: 1 } }).maxTimeMS(10 * QUERY_MS)) {
    if (planPlaceholderFix(d).kind === 'imageless' && d.name) need.set(nameKey(d.name), d.name);
  }
  const found = new Map<string, string>();
  if (!need.size) return found;
  for await (const d of col.find({}, { projection: { name: 1, images: 1 } }).batchSize(2000).maxTimeMS(20 * QUERY_MS)) {
    const k = nameKey(d.name);
    if (!need.has(k) || found.has(k)) continue;
    const real = realImages(d.images).find(isOwnS3Url); // our S3 copy only, never a retailer URL
    if (real) found.set(k, real);
  }
  log.log(`[grocery-placeholders] borrow: ${need.size} image-less names, ${found.size} found in grocery`);
  // Shopping names are written "X 400g" or "X, 400g": try both
  const variants = new Map<string, string>();
  for (const [k, name] of need) {
    if (found.has(k)) continue;
    for (const v of [name, name.replace(/, ([^,]+)$/, ' $1'), name.replace(/, ([^,]+)$/, ' - $1')]) variants.set(v, k);
  }
  const names = [...variants.keys()];
  const shop = db.collection('products_clean');
  let fromShop = 0;
  for (let i = 0; i < names.length; i += 200) {
    const rows = await shop.find({ name: { $in: names.slice(i, i + 200) } }, { projection: { name: 1, images: 1 } }).maxTimeMS(QUERY_MS).toArray();
    for (const p of rows) {
      const k = variants.get(p.name);
      const real = realImages(p.images).find(isOwnS3Url);
      if (k && real && !found.has(k)) { found.set(k, real); fromShop++; }
    }
    await new Promise(r => setTimeout(r, 200));
  }
  log.log(`[grocery-placeholders] borrow: ${fromShop} more found in the shopping catalogue`);
  return found;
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
    const db = client.db(dbName);
    const col = db.collection(GROCERY_COLLECTIONS.products);
    const borrow = argv.includes('--borrow-images') ? await findBorrowableImages(db) : undefined;
    const rep = await fixPlaceholderImages(col, { apply, deleteImageless, borrow });
    console.log(`\n[grocery-placeholders] ${rep.scanned} products with a placeholder picture`);
    console.log(`  cleaned (a real picture is left):  ${rep.cleaned}  (of which took another store's picture: ${rep.tookOfferImage})`);
    if (borrow) console.log(`  took the photo of a same-name product: ${rep.borrowed}`);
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
