# Playwright provider

Fetches pages that only show their content after running JavaScript, with a headless Chromium on our own server. It is one of
three providers behind the same interface ([INTERNAL_CRAWLER.md](INTERNAL_CRAWLER.md)): `internal-http`, `playwright`, `scrape-do`.

**It is off, and no platform uses it.** Use it only for a site that permits this access and does not deliver its data in the
plain page or an approved API: a browser page costs several requests and several hundred MB, a plain request neither.

It is not a way past a refusal. It does not solve captchas, log in, click, hide that it is automated or change its identity.

## Architecture

```
crawl.router.ts                    provider → fallback, breaker, pauses, metrics
   └─ playwright.provider.ts       one page: checks, waiting, refusals, HTML
        ├─ browser.pool.ts         Chromium processes, contexts, pages, memory
        ├─ internal-http.provider  authorize(): domains, paths, robots.txt, budget, spacing
        └─ http.transport.ts       the only way to the network (undici, proxy)
```

Chromium itself has no network: it starts with `--host-resolver-rules=MAP * ~NOTFOUND`. Every request of a page is intercepted,
checked, sent by the same HTTP client as `internal-http`, and its answer handed back to the page. So both providers share one
set of rules, limits and proxy settings, and anything that escapes interception (WebSocket, WebRTC, preconnect) fails instead of leaving the server.

One page:

1. Wait for a browser place, then for the platform's limits. The page timeout does not run during these waits.
2. Check and fetch the document. A redirect is not followed by Chromium: its target is checked and opened as a new document (at most 6 per fetch).
3. A refusal ends the fetch here, before any script of the page runs.
4. Scripts, stylesheets and data requests are checked and fetched. Everything else is dropped.
5. Wait for `CRAWL_BROWSER_WAIT_UNTIL` and, if set, the selector.
6. Read the HTML, check it for a refusal again, and return it with the document's status and headers.

## Resource lifecycle

| | Created | Closed |
|---|---|---|
| Browser | when a page needs one and none has room | after 60 s without work; after 100 pages; over its memory limit; when it stops responding; on shutdown |
| Context (cookies, cache) | per platform, when it has pages | with its last page, so no cookies are kept. Never shared between platforms |
| Page | per fetch | always, after success, failure, timeout or cancellation |

- A browser due for replacement takes no new pages and closes after its last one. At 1.5 times its memory limit it is ended at once.
- Cleanup is bounded: what does not close within 5 s is killed by its own process id.
- Waiting pages queue in order. After `CRAWL_BROWSER_QUEUE_MS` they fail as `unavailable`.
- **Shutdown** (`closeSharedCrawl()`, called by the API server and the shopping worker): refuses waiting pages, gives open ones 10 s, then ends them.
  Other programs, such as the shopping bulk run, end the browser when their process exits.

## Environment variables

Switching it on takes three settings: `CRAWL_BROWSER_ENABLED=true`, an honest `CRAWL_HTTP_USER_AGENT`, and a platform in `CRAWL_PROVIDER`.
Without the first two, a platform set to `playwright` stops the program at start with a message.

Per process:

| Variable | Default | Range | Meaning |
|---|---|---|---|
| `CRAWL_BROWSER_ENABLED` | off | | main switch |
| `CRAWL_BROWSER_MAX_BROWSERS` | 1 | 1-4 | Chromium instances |
| `CRAWL_BROWSER_MAX_CONTEXTS` | 2 | 1-10 | contexts per browser |
| `CRAWL_BROWSER_MAX_PAGES` | 1 | 1-5 | pages per context |
| `CRAWL_BROWSER_MAX_NAVIGATIONS` | 2 | 1-20 | pages at once, all browsers and platforms |
| `CRAWL_BROWSER_IDLE_MS` | 60000 | | close an unused browser after |
| `CRAWL_BROWSER_MAX_USES` | 100 | | replace a browser after so many pages |
| `CRAWL_BROWSER_MAX_MEMORY_MB` | 1000 | 300-16000 | replace a browser above this |
| `CRAWL_BROWSER_MIN_FREE_MB` | 1024 | 0 = off | start nothing with less free server memory |
| `CRAWL_BROWSER_QUEUE_MS` | 120000 | | longest wait for a place |
| `CRAWL_BROWSER_SANDBOX` | true | | Chromium's sandbox; keep it on |
| `CRAWL_BROWSER_PATH` | Playwright's own | | another Chromium |

Per platform (one value, `platform:value` pairs, or both: `1,noon:2`):

| Variable | Default | Range | Meaning |
|---|---|---|---|
| `CRAWL_BROWSER_CONCURRENCY` | 1 | 1-10 | pages at once |
| `CRAWL_BROWSER_TIMEOUT_MS` | 45000 | 3000-180000 | one attempt, without waiting for our own limits |
| `CRAWL_BROWSER_MAX_RETRIES` | 1 | 0-3 | temporary failures only |
| `CRAWL_BROWSER_WAIT_UNTIL` | load | domcontentloaded, load, networkidle | when a page counts as loaded |
| `CRAWL_BROWSER_WAIT_SELECTOR` | none | no commas | also wait for this element |
| `CRAWL_BROWSER_RESOURCE_DOMAINS` | none | list with `\|` | other hosts whose scripts and data the page needs |
| `CRAWL_BROWSER_MAX_REQUESTS_PER_PAGE` | 60 | 1-500 | requests per fetch |

`CRAWL_HTTP_*`, `CRAWL_ALLOWED_*`, `CRAWL_ROBOTS*`, `CRAWL_BREAKER_*` and `CRAWL_PROXY_*` apply as for `internal-http`.

## Configuration examples

The addresses are placeholders. Do not set any of this for a retailer before its access is approved.

```
# One platform in the browser, no fallback
CRAWL_BROWSER_ENABLED=true
CRAWL_HTTP_USER_AGENT=ExampleBot/1.0 (+https://example.com/bot)
CRAWL_PROVIDER=noon:playwright
CRAWL_FALLBACK=noon:none
CRAWL_HTTP_DAILY_BUDGET=noon:2000
CRAWL_BROWSER_WAIT_SELECTOR=noon:h1

# Scripts come from another host
CRAWL_BROWSER_RESOURCE_DOMAINS=noon:static.example.com

# Plain requests first, the browser after an outage
CRAWL_PROVIDER=noon:internal-http
CRAWL_FALLBACK=noon:playwright
```

**Without `CRAWL_FALLBACK`, a platform on `playwright` falls back to Scrape.do** (paid) after an outage. `scrapedo` is accepted for `scrape-do`.
To go back, remove the platform from `CRAWL_PROVIDER` and restart.

**Proxy.** The settings of `internal-http` apply unchanged: one fixed http, https or socks5 endpoint per process, only for the platforms in
`CRAWL_PROXY_PLATFORMS`. Chromium never sees the address or password. There is no rotation. If a required proxy is missing, the request fails and is not sent directly.

## Rules for a page

| | |
|---|---|
| Page address, every redirect, script-made navigation | allowed domain and path, robots.txt, budget, spacing |
| Script, stylesheet, data request | allowed domain (with robots.txt) or resource domain; counts against the page's and the day's budget |
| Images, fonts, media, frames, beacons | not fetched |
| Popups, downloads, service workers, form submissions | refused |
| Login pages | not opened, unless the requested address is one itself, and then nothing is entered |
| Private data | cookies live only as long as the context |

## Failure handling

| What happens | Category | Retried | Fallback |
|---|---|---|---|
| 403, captcha or challenge, also one drawn by a script | `blocked` | no | **no**, platform pauses |
| 429, also for a data request on the platform's own domain | `rate_limited` | no | **no**, platform pauses |
| 401, login page | `auth` | no | **no** |
| Data request got 403 and the page then stayed incomplete | `blocked` | no | **no**, platform pauses |
| Domain, path, robots.txt, form submission | `disallowed` | no | **no** |
| 5xx, timeout, connection or proxy failure | `server_error`, `timeout`, `network`, `proxy` | yes | yes |
| Browser crash, no memory, no free place, browser missing | `unavailable` | crash: yes | **no**, see below |
| Page without the expected data | `unusable` | no | **no** |

`unavailable` is our own trouble, not an outage of the site: falling back would hide a broken server behind paid requests. The pipelines see it
as a pause, so products are not marked as gone. A crash ends the pages of that browser only; the next page starts a new one.

An `unusable` message says how many requests were not sent. If a page needs another host, that host is missing in `CRAWL_BROWSER_RESOURCE_DOMAINS`.

## Monitoring

```
[crawl] platform=noon provider=playwright host=www.noon.com result=ok status=200 ms=1840 retries=0 budget=14/2000
[crawl] browser=1 event=closed reason=idle pages=37 rssMb=212
```

Browser events: `launched`, `closed`, `crashed`, `over_memory`, `unresponsive`. Watch for:

| Sign | Likely cause |
|---|---|
| repeated `crashed` | too little server memory, or a missing system library |
| repeated `over_memory` | heavy pages: fewer pages at once, or a higher limit if the server has room |
| `error=unavailable` | the browser cannot start, or the queue is too long |
| `error=blocked` | the site refuses. Stop and clarify access; do not raise limits |

`sharedCrawl().browsers()` returns the open browsers, contexts and pages, the waiting pages, launches, crashes, and current and peak memory.
`fetch.playwright` in `shopping_bulk_daily` has the same fields as the other providers.

## Server requirements

Measured on a Mac (Apple's memory accounting, headless shell of Playwright 1.64), as the sum of all its processes; shared memory is counted more than once:

| | Memory |
|---|---|
| Browser without a page | about 190 MB |
| 1 heavy page (4,000 product tiles) | about 435 MB |
| 2 heavy pages | about 680 MB |
| 4 heavy pages | about 1,150 MB |
| Our Node process, additionally | 40 MB or less |

Real shop pages can need more, and Linux figures will differ: measure on the server.

- **Memory**: plan 1.5 GB for one browser with the default limits, on top of everything else that runs there, and keep `CRAWL_BROWSER_MIN_FREE_MB` on.
  A 1 GB server is too small. Do not run it beside the API on a server with less than 4 GB.
- **CPU**: one page at a time per core as a starting point. This is an estimate, not a measurement.
- **Disk**: about 210 MB for the headless shell, plus system libraries.
- Limits count **per process**. Three processes may start three times the configured browsers.

## Deployment requirements

Nothing here has been done on any server.

1. Install the browser as the user that runs the scraper, again after every Playwright update:
   `npx playwright install --with-deps chromium-headless-shell` (the libraries need root).
   Use this build, not a full Chrome: a full Chrome keeps running if our process is killed with SIGKILL, the headless shell ends with it.
2. Do not run as root. The sandbox needs unprivileged user namespaces, which Ubuntu 23.10 and later restrict through AppArmor. Allow them for this
   browser; do not switch the sandbox off.
3. **PM2**: set `treekill: false`. By default PM2 sends its stop signal to child processes too, so Chromium would die while pages are being finished.
   `max_memory_restart` does not count Chromium; use the browser limits.
4. **systemd**: set `KillMode=mixed` for the same reason. `MemoryMax` does count Chromium.
5. Allow at least 20 s to stop. The shopping configurations allow 120 s and more; PM2's default for the API is 1.6 s.
6. In a container: an init process (`--init`) and enough memory. The memory check respects the container's limit.

The files in `deploy/` are unchanged. Points 3 and 4 must be made there before the first use.

## Tests

`npm run test:browser` runs a real Chromium against local servers. It uses Playwright's own browser, else an installed Chrome. Run it by itself.

## Known limitations

- Never tried on a real site, on Linux, or with the client's proxy. https and socks5 proxies are untested with the browser.
- The site sees Node's TLS and HTTP signature with our user agent, not a browser's. This is intended; a site that insists on a browser will refuse us, and that refusal stands.
- No images, frames, media, WebSockets or service workers. A page that needs them for its data stays incomplete.
- Nothing is clicked or scrolled, so content behind "load more" is not reached.
- robots.txt is not read for `CRAWL_BROWSER_RESOURCE_DOMAINS`; whoever lists a host there decides that.
- `CRAWL_HTTP_MIN_INTERVAL_MS` spaces documents. The scripts and data of one page follow each other without that pause, at most 6 at once.
- The shopping worker's `SHOPPING_DAILY_REQUEST_BUDGET` counts documents only. `CRAWL_HTTP_DAILY_BUDGET` counts every request.
- GET only. A POST through this provider is refused.
- `CRAWL_BROWSER_WAIT_SELECTOR` cannot contain a comma.
- macOS reports little free memory. Set `CRAWL_BROWSER_MIN_FREE_MB=0` for local work.
- Browser limits (browsers, pages, memory) count per process. Pages at once per platform can be shared: [REDIS_DISTRIBUTED_COORDINATION.md](REDIS_DISTRIBUTED_COORDINATION.md).
- The older local browser in `src/custom/core/browser.ts` and the Bright Data browser are separate and unchanged; their pages do not count against these limits.
