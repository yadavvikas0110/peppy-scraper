/**
 * Grocery images that are not a photo of the product: a platform's "no photo" placeholder, a store logo used for every
 * item, a blank picture or a small badge icon. Stored, they show as a product's picture (peppy.ae showed Deliveroo's
 * food-pattern placeholder on 3,328 products, 23 Dec 2026), so they are dropped like a failed upload: an item with no
 * other picture is left out, as an image-less item always was.
 *
 * Two checks:
 *   • by URL, before upload: the platform's placeholder and icon paths;
 *   • by our S3 copy, after upload: S3 keys are the SHA-256 of the image bytes, so a placeholder served from a normal
 *     product URL (a store logo, a blank image) is known by its key whatever URL it came from.
 */

/** Platform URLs that never point at a product photo. */
const PLACEHOLDER_URL_PATTERNS: RegExp[] = [
  /\/placeholder\.(svg|png|jpe?g|webp|gif)(\?|#|$)/i, // Deliveroo: consumer-component-library.roocdn.com/<v>/static/images/placeholder.svg
  /\.svg(\?|#|$)/i, // no grocery platform serves product photos as SVG
  /nooncdn\.com\/.*\/cms-\d+x\d+\//i, // noon Minutes badge icons ("chilled"), 36×36
  /nooncdn\.com\/rn\/instant\/icons\//i, // noon Minutes badge icons ("calendar")
];

/**
 * SHA-256 of placeholder images found on stored products (key of our S3 copy). Checked 23 Dec 2026 by looking at the
 * images shared by the most products.
 */
export const PLACEHOLDER_IMAGE_HASHES = new Set([
  'b8aeae7dcf312337e07ac58916fea43e6915ba406414f58b3f79cc54af7c3b1c', // Deliveroo "no photo" pattern (SVG), 3,328 products
  '46e54ae498d835d7d1b0b377b0e189a28916b4a52b8a9b3d7dbbe74bdbe257ac', // Nesto logo (Deliveroo Nesto), 451
  '1df604f122df3ae365359c8c47df12ab90ba3e69afb1452a9be2ea9d65510b26', // Grandiose logo (Deliveroo Grandiose), 315
  'bba303765b86550c9c4640cdd2bbe1808c05c9ff58b917565adb9f2eb2518d11', // noon Minutes "chilled" icon, 36×36
  'e41b0732ceace689c35d62da11d1681909c5504e58c85ddbfbc2e49e66ac8c92', // noon Minutes "calendar" icon, 36×36
  'e10639d70bf50fbd5f475005b8770d8f213348b38a00ec144523bd0068943a57', // Talabat blank white image, 190
]);

const OWN_KEY_RE = /\/([0-9a-f]{64})\.[a-z0-9]+(?:[?#]|$)/i;

/** True when the URL is a known placeholder: by its platform URL, or by the content hash in our S3 key. */
export function isPlaceholderImage(url: string | null | undefined): boolean {
  if (!url) return false;
  const key = OWN_KEY_RE.exec(url)?.[1]?.toLowerCase();
  if (key && PLACEHOLDER_IMAGE_HASHES.has(key)) return true;
  return PLACEHOLDER_URL_PATTERNS.some(re => re.test(url));
}

/** The URLs that are not placeholders, in order. */
export function realImages(urls: Array<string | null | undefined> | undefined): string[] {
  return (urls ?? []).filter((u): u is string => !!u && !isPlaceholderImage(u));
}

/**
 * Removes placeholders from a bundle (images[] and every offer's imageUrl), in place. A bundle left with no image takes
 * the first real picture of one of its offers (merged items of other stores).
 */
export function dropPlaceholderImages<B extends { images?: string[]; retailers: Array<{ imageUrl?: string | null }> }>(bundle: B): B {
  for (const r of bundle.retailers) if (isPlaceholderImage(r.imageUrl)) r.imageUrl = null;
  const images = realImages(bundle.images);
  if (!images.length) {
    const fromOffer = bundle.retailers.map(r => r.imageUrl).find((u): u is string => !!u);
    if (fromOffer) images.push(fromOffer);
  }
  bundle.images = images;
  return bundle;
}
