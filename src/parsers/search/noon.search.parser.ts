import * as cheerio from 'cheerio';
import type { ProductData } from '../types';
import { parseCardCount, parseCardPrice } from './amazon.search.parser';

export function parseNoonSearch(html: string, baseUrl: string): string[] {
  const $ = cheerio.load(html);
  const links: string[] = [];

  $('a[href*="/p/"]').each((_, el) => {
    let href = $(el).attr('href');
    if (href) {
      if (href.startsWith('/')) {
        const urlObj = new URL(baseUrl);
        href = `${urlObj.protocol}//${urlObj.hostname}${href}`;
      }
      try {
        const url = new URL(href);
        // Strip tracking params (?o=...) — keep only the clean product path
        const cleanUrl = `${url.protocol}//${url.hostname}${url.pathname}`;
        if (!links.includes(cleanUrl)) {
          links.push(cleanUrl);
        }
      } catch {
        if (!links.includes(href)) links.push(href);
      }
    }
  });

  return links;
}

// ── Search-result cards → products (listing-only ingest) ─────────────────────

/**
 * Every product card on a Noon search / category page, read without opening the product page: title, price,
 * struck-through price, images, rating and rating count. The URL is the same clean /p/ URL parseNoonSearch returns.
 * (Markup measured Dec 2026: data-qa="plp-product-box-name" / "plp-product-box-price", hashed class names.)
 */
export function parseNoonSearchCards(html: string, baseUrl: string): ProductData[] {
  const $ = cheerio.load(html);
  const out: ProductData[] = [];
  const seen = new Set<string>();
  $('a[href*="/p/"]').each((_, el) => {
    const a = $(el);
    const nameEl = a.find('[data-qa="plp-product-box-name"]').first();
    const title = (nameEl.attr('title') || nameEl.text()).replace(/\s+/g, ' ').trim();
    if (!title) return;
    let url: string;
    try {
      const u = new URL(a.attr('href')!, baseUrl);
      url = `${u.protocol}//${u.hostname}${u.pathname}`;
    } catch { return; }
    if (seen.has(url)) return;
    seen.add(url);

    const priceBox = a.find('[data-qa="plp-product-box-price"]').first();
    const price = parseCardPrice(priceBox.find('[class*="_amount"]').first().text() || priceBox.find('strong').first().text());
    const oldPrice = parseCardPrice(priceBox.find('[class*="_oldPrice"], .strikeThrough').first().text());
    const images = [...new Set(a.find('img').map((_, i) => $(i).attr('src') || '').get()
      .filter(src => /^https:\/\/f\.nooncdn\.com\/p\//.test(src)))].slice(0, 3);
    const rating = parseCardPrice(a.find('[class*="_textCtr"]').first().text());
    const count = parseCardCount(a.find('[class*="_countCtr"]').first().text());
    const soldOut = /out of stock|sold out/i.test(a.text());

    out.push({
      productName: title,
      productUrl: url,
      imageUrl: images[0] ?? null,
      imageUrls: images,
      price,
      currency: 'AED',
      ratings: rating !== null && rating <= 5 ? rating : null,
      reviewCount: rating !== null ? count : null,
      description: null,
      inStock: soldOut ? false : price !== null ? true : null,
      category: null,
      originalPrice: price !== null && oldPrice !== null && oldPrice > price ? oldPrice : null,
      detailLevel: 'listing',
    });
  });
  return out;
}
