import * as path from 'path';
import { DINING_PLATFORMS } from '../dining.types';
import { AutoLoopDeps, createAutoLoopController, listOf, nodeCliCommand, parseNumberFields } from '../../utils/auto-loop.control';
import { DINING_AUTO_LOCK_FILE, DINING_AUTO_STOP_FILE } from './dining-auto.cli';
import { MAX_LISTING_PAGES } from './dining-auto';

/**
 * Dining in 24/7 mode (POST /api/dining/auto/start | stop, GET /api/dining/auto/status): one pass of dining-auto.cli
 * (the next few areas: discover → import new restaurants → link across platforms), wait DINING_AUTO_INTERVAL_HOURS,
 * next pass … until stop. Passes walk through every area of config/dining-areas.json and then start over.
 */

export interface DiningAutoOptions {
  areas?: string[];
  platforms?: string[];
  areasPerPass?: number;
  areaConcurrency?: number;
  listingHours?: number;
  perPlatform?: number;
  pages?: number;
  maxCredits?: number;
  concurrency?: number;
  refreshHours?: number;
  refreshPerPlatform?: number;
  intervalHours?: number;
}

const LIMITS = {
  areasPerPass: [1, 500], areaConcurrency: [1, 50], listingHours: [0, 24 * 30],
  perPlatform: [1, 500], pages: [1, MAX_LISTING_PAGES], maxCredits: [1, 100000], concurrency: [1, 600],
  refreshHours: [0, 24 * 30], refreshPerPlatform: [0, 500], intervalHours: [0, 24 * 7],
} as const;

export function parseDiningAutoOptions(body: any): { options: DiningAutoOptions } | { error: string } {
  const b = body && typeof body === 'object' ? body : {};
  const nums = parseNumberFields<DiningAutoOptions>(b, LIMITS);
  if ('error' in nums) return nums;
  const options: DiningAutoOptions = { ...nums.options };
  const platforms = listOf(b.platforms);
  const bad = platforms.filter(p => !(DINING_PLATFORMS as readonly string[]).includes(p));
  if (bad.length) return { error: `Unknown platform(s): ${bad.join(', ')} (known: ${DINING_PLATFORMS.join(', ')})` };
  if (platforms.length) options.platforms = platforms;
  const areas = listOf(b.areas);
  if (areas.length) options.areas = areas;
  return { options };
}

export function diningArgsFor(o: DiningAutoOptions): string[] {
  const a: string[] = [];
  if (o.areas?.length) a.push('--areas', o.areas.join(','));
  if (o.platforms?.length) a.push('--platforms', o.platforms.join(','));
  if (o.areasPerPass !== undefined) a.push('--areas-per-pass', String(o.areasPerPass));
  if (o.areaConcurrency !== undefined) a.push('--area-concurrency', String(o.areaConcurrency));
  if (o.listingHours !== undefined) a.push('--listing-hours', String(o.listingHours));
  if (o.perPlatform !== undefined) a.push('--per-platform', String(o.perPlatform));
  if (o.pages !== undefined) a.push('--pages', String(o.pages));
  if (o.maxCredits !== undefined) a.push('--max-credits', String(o.maxCredits));
  if (o.concurrency !== undefined) a.push('--concurrency', String(o.concurrency));
  if (o.refreshHours !== undefined) a.push('--refresh-hours', String(o.refreshHours));
  if (o.refreshPerPlatform !== undefined) a.push('--refresh-per-platform', String(o.refreshPerPlatform));
  return a;
}

export function createDiningAutoController(deps: AutoLoopDeps = {}) {
  return createAutoLoopController<DiningAutoOptions>({
    name: 'dining',
    command: () => nodeCliCommand(__dirname, 'dining-auto.cli', path.extname(__filename)),
    parseOptions: parseDiningAutoOptions,
    argsFor: diningArgsFor,
    intervalEnv: 'DINING_AUTO_INTERVAL_HOURS',
    defaultIntervalHours: 1,
    stopFiles: [DINING_AUTO_STOP_FILE],
    lockFiles: [DINING_AUTO_LOCK_FILE],
    exitOutcome: { 0: 'finished', 1: 'failed', 2: 'skipped (another dining-auto run holds the lock)', 3: 'stopped', 4: 'nothing due (no new restaurants, menus refreshed within DINING_REFRESH_HOURS)', 130: 'stopped' },
    idleExitCode: 4,
  }, deps);
}

let singleton: ReturnType<typeof createDiningAutoController> | null = null;
export function diningAuto() {
  return (singleton ??= createDiningAutoController());
}
