/**
 * Background image uploads for products written with imagesPending: true (SHOPPING_IMAGES_ASYNC — see
 * prepareBundleImagesDeferred in services/shopping-images.ts).
 *
 * Each pass takes a batch of pending products, uploads every retailer image (gallery and offer images) to S3 through the
 * shared ImageRehoster (persistent source→S3 map, bounded concurrency), and swaps the URLs in place. The write is
 * guarded on updatedAt like the push, so a concurrent push or admin edit is never overwritten — that product is simply
 * picked up again by the next pass.
 *
 *  • transient failures: the retailer URL stays, imageAttempts++ — retried on a later pass
 *  • permanent failures (404/410, not an image) or maxAttempts reached: that URL is dropped; if nothing is left the
 *    retailer URLs are kept (a product is never left without a picture) and imageUploadFailed is set for review
 */
import type { ImageRehoster } from '../custom/core/images-s3';
import type { ImageMapStore } from '../services/shopping-images';

export interface PendingImagesCollection {
  find(filter: object, options?: object): { limit?(n: number): any; toArray(): Promise<any[]> } | any;
  updateOne(filter: object, update: object): Promise<{ matchedCount: number }>;
  countDocuments?(filter: object): Promise<number>;
  createIndex?(spec: object, options?: object): Promise<unknown>;
}

export interface ImageWorkerDeps {
  products: PendingImagesCollection;
  rehoster: ImageRehoster;
  imageMap?: ImageMapStore | null;
  now?: () => Date;
  log?: Pick<Console, 'log' | 'warn'>;
}

export interface ImagePassResult { picked: number; completed: number; retried: number; conflicts: number; failedImages: number }

export const PENDING_IMAGES_FILTER = { imagesPending: true };

/** Partial index so finding the backlog never scans products_clean. */
export async function ensureImageWorkerIndex(products: PendingImagesCollection): Promise<void> {
  await products.createIndex?.({ imagesPending: 1, updatedAt: 1 }, { partialFilterExpression: { imagesPending: true }, name: 'imagesPending_backlog' })
    .catch((e: any) => console.warn(`[images:worker] backlog index not created: ${e?.message ?? e}`));
}

async function findPending(products: PendingImagesCollection, limit: number): Promise<any[]> {
  const cursor = products.find(PENDING_IMAGES_FILTER, { projection: { images: 1, retailers: 1, updatedAt: 1, imageAttempts: 1 }, sort: { updatedAt: 1 }, limit });
  return cursor.toArray();
}

/** Pure: the new gallery/offers after uploads. `uploaded` maps source → S3 URL (null = failed this time). */
export function applyUploads(
  doc: { images?: string[]; retailers?: any[]; imageAttempts?: number },
  uploaded: Map<string, string | null>,
  isOwn: (url: string) => boolean,
  giveUp: (url: string) => boolean,
): { images: string[]; retailers: any[]; stillPending: boolean; failed: number; allFailed: boolean } {
  let failed = 0;
  let stillPending = false;
  const swap = (u: string): string | null => {
    if (!u || isOwn(u)) return u || null;
    const next = uploaded.get(u);
    if (next) return next;
    failed++;
    if (giveUp(u)) return null;
    stillPending = true;
    return u;
  };
  const original = (doc.images ?? []).filter(Boolean);
  let images = [...new Set(original.map(swap).filter((u): u is string => !!u))];
  const retailers = (doc.retailers ?? []).map(r => (r?.imageUrl ? { ...r, imageUrl: swap(r.imageUrl) ?? images[0] ?? null } : r));
  const allFailed = !images.length && original.length > 0;
  if (allFailed) images = original; // keep showing something; flagged imageUploadFailed
  return { images, retailers, stillPending, failed, allFailed };
}

export async function runImagePass(deps: ImageWorkerDeps, opts: { batchSize?: number; maxAttempts?: number } = {}): Promise<ImagePassResult> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? console;
  const batchSize = Math.max(1, opts.batchSize ?? 200);
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  const result: ImagePassResult = { picked: 0, completed: 0, retried: 0, conflicts: 0, failedImages: 0 };
  const docs = await findPending(deps.products, batchSize);
  result.picked = docs.length;
  if (!docs.length) return result;

  const isOwn = (u: string) => deps.rehoster.isOwnUrl(u);
  const sources = [...new Set(docs.flatMap(d => [...(d.images ?? []), ...(d.retailers ?? []).map((r: any) => r?.imageUrl)]).filter((u: any): u is string => typeof u === 'string' && !!u && !isOwn(u)))];
  if (deps.imageMap && sources.length) {
    try { for (const [s, u] of await deps.imageMap.lookup(sources)) deps.rehoster.seed(s, u); } catch (e: any) { log.warn(`[images:worker] image map lookup failed: ${e?.message ?? e}`); }
  }
  const before = new Set(deps.rehoster.mapping.keys());
  const uploaded = new Map<string, string | null>();
  await Promise.all(sources.map(async s => { uploaded.set(s, await deps.rehoster.rehost(s)); }));
  if (deps.imageMap) {
    const fresh = [...deps.rehoster.mapping.entries()].filter(([s]) => !before.has(s));
    try { await deps.imageMap.save(fresh); } catch (e: any) { log.warn(`[images:worker] image map not saved: ${e?.message ?? e}`); }
  }

  for (const d of docs) {
    const attempts = (d.imageAttempts ?? 0) + 1;
    const giveUp = (u: string) => attempts >= maxAttempts || deps.rehoster.permanentFailures.has(u);
    const next = applyUploads(d, uploaded, isOwn, giveUp);
    result.failedImages += next.failed;
    const set: Record<string, unknown> = { images: next.images, retailers: next.retailers, updatedAt: now() };
    const unset: Record<string, 1> = {};
    if (next.stillPending) { set.imageAttempts = attempts; result.retried++; }
    else {
      set.imagesPending = false;
      unset.imageAttempts = 1;
      if (next.allFailed) set.imageUploadFailed = true;
      result.completed++;
    }
    const r = await deps.products.updateOne(
      { _id: d._id, updatedAt: d.updatedAt ?? null, imagesPending: true },
      Object.keys(unset).length ? { $set: set, $unset: unset } : { $set: set },
    );
    if (!r.matchedCount) { result.conflicts++; if (next.stillPending) result.retried--; else result.completed--; }
  }
  return result;
}

/**
 * Runs passes until stopped: back to back while there is a backlog, every `idleMs` when there is none.
 * Returns stop(), which resolves once the pass in flight has finished.
 */
export function startImageWorker(
  deps: ImageWorkerDeps & { newRehoster?: () => ImageRehoster },
  opts: { batchSize?: number; maxAttempts?: number; idleMs?: number; rehosterEvery?: number } = {},
): { stop(): Promise<void>; totals: ImagePassResult } {
  const log = deps.log ?? console;
  const totals: ImagePassResult = { picked: 0, completed: 0, retried: 0, conflicts: 0, failedImages: 0 };
  let stopped = false;
  let wake: (() => void) | null = null;
  let passes = 0;
  let rehoster = deps.rehoster;
  const loop = (async () => {
    await ensureImageWorkerIndex(deps.products);
    while (!stopped) {
      let r: ImagePassResult | null = null;
      try {
        // A fresh rehoster now and then keeps its per-URL cache from growing without bound in a 24/7 process
        if (deps.newRehoster && passes > 0 && passes % (opts.rehosterEvery ?? 50) === 0) rehoster = deps.newRehoster();
        r = await runImagePass({ ...deps, rehoster }, opts);
        passes++;
        for (const k of Object.keys(totals) as Array<keyof ImagePassResult>) totals[k] += r[k];
        if (r.picked) log.log(`[images:worker] ${r.completed} product(s) done, ${r.retried} to retry, ${r.conflicts} busy, ${r.failedImages} image(s) failed`);
      } catch (e: any) {
        log.warn(`[images:worker] pass failed: ${e?.message ?? e}`);
      }
      if (stopped) break;
      if (!r || r.picked === 0 || r.completed + r.retried === 0) {
        await new Promise<void>(res => { wake = res; const t = setTimeout(res, opts.idleMs ?? 30_000); t.unref?.(); });
        wake = null;
      }
    }
  })();
  return {
    totals,
    async stop() { stopped = true; wake?.(); await loop; },
  };
}
