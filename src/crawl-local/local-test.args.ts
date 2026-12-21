import * as fs from 'fs';
import type { PageKind } from './retailers';

/** Command line of the local test. */

export type LocalProvider = 'internal-http' | 'playwright';

/** Constants on purpose: a larger run needs a reviewed change, not an option. A browser page sends its scripts and data requests too. */
export const MAX_REQUESTS: Record<LocalProvider, number> = { 'internal-http': 10, playwright: 80 };
export const MAX_URLS = 5;
export const APPROVALS_FILE = 'config/local-crawl-approvals.json';

export const USAGE = `Usage: npm run -s crawl:local-test -- --retailer NAME --provider internal-http|playwright --max-requests N
         [--url URL ... | --urls FILE | --keyword KEY] [--kind product|listing] [--delay-ms 5000] [--approvals ${APPROVALS_FILE}]
         [--live] [--save] [--keep-html]
       npm run -s crawl:local-test -- --retailer NAME --html FILE --url URL [--kind product|listing|menu] [--save]
       npm run -s crawl:local-test -- --retailer NAME --keywords [--match TEXT]
       npm run -s crawl:local-test -- --saved [--retailer NAME]
       npm run -s crawl:local-test -- --list | --report
Without --live nothing is sent. --live needs an approval for every URL.`;

export interface LocalTestArgs {
  mode: 'test' | 'offline' | 'list' | 'report' | 'keywords' | 'saved';
  retailer: string;
  provider: LocalProvider;
  maxRequests: number;
  urls: string[];
  /** Entry of the shopping catalogs whose listing page is the target */
  keyword: string | null;
  match: string;
  kind: PageKind | null;
  delayMs: number;
  approvals: string;
  html: string | null;
  live: boolean;
  save: boolean;
  keepHtml: boolean;
}

const VALUES = ['retailer', 'provider', 'max-requests', 'url', 'urls', 'kind', 'delay-ms', 'approvals', 'html', 'keyword', 'match'];
const FLAGS = ['live', 'dry-run', 'save', 'keep-html', 'list', 'report', 'keywords', 'saved'];

export function parseLocalArgs(argv: string[], readFile: (path: string) => string = p => fs.readFileSync(p, 'utf8')): LocalTestArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const urls: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || ![...VALUES, ...FLAGS].includes(name)) throw new Error(`Unknown option ${argv[i]}`);
    if (FLAGS.includes(name)) { flags.add(name); continue; }
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
    if (name === 'url') urls.push(value);
    else if (values.has(name)) throw new Error(`--${name} is given twice`);
    else values.set(name, value);
  }
  const file = values.get('urls');
  if (file) urls.push(...readFile(file).split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')));

  const number = (name: string, fallback: number | null, min: number, max: number): number => {
    const raw = values.get(name);
    if (raw === undefined && fallback !== null) return fallback;
    const n = Number(raw);
    if (raw === undefined || !Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} is required: a whole number from ${min} to ${max}`);
    return n;
  };

  const html = values.get('html') ?? null;
  const mode = flags.has('list') ? 'list' : flags.has('report') ? 'report' : flags.has('keywords') ? 'keywords' : flags.has('saved') ? 'saved' : html ? 'offline' : 'test';
  if (flags.has('live') && (flags.has('dry-run') || mode !== 'test')) throw new Error('--live cannot be combined with --dry-run, --html, --list, --report, --keywords or --saved');
  const wanted = values.get('provider') ?? (mode === 'test' ? '' : 'internal-http');
  if (/^scrape-?do$/.test(wanted)) throw new Error('scrape-do costs credits and is not available here: this command never sends a paid request');
  if (wanted !== 'internal-http' && wanted !== 'playwright') throw new Error('--provider is required: internal-http or playwright');
  const needsRetailer = mode === 'test' || mode === 'offline' || mode === 'keywords';
  const keyword = values.get('keyword') ?? null;
  if (keyword !== null && (mode !== 'test' || urls.length || values.has('kind'))) throw new Error('--keyword names the one listing page to test: not together with --url, --urls, --kind or --html');
  if (needsRetailer && !values.get('retailer')) throw new Error('--retailer is required (see --list)');
  if (mode === 'offline' && urls.length !== 1) throw new Error('--html needs the one --url the file was saved from');
  if (new Set(urls).size > MAX_URLS) throw new Error(`At most ${MAX_URLS} URLs in one run`);
  if (flags.has('save') && mode === 'test' && !flags.has('live')) throw new Error('--save needs --live or --html: a dry run has nothing to save');
  const kind = values.get('kind') ?? null;
  if (kind !== null && kind !== 'product' && kind !== 'listing' && kind !== 'menu') throw new Error('--kind must be product, listing or menu');
  return {
    mode, provider: wanted, html, kind, keyword, match: values.get('match') ?? '',
    retailer: values.get('retailer') ?? '',
    maxRequests: mode === 'test' ? number('max-requests', null, 1, MAX_REQUESTS[wanted]) : 0,
    urls: [...new Set(urls)],
    delayMs: number('delay-ms', 5000, 3000, 600_000),
    approvals: values.get('approvals') ?? APPROVALS_FILE,
    live: flags.has('live'), save: flags.has('save'), keepHtml: flags.has('keep-html'),
  };
}
