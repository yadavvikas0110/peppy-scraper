/**
 * Builds config/shopping-catalog-brands.json from the brands already stored in products_clean (read-only query):
 *
 *   • one search per brand ("philips"), filed under the brand's most common category — on Amazon these get the
 *     usual extra sort orders and price bands, so one brand reaches up to 14 × 7 pages there;
 *   • one "<brand> <sub-category>" search per sub-category where a multi-category brand has enough products
 *     ("samsung televisions"), without variants (already narrow).
 *
 *   node --env-file=.env dist/src/shopping/catalog-from-db.cli.js [--dry-run] [--min 10] [--min-sub 25] [--max 20000]
 *
 * Use it with SHOPPING_BULK_CATALOG=config/shopping-catalog.json,config/shopping-catalog-brands.json
 * Searches already in another catalog file (same search text) are left out. Re-run any time: the file is rewritten.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { getBroadCategoryBaseTags } from '../config/taxonomy';
import { closeMongo, getMongoDb } from '../shared/db/mongo';
import { DEFAULT_CATALOG_FILE, loadCatalog, CatalogCategory } from './shopping-bulk';

export const BRANDS_CATALOG_FILE = path.join(path.dirname(DEFAULT_CATALOG_FILE), 'shopping-catalog-brands.json');

/** Placeholder and retailer-own "brands" that do not narrow a search. */
const NOT_A_BRAND = /^(generic|nonfood[ _]generic|no ?brand|unbranded|other|others|n\/?a|none|home ?centre|centrepoint|centre ?point|styli|noon|amazon|ounass|lifestyle|max|splash|babyshop|homebox|carrefour|jumbo|sharaf ?dg)$/i;

/** "the_book_project" → "the book project"; null when it is not usable as search text. */
export function brandSearchText(raw: unknown): string | null {
  const s = String(raw ?? '').replace(/[_]+/g, ' ').replace(/[^\p{L}\p{N}&+'. -]+/gu, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (s.length < 2 || s.length > 40 || NOT_A_BRAND.test(s) || /^\d+$/.test(s)) return null;
  return s;
}

const slug = (s: string) => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const keyOf = (prefix: string, text: string) => `${prefix}-${slug(text) || 'x'}-${crypto.createHash('md5').update(text).digest('hex').slice(0, 6)}`;
const titleCase = (s: string) => s.replace(/(^|\s)(\p{L})/gu, (_m, a, b) => a + b.toUpperCase());

export interface BrandRow { brand: string; category: string; subcategory: string; n: number }

/** Catalog entries from brand × (category, subcategory) counts. Pure, so it is tested offline. */
export function buildBrandCatalog(
  rows: BrandRow[],
  opts: { min: number; minSub: number; max: number; existingSearches: Set<string>; platforms?: string[] },
): CatalogCategory[] {
  const platforms = (opts.platforms ?? ['amazon', 'noon']) as CatalogCategory['platforms'];
  const byBrand = new Map<string, Array<{ broad: string; sub: string; n: number }>>();
  for (const r of rows) {
    const text = brandSearchText(r.brand);
    if (!text || !getBroadCategoryBaseTags(r.category, r.subcategory).length) continue;
    const list = byBrand.get(text) ?? [];
    const same = list.find(x => x.broad === r.category && x.sub === r.subcategory);
    if (same) same.n += r.n; else list.push({ broad: r.category, sub: r.subcategory, n: r.n });
    byBrand.set(text, list);
  }
  const brands = [...byBrand.entries()]
    .map(([text, subs]) => ({ text, subs: subs.sort((a, b) => b.n - a.n), total: subs.reduce((t, s) => t + s.n, 0) }))
    .filter(b => b.total >= opts.min)
    .sort((a, b) => b.total - a.total);

  const out: CatalogCategory[] = [];
  const taken = new Set(opts.existingSearches);
  const add = (c: CatalogCategory) => {
    if (out.length >= opts.max || taken.has(c.category)) return;
    taken.add(c.category);
    out.push(c);
  };
  for (const b of brands) {
    const top = b.subs[0];
    add({ key: keyOf('b', b.text), label: `Brand: ${titleCase(b.text)}`, category: b.text, broadCategory: top.broad, subCategory: top.sub, count: 300, platforms });
  }
  for (const b of brands) {
    if (b.subs.length < 2) continue;
    for (const s of b.subs.filter(x => x.n >= opts.minSub)) {
      const text = `${b.text} ${s.sub.toLowerCase().replace(/&/g, ' ').replace(/\s+/g, ' ').trim()}`;
      add({ key: keyOf('bs', text), label: `${titleCase(b.text)} — ${s.sub}`, category: text, broadCategory: s.broad, subCategory: s.sub, count: 300, platforms, variants: false });
    }
  }
  return out;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const num = (flag: string, d: number) => { const i = argv.indexOf(flag); const n = i >= 0 ? Number(argv[i + 1]) : d; if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer`); return n; };
  const opts = { min: num('--min', 10), minSub: num('--min-sub', 25), max: num('--max', 20000) };
  const dryRun = argv.includes('--dry-run');

  const others = [DEFAULT_CATALOG_FILE, path.join(path.dirname(DEFAULT_CATALOG_FILE), 'shopping-catalog-noon.json')].filter(f => fs.existsSync(f));
  const existingSearches = new Set(others.flatMap(f => loadCatalog(f)).map(c => c.category.toLowerCase().trim()));

  const db = await getMongoDb();
  console.log(`[catalog] reading brands from ${db.databaseName}.products_clean (read-only)`);
  const rows = await db.collection('products_clean').aggregate<{ _id: { brand: string; category: string; subcategory: string }; n: number }>([
    { $match: { brand: { $type: 'string', $ne: '' }, category: { $type: 'string' }, subcategory: { $type: 'string' } } },
    { $group: { _id: { brand: { $toLower: '$brand' }, category: '$category', subcategory: '$subcategory' }, n: { $sum: 1 } } },
  ], { allowDiskUse: true }).toArray();
  await closeMongo().catch(() => {});

  const entries = buildBrandCatalog(rows.map(r => ({ ...r._id, n: r.n })), { ...opts, existingSearches });
  const brandOnly = entries.filter(e => e.key.startsWith('b-')).length;
  console.log(`[catalog] ${rows.length} brand × category rows → ${brandOnly} brand searches + ${entries.length - brandOnly} brand × sub-category searches`);
  if (dryRun) { entries.slice(0, 15).forEach(e => console.log(`  ${e.category}  [${e.broadCategory} > ${e.subCategory}]`)); return; }
  fs.writeFileSync(BRANDS_CATALOG_FILE, JSON.stringify({ source: 'products_clean brands', generatedAt: new Date().toISOString(), categories: entries }, null, 1) + '\n');
  console.log(`[catalog] written ${BRANDS_CATALOG_FILE}`);
}

if (require.main === module) {
  main().catch(e => { console.error(`[catalog] ${e?.message ?? e}`); process.exit(1); });
}
