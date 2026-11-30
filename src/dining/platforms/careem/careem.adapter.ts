import { createScrapeDoClient, ScrapeDoClient } from '../../../shared/scrapedo/scrapedo.client';
import type { ScrapeDoRequestOptions } from '../../../shared/scrapedo/scrapedo.types';
import type { StableSourceIdentity } from '../../dining.source-key';
import type { DiningLocale } from '../../dining.types';
import type { DiningPlatformAdapter, PlatformIdentityInputs, PlatformParseContext } from '../platform.types';
import { hasCareemMenuData, parseCareemMenu, readCareemUrlIdentity } from './careem.parser';
import type { CareemParseResult } from './careem.types';

export const CAREEM_HOSTS = ['careem.com'] as const;

// Scrape.do options for a Careem outlet page (measured 27 Nov 2026). The menu is server-rendered into
// the OutletHero island props, so a plain datacenter request is enough: every capture (EN, AR, listing)
// returned 200 at 1 credit in 2–4 s. `geoCode=ae` on a plain request hung past 100 s twice, so it is
// NOT used. The fallback is a UAE residential request (`super` + `geoCode=ae`), which also worked: 10 credits.
export const CAREEM_FETCH_DEFAULTS: ScrapeDoRequestOptions = {};
export const CAREEM_FALLBACK_FETCH_OPTIONS: ScrapeDoRequestOptions = { super: true, geoCode: 'ae' };

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function isCareemHost(host: string): boolean {
  const h = host.toLowerCase();
  return CAREEM_HOSTS.some(c => h === c || h === `www.${c}`);
}

// https://www.careem.com/<en|ar>-<country>/food/[city/<city>/]outlet/<slug>-<outletId>/
export function isCareemMenuUrl(url: string): boolean {
  const parsed = parseUrl(url);
  if (!parsed || parsed.protocol !== 'https:' || !isCareemHost(parsed.hostname)) return false;
  const s = parsed.pathname.split('/').filter(Boolean);
  if (s.length < 4 || !/^(en|ar)-[a-z]{2}$/i.test(s[0]) || s[1] !== 'food') return false;
  const rest = s.slice(2);
  const outletPart = rest[0] === 'city' ? (rest.length === 4 && /^[a-z0-9-]+$/i.test(rest[1]) ? rest.slice(2) : null) : rest;
  return !!outletPart && outletPart.length === 2 && outletPart[0] === 'outlet' && /^[a-z0-9-]*-[1-9]\d*$/i.test(outletPart[1]);
}

export function detectCareemLocale(url: string, fallback: DiningLocale = 'en'): DiningLocale {
  return readCareemUrlIdentity(url).locale ?? fallback;
}

// Swaps the language half of the locale segment (en-ae ↔ ar-ae); the country is kept.
export function toCareemLocaleUrl(url: string, locale: DiningLocale): string {
  const parsed = parseUrl(url);
  if (!parsed) throw new Error('Invalid Careem URL');
  const segments = parsed.pathname.split('/').filter(Boolean);
  const match = segments[0] ? /^(en|ar)-([a-z]{2})$/i.exec(segments[0]) : null;
  if (!match) throw new Error('Careem URL has no locale segment');
  segments[0] = `${locale}-${match[2].toLowerCase()}`;
  parsed.pathname = `/${segments.join('/')}${parsed.pathname.endsWith('/') ? '/' : ''}`;
  return parsed.toString();
}

export function getCareemFetchOptions(_url: string, _locale: DiningLocale): ScrapeDoRequestOptions {
  return { ...CAREEM_FETCH_DEFAULTS };
}

export function getCareemFallbackFetchOptions(_url: string, _locale: DiningLocale): ScrapeDoRequestOptions {
  return { ...CAREEM_FALLBACK_FETCH_OPTIONS };
}

// ─── Identity ────────────────────────────────────────────────────────────────
// Restaurant: Careem outlet ID → URL slug anchor ("barbar-1037932"). The brand slug ("barbar") is
//             shared by every outlet and is never used.
// Category:   Careem section ID → position. Synthetic sections ("Bestsellers") are skipped.
// Item:       Careem item ID → position within its category. The same 232 item IDs, in the same
//             real-section order, appear on the /en-ae and /ar-ae pages of the captured outlet.

export function getCareemIdentityInputs(result: CareemParseResult): PlatformIdentityInputs {
  const r = result.restaurant;
  const restaurant: StableSourceIdentity | null = r?.platformRestaurantId
    ? { kind: 'id', value: r.platformRestaurantId }
    : r?.slug
      ? { kind: 'anchor', value: r.slug }
      : null;

  const categories = result.categories.map((c, categoryIndex) => ({
    categoryIndex,
    identity: c.platformCategoryId
      ? { kind: 'id' as const, value: c.platformCategoryId }
      : { kind: 'position' as const, value: c.sortOrder },
  }));

  const items: PlatformIdentityInputs['items'] = [];
  const unresolvedItemIndexes: number[] = [];
  result.items.forEach((item, itemIndex) => {
    if (item.platformItemId) {
      items.push({ itemIndex, identity: { kind: 'id', value: item.platformItemId }, categoryIndex: item.categoryIndex });
    } else if (item.categoryIndex !== undefined && item.positionInCategory !== undefined) {
      items.push({ itemIndex, identity: { kind: 'position', value: item.positionInCategory }, categoryIndex: item.categoryIndex });
    } else {
      unresolvedItemIndexes.push(itemIndex);
    }
  });

  return { restaurant, categories, items, unresolvedItemIndexes };
}

export const careemAdapter: DiningPlatformAdapter<CareemParseResult> = {
  platform: 'careem',
  matchesUrl: isCareemMenuUrl,
  detectLocale: detectCareemLocale,
  toLocaleUrl: toCareemLocaleUrl,
  getFetchOptions: getCareemFetchOptions,
  getFallbackFetchOptions: getCareemFallbackFetchOptions,
  isUsablePage: hasCareemMenuData,
  parse: (html: string, context: PlatformParseContext) => parseCareemMenu(html, context),
  getIdentityInputs: getCareemIdentityInputs,
  getAlternateUrls: result => result.restaurant?.alternateUrls ?? {},
  // No offer data appeared on any captured outlet or listing page (outlet.promotion was always empty).
};

// ─── Fetch (one Scrape.do request per call; parse only, never persists) ─────

export interface CareemFetchResult {
  locale: DiningLocale;
  url: string;
  statusCode: number;
  finalUrl: string;
  cost: { requestCost?: number; remainingCredits?: number; attempts: number; durationMs: number };
  result: CareemParseResult;
}

export interface CareemFetchDeps {
  client?: ScrapeDoClient;
  logger?: Pick<Console, 'log'>;
}

let defaultClient: ScrapeDoClient | null = null;

export async function fetchCareemMenu(url: string, locale: DiningLocale, deps: CareemFetchDeps = {}): Promise<CareemFetchResult> {
  if (!isCareemMenuUrl(url)) throw new Error('Not a Careem outlet URL');
  const client = deps.client ?? (defaultClient ??= createScrapeDoClient());
  const logger = deps.logger ?? console;
  const localeUrl = toCareemLocaleUrl(url, locale);

  const response = await client.fetchHtml(localeUrl, getCareemFetchOptions(localeUrl, locale));
  const cost = {
    requestCost: response.requestCost,
    remainingCredits: response.remainingCredits,
    attempts: response.attempts,
    durationMs: response.durationMs,
  };
  logger.log(
    `[dining] careem ${locale} status=${response.statusCode} cost=${cost.requestCost ?? 'n/a'} ` +
      `remaining=${cost.remainingCredits ?? 'n/a'} attempts=${cost.attempts} ${cost.durationMs}ms`
  );
  const result = parseCareemMenu(response.html, { locale, sourceUrl: localeUrl });
  return { locale, url: localeUrl, statusCode: response.statusCode, finalUrl: response.finalUrl, cost, result };
}
