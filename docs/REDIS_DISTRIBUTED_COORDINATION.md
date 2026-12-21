# Shared crawl limits through Redis

Several crawler processes on two servers respect one set of limits per platform. **Off by default**: without
`CRAWL_DISTRIBUTED_LIMITER_ENABLED=true` nothing connects to Redis and every process has only its own limits, as before.

This is coordination, not a queue. There is no BullMQ, no job list and no change to how workers get their work.

## What is reused

The backend (`shikhar-peppy-backend/src/config/redis.ts`) already uses Redis as a cache. The scraper is a separate repository and had no
Redis code, so it got the same package (`ioredis` 6), the same variables (`REDIS_URL`, `REDIS_TLS_CERT`, `REDIS_TIMEOUT_MS`) and the same
certificate rule. Only the failure behaviour differs: the backend carries on without its cache, the crawler stops.

```
shopping bulk · worker · API · grocery        every process, both servers
          │
  crawl.router.ts ── acquire slot ──┐         one slot per page: robots.txt, redirects,
          │                         │         retries and the fallback are all inside it
  provider → fallback               │
          │                         ▼
  crawl.limits.ts ── reserve ──► crawl.coordination.ts ──► Redis (crawl.coordination.scripts.ts)
          │                         ▲
      the site         job locks ───┘── heartbeat
```

## Slots: how many pages at once

A page needs a slot of its platform before anything is sent, whichever provider fetches it.

- Taking a slot is one Lua script: remove expired leases, count the rest, add ours if there is room. Redis runs one script at a time, so two processes cannot both take the last slot.
- A slot is a **lease** with a random token, the owner (`server:pid:random`) and an end time by the clock of Redis. It is renewed every third of its time.
- Only the token gives a slot back, so a process can never release somebody else's.
- **Crash**: the lease is not renewed and ends after at most `CRAWL_REDIS_LEASE_TTL_MS`.
- **Lost lease** (Redis unreachable for too long): the page is cancelled shortly *before* Redis would give the slot away.
- **Waiting**: processes queue by ticket, so a busy one cannot starve the others. Inside a process only one request per platform asks Redis, 1 to 4 times a second at most.
- The page timeouts of the providers start after the slot is taken.

## Rate: least time between two requests

A second script reserves the next free moment of the platform and the process waits until then. It is independent of the slots: with 5 slots and an
interval of 5 s, five pages may be in progress, but their requests start 5 s apart.

- Counted: every page request, redirect, retry and robots.txt request of our own client, every page document of our browser, every Scrape.do attempt of the option ladder.
- Not counted: scripts and data a page loads in our browser (they count against the daily budget).
- A request cancelled while waiting leaves its moment unused.
- **Refusals are shared**: after a 403, captcha or 429, all processes using our own client wait for the pause. A platform on Scrape.do is not affected, as before.

The process's own limits (`CRAWL_HTTP_CONCURRENCY`, `CRAWL_HTTP_MIN_INTERVAL_MS`, daily budget, …) still apply. The stricter one wins.

## Job locks: no duplicate runs

The lock files of the jobs only work on one server. With the shared limits on, these also hold across servers:

| Job | Scope | If taken |
|---|---|---|
| `shopping-bulk` | each platform of the run, all or none; with `--shard` each platform's part, so shards run side by side | exits with code 2, as with its lock file |
| `grocery` | platform | that platform is skipped |
| `nightly-pipeline` | one for all | not started |

- Different platforms and jobs never wait for each other. **Single pages, such as a live price check, need no lock**, only a slot.
- Locks are renewed every third of `CRAWL_REDIS_LOCK_TTL_MS` and released only with their own token.
- A job whose lock is lost gets its normal stop signal and ends after the pages in progress.
- Unchanged: the shopping worker and dining already lock through MongoDB. The demo pipeline and `grocery.cli` have no shared lock.
- A manual bulk run is refused while the other server runs the same platform.

## Workers

Every process reports every `CRAWL_REDIS_HEARTBEAT_MS` and disappears from the list after three missed reports, or at once when it stops normally.

```
$ npm run -s crawl:workers          # add -- --json for JSON; needs npm run build
2 worker(s)
  shopping-bulk  server scraper-1  pid 4121  working  2 active  last heartbeat 2026-12-21T12:00:03.120Z  (scraper-1:4121:9f2c11ab)
      amazon: 2 via scrape-do
      locks: shopping-bulk:amazon
  api  server scraper-2  pid 977  idle  0 active  last heartbeat 2026-12-21T12:00:05.482Z  (scraper-2:977:03bd7e10)

Platforms (slots in use / limit in this .env)
  amazon: 2/2  1 process(es) waiting
```

It is information only. A missing worker does not mean that its request was not sent, so nothing is repeated because of it.
Program arguments and settings are never reported.

## Keys

| Key (after the prefix `peppy:crawl:`) | Type | Expires |
|---|---|---|
| `platform:<platform>` | hash: leases `l:*`, waiting processes `w:*`, `next`, `pausedUntil`, `resumeAt`, `seq`, `v` | 8 days after the last use |
| `lock:<job>:<scope>` | string `token|owner` | lock TTL |
| `workers` | hash, one field per process | 3 heartbeats |

At most one key per platform, so the number of keys does not grow. The backend's keys start with `peppy:<database>:` and do not collide.

**Why one key per platform.** The project's Redis is a cache that may drop old keys when it is full, and a restart may empty it. If only the leases
vanished, too many requests would start unnoticed. Here everything about a platform vanishes together, including the marker `v`. A missing marker is
noticed: no new slot is given out for one lease TTL, so every earlier request has ended or renewed its lease by then.

**First use:** the same happens the first time a platform is used, or after 8 days without use. The first page then waits one lease TTL (2 minutes by default).

## Scripts

`crawl.coordination.scripts.ts`: `crawlAcquire`, `crawlRenew`, `crawlReserve`, `crawlPause`, `crawlLockRenew`, `crawlLockRelease`, `crawlBeat`, `crawlWorkers`. Each uses one key and
the clock of Redis, so clock differences between the servers do not matter. Taking a lock is a single `SET … NX PX`, giving back a slot a single `HDEL` of its token.
ioredis reloads the scripts by itself after a restart of Redis.

## When Redis fails

| Situation | What happens |
|---|---|
| Short interruption | Requests wait up to 30 s (or the acquire timeout, if shorter) |
| Longer | Every page fails with `CoordinationError: Redis cannot be used (<reason>)…`. Nothing is sent and there is no fallback. The pipelines see a paused platform, so products are not marked as gone |
| Pages in progress | Finish if they end before their lease does, otherwise they are cancelled |
| Jobs | Not started. Running ones stop after their lock TTL |
| Redis is back | The process reconnects by itself, at most 10 s apart, and continues |
| All slots busy for the acquire timeout | That page fails (`reason: busy`), the platform is not paused |
| Wrong settings | The program does not start and says which variable is wrong |

The API and all functions that fetch no pages keep working. It never falls back to the limits of the process alone.

Log lines: `[crawl] coordination=failing reason="ECONNREFUSED" …`, `coordination=restored after=42s`, `coordination=lease_lost platform=…`, `coordination=starting wait=120s`,
`coordination=locked job=… scope=… owner=…`. Addresses are logged without user and password.

## Settings

| Variable | Default | Range | |
|---|---|---|---|
| `CRAWL_DISTRIBUTED_LIMITER_ENABLED` | false | true, false | main switch |
| `REDIS_URL` | none, required | `redis://`, `rediss://` | URL-encode special characters |
| `REDIS_TLS_CERT` | none | base64 of a PEM file | only for a self-signed certificate |
| `REDIS_TIMEOUT_MS` | 2000 | 50-10000 | per command; at most a sixth of both TTLs |
| `CRAWL_GLOBAL_CONCURRENCY` | 2 | 1-500 | per platform, e.g. `2,amazon:1,noon:4` |
| `CRAWL_GLOBAL_MIN_INTERVAL_MS` | see below | 0-600000 | per platform, e.g. `amazon:5000` |
| `CRAWL_REDIS_LEASE_TTL_MS` | 120000 | 15000-600000 | a crashed process blocks its slots this long |
| `CRAWL_REDIS_LOCK_TTL_MS` | 120000 | 15000-3600000 | the same for job locks |
| `CRAWL_REDIS_ACQUIRE_TIMEOUT_MS` | 120000 | 1000-3600000 | longest wait for a slot once next in line in its process |
| `CRAWL_REDIS_HEARTBEAT_MS` | 10000 | 1000-300000 | |
| `CRAWL_REDIS_KEY_PREFIX` | peppy:crawl | letters, digits, `: . _ -` | |
| `CRAWL_SERVER_ID` | host name | the same | name in the worker list |

- `CRAWL_GLOBAL_MIN_INTERVAL_MS` defaults to `CRAWL_HTTP_MIN_INTERVAL_MS` for platforms on our own client or browser, and to 0 for platforms on Scrape.do.
- Per-platform values use the project's `value,platform:value` form. `CRAWL_GLOBAL_CONCURRENCY_AMAZON` and the like are refused with a hint.
- The acquire timeout must be longer than a normal page takes. With slow Scrape.do pages and few slots, a short one fails pages for no reason.

> **Switching it on also limits Scrape.do.** With the default of 2, a bulk run that fetches 12 Amazon pages at once today drops to 2.
> Set `CRAWL_GLOBAL_CONCURRENCY` for every platform first, starting from today's real concurrency of all processes together.

## Example: two processes, one limit

```
# the same on both servers
CRAWL_DISTRIBUTED_LIMITER_ENABLED=true
REDIS_URL=rediss://user:password@redis.example.com:6379
CRAWL_GLOBAL_CONCURRENCY=2
CRAWL_GLOBAL_MIN_INTERVAL_MS=amazon:5000
```

| Time | Server 1 | Server 2 | Amazon slots |
|---|---|---|---|
| 0 s | takes a slot, sends | takes a slot, reserves 5 s | 2/2 |
| 0 s | second page: waits (ticket 1) | second page: waits (ticket 2) | 2/2 |
| 3 s | first page done; second page gets the slot, reserves 10 s | | 2/2 |
| 5 s | | sends | 2/2 |
| 6 s | killed | | 2/2 |
| 7 s | | first page done; second page gets the slot, reserves 15 s | 2/2 |
| ≤ 123 s | | | the slot of server 1 is free again |

`test/shared/redis/integration.test.ts` runs this with three real processes against a local server that counts requests.

## Local development and tests

Use a Redis on your own computer, never the project's:

```
redis-server --port 6379 --save '' --appendonly no
REDIS_URL=redis://127.0.0.1:6379
```

`npm run test:redis` starts and ends its own Redis on 127.0.0.1. It needs `redis-server` in the PATH or `REDIS_SERVER_PATH=/path/to/redis-server`, and takes about a minute. Run the suites one after the other.
The test guard blanks `REDIS_URL`, so tests cannot reach a configured Redis.

## Two servers: before switching it on

1. **Decide which Redis.** The backend's works technically. A small one of its own is better: a full or restarted cache then does not pause the crawler, and crawler problems do not reach the backend.
2. Redis 6 or later (tested with 7.4). Not a cluster with replicas that take over automatically: a failover can lose the last writes, and with them a lease.
3. Both servers must reach it, by a private network or TLS with a password. Allow only their addresses.
4. If Redis users have limited rights: keys `peppy:crawl:*`, commands `PING INFO TIME EVAL EVALSHA GET SET HGET HSET HDEL HEXISTS HINCRBY HGETALL HVALS DEL PEXPIRE`.
5. **The same limits and prefix on both servers.** Each process applies its own `CRAWL_GLOBAL_*` to the common count.
6. **Switch on every process together.** A process without the switch is not counted.
7. Development against the same Redis: with the same prefix it shares the limits (right for the sites) and also the job locks. Use another prefix to separate them.
8. Start one server, check `npm run crawl:workers`, then the second.

## Recovery

| Problem | What to do |
|---|---|
| Everything reports `Redis cannot be used` | Read the reason: `ECONNREFUSED`/`ETIMEDOUT` network or Redis down, `WRONGPASS`/`NOAUTH` password, `NOPERM` rights, `OOM` memory full. Once fixed, the processes continue without a restart |
| Redis stays down and crawling must go on | Stop all crawler processes but one, set `CRAWL_DISTRIBUTED_LIMITER_ENABLED=false` for it and start it. Several processes without the switch exceed the limits |
| A job says `locked`, but nothing runs | The owner is in the log line. Its lock ends by itself within the lock TTL. Do not delete the key while that process lives |
| Slots stay in use | `npm run crawl:workers`: owners not in the worker list have crashed; their slots free themselves |
| Redis was emptied or restarted | Nothing. Slots resume after one lease TTL |

Never delete single `l:*` fields: the page using it is cancelled and another starts.

## Known limitations

- Never run against the project's real Redis, between the two servers, or over TLS.
- **Not covered**: dining, product images, Bright Data and the Amazon trial (which refuses to run live while this is on). They do not go through the crawl router.
- `CRAWL_HTTP_DAILY_BUDGET`, the breaker and the robots.txt cache still count per process.
- Distances are exact in Redis. At the site they vary by the network delay between Redis and each server.
- A request already waiting for its moment when another process is refused is still sent: at most one per slot.
- After a loss of data in Redis, a job lock is unprotected until its owner renews it (a third of the lock TTL). If another process takes it first, the earlier job stops.
- A process that is frozen (not crashed) for longer than the lease cannot stop its page in time.
- Platforms without a profile share the limits of `default`.
- Live price checks and bulk runs share the slots without priority.
