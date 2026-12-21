import * as path from 'path';
import { SITES, SiteKey } from '../config/sites';
import type { CatalogCategory } from '../shopping/shopping-bulk';
import type { Retailer } from './retailers';

/** The shopping pipeline's own keywords, and the listing address it builds for each. Nothing is fetched here. */

const FILES = ['shopping-catalog.json', 'shopping-catalog-trending.json', 'shopping-catalog-brands.json', 'shopping-catalog-noon.json']
  .map(f => path.join(__dirname, '..', '..', 'config', f));

export interface Keyword { key: string; text: string; category: { broad: string; sub: string }; url: string }

export async function keywordsOf(retailer: Retailer): Promise<Keyword[]> {
  if (retailer.pipeline !== 'shopping') throw new Error(`Keywords belong to the shopping pipeline; ${retailer.name} is ${retailer.pipeline}`);
  const site = retailer.key as SiteKey;
  const [{ loadCatalog }, { listingPageUrl }] = await Promise.all([import('../shopping/shopping-bulk'), import('../services/playwright.service')]);
  return loadCatalog(FILES.join(',')).filter((c: CatalogCategory) => c.enabled !== false && c.platforms.includes(site) && SITES[site])
    .map(c => ({ key: c.key, text: c.category, category: { broad: c.broadCategory, sub: c.subCategory }, url: new URL(listingPageUrl(site, c, 1)).href }));
}

/** By key, or by the exact search text (the first entry with it, as in the pipeline's order) */
export function findKeyword(all: Keyword[], wanted: string): Keyword {
  const w = wanted.trim().toLowerCase();
  const found = all.find(k => k.key === w) ?? all.find(k => k.text.toLowerCase() === w);
  if (!found) throw new Error(`No keyword "${wanted}" for this retailer in the catalogs: see --keywords --match TEXT`);
  return found;
}
