import * as cheerio from 'cheerio';
import type { ProductData } from '../types';

export function parseAmazonSearch(html: string, baseUrl: string): string[] {
  const $ = cheerio.load(html);
  const links: string[] = [];

  // This universal selector finds product links on ANY Amazon page (Search, Category, Deals, Best Sellers)
  $('a[href*="/dp/"], a[href*="/gp/product/"]').each((i, el) => {
    let href = $(el).attr('href');
    // Filter out review links or irrelevant anchors
    if (href && !href.includes('customer-reviews') && !href.includes('#customerReviews') && !href.includes('/slredirect/')) {
      if (href.startsWith('/')) {
        const urlObj = new URL(baseUrl);
        href = `${urlObj.protocol}//${urlObj.hostname}${href}`;
      }
      
      // Extract clean DP URL to avoid duplicates with different tracking parameters
      try {
         const url = new URL(href);
         const pathParts = url.pathname.split('/');
         const dpIndex = pathParts.indexOf('dp');
         const gpIndex = pathParts.indexOf('product');
         
         let cleanPath = url.pathname;
         if (dpIndex !== -1 && pathParts.length > dpIndex + 1) {
             const asin = pathParts[dpIndex + 1];
             cleanPath = `/dp/${asin}`;
         } else if (gpIndex !== -1 && pathParts.length > gpIndex + 1) {
             const asin = pathParts[gpIndex + 1];
             cleanPath = `/dp/${asin}`; // normalize to dp
         }
         
         // Skip ad/affiliate redirect subdomains (aax-eu.amazon.ae etc.) — no product content
         if (url.hostname !== 'www.amazon.ae' && url.hostname !== 'amazon.ae') {
           return;
         }
         const cleanUrl = `https://www.amazon.ae${cleanPath}`;
         if (!links.includes(cleanUrl)) {
             links.push(cleanUrl);
         }
      } catch (e) {
         // Fallback if URL parsing fails
         if (!links.includes(href)) {
             links.push(href);
         }
      }
    }
  });

  return links;
}

// ── Search-result cards → products (listing-only ingest) ─────────────────────

/** "AED 1,277.60" → 1277.6; null when there is no number. */
export function parseCardPrice(text: string | undefined | null): number | null {
  const m = String(text ?? '').replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  const n = m ? Number(m[0]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** "(1.2K)" / "1,234 ratings" / "3" → 1200 / 1234 / 3 */
export function parseCardCount(text: string | undefined | null): number | null {
  const m = String(text ?? '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*([kKmM])?/);
  if (!m) return null;
  const n = Number(m[1]) * (m[2] ? (/k/i.test(m[2]) ? 1000 : 1_000_000) : 1);
  return Number.isFinite(n) ? Math.round(n) : null;
}

/** Search thumbnail → full-size image: …/I/61xdIW8bquL._AC_UL320_.jpg → …/I/61xdIW8bquL.jpg */
export function amazonFullImage(src: string | undefined | null): string | null {
  if (!src || !/^https?:\/\//.test(src)) return null;
  return src.replace(/\._[^/]*_\.(jpe?g|png|webp)$/i, '.$1');
}

/**
 * Every product card on an Amazon search page (48 per page, measured Dec 2026), read without opening the
 * product page: title, price, struck-through price, image, rating and rating count. The URL is the same
 * https://www.amazon.ae/dp/<ASIN> that parseAmazonSearch returns, so a later full scrape updates the same offer.
 */
export function parseAmazonSearchCards(html: string, _baseUrl: string): ProductData[] {
  const $ = cheerio.load(html);
  const out: ProductData[] = [];
  const seen = new Set<string>();
  $('div[data-component-type="s-search-result"][data-asin]').each((_, el) => {
    const card = $(el);
    const asin = (card.attr('data-asin') ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(asin) || seen.has(asin)) return;
    seen.add(asin);

    // Fashion layouts put the brand in one h2 and the title in another; others carry the full title in aria-label
    const heads = card.find('h2').map((_, h) => ($(h).attr('aria-label') || $(h).text()).replace(/\s+/g, ' ').trim()).get()
      .filter(Boolean).filter(t => !/^sponsored/i.test(t));
    if (!heads.length) return;
    const title = heads.reduce((a, b) => (b.length > a.length ? b : a));
    const brand = heads.length > 1 ? heads.find(h => h !== title && h.length <= 40) ?? null : null;

    const price = parseCardPrice(card.find('.a-price:not(.a-text-price) .a-offscreen').first().text());
    const listPrice = parseCardPrice(card.find('.a-price.a-text-price .a-offscreen').first().text());
    const image = amazonFullImage(card.find('img.s-image').first().attr('src'));
    const ratingText = card.find('.a-icon-alt').first().text();
    const rating = /out of 5/i.test(ratingText) ? parseCardPrice(ratingText) : null;
    const reviewLink = card.find('a[href*="customerReviews"]').first();
    const reviewCount = rating === null ? null
      : parseCardCount(reviewLink.attr('aria-label') || reviewLink.text() || card.find('[aria-label$=" ratings"], [aria-label$=" rating"]').first().attr('aria-label'));
    const unavailable = /currently unavailable/i.test(card.text());

    out.push({
      productName: title,
      productUrl: `https://www.amazon.ae/dp/${asin}`,
      imageUrl: image,
      imageUrls: image ? [image] : [],
      price,
      currency: 'AED',
      ratings: rating,
      reviewCount,
      description: null,
      // A card that shows a buy price is purchasable; "Currently unavailable" says otherwise; else no evidence
      inStock: price !== null ? true : unavailable ? false : null,
      category: null,
      brand,
      originalPrice: price !== null && listPrice !== null && listPrice > price ? listPrice : null,
      detailLevel: 'listing',
    });
  });
  return out;
}
