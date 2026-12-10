import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { TAG_ANCHORS } from '../config/tag-anchors';
import { getBroadCategoryBaseTags } from '../config/taxonomy';
import { embedText, embedBatch, cosineSimilarity, meanVector, isEmbeddingAvailable } from './embedding.service';
import { BundledProduct } from '../parsers/types';

interface AnchorVector {
  tag: string;
  threshold: number;
  vector: number[];
}

const ANCHOR_CACHE_PATH = path.join(process.cwd(), 'output', 'anchor-cache.json');

let anchorVectors: AnchorVector[] = [];
let initialized = false;
let initializing: Promise<void> | null = null;

// ── Init: embed all tag anchors once, cache to disk ─────────────────────────

// Concurrent callers share one init; a failed init can be retried by the next call
export function initVectorTagger(): Promise<void> {
  if (initialized) return Promise.resolve();
  return initializing ??= loadAnchors().finally(() => { initializing = null; });
}

async function loadAnchors(): Promise<void> {
  if (!isEmbeddingAvailable()) {
    console.warn('[vector-tagger] OPENAI_API_KEY not set — vector tagging disabled, using base tags only');
    initialized = true;
    return;
  }

  // Try loading from cache
  if (fs.existsSync(ANCHOR_CACHE_PATH)) {
    try {
      const cached = JSON.parse(fs.readFileSync(ANCHOR_CACHE_PATH, 'utf8'));
      if (cached.version === anchorCacheVersion() && Array.isArray(cached.anchors)) {
        anchorVectors = cached.anchors;
        console.log(`[vector-tagger] Loaded ${anchorVectors.length} anchor vectors from cache`);
        initialized = true;
        return;
      }
      console.log('[vector-tagger] Anchor cache stale — recomputing');
    } catch {
      console.log('[vector-tagger] Anchor cache corrupt — recomputing');
    }
  }

  console.log(`[vector-tagger] Computing embeddings for ${TAG_ANCHORS.length} tag anchors...`);

  // Flatten all example sentences
  const allExamples = TAG_ANCHORS.flatMap(a => a.examples);
  const allVectors = await embedBatch(allExamples);

  // Reassemble per-tag and compute mean vector
  let offset = 0;
  anchorVectors = TAG_ANCHORS.map(anchor => {
    const count = anchor.examples.length;
    const tagVectors = allVectors.slice(offset, offset + count);
    offset += count;
    return {
      tag: anchor.tag,
      threshold: anchor.threshold,
      vector: meanVector(tagVectors),
    };
  });

  // Save cache
  fs.mkdirSync(path.dirname(ANCHOR_CACHE_PATH), { recursive: true });
  fs.writeFileSync(ANCHOR_CACHE_PATH, JSON.stringify({
    version: anchorCacheVersion(),
    anchors: anchorVectors,
    computedAt: new Date().toISOString(),
  }));
  console.log(`[vector-tagger] ${anchorVectors.length} anchor vectors computed and cached`);
  initialized = true;
}

// Version hash = md5 of all example strings — cache invalidates when anchors change
function anchorCacheVersion(): string {
  const content = TAG_ANCHORS.flatMap(a => a.examples).join('|');
  return crypto.createHash('md5').update(content).digest('hex').slice(0, 10);
}

// ── Tag a single text string ─────────────────────────────────────────────────

export async function tagText(text: string): Promise<string[]> {
  if (!initialized) await initVectorTagger();
  if (anchorVectors.length === 0) return [];
  return tagsForVector(await embedText(text.slice(0, 1000))); // cap input length
}

/** Anchor tags whose similarity to `vec` reaches their threshold. */
function tagsForVector(vec: number[]): string[] {
  const tags = new Set<string>();
  for (const anchor of anchorVectors) {
    if (cosineSimilarity(vec, anchor.vector) >= anchor.threshold) tags.add(anchor.tag);
  }
  return [...tags];
}

// ── Tag a bundle ─────────────────────────────────────────────────────────────

export async function tagBundleWithVectors(
  bundle: BundledProduct,
  broadCategory: string,
  subCategory: string,
): Promise<string[]> {
  let vectorTags: string[] = [];
  if (isEmbeddingAvailable() && anchorVectors.length > 0) {
    try {
      vectorTags = await tagText(tagSearchText(bundle));
    } catch (e: any) {
      console.warn(`[vector-tagger] Tagging failed for "${bundle.name}" — base tags only: ${e.message}`);
    }
  }
  return composeTags(bundle, broadCategory, subCategory, vectorTags);
}

/**
 * Same tags as tagBundleWithVectors for every bundle, with one embeddings request per 200 bundles instead of one
 * per bundle. A failed batch leaves its bundles with the non-vector tags (base, price tier, social proof).
 */
export async function tagBundlesWithVectors(
  bundles: BundledProduct[],
  broadCategory: string,
  subCategory: string,
): Promise<string[][]> {
  let vectorTags: string[][] = bundles.map(() => []);
  if (bundles.length && isEmbeddingAvailable() && anchorVectors.length > 0) {
    try {
      const vectors = await embedBatch(bundles.map(b => tagSearchText(b).slice(0, 1000)));
      vectorTags = vectors.map(v => tagsForVector(v));
    } catch (e: any) {
      console.warn(`[vector-tagger] Batch tagging failed for ${bundles.length} bundle(s) — base tags only: ${e.message}`);
    }
  }
  return bundles.map((b, i) => composeTags(b, broadCategory, subCategory, vectorTags[i]));
}

function tagSearchText(bundle: BundledProduct): string {
  return [bundle.name, bundle.description, bundle.category].filter(Boolean).join(' ');
}

function composeTags(bundle: BundledProduct, broadCategory: string, subCategory: string, vectorTags: string[]): string[] {
  const tagSet = new Set<string>();

  // 1. Base tags from taxonomy — always applied
  getBroadCategoryBaseTags(broadCategory, subCategory).forEach(t => tagSet.add(t));

  // 2. Vector similarity tags
  vectorTags.forEach(t => tagSet.add(t));

  // 3. Price tier
  const tier = priceTierTag(bundle.lowestPrice);
  if (tier) tagSet.add(tier);

  // 4. Social proof
  if (bundle.retailerCount >= 3) tagSet.add('widely-available');
  else if (bundle.retailerCount >= 2) tagSet.add('multi-retailer');
  if (bundle.rating !== null && bundle.rating >= 4.5) tagSet.add('top-rated');
  if (bundle.reviewCount !== null && bundle.reviewCount >= 1000) tagSet.add('popular');

  return [...tagSet].sort();
}

function priceTierTag(price: number | null): string | null {
  if (price === null) return null;
  if (price < 200)  return 'budget';
  if (price < 500)  return 'affordable';
  if (price < 1500) return 'mid-range';
  if (price < 5000) return 'premium';
  return 'luxury';
}

// ── Generate embedding for a bundle (for MongoDB vector search) ───────────────

function embeddingText(bundle: BundledProduct): string {
  return [bundle.name, bundle.description, ...(bundle.tags ?? []).slice(0, 20)]
    .filter(Boolean)
    .join(' ')
    .slice(0, 800);
}

export async function getBundleEmbedding(bundle: BundledProduct): Promise<number[] | null> {
  if (!isEmbeddingAvailable()) return null;
  try {
    return await embedText(embeddingText(bundle));
  } catch (e: any) {
    console.warn(`[vector-tagger] Embedding failed for "${bundle.name}": ${e.message}`);
    return null;
  }
}

/** getBundleEmbedding for every bundle in batched requests; a failed batch yields nulls (no vector, as before). */
export async function getBundleEmbeddings(bundles: BundledProduct[]): Promise<Array<number[] | null>> {
  if (!bundles.length || !isEmbeddingAvailable()) return bundles.map(() => null);
  try {
    return await embedBatch(bundles.map(embeddingText));
  } catch (e: any) {
    console.warn(`[vector-tagger] Batch embedding failed for ${bundles.length} bundle(s): ${e.message}`);
    return bundles.map(() => null);
  }
}

export function isVectorTaggerReady(): boolean {
  return initialized && anchorVectors.length > 0;
}
