/**
 * Tests one retailer with a few approved pages on a developer's machine: fetch → existing parser → optional save in the local
 * MongoDB. Guide: docs/LOCAL_CRAWLER_SETUP.md
 *
 *   npm run -s crawl:local-test -- --retailer amazon --provider internal-http --max-requests 3           # plan only, sends nothing
 *   npm run -s crawl:local-test -- --retailer amazon --provider internal-http --max-requests 3 --live    # approved pages only
 *
 * The report goes to stdout, progress to stderr. Ctrl+C ends a run and still prints the report; a second Ctrl+C quits at once.
 * Exit code: 0 done, every page successful and saved · 1 failed · 2 wrong command line or live run refused · 3 done, but not every page was successful
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { redact } from '../shared/crawl/live-run';
import { openHost } from '../local/local-guard';
import { LocalTestArgs, MAX_REQUESTS, parseLocalArgs, USAGE } from './local-test.args';
import { liveBlockers, readApproval, runSettings, saveBlockers, targetsOf } from './local-test.plan';
import { groupOf, latestLive, recentRefusal, REPORT_DIR } from './local-test.report';
import { PageResult, readPage, runLocalTest } from './local-test.run';
import { NOT_TESTABLE, retailerOf, RETAILERS } from './retailers';

const LOCK_FILE = path.join(os.tmpdir(), 'peppy-crawl-local.lock');
const log = (line: string) => process.stderr.write(`[local-test] ${redact(line, process.env)}\n`);
const toJson = (report: object) => `${redact(JSON.stringify(report, null, 2), process.env)}\n`;
const print = (report: object) => process.stdout.write(toJson(report));
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function store(name: string, content: string): string {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const file = path.join(REPORT_DIR, name);
  fs.writeFileSync(file, content);
  return file;
}

function line(p: PageResult): string {
  const saved = p.saved ? ` saved=${p.saved.inserted + p.saved.updated + p.saved.unchanged}${p.saved.skipped ? ` NOT SAVED=${p.saved.skipped}` : ''}` : '';
  return `${p.outcome} status=${p.status ?? '-'} requests=${p.requests} products=${p.productsExtracted}${p.linksFound ? ` links=${p.linksFound}` : ''}${saved} ${p.url}${p.reason ? ` (${p.reason})` : ''}`;
}

/** Read, and if it was to be saved, all of it saved */
const isDone = (p: PageResult): boolean => p.outcome === 'success' && !p.saved?.skipped;

function overview(args: LocalTestArgs): number {
  if (args.mode === 'list') {
    print({
      retailers: RETAILERS.map(r => ({ retailer: r.key, name: r.name, pipeline: r.pipeline, kinds: r.kinds, reads: r.entry, approved: readApproval(args.approvals, r) !== null })),
      notTestable: NOT_TESTABLE, maxRequests: MAX_REQUESTS,
    });
    return 0;
  }
  const runs = latestLive();
  const groups: Record<string, object[]> = { successfully_tested: [], blocked_or_restricted: [], parser_needs_fixing: [], not_tested: [], requires_authorization: [] };
  for (const r of RETAILERS) {
    const run = runs.get(r.key);
    if (!run) groups[readApproval(args.approvals, r) ? 'not_tested' : 'requires_authorization'].push({ retailer: r.key });
    else {
      groups[groupOf(run.pages)].push({
        retailer: r.key, provider: run.provider, testedAt: run.startedAt, requests: run.requestsSent,
        pages: run.pages.map(({ url, status, robots, outcome, reason, productsExtracted, needsBrowser, saved }) => ({ url, status, robots, outcome, reason, productsExtracted, needsBrowser, saved: saved?.readBack ?? null })),
      });
    }
  }
  print(groups);
  return 0;
}

async function main(): Promise<number> {
  let args: LocalTestArgs;
  try { args = parseLocalArgs(process.argv.slice(2)); } catch (e) {
    log(`${e instanceof Error ? e.message : e}\n${USAGE}`);
    return 2;
  }
  // The pipelines print with console.log; stdout holds the report only
  console.log = console.info = console.error;
  if (args.mode === 'list' || args.mode === 'report') return overview(args);

  if (args.mode === 'saved') {
    const blocked = saveBlockers(process.env);
    if (blocked.length) { blocked.forEach(b => log(`refused: ${b.replace('--save', '--saved')}`)); return 2; }
    const wanted = args.retailer ? retailerOf(args.retailer) : null;
    if (wanted && wanted.pipeline !== 'shopping') throw new Error('--saved --retailer is for shopping retailers; leave --retailer out to see grocery products too');
    const { savedOverview } = await import('./saved');
    const overview = await savedOverview(wanted?.key ?? null);
    print(overview);
    return overview.noDuplicates ? 0 : 3;
  }

  const retailer = retailerOf(args.retailer);
  const approval = args.mode === 'test' ? readApproval(args.approvals, retailer) : null;
  if (args.mode === 'keywords') {
    const { keywordsOf } = await import('./keywords');
    const all = await keywordsOf(retailer);
    const found = all.filter(k => `${k.key} ${k.text}`.toLowerCase().includes(args.match.toLowerCase()));
    print({ retailer: retailer.key, keywords: all.length, matching: found.length, shown: found.slice(0, 25) });
    return 0;
  }
  let targets = targetsOf(args, retailer, approval);
  if (args.keyword !== null) {
    const { findKeyword, keywordsOf } = await import('./keywords');
    const { url, category } = findKeyword(await keywordsOf(retailer), args.keyword);
    targets = [{ url, kind: 'listing', category }];
  }
  const head = { tool: 'crawl-local-test', version: 1, retailer: retailer.key, pipeline: retailer.pipeline, readsWith: retailer.entry };
  const save = args.save ? (await import('./local-test.save')).saveLocally : undefined;

  if (args.mode === 'offline') {
    const blocked = args.save ? saveBlockers(process.env) : [];
    if (blocked.length) { blocked.forEach(b => log(`refused: ${b}`)); return 2; }
    const [target] = targets;
    const page = await readPage(retailer, target, { body: fs.readFileSync(args.html!, 'utf8'), finalUrl: target.url }, 'file', save);
    log(line(page));
    print({ ...head, mode: 'offline', file: args.html, requestsSent: 0, pages: [page] });
    return isDone(page) ? 0 : 3;
  }

  const settings = runSettings(args, retailer, targets, approval, process.env);
  const blockers = liveBlockers(args, retailer, approval, targets, process.env);
  const refusal = recentRefusal(targets.map(t => new URL(t.url).hostname));
  if (refusal) blockers.push(refusal);
  const plan = {
    provider: args.provider, fetchedBy: args.provider === 'internal-http' ? 'our own HTTP client on this machine' : 'our own browser on this machine', scrapeDo: 'not used', maxRequests: args.maxRequests, delayMs: args.delayMs, userAgent: process.env.CRAWL_HTTP_USER_AGENT || null,
    robots: 'required', fallback: 'none', retries: 0, proxy: 'none', sharedLimits: settings.CRAWL_DISTRIBUTED_LIMITER_ENABLED === 'true',
    save: args.save, authorization: approval?.authorization || null,
    fitsInCap: targets.length + 1 <= args.maxRequests, // robots.txt is a request too
  };
  if (!args.live || blockers.length) {
    print({ ...head, mode: args.live ? 'live' : 'dry-run', status: args.live ? 'refused' : 'planned', requestsSent: 0, liveBlockers: blockers, plan, targets });
    if (args.live) blockers.forEach(b => log(`refused: ${b}`));
    return args.live ? 2 : 0;
  }

  if (args.save) await (await import('./local-test.save')).assertDatabase();
  const { acquireLock, releaseLock } = await import('../utils/stop-signal');
  if (!acquireLock('crawl-local', LOCK_FILE)) { log('another local test is running'); return 2; }
  const abort = new AbortController();
  const stop = () => {
    if (abort.signal.aborted) { releaseLock(LOCK_FILE); process.exit(130); }
    log('stopping: the report follows');
    abort.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    // From here on, and only to these hosts, the network is open
    for (const t of targets) openHost(new URL(t.url).hostname);
    for (const d of args.provider === 'playwright' ? approval!.resourceDomains : []) openHost(d);
    const { createCrawlEnvironment } = await import('../shared/crawl/page-fetcher');
    const startedAt = new Date().toISOString();
    const crawl = createCrawlEnvironment(settings, { log, warn: log }, { maxRequests: args.maxRequests });
    try {
      const result = await runLocalTest({
        retailer, provider: args.provider, targets, crawl, signal: abort.signal, save,
        onBody: args.keepHtml ? (t, body) => log(`page kept: ${store(`${retailer.key}_${stamp()}.html`, body)}`) : undefined,
        onPage: p => log(line(p)),
      });
      const report = { ...head, mode: 'live', status: result.stoppedBy ? 'ended_early' : 'complete', provider: args.provider, startedAt, finishedAt: new Date().toISOString(), ...result, group: groupOf(result.pages), plan };
      print(report);
      log(`report: ${store(`${retailer.key}_${stamp()}.json`, toJson(report))}`);
      return result.pages.every(isDone) ? 0 : 3;
    } finally {
      await crawl.close();
    }
  } finally {
    releaseLock(LOCK_FILE);
  }
}

// exitCode, not exit(): a report piped to another program must be written out completely
main().then(code => { process.exitCode = code; }, e => {
  log(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
