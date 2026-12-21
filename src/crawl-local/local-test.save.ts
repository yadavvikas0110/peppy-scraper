import { MongoClient } from 'mongodb';
import { pushToDatabase, inferTaxonomy } from '../cron/push-pipeline';
import { ensureDiningIndexes, getDiningCollections } from '../dining/db/dining.collections';
import { createDiningRepositories } from '../dining/dining.persistence';
import { runDiningScrape } from '../dining/dining.service';
import { getDiningPlatformModule } from '../dining/platforms/platform.registry';
import { pushGroceryToDatabase } from '../grocery/db/grocery-push';
import { GROCERY_COLLECTIONS } from '../grocery/db/grocery.collections';
import { localProblems } from '../local/local-guard';
import { bundleProducts } from '../services/bundler.service';
import { getMongoConfig } from '../shared/db/mongo';
import type { SaveResult } from './local-test.run';
import type { Page, PageRead } from './retailers';

async function openDatabase(): Promise<{ client: MongoClient; dbName: string }> {
  const problems = localProblems(process.env);
  if (problems.length) throw new Error(problems.join('; '));
  const { uri, dbName } = getMongoConfig();
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect().catch(async (e: Error) => {
    await client.close().catch(() => {});
    throw /^Local mode:/.test(e.message) ? e : new Error('MongoDB does not answer or refuses the login (MONGODB_URI in .env.local). Is it running?');
  });
  return { client, dbName };
}

/** Asked before the first request: a page must not be fetched for a database that is not there */
export async function assertDatabase(): Promise<void> {
  await (await openDatabase()).client.close();
}

/** Stores a page with the pipelines' own write functions, in the database on this machine or the approved development database. Images keep the shop's address; nothing is uploaded. */
export async function saveLocally(read: PageRead, page: Page): Promise<SaveResult> {
  const { client, dbName } = await openDatabase();
  try {
    const db = client.db(dbName);
    const total: SaveResult = { database: dbName, collection: '', inserted: 0, updated: 0, unchanged: 0, skipped: 0, readBack: 0, notes: [] };

    if (read.data.shopping) {
      total.collection = 'products_clean';
      const col = db.collection(total.collection);
      const ids: string[] = [];
      for (const item of read.data.shopping) {
        const inferred = inferTaxonomy(item.data.productName ?? '');
        const broadCategory = item.data.broadCategory || inferred.broadCategory;
        const subCategory = item.data.subCategory || inferred.subCategory;
        // One at a time: written together, two variants with the same title would become one product
        const bundles = await bundleProducts([item], 'local-test', broadCategory, subCategory);
        const r = await pushToDatabase(bundles, { collection: col as never, distinctListings: true, requestMapping: async () => ({ ok: true, message: 'not used in local mode' }) });
        total.inserted += r.mongoInserted;
        total.updated += r.mongoUpdated;
        total.unchanged += r.unchanged ?? 0;
        total.skipped += r.skipped + (r.nameCollisions ?? 0);
        if (r.nameCollisions) total.notes.push(`Not saved, another listing has the same title: ${item.data.productUrl}`);
        if (r.skipped) total.notes.push(`Not saved, the pipeline stores a new product only with a price and an image: ${item.data.productUrl}`);
        total.notes.push(...r.errors);
        if (item.data.productUrl) ids.push(item.data.productUrl);
      }
      total.readBack = await col.countDocuments({ 'retailers.productUrl': { $in: ids } });
    } else if (read.data.grocery) {
      total.collection = GROCERY_COLLECTIONS.products;
      const r = await pushGroceryToDatabase(read.data.grocery);
      Object.assign(total, { inserted: r.mongoInserted, updated: r.mongoUpdated, unchanged: r.matchedExisting - r.mongoUpdated, skipped: r.skipped });
      total.notes.push(...r.errors, 'The grocery pipeline joins products of one shop that have the same title');
      total.readBack = await db.collection(total.collection).countDocuments({ 'retailers.productUrl': { $in: read.data.grocery.map(b => b.retailers[0].productUrl) } });
    } else if (read.data.dining) {
      const { platform } = read.data.dining;
      const collections = getDiningCollections(db);
      await ensureDiningIndexes(db);
      total.collection = collections.menuItems.collectionName;
      const r = await runDiningScrape({ platform, locale: getDiningPlatformModule(platform)!.adapter.detectLocale(page.url), targetUrl: page.url, dryRun: false }, {
        scrapeDo: { fetchHtml: async () => ({ html: page.body, statusCode: 200, finalUrl: page.finalUrl, targetUrl: page.url, attempts: 1, durationMs: 0 }) },
        repositories: createDiningRepositories(collections),
        uploadImage: async url => url,
        logger: { log() {}, warn() {}, error() {} },
      });
      Object.assign(total, { inserted: r.counts.itemsCreated, updated: r.counts.itemsUpdated, unchanged: r.counts.itemsUnchanged, skipped: r.counts.itemsRejected });
      total.readBack = await collections.menuItems.countDocuments({ [`lastRunIdByLocale.${r.locale}`]: r.runId } as never);
    }
    return total;
  } finally {
    await client.close();
  }
}
