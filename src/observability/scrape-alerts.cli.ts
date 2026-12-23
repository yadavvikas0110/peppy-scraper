/**
 * CLI: platform health alerts (see scrape-alerts.ts). Run it from cron, e.g. every 30 minutes:
 *
 *   node --env-file=.env dist/src/observability/scrape-alerts.cli.js            # evaluate and send to Slack
 *   node --env-file=.env dist/src/observability/scrape-alerts.cli.js --dry-run  # print what it would send; no writes
 *
 * Off unless SCRAPE_ALERTS_ENABLED=1 (then the run exits at once, without touching the DB); --dry-run works either way.
 * Needs ALERT_SLACK_WEBHOOK_URL to send. Thresholds: ALERT_WINDOW_HOURS (6), ALERT_MAX_BLOCK_RATE (0.2),
 * ALERT_MIN_PARSE_SUCCESS (0.8), ALERT_MIN_YIELD_RATIO (0.5), ALERT_MIN_SAMPLES (20), ALERT_REPEAT_HOURS (12).
 */
import { MongoClient } from 'mongodb';
import { getMongoConfig, redactMongoUri } from '../shared/db/mongo';
import { alertSettings, alertsEnabled, runAlerts } from './scrape-alerts';

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  if (!dryRun && !alertsEnabled()) {
    console.log('[alerts] off (set SCRAPE_ALERTS_ENABLED=1 to turn on); nothing checked or sent');
    return;
  }
  const { uri, dbName } = getMongoConfig();
  const client = new MongoClient(uri, { maxPoolSize: 2, serverSelectionTimeoutMS: 15000 });
  try {
    await client.connect();
    const settings = alertSettings();
    const r = await runAlerts(client.db(dbName), { settings, dryRun });
    for (const h of r.health) {
      console.log(`[alerts] ${h.area}/${h.platform}: ${h.runs} run(s), ${h.ok}/${h.attempts} ok, ${h.blocked} blocked, ` +
        `${Math.round(h.yieldPerRun)} per run${h.baselineYield ? ` (usual ${Math.round(h.baselineYield)})` : ''}`);
    }
    console.log(`[alerts] ${r.alerts.length} problem(s); ${r.sent} sent, ${r.recovered} recovery message(s)${dryRun ? ' (dry run)' : ''}`);
  } catch (e: any) {
    console.error(`[alerts] failed: ${redactMongoUri(String(e?.message ?? e), uri)}`);
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
  }
}

void main();
