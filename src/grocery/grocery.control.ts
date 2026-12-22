import * as path from 'path';
import { DELIVEROO_LOCK_FILE, NOON_LOCK_FILE } from '../utils/stop-signal';
import { CARREFOUR_NOW_LOCK_FILE } from './carrefour-now.config';
import { AutoLoopDeps, createAutoLoopController, listOf, nodeCliCommand, parseNumberFields } from '../utils/auto-loop.control';
import { GROCERY_JOBS, GROCERY_JOB_KEYS, LISTING_PLATFORMS } from './grocery-all';

/**
 * Grocery in 24/7 mode (POST /api/grocery/auto/start | stop, GET /api/grocery/auto/status): one pass of every grocery
 * platform in parallel (grocery-all.cli --push), wait GROCERY_INTERVAL_HOURS, next pass … until stop. Each pass refreshes
 * prices/stock and adds new products; the same product on several platforms is merged by its grocery match key.
 */

export interface GroceryAutoOptions {
  platforms?: string[];
  intervalHours?: number;
  /** Re-read a category / store once it is older than this (overrides GROCERY_FRESH_HOURS; 0 = every pass) */
  freshHours?: number;
}

export function parseGroceryAutoOptions(body: any): { options: GroceryAutoOptions } | { error: string } {
  const b = body && typeof body === 'object' ? body : {};
  const nums = parseNumberFields<GroceryAutoOptions>(b, { intervalHours: [0, 24 * 7], freshHours: [0, 24 * 30] }, ['intervalHours', 'freshHours']);
  if ('error' in nums) return nums;
  const options: GroceryAutoOptions = { ...nums.options };
  const platforms = listOf(b.platforms);
  const unknown = platforms.filter(p => !GROCERY_JOB_KEYS().includes(p));
  if (unknown.length) return { error: `Unknown grocery platform(s): ${unknown.join(', ')} (known: ${GROCERY_JOB_KEYS().join(', ')})` };
  if (platforms.length) options.platforms = platforms;
  return { options };
}

export function groceryArgsFor(o: GroceryAutoOptions): string[] {
  return [
    '--push',
    ...(o.platforms?.length ? ['--platforms', o.platforms.join(',')] : []),
    ...(o.freshHours !== undefined ? ['--fresh-hours', String(o.freshHours)] : []),
  ];
}

export function createGroceryAutoController(deps: AutoLoopDeps = {}) {
  return createAutoLoopController<GroceryAutoOptions>({
    name: 'grocery',
    command: () => nodeCliCommand(__dirname, 'grocery-all.cli', path.extname(__filename)),
    parseOptions: parseGroceryAutoOptions,
    argsFor: groceryArgsFor,
    intervalEnv: 'GROCERY_INTERVAL_HOURS',
    defaultIntervalHours: 12,
    // Every platform's own stop file (Talabat's is the shared pipeline stop file)
    stopFiles: [...new Set(GROCERY_JOBS.map(j => j.stopFile))],
    // Talabat shares the legacy pipeline lock, so it is left out here: a held lock only makes that one platform skip.
    lockFiles: [NOON_LOCK_FILE, DELIVEROO_LOCK_FILE, CARREFOUR_NOW_LOCK_FILE, ...LISTING_PLATFORMS.map(p => p.lockFile)],
    exitOutcome: { 0: 'finished', 1: 'failed (every platform failed or was skipped)', 4: 'nothing due (all refreshed within GROCERY_FRESH_HOURS)' },
    idleExitCode: 4,
    childEnv: { GROCERY_TRIGGER: 'cron' },
  }, deps);
}

let singleton: ReturnType<typeof createGroceryAutoController> | null = null;
export function groceryAuto() {
  return (singleton ??= createGroceryAutoController());
}
