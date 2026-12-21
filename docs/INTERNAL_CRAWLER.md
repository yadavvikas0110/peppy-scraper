# Internal crawler

Replaces Scrape.do step by step. Each platform has a provider and an optional fallback; with nothing configured, every
platform uses Scrape.do exactly as before.

```
shopping bulk, worker, API          grocery (all platforms)
            └──────────────┬──────────────┘
        services/scrapedo-transport.ts, grocery/listing-grocery.collector.ts
                           │  sharedPageFetcher().fetch(url, { kind, isUsable })
        shared/crawl/page-fetcher.ts        errors → the classes pipelines already handle
                           │
        shared/crawl/crawl.router.ts        provider → fallback, breaker, metrics
        ┌──────────────────┼───────────────────────┐
 internal-http.provider.ts │                scrapedo.provider.ts
   crawl.limits.ts   playwright.provider.ts   shared/scrapedo/* (option ladder, breaker,
   crawl.proxy.ts      browser.pool.ts        credit usage, shared budget: unchanged)
```

`playwright` is for pages that need JavaScript. It is off by default and follows every rule below: [PLAYWRIGHT_PROVIDER.md](PLAYWRIGHT_PROVIDER.md).

To test a retailer on a Mac, cut off from production: [LOCAL_CRAWLER_SETUP.md](LOCAL_CRAWLER_SETUP.md).

Not routed yet: dining (`ScrapeDoClient` directly), product images (`services/scrapedo-images.ts`), benchmarks, and the
Scrape.do account check (`dining/bulk/bulk.credits.ts`).

## Switching a platform

Set on one server and restart its processes: `CRAWL_PROVIDER=amazon:internal-http`. To go back, remove it. All settings are
in `.env.example`; keys are the profile names in `shared/scrapedo/scrapedo.profiles.ts` plus `carrefour-now` and `default`.

`SCRAPE_DO_TOKEN` must stay set, also for a switched platform: without it the pipelines choose Bright Data before they get here.

## Rules

A fallback bridges an outage. It is never a way around a refusal, a rate limit or our own rules (`canFallBack` in `crawl.errors.ts`;
tested per category in `test/shared/crawl/fallback.test.ts`).

| Our client meets | Retried | Fallback | Platform |
|---|---|---|---|
| 403, captcha, challenge page (any status) | no | no | pauses at once, `CRAWL_REFUSAL_PAUSE_MS` (1 h) |
| 429 | no | no | pauses for `Retry-After` (up to 24 h), else `CRAWL_BREAKER_COOLDOWN_MS` |
| 401 or a login page | no | no | pauses after `CRAWL_BREAKER_FAILURES` in a row |
| 5xx, 408, timeout | yes, `CRAWL_HTTP_MAX_RETRIES` | yes | rests after `CRAWL_BREAKER_FAILURES` in a row; the fallback serves meanwhile |
| 5xx with `Retry-After` | yes, after waiting; not if over 30 s | no | pauses for `Retry-After` |
| DNS, connection or proxy failure | yes | yes | as 5xx |
| Bad certificate, refused proxy login | no | no | rests after repeated failures |
| Shared limits: Redis cannot be used, or no slot became free | no | no | none |
| Our own browser: crash, no memory, no free place | crash only | no | rests after repeated failures |
| 404, 410 | no | no | none |
| Other 4xx, page without the expected data | no | no | rests after repeated failures |
| Switched off, domain, path, robots.txt | no | no | none |
| Budget used up, settings mistake, cancelled | no | no | none |

- If any failure in the row before a pause was not an outage, the fallback does not serve during that pause.
- After a pause a single request tests the site; the others keep waiting.
- Requests already queued when the site refuses one are not sent.
- **Scrape.do as the fallback** stops at the first 401, 403, 429, captcha or login page instead of going on to residential IPs, and that refusal pauses the
  platform for both providers. It follows redirects itself, so its final address is checked afterwards.
- **Scrape.do as the main provider** (production today) still moves on to other IP addresses after a 403, 429 or anti-bot page. That is unchanged and a
  decision for the client: see "Open points".
- A platform that refuses us delivers no pages until the pause ends or `CRAWL_PROVIDER` is changed. The pipelines see a pause, so products are not marked as gone.
- A POST is sent once unless marked `idempotent`, and only then has a fallback.
- Every redirect hop is checked, spaced and counted like a request of its own (at most 5).
- Providers run one after the other and the caller gets one result, so a fallback cannot cause a second write.
- Limits count per process unless they are shared ("Limits across servers"). The shopping worker's `SHOPPING_DAILY_REQUEST_BUDGET` also counts our client's requests.
- With a proxy required but unavailable, the request fails; it is never sent directly.

## Access policy

Applied by our own client before every request (`crawl.policy.ts`):

1. `CRAWL_ENABLED`: `amazon:false` stops the platform for every provider, Scrape.do included.
2. `CRAWL_ALLOWED_DOMAINS`, `CRAWL_ALLOWED_PATHS`: the platform's own domain by default. Platform `default` has none.
3. `CRAWL_ROBOTS`: `required` by default. The file is kept for 24 h; an unreadable one is asked for again after 5 minutes.

| robots.txt answer | `required` | `optional` |
|---|---|---|
| 200 with rules | obeyed | obeyed |
| 404, 410, empty | no rules | no rules |
| 401, 403, 429, captcha | nothing is fetched | nothing is fetched |
| 5xx, timeout, HTML page, other domain, over 512 KB | nothing is fetched | continues |

An unreadable file or a switched-off platform reaches the pipelines as a pause, so products are not marked as gone. Passing
the policy is not permission: it does not replace the site's terms or an agreement. `Crawl-delay` is not read; set
`CRAWL_HTTP_MIN_INTERVAL_MS`. Pages of platforms that are still on Scrape.do are not checked against robots.txt.

## Statistics

`shopping_bulk_daily` rows (per platform, and `_all`) can hold `fetch.internal-http` and `fetch.scrape-do` with the same
fields: `ok`, `failed` (pages); `requests`, `retries`, `http403`, `http429`, `timeouts` (requests, also those a retry made good);
`fallbacks`, `credits`, `budgetUsed` (our client's requests, robots.txt included), `errors.*`, `timed`, `totalMs`, `latency.*`.
`GET /api/shopping/daily-stats` and `npm run shopping:stats -- --daily 7` add `pages`, `avgMs` and `p95Ms`. The p95 is the upper
bound of a time range, because only counts can be added across runs. Older fields are unchanged; `credits` and `pages` at the top
of a row still count Scrape.do only. Grocery and dining have no daily statistics and only log.

## Logs

One line per page through our client, and per fallback:

`[crawl] platform=amazon provider=internal-http host=www.amazon.ae result=fail status=403 ms=412 retries=0 error=blocked budget=17/500`

`sharedCrawl().usage()` returns totals per platform and provider since the process started.

## Limits across servers

By default every limit of our client (concurrency, interval, daily budget, breaker, Retry-After, robots cache) counts **per process**. Shopping, grocery
and the worker are separate processes, so N processes on M servers can send N × M times the configured rate.

With `CRAWL_DISTRIBUTED_LIMITER_ENABLED=true`, pages at once, the interval, refusal pauses and job locks are shared through Redis, for all
providers: [REDIS_DISTRIBUTED_COORDINATION.md](REDIS_DISTRIBUTED_COORDINATION.md). The daily budget, breaker and robots cache stay per process, and
a restart resets the budget. While it is off, let one process on one server use `internal-http` for a platform.

## Amazon trial

`npm run crawl:trial` fetches a short, explicit list of pages through our client, Scrape.do or both, and compares what the
production parsers read. It writes nothing but its JSON report. Without `--live` it only checks and prints its plan.

```
npm run -s crawl:trial -- --retailer amazon --provider both --max-requests 41 --urls pages.txt
npm run -s crawl:trial -- --retailer amazon --provider both --max-requests 41 --urls pages.txt --live --authorization "REFERENCE"
```

| Option | Default | Range |
|---|---|---|
| `--max-requests` | required | 1-45; robots.txt, redirects and both providers count |
| `--url`, `--urls FILE` | required | up to 20 `/dp/ASIN` and `/s?k=` pages of www.amazon.ae |
| `--concurrency` | 1 | 1-3 |
| `--delay-ms` | 5000 | from 1000; between any two requests of the run |

Conditions for a live run, abort rules, the report and recovery: [AMAZON_PILOT_RUNBOOK.md](AMAZON_PILOT_RUNBOOK.md).

## Open points

| Gap | Before the pilot? | Why, and when |
|---|---|---|
| Two servers with the same hostname passed the trial's server check | **Fixed** | The machine id must match too |
| Production requests through Scrape.do are not checked against robots.txt | No | The trial checks both providers, and so does the fallback. Checking production could stop pages that are collected today, so the client decides first |
| Scrape.do's option ladder goes on after a 403, 429 or anti-bot page in production | No | The trial does not use the ladder. Conflicts with the fallback rule above; the client decides together with the previous point |
| Running pipelines do not cancel open requests when stopped | No | The trial does. In the pipelines a stop takes effect after the open pages, at most one ladder per slot. Before Amazon is switched in production |
| Without `CRAWL_HTTP_USER_AGENT`, our client sends a browser's user agent | No | The trial refuses to run without an honest one. **Before** `internal-http` is switched on anywhere |
| Limits are shared only when switched on, and never tried between the two servers | No | The trial is one process on one server, guarded by a lock. **Before** more than one process uses `internal-http` for a platform |
| Grocery and dining have no daily statistics | No | The pilot covers Amazon shopping and has its own report. Before a grocery platform is switched; dining is not routed yet |

## Adding a provider or proxy pool

A provider implements `CrawlProvider` and is registered in `createCrawlEnvironment` and in `AVAILABLE` (crawl.config.ts).
A rotating proxy pool implements `ProxySource`: it gets the platform and any session or country wish, and is told the
outcome of each request.
