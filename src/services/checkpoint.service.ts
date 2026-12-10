import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { ProductData } from '../parsers/types';
import { SiteKey } from '../config/sites';

export interface CheckpointData {
  jobId: string;
  sites: SiteKey[];
  category: string;
  categoryKey?: string;
  /** Search order (SITES[site].searchSorts key); absent = the site's default order */
  sort?: string;
  /** Price band "min-max" (AED) on sites with a price filter (SITES[site].priceFilter) */
  priceBand?: string;
  /** Listing page taken from the site's sitemap, paginated instead of a search */
  listingUrl?: string;
  broadCategory: string;
  subCategory: string;
  countPerSite: number;
  startedAt: string;
  updatedAt: string;
  links: Partial<Record<SiteKey, string[]>>;
  scraped: Array<{ site: SiteKey; url: string; data: ProductData }>;
  failed: Array<{ url: string; message: string }>;
}

const DEFAULT_MAX_AGE_HOURS = 20;

/**
 * How long resumable state (per-query checkpoints and the cron's resume state) may be reused.
 * Older state holds prices from a previous day; resuming it would publish them as current.
 * CHECKPOINT_MAX_AGE_HOURS → CRON_STATE_MAX_AGE_HOURS → 20h.
 */
export function resumeMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CHECKPOINT_MAX_AGE_HOURS ?? env.CRON_STATE_MAX_AGE_HOURS;
  const hours = raw !== undefined ? parseFloat(raw) : DEFAULT_MAX_AGE_HOURS;
  return (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_MAX_AGE_HOURS) * 3600 * 1000;
}

/** Usable only when startedAt is a valid time in the past, younger than maxAgeMs. */
export function isResumeStateFresh(startedAt: string | undefined, maxAgeMs: number, now: Date = new Date()): boolean {
  const started = startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(started)) return false;
  const age = now.getTime() - started;
  return age >= 0 && age < maxAgeMs;
}

function checkpointDir(): string {
  return process.env.SCRAPER_CHECKPOINT_DIR || path.join(process.cwd(), 'output', 'checkpoints');
}

export function buildJobId(
  sites: SiteKey[], category: string, countPerSite: number, categoryKey?: string, sort?: string,
  extra: { priceBand?: string; listingOnly?: boolean; listingUrl?: string } = {},
): string {
  let key = [...sites].sort().join(',') + '|' + category.toLowerCase().trim() + '|' + countPerSite;
  // Appended only when set, so existing search-based checkpoints keep their IDs
  if (categoryKey) key += '|' + categoryKey;
  if (sort) key += '|sort:' + sort;
  if (extra.priceBand) key += '|price:' + extra.priceBand;
  if (extra.listingOnly) key += '|listing';
  if (extra.listingUrl) key += '|url:' + extra.listingUrl;
  return crypto.createHash('md5').update(key).digest('hex').slice(0, 12);
}

export function getCheckpointPath(jobId: string): string {
  const dir = checkpointDir();
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${jobId}.json`);
}

const lastSaved = new WeakMap<CheckpointData, number>();

export function saveCheckpoint(data: CheckpointData): void {
  data.updatedAt = new Date().toISOString();
  // Compact JSON: a category's checkpoint holds every scraped product, so it is written often and can be large
  fs.writeFileSync(getCheckpointPath(data.jobId), JSON.stringify(data));
  lastSaved.set(data, Date.now());
}

/**
 * Saves at most once per CHECKPOINT_SAVE_INTERVAL_MS (default 5 s) per checkpoint. Saving the whole checkpoint after
 * every product made memory and disk work grow with the square of the products per category — with 50 categories at
 * once the bulk run ran out of heap. A crash now loses at most the last few seconds of pages (scraped again next run).
 * Callers must saveCheckpoint() once when the lane finishes.
 */
export function saveCheckpointThrottled(data: CheckpointData, intervalMs = Number(process.env.CHECKPOINT_SAVE_INTERVAL_MS) || 5000): void {
  if (Date.now() - (lastSaved.get(data) ?? 0) >= intervalMs) saveCheckpoint(data);
}

/**
 * Returns a resumable checkpoint, or null when there is none, it is unreadable, or it is
 * older than the resume window. Expired checkpoints are deleted so their prices are never reused.
 */
export function loadCheckpoint(
  jobId: string,
  opts: { maxAgeMs?: number; now?: Date } = {},
): CheckpointData | null {
  const p = getCheckpointPath(jobId);
  if (!fs.existsSync(p)) return null;
  let data: CheckpointData;
  try {
    data = JSON.parse(fs.readFileSync(p, 'utf8')) as CheckpointData;
  } catch {
    return null;
  }
  const maxAgeMs = opts.maxAgeMs ?? resumeMaxAgeMs();
  if (!isResumeStateFresh(data.startedAt, maxAgeMs, opts.now)) {
    console.warn(`[checkpoint] Discarding ${jobId} from ${data.startedAt} — older than ${maxAgeMs / 3600000}h; starting fresh.`);
    deleteCheckpoint(jobId);
    return null;
  }
  return data;
}

export function deleteCheckpoint(jobId: string): void {
  const p = getCheckpointPath(jobId);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}
