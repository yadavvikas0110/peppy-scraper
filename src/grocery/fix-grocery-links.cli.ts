/**
 * CLI: repair stored grocery "Buy now" links that open a 404 page (found by `npm run links:check`, 23 Dec 2026).
 *
 *   Careem Quik  /quik/pdp/<slug>/<id>/<slug>           → /quik/pdp/<slug>/<id>
 *                (anything after the product id is a 404, "This product isn't available")
 *   Deliveroo    /menu/<city>/<area>/<store>/<item id>?… → /menu/<city>/<area>/<store>?…
 *   Talabat      /grocery/<id>/<store>/<cat>/<sub>/<slug>?aid=… → /grocery/<id>/<store>/product/<slug>/s/<sku>?aid=…
 *                (Deliveroo items have no page of their own: they open on the store menu)
 *
 * New scrapes already store the right links; this fixes what was stored before.
 *
 *   npm run grocery:fix-links                     # DRY RUN: counts and examples per platform, writes nothing
 *   npm run grocery:fix-links -- --apply          # rewrites retailers[].productUrl
 *   npm run grocery:fix-links -- --only careem-quik   (or deliveroo, talabat)
 *
 * Production database: --apply also needs CONFIRM_PRODUCTION_DB=yes. Every write is guarded on the old link, so an offer
 * refreshed in between is left alone, and a second run finds nothing to change. Offer identity is kept: Deliveroo
 * offers keep their per-item canonicalUrl (set from the old link when missing), so one store's products never merge;
 * Careem Quik offers are matched by their product id, and get the new canonical URL.
 */
import { MongoClient } from 'mongodb';
import { assertSafeWriteTarget, getMongoConfig, redactMongoUri } from '../shared/db/mongo';
import { canonicalProductUrl } from '../services/product-identity';
import { talabatProductUrl } from './talabat-grocery.collector';
import { GROCERY_COLLECTIONS } from './db/grocery.collections';

export interface LinkRule {
  key: string;
  /** Mongo filter on one offer (inside retailers $elemMatch) that finds candidates cheaply */
  offer: Record<string, unknown>;
  /** The working link, or null when this link is already right (offer and product given for rules that need them) */
  fix(url: string, offer?: any, doc?: any): string | null;
  /** canonicalUrl to set: 'new' = from the fixed link, 'keep' = the stored one (from the old link when missing) */
  canonical: 'new' | 'keep';
}

const CAREEM = /^(https:\/\/(?:www\.)?careem\.com\/[a-z]{2}-[a-z]{2}\/quik\/pdp\/[^/?#]+\/[^/?#]+)\/[^/?#]+\/?$/;
const DELIVEROO = /^(https:\/\/(?:www\.)?deliveroo\.ae\/[a-z]{2}\/menu\/[^/?#]+\/[^/?#]+\/[^/?#]+)\/\d+\/?(\?[^#]*)?$/;

/** The working Careem Quik link for a stored one, or null when it is already right. */
export function fixCareemQuikUrl(url: string | null | undefined): string | null {
  const m = CAREEM.exec(url ?? '');
  return m ? m[1] : null;
}

/** The store menu link for a stored Deliveroo item link, or null when it is already the store menu. */
export function fixDeliverooUrl(url: string | null | undefined): string | null {
  const m = DELIVEROO.exec(url ?? '');
  return m ? `${m[1]}${m[2] ?? ''}` : null;
}

/** Talabat's product page for a stored Talabat link (category page + slug, or store/s/<sku>), or null when already right. */
export function fixTalabatUrl(url: string | null | undefined, offer?: { externalId?: string | null }, doc?: { name?: string }): string | null {
  if (!url || /\/product\/[^/]+\/s\/[^/?#]+/.test(url)) return null;
  const seg = (() => { try { return new URL(url).pathname.split('/').filter(Boolean); } catch { return []; } })();
  // /<country>/grocery/<id>/<store>/<category>/<subcategory>/<item slug>: the last segment is the item's slug
  const slug = seg.length >= 7 ? decodeURIComponent(seg[seg.length - 1]) : doc?.name;
  return talabatProductUrl(url, offer?.externalId, slug);
}

export const LINK_RULES: LinkRule[] = [
  { key: 'careem-quik', offer: { retailerId: 'careem-quik', productUrl: { $regex: '/quik/pdp/[^/]+/[^/]+/[^/?]+' } }, fix: fixCareemQuikUrl, canonical: 'new' },
  { key: 'talabat', offer: { retailerId: 'talabat', productUrl: { $not: { $regex: '/product/[^/]+/s/' } } }, fix: fixTalabatUrl, canonical: 'new' },
  { key: 'deliveroo', offer: { retailerId: { $regex: '^deliveroo' }, productUrl: { $regex: '^https://(www\\.)?deliveroo\\.ae/[a-z]{2}/menu/[^/]+/[^/]+/[^/?]+/[0-9]+' } }, fix: fixDeliverooUrl, canonical: 'keep' },
];

export interface RulePlan { rule: string; scanned: number; toFix: number; fixed: number; skipped: number; examples: Array<{ from: string; to: string }> }

function matchesOffer(rule: LinkRule, r: any): boolean {
  const id = rule.offer.retailerId as any;
  return typeof id === 'string' ? r?.retailerId === id : new RegExp(id.$regex).test(String(r?.retailerId ?? ''));
}

export async function fixGroceryLinks(col: any, rule: LinkRule, opts: { apply: boolean; batchSize?: number; log?: Pick<Console, 'log'> }): Promise<RulePlan> {
  const log = opts.log ?? console;
  const batchSize = opts.batchSize ?? 500;
  const plan: RulePlan = { rule: rule.key, scanned: 0, toFix: 0, fixed: 0, skipped: 0, examples: [] };
  const cursor = col.find({ retailers: { $elemMatch: rule.offer } }, { projection: { name: 1, retailers: 1 } });
  let ops: any[] = [];
  const flush = async () => {
    if (!ops.length) return;
    if (opts.apply) {
      const r = await col.bulkWrite(ops, { ordered: false });
      plan.fixed += r.modifiedCount;
      plan.skipped += ops.length - r.modifiedCount;
      log.log(`[grocery-links] ${rule.key}: ${plan.fixed} fixed so far`);
    }
    ops = [];
  };
  for await (const doc of cursor) {
    plan.scanned++;
    for (const r of doc.retailers ?? []) {
      if (!matchesOffer(rule, r)) continue;
      const to = rule.fix(r.productUrl, r, doc);
      if (!to || to === r.productUrl) continue;
      plan.toFix++;
      if (plan.examples.length < 3) plan.examples.push({ from: r.productUrl, to });
      const set: Record<string, unknown> = { 'retailers.$[o].productUrl': to };
      if (rule.canonical === 'new') set['retailers.$[o].canonicalUrl'] = canonicalProductUrl(to);
      else if (!r.canonicalUrl) set['retailers.$[o].canonicalUrl'] = canonicalProductUrl(r.productUrl);
      ops.push({
        updateOne: {
          filter: { _id: doc._id, retailers: { $elemMatch: { retailerId: r.retailerId, productUrl: r.productUrl } } },
          update: { $set: set },
          arrayFilters: [{ 'o.retailerId': r.retailerId, 'o.productUrl': r.productUrl }],
        },
      });
      if (ops.length >= batchSize) await flush();
    }
  }
  await flush();
  return plan;
}

async function main(argv: string[]) {
  const apply = argv.includes('--apply');
  const i = argv.indexOf('--only');
  const only = i >= 0 ? new Set((argv[i + 1] ?? '').split(',').map(s => s.trim())) : null;
  const rules = LINK_RULES.filter(r => !only || only.has(r.key));
  if (!rules.length) throw new Error(`--only: unknown rule (known: ${LINK_RULES.map(r => r.key).join(', ')})`);
  const { uri, dbName } = apply ? assertSafeWriteTarget() : getMongoConfig();
  console.log(`[grocery-links] ${apply ? 'APPLY (writes)' : 'DRY RUN (read-only)'} → ${redactMongoUri(uri)} ${dbName}.${GROCERY_COLLECTIONS.products}`);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  try {
    await client.connect();
    const col = client.db(dbName).collection(GROCERY_COLLECTIONS.products);
    for (const rule of rules) {
      const plan = await fixGroceryLinks(col, rule, { apply });
      console.log(`\n[grocery-links] ${rule.key}: ${plan.scanned} products scanned, ${plan.toFix} broken links`);
      for (const e of plan.examples) console.log(`  ${e.from}\n    → ${e.to}`);
      if (apply) console.log(`[grocery-links] ${rule.key}: fixed ${plan.fixed}; left alone (changed in between): ${plan.skipped}`);
    }
    if (!apply) console.log('\n[grocery-links] nothing written. Run again with --apply to fix them.');
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(e => { console.error(`[grocery-links] ${e?.message ?? e}`); process.exit(1); });
}
