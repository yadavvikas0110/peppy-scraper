/**
 * Grocery crawl — every grocery platform (GROCERY_JOBS in grocery-all.ts) in PARALLEL.
 *
 *   node dist/src/grocery/grocery-all.cli.js                              # dry run (default, writes nothing to DB)
 *   node dist/src/grocery/grocery-all.cli.js --push                       # write to grocery_products
 *   node dist/src/grocery/grocery-all.cli.js --push --platforms talabat,noon-minutes
 *   node dist/src/grocery/grocery-all.cli.js --push --fresh-hours 24             # re-read what is older than 24 h (overrides GROCERY_FRESH_HOURS)
 *
 * Budget caps per platform via env (GROCERY_MAX_REQUESTS, NOON_MAX_REQUESTS, DELIVEROO_MAX_REQUESTS, …).
 * Read-only by default on purpose: a DB write requires the explicit --push flag, and prod needs CONFIRM_PRODUCTION_DB=yes.
 */
import { assertSafeWriteTarget } from '../shared/db/mongo';
import { runAllGroceryJobs } from './grocery-all';

export function parseGroceryArgs(argv: string[]): { push: boolean; platforms?: string[]; freshHours?: number } {
  const out: { push: boolean; platforms?: string[]; freshHours?: number } = { push: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--push') out.push = true;
    else if (a === '--platforms') out.platforms = (argv[++i] ?? '').split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--fresh-hours') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0 || n > 24 * 30) throw new Error('--fresh-hours must be 0–720');
      out.freshHours = n;
    }
    else throw new Error(`Unknown option ${a}`);
  }
  return out;
}

async function main(): Promise<number> {
  const args = parseGroceryArgs(process.argv.slice(2));
  if (args.push) assertSafeWriteTarget();
  // Every platform's refresh tracker reads GROCERY_FRESH_HOURS when its job starts
  if (args.freshHours !== undefined) process.env.GROCERY_FRESH_HOURS = String(args.freshHours);
  // Real (push) runs are recorded for Scrape Monitoring; the 24/7 loop marks its passes as scheduled.
  const scheduled = process.env.GROCERY_TRIGGER === 'cron' || process.env.pm_id !== undefined;
  const summary = await runAllGroceryJobs({
    dryRun: !args.push,
    platforms: args.platforms,
    recordObs: args.push,
    obsTrigger: scheduled ? 'cron' : 'manual',
  });
  if (!Object.values(summary.results).some(r => r !== null)) return 1;
  return summary.anyWork ? 0 : 4; // 4 = nothing due (the 24/7 loop waits AUTO_LOOP_IDLE_MINUTES)
}

if (require.main === module) {
  main()
    .then(code => process.exit(code))
    .catch(err => {
      console.error('[grocery-all] fatal:', err?.stack ?? err);
      process.exit(1);
    });
}
