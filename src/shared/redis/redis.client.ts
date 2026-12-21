import { Redis } from 'ioredis';

/**
 * Connection to the project's Redis: same package, variables (REDIS_URL, REDIS_TLS_CERT, REDIS_TIMEOUT_MS) and certificate
 * rules as the backend (its src/config/redis.ts). The backend uses Redis as a cache and carries on without it. Here every
 * failure reaches the caller, who has to decide.
 */

export interface RedisSettings {
  url: string;
  /** PEM of a self-signed certificate; no other certificate is accepted then */
  tlsCert: Buffer | null;
  /** Longest wait for the answer to one command */
  timeoutMs: number;
}

const CONNECT_TIMEOUT_MS = 10_000;
const RECONNECT_MAX_MS = 10_000;

/** Throws without repeating the address: it holds the password. */
export function loadRedisSettings(env: NodeJS.ProcessEnv): RedisSettings {
  const url = env.REDIS_URL?.trim() ?? '';
  if (!url) throw new Error('REDIS_URL is not set');
  if (url.includes('{{') || !URL.canParse(url) || !/^rediss?:$/.test(new URL(url).protocol) || !new URL(url).hostname) {
    throw new Error('REDIS_URL is not a complete redis:// or rediss:// address (URL-encode special characters in the password)');
  }
  const cert = env.REDIS_TLS_CERT?.trim();
  const tlsCert = cert ? Buffer.from(cert, 'base64') : null;
  if (tlsCert && !tlsCert.includes('BEGIN CERTIFICATE')) throw new Error('REDIS_TLS_CERT must be the base64 form of a PEM certificate');
  if (tlsCert && new URL(url).protocol !== 'rediss:') throw new Error('REDIS_TLS_CERT needs a rediss:// address in REDIS_URL');
  const timeoutMs = Number(env.REDIS_TIMEOUT_MS?.trim() || 2000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 10_000) throw new Error('REDIS_TIMEOUT_MS must be a whole number from 50 to 10000');
  return { url, tlsCert, timeoutMs };
}

/** What may be logged about a Redis failure: a code or the first word of its answer, never the message. */
export function redisProblem(e: unknown): string {
  const { code, message = '' } = (e ?? {}) as { code?: string; message?: string };
  if (code) return code;
  if (/timed out/i.test(message)) return 'timeout';
  if (/writeable|connection is closed|max retries/i.test(message)) return 'not connected';
  return /^[A-Z]{3,}/.exec(message)?.[0] ?? 'unknown error'; // NOAUTH, WRONGPASS, NOPERM, READONLY, OOM …
}

/** Reconnects by itself for as long as the process runs, at most every 10 s. While disconnected, commands fail at once. */
export function connectRedis({ url, tlsCert, timeoutMs }: RedisSettings, logger: Pick<Console, 'log' | 'warn'> = console): Redis {
  const { host } = new URL(url);
  const redis = new Redis(url, {
    ...(tlsCert ? { tls: { ca: [tlsCert] } } : {}),
    connectTimeout: CONNECT_TIMEOUT_MS,
    commandTimeout: timeoutMs,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    autoResendUnfulfilledCommands: false,
    retryStrategy: attempt => Math.min(attempt * 500, RECONNECT_MAX_MS),
  });
  let logged = '';
  redis.on('ready', () => { logged = ''; logger.log(`[redis] connected to ${host}`); });
  // Once per kind of problem, not once per attempt
  redis.on('error', e => {
    const problem = redisProblem(e);
    if (problem === logged) return;
    logged = problem;
    logger.warn(`[redis] ${host}: ${problem}, reconnecting`);
  });
  return redis;
}
