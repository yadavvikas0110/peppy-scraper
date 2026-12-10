/**
 * Fills retailers[].externalId (ASIN / SKU) and retailers[].canonicalUrl on stored products so the
 * push pipeline can match them by marketplace identity, and reports products that already share a
 * listing (existing duplicates) for manual review. It never merges or deletes products and never
 * sets stock status (legacy offers carry no stock evidence to derive it from).
 *
 * Usage (targets MONGODB_URI / MONGODB_DB — check which database before running live):
 *   npm run ecommerce:identity-backfill -- --dry-run
 *   npm run ecommerce:identity-backfill
 */
import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { canonicalProductUrl, marketplaceIdFor } from '../services/product-identity';
import { assertSafeWriteTarget, closeMongo, getMongoDb } from '../shared/db/mongo';

export interface IdentityBackfillResult {
  scanned: number;
  updated: number;
  conflicts: number;
  duplicateGroups: Array<{ key: string; productIds: string[]; names: string[] }>;
}

/** Retailers with identity fields filled in, or null when nothing changes. */
export function withIdentity(retailers: any[]): any[] | null {
  let changed = false;
  const next = retailers.map(r => {
    const externalId = r.externalId ?? marketplaceIdFor(r.retailerId, r.productUrl) ?? undefined;
    const canonicalUrl = r.canonicalUrl ?? canonicalProductUrl(r.productUrl) ?? undefined;
    if (externalId === r.externalId && canonicalUrl === r.canonicalUrl) return r;
    changed = true;
    return { ...r, ...(externalId ? { externalId } : {}), ...(canonicalUrl ? { canonicalUrl } : {}) };
  });
  return changed ? next : null;
}

/** What the backfill needs from products_clean: a streaming cursor and batched guarded updates. */
export interface IdentityBackfillCollection {
  find(filter: any, options?: any): AsyncIterable<any>;
  bulkWrite(ops: any[], options?: any): Promise<{ matchedCount: number; modifiedCount: number }>;
}

export interface IdentityBackfillOptions {
  /** updates per bulkWrite (default 500) */
  batchSize?: number;
  /** progress line every N products (default 50,000; 0 = quiet) */
  logEvery?: number;
  log?: (line: string) => void;
}

/**
 * Streams products_clean (only _id, updatedAt, retailers are read) so memory stays flat on 500k+ products;
 * the previous version loaded every full document at once and ran out of heap on prod. Updates go in batches,
 * each guarded on updatedAt so a product changed since it was read is left alone (counted as a conflict).
 */
export async function backfillRetailerIdentity(
  col: IdentityBackfillCollection, dryRun: boolean, opts: IdentityBackfillOptions = {},
): Promise<IdentityBackfillResult> {
  const batchSize = opts.batchSize ?? 500;
  const logEvery = opts.logEvery ?? 50_000;
  const log = opts.log ?? (() => {});
  const result: IdentityBackfillResult = { scanned: 0, updated: 0, conflicts: 0, duplicateGroups: [] };
  // listing key → product id(s); a plain string while only one product holds it
  const owners = new Map<string, string | string[]>();
  let ops: any[] = [];

  const flush = async () => {
    if (!ops.length) return;
    const batch = ops;
    ops = [];
    const r = await col.bulkWrite(batch, { ordered: false });
    result.updated += r.modifiedCount;
    result.conflicts += batch.length - r.matchedCount;
  };

  const cursor = col.find({}, { projection: { _id: 1, updatedAt: 1, retailers: 1 }, batchSize: 1000 });
  for await (const doc of cursor) {
    result.scanned++;
    const id = String(doc._id);
    const retailers = withIdentity(doc.retailers ?? []);
    for (const r of retailers ?? doc.retailers ?? []) {
      if (!r?.externalId) continue;
      const key = `${r.retailerId}:${r.externalId}`;
      const held = owners.get(key);
      if (held === undefined) owners.set(key, id);
      else if (typeof held === 'string') { if (held !== id) owners.set(key, [held, id]); }
      else if (!held.includes(id)) held.push(id);
    }
    if (retailers) {
      if (dryRun) result.updated++;
      else {
        ops.push({ updateOne: { filter: { _id: doc._id, updatedAt: doc.updatedAt ?? null }, update: { $set: { retailers } } } });
        if (ops.length >= batchSize) await flush();
      }
    }
    if (logEvery && result.scanned % logEvery === 0) {
      log(`scanned ${result.scanned}, ${dryRun ? 'would update' : 'updated'} ${result.updated + ops.length}, conflicts ${result.conflicts}`);
    }
  }
  await flush();

  for (const [key, held] of owners) {
    if (Array.isArray(held)) result.duplicateGroups.push({ key, productIds: held, names: [] });
  }
  return result;
}

/** Names for the duplicate report, read only for the products involved. */
async function addDuplicateNames(db: any, result: IdentityBackfillResult): Promise<void> {
  const ids = Array.from(new Set(result.duplicateGroups.flatMap(g => g.productIds)));
  const names = new Map<string, string>();
  const { ObjectId } = await import('mongodb');
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000).map(id => (ObjectId.isValid(id) ? new ObjectId(id) : id));
    const docs = await db.collection('products_clean').find({ _id: { $in: chunk } }, { projection: { name: 1 } }).toArray();
    for (const d of docs) names.set(String(d._id), String(d.name));
  }
  for (const g of result.duplicateGroups) g.names = g.productIds.map(id => names.get(id) ?? '');
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const { dbName } = assertSafeWriteTarget();
  console.log(`[identity-backfill] ${dryRun ? 'DRY RUN' : 'LIVE'} on ${dbName}.products_clean`);
  const db = await getMongoDb();
  const col = db.collection('products_clean') as unknown as IdentityBackfillCollection;
  const result = await backfillRetailerIdentity(col, dryRun, { log: line => console.log(`[identity-backfill] ${line}`) });
  await addDuplicateNames(db, result);

  const out = path.join(process.cwd(), 'output', `identity-backfill-${dryRun ? 'dry-run-' : ''}${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(`[identity-backfill] scanned ${result.scanned}, ${dryRun ? 'would update' : 'updated'} ${result.updated}, conflicts ${result.conflicts}`);
  console.log(`[identity-backfill] ${result.duplicateGroups.length} listing(s) shared by more than one product — review ${out}`);
  await closeMongo();
}

if (require.main === module) {
  main().catch(async e => {
    console.error(`[identity-backfill] Failed: ${e.message}`);
    await closeMongo().catch(() => {});
    process.exit(1);
  });
}
