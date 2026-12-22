import type { TalabatGroceryItem } from './talabat-grocery.types';

/** One product of a listing page: the shared grocery item plus its own page. */
export interface ListingItem extends TalabatGroceryItem {
  sku: string;
  productUrl: string;
  /** Set when the page itself tells the category (product pages); otherwise the category's own is used */
  subCategory?: string;
}

export interface ListingPage {
  items: ListingItem[];
  /** Pages of this category we can read; 0 for an empty category, null when the page did not carry its product list */
  pageCount: number | null;
  /** Products the shop says the category has */
  total?: number;
  /** For a shop that only links to the next page (followNext): whether there is one */
  hasNext?: boolean;
}

export interface ListingCategory {
  slug: string;
  subCategory: string;
  /** The exact pages to read, when they are known beforehand (product pages from a sitemap) instead of ?page=1, 2, … */
  urls?: string[];
}

export type FetchPage = (url: string, isUsable: (body: string) => boolean) => Promise<string>;

/** A shop read by category listing pages (Lulu, Kibsons, Spinneys Swift). Adding one = one of these + a GROCERY_JOBS entry. */
export interface ListingPlatform {
  /** Job key, retailerId and tag */
  key: string;
  retailerName: string;
  categories: ListingCategory[];
  /** For a shop whose list is read from the site at the start of each run; replaces `categories` */
  loadCategories?: (fetchPage: FetchPage) => Promise<ListingCategory[]>;
  pageUrl: (slug: string, page: number) => string;
  parse: (body: string, slug: string) => ListingPage;
  /**
   * The page count is not known up front: read page 1, 2, … while a page says there is a next one, up to this many
   * pages per category (Careem Quik's "Next" link, Amazon Now's hasMoreResults).
   */
  followNext?: number;
  /** Least time between two requests to this shop, whatever the concurrency (a robots.txt Crawl-delay) */
  minIntervalMs?: number;
  /** Env prefix: <PREFIX>_MAX_REQUESTS, <PREFIX>_CONCURRENCY */
  envPrefix: string;
  concurrency: number;
  /** Categories collected and saved together: a stop or crash loses at most this many */
  categoriesPerSave: number;
  lockFile: string;
  stopFile: string;
}
