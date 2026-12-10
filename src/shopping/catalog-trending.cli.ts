/**
 * Builds config/shopping-catalog-trending.json from Noon's public "trending searches" sitemap (~1,800 terms people
 * search for in the UAE right now: "kids sunscreen", "huawei nova 16", …). Each term becomes one search on Amazon and
 * Noon — new discovery the category and brand catalogs do not reach, and refreshed whenever the script runs again.
 *
 *   node dist/src/shopping/catalog-trending.cli.js [--dry-run] [--count 300]
 *
 * A term is filed under the taxonomy of the catalog search it contains (longest match: "kids sunscreen" contains the
 * catalog search "sunscreen" → Personal Care > Skincare), else the keyword rules of the push pipeline; terms that
 * match neither are left out rather than guessed. Searches already in another catalog file are left out too.
 * The sitemap is a public bucket listed in noon.com/robots.txt — fetched directly, no Scrape.do credits.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { getBroadCategoryBaseTags } from '../config/taxonomy';
import { DEFAULT_CATALOG_FILE, loadCatalog, CatalogCategory } from './shopping-bulk';
import { inferTaxonomy } from '../cron/push-pipeline';

export const TRENDING_SITEMAP = 'https://noon-sitemap.storage.googleapis.com/sitemap-ae-trending-searches-0.xml';
export const TRENDING_CATALOG_FILE = path.join(path.dirname(DEFAULT_CATALOG_FILE), 'shopping-catalog-trending.json');

/** "https://www.noon.com/uae-en/ts-ae-en-kids-sunscreen/" → "kids sunscreen" (null for anything else). */
export function trendingTerm(loc: string): string | null {
  const m = loc.match(/\/uae-en\/ts-ae-en-([a-z0-9-]+)\/?$/i);
  if (!m) return null;
  const term = m[1].replace(/-+/g, ' ').trim().toLowerCase();
  return term.length >= 3 && term.length <= 60 && !/^\d+$/.test(term) ? term : null;
}

export function termsFromSitemap(xml: string): string[] {
  const out = new Set<string>();
  for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const t = trendingTerm(m[1].trim());
    if (t) out.add(t);
  }
  return [...out];
}

const tokens = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(t => t.length > 1);

export interface Lexicon { entries: Array<{ tokens: string[]; broad: string; sub: string }> }

/** Search texts of existing catalogs with their taxonomy, longest first (the most specific match wins). */
export function buildLexicon(categories: CatalogCategory[]): Lexicon {
  const seen = new Set<string>();
  const entries: Lexicon['entries'] = [];
  for (const c of categories) {
    if (c.listingUrl) continue;
    const t = tokens(c.category);
    const k = t.join(' ');
    if (!t.length || seen.has(k)) continue;
    seen.add(k);
    entries.push({ tokens: t, broad: c.broadCategory, sub: c.subCategory });
  }
  entries.sort((a, b) => b.tokens.length - a.tokens.length);
  return { entries };
}

/**
 * 1. the longest catalog search of 2+ words contained in the term ("xiaomi robot vacuum cleaner" ⊃ "robot vacuum");
 * 2. the push pipeline's keyword rules ("galaxy watch" → Wearables) — its fallback (Electronics > General) is not evidence;
 * 3. a one-word catalog search only when it is the term's last word — the noun ("onitsuka tiger shoes" → "shoes"),
 *    not a brand or adjective in front of it.
 * Null when none applies: the term is left out rather than filed under a guessed category.
 */
export function taxonomyForTerm(term: string, lexicon: Lexicon): { broadCategory: string; subCategory: string } | null {
  const words = tokens(term);
  const have = new Set(words);
  for (const e of lexicon.entries) {
    if (e.tokens.length >= 2 && e.tokens.every(t => have.has(t))) return { broadCategory: e.broad, subCategory: e.sub };
  }
  const guess = inferTaxonomy(term);
  if (!(guess.broadCategory === 'Electronics' && guess.subCategory === 'General')) return guess;
  const last = words[words.length - 1];
  const noun = lexicon.entries.find(e => e.tokens.length === 1 && e.tokens[0] === last);
  return noun ? { broadCategory: noun.broad, subCategory: noun.sub } : null;
}

const slug = (s: string) => s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const keyOf = (text: string) => `t-${slug(text) || 'x'}-${crypto.createHash('md5').update(text).digest('hex').slice(0, 6)}`;

export function buildTrendingCatalog(terms: string[], lexicon: Lexicon, existingSearches: Set<string>, count = 300): { entries: CatalogCategory[]; unmatched: string[] } {
  const entries: CatalogCategory[] = [];
  const unmatched: string[] = [];
  for (const term of terms) {
    if (existingSearches.has(term)) continue;
    const tax = taxonomyForTerm(term, lexicon);
    if (!tax || !getBroadCategoryBaseTags(tax.broadCategory, tax.subCategory).length) { unmatched.push(term); continue; }
    entries.push({
      key: keyOf(term), label: `Trending: ${term}`, category: term, broadCategory: tax.broadCategory, subCategory: tax.subCategory,
      count, platforms: ['amazon', 'noon'], variants: false,
    });
  }
  return { entries, unmatched };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const ci = argv.indexOf('--count');
  const count = ci >= 0 ? Number(argv[ci + 1]) : 300;
  if (!Number.isInteger(count) || count < 1 || count > 10000) throw new Error('--count must be an integer 1–10000');
  const res = await fetch(TRENDING_SITEMAP);
  if (!res.ok) throw new Error(`sitemap HTTP ${res.status}`);
  const terms = termsFromSitemap(await res.text());
  const dir = path.dirname(DEFAULT_CATALOG_FILE);
  const others = ['shopping-catalog.json', 'shopping-catalog-brands.json', 'shopping-catalog-noon.json']
    .map(f => path.join(dir, f)).filter(f => fs.existsSync(f));
  const catalogs = others.flatMap(f => loadCatalog(f));
  const existing = new Set(catalogs.map(c => c.category.toLowerCase().trim()));
  const { entries, unmatched } = buildTrendingCatalog(terms, buildLexicon(catalogs), existing, count);
  console.log(`[catalog:trending] ${terms.length} trending terms → ${entries.length} new searches (${unmatched.length} without a known category, left out)`);
  if (argv.includes('--dry-run')) {
    entries.slice(0, 20).forEach(e => console.log(`  ${e.category}  [${e.broadCategory} > ${e.subCategory}]`));
    return;
  }
  fs.writeFileSync(TRENDING_CATALOG_FILE, JSON.stringify({ source: TRENDING_SITEMAP, generatedAt: new Date().toISOString(), categories: entries }, null, 1) + '\n');
  console.log(`[catalog:trending] written ${TRENDING_CATALOG_FILE}`);
}

if (require.main === module) {
  main().catch(e => { console.error(`[catalog:trending] ${e?.message ?? e}`); process.exit(1); });
}
