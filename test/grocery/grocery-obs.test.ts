import { test, describe } from 'node:test';
import assert from 'node:assert';
import { withGroceryObs } from '../../src/grocery/grocery-obs';
import { createInMemoryScrapeObsRecorder } from '../../src/observability/scrape-obs.recorder';

describe('withGroceryObs', () => {
  test('records a complete run with totals and site outcome', async () => {
    const recorder = createInMemoryScrapeObsRecorder();
    const result = await withGroceryObs(
      'talabat',
      async () => ({ itemsSeen: 120, productsPushed: 110, errors: [] as string[], stopped: false }),
      r => ({ itemsSeen: r.itemsSeen, productsPushed: r.productsPushed, warnings: [], errors: r.errors, stopped: r.stopped }),
      { recorder },
    );
    assert.ok(result);
    assert.equal(recorder.runs.length, 1);
    assert.equal(recorder.runs[0].status, 'complete');
    assert.equal(recorder.runs[0].totals.productsScraped, 120);
    assert.equal(recorder.runs[0].totals.bundles, 110);
    assert.equal(recorder.siteOutcomes.length, 1);
    assert.equal(recorder.siteOutcomes[0].outcome.site, 'talabat');
  });

  test('a run with errors finishes partial and records each error', async () => {
    const recorder = createInMemoryScrapeObsRecorder();
    await withGroceryObs(
      'deliveroo',
      async () => ({ errors: ['store 12 failed', 'page 3 timeout'] }),
      () => ({ itemsSeen: 10, productsPushed: 0, warnings: ['low stock data'], errors: ['store 12 failed', 'page 3 timeout'], stopped: false }),
      { recorder },
    );
    assert.equal(recorder.runs[0].status, 'partial');
    assert.equal(recorder.errors.filter(e => e.input.severity !== 'warning').length, 2);
    assert.equal(recorder.errors.filter(e => e.input.severity === 'warning').length, 1);
  });

  test('an admin-stopped run finishes with status stopped', async () => {
    const recorder = createInMemoryScrapeObsRecorder();
    await withGroceryObs(
      'noon-minutes',
      async () => ({ ok: true }),
      () => ({ itemsSeen: 5, productsPushed: 0, warnings: [], errors: [], stopped: true }),
      { recorder },
    );
    assert.equal(recorder.runs[0].status, 'stopped');
  });

  test('a job skipped by the lock closes the run instead of leaving it running', async () => {
    const recorder = createInMemoryScrapeObsRecorder();
    const result = await withGroceryObs('talabat', async () => null, () => { throw new Error('must not summarize'); }, { recorder });
    assert.equal(result, null);
    assert.equal(recorder.runs[0].status, 'stopped');
    assert.equal(recorder.errors[0].input.code, 'LOCKED');
  });

  test('a thrown job records a fatal error and finishes failed', async () => {
    const recorder = createInMemoryScrapeObsRecorder();
    await assert.rejects(
      withGroceryObs('deliveroo', async () => { throw new Error('boom'); }, () => { throw new Error('unreachable'); }, { recorder }),
      /boom/,
    );
    assert.equal(recorder.runs[0].status, 'failed');
    assert.equal(recorder.errors[0].input.stage, 'fatal');
  });
});

describe('grocery 24/7 recording', () => {
  test('discardIf removes an idle pass but keeps one that worked', async () => {
    const { summarizeGroceryJob, didWork } = await import('../../src/grocery/grocery-all');
    const recorder = createInMemoryScrapeObsRecorder();
    const discardIf = (r: any) => r === null || (!didWork(r) && summarizeGroceryJob(r).errors.length === 0);
    await withGroceryObs('carrefour-now', async () => ({ productsPushed: 0, pagesFetched: 0 }), summarizeGroceryJob, { recorder, discardIf });
    await withGroceryObs('talabat', async () => null, summarizeGroceryJob, { recorder, discardIf });
    assert.equal(recorder.runs.length, 0, 'idle and skipped passes leave no run');
    await withGroceryObs('deliveroo', async () => ({ itemsSeen: 40, productsPushed: 35, storesFetched: 2, warnings: ['w'] }), summarizeGroceryJob, { recorder, discardIf });
    assert.equal(recorder.runs.length, 1);
    assert.equal(recorder.runs[0].totals.productsScraped, 40);
    assert.equal(recorder.errors.length, 1);
  });

  test('summarizeGroceryJob reads every platform result shape and caps messages', async () => {
    const { summarizeGroceryJob } = await import('../../src/grocery/grocery-all');
    assert.deepEqual(summarizeGroceryJob({ productsPushed: 7 }), { itemsSeen: 7, productsPushed: 7, warnings: [], errors: [], stopped: false });
    const many = summarizeGroceryJob({ itemsSeen: 3, warnings: Array.from({ length: 80 }, (_, i) => `w${i}`), errors: ['e'], stopped: true } as any);
    assert.equal(many.warnings.length, 50);
    assert.deepEqual(many.errors, ['e']);
    assert.equal(many.stopped, true);
  });
});
