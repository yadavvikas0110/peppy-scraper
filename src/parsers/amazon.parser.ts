import * as cheerio from 'cheerio';
import { ProductData } from './types';

// Only containers that hold the buy-box price of *this* product. A page-wide `.a-price`
// also matches carousels, "other sellers" and accessory suggestions, so it is never used.
const BUY_BOX_PRICE_CONTAINERS = [
  '#corePriceDisplay_desktop_feature_div',
  '#corePrice_feature_div',
  '#corePrice_desktop',
  '#apex_desktop',
  '#price_inside_buybox',
  '#newBuyBoxPrice',
  '#tp_price_block_total_price_ww',
];
const LEGACY_PRICE_IDS = ['#priceblock_ourprice', '#priceblock_dealprice', '#priceblock_saleprice'];

const MAX_PLAUSIBLE_PRICE = 1_000_000;

// First money amount and the currency written right before it. Amazon appends prose to the hidden
// price text ("AED 1,099.00 with 15 percent savings"), so the whole string must never be read as one number.
const MONEY_RE = /([A-Za-z؀-ۿ$€£.]{1,6})?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/;

export function parsePrice(text: string): { price: number; currency: string | null } | null {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  const m = MONEY_RE.exec(cleaned);
  if (!m) return null;
  const price = parseFloat(`${m[2].replace(/,/g, '')}.${m[3] ?? '0'}`);
  if (!Number.isFinite(price) || price <= 0 || price > MAX_PLAUSIBLE_PRICE) return null;
  const currency = m[1]?.replace(/\.+$/, '').trim() || null;
  return { price, currency };
}

export function extractAmazonBuyBoxPrice($: cheerio.CheerioAPI): { price: number; currency: string | null } | null {
  for (const container of BUY_BOX_PRICE_CONTAINERS) {
    const scope = $(container).first();
    if (!scope.length) continue;
    // Strike-through list prices (.a-text-price) are not what the customer pays
    const offscreen = scope.find('.priceToPay .aok-offscreen, .priceToPay .a-offscreen, .apexPriceToPay .a-offscreen, .aok-offscreen, .a-price:not(.a-text-price) .a-offscreen')
      .map((_, el) => $(el).text().trim()).get().find(t => /\d/.test(t));
    const fromOffscreen = offscreen ? parsePrice(offscreen) : null;
    if (fromOffscreen) return fromOffscreen;

    const whole = scope.find('.a-price:not(.a-text-price) .a-price-whole').first().text().replace(/[^0-9]/g, '');
    if (whole) {
      const frac = scope.find('.a-price:not(.a-text-price) .a-price-fraction').first().text().replace(/[^0-9]/g, '');
      const sym = scope.find('.a-price:not(.a-text-price) .a-price-symbol').first().text().trim();
      const reconstructed = parsePrice(`${sym}${whole}.${frac || '00'}`);
      if (reconstructed) return reconstructed;
    }
  }
  for (const id of LEGACY_PRICE_IDS) {
    const parsed = parsePrice($(id).first().text());
    if (parsed) return parsed;
  }
  return null;
}

const UNAVAILABLE_RE = /currently unavailable|temporarily out of stock|out of stock|not available|unavailable|we don't know when or if this item will be back/i;
// Long lead times mean the item is backordered, not on hand
const BACKORDER_RE = /usually (?:ships|dispatched) (?:with)?in \d+\s*(?:to|-)\s*\d+\s*(?:weeks|months)|(?:weeks|months) to dispatch/i;
const AVAILABLE_RE = /\bin stock\b|only \d+ left in stock|left in stock|usually (?:ships|dispatched) within \d+\s*(?:to|-)?\s*\d*\s*(?:hours|days|business days)|available to ship/i;

/**
 * Stock state from evidence on the page only:
 *   false — the availability block says the item is unavailable / out of stock / backordered
 *   true  — it says in stock, or there is no availability text but a working Add to Cart / Buy Now
 *   null  — no signal either way (never defaulted to in stock)
 */
export function extractAmazonAvailability($: cheerio.CheerioAPI): boolean | null {
  const text = $('#availability').text().replace(/\s+/g, ' ').trim();
  if (text) {
    if (UNAVAILABLE_RE.test(text) || BACKORDER_RE.test(text)) return false;
    if (AVAILABLE_RE.test(text)) return true;
  }
  if ($('#outOfStock, #outOfStockBuyBox_feature_div').length) return false;
  const buyButton = $('#add-to-cart-button, #buy-now-button').filter((_, el) => $(el).attr('disabled') === undefined);
  if (!text && buyButton.length) return true;
  return null;
}

/** amazon.ae prices are in AED; anything else (geo-shifted page, wrong marketplace) is not usable */
export function normalizeAmazonAeCurrency(raw: string | null): 'AED' | null {
  if (!raw) return 'AED'; // amazon.ae omits the symbol in some split-price layouts
  return /^(aed|د\.?إ\.?)$/i.test(raw.trim()) ? 'AED' : null;
}

const NOT_A_BRAND = /^(generic|unbranded|no ?brand|unknown|n\/?a|none|other)$/i;

/**
 * Brand of the product: the "Brand" row of the product overview / technical details / detail bullets, else the
 * byline under the title ("Visit the Philips Store", "Brand: Philips"). Cross-retailer matching (price comparison)
 * keys on brand + model, so a product page without it can only match by title.
 */
export function extractAmazonBrand($: cheerio.CheerioAPI): string | null {
  const clean = (s: string | undefined | null) => {
    const v = (s ?? '').replace(/[\u200e\u200f]/g, '').replace(/\s+/g, ' ').trim();
    return v && v.length <= 40 && !NOT_A_BRAND.test(v) ? v : null;
  };
  const rows: Array<[string, string]> = [];
  $('#productOverview_feature_div tr, #productDetails_techSpec_section_1 tr, #productDetails_detailBullets_sections1 tr, table.prodDetTable tr').each((_, tr) => {
    rows.push([$(tr).find('th, td').first().text(), $(tr).find('td').last().text()]);
  });
  $('#detailBullets_feature_div li').each((_, li) => {
    const parts = $(li).find('span > span');
    if (parts.length >= 2) rows.push([$(parts[0]).text(), $(parts[1]).text()]);
  });
  for (const label of [/^\s*brand\b/i, /^\s*brand name\b/i]) {
    const hit = rows.find(([k]) => label.test(k.replace(/[\u200e\u200f:]/g, '')));
    const v = clean(hit?.[1]);
    if (v) return v;
  }
  const byline = $('#bylineInfo').first().text().replace(/\s+/g, ' ').trim();
  const m = /^visit the (.+?) store$/i.exec(byline) ?? /^brand:\s*(.+)$/i.exec(byline);
  return clean(m?.[1]);
}

export function parseAmazon(html: string, url: string): ProductData {
  const $ = cheerio.load(html);

  const productName = $('#productTitle').text().trim() || null;

  const buyBox = extractAmazonBuyBoxPrice($);
  const currency = buyBox ? normalizeAmazonAeCurrency(buyBox.currency) : null;
  // A price in another currency is never stored as an AED price
  const price = currency ? buyBox?.price ?? null : null;

  const landingImg = $('#landingImage');
  const imageUrl = landingImg.attr('src') || null;
  // data-a-dynamic-image is a JSON obj mapping URL → [w, h] for all zoom images
  const dynImageData = landingImg.attr('data-a-dynamic-image') || '';
  let imageUrls: string[] = [];
  try {
    const parsed = JSON.parse(dynImageData);
    imageUrls = Object.keys(parsed).filter(u => u.startsWith('http'));
  } catch {}
  if (imageUrls.length === 0 && imageUrl) imageUrls = [imageUrl];
  const ratingsStr = $('#acrPopover').attr('title') || null;
  const ratings = ratingsStr ? parseFloat(ratingsStr.split(' ')[0]) : null;
  const reviewCountStr = $('#acrCustomerReviewText').first().text().trim() || null;
  const reviewCount = reviewCountStr ? parseInt(reviewCountStr.replace(/[^0-9,]/g, '').replace(/,/g, ''), 10) : null;
  const inStock = extractAmazonAvailability($);
  const description = $('#feature-bullets li:not(.aplus-module)')
    .map((_, el) => $(el).text().trim())
    .get()
    .filter(t => t.length > 0)
    .join(' | ') || null;

  return {
    productName,
    productUrl: url,
    imageUrl,
    imageUrls,
    price,
    currency,
    ratings: Number.isFinite(ratings) ? ratings : null,
    reviewCount: Number.isFinite(reviewCount) ? reviewCount : null,
    description,
    inStock,
    category: null,
    brand: extractAmazonBrand($),
  };
}
