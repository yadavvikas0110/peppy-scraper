import type { BundledProduct } from '../parsers/types';
import { ImageRehoster, ImageUploader, RehostStats } from '../custom/core/images-s3';
import { isOwnS3Url, isS3Configured, uploadBufferToS3, uploadImageFromUrl } from '../utils/s3.util';
import { fetchImageViaScrapeDo, needsScrapeDoForImage } from './scrapedo-images';

/**
 * Shopping counterpart of grocery.images.ts / dining.images.ts: before products are written,
 * every gallery image and every offer image is re-hosted on our S3/CDN (content-hashed keys,
 * folder products/images — the same folder the products_clean migration uses).
 *
 *  • A URL already on our bucket/CDN is kept (re-scrapes are idempotent).
 *  • A failed upload DROPS that image — a retailer URL is never stored. A product left with no
 *    image is not inserted (toMongoProduct rejects it); an existing product keeps its stored gallery.
 *  • The same source URL is uploaded once per run (shared rehoster cache), with bounded concurrency.
 *
 * Rewrites `bundle.images` and each `retailers[].imageUrl` in place.
 */

export interface BundleImageStats extends RehostStats {
  /** bundles that lost every image (they will not be inserted as new products) */
  bundlesWithoutImages: number;
}

/**
 * Persistent "retailer image URL → our S3 URL" map (collection shopping_image_map). A product refreshed by a later
 * pass reuses its S3 images instead of downloading and uploading every image again.
 */
export interface ImageMapStore {
  lookup(sourceUrls: string[]): Promise<Map<string, string>>;
  save(entries: Array<[string, string]>): Promise<void>;
}

export const IMAGE_MAP_COLLECTION = 'shopping_image_map';

export function createMongoImageMap(db: { collection(name: string): any }): ImageMapStore {
  const col = db.collection(IMAGE_MAP_COLLECTION);
  return {
    async lookup(sourceUrls) {
      const out = new Map<string, string>();
      for (let i = 0; i < sourceUrls.length; i += 1000) {
        const docs = await col.find({ _id: { $in: sourceUrls.slice(i, i + 1000) } }, { projection: { url: 1 } }).toArray();
        for (const d of docs) if (d?.url) out.set(String(d._id), String(d.url));
      }
      return out;
    },
    async save(entries) {
      for (let i = 0; i < entries.length; i += 1000) {
        const ops = entries.slice(i, i + 1000).map(([source, url]) => ({
          updateOne: { filter: { _id: source }, update: { $set: { url, at: new Date() } }, upsert: true },
        }));
        if (ops.length) await col.bulkWrite(ops, { ordered: false });
      }
    },
  };
}

export async function rehostBundleImages(bundles: BundledProduct[], rehoster: ImageRehoster, imageMap?: ImageMapStore | null): Promise<BundleImageStats> {
  let bundlesWithoutImages = 0;
  // Images uploaded by earlier passes: reuse their S3 copies (a failed lookup only means uploading again)
  const sources = [...new Set(bundles.flatMap(b => [...(b.images ?? []), ...b.retailers.map(r => r.imageUrl ?? '')]).filter(u => !!u && !rehoster.isOwnUrl(u) && !rehoster.isKnown(u)))];
  if (imageMap && sources.length) {
    try {
      for (const [source, url] of await imageMap.lookup(sources)) rehoster.seed(source, url);
    } catch (e: any) {
      console.warn(`[images] image map lookup failed, uploading as usual: ${e?.message ?? e}`);
    }
  }
  const before = new Set(rehoster.mapping.keys());
  await Promise.all(bundles.map(async bundle => {
    const gallery = (bundle.images ?? []).filter(Boolean);
    bundle.images = gallery.length ? await rehoster.rehostAll(gallery) : [];
    await Promise.all(bundle.retailers.map(async r => {
      if (!r.imageUrl) return;
      r.imageUrl = (await rehoster.rehost(r.imageUrl)) ?? bundle.images[0] ?? null;
    }));
    // A retailer image that uploaded fills an empty gallery
    if (!bundle.images.length) {
      const fromOffers = bundle.retailers.map(r => r.imageUrl).filter((u): u is string => !!u && rehoster.isOwnUrl(u));
      bundle.images = [...new Set(fromOffers)];
    }
    if (!bundle.images.length) bundlesWithoutImages++;
  }));
  if (imageMap) {
    const fresh = [...rehoster.mapping.entries()].filter(([source]) => !before.has(source));
    try { await imageMap.save(fresh); } catch (e: any) { console.warn(`[images] image map not saved: ${e?.message ?? e}`); }
  }
  return { ...rehoster.stats, bundlesWithoutImages };
}

/**
 * Background image mode (SHOPPING_IMAGES_ASYNC): images already on S3 (persistent map) are swapped in now; every other
 * image keeps its retailer URL and the product is written with imagesPending: true — the image worker
 * (shopping-image-worker.ts) uploads them afterwards. Image downloads no longer hold up product writes, and a failed
 * upload never stops a product from being stored. Hosts that refuse direct downloads (`mustUploadNow`, e.g. Carrefour's
 * CDN via Scrape.do) are still uploaded before the write, because their URLs cannot be shown as they are.
 */
export async function prepareBundleImagesDeferred(
  bundles: BundledProduct[],
  rehoster: ImageRehoster,
  imageMap: ImageMapStore | null | undefined,
  mustUploadNow: (url: string) => boolean,
): Promise<BundleImageStats & { deferred: number }> {
  const sources = [...new Set(bundles.flatMap(b => [...(b.images ?? []), ...b.retailers.map(r => r.imageUrl ?? '')]).filter(u => !!u && !rehoster.isOwnUrl(u) && !rehoster.isKnown(u)))];
  if (imageMap && sources.length) {
    try {
      for (const [source, url] of await imageMap.lookup(sources)) rehoster.seed(source, url);
    } catch (e: any) {
      console.warn(`[images] image map lookup failed, deferring as usual: ${e?.message ?? e}`);
    }
  }
  const before = new Set(rehoster.mapping.keys());
  const deferred = new Set<string>();
  let bundlesWithoutImages = 0;
  const resolve = async (url: string): Promise<string | null> => {
    if (rehoster.isOwnUrl(url) || rehoster.isKnown(url) || mustUploadNow(url)) return rehoster.rehost(url);
    deferred.add(url);
    return url;
  };
  await Promise.all(bundles.map(async bundle => {
    const gallery = [...new Set((bundle.images ?? []).filter(Boolean))];
    bundle.images = (await Promise.all(gallery.map(resolve))).filter((u): u is string => !!u);
    await Promise.all(bundle.retailers.map(async r => {
      if (!r.imageUrl) return;
      r.imageUrl = (await resolve(r.imageUrl)) ?? bundle.images[0] ?? null;
    }));
    if (!bundle.images.length) {
      const fromOffers = bundle.retailers.map(r => r.imageUrl).filter((u): u is string => !!u);
      bundle.images = [...new Set(fromOffers)];
    }
    if (!bundle.images.length) bundlesWithoutImages++;
  }));
  if (imageMap) {
    const fresh = [...rehoster.mapping.entries()].filter(([source]) => !before.has(source));
    try { await imageMap.save(fresh); } catch (e: any) { console.warn(`[images] image map not saved: ${e?.message ?? e}`); }
  }
  return { ...rehoster.stats, bundlesWithoutImages, deferred: deferred.size };
}

/**
 * Direct download for most CDNs; through Scrape.do for hosts that refuse direct downloads
 * (SCRAPE_DO_IMAGE_HOSTS, default Carrefour's cdn.mafrservices.com — about 1 credit per image).
 */
export function createImageUploader(deps: {
  direct?: ImageUploader;
  viaScrapeDo?: (url: string) => Promise<{ body: Buffer; contentType: string }>;
  upload?: (body: Buffer, contentType: string, folder: string) => Promise<string>;
  env?: NodeJS.ProcessEnv;
} = {}): ImageUploader {
  const direct = deps.direct ?? ((url, folder) => uploadImageFromUrl(url, { folder }));
  const viaScrapeDo = deps.viaScrapeDo ?? (url => fetchImageViaScrapeDo(url));
  const upload = deps.upload ?? ((body, type, folder) => uploadBufferToS3(body, type, { folder }));
  return async (sourceUrl, folder) => {
    if (!needsScrapeDoForImage(sourceUrl, deps.env ?? process.env)) return direct(sourceUrl, folder);
    const { body, contentType } = await viaScrapeDo(sourceUrl);
    return upload(body, contentType, folder);
  };
}

const s3Uploader: ImageUploader = createImageUploader();

/** Rehoster wired to our S3 bucket. Throws when S3 is not configured — products must not be written without it. */
export function createS3Rehoster(concurrency = Number(process.env.SHOPPING_IMAGE_CONCURRENCY) || 6): ImageRehoster {
  if (!isS3Configured()) {
    throw new Error('S3 is not configured (S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_BUCKET) — shopping products are only written with images on our S3');
  }
  return new ImageRehoster(s3Uploader, isOwnS3Url, Math.max(1, concurrency));
}
