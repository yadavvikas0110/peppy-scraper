/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backfillRetailerIdentity } from '../../src/cron/backfill-retailer-identity';

const T = new Date('2026-12-01T00:00:00Z');
function fakeCol(docs: any[], changedMeanwhile = new Set<string>()) {
  const calls: any[][] = [];
  let projection: any;
  return {
    calls, get projection() { return projection; },
    find(_f: any, o: any) { projection = o?.projection; return (async function* () { for (const d of docs) yield d; })(); },
    async bulkWrite(ops: any[]) {
      calls.push(ops);
      const matched = ops.filter(o => !changedMeanwhile.has(o.updateOne.filter._id)).length;
      return { matchedCount: matched, modifiedCount: matched };
    },
  };
}
const amazon = (asin: string) => ({ retailerId: 'amazon', productUrl: `https://www.amazon.ae/dp/${asin}?tag=x` });

test('identity backfill streams, writes in guarded batches, counts conflicts and reports shared listings', async () => {
  const docs = [
    { _id: 'a', updatedAt: T, retailers: [amazon('B0AAAAAAA1')] },
    { _id: 'b', updatedAt: T, retailers: [amazon('B0AAAAAAA1')] },
    { _id: 'c', updatedAt: T, retailers: [{ ...amazon('B0CCCCCCC1'), externalId: 'B0CCCCCCC1', canonicalUrl: 'https://www.amazon.ae/dp/B0CCCCCCC1' }] },
    { _id: 'd', updatedAt: T, retailers: [amazon('B0DDDDDDD1')] },
  ];
  const col = fakeCol(docs, new Set(['d']));
  const r = await backfillRetailerIdentity(col, false, { batchSize: 2, logEvery: 0 });
  assert.deepEqual(col.projection, { _id: 1, updatedAt: 1, retailers: 1 }, 'never reads whole documents');
  assert.deepEqual(col.calls.map(b => b.length), [2, 1], 'batched; the already-filled product is not written');
  assert.deepEqual(col.calls[0][0].updateOne.filter, { _id: 'a', updatedAt: T });
  assert.equal(col.calls[0][0].updateOne.update.$set.retailers[0].externalId, 'B0AAAAAAA1');
  assert.deepEqual([r.scanned, r.updated, r.conflicts], [4, 2, 1]);
  assert.deepEqual(r.duplicateGroups.map(g => [g.key, g.productIds]), [['amazon:B0AAAAAAA1', ['a', 'b']]]);
});

test('identity backfill dry run writes nothing', async () => {
  const col = fakeCol([{ _id: 'a', updatedAt: T, retailers: [amazon('B0AAAAAAA1')] }]);
  const r = await backfillRetailerIdentity(col, true, { logEvery: 0 });
  assert.equal(col.calls.length, 0);
  assert.equal(r.updated, 1);
});
