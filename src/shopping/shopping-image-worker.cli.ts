/**
 * Background image uploads, standalone (also runs inside the bulk CLI while SHOPPING_IMAGES_ASYNC is on).
 *
 *   node --env-file=.env dist/src/shopping/shopping-image-worker.cli.js            # 24/7 until SIGTERM
 *   node --env-file=.env dist/src/shopping/shopping-image-worker.cli.js --once     # one pass, then exit
 *   node --env-file=.env dist/src/shopping/shopping-image-worker.cli.js --status   # backlog size, then exit
 *
 * Env: SHOPPING_IMAGE_CONCURRENCY (uploads at once, default 6), SHOPPING_IMAGE_WORKER_BATCH (products per pass, default 200)
 */
import { assertSafeWriteTarget, closeMongo, getMongoDb } from '../shared/db/mongo';
import { createMongoImageMap, createS3Rehoster } from '../services/shopping-images';
import { ensureImageWorkerIndex, PENDING_IMAGES_FILTER, runImagePass, startImageWorker } from './shopping-image-worker';

async function main(argv: string[]): Promise<number> {
  const db = await getMongoDb();
  const products = db.collection('products_clean') as any;
  if (argv.includes('--status')) {
    const backlog = await products.countDocuments(PENDING_IMAGES_FILTER);
    const failed = await products.countDocuments({ imageUploadFailed: true });
    console.log(`[images:worker] backlog: ${backlog} product(s) waiting for image upload; ${failed} gave up (imageUploadFailed)`);
    return 0;
  }
  assertSafeWriteTarget();
  const batchSize = Number(process.env.SHOPPING_IMAGE_WORKER_BATCH) || 200;
  const imageMap = createMongoImageMap(db);
  if (argv.includes('--once')) {
    await ensureImageWorkerIndex(products);
    const r = await runImagePass({ products, rehoster: createS3Rehoster(), imageMap }, { batchSize });
    console.log(`[images:worker] ${r.picked} picked, ${r.completed} done, ${r.retried} to retry, ${r.conflicts} busy, ${r.failedImages} image(s) failed`);
    return 0;
  }
  const worker = startImageWorker({ products, rehoster: createS3Rehoster(), imageMap, newRehoster: () => createS3Rehoster() }, { batchSize });
  console.log('[images:worker] running — SIGTERM / Ctrl+C to stop after the current pass');
  await new Promise<void>(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  await worker.stop();
  console.log(`[images:worker] stopped — ${worker.totals.completed} product(s) finished this session`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then(async code => { await closeMongo().catch(() => {}); process.exit(code); })
    .catch(async e => { console.error(`[images:worker] ${e?.message ?? e}`); await closeMongo().catch(() => {}); process.exit(1); });
}
