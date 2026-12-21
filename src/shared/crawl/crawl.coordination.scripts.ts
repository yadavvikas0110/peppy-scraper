import type { Redis } from 'ioredis';

/**
 * The atomic steps of the coordination. Redis runs one script at a time, and every script uses one key and the clock of
 * the Redis server, so neither two processes nor two server clocks can disagree. Needs Redis 5 or later.
 *
 * A platform's key is a hash with everything about it:
 *   v           the marker: without it Redis has lost its data (restart, eviction, FLUSHALL), or this is the first use
 *   resumeAt    no new slot before this time (see below)
 *   next        earliest time of the next request
 *   pausedUntil the site refused somebody
 *   seq         last ticket handed out
 *   l:<token>   a slot in use: "<expires at>|<owner>"
 *   w:<process> a process waiting for a slot: "<ticket>|<forgotten at>"
 *
 * Because it is one key, it is lost as a whole or not at all, never only the leases. After a loss nobody knows how many
 * requests are still running, so no slot is given out until every earlier lease must have ended. Holders that are still
 * there put their lease back with the next renewal.
 */

/** A platform not used for this long is forgotten. Longer than any pause. */
const KEEP_MS = 8 * 24 * 3_600_000;

const PLATFORM = `
local K = KEYS[1]
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local ttl = tonumber(ARGV[1])
local function int(n) return string.format('%.0f', n) end
local function at(field) return tonumber(redis.call('HGET', K, field) or '0') end
if redis.call('HEXISTS', K, 'v') == 0 then
  redis.call('DEL', K)
  redis.call('HSET', K, 'v', '1', 'resumeAt', int(now + ttl))
end
redis.call('PEXPIRE', K, ${KEEP_MS})
`;

/** → [1] slot taken | [0, 1, ms] busy, ms until the first lease can expire | [0, 2, ms] starting after a loss of data */
const ACQUIRE = `${PLATFORM}
local mine, limit, me = 'l:' .. ARGV[2], tonumber(ARGV[4]), 'w:' .. ARGV[5]
local resume = at('resumeAt')
if resume > now then return {0, 2, resume - now} end
local all = redis.call('HGETALL', K)
local active, first, waiting, ticket = 0, now + ttl, {}, nil
for i = 1, #all, 2 do
  local field, kind = all[i], string.sub(all[i], 1, 2)
  if kind == 'l:' then
    local ends = tonumber(string.match(all[i + 1], '^%d+'))
    if ends <= now then redis.call('HDEL', K, field)
    elseif field == mine then return {1}
    else active = active + 1; if ends < first then first = ends end end
  elseif kind == 'w:' then
    local number, gone = string.match(all[i + 1], '^(%d+)|(%d+)$')
    if tonumber(gone) <= now then redis.call('HDEL', K, field)
    elseif field == me then ticket = tonumber(number)
    else waiting[#waiting + 1] = tonumber(number) end
  end
end
local ahead = 0
for _, n in ipairs(waiting) do if not ticket or n < ticket then ahead = ahead + 1 end end
if limit - active > ahead then
  redis.call('HSET', K, mine, int(now + ttl) .. '|' .. ARGV[3])
  redis.call('HDEL', K, me)
  return {1}
end
if not ticket then ticket = redis.call('HINCRBY', K, 'seq', 1) end
redis.call('HSET', K, me, int(ticket) .. '|' .. int(now + tonumber(ARGV[6])))
return {0, 1, first - now}
`;

/** → 1 extended | 0 the slot is no longer ours */
const RENEW = `${PLATFORM}
local mine = 'l:' .. ARGV[2]
if redis.call('HEXISTS', K, mine) == 1 or at('resumeAt') > now then
  redis.call('HSET', K, mine, int(now + ttl) .. '|' .. ARGV[3])
  return 1
end
return 0
`;

/** → [ms the platform still pauses, 0] nothing reserved | [0, ms until the reserved time] */
const RESERVE = `${PLATFORM}
local interval = tonumber(ARGV[2])
local paused = at('pausedUntil')
if paused > now then return {paused - now, 0} end
local start = at('next')
if start == 0 and at('resumeAt') > now then start = now + interval end
if start < now then start = now end
redis.call('HSET', K, 'next', int(start + interval))
return {0, start - now}
`;

const PAUSE = `${PLATFORM}
local till = now + tonumber(ARGV[2])
if till > at('pausedUntil') then redis.call('HSET', K, 'pausedUntil', int(till)) end
return 1
`;

/** A lock is its own key: "<token>|<owner>". Redis may have lost it, so a free one is taken back. */
const LOCK_RENEW = `
local held = redis.call('GET', KEYS[1])
if held and held ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1
`;

const LOCK_RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

/** All workers in one hash, "<seen until>|<json>"; whoever writes or reads removes those that went silent. */
const WORKERS = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local all = redis.call('HGETALL', KEYS[1])
for i = 1, #all, 2 do
  if tonumber(string.match(all[i + 1], '^%d+')) <= now then redis.call('HDEL', KEYS[1], all[i]) end
end
`;
const BEAT = `${WORKERS}
redis.call('HSET', KEYS[1], ARGV[1], string.format('%.0f', now + ARGV[2]) .. '|' .. ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`;
const LIST = `${WORKERS}
return {string.format('%.0f', now), redis.call('HVALS', KEYS[1])}
`;

export interface CoordinationScripts {
  crawlAcquire(key: string, leaseMs: number, token: string, owner: string, limit: number, waiter: string, waiterMs: number): Promise<number[]>;
  crawlRenew(key: string, leaseMs: number, token: string, owner: string): Promise<number>;
  crawlReserve(key: string, leaseMs: number, intervalMs: number): Promise<number[]>;
  crawlPause(key: string, leaseMs: number, ms: number): Promise<number>;
  crawlLockRenew(key: string, value: string, ttlMs: number): Promise<number>;
  crawlLockRelease(key: string, value: string): Promise<number>;
  crawlBeat(key: string, id: string, ttlMs: number, json: string): Promise<number>;
  crawlWorkers(key: string): Promise<[string, string[]]>;
}

/** ioredis sends a script by its hash, and in full when Redis does not know it (any more). */
export function withScripts(redis: Redis): Redis & CoordinationScripts {
  const scripts = {
    crawlAcquire: ACQUIRE, crawlRenew: RENEW, crawlReserve: RESERVE, crawlPause: PAUSE,
    crawlLockRenew: LOCK_RENEW, crawlLockRelease: LOCK_RELEASE, crawlBeat: BEAT, crawlWorkers: LIST,
  };
  for (const [name, lua] of Object.entries(scripts)) redis.defineCommand(name, { numberOfKeys: 1, lua });
  return redis as Redis & CoordinationScripts;
}
