import * as path from 'path';
import { SHOPPING_ENRICH_LOCK_FILE, SHOPPING_ENRICH_STOP_FILE } from '../utils/stop-signal';
import { AutoLoopDeps, createAutoLoopController, nodeCliCommand, parseNumberFields } from '../utils/auto-loop.control';

/**
 * Background enrichment in 24/7 mode (POST /api/shopping/enrich/auto/start | stop, GET …/status): one enrichment pass
 * (shopping-enrich-job.cli) after another. A pass that hits the daily credit cap or finds nothing due exits "idle", and
 * the loop waits AUTO_LOOP_IDLE_MINUTES (default 60) before checking again — so the cap resets by itself at UAE midnight.
 */
export interface EnrichAutoOptions {
  dailyCredits?: number;
  intervalHours?: number;
}

export function parseEnrichAutoOptions(body: any): { options: EnrichAutoOptions } | { error: string } {
  const nums = parseNumberFields<EnrichAutoOptions>(body && typeof body === 'object' ? body : {}, {
    dailyCredits: [0, 10_000_000],
    intervalHours: [0, 24],
  });
  return 'error' in nums ? nums : { options: nums.options };
}

export function enrichArgsFor(o: EnrichAutoOptions): string[] {
  return o.dailyCredits !== undefined ? ['--daily-credits', String(o.dailyCredits)] : [];
}

export function createEnrichAutoController(deps: AutoLoopDeps = {}) {
  return createAutoLoopController<EnrichAutoOptions>({
    name: 'shopping-enrich',
    command: () => nodeCliCommand(__dirname, 'shopping-enrich-job.cli', path.extname(__filename)),
    parseOptions: parseEnrichAutoOptions,
    argsFor: enrichArgsFor,
    intervalEnv: 'SHOPPING_ENRICH_INTERVAL_HOURS',
    defaultIntervalHours: 0,
    stopFiles: [SHOPPING_ENRICH_STOP_FILE],
    lockFiles: [SHOPPING_ENRICH_LOCK_FILE],
    exitOutcome: {
      0: 'finished (pass time limit)',
      2: 'skipped (another enrichment run holds the lock)',
      3: 'stopped: Scrape.do account problem',
      4: 'idle (daily credit cap reached, Scrape.do account below the floor, or nothing to enrich)',
    },
    idleExitCode: 4,
    // Scrape.do refuses the account: with interval 0 the loop would start pass after pass
    code3IsFailure: true,
  }, deps);
}

let singleton: ReturnType<typeof createEnrichAutoController> | null = null;
export function enrichAuto() {
  return (singleton ??= createEnrichAutoController());
}
