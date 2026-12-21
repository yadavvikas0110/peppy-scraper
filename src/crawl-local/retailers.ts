import { SITES, SiteKey } from '../config/sites';
import { getDiningPlatformModule } from '../dining/platforms/platform.registry';
import type { DiningPlatform } from '../dining/dining.types';
import { collectCarrefourNow } from '../grocery/carrefour-now.collector';
import { collectDeliverooGrocery } from '../grocery/deliveroo-grocery.collector';
import { LISTING_PLATFORMS } from '../grocery/grocery-all';
import { collectListings } from '../grocery/listing-grocery.collector';
import { collectNoonMinutes } from '../grocery/noon-minutes.collector';
import { collectTalabatGrocery } from '../grocery/talabat-grocery.collector';
import type { BundledProduct, ProductData, StockStatus } from '../parsers/types';
import { toStockStatus } from '../parsers/types';
import { marketplaceIdFor } from '../services/product-identity';
import { scrapeProductViaScrapeDo } from '../services/scrapedo-transport';
import { profileForUrl } from '../shared/scrapedo/scrapedo.profiles';

/**
 * Which existing pipeline reads the pages of a retailer. The page is fetched once, then handed to the pipeline's own
 * functions in place of a fetch, so what is tested here is the code that runs in production.
 */

export type Pipeline = 'shopping' | 'grocery' | 'dining';
export type PageKind = 'product' | 'listing' | 'menu';

/** What the parser found. null = not on the page, or not read by this parser; nothing is filled in. */
export interface FoundProduct {
  name: string | null;
  brand: string | null;
  price: number | null;
  originalPrice: number | null;
  currency: string | null;
  availability: StockStatus;
  externalId: string | null;
  /** Set only when the parser reads one. No shopping parser does: there each variant is a product of its own, told apart by externalId. */
  variant: string | null;
  productUrl: string | null;
  imageUrl: string | null;
}

export interface PageRead {
  products: FoundProduct[];
  /** Listing pages: product links found. Links are not products: each would be a page of its own. */
  links: number;
  /** Their addresses. Each needs an approval of its own before it is fetched. */
  linkUrls?: string[];
  /** What the pipeline said about the page */
  warnings: string[];
  /** The same data in the form the pipeline stores */
  data: { shopping?: Array<{ site: SiteKey; data: ProductData }>; grocery?: BundledProduct[]; dining?: { platform: DiningPlatform } };
}

export interface Page { url: string; finalUrl: string; body: string }

export interface Retailer {
  key: string;
  name: string;
  pipeline: Pipeline;
  /** Its key in the crawl settings; its host follows from it, unless given */
  platform: string;
  host?: string;
  kinds: PageKind[];
  /** Function of the running pipeline that this test calls */
  entry: string;
  /** Id of the product a URL asks for, to notice when another one is delivered */
  idOf?: (url: string) => string | null;
  /** URLs the pipeline would refuse; asked before anything is sent */
  accepts?: (url: string) => boolean;
  read(page: Page, kind: PageKind): Promise<PageRead>;
}

/** Collectors print their progress; the report belongs to stdout alone */
const quiet = { log() {}, warn() {}, error() {} };

const fromParser = (site: SiteKey, p: ProductData): FoundProduct => ({
  name: p.productName, brand: p.brand ?? null, price: p.price, originalPrice: p.originalPrice ?? null, currency: p.currency,
  availability: toStockStatus(p.inStock), externalId: marketplaceIdFor(site, p.productUrl), variant: null, productUrl: p.productUrl, imageUrl: p.imageUrl,
});

const fromBundle = (b: BundledProduct): FoundProduct => {
  const [offer] = b.retailers;
  return {
    name: b.name, brand: b.brand ?? null, price: offer.price, originalPrice: offer.originalPrice ?? null, currency: offer.currency,
    availability: toStockStatus(offer.inStock), externalId: offer.externalId ?? null, variant: null, productUrl: offer.productUrl, imageUrl: offer.imageUrl,
  };
};

function shopping(site: SiteKey, name: string): Retailer {
  return {
    key: site, name, pipeline: 'shopping', platform: site, kinds: ['product', 'listing'],
    entry: 'site parser and JSON-LD (product), search parser (listing)',
    idOf: url => marketplaceIdFor(site, url),
    async read(page, kind) {
      if (kind === 'product') {
        // The pipeline's reader, named after its first transport. It gets the page we hold; it sends nothing.
        const data = { ...await scrapeProductViaScrapeDo(page.url, { fetch: async () => ({ html: page.body, finalUrl: page.finalUrl }) }), scrapedAt: new Date().toISOString() };
        return { products: data.productName ? [fromParser(site, data)] : [], links: 0, warnings: [], data: { shopping: [{ site, data }] } };
      }
      const cards = (SITES[site].parseSearchCards?.(page.body, page.finalUrl) ?? []).map(c => ({ ...c, scrapedAt: new Date().toISOString(), detailLevel: 'listing' as const }));
      const linkUrls = [...new Set(SITES[site].parseSearchLinks(page.body, page.finalUrl))];
      return {
        products: cards.map(c => fromParser(site, c)), links: linkUrls.length, linkUrls,
        warnings: SITES[site].parseSearchCards ? [] : ['The pipeline reads only links from this listing; products come from their own pages'],
        data: { shopping: cards.map(data => ({ site, data })) },
      };
    },
  };
}

function grocery(key: string, name: string, platform: string, entry: string, collect: (page: Page) => Promise<{ bundles: BundledProduct[]; warnings: string[] }>, kind: PageKind = 'listing'): Retailer {
  return {
    key, name, pipeline: 'grocery', platform, kinds: [kind], entry,
    async read(page) {
      const { bundles, warnings } = await collect(page);
      return { products: bundles.map(fromBundle), links: 0, warnings, data: { grocery: bundles } };
    },
  };
}

const lastPart = (url: string) => new URL(url).pathname.split('/').filter(Boolean).pop() ?? 'page';
const subCategory = 'Groceries';

function dining(platform: DiningPlatform, name: string, crawl: { platform: string; host?: string }): Retailer {
  const { adapter, mapper } = getDiningPlatformModule(platform)!;
  return {
    key: `${platform}-dining`, name, pipeline: 'dining', ...crawl, kinds: ['menu'], entry: 'runDiningScrape (adapter.parse, mapper.map)', accepts: url => adapter.matchesUrl(url),
    async read(page) {
      const menu = mapper.map(adapter.parse(page.body, { locale: adapter.detectLocale(page.url), sourceUrl: page.url }));
      return {
        products: menu.items.map(i => ({
          name: i.name[menu.locale] ?? i.name.en ?? null, brand: menu.restaurant.name[menu.locale] ?? null, price: i.price, originalPrice: i.originalPrice ?? null, currency: i.currency,
          availability: i.availabilityStatus ?? (i.isAvailable === undefined ? 'unknown' : i.isAvailable ? 'available' : 'unavailable'),
          externalId: i.platformItemId ?? null, variant: null, productUrl: page.url, imageUrl: i.imageUrl ?? null,
        })),
        links: 0, warnings: [...new Set(menu.warnings.map(w => w.code))], data: { dining: { platform } },
      };
    },
  };
}

export const RETAILERS: readonly Retailer[] = [
  shopping('amazon', 'Amazon UAE'), shopping('noon', 'Noon'), shopping('carrefour', 'Carrefour'), shopping('jumbo', 'Jumbo'), shopping('ounass', 'Ounass'),
  shopping('centrepoint', 'Centrepoint'), shopping('homecentre', 'Home Centre'), shopping('sharafdg', 'SharafDG'), shopping('mumzworld', 'Mumzworld'), shopping('namshi', 'Namshi'),
  ...LISTING_PLATFORMS.map(p => grocery(p.key, p.retailerName, p.key.replace(/-swift$/, ''), 'collectListings', ({ url, body }) => {
    const known = p.categories.find(c => new URL(p.pageUrl(c.slug, 1)).pathname === new URL(url).pathname);
    return collectListings(p, { categories: [{ slug: known?.slug ?? lastPart(url), subCategory: known?.subCategory ?? subCategory, urls: [url] }], max: 1, fetchPage: async () => body, logger: quiet });
  }, p.loadCategories ? 'product' : 'listing')),
  grocery('noon-minutes', 'Noon Minutes', 'noon-minutes', 'collectNoonMinutes', ({ url, body }) =>
    collectNoonMinutes({ categories: [{ slug: new URL(url).searchParams.get('f[category]') ?? lastPart(url), subCategory }], max: 1, fetchHtml: async () => body, logger: quiet })),
  grocery('carrefour-now', 'Carrefour Now', 'carrefour-now', 'collectCarrefourNow', ({ url, body }) =>
    collectCarrefourNow({ categories: [{ code: lastPart(url), subCategory }], max: 1, maxPagesPerCategory: 1, fetchHtml: async () => body, logger: quiet })),
  grocery('talabat-mart', 'Talabat Mart', 'talabat', 'collectTalabatGrocery', ({ url, body }) =>
    collectTalabatGrocery({ retailerId: 'talabat', retailerName: 'Talabat Mart', country: 'ae', categories: [{ url, subCategory, tags: ['grocery', 'groceries'] }] }, { max: Infinity, fetchHtml: async () => body, logger: quiet })),
  grocery('deliveroo-hop', 'Deliveroo Hop', 'deliveroo', 'collectDeliverooGrocery', ({ url, body }) =>
    collectDeliverooGrocery([url], { maxRequests: 1, fetchHtml: async () => body, logger: quiet })),
  dining('talabat', 'Talabat (restaurants)', { platform: 'talabat' }),
  dining('deliveroo', 'Deliveroo (restaurants)', { platform: 'deliveroo' }),
  dining('careem', 'Careem (restaurants)', { platform: 'default', host: 'careem.com' }),
];

/** Existing sources this command cannot test, and why */
export const NOT_TESTABLE: Record<string, string> = {
  letstango: 'is read through its Shopify products.json with a client of its own, which does not pass through the crawl providers',
  'noon-food': 'is an API of the Noon app, asked with the app\'s own headers through a residential address',
  keeta: 'has only a listing reader; menus are not on its website',
};

export function retailerOf(key: string): Retailer {
  const found = RETAILERS.find(r => r.key === key.toLowerCase());
  if (found) return found;
  const reason = NOT_TESTABLE[key.toLowerCase()];
  throw new Error(reason ? `${key} cannot be tested here: it ${reason}` : `Unknown retailer "${key}" (known: ${RETAILERS.map(r => r.key).join(', ')})`);
}

/** Is this an address of the retailer? https only, no login in it. */
export function assertRetailerUrl(retailer: Retailer, raw: string): string {
  if (!URL.canParse(raw)) throw new Error(`Not a URL: ${raw}`);
  const u = new URL(raw);
  if (u.protocol !== 'https:' || u.username || u.password || u.port) throw new Error(`Only plain https addresses can be tested: ${u.origin}`);
  const own = retailer.host ? u.hostname === retailer.host || u.hostname.endsWith(`.${retailer.host}`)
    : profileForUrl(u.href)?.key === (retailer.platform === 'carrefour-now' ? 'carrefour' : retailer.platform);
  if (!own) throw new Error(`${u.hostname} does not belong to ${retailer.name}`);
  if (retailer.accepts && !retailer.accepts(u.href)) throw new Error(`Not a page the ${retailer.name} pipeline reads: ${u.href}`);
  u.hash = '';
  return u.href;
}
