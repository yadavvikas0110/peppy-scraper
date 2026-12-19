import { Collection, ObjectId } from 'mongodb';
import { DINING_LOCALES, DiningLocale } from '../dining.types';
import { DiningScrapeContext, isDiningScrapeError, runDiningScrape } from '../dining.service';
import { getDiningPlatformModule } from '../platforms/platform.registry';
import { estimateScrapeDoCredits } from '../cron/dining-cron.targets';
import type { ImportLocaleResult, ImportQueueItem } from './bulk.types';
import { stripUndefined } from '../dining.object';
import type { Semaphore } from '../../utils/semaphore';

/*
 * Imports the queued restaurants of one batch through the normal scrape pipeline (the same runDiningScrape the cron and the
 * API use), English then Arabic per restaurant: restaurant, categories, items, images and the offers on the page.
 * Cross-platform linking is NOT done here (it is a separate batch step), so a slow link never holds up the scraping.
 *
 *   - hard credit budget (maxCredits) and a floor of credits that is never spent (reserveCredits)
 *   - stops on Scrape.do quota/auth/config errors (continuing would only fail again) and after repeated failures
 *   - resumable: an entry keeps what each locale achieved, a rerun only does what is missing
 */

export interface BulkRunOptions {
  batchId: string;
  concurrency: number;
  maxCredits: number;
  reserveCredits: number;
  // Stop after this many restaurants (handy for a first small run).
  limit?: number;
  maxConsecutiveFailures?: number;
  // An entry "running" for longer than this was abandoned by a crashed run and is queued again.
  staleRunningMs?: number;
}

export interface BulkRunSummary {
  attempted: number;
  imported: number;
  partial: number;
  failed: number;
  creditsUsed: number;
  remainingCredits?: number;
  stoppedReason?: string;
  durationMs: number;
}

export interface BulkRunDeps {
  queue: Collection<ImportQueueItem>;
  scrapeContext: DiningScrapeContext;
  logger?: Pick<Console, 'log' | 'warn'>;
  now?: () => Date;
  /** Restaurants imported at once across every batch running in this process (several areas at a time) */
  slots?: Semaphore;
}

const HARD_STOP_CODES = new Set(['SCRAPE_DO_QUOTA', 'SCRAPE_DO_AUTH', 'SCRAPE_DO_CONFIG']);

export async function runBulkImport(deps: BulkRunDeps, options: BulkRunOptions): Promise<BulkRunSummary> {
  const { queue } = deps;
  const logger = deps.logger ?? console;
  const now = deps.now ?? (() => new Date());
  const started = Date.now();
  const summary: BulkRunSummary = { attempted: 0, imported: 0, partial: 0, failed: 0, creditsUsed: 0, durationMs: 0 };
  const maxConsecutiveFailures = options.maxConsecutiveFailures ?? 5;
  let consecutiveFailures = 0;
  let inFlightEstimate = 0;
  let stopped: string | undefined;

  // Entries abandoned by a crashed earlier run go back to the queue.
  await queue.updateMany(
    { batchId: options.batchId, status: 'running', updatedAt: { $lt: new Date(now().getTime() - (options.staleRunningMs ?? 20 * 60_000)) } },
    { $set: { status: 'queued', updatedAt: now() } }
  );

  const total = await queue.countDocuments({ batchId: options.batchId, status: 'queued' });
  const target = options.limit ? Math.min(options.limit, total) : total;
  logger.log(`[bulk] batch ${options.batchId}: ${total} queued, importing ${target} (budget ${options.maxCredits} credits, reserve ${options.reserveCredits}, concurrency ${options.concurrency})`);

  // Credits one restaurant is expected to cost (both locales). Built from the restaurant's real URL: some adapters
  // derive the request from it (noon Food builds a POST body), so an empty URL would throw. Never throws.
  const estimateFor = (platform: ImportQueueItem['platform'], url = ''): number => {
    const adapter = getDiningPlatformModule(platform)?.adapter;
    if (!adapter) return 2;
    try {
      return DINING_LOCALES.length * estimateScrapeDoCredits(adapter.getFetchOptions(url, 'en'));
    } catch {
      return 2 * DINING_LOCALES.length;
    }
  };

  async function claimNext(): Promise<ImportQueueItem | null> {
    if (stopped) return null;
    if (options.limit && summary.attempted >= options.limit) return null;
    const next = await queue.findOne({ batchId: options.batchId, status: 'queued' }, { sort: { priority: 1, ratingCount: -1, _id: 1 } });
    if (!next) return null;
    const estimate = estimateFor(next.platform, next.url);
    if (summary.creditsUsed + inFlightEstimate + estimate > options.maxCredits) {
      stopped = `BUDGET_REACHED (${summary.creditsUsed} of ${options.maxCredits} credits)`;
      return null;
    }
    if (summary.remainingCredits !== undefined && summary.remainingCredits - inFlightEstimate - estimate < options.reserveCredits) {
      stopped = `CREDIT_RESERVE (${summary.remainingCredits} left, reserve ${options.reserveCredits})`;
      return null;
    }
    const claimed = await queue.findOneAndUpdate(
      { _id: next._id, status: 'queued', batchId: options.batchId },
      { $set: { status: 'running', updatedAt: now() }, $inc: { attempts: 1 } },
      { returnDocument: 'after' }
    );
    if (!claimed) return claimNext();
    inFlightEstimate += estimate;
    summary.attempted++;
    return claimed;
  }

  async function importEntry(entry: ImportQueueItem): Promise<void> {
    const module = getDiningPlatformModule(entry.platform);
    const estimate = estimateFor(entry.platform, entry.url);
    const locales: ImportQueueItem['locales'] = { ...entry.locales };
    let credits = 0;
    let restaurantId = entry.restaurantId;
    let platformIdSeen: string | undefined;
    let lastError: string | undefined;
    const t0 = Date.now();

    if (!module) {
      lastError = 'UNSUPPORTED_PLATFORM';
    } else {
      for (const locale of DINING_LOCALES as readonly DiningLocale[]) {
        if (locales[locale]?.status === 'succeeded' || locales[locale]?.status === 'partial') continue;
        // The Arabic page must be the same restaurant the English page was.
        const expected = platformIdSeen ? { platformRestaurantId: platformIdSeen, sourceKey: '' } : undefined;
        try {
          const result = await runDiningScrape(
            { platform: entry.platform, locale, targetUrl: module.adapter.toLocaleUrl(entry.url, locale), dryRun: false },
            { ...deps.scrapeContext, expectedRestaurant: expected }
          );
          const cost = result.fetch.requestCost ?? 0;
          credits += cost;
          summary.creditsUsed += cost;
          if (result.fetch.remainingCredits !== undefined) summary.remainingCredits = result.fetch.remainingCredits;
          platformIdSeen ??= result.source.platformRestaurantId;
          locales[locale] = { status: result.status, runId: result.runId, itemsSeen: result.counts.itemsSeen, credits: cost } as ImportLocaleResult;
          if (result.restaurantId) restaurantId = toObjectId(result.restaurantId);
        } catch (err) {
          const code = isDiningScrapeError(err) ? err.code : 'UNEXPECTED';
          lastError = `${locale}: ${code}${isDiningScrapeError(err) ? ` (${err.stage})` : ''} ${String((err as Error)?.message ?? err).slice(0, 160)}`;
          locales[locale] = { status: 'failed', error: lastError };
          if (isDiningScrapeError(err) && HARD_STOP_CODES.has(code)) stopped = `${code}: ${err.message}`;
          break; // no point fetching the Arabic page of a restaurant whose English page failed
        }
      }
    }

    const en = locales.en?.status;
    const ar = locales.ar?.status;
    const status: ImportQueueItem['status'] = en && en !== 'failed' && ar && ar !== 'failed' ? (en === 'partial' || ar === 'partial' ? 'partial' : 'imported') : en && en !== 'failed' ? 'partial' : 'failed';
    const idMismatch = platformIdSeen && platformIdSeen !== entry.platformRestaurantId ? `the page reports id ${platformIdSeen}, not ${entry.platformRestaurantId}` : undefined;
    await queue.updateOne(
      { _id: entry._id },
      {
        $set: stripUndefined({ status, locales, restaurantId, lastError: lastError ?? idMismatch, updatedAt: now() }),
        $inc: { creditsUsed: credits },
        ...(lastError || idMismatch ? {} : { $unset: { lastError: '' as const } }),
      }
    );
    inFlightEstimate -= estimate;

    if (status === 'imported') {
      summary.imported++;
      consecutiveFailures = 0;
    } else if (status === 'partial') {
      summary.partial++;
      consecutiveFailures = 0;
    } else {
      summary.failed++;
      if (++consecutiveFailures >= maxConsecutiveFailures) stopped = `TOO_MANY_CONSECUTIVE_FAILURES (${consecutiveFailures})`;
    }
    logger.log(
      `[bulk] ${String(summary.attempted).padStart(3)}/${target} ${entry.platform} ${entry.platformRestaurantId} "${entry.name.slice(0, 40)}" -> ${status}` +
        ` | en ${locales.en?.status ?? '-'} ${locales.en?.itemsSeen ?? ''} | ar ${locales.ar?.status ?? '-'} ${locales.ar?.itemsSeen ?? ''}` +
        ` | ${credits} credits, ${((Date.now() - t0) / 1000).toFixed(0)}s${lastError ? ` | ${lastError}` : ''}${idMismatch ? ` | ${idMismatch}` : ''}`
    );
  }

  // A worker never rejects: an unexpected error on one restaurant marks it failed and the worker moves on, and an error
  // while claiming ends only that worker. The batch therefore always waits for every import in flight before returning
  // (the caller closes the database afterwards).
  const workers = Array.from({ length: Math.max(1, Math.min(options.concurrency, target || 1)) }, async () => {
    while (await (deps.slots ? deps.slots.wrap(importOne) : importOne()));
  });
  await Promise.all(workers);

  // Claims and imports one restaurant; false when the batch has nothing more for this worker
  async function importOne(): Promise<boolean> {
    let entry: ImportQueueItem | null;
    try {
      entry = await claimNext();
    } catch (err) {
      logger.warn(`[bulk] could not claim the next restaurant: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
      return false;
    }
    if (!entry) return false;
    try {
      await importEntry(entry);
    } catch (err) {
      const message = `UNEXPECTED ${String((err as Error)?.message ?? err).slice(0, 160)}`;
      summary.failed++;
      if (++consecutiveFailures >= maxConsecutiveFailures) stopped = `TOO_MANY_CONSECUTIVE_FAILURES (${consecutiveFailures})`;
      logger.warn(`[bulk] ${entry.platform} ${entry.platformRestaurantId} "${entry.name.slice(0, 40)}" -> failed | ${message}`);
      await queue.updateOne({ _id: entry._id }, { $set: { status: 'failed', lastError: message, updatedAt: now() } }).catch(() => {});
    }
    return true;
  }

  summary.stoppedReason = stopped;
  summary.durationMs = Date.now() - started;
  return summary;
}

function toObjectId(id: string): ObjectId | undefined {
  return ObjectId.isValid(id) ? new ObjectId(id) : undefined;
}
