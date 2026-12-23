export interface ProductData {
  productName: string | null;
  productUrl: string | null;
  imageUrl: string | null;       // primary image (first)
  imageUrls: string[];           // all images from this retailer's page
  price: number | null;
  currency: string | null;
  ratings: number | null;
  reviewCount: number | null;
  description: string | null;
  /** true/false only with evidence on the page; null when the page gives no stock signal */
  inStock: boolean | null;
  category: string | null;
  broadCategory?: string | null;
  subCategory?: string | null;
  /** ISO time the page was fetched — the only timestamp an offer's freshness may be based on */
  scrapedAt?: string;
  /** Optional, set only by parsers that read them from structured data (custom scraper) */
  brand?: string | null;
  sku?: string | null;
  /** Struck-through / regular price when the page states one above `price` */
  originalPrice?: number | null;
  /** Barcode (EAN/UPC/GTIN-8..14) when the page states one — the strongest cross-platform identity */
  gtin?: string | null;
  /**
   * 'listing' = read from a search-result card only (title, price, one image, rating) — no description, gallery
   * or barcode yet; the product page is fetched later (POST /api/shopping/enrich). Absent = full product page.
   */
  detailLevel?: DetailLevel;
  /** This listing's place in the retailer's own variation family (Amazon: parent ASIN + "60 Count (Pack of 4)") */
  variation?: ProductVariation | null;
}

/**
 * A retailer's variation family: listings with the same parentId are one product in different sizes, packs or
 * colours (Amazon shows them as options of one page, and shares their reviews).
 */
export interface ProductVariation {
  /** Retailer's family id (Amazon parent ASIN) */
  parentId: string;
  /** This listing's option, e.g. "500 g", "60 Count (Pack of 4)", "Black · 256 GB" */
  label: string;
  /** Name of the option, e.g. "Size", "Style", "Colour / Size" */
  dimension?: string;
  /** Number of listings in the family on the page */
  familySize?: number;
}

export type DetailLevel = 'listing' | 'full';

export type Parser = (htmlOrJson: any, url: string) => ProductData;

// --- Stock status ---

export type StockStatus = 'available' | 'unavailable' | 'unknown';

/** Maps a parser's evidence to a status. Missing evidence stays unknown — never guessed. */
export function toStockStatus(inStock: boolean | null | undefined): StockStatus {
  if (inStock === true) return 'available';
  if (inStock === false) return 'unavailable';
  return 'unknown';
}

// --- Bundled product types ---

export interface RetailerOffer {
  retailerId: string;
  retailerName: string;
  price: number | null;
  currency: string;
  inStock: boolean | null;
  stockStatus?: StockStatus;
  productUrl: string | null;
  imageUrl: string | null;
  ratings: number | null;
  reviewCount: number | null;
  /** Marketplace ID (ASIN, SKU) when the URL carries one */
  externalId?: string | null;
  canonicalUrl?: string | null;
  /** ISO time this offer was observed on the retailer's site */
  observedAt?: string | null;
  /** Regular price when this retailer shows a discount (backend: retailers[].originalPrice) */
  originalPrice?: number | null;
  /** Barcode of this listing (see ProductData.gtin) */
  gtin?: string | null;
  /** See ProductData.detailLevel */
  detailLevel?: DetailLevel;
  /** See ProductData.variation */
  variation?: ProductVariation | null;
}

export interface BundledProduct {
  name: string | null;
  description: string | null;
  category: string;
  broadCategory: string;
  subCategory: string;
  tags: string[];
  images: string[];
  lowestPrice: number | null;
  highestPrice: number | null;
  rating: number | null;
  reviewCount: number | null;
  retailerCount: number;
  retailers: RetailerOffer[];
  embedding?: number[];
  /** From structured data of the first retailer that states one (backend: brand / sku) */
  brand?: string | null;
  sku?: string | null;
}

/** Normalised barcode: 8, 12, 13 or 14 digits (UPC-A padded to 13 is kept as given). Anything else → null. */
export function normalizeGtin(value: unknown): string | null {
  const digits = String(value ?? '').replace(/\s+/g, '');
  if (!/^\d+$/.test(digits)) return null;
  if (![8, 12, 13, 14].includes(digits.length)) return null;
  if (/^0+$/.test(digits)) return null;
  // GTIN-14 / EAN-13 with leading zeros compare equal to their shorter forms
  return digits.replace(/^0+(?=\d{8,}$)/, '').padStart(digits.length >= 12 ? 13 : 8, '0');
}
