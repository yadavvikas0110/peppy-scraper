/**
 * CLI: do the stored "Buy now" / restaurant links still open the right page? Reads a sample of stored links per
 * platform (read-only) and opens each through Scrape.do, the same way the scrapers do.
 *
 *   npm run links:check                                   # 5 links per platform, shopping + grocery + dining
 *   npm run links:check -- --per 10 --only grocery        # one area (shopping | grocery | dining, comma-separated)
 *   npm run links:check -- --platforms careem-quik,talabat
 *
 * Each link is reported as
 *   ok          the page opened (HTTP 200) on its own address
 *   404         the site answered 404/410
 *   soft-404    HTTP 200 but the page says the product/page is not available
 *   redirected  the site sent us somewhere else (home page, a category) — the product page itself is gone
 *   error       could not be checked (block, timeout); not a verdict on the link
 * The report is written to output/link-check-<timestamp>.json. Careem pages are opened 5 s apart (robots.txt).
 */
import * as fs from 'fs';
import * as path from 'path';
import { MongoClient } from 'mongodb';
import { getMongoConfig } from '../shared/db/mongo';
import { createProfiledFetcher, ScrapeDoNotFoundError } from '../shared/scrapedo/scrapedo.fetcher';
import { SITE_KEYS } from '../config/sites';

export type LinkVerdict = 'ok' | '404' | 'soft-404' | 'redirected' | 'error';
export interface LinkSample { area: 'shopping' | 'grocery' | 'dining'; platform: string; id: string; name: string; url: string }
export interface LinkResult extends LinkSample { verdict: LinkVerdict; finalUrl?: string; note?: string; credits?: number }

const SOFT_404 = /(isn[’'`]?t available|is no longer available|not available anymore|page not found|product not found|page (you|you're) looking for|couldn[’'`]?t find|could not find|doesn[’'`]?t exist|does not exist|no longer exists|\b404\b|restaurant (is )?(closed permanently|unavailable))/i;

/** Pure: verdict for a delivered page. Only the title and first heading are read (body text mentions "404" in scripts). */
export function classifyPage(requested: string, finalUrl: string, html: string): { verdict: LinkVerdict; note?: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '';
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]?.replace(/<[^>]+>/g, ' ') ?? '';
  const head = `${title} | ${h1}`.replace(/&#39;|&#x27;/g, "'").replace(/\s+/g, ' ').trim();
  if (SOFT_404.test(head)) return { verdict: 'soft-404', note: head.slice(0, 120) };
  const a = safeUrl(requested);
  const b = safeUrl(finalUrl);
  if (a && b) {
    const norm = (u: URL) => `${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '').toLowerCase()}`;
    if (norm(a) !== norm(b)) {
      const shorter = b.pathname.replace(/\/+$/, '').split('/').length < a.pathname.replace(/\/+$/, '').split('/').length;
      if (shorter || b.hostname.replace(/^www\./, '') !== a.hostname.replace(/^www\./, '')) return { verdict: 'redirected', note: finalUrl };
    }
  }
  return { verdict: 'ok' };
}

function safeUrl(u: string): URL | null {
  try { return new URL(u); } catch { return null; }
}

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function sample(db: any, areas: Set<string>, per: number, only: Set<string> | null): Promise<LinkSample[]> {
  const out: LinkSample[] = [];
  const half = Math.max(1, Math.ceil(per / 2));
  // Newest and oldest documents of each platform: both ends of what is stored
  const ends = async (col: any, filter: object, projection: object) => [
    ...(await col.find(filter, { projection, sort: { _id: -1 }, limit: half, maxTimeMS: 60_000 }).toArray()),
    ...(await col.find(filter, { projection, sort: { _id: 1 }, limit: per - half, maxTimeMS: 60_000 }).toArray()),
  ];
  const offerSamples = async (area: 'shopping' | 'grocery', colName: string, platforms: string[]) => {
    const col = db.collection(colName);
    for (const p of platforms) {
      if (only && !only.has(p)) continue;
      const docs = await ends(col, { 'retailers.retailerId': p }, { name: 1, retailers: { $elemMatch: { retailerId: p } } });
      const seen = new Set<string>();
      for (const d of docs) {
        const url = d.retailers?.[0]?.productUrl;
        if (!url || seen.has(String(d._id))) continue;
        seen.add(String(d._id));
        out.push({ area, platform: p, id: String(d._id), name: String(d.name ?? '').slice(0, 80), url });
      }
    }
  };
  if (areas.has('shopping')) await offerSamples('shopping', 'products_clean', [...SITE_KEYS]);
  if (areas.has('grocery')) {
    const ids: string[] = (await db.collection('grocery_products').distinct('retailers.retailerId')).filter(Boolean).sort();
    await offerSamples('grocery', 'grocery_products', ids);
  }
  if (areas.has('dining')) {
    const col = db.collection('dining_restaurants');
    const platforms: string[] = (await col.distinct('platform')).filter(Boolean).sort();
    for (const p of platforms) {
      if (only && !only.has(p)) continue;
      for (const d of await ends(col, { platform: p, isActive: { $ne: false } }, { name: 1, url: 1 })) {
        const url = typeof d.url === 'string' ? d.url : d.url?.en;
        if (url) out.push({ area: 'dining', platform: p, id: String(d._id), name: String(d.name?.en ?? d.name ?? '').slice(0, 80), url });
      }
    }
  }
  return out;
}

async function main(argv: string[]) {
  const per = Math.max(1, Math.min(100, Number(argValue(argv, '--per')) || 5));
  const areas = new Set((argValue(argv, '--only') ?? 'shopping,grocery,dining').split(',').map(s => s.trim()));
  const onlyRaw = argValue(argv, '--platforms');
  const only = onlyRaw ? new Set(onlyRaw.split(',').map(s => s.trim()).filter(Boolean)) : null;
  const { uri, dbName } = getMongoConfig();
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000, readPreference: 'secondaryPreferred' });
  await client.connect();
  let samples: LinkSample[];
  try {
    samples = await sample(client.db(dbName), areas, per, only);
  } finally {
    await client.close();
  }
  console.log(`[links] checking ${samples.length} stored links (${per} per platform) from ${dbName} — read-only`);

  const fetcher = createProfiledFetcher({ logger: { log() {}, warn() {} }, breakerFailures: 1000 });
  const results: LinkResult[] = [];
  const byHost = new Map<string, LinkSample[]>();
  for (const s of samples) {
    const host = safeUrl(s.url)?.hostname ?? 'invalid';
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host)!.push(s);
  }
  // Hosts in parallel, one link at a time per host (Careem: 5 s apart)
  await Promise.all([...byHost].map(async ([host, list]) => {
    const gapMs = /careem\.com$/.test(host) ? 5000 : 500;
    for (const s of list) {
      if (!safeUrl(s.url)) { results.push({ ...s, verdict: 'error', note: 'not a valid URL' }); continue; }
      try {
        const r = await fetcher.fetch(s.url, { kind: 'product' });
        results.push({ ...s, ...classifyPage(s.url, r.finalUrl, r.html), finalUrl: r.finalUrl, credits: r.credits });
      } catch (e: any) {
        if (e instanceof ScrapeDoNotFoundError) results.push({ ...s, verdict: '404', note: String(e.message).slice(0, 160) });
        else results.push({ ...s, verdict: 'error', note: String(e?.message ?? e).slice(0, 200) });
      }
      await new Promise(r => setTimeout(r, gapMs));
    }
  }));

  const rows = new Map<string, Record<LinkVerdict, number>>();
  for (const r of results) {
    const k = `${r.area}/${r.platform}`;
    const row = rows.get(k) ?? { ok: 0, '404': 0, 'soft-404': 0, redirected: 0, error: 0 };
    row[r.verdict]++;
    rows.set(k, row);
  }
  console.log('\narea/platform'.padEnd(40) + 'ok  404  soft-404  redirected  error');
  for (const [k, v] of [...rows].sort()) {
    const bad = v['404'] + v['soft-404'] + v.redirected;
    console.log(`${bad ? '✗' : '✓'} ${k}`.padEnd(40) + `${v.ok}`.padEnd(4) + `${v['404']}`.padEnd(5) + `${v['soft-404']}`.padEnd(10) + `${v.redirected}`.padEnd(12) + `${v.error}`);
  }
  const broken = results.filter(r => r.verdict !== 'ok' && r.verdict !== 'error');
  if (broken.length) {
    console.log('\nBroken links (first 3 per platform):');
    const shown = new Map<string, number>();
    for (const r of broken) {
      const k = `${r.area}/${r.platform}`;
      if ((shown.get(k) ?? 0) >= 3) continue;
      shown.set(k, (shown.get(k) ?? 0) + 1);
      console.log(`  [${r.verdict}] ${k}  ${r.url}${r.note ? `\n      ${r.note}` : ''}`);
    }
  }
  const usage = fetcher.usage();
  const file = path.join(process.cwd(), 'output', `link-check-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ checkedAt: new Date().toISOString(), per, credits: usage.credits, results }, null, 2));
  console.log(`\n[links] ${results.length} checked, ${broken.length} broken, ${results.filter(r => r.verdict === 'error').length} not checkable; ${usage.credits} Scrape.do credits; report → ${file}`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(e => { console.error(`[links] ${e?.message ?? e}`); process.exit(1); });
}
