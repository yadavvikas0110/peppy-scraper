import { parseAmazon } from '../parsers/amazon.parser';
import { fillFromJsonLd } from '../parsers/jsonld';
import { parseAmazonSearchCards } from '../parsers/search/amazon.search.parser';
import type { ProductData } from '../parsers/types';
import type { TrialPageKind, TrialProvider } from './trial.args';
import type { TrialPage } from './trial.run';

/** What the production parsers read from each page, and how the two providers' pages compare. Pure functions. */

type Value = string | number | boolean | null;
export type Fields = Record<string, Value>;
export interface TrialExtract {
  /** The page holds what the pipeline needs: a product name, or at least one product card */
  usable: boolean;
  /** Product page: its fields. Search page: one entry per card. By ASIN. */
  items: Record<string, Fields>;
}

const CARD_FIELDS = ['productName', 'price', 'originalPrice', 'imageUrl', 'ratings', 'reviewCount', 'inStock', 'brand'] as const;
const PRODUCT_FIELDS = [...CARD_FIELDS, 'currency', 'description', 'gtin'] as const;
export const FIELDS: Record<TrialPageKind, readonly string[]> = { product: [...PRODUCT_FIELDS, 'imageCount'], listing: CARD_FIELDS };

const asinOf = (url: string | null | undefined): string | null => /\/dp\/([A-Z0-9]{10})(?=[/?]|$)/.exec(url ?? '')?.[1] ?? null;

function pick(p: ProductData, names: ReadonlyArray<(typeof PRODUCT_FIELDS)[number]>): Fields {
  return Object.fromEntries(names.map(n => {
    const v = p[n];
    return [n, v === undefined || v === '' ? null : typeof v === 'string' ? v.slice(0, 300) : v];
  }));
}

export function readPage(kind: TrialPageKind, html: string, finalUrl: string): TrialExtract {
  if (kind === 'listing') {
    const items: Record<string, Fields> = {};
    for (const card of parseAmazonSearchCards(html, finalUrl)) {
      const asin = asinOf(card.productUrl);
      if (asin) items[asin] = pick(card, CARD_FIELDS);
    }
    return { usable: Object.keys(items).length > 0, items };
  }
  const product = fillFromJsonLd(parseAmazon(html, finalUrl), html);
  return {
    usable: !!product.productName,
    items: { [asinOf(finalUrl) ?? 'unknown']: { ...pick(product, PRODUCT_FIELDS), imageCount: product.imageUrls.length || null } },
  };
}

const count = <T>(items: T[], key: (item: T) => string | number | undefined): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const i of items) { const k = key(i); if (k !== undefined) out[k] = (out[k] ?? 0) + 1; }
  return out;
};
const rate = (part: number, of: number): number | null => (of ? Math.round((part / of) * 1000) / 1000 : null);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

/** Below this many values a p95 is just the slowest page */
const MIN_FOR_P95 = 20;

function latency(pages: TrialPage[]) {
  const ms = pages.map(p => p.requestMs).filter((v): v is number => v !== undefined).sort((a, b) => a - b);
  const at = (q: number) => ms[Math.max(0, Math.ceil(ms.length * q) - 1)];
  return { pages: ms.length, avgMs: ms.length ? Math.round(sum(ms) / ms.length) : null, medianMs: at(0.5) ?? null, p95Ms: ms.length >= MIN_FOR_P95 ? at(0.95) : null, maxMs: ms[ms.length - 1] ?? null };
}

function completeness(pages: TrialPage[], kind: TrialPageKind) {
  const items = pages.filter(p => p.kind === kind && p.extract?.usable).flatMap(p => Object.values(p.extract!.items));
  return {
    items: items.length,
    fields: Object.fromEntries(FIELDS[kind].map(f => {
      const present = items.filter(i => i[f] !== null).length;
      return [f, { present, missing: items.length - present, rate: rate(present, items.length) }];
    })),
  };
}

export function summarize(all: TrialPage[], provider: TrialProvider) {
  const pages = all.filter(p => p.provider === provider && p.outcome !== 'not_attempted');
  const fetched = pages.filter(p => p.outcome === 'fetched');
  const usable = fetched.filter(p => p.extract?.usable);
  const credits = pages.map(p => p.credits).filter((c): c is number => c !== undefined);
  return {
    pages: pages.length,
    /** No request was sent: the run had ended, or robots.txt and the allowed paths exclude the page */
    notAttempted: count(all.filter(p => p.provider === provider && p.outcome === 'not_attempted'), p => p.error ?? 'run_ended'),
    fetched: fetched.length,
    fetchSuccessRate: rate(fetched.length, pages.length),
    /** Fetched and readable by our parser: the figure that matters */
    usable: usable.length,
    usableRate: rate(usable.length, pages.length),
    statuses: count(pages, p => p.status ?? 'none'),
    errors: count(pages, p => p.error),
    refusals: {
      total: pages.filter(p => p.error === 'blocked' || p.error === 'auth' || p.error === 'rate_limited').length,
      blockedOrCaptcha: pages.filter(p => p.error === 'blocked').length,
      loginRequired: pages.filter(p => p.error === 'auth').length,
      rateLimited: pages.filter(p => p.error === 'rate_limited').length,
    },
    latency: latency(pages),
    cost: {
      requests: sum(pages.map(p => p.requests)),
      megabytes: Math.round(sum(pages.map(p => p.bytes ?? 0)) / 10_000) / 100,
      ...(provider === 'scrape-do' ? {
        credits: sum(credits),
        creditsPerUsablePage: usable.length ? Math.round((sum(credits) / usable.length) * 100) / 100 : null,
        pagesWithoutCreditFigure: pages.length - credits.length,
      } : {}),
    },
    productFields: completeness(pages, 'product'),
    cardFields: completeness(pages, 'listing'),
  };
}

interface FieldComparison { compared: number; same: number; different: number; onlyInternal: number; onlyScrapeDo: number; missingInBoth: number }

const MAX_DIFFERENCES = 50;

/** Same URL, both pages usable, and the same product: everything else is listed as not comparable, with the reason. */
export function compare(pages: TrialPage[]) {
  const notComparable: Array<{ url: string; reason: string }> = [];
  const differences: Array<{ url: string; asin: string; field: string; internal: Value; scrapeDo: Value }> = [];
  const byKind = (kind: TrialPageKind) => ({
    pages: 0, items: 0,
    fields: Object.fromEntries(FIELDS[kind].map(f => [f, { compared: 0, same: 0, different: 0, onlyInternal: 0, onlyScrapeDo: 0, missingInBoth: 0 } as FieldComparison])),
  });
  const kinds = { product: byKind('product'), listing: { ...byKind('listing'), cardsOnlyInternal: 0, cardsOnlyScrapeDo: 0 } };

  for (const url of new Set(pages.map(p => p.url))) {
    const side = (provider: TrialProvider) => pages.find(p => p.url === url && p.provider === provider);
    const ours = side('internal-http');
    const theirs = side('scrape-do');
    if (!ours || !theirs) continue;
    const missing = [ours, theirs].filter(p => !p.extract?.usable)
      .map(p => `${p.provider}: ${p.outcome === 'fetched' ? 'page without the expected data' : p.error ?? 'not attempted'}`);
    if (missing.length) { notComparable.push({ url, reason: missing.join('; ') }); continue; }
    const a = ours.extract!.items;
    const b = theirs.extract!.items;
    const shared = Object.keys(a).filter(k => k in b);
    if (!shared.length) { notComparable.push({ url, reason: 'the two pages show different products' }); continue; }

    const total = kinds[ours.kind];
    total.pages++;
    total.items += shared.length;
    if (ours.kind === 'listing') {
      kinds.listing.cardsOnlyInternal += Object.keys(a).length - shared.length;
      kinds.listing.cardsOnlyScrapeDo += Object.keys(b).length - shared.length;
    }
    for (const asin of shared) for (const field of FIELDS[ours.kind]) {
      const f = total.fields[field];
      const [x, y] = [a[asin][field], b[asin][field]];
      f.compared++;
      if (x === null && y === null) f.missingInBoth++;
      else if (y === null) f.onlyInternal++;
      else if (x === null) f.onlyScrapeDo++;
      else if (x === y) f.same++;
      else {
        f.different++;
        if (differences.length < MAX_DIFFERENCES) differences.push({ url, asin, field, internal: x, scrapeDo: y });
      }
    }
  }
  return { ...kinds, notComparable, differences };
}

export const NOTES = [
  'This report does not rank the providers. A fetched page counts for nothing unless it is usable and its fields agree.',
  'Scrape.do ran with one plain request per page. In production it may go on to other options, which cost more and succeed more often.',
  'A field missing in both pages is usually missing at the retailer (no discount, no rating), not a parser fault.',
  'The two pages of a pair are fetched one after the other: price and stock can change in between, and search results are personalised.',
  'Latency is the time of the requests alone, without the configured delay. Below 20 pages no p95 is given.',
  'The cost of our own client (server, bandwidth, proxy) is not known here: only requests and megabytes are counted.',
];
