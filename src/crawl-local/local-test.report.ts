import * as fs from 'fs';
import * as path from 'path';
import { Outcome, PageResult, REFUSED } from './local-test.run';

/** Reports of earlier runs, grouped by what they mean for a retailer. */

export const REPORT_DIR = path.join(process.cwd(), 'output', 'local-crawl');

export type Group = 'successfully_tested' | 'blocked_or_restricted' | 'parser_needs_fixing' | 'not_tested' | 'requires_authorization';

const GROUP: Record<Outcome, Group> = {
  success: 'successfully_tested',
  incomplete: 'parser_needs_fixing', wrong_page: 'parser_needs_fixing', parser_failed: 'parser_needs_fixing', empty_result: 'parser_needs_fixing',
  forbidden_403: 'blocked_or_restricted', rate_limited_429: 'blocked_or_restricted', captcha: 'blocked_or_restricted', login_required: 'blocked_or_restricted',
  robots_restricted: 'blocked_or_restricted', access_policy: 'blocked_or_restricted',
  links_only: 'not_tested',
  network_failure: 'not_tested', http_error: 'not_tested', request_cap: 'not_tested', cancelled: 'not_tested', local_problem: 'not_tested', not_attempted: 'not_tested',
};
/** The worst page decides: one good page does not make up for a refusal */
const ORDER: Group[] = ['blocked_or_restricted', 'parser_needs_fixing', 'not_tested', 'successfully_tested'];

export function groupOf(pages: Array<Pick<PageResult, 'outcome'>>): Group {
  const groups = new Set(pages.map(p => GROUP[p.outcome]));
  if (groups.has('successfully_tested')) groups.delete('not_tested');
  return ORDER.find(g => groups.has(g)) ?? 'not_tested';
}

export interface SavedReport { mode: string; retailer: string; provider: string; startedAt: string; requestsSent: number; pages: PageResult[] }

/** Latest live run per retailer. Pages read from a file prove a parser, not access, so they do not count. */
export function latestLive(dir: string = REPORT_DIR): Map<string, SavedReport> {
  const out = new Map<string, SavedReport>();
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.json')) : []) {
    let r: SavedReport;
    try { r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (r.mode === 'live' && Array.isArray(r.pages) && !(out.get(r.retailer)?.startedAt! > r.startedAt)) out.set(r.retailer, r);
  }
  return out;
}

const REST_MS = 24 * 3_600_000;

/** A shop that refused us is left alone for a day, with every provider: asking again another way would be working around its answer. */
export function recentRefusal(hosts: string[], now = new Date(), dir: string = REPORT_DIR): string | null {
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.json')) : []) {
    let r: SavedReport;
    try { r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (r.mode !== 'live' || !Array.isArray(r.pages)) continue;
    const until = Date.parse(r.startedAt) + REST_MS;
    const page = until > now.getTime() ? r.pages.find(p => REFUSED.has(p.outcome) && hosts.includes(new URL(p.url).hostname)) : undefined;
    if (page) return `${new URL(page.url).hostname} refused us (${page.outcome}) on ${r.startedAt}: no live test there before ${new Date(until).toISOString()}, with any provider`;
  }
  return null;
}
