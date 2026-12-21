# Testing the crawler on a Mac

`npm run crawl:local-test` fetches a few approved pages of one retailer with our own crawler, reads them with the
pipelines' existing parsers, and can store the result in a MongoDB on your machine.

- **Nothing is sent without `--live`**, and `--live` works only for pages listed in your approvals file.
- **It takes no setting from `.env`.** Settings come from `.env.local`. A database or Redis on another machine is refused
  unless it is an approved development server (step 4). Production, the Scrape.do token and other paid credentials always are.
- **It never spends Scrape.do credits**, never retries, never uses a proxy and never tries a second provider.

> **The other commands are not protected.** `npm start`, `npm run shopping:bulk`, `npm run grocery:all:push` and the rest
> read `.env`. If that file points at production, they write to production. On a Mac, start them with `npm run local --` only.

## 1. Prerequisites

Run everything in the `peppy-scraper` folder.

```sh
node --version        # 22 or newer
npm ci
```

## 2. Environment

```sh
cp .env.local.example .env.local
```

| Variable | Needed for | Value |
|---|---|---|
| `CRAWL_HTTP_USER_AGENT` | `--live` | Name, version and a way to reach us: `ExampleBot/1.0 (+https://example.com/bot)` |
| `MONGODB_URI` | `--save` | Already set: `mongodb://127.0.0.1:27017/peppy_local`. The name must end in `_local` |
| `CRAWL_DISTRIBUTED_LIMITER_ENABLED` | nothing here | `false`: no Redis. Every `REDIS_…` line is then ignored, see step 4 |

This is all a test needs:

```sh
MONGODB_URI=mongodb://127.0.0.1:27017/peppy_local
CRAWL_DISTRIBUTED_LIMITER_ENABLED=false
CRAWL_HTTP_USER_AGENT=ExampleBot/1.0 (+https://example.com/bot)
CRAWL_BROWSER_MIN_FREE_MB=0
PORT=4100
ENABLE_CRON=false
```

`.env.local` and `config/local-crawl-approvals.json` are ignored by Git.

What each command connects to:

| Command | Shops | MongoDB | Redis |
|---|---|---|---|
| `--list`, `--report`, `--keywords`, dry run (no `--live`) | no | no | no |
| `--saved` | no | reads | no |
| `--html FILE` | no | with `--save` | no |
| `--live` | the approved pages and their robots.txt | with `--save` | only if shared limits are on |

If an approved remote development server is configured (step 4), every command also looks up its name in DNS when it starts.

## 3. MongoDB on your machine (for `--save`)

With Homebrew:

```sh
brew tap mongodb/brew
brew install mongodb-community@7.0
brew services start mongodb-community@7.0      # stop: brew services stop mongodb-community@7.0
```

Or with Docker Desktop running:

```sh
docker run -d --name peppy-mongo-local -p 127.0.0.1:27017:27017 mongo:7      # stop: docker stop peppy-mongo-local
```

## 4. Redis (optional)

One test at a time runs on one machine, so its limits work without Redis. With `CRAWL_DISTRIBUTED_LIMITER_ENABLED=false`
(or without that line) Redis is never contacted: local mode removes all `REDIS_…` settings when it starts, whatever they
say, and prints which ones it ignored. Use Redis only to try the shared limits:

```sh
docker run -d --name peppy-redis-local -p 127.0.0.1:6379:6379 redis:7
```

Then set `CRAWL_DISTRIBUTED_LIMITER_ENABLED=true` and `REDIS_URL=redis://127.0.0.1:6379` in `.env.local`.

**The first page then waits 15 seconds.** With no record of a platform, the limiter cannot tell a first start from a Redis
that lost its data, in which case another process could still be fetching. It therefore waits until any such permission
would have expired: `CRAWL_REDIS_LEASE_TTL_MS`. That is 2 minutes on the servers and must stay so there. Locally the keys
have their own prefix, which no server uses, so 15 seconds are enough.

### Remote development servers

Local is the default. One remote development database and one remote Redis can be used instead, each named exactly:

```sh
MONGODB_URI=mongodb://DEV_USER:DEV_PASSWORD@DEV_HOST:27017/peppy_dev?authSource=peppy_dev&directConnection=true&tls=true
LOCAL_APPROVED_MONGODB_HOST=DEV_HOST
LOCAL_APPROVED_MONGODB_DB=peppy_dev

CRAWL_DISTRIBUTED_LIMITER_ENABLED=true
REDIS_URL=rediss://USER:NEW_PASSWORD@REDIS_HOST:6380
LOCAL_APPROVED_REDIS_HOST=REDIS_HOST
REDIS_TLS_CERT=                                # base64 of its certificate, if self-signed
CRAWL_REDIS_KEY_PREFIX=peppy:crawl:local
```

| Checked | Rule |
|---|---|
| Host | Exactly the approved one, a single host, no wildcard, no `mongodb+srv://` |
| Database | Exactly the approved one; its name must say dev, test, staging or sandbox and nothing like prod or live |
| Production | A server that also holds production is refused, for MongoDB and Redis, also under another name |
| Before any read or write | Host and database of the open connection are compared again, also on this machine. No other database can be opened |
| Redis | TLS with a valid certificate for that host, a password that was never committed, keys under `peppy:crawl:local` |

Production servers are recognized from `.env`, `.env.prod` and `.env.production` here and in the backend folder, when their
database is a production one. These files are read for this comparison only; nothing in them becomes a setting. If none exists,
list the servers in `LOCAL_PRODUCTION_HOSTS`; without any, remote servers are refused.

## 5. Dry run

```sh
npm run -s crawl:local-test -- --list
npm run -s crawl:local-test -- --retailer amazon --provider internal-http --max-requests 3
```

This prints the plan and, under `liveBlockers`, everything that still prevents a live run. `requestsSent` is always 0.

## 6. Approve pages

```sh
cp config/local-crawl-approvals.example.json config/local-crawl-approvals.json
```

One entry per retailer. Fill it in only when you hold a written permission: robots.txt allowing a page is not one.

| Field | Meaning |
|---|---|
| `authorization` | Number or date of the written permission |
| `approvedBy`, `expires` | Who approved the test, and its last day (`YYYY-MM-DD`) |
| `providers` | `internal-http`, `playwright` or both |
| `maxRequests` | Most requests per run |
| `urls` | Exact addresses with their `kind`: `product`, `listing` (shopping, grocery) or `menu` (restaurants) |
| `resourceDomains` | Browser only, optional: other hosts the page needs for scripts and data |

An approval counts for its own retailer and its exact addresses only. What to ask each shop for:

| Retailer | Missing |
|---|---|
| Amazon UAE | Written permission from Amazon for amazon.ae, or its official Creators API (Associates account, qualifying sales) |
| Noon UAE | Written permission from noon, or a product feed through its affiliate programme if noon confirms there is one |
| Carrefour UAE | Written permission from Majid Al Futtaim (Carrefour UAE), or a confirmed product feed |

## 7. Live tests

Everything here is refused until the addresses are in the approvals file. The Amazon address stands for yours.

**One product**

```sh
npm run -s crawl:local-test -- --retailer amazon --provider internal-http --max-requests 2 --url https://www.amazon.ae/dp/ASIN --live --save
```

**One search or listing page**, from the pipeline's own keywords (`config/shopping-catalog*.json`):

```sh
npm run -s crawl:local-test -- --retailer amazon --keywords --match "air fryer"     # shows key and address, sends nothing
npm run -s crawl:local-test -- --retailer amazon --provider internal-http --max-requests 2 --keyword air-fryers --live --save
```

Approve the address it shows with `"kind": "listing"`. Any other listing works with `--url … --kind listing`. Amazon and Noon
listings contain products, which are saved. A Carrefour listing gives addresses only. The addresses found are in the report under
`discovered`. They are not fetched: choose some, approve them, and run them as a batch.

**A small batch**: every approved product of the retailer, or the addresses in a file (one per line, approved too)

```sh
npm run -s crawl:local-test -- --retailer amazon --provider internal-http --max-requests 6 --kind product --live --save
npm run -s crawl:local-test -- --retailer amazon --provider internal-http --max-requests 6 --urls my-urls.txt --live --save
```

**What was saved, and is anything there twice?**

```sh
npm run -s crawl:local-test -- --saved --retailer amazon
```

`noDuplicates` must be `true`. Run the batch again: `saved.inserted` is then 0 and the number of products stays the same.

- `--max-requests` counts robots.txt, redirects and, in a browser, scripts. The most allowed is 10, or 80 with `playwright`.
- At most 5 pages, one after the other, 5 seconds apart (`--delay-ms`, at least 3000).
- A 403, 429, captcha or login page ends the run. That shop is then refused for 24 hours, with every provider.
- `--save` checks the database before the first request. A new product is stored only with a price and an image, as in the
  pipeline; others are reported as `skipped`, and the exit code is 3.

## 8. Choosing the provider

Start with `internal-http`. Use `playwright` only if the report says `"needsBrowser": "likely"` and the approval covers it:

```sh
npx playwright install chromium-headless-shell
npm run -s crawl:local-test -- --retailer jumbo --provider playwright --max-requests 40 --live
```

## 9. Reading the result

The report is printed as JSON and kept in `output/local-crawl/`. Progress goes to stderr.

```sh
npm run -s crawl:local-test -- --report        # latest live result of every retailer, in groups
```

| `outcome` | Meaning |
|---|---|
| `success` | Product with name and price read (or marked unavailable) |
| `links_only` | A listing whose products need their own pages: test a product page too |
| `incomplete` | A product without a price |
| `wrong_page` | The shop delivered another product. Never saved |
| `parser_failed` | The page shows products, our parser found none |
| `empty_result` | No product data on the page. See `needsBrowser` |
| `robots_restricted`, `access_policy` | robots.txt or our own rules exclude the page |
| `forbidden_403`, `rate_limited_429`, `captcha`, `login_required` | The shop refused. The run ended |
| `network_failure`, `http_error` | No answer, or an error page |
| `request_cap`, `cancelled`, `local_problem`, `not_attempted` | Ended on our side |

HTTP 200 alone is never a success. `missingFields` counts products without a field; nothing is filled in. A wrong price
cannot be noticed by a program: compare the first products with the page.

To look at a page again without a request, keep it and read the file. `--save` works here too:

```sh
npm run -s crawl:local-test -- --retailer amazon --provider internal-http --max-requests 3 --live --keep-html
npm run -s crawl:local-test -- --retailer amazon --html output/local-crawl/FILE.html --url https://www.amazon.ae/dp/ASIN --save
```

Saved data: `products_clean` (shopping), `grocery_products` (grocery), `dining_menu_items` and the other `dining_*`
collections (restaurants). `saved.readBack` is the number found again after writing.

## 10. Stopping

Ctrl+C ends the run and still prints the report. A second Ctrl+C quits at once.

## 11. Other programs in local mode

```sh
npm run local -- src/index.ts        # the API, on port 4100
```

It has `.env.local` only and reaches nothing outside your machine except approved development servers, so it cannot scrape. Set `SCRAPER_API_KEY` in
`.env.local` to a value of your own to call its endpoints.

## 12. Common messages

| Message | What to do |
|---|---|
| `MONGODB_URI must be a database on this machine` | A remote address is in `.env.local`. Use the one from the example |
| `… also holds production` | That server is never used. Use a separate development server |
| `… committed to GitHub` | Shared limits are on. Turn them off (`CRAWL_DISTRIBUTED_LIMITER_ENABLED=false`), or change the password on the server |
| `REDIS_URL … ignored` | Nothing to do: Redis is not used |
| `Local mode: database "…" is not approved` | A program asked for another database than the approved one |
| `… has no place in local mode` | Remove that credential from `.env.local` |
| `MONGODB_URI is not set in .env.local` | Step 2 |
| `MongoDB does not answer or refuses the login` | Start it (step 3), or check user and password |
| `… is not approved` / `Not an approved page` | Step 6. The address must be exactly the approved one |
| `Local mode: no connection to HOST` | Working as intended: only approved pages can be reached |
| `… refused us …: no live test there before …` | Wait. Another provider or address would be working around the refusal |
| `another local test is running` | Wait for it, or stop it |

## Not testable here

`letstango` (own Shopify client), `noon-food` (the app's own interface) and `keeta` (no menus on its website).

Tests: `npm run test:local`. With `MONGOD_PATH=/path/to/mongod` and
`REDIS_SERVER_PATH=/path/to/redis-server` they also use a temporary database and Redis.
