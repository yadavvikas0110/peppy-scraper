/**
 * Controlled crawler trial: fetches a short, explicit list of Amazon pages through our own client, Scrape.do or both,
 * and prints a JSON comparison. Read-only: no database, S3, price history or product code is reachable from here.
 *
 *   npm run crawl:trial -- --retailer amazon --provider both --max-requests 21 --urls pages.txt            # plan only
 *   npm run crawl:trial -- … --live --authorization "REFERENCE"                                            # sends requests
 *
 * A live run needs CRAWL_TRIAL_HOST, CRAWL_TRIAL_HOST_ID and CRAWL_HTTP_USER_AGENT (docs/AMAZON_PILOT_RUNBOOK.md). Ctrl+C ends it and still
 * prints the report; a second Ctrl+C quits at once. The report goes to stdout and, when live, to output/crawl-trial/.
 *
 * Exit code: 0 done · 1 failed · 2 wrong command line or live run refused · 3 ended early (cap, refused by the site, cancelled)
 */
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseTrialArgs, TrialArgs, USAGE } from './trial.args';
import { readMachine } from './trial.machine';
import { redact } from '../shared/crawl/live-run';

// Blank before anything else is loaded; dotenv never overrides a variable that is defined
export const NOT_FOR_TRIALS = [
  'MONGODB_URI', 'MONGODB_DB', 'CUSTOM_MONGODB_URI', 'CUSTOM_MONGODB_DB', 'CONFIRM_PRODUCTION_DB', 'PEPPY_BE_URL', 'SCRAPER_API_KEY',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY',
  'OPENAI_API_KEY', 'CHROMA_API_KEY', 'BRIGHT_DATA_API_KEY', 'BRIGHT_DATA_BROWSER_AUTH',
  'SCRAPE_DO_TOTAL_CONCURRENCY', // its shared budget writes to MongoDB
];

// Not in the working folder: a second checkout on the same server must see it too
const LOCK_FILE = path.join(os.tmpdir(), 'peppy-crawl-trial.lock');
const log = (line: string) => process.stderr.write(`[crawl-trial] ${redact(line, process.env)}\n`);
const toJson = (report: object) => `${redact(JSON.stringify(report, null, 2), process.env)}\n`;
const print = (report: object) => process.stdout.write(toJson(report));

async function main(): Promise<number> {
  let args: TrialArgs;
  try {
    args = parseTrialArgs(process.argv.slice(2));
  } catch (e) {
    log(`${e instanceof Error ? e.message : e}\n${USAGE}`);
    return 2;
  }
  for (const name of NOT_FOR_TRIALS) process.env[name] = '';
  dotenv.config({ quiet: true });

  const { liveBlockers, plannedRequests, trialConfig } = await import('./trial.plan');
  const { runTrial, SCRAPE_DO_OPTIONS } = await import('./trial.run');
  const { compare, NOTES, summarize } = await import('./trial.report');
  const machine = readMachine();
  const config = trialConfig(args, process.env);
  const blockers = liveBlockers(args, process.env, machine, config);
  const { targets, live, ...options } = args;
  const head = {
    tool: 'crawl-trial', version: 1, mode: live ? 'live' : 'dry-run', host: machine.host, hostId: machine.id,
    settings: { ...options, userAgent: config.userAgent, proxy: config.forPlatform(args.retailer).useProxy ? config.proxy?.id : null, robots: 'required', robotsAgent: config.robotsAgent, scrapeDoOptions: SCRAPE_DO_OPTIONS },
  };

  if (!live || blockers.length) {
    print({ ...head, status: live ? 'refused' : 'planned', requestsSent: 0, liveBlockers: blockers, plan: plannedRequests(args), targets });
    if (live) blockers.forEach(b => log(`refused: ${b}`));
    return live ? 2 : 0;
  }

  const { acquireLock, releaseLock } = await import('../utils/stop-signal');
  if (!acquireLock('crawl-trial', LOCK_FILE)) { log('another trial is running'); return 2; }
  const abort = new AbortController();
  const stop = () => {
    if (abort.signal.aborted) { releaseLock(LOCK_FILE); process.exit(130); }
    log('stopping: the report follows');
    abort.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const result = await runTrial({
      args, config, signal: abort.signal,
      onPage: p => log(`${p.provider} ${p.kind} ${p.outcome}${p.status ? ` ${p.status}` : ''}${p.error ? ` ${p.error}` : ''} ${p.url}`),
    });
    const report = {
      ...head, status: result.stopReason ? 'ended_early' : 'complete', stopReason: result.stopReason,
      startedAt: result.startedAt, finishedAt: result.finishedAt, requestsSent: result.requestsSent,
      providers: Object.fromEntries(args.providers.map(p => [p, summarize(result.pages, p)])),
      comparison: args.providers.length === 2 ? compare(result.pages) : null,
      notes: NOTES, pages: result.pages,
    };
    print(report);
    const file = path.join(process.cwd(), 'output', 'crawl-trial', `amazon_${result.startedAt.replace(/[:.]/g, '-')}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, toJson(report));
    log(`report: ${file}`);
    return result.stopReason ? 3 : 0;
  } finally {
    releaseLock(LOCK_FILE);
  }
}

if (require.main === module) {
  // exitCode, not exit(): a report piped to another program must be written out completely
  main().then(code => { process.exitCode = code; }, e => {
    log(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
}
