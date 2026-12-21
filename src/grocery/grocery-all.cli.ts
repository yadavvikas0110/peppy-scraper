/**
 * Grocery crawl — every grocery platform (GROCERY_JOBS in grocery-all.ts) in PARALLEL.
 *
 *   node dist/src/grocery/grocery-all.cli.js                              # dry run (default, writes nothing to DB)
 *   node dist/src/grocery/grocery-all.cli.js --push                       # write to grocery_products
 *   node dist/src/grocery/grocery-all.cli.js --push --platforms talabat,noon-minutes
 *
 * Budget caps per platform via env (GROCERY_MAX_REQUESTS, NOON_MAX_REQUESTS, DELIVEROO_MAX_REQUESTS, …).
 * Read-only by default on purpose: a DB write requires the explicit --push flag, and prod needs CONFIRM_PRODUCTION_DB=yes.
 */
import { assertSafeWriteTarget } from '../shared/db/mongo';
import { closeSharedCrawl, startSharedCrawl } from '../shared/crawl/page-fetcher';
import { runAllGroceryJobs } from './grocery-all';

export function parseGroceryArgs(argv: string[]): { push: boolean; platforms?: string[] } {
  const out: { push: boolean; platforms?: string[] } = { push: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--push') out.push = true;
    else if (a === '--platforms') out.platforms = (argv[++i] ?? '').split(',').map(s => s.trim()).filter(Boolean);
    else throw new Error(`Unknown option ${a}`);
  }
  return out;
}

async function main(): Promise<number> {
  const args = parseGroceryArgs(process.argv.slice(2));
  if (args.push) assertSafeWriteTarget();
  startSharedCrawl();
  // Real (push) runs are recorded for Scrape Monitoring; the 24/7 loop marks its passes as scheduled.
  const scheduled = process.env.GROCERY_TRIGGER === 'cron' || process.env.pm_id !== undefined;
  const summary = await runAllGroceryJobs({
    dryRun: !args.push,
    platforms: args.platforms,
    recordObs: args.push,
    obsTrigger: scheduled ? 'cron' : 'manual',
  });
  await closeSharedCrawl().catch(() => {});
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
