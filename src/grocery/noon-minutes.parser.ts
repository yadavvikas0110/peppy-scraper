import * as cheerio from 'cheerio';
import type { TalabatGroceryItem, TalabatGroceryParseResult } from './talabat-grocery.types';
import { isPlaceholderImage } from './placeholder-images';

// noon Minutes renders each product as a card containing:
//   a[href*="/now-product/<SKU>/"]        → product link (SKU = stable externalId)
//   [class*="_title_"]       (h2)         → name  (e.g. "Nada Chocolate Low Fat Protein Milk")
//   [class*="_sizeInfo_"]    (span)       → pack size (e.g. "320ml - 30g Protein")
//   [class*="_productPrice_"](strong)     → selling price (AED major units, e.g. "6.15")
//   [class*="_oldPrice_"]    (span)       → was-price when discounted (e.g. "6.25")
//   img                                    → product image
// Classes are CSS-module hashed (_name_<hash>), so we match on the stable name part via [class*=].
// Verified live on minutes.noon.com/uae-en/search/?f[category]=... (Dubai store, en-ae locale).

const PRODUCT_LINK = 'a[href*="/now-product/"]';
const PRICE_SEL = '[class*="_productPrice_"]';
const TITLE_SEL = '[class*="_title_"]';
const SIZE_SEL = '[class*="_sizeInfo_"]';
const OLD_PRICE_SEL = '[class*="_oldPrice_"]';
const OOS_RE = /sold out|out of stock|notify me|unavailable/i;

/** "6.15", "AED 6.15", "6,150" → 6.15. Returns undefined when no number is present. */
function toPrice(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = raw.replace(/,/g, '').match(/\d+(\.\d+)?/);
  if (!m) return undefined;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : undefined;
}

function skuFromHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  const m = href.match(/\/now-product\/([^/?#]+)/);
  return m ? m[1] : undefined;
}

// ─── Catalogue data embedded in the page ─────────────────────────────────────
// The server response already carries every product of the page (up to 200) as a JavaScript object stream:
//   {type:"instantPLPItem",…,data:$R[n]={type:"product",product:$R[n]={brand:"Pringles",…,sku:"Z…-1",title:"…",price:19.1,
//    offerPrice:11.05,sizeInfo:"165g",isBuyable:!0,media:$R[n]=[$R[n]={…,path:"https://…jpg?width=400",type:"image"}]}}}
// while only about half of them are rendered as cards. Verified live 19 Dec 2026 with a plain request (1 credit).

const EMBEDDED_PRODUCT_RE = /type:"product",product:(?:\$R\[\d+\]=)?\{/g;

/** Top-level `key:value` pairs (raw text) of the object literal whose "{" is at `open`. The text is never evaluated. */
function topLevelFields(s: string, open: number): Map<string, string> {
  const out = new Map<string, string>();
  let depth = 0;
  let inStr = false;
  let start = open + 1;
  const add = (end: number) => {
    const m = /^\s*"?([A-Za-z_$][\w$]*)"?:([\s\S]*)$/.exec(s.slice(start, end));
    if (m) out.set(m[1], m[2]);
  };
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      if (--depth === 0) { add(i); return out; }
    } else if (c === ',' && depth === 1) { add(i); start = i + 1; }
  }
  return new Map(); // cut off before its end
}

function literalString(raw: string | undefined): string | undefined {
  if (!raw || !raw.startsWith('"')) return undefined;
  try {
    const v = JSON.parse(raw.replace(/\\x([0-9a-fA-F]{2})/g, '\\u00$1'));
    return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() || undefined : undefined;
  } catch {
    return undefined;
  }
}

const literalNumber = (raw: string | undefined): number | undefined => {
  const n = raw === undefined || raw === 'null' ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

function embeddedItems(html: string): TalabatGroceryItem[] {
  const items = new Map<string, TalabatGroceryItem>();
  for (const m of html.matchAll(EMBEDDED_PRODUCT_RE)) {
    const f = topLevelFields(html, m.index! + m[0].length - 1);
    const sku = literalString(f.get('sku'));
    const title = literalString(f.get('title'));
    const brand = literalString(f.get('brand'));
    // The card shows "<brand> <title>"
    const name = title && brand && !title.toLowerCase().startsWith(brand.toLowerCase()) ? `${brand} ${title}` : title;
    const listPrice = literalNumber(f.get('strikedPrice')) ?? literalNumber(f.get('price'));
    const price = literalNumber(f.get('offerPrice')) ?? literalNumber(f.get('salePrice')) ?? literalNumber(f.get('price'));
    if (!sku || !name || price === undefined || items.has(sku)) continue;
    const size = literalString(f.get('sizeInfo'));
    // media can list badge icons ("chilled", "calendar") before the product photo: take the first real picture
    const image = [...(f.get('media') ?? '').matchAll(/path:("https:(?:[^"\\]|\\.)*")/g)]
      .map(p => literalString(p[1]))
      .find(u => !!u && !isPlaceholderImage(u))
      ?.replace(/([?&]width=)\d+/, '$1320'); // the size the cards use, so images already on our S3 are reused
    items.set(sku, {
      id: sku,
      sku,
      title: size && !name.toLowerCase().includes(size.toLowerCase()) ? `${name}, ${size}` : name,
      slug: sku,
      price,
      originalPrice: listPrice && listPrice > price ? listPrice : undefined,
      image,
      images: image ? [image] : [],
      stockAmount: f.get('isBuyable') === '!1' ? 0 : f.get('isBuyable') === '!0' ? 1 : null,
    });
  }
  return [...items.values()];
}

/**
 * Pure parser for a rendered noon Minutes category/search page: HTML in, products out. Never
 * fetches, never persists. Empty item list (with a warning) when no product cards are present
 * (e.g. the SPA didn't render, or a non-UAE exit resolved no store).
 */
export function parseNoonMinutes(html: string, sourceUrl: string): TalabatGroceryParseResult {
  const warnings: string[] = [];
  const result: TalabatGroceryParseResult = { store: { name: 'Noon Minutes' }, items: [], sourceUrl, currentPage: 1, pageCount: 1, warnings };

  const pages = Number(/\bnbPages:(\d+)/.exec(html)?.[1]);
  if (pages > 0) result.pageCount = pages;
  result.items = embeddedItems(html);
  if (result.items.length) return result;

  // No embedded data: read the rendered cards
  const $ = cheerio.load(html);
  const priceEls = $(PRICE_SEL);
  if (priceEls.length === 0) {
    warnings.push('no product cards found (page may not have rendered or no UAE store resolved)');
    return result;
  }

  const seen = new Set<string>();
  priceEls.each((_i, el) => {
    // The card is the nearest ancestor that also holds a product link.
    const card = $(el).parents().filter((_j, p) => $(p).find(PRODUCT_LINK).length > 0).first();
    if (card.length === 0) return;

    const href = card.find(PRODUCT_LINK).first().attr('href');
    const sku = skuFromHref(href);
    if (!sku) return;
    if (seen.has(sku)) return; // one card per SKU

    const name = card.find(TITLE_SEL).first().text().replace(/\s+/g, ' ').trim();
    if (!name) {
      warnings.push(`card ${sku}: missing name — skipped`);
      return;
    }
    const price = toPrice($(el).text());
    if (price === undefined) {
      warnings.push(`card ${sku} ("${name}"): missing/invalid price — skipped`);
      return;
    }
    seen.add(sku);

    const size = card.find(SIZE_SEL).first().text().replace(/\s+/g, ' ').trim();
    const title = size && !name.toLowerCase().includes(size.toLowerCase()) ? `${name}, ${size}` : name;
    const oldPrice = toPrice(card.find(OLD_PRICE_SEL).first().text());
    const img = card.find('img').first();
    const imageUrl = (img.attr('src') || img.attr('data-src') || '').trim() || undefined;
    const images = imageUrl ? [imageUrl] : [];
    const cardText = card.text();
    const stockAmount = OOS_RE.test(cardText) ? 0 : null;

    const item: TalabatGroceryItem = {
      id: sku,
      sku,
      title,
      slug: sku,
      price,
      originalPrice: oldPrice && oldPrice > price ? oldPrice : undefined,
      image: imageUrl,
      images,
      stockAmount,
    };
    result.items.push(item);
  });

  if (result.items.length === 0) warnings.push('product cards present but none parsed cleanly');
  return result;
}
