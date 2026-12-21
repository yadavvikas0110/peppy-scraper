import { CoordinationError, CrawlError } from '../shared/crawl/crawl.errors';
import type { CrawlEnvironment } from '../shared/crawl/page-fetcher';
import type { LocalProvider } from './local-test.args';
import type { Target } from './local-test.plan';
import type { FoundProduct, PageRead, Retailer } from './retailers';

/** Fetches the approved pages one after the other and says for each what came of it. */

export type Outcome =
  | 'success'          // the expected product data was read
  | 'links_only'       // a listing without product data of its own, only links to products
  | 'incomplete'       // a product, but without its price
  | 'wrong_page'       // another product than the one asked for
  | 'parser_failed'    // the page shows product data that our parser does not read
  | 'empty_result'     // a page without product data
  | 'network_failure' | 'http_error'
  | 'robots_restricted' | 'access_policy'
  | 'forbidden_403' | 'rate_limited_429' | 'captcha' | 'login_required'
  | 'request_cap' | 'cancelled' | 'local_problem'
  | 'not_attempted';

/** The retailer refused us, or its rules exclude the page. The run ends: nothing else is tried. */
export const REFUSED: ReadonlySet<Outcome> = new Set(['forbidden_403', 'rate_limited_429', 'captcha', 'login_required']);
const ENDS_RUN: ReadonlySet<Outcome> = new Set([...REFUSED, 'request_cap', 'cancelled', 'local_problem']);

export interface SaveResult { database: string; collection: string; inserted: number; updated: number; unchanged: number; skipped: number; /** Documents found again afterwards */ readBack: number; notes: string[] }

export interface PageResult extends Target {
  outcome: Outcome;
  reason: string | null;
  provider: LocalProvider | 'file';
  status: number | null;
  finalUrl: string | null;
  robots: 'allowed' | 'disallowed' | 'unreadable' | 'not_checked';
  /** Requests sent for this page, robots.txt, redirects and scripts included */
  requests: number;
  requestMs: number | null;
  bytes: number | null;
  productsExtracted: number;
  linksFound: number;
  /** Listing pages: product addresses found, not fetched. To test them, add them to the approvals file. */
  discovered: string[];
  /** Fields missing in how many of the products */
  missingFields: Record<string, number>;
  /** The page looks like one that is filled by JavaScript */
  needsBrowser: 'likely' | 'no' | 'unknown';
  warnings: string[];
  products: FoundProduct[];
  saved: SaveResult | null;
}

const SHOWN = 10;
const DISCOVERED = 50;
const visibleText = (html: string) => html.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
/** Signs that a page is about products, independent of our parsers */
const PRODUCT_SIGNS = /"@type"\s*:\s*\[?\s*"(Product|ProductGroup|ItemList)"|itemprop=["']price["']|property=["'](og:type["'][^>]*product|product:price)/i;
const PRICE = /(AED|د\.إ)\s?\d|\d\s?(AED|د\.إ)/i;

const FIELDS = ['name', 'brand', 'price', 'originalPrice', 'currency', 'externalId', 'productUrl', 'imageUrl'] as const;

export function judge(retailer: Retailer, target: Target, page: { body: string; finalUrl: string }, read: PageRead | Error): Pick<PageResult, 'outcome' | 'reason' | 'needsBrowser'> {
  const text = visibleText(page.body);
  const shell = text.length < 600 && /<script\b/i.test(page.body);
  const none = (): Pick<PageResult, 'outcome' | 'reason' | 'needsBrowser'> => {
    const signs = PRODUCT_SIGNS.test(page.body) || PRICE.test(text);
    if (signs) return { outcome: 'parser_failed', reason: 'The page shows product data, but our parser read no product', needsBrowser: 'no' };
    return { outcome: 'empty_result', reason: shell ? 'Almost no text without JavaScript' : 'No product data on the page', needsBrowser: shell ? 'likely' : 'unknown' };
  };
  if (read instanceof Error) {
    const found = none();
    return found.outcome === 'empty_result' && shell ? found : { ...found, outcome: 'parser_failed', reason: `Parser error: ${read.message.slice(0, 200)}` };
  }
  if (target.kind === 'product') {
    const wanted = retailer.idOf?.(target.url);
    const got = retailer.idOf?.(page.finalUrl);
    if (wanted && wanted !== got) return { outcome: 'wrong_page', reason: `Asked for product ${wanted}, the shop delivered ${got ?? 'another page'}`, needsBrowser: 'no' };
  }
  if (!read.products.length) {
    if (!read.links) return none();
    return { outcome: 'links_only', reason: 'Product links found, but no product data: test a product page too', needsBrowser: 'no' };
  }
  const usable = read.products.filter(p => p.name && (p.price !== null || p.availability === 'unavailable'));
  if (!usable.length) return { outcome: 'incomplete', reason: 'No product has both a name and a price', needsBrowser: shell ? 'likely' : 'unknown' };
  return { outcome: 'success', reason: usable.length < read.products.length ? `${read.products.length - usable.length} product(s) without a price` : null, needsBrowser: 'no' };
}

export function outcomeOf(e: CrawlError): Outcome {
  if (e instanceof CoordinationError) return 'local_problem';
  switch (e.category) {
    case 'network': case 'timeout': case 'proxy': return 'network_failure';
    case 'server_error': case 'client_error': case 'not_found': return 'http_error';
    case 'policy_unknown': return 'robots_restricted';
    case 'disallowed': return /^robots\.txt/.test(e.message) ? 'robots_restricted' : 'access_policy';
    case 'disabled': return 'access_policy';
    case 'blocked': return e.status === 403 && !/anti-bot/.test(e.message) ? 'forbidden_403' : 'captcha';
    case 'rate_limited': return 'rate_limited_429';
    case 'auth': return 'login_required';
    case 'budget': return 'request_cap';
    case 'cancelled': return 'cancelled';
    case 'unusable': return 'empty_result';
    default: return 'local_problem'; // config, account, our browser, a pause
  }
}

const blank = (target: Target, provider: PageResult['provider']): PageResult => ({
  ...target, provider, outcome: 'not_attempted', reason: null, status: null, finalUrl: null, robots: 'not_checked', requests: 0, requestMs: null, bytes: null,
  productsExtracted: 0, linksFound: 0, discovered: [], missingFields: {}, needsBrowser: 'unknown', warnings: [], products: [], saved: null,
});

/** Reads one page with the pipeline's functions; used for fetched pages and for saved files */
export async function readPage(retailer: Retailer, target: Target, page: { body: string; finalUrl: string }, provider: PageResult['provider'], save?: (read: PageRead, page: { url: string; body: string; finalUrl: string }) => Promise<SaveResult>): Promise<PageResult> {
  const read = await retailer.read({ url: target.url, ...page }, target.kind).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
  const result: PageResult = { ...blank(target, provider), ...judge(retailer, target, page, read), finalUrl: page.finalUrl, bytes: Buffer.byteLength(page.body) };
  if (read instanceof Error) return result;
  result.productsExtracted = read.products.length;
  result.linksFound = read.links;
  result.discovered = (read.linkUrls ?? []).slice(0, DISCOVERED);
  if (target.category) for (const { data } of read.data.shopping ?? []) { data.broadCategory = target.category.broad; data.subCategory = target.category.sub; }
  result.warnings = read.warnings.slice(0, 10);
  const canonical = /<link\b[^>]*\brel=["']canonical["'][^>]*>/i.exec(page.body)?.[0].match(/\bhref=["']([^"']+)/i)?.[1];
  const [asked, named] = [target.url, canonical].map(u => retailer.idOf?.(u ?? '') ?? null);
  if (target.kind === 'product' && asked && named && asked !== named) result.warnings.push(`Check the product: asked for ${asked}, the page calls itself ${named} (often another variant)`);
  result.products = read.products.slice(0, SHOWN);
  for (const f of FIELDS) {
    const missing = read.products.filter(p => p[f] === null || p[f] === '').length;
    if (missing) result.missingFields[f] = missing;
  }
  const unknownStock = read.products.filter(p => p.availability === 'unknown').length;
  if (unknownStock) result.missingFields.availability = unknownStock;
  // A page that is not what was asked for must not reach a database, not even a local one
  if (save && result.outcome === 'success' && read.products.length) result.saved = await save(read, { url: target.url, ...page });
  return result;
}

export interface RunDeps {
  retailer: Retailer;
  provider: LocalProvider;
  targets: Target[];
  crawl: Pick<CrawlEnvironment, 'fetch' | 'usage'>;
  signal: AbortSignal;
  save?: Parameters<typeof readPage>[4];
  onBody?: (target: Target, body: string) => void;
  onPage?: (page: PageResult) => void;
}

export async function runLocalTest(deps: RunDeps): Promise<{ pages: PageResult[]; requestsSent: number; stoppedBy: Outcome | null }> {
  const { retailer, provider, crawl, signal } = deps;
  const pages: PageResult[] = [];
  const sent = () => crawl.usage()[`${retailer.platform}/${provider}`]?.budgetUsed ?? 0;
  let stoppedBy: Outcome | null = null;
  for (const target of deps.targets) {
    let result = blank(target, provider);
    if (signal.aborted) stoppedBy ??= 'cancelled';
    if (stoppedBy) result.reason = `The run had ended (${stoppedBy})`;
    else {
      const before = sent();
      try {
        const res = await crawl.fetch({ platform: retailer.platform, url: target.url, signal });
        // Said by the page itself, not by the settings: no other provider can have fetched it
        if (res.provider !== provider) throw new Error(`The page came from ${res.provider}, not from ${provider}`);
        deps.onBody?.(target, res.body);
        result = { ...await readPage(retailer, target, res, provider, deps.save), status: res.status, robots: 'allowed', requestMs: res.tally?.requestMs ?? res.durationMs };
      } catch (e) {
        if (!(e instanceof CrawlError)) throw e; // ours: a database that cannot be written, for example
        const outcome = outcomeOf(e);
        result = {
          ...result, outcome, reason: e.message, status: e.status ?? null, requestMs: e.tally?.requestMs ?? null,
          robots: e.category === 'policy_unknown' ? 'unreadable' : outcome === 'robots_restricted' ? 'disallowed' : (e.tally?.requests ?? 0) > 0 ? 'allowed' : 'not_checked',
        };
        if (ENDS_RUN.has(outcome) || e.category === 'policy_unknown') stoppedBy = outcome;
      }
      result.requests = sent() - before;
    }
    pages.push(result);
    deps.onPage?.(result);
  }
  return { pages, requestsSent: sent(), stoppedBy };
}
