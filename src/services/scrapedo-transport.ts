/**
 * Scrape.do as the transport for the shopping and grocery pipelines (dining already uses it).
 *
 * Scrape.do is THE transport: with SCRAPE_DO_TOKEN set, every platform that has a Scrape.do profile
 *   (amazon, noon, carrefour, sharafdg, jumbo, namshi, mumzworld, letstango, ounass, centrepoint, homecentre,
 *    talabat, deliveroo, noon-minutes)
 * goes through Scrape.do. Bright Data is used only for platforms listed in BRIGHT_DATA_SITES (opt-in,
 * comma-separated), or for every platform when no SCRAPE_DO_TOKEN is set.
 * SCRAPE_DO_SITES no longer narrows the list: an old narrow value on a server left the shopping sites on a
 * dead Bright Data account (Dec 2026: 111/113 daily queries failed with Bright Data 401/403).
 * This module never imports Bright Data.
 * Scrape.do can be replaced per platform by our own HTTP client (CRAWL_PROVIDER, see shared/crawl/crawl.config.ts);
 * the "ViaScrapeDo" names stay until the migration is done.
 *
 * Every fetch goes through the per-platform profiles and retry rules (shared/scrapedo/), and is
 * validated with OUR parser before it counts as a success, so a cheap option that returns a page
 * without the data escalates to the next option instead of producing empty products.
 */
import { ProductData } from '../parsers/types';
import { parseAmazon } from '../parsers/amazon.parser';
import { parseNoon } from '../parsers/noon.parser';
import { parseCarrefour } from '../parsers/carrefour.parser';
import { parseSharafDG } from '../parsers/sharafdg.parser';
import { parseJumbo } from '../parsers/jumbo.parser';
import { parseMumzworld } from '../parsers/mumzworld.parser';
import { parseNamshi } from '../parsers/namshi.parser';
import { parseAmazonSearch } from '../parsers/search/amazon.search.parser';
import { parseNoonSearch } from '../parsers/search/noon.search.parser';
import { parseCarrefourSearch } from '../parsers/search/carrefour.search.parser';
import { parseSharafDGSearch } from '../parsers/search/sharafdg.search.parser';
import { parseJumboSearch } from '../parsers/search/jumbo.search.parser';
import { parseMumzworldSearch } from '../parsers/search/mumzworld.search.parser';
import { parseNamshiSearch } from '../parsers/search/namshi.search.parser';
import { parseLandmark, parseLandmarkSearch } from '../parsers/landmark.parser';
import { parseOunass, parseOunassSearch } from '../parsers/ounass.parser';
import { fillFromJsonLd } from '../parsers/jsonld';
import { profileForUrl, SCRAPE_DO_PROFILES } from '../shared/scrapedo/scrapedo.profiles';
import { PageFetcher, sharedPageFetcher } from '../shared/crawl/page-fetcher';
import { sharedProfiledFetcher } from '../shared/scrapedo/scrapedo.fetcher';

export const SCRAPE_DO_PLATFORM_KEYS = Object.keys(SCRAPE_DO_PROFILES);

const listOf = (v: string | undefined) => (v || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

let warnedLegacySites = false;

/** Platforms fetched through Scrape.do: every profiled platform except those opted into Bright Data. */
export function scrapeDoPlatforms(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const brightData = listOf(env.BRIGHT_DATA_SITES);
  const legacy = listOf(env.SCRAPE_DO_SITES);
  if (!warnedLegacySites && legacy.length && !legacy.includes('all') && env === process.env) {
    const left = SCRAPE_DO_PLATFORM_KEYS.filter(k => !legacy.includes(k) && !brightData.includes(k));
    if (left.length) {
      warnedLegacySites = true;
      console.warn(`[scrape.do] SCRAPE_DO_SITES is ignored now — Scrape.do is used for every platform. ` +
        `Also on Scrape.do (were on Bright Data): ${left.join(', ')}. To keep a platform on Bright Data, list it in BRIGHT_DATA_SITES.`);
    }
  }
  if (brightData.includes('all')) return new Set();
  return new Set(SCRAPE_DO_PLATFORM_KEYS.filter(k => !brightData.includes(k)));
}

export function scrapeDoEnabledFor(platformKey: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.SCRAPE_DO_TOKEN?.trim() && scrapeDoPlatforms(env).has(platformKey);
}

export function scrapeDoEnabledForUrl(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const match = profileForUrl(url);
  return !!match && scrapeDoEnabledFor(match.key, env);
}

type ProductParser = (html: string, url: string) => ProductData;
type SearchParser = (html: string, baseUrl: string) => string[];

const PRODUCT_PARSERS: Record<string, ProductParser> = {
  amazon: parseAmazon, noon: parseNoon, carrefour: parseCarrefour, sharafdg: parseSharafDG,
  jumbo: parseJumbo, mumzworld: parseMumzworld, namshi: parseNamshi,
  ounass: parseOunass, centrepoint: parseLandmark, homecentre: parseLandmark,
};
const SEARCH_PARSERS: Record<string, SearchParser> = {
  amazon: parseAmazonSearch, noon: parseNoonSearch, carrefour: parseCarrefourSearch, sharafdg: parseSharafDGSearch,
  jumbo: parseJumboSearch, mumzworld: parseMumzworldSearch, namshi: parseNamshiSearch,
  ounass: parseOunassSearch, centrepoint: parseLandmarkSearch, homecentre: parseLandmarkSearch,
};

function parseProduct(key: string, html: string, url: string): ProductData {
  const parser = PRODUCT_PARSERS[key];
  if (!parser) throw new Error(`No product parser for ${key}`);
  return fillFromJsonLd(parser(html, url), html);
}

/** A product page is loaded when it shows a product name. No price (e.g. no seller offer) is real data, not a block. */
const isProductPage = (p: ProductData) => !!p.productName;

/** A delivered page that is a real, complete document (not a stub or challenge) — it may list no products. */
export function isCompleteEmptyListing(html: string): boolean {
  return html.length > 2000 && /<title[^>]*>[^<]+/i.test(html) && /<\/html>/i.test(html);
}

export interface ListingFetchOptions {
  /**
   * The page may legitimately list nothing (page 2+ past the end of a category). Page 1 stays strict:
   * a first page without products usually means the shop served a shell or a block, so a better option
   * is tried. Without this, the end of every paginated category cost two rejected fetches and was
   * reported as a parser failure.
   */
  allowEmpty?: boolean;
  /** Crawl settings to use when the host is shared by two pipelines (default: by host) */
  platform?: string;
}

/** Search / category listing page: usable when our search parser finds product links. */
export async function fetchListingViaScrapeDo(
  url: string,
  fetcher: PageFetcher = sharedPageFetcher(),
  options: ListingFetchOptions = {},
): Promise<string> {
  const key = profileForUrl(url)?.key ?? 'default';
  const parse = SEARCH_PARSERS[key];
  const hasLinks = parse ? (h: string, u: string) => parse(h, u).length > 0 : (h: string) => h.length > 5000;
  const isUsable = options.allowEmpty ? (h: string, u: string) => hasLinks(h, u) || isCompleteEmptyListing(h) : hasLinks;
  const res = await fetcher.fetch(url, { kind: 'listing', isUsable, platform: options.platform });
  return res.html;
}

/** Product page → ProductData via our site parser, gaps filled from the page's JSON-LD. */
export async function scrapeProductViaScrapeDo(url: string, fetcher: PageFetcher = sharedPageFetcher()): Promise<ProductData> {
  const key = profileForUrl(url)?.key ?? 'default';
  const res = await fetcher.fetch(url, { kind: 'product', isUsable: (h, u) => isProductPage(parseProduct(key, h, u)) });
  return { ...parseProduct(key, res.html, res.finalUrl || url), productUrl: url };
}

/** Grocery pages (Talabat Mart, Deliveroo HOP, Noon Minutes): usable when the page carries its data. */
export async function fetchGroceryPageViaScrapeDo(url: string, fetcher: PageFetcher = sharedPageFetcher()): Promise<string> {
  const key = profileForUrl(url)?.key;
  const isUsable = key === 'noon-minutes'
    ? (h: string) => h.includes('/now-product/')
    : (h: string) => h.includes('__NEXT_DATA__');
  const res = await fetcher.fetch(url, { kind: 'listing', isUsable });
  return res.html;
}

/** XML sitemaps (Carrefour product discovery). */
export async function fetchSitemapViaScrapeDo(url: string, fetcher: PageFetcher = sharedPageFetcher()): Promise<string> {
  const res = await fetcher.fetch(url, { kind: 'listing', isUsable: h => /<(urlset|sitemapindex)\b/i.test(h) || h.includes('<loc>') });
  return res.html;
}

/** Credits and pages per platform since the process started (for run summaries and the admin panel). */
export function scrapeDoUsage() {
  return sharedProfiledFetcher().usage();
}
