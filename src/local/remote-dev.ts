import * as childProcess from 'child_process';
import { createHash } from 'crypto';
import dotenv from 'dotenv';
import * as fs from 'fs';
import { MongoClient } from 'mongodb';
import * as net from 'net';
import * as path from 'path';
import { dbNameFromUri } from '../shared/db/mongo';

/**
 * Remote development servers in local mode: one MongoDB database and one Redis, each named exactly in .env.local.
 * A server that also holds production is always refused, under whatever name it is reached.
 */

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i;
export const isLoopback = (host: string): boolean => LOOPBACK.test(host);

const cleanHost = (host: string): string => host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
/** One host name or address: no wildcard, list, port or user name */
const isOneHost = (host: string): boolean => net.isIPv6(host) || /^(?=.{1,253}$)(?=.*\.)[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host);

/** "products_dev" is not production, "peppy_prod", "prod", "production2" and "live" are */
export const looksProduction = (name: string): boolean =>
  /prod/i.test(name.replace(/products?(?!ion)/gi, '')) || /(^|[^a-z])(live|main|master|release)([^a-z]|$)/i.test(name);
const looksDevelopment = (name: string): boolean => /(^|[^a-z])(dev(elopment)?|test(ing)?|staging|sandbox|local)([^a-z]|$)/i.test(name);
const SYSTEM_DBS = new Set(['admin', 'local', 'config']);

export interface Production { hosts: string[]; databases: string[] }

const mongoHosts = (uri: string): string[] =>
  (/^mongodb(?:\+srv)?:\/\/(?:[^/]*@)?([^/?]+)/.exec(uri)?.[1] ?? '').split(',').map(h => cleanHost(h.replace(/:\d+$/, ''))).filter(Boolean);
const urlHost = (url: string): string[] => (URL.canParse(url) ? [cleanHost(new URL(url).hostname)] : []);

/**
 * Where production is: the settings files on this machine that name a production database, and LOCAL_PRODUCTION_HOSTS.
 * The files are read for this comparison only. Nothing in them becomes a setting.
 */
export function knownProduction(env: NodeJS.ProcessEnv, root = path.join(__dirname, '..', '..')): Production {
  const hosts = new Set((env.LOCAL_PRODUCTION_HOSTS ?? '').split(',').map(cleanHost).filter(Boolean));
  const databases = new Set<string>();
  for (const dir of [root, path.join(root, '..', 'shikhar-peppy-backend')]) {
    for (const name of ['.env', '.env.prod', '.env.production']) {
      let values: Record<string, string>;
      try { values = dotenv.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new Error(`${name} cannot be read, so it is unknown which servers are production`);
      }
      const db = values.MONGODB_DB?.trim() || dbNameFromUri(values.MONGODB_URI?.trim() ?? '') || '';
      if (name === '.env' && !looksProduction(db)) continue;
      if (db) databases.add(db.toLowerCase());
      for (const h of [...mongoHosts(values.MONGODB_URI?.trim() ?? ''), ...mongoHosts(values.CUSTOM_MONGODB_URI?.trim() ?? ''), ...urlHost(values.REDIS_URL?.trim() ?? '')]) {
        if (!isLoopback(h)) hosts.add(h);
      }
    }
  }
  return { hosts: [...hosts], databases: [...databases] };
}

const UNKNOWN_PRODUCTION = 'cannot be told apart from production: no settings file here names the production servers. List them in LOCAL_PRODUCTION_HOSTS';

/** Why this host may not be used, or null */
function hostProblem(name: string, approvedName: string, host: string, env: NodeJS.ProcessEnv, production: Production): string | null {
  const approved = cleanHost(env[approvedName] ?? '');
  if (!approved) return `${name} is not on this machine. A remote development server is used only after its owner approved it: name its host in ${approvedName} too`;
  if (!isOneHost(approved)) return `${approvedName} must be exactly one host name or address, without wildcard, port or list`;
  if (approved !== host) return `${name}: its host is not the one in ${approvedName}`;
  if (!production.hosts.length) return `${name} ${UNKNOWN_PRODUCTION}`;
  if (production.hosts.includes(host)) return `${name} is on a server that also holds production. Local mode never connects to it, whatever the database is called`;
  return null;
}

/** What is wrong with a database address, or null. Never repeats the address: it may hold a password. */
export function mongoProblem(prefix: 'MONGODB' | 'CUSTOM_MONGODB', env: NodeJS.ProcessEnv, production: () => Production): string | null {
  const name = `${prefix}_URI`;
  const uri = env[name]?.trim();
  if (!uri) return null;
  const hosts = mongoHosts(uri);
  const database = env[`${prefix}_DB`]?.trim() || dbNameFromUri(uri) || '';
  if (/^mongodb:/.test(uri) && hosts.length && hosts.every(isLoopback)) {
    // A tunnel to a server also looks local; its database has another name
    return /^\w+_local$/.test(database) ? null : `${name}: the database name must end in _local, e.g. peppy_local`;
  }
  if (prefix !== 'MONGODB') return `${name} must be a database on this machine (mongodb://127.0.0.1:27017/peppy_local)`;
  const approvedDb = env.LOCAL_APPROVED_MONGODB_DB?.trim() ?? '';
  if (!env.LOCAL_APPROVED_MONGODB_HOST?.trim() && !approvedDb) {
    return `${name} must be a database on this machine (mongodb://127.0.0.1:27017/peppy_local), or a development database named in LOCAL_APPROVED_MONGODB_HOST and LOCAL_APPROVED_MONGODB_DB`;
  }
  if (!/^mongodb:/.test(uri) || hosts.length !== 1) return `${name}: a remote development database needs the mongodb:// form with one host, so that the host can be checked`;
  if (!approvedDb) return 'LOCAL_APPROVED_MONGODB_DB is missing';
  if (looksProduction(database) || looksProduction(approvedDb)) return `${name}: a production database is never used in local mode`;
  if (database !== approvedDb) return `${name}: its database is not the one in LOCAL_APPROVED_MONGODB_DB`;
  if (SYSTEM_DBS.has(database.toLowerCase()) || !looksDevelopment(database)) return 'LOCAL_APPROVED_MONGODB_DB must be recognizable as development: a name with dev, test, staging or sandbox';
  const known = production();
  if (known.databases.includes(database.toLowerCase())) return `${name}: a production database is never used in local mode`;
  return hostProblem(name, 'LOCAL_APPROVED_MONGODB_HOST', hosts[0], env, known);
}

/** Start of the SHA-256 of passwords that were committed to a repository. Too short to find the password, enough to recognize it. */
export const LEAKED: ReadonlySet<string> = new Set(['79c9f4ca']);
export const fingerprint = (secret: string): string => createHash('sha256').update(secret).digest('hex').slice(0, 8);

/** Redis is used for the shared crawl limits only. While they are off, no Redis setting is looked at. */
export const usesRedis = (env: NodeJS.ProcessEnv): boolean => env.CRAWL_DISTRIBUTED_LIMITER_ENABLED?.trim() === 'true';

export function redisProblem(env: NodeJS.ProcessEnv, production: () => Production, leaked: ReadonlySet<string> = LEAKED): string | null {
  const raw = usesRedis(env) ? env.REDIS_URL?.trim() : undefined;
  if (!raw) return null;
  if (!URL.canParse(raw) || !/^rediss?:$/.test(new URL(raw).protocol)) return 'REDIS_URL is not a complete redis:// or rediss:// address';
  const url = new URL(raw);
  let password = url.password;
  try { password = decodeURIComponent(password); } catch { /* used as it is */ }
  if (password && leaked.has(fingerprint(password))) return 'REDIS_URL holds the password that was committed to GitHub. Change it on the server first, then use the new one';
  if (isLoopback(url.hostname)) return null;
  const problem = hostProblem('REDIS_URL', 'LOCAL_APPROVED_REDIS_HOST', cleanHost(url.hostname), env, production());
  if (problem) return problem;
  if (url.protocol !== 'rediss:') return 'REDIS_URL: a Redis on another machine needs TLS (rediss://)';
  if (!password) return 'REDIS_URL: a Redis on another machine needs a password';
  return /^peppy:crawl:local(:|$)/.test(env.CRAWL_REDIS_KEY_PREFIX?.trim() ?? '') ? null
    : 'CRAWL_REDIS_KEY_PREFIX must start with peppy:crawl:local on a shared Redis, so that this machine takes no slot or job lock from the servers';
}

/** Remote servers these settings lead to: host and port */
export function remoteServers(env: NodeJS.ProcessEnv): Array<{ name: string; host: string; port: number }> {
  const out: Array<{ name: string; host: string; port: number }> = [];
  const uri = env.MONGODB_URI?.trim() ?? '';
  const [host] = mongoHosts(uri);
  if (host && !isLoopback(host)) out.push({ name: 'MONGODB_URI', host, port: Number(/^mongodb:\/\/(?:[^/]*@)?[^/?]+?:(\d+)(?:[/?]|$)/.exec(uri)?.[1] ?? 27017) });
  const redis = env.REDIS_URL?.trim();
  if (redis && usesRedis(env)) {
    const u = new URL(redis);
    if (!isLoopback(u.hostname)) out.push({ name: 'REDIS_URL', host: cleanHost(u.hostname), port: Number(u.port || 6379) });
  }
  return out;
}

const RESOLVE = `const dns=require('dns').promises;Promise.all(JSON.parse(process.argv[1]).map(h=>dns.lookup(h,{all:true}).then(a=>a.map(x=>x.address),()=>[]))).then(r=>console.log(JSON.stringify(r)))`;

/** Another name for a production server is a production server. Asks the name service only; connects to nothing. */
export function assertNotProduction(servers: Array<{ name: string; host: string }>, production: Production): void {
  if (!servers.length) return;
  const names = [...servers.map(s => s.host), ...production.hosts];
  let addresses: string[][];
  try {
    // In a process of its own, so that the answer is there before any other module is loaded
    addresses = JSON.parse(childProcess.execFileSync(process.execPath, ['-e', RESOLVE, JSON.stringify(names)], { encoding: 'utf8', timeout: 10_000, env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { throw new Error('The approved host could not be compared with the production servers (name lookup failed)'); }
  const live = addresses.slice(servers.length);
  servers.forEach(({ name }, i) => {
    if (!addresses[i]?.length) throw new Error(`${name}: its host has no address`);
    if (addresses[i].some(isLoopback)) throw new Error(`${name}: its host leads to this machine`);
  });
  if (live.length !== production.hosts.length || live.some(a => !a.length)) throw new Error('A production server could not be looked up, so the approved host cannot be compared with it');
  servers.forEach(({ name }, i) => {
    if (addresses[i].some(a => live.flat().includes(a))) throw new Error(`${name} leads to a server that also holds production`);
  });
}

/** Every MongoDB client of this process, whichever module opens it: server and database are checked when it connects, before anything can be read or written. */
export function guardMongo(env: NodeJS.ProcessEnv): void {
  const place = (host: string | undefined, port: number | string | undefined) => `${isLoopback(host ?? '') ? 'this machine' : cleanHost(host ?? '')}:${port}`;
  // The databases .env.local names, by server
  const approved = new Map<string, string>();
  for (const prefix of ['MONGODB', 'CUSTOM_MONGODB']) {
    const uri = env[`${prefix}_URI`]?.trim();
    if (!uri) continue;
    const database = env[`${prefix}_DB`]?.trim() || dbNameFromUri(uri) || '';
    for (const m of (/^mongodb:\/\/(?:[^/]*@)?([^/?]+)/.exec(uri)?.[1] ?? '').split(',')) {
      const port = /:(\d+)$/.exec(m)?.[1] ?? 27017;
      approved.set(`${place(m.replace(/:\d+$/, ''), port)} ${database}`, database);
    }
  }
  const refuse = (what: string) => new Error(`Local mode: ${what}`);
  const placesOf = (client: MongoClient) => client.options.hosts.map(h => place(h.host, h.port));
  const isKnown = (at: string) => [...approved.keys()].some(k => k.startsWith(`${at} `));

  const db = MongoClient.prototype.db;
  MongoClient.prototype.db = function guardedDb(this: MongoClient, name, options) {
    const wanted = name || this.options.dbName;
    if (!placesOf(this).every(at => approved.has(`${at} ${wanted}`))) throw refuse(`database "${wanted}" is not approved`);
    return db.call(this, wanted, options);
  };

  const connect = MongoClient.prototype.connect;
  const running = new WeakMap<MongoClient, Promise<MongoClient>>();
  const verify = async (client: MongoClient): Promise<MongoClient> => {
    const places = placesOf(client);
    if (client.options.srvHost || !places.length || !places.every(isKnown)) throw refuse('this MongoDB server is not approved');
    const database = [...approved].find(([k]) => k.startsWith(`${places[0]} `))![1];
    await connect.call(client);
    try {
      const used: string[] = [];
      const collect = (e: { address: string }) => { used.push(e.address); };
      client.on('connectionCheckedOut', collect);
      const stats = await db.call(client, database).command({ dbStats: 1 }).finally(() => client.off('connectionCheckedOut', collect));
      if (stats.db !== database) throw refuse('the server answered for another database');
      const at = used.map(s => /^(.*):(\d+)$/.exec(s));
      if (!at.length || !at.every(m => places.includes(place(m?.[1], m?.[2])))) throw refuse('the connection leads to another server');
      process.stderr.write(`[local] MongoDB verified: database "${database}" on ${isLoopback(client.options.hosts[0].host ?? '') ? 'this machine' : 'the approved development server'}\n`);
      return client;
    } catch (e) {
      await client.close().catch(() => {});
      throw e;
    }
  };
  MongoClient.prototype.connect = function guardedConnect(this: MongoClient) {
    let current = running.get(this);
    if (!current) {
      current = verify(this);
      running.set(this, current);
      const done = () => { running.delete(this); }; // a client may be closed and opened again
      current.then(done, done);
    }
    return current;
  };
}
