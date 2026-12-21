import dotenv from 'dotenv';
import * as fs from 'fs';
import * as net from 'net';
import { assertNotProduction, guardMongo, isLoopback, knownProduction, mongoProblem, Production, redisProblem, remoteServers, usesRedis } from './remote-dev';

/**
 * Local mode: the scraper on a developer's machine, cut off from everything in production.
 *
 *   1. Settings come from .env.local only. .env and its siblings are never read, however a module asks for them.
 *   2. A database or Redis that is not on this machine is refused, unless .env.local names exactly that development server
 *      (remote-dev.ts). Production and credentials of paid or shared services are always refused.
 *   3. No connection leaves this machine, whatever the code tries, except to those servers and to hosts opened with openHost().
 *
 * Started by src/local/preload.ts, before any other module.
 */

/** Settings an exported variable or --env-file must not bring in */
const OURS = /^(MONGODB_|CUSTOM_MONGODB_|CONFIRM_PRODUCTION_DB$|REDIS_|LOCAL_|CRAWL_|SCRAPE_DO_|BRIGHT_DATA_|OPENAI_|CHROMA_|AWS_|S3_|CDN_URL$|NODE_TLS_REJECT_UNAUTHORIZED$|PEPPY_BE_URL$|SCRAPER_API_KEY$|DINING_API_KEY$|ENABLE_CRON$|NODE_ENV$)/;
const NOT_LOCAL = [
  'SCRAPE_DO_TOKEN', 'BRIGHT_DATA_API_KEY', 'BRIGHT_DATA_BROWSER_AUTH', 'OPENAI_API_KEY', 'CHROMA_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
  'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'CRAWL_PROXY_URL', 'CRAWL_PROXY_PLATFORMS', 'CONFIRM_PRODUCTION_DB',
];

/** `production` is asked only when a remote server is configured */
export function localProblems(env: NodeJS.ProcessEnv, production: () => Production = () => knownProduction(env)): string[] {
  const out = NOT_LOCAL.filter(n => env[n]?.trim()).map(n => `${n} has no place in local mode: remove it from .env.local`);
  for (const problem of [mongoProblem('MONGODB', env, production), mongoProblem('CUSTOM_MONGODB', env, production), redisProblem(env, production)]) if (problem) out.push(problem);
  if (env.NODE_TLS_REJECT_UNAUTHORIZED?.trim() === '0') out.push('NODE_TLS_REJECT_UNAUTHORIZED=0 has no place in local mode: servers could not be verified');
  if (/^prod/i.test(env.NODE_ENV ?? '')) out.push('NODE_ENV=production has no place in local mode');
  return out;
}

const opened = new Set<string>();
/** Approved development servers: host and port, exactly */
const servers = new Set<string>();
/** Lets connections to this host and its subdomains out */
export const openHost = (host: string): void => { opened.add(host.toLowerCase()); };
const mayConnect = (host: string, port: unknown): boolean => {
  const h = host.toLowerCase();
  return isLoopback(h) || servers.has(`${h}:${port}`) || [...opened].some(o => h === o || h.endsWith(`.${o}`));
};

function closeNetwork(): void {
  const connect = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket;
  net.Socket.prototype.connect = function guarded(this: net.Socket, ...args: unknown[]) {
    // net.connect() passes its normalized arguments as one array; other callers pass options or (port, host)
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = first && typeof first === 'object' ? (first as { host?: string }).host : typeof args[1] === 'string' ? args[1] : undefined;
    const port = first && typeof first === 'object' ? (first as { port?: unknown }).port : first;
    if (host && !mayConnect(host, port)) {
      process.nextTick(() => this.destroy(Object.assign(new Error(`Local mode: no connection to ${host}`), { code: 'ELOCALMODE' })));
      return this;
    }
    // A name like localhost can be given another address on a machine
    if (host && isLoopback(host)) this.prependOnceListener('connect', () => { if (!isLoopback((this.remoteAddress ?? '').replace(/^::ffff:/, ''))) this.destroy(new Error(`Local mode: ${host} is not this machine`)); });
    return connect.apply(this, args);
  } as typeof net.Socket.prototype.connect;
}

let active = false;
export const isLocalMode = (): boolean => active;

/** Throws when .env.local holds something that is not local. Without the file nothing is configured, and nothing falls back to .env. */
export function activateLocalMode(file: string, preload: string, env: NodeJS.ProcessEnv = process.env): void {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  for (const name of Object.keys(env)) if (OURS.test(name)) delete env[name];
  Object.assign(env, text === null ? {} : dotenv.parse(text));
  // Without shared limits nobody needs Redis: its address is not checked, it is gone, so nothing can connect with it
  if (!usesRedis(env)) {
    const unused = Object.keys(env).filter(name => /^REDIS_/.test(name));
    for (const name of unused) delete env[name];
    if (unused.length) process.stderr.write(`[local] ${unused.join(', ')} ignored: CRAWL_DISTRIBUTED_LIMITER_ENABLED is not true, so Redis is not used\n`);
  }
  // Every module that calls dotenv, or imports dotenv/config, gets this instead of .env
  dotenv.config = () => ({ parsed: {} });
  closeNetwork();
  const problems = localProblems(env);
  if (problems.length) throw new Error(`Local mode cannot start:\n${problems.map(p => `  - ${p}`).join('\n')}`);
  if (text === null) process.stderr.write(`[local] ${file} does not exist: nothing is configured (copy .env.local.example)\n`);
  const remote = remoteServers(env);
  if (remote.length) assertNotProduction(remote, knownProduction(env));
  for (const { host, port } of remote) servers.add(`${host}:${port}`);
  if (remote.some(r => r.name === 'MONGODB_URI') && !/[?&](tls|ssl)=true/.test(env.MONGODB_URI ?? '')) process.stderr.write('[local] Warning: the connection to the development database is not encrypted (no tls=true in MONGODB_URI)\n');
  guardMongo(env);
  // Child processes too
  const quoted = (p: string) => `--require ${JSON.stringify(p)}`;
  if (!env.NODE_OPTIONS?.includes(preload)) env.NODE_OPTIONS = [env.NODE_OPTIONS, quoted(require.resolve('ts-node/register')), quoted(preload)].filter(Boolean).join(' ');
  env.LOCAL_ENV_FILE = file;
  active = true;
}
