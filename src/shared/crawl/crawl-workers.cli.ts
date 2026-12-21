/**
 * Who is crawling right now, on every server (docs/REDIS_DISTRIBUTED_COORDINATION.md). Read-only; fetches no pages.
 *
 *   npm run crawl:workers               # after npm run build; settings from .env
 *   npm run -s crawl:workers -- --json
 */
import 'dotenv/config';
import { connectRedis, redisProblem } from '../redis/redis.client';
import { CRAWL_PLATFORMS, loadCrawlConfig } from './crawl.config';
import { CoordinationOverview, readCoordination } from './crawl.coordination';

const seconds = (ms: number) => `${Math.ceil(ms / 1000)} s`;

export function formatOverview(o: CoordinationOverview, limitOf: (platform: string) => number): string {
  const lines = [`${o.workers.length} worker(s)`];
  for (const w of o.workers) {
    lines.push(`  ${w.type}  server ${w.serverId}  pid ${w.pid}  ${w.status}  ${w.activeRequests} active  last heartbeat ${w.lastHeartbeat}  (${w.workerId})`);
    for (const [platform, a] of Object.entries(w.active)) lines.push(`      ${platform}: ${a.requests} via ${a.provider ?? 'no provider yet'}`);
    if (w.locks.length) lines.push(`      locks: ${w.locks.join(', ')}`);
  }
  lines.push('', 'Platforms (slots in use / limit in this .env)');
  for (const p of o.platforms) {
    const notes = [p.waiting && `${p.waiting} process(es) waiting`, p.pausedForMs && `paused for ${seconds(p.pausedForMs)}`, p.startingForMs && `no new slots for ${seconds(p.startingForMs)}`].filter(Boolean);
    lines.push(`  ${p.platform}: ${p.slots.length}/${limitOf(p.platform)}${notes.length ? `  ${notes.join(', ')}` : ''}`);
    for (const s of p.slots) lines.push(`      ${s.owner}, expires in ${seconds(s.expiresInMs)}`);
  }
  if (!o.platforms.length) lines.push('  none used yet');
  return lines.join('\n');
}

async function main(): Promise<number> {
  const config = loadCrawlConfig();
  if (!config.distributed) { console.log('The shared crawl limits are off (CRAWL_DISTRIBUTED_LIMITER_ENABLED): there is nothing to show.'); return 0; }
  const { redis: settings, keyPrefix, heartbeatMs } = config.distributed;
  const redis = connectRedis(settings, { log() {}, warn: l => console.error(l) });
  try {
    await new Promise<void>((resolve, reject) => { redis.once('ready', resolve); redis.once('error', reject); });
    const overview = await readCoordination(redis, keyPrefix, CRAWL_PLATFORMS, heartbeatMs);
    console.log(process.argv.includes('--json') ? JSON.stringify(overview, null, 2) : formatOverview(overview, p => config.forPlatform(p).global.concurrency));
    return 0;
  } catch (e) {
    console.error(`[crawl:workers] Redis cannot be used: ${redisProblem(e)}`);
    return 1;
  } finally { redis.disconnect(); }
}

if (require.main === module) {
  main().then(code => process.exit(code), e => { console.error(`[crawl:workers] ${e?.message ?? e}`); process.exit(1); });
}
