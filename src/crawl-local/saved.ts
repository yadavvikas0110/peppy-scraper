import { closeMongo, getMongoDb } from '../shared/db/mongo';
import { GROCERY_COLLECTIONS } from '../grocery/db/grocery.collections';

/** What the local database holds, and whether one listing was stored twice. Reads only. */

interface Offer { retailerId?: string; retailerName?: string; productUrl?: string; externalId?: string; price?: number | null; originalPrice?: number | null; currency?: string; inStock?: unknown }
interface Stored { _id: unknown; name?: string; brand?: string; updatedAt?: Date; retailers?: Offer[] }

export interface SavedOverview {
  database: string;
  collections: Array<{
    collection: string; products: number; listings: number;
    /** One listing (address or id at a retailer) found in more than one product, or twice in one */
    duplicates: Array<{ retailer: string; by: 'productUrl' | 'externalId'; value: string; times: number }>;
    latest: Array<{ name: string | null; brand: string | null; retailer: string | null; price: number | null; originalPrice: number | null; currency: string | null; externalId: string | null; productUrl: string | null }>;
  }>;
  noDuplicates: boolean;
}

export async function savedOverview(retailerId: string | null, shown = 20): Promise<SavedOverview> {
  try {
    const db = await getMongoDb();
    const collections: SavedOverview['collections'] = [];
    for (const name of ['products_clean', GROCERY_COLLECTIONS.products]) {
      const col = db.collection<Stored & { _id: never }>(name);
      const mine = retailerId ? { 'retailers.retailerId': retailerId } : {};
      const products = await col.countDocuments(mine);
      if (!products) continue;
      const only = retailerId ? [{ $match: { 'retailers.retailerId': retailerId } }] : [];
      const count = async (by: 'productUrl' | 'externalId') => (await col.aggregate<{ _id: { r: string; v: string }; times: number }>([
        ...only, { $unwind: '$retailers' }, ...only, { $match: { [`retailers.${by}`]: { $nin: [null, ''] } } },
        { $group: { _id: { r: '$retailers.retailerId', v: `$retailers.${by}` }, times: { $sum: 1 } } }, { $match: { times: { $gt: 1 } } }, { $limit: 50 },
      ]).toArray()).map(d => ({ retailer: d._id.r, by, value: d._id.v, times: d.times }));
      const [listings] = await col.aggregate<{ n: number }>([...only, { $unwind: '$retailers' }, ...only, { $count: 'n' }]).toArray();
      const latest = await col.find(mine).sort({ _id: -1 }).limit(shown).toArray();
      collections.push({
        collection: name, products, listings: listings?.n ?? 0, duplicates: [...await count('productUrl'), ...await count('externalId')],
        latest: latest.map(d => {
          const o = d.retailers?.find(r => !retailerId || r.retailerId === retailerId);
          return { name: d.name ?? null, brand: d.brand ?? null, retailer: o?.retailerId ?? null, price: o?.price ?? null, originalPrice: o?.originalPrice ?? null, currency: o?.currency ?? null, externalId: o?.externalId ?? null, productUrl: o?.productUrl ?? null };
        }),
      });
    }
    return { database: db.databaseName, collections, noDuplicates: collections.every(c => !c.duplicates.length) };
  } finally {
    await closeMongo();
  }
}
