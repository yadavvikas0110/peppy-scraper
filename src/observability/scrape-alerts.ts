/**
 * Platform health alerts: yield, block rate and parse success per platform over a recent window, compared with
 * thresholds (and yield with the platform's own last 7 days). Sends a Slack message (incoming webhook) when a platform
 * crosses one, and a "recovered" message when it is back. Read-only on the scrape data; the only write is a tiny
 * `scrape_alert_state` document per alert so the same problem is not re-sent every run.
 *
 * Runs outside the scrapers (its own CLI on a cron), so it can never slow down or break a scrape.
 */
import type { Db } from 'mongodb';
import { SCRAPE_OBS_COLLECTIONS } from './scrape-obs.collections';

export const ALERT_STATE_COLLECTION = 'scrape_alert_state';
const HOUR = 3600_000;

export interface AlertSettings {
  windowHours: number;
  /** yield below this share of the platform's 7-day median per run */
  minYieldRatio: number;
  /** share of pages refused (403/429/captcha/Cloudflare) above this */
  maxBlockRate: number;
  /** share of read pages that parsed below this */
  minParseSuccess: number;
  /** fewer attempts than this in the window: no verdict (too little data) */
  minSamples: number;
  /** an alert still open is sent again after this long */
  repeatHours: number;
  slackWebhookUrl?: string;
}

function num(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const n = Number(env[name]?.trim());
  return env[name]?.trim() && Number.isFinite(n) ? n : def;
}

/** Alerting runs only with SCRAPE_ALERTS_ENABLED=1 (or true/yes/on). A dry run works either way. */
export function alertsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(env.SCRAPE_ALERTS_ENABLED?.trim() ?? '');
}

export function alertSettings(env: NodeJS.ProcessEnv = process.env): AlertSettings {
  return {
    windowHours: num(env, 'ALERT_WINDOW_HOURS', 6),
    minYieldRatio: num(env, 'ALERT_MIN_YIELD_RATIO', 0.5),
    maxBlockRate: num(env, 'ALERT_MAX_BLOCK_RATE', 0.2),
    minParseSuccess: num(env, 'ALERT_MIN_PARSE_SUCCESS', 0.8),
    minSamples: num(env, 'ALERT_MIN_SAMPLES', 20),
    repeatHours: num(env, 'ALERT_REPEAT_HOURS', 12),
    slackWebhookUrl: env.ALERT_SLACK_WEBHOOK_URL?.trim() || undefined,
  };
}

/** One platform's numbers for a window. */
export interface PlatformHealth {
  area: 'shopping' | 'ecommerce' | 'grocery' | 'dining';
  platform: string;
  runs: number;
  /** pages/products attempted */
  attempts: number;
  /** read and parsed */
  ok: number;
  /** refused by the site (403/429/captcha/Cloudflare) */
  blocked: number;
  /** products (or menu items) gathered per run */
  yieldPerRun: number;
  /** 7-day median of yieldPerRun, when known */
  baselineYield?: number;
}

export type AlertKind = 'yield' | 'block_rate' | 'parse_success';
export interface Alert { key: string; kind: AlertKind; health: PlatformHealth; value: number; threshold: number; text: string }

const pct = (x: number) => `${Math.round(x * 100)}%`;

/** Pure: the alerts the numbers call for. */
export function evaluateHealth(list: PlatformHealth[], s: AlertSettings): Alert[] {
  const out: Alert[] = [];
  for (const h of list) {
    if (h.attempts < s.minSamples) continue;
    const name = `${h.area}/${h.platform}`;
    const blockRate = h.blocked / h.attempts;
    if (blockRate > s.maxBlockRate) {
      out.push({ key: `${name}:block_rate`, kind: 'block_rate', health: h, value: blockRate, threshold: s.maxBlockRate,
        text: `${name}: ${pct(blockRate)} of pages blocked in the last ${s.windowHours} h (limit ${pct(s.maxBlockRate)}; ${h.blocked}/${h.attempts})` });
    }
    const readable = h.attempts - h.blocked;
    if (readable >= s.minSamples) {
      const parse = h.ok / readable;
      if (parse < s.minParseSuccess) {
        out.push({ key: `${name}:parse_success`, kind: 'parse_success', health: h, value: parse, threshold: s.minParseSuccess,
          text: `${name}: only ${pct(parse)} of pages parsed in the last ${s.windowHours} h (minimum ${pct(s.minParseSuccess)}; ${h.ok}/${readable}) — the page layout may have changed` });
      }
    }
    if (h.baselineYield && h.baselineYield > 0 && h.runs > 0) {
      const ratio = h.yieldPerRun / h.baselineYield;
      if (ratio < s.minYieldRatio) {
        out.push({ key: `${name}:yield`, kind: 'yield', health: h, value: ratio, threshold: s.minYieldRatio,
          text: `${name}: ${Math.round(h.yieldPerRun)} per run vs ${Math.round(h.baselineYield)} usual (${pct(ratio)}) in the last ${s.windowHours} h` });
      }
    }
  }
  return out;
}

const median = (xs: number[]) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const BLOCK_CODE = /(403|429|block|captcha|cloudflare|forbidden|denied|challenge)/i;

/** Reads the window from the observability collections (indexed queries, maxTimeMS on each). */
export async function loadHealth(db: Db, now: Date, s: AlertSettings): Promise<PlatformHealth[]> {
  const since = new Date(now.getTime() - s.windowHours * HOUR);
  const weekAgo = new Date(now.getTime() - 7 * 24 * HOUR);
  const out: PlatformHealth[] = [];

  // Shopping / ecommerce / grocery: per-site run outcomes + fetch errors
  const siteRuns = db.collection(SCRAPE_OBS_COLLECTIONS.siteRuns);
  const errors = db.collection(SCRAPE_OBS_COLLECTIONS.errors);
  for (const area of ['shopping', 'ecommerce', 'grocery'] as const) {
    const rows = await siteRuns.find({ subsystem: area, updatedAt: { $gte: weekAgo } },
      { projection: { site: 1, scraped: 1, failed: 1, updatedAt: 1 }, maxTimeMS: 15000 }).toArray();
    const bySite = new Map<string, any[]>();
    for (const r of rows) { const l = bySite.get(r.site) ?? []; l.push(r); bySite.set(r.site, l); }
    for (const [site, list] of bySite) {
      const recent = list.filter(r => new Date(r.updatedAt) >= since);
      if (!recent.length) continue;
      const older = list.filter(r => new Date(r.updatedAt) < since);
      const ok = recent.reduce((n, r) => n + (r.scraped || 0), 0);
      const failed = recent.reduce((n, r) => n + (r.failed || 0), 0);
      const blocked = await errors.countDocuments(
        { site, createdAt: { $gte: since }, subsystem: area, stage: 'fetch', code: { $regex: BLOCK_CODE.source, $options: 'i' } },
        { maxTimeMS: 10000 },
      ).catch(() => 0);
      out.push({ area, platform: site, runs: recent.length, attempts: ok + failed, ok, blocked: Math.min(blocked, failed),
        yieldPerRun: ok / recent.length, baselineYield: median(older.map(r => r.scraped || 0)) });
    }
  }

  // Dining: one run per restaurant page
  const dining = db.collection('dining_scrape_runs');
  const platforms: string[] = await dining.distinct('platform', {}, { maxTimeMS: 10000 }).catch(() => []);
  for (const platform of platforms) {
    const rows = await dining.find({ platform, startedAt: { $gte: weekAgo }, dryRun: { $ne: true } },
      { projection: { status: 1, startedAt: 1, 'fetch.statusCode': 1, 'counts.itemsSeen': 1, 'errors.code': 1 }, maxTimeMS: 15000 })
      .sort({ startedAt: -1 }).limit(20000).toArray();
    const recent = rows.filter(r => new Date(r.startedAt) >= since && r.status !== 'running');
    if (!recent.length) continue;
    const isBlocked = (r: any) => [403, 429].includes(r.fetch?.statusCode) || (r.errors ?? []).some((e: any) => BLOCK_CODE.test(String(e?.code ?? '')));
    const isOk = (r: any) => r.status === 'succeeded' || r.status === 'partial' || (r.counts?.itemsSeen ?? 0) > 0;
    const items = (r: any) => r.counts?.itemsSeen ?? 0;
    const older = rows.filter(r => new Date(r.startedAt) < since && isOk(r));
    out.push({ area: 'dining', platform, runs: recent.length, attempts: recent.length, ok: recent.filter(isOk).length, blocked: recent.filter(isBlocked).length,
      yieldPerRun: recent.reduce((n, r) => n + items(r), 0) / recent.length, baselineYield: median(older.map(items)) });
  }
  return out;
}

export interface AlertState { _id: string; open: boolean; sentAt: Date; text: string }

/** Pure: what to send now, given the alerts and the stored state (new or repeat-due alerts, and recoveries). */
export function planMessages(alerts: Alert[], state: AlertState[], now: Date, s: AlertSettings): { fire: Alert[]; recovered: AlertState[] } {
  const byKey = new Map(state.map(x => [x._id, x]));
  const fire = alerts.filter(a => {
    const st = byKey.get(a.key);
    return !st || !st.open || now.getTime() - new Date(st.sentAt).getTime() >= s.repeatHours * HOUR;
  });
  const active = new Set(alerts.map(a => a.key));
  const recovered = state.filter(x => x.open && !active.has(x._id));
  return { fire, recovered };
}

export async function sendSlack(webhookUrl: string, text: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  if (!res.ok) throw new Error(`Slack webhook answered ${res.status}`);
}

export interface AlertRunResult { health: PlatformHealth[]; alerts: Alert[]; sent: number; recovered: number }

export async function runAlerts(db: Db, opts: { now?: Date; settings?: AlertSettings; dryRun?: boolean; send?: (text: string) => Promise<void>; log?: Pick<Console, 'log' | 'warn'> } = {}): Promise<AlertRunResult> {
  const s = opts.settings ?? alertSettings();
  const now = opts.now ?? new Date();
  const log = opts.log ?? console;
  const health = await loadHealth(db, now, s);
  const alerts = evaluateHealth(health, s);
  const stateCol = db.collection<AlertState>(ALERT_STATE_COLLECTION);
  const state = await stateCol.find({}, { maxTimeMS: 5000 }).toArray();
  const { fire, recovered } = planMessages(alerts, state, now, s);
  const send = opts.send ?? (s.slackWebhookUrl ? (text: string) => sendSlack(s.slackWebhookUrl!, text) : null);
  if (opts.dryRun || !send) {
    for (const a of fire) log.log(`[alerts] would send: ${a.text}`);
    for (const r of recovered) log.log(`[alerts] would send: recovered — ${r.text}`);
    if (!send && !opts.dryRun && (fire.length || recovered.length)) log.warn('[alerts] ALERT_SLACK_WEBHOOK_URL is not set: nothing sent');
    return { health, alerts, sent: 0, recovered: 0 };
  }
  let sent = 0;
  for (const a of fire) {
    try {
      await send(`:rotating_light: Scraper alert — ${a.text}`);
      await stateCol.updateOne({ _id: a.key }, { $set: { open: true, sentAt: now, text: a.text } }, { upsert: true });
      sent++;
    } catch (e: any) { log.warn(`[alerts] not sent (${a.key}): ${e?.message ?? e}`); }
  }
  let rec = 0;
  for (const r of recovered) {
    try {
      await send(`:white_check_mark: Recovered — ${r.text.split(':')[0]} is back within limits`);
      await stateCol.updateOne({ _id: r._id }, { $set: { open: false, sentAt: now } });
      rec++;
    } catch (e: any) { log.warn(`[alerts] recovery not sent (${r._id}): ${e?.message ?? e}`); }
  }
  return { health, alerts, sent, recovered: rec };
}
