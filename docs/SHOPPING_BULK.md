# Shopping bulk pipeline (Scrape.do)

Scrapes many categories across the Priority-1 shopping platforms **in parallel**, merges the same
product across platforms, uploads every image to our S3/CDN, and writes `products_clean`, so the
storefront can show a price comparison.

| Platform | Key | Status |
|---|---|---|
| Amazon UAE | `amazon` | parser existed; Scrape.do profile measured 17 Nov 2026 |
| Noon | `noon` | parser existed; supported only through Scrape.do (Bright Data refuses it) |
| Carrefour UAE | `carrefour` | parser existed; Scrape.do profile measured |
| Jumbo | `jumbo` | parser existed; Scrape.do profile measured |
| Ounass | `ounass` | **new** (`src/parsers/ounass.parser.ts`), Scrape.do only |
| Centrepoint | `centrepoint` | **new** (`src/parsers/landmark.parser.ts`), Scrape.do only |
| Home Centre | `homecentre` | **new** (same Landmark parser), Scrape.do only |

Parsers for the new sites were written against live pages (Nov 2026); trimmed copies are the test
fixtures in `test/ecommerce/fixtures/`. Their Scrape.do option ladders are **not measured yet**
(see "Before the first run").

## How it works

```
config/shopping-catalog.json  (category → platforms, our taxonomy, count)
   │
   ├─ category jobs, N at a time (--category-concurrency, default 2)
   │     └─ scrapeBulk: one lane per platform, in parallel; --product-concurrency pages at once per lane
   │           category page when the platform has one for categoryKey (src/config/sites.ts), else search
   │           → bundler merges platforms in memory: same barcode, or guarded title match
   ├─ S3: every gallery + offer image re-hosted (content-hashed keys, products/images/); a failed
   │      upload drops that image — retailer URLs are never stored. No image → the offer can still join
   │      an existing product, but never creates one. CDNs that refuse direct downloads (Carrefour's
   │      cdn.mafrservices.com; SCRAPE_DO_IMAGE_HOSTS) are downloaded through Scrape.do (~1 credit/image)
   └─ one writer at a time: pushToDatabase merges into the stored document of
         1. the same listing (ASIN / SKU / product id / canonical URL)
         2. the same barcode (GTIN/EAN — Ounass, Centrepoint, Home Centre and JSON-LD pages state it)
         3. the same grocery key (groceries only)        4. the same name
         5. the same product on another platform: shared "brand|model" key AND similar title AND no
            role/type/brand/variant/colour conflict AND prices within 2× AND no offer from that retailer yet
      then asks the backend to map categories (ingestMappingStatus: pending → mapped)
```

Total parallelism is still capped by `SCRAPE_DO_CONCURRENCY` (shared limiter for the whole process), or, when `SCRAPE_DO_TOTAL_CONCURRENCY` is set, by this process's share of that account-wide budget:
set it to the plan's concurrent-request limit.

Wrong merges are worse than missed ones (a customer sent to a different product at the "best"
price), so products with no known brand or no model number (furniture, most fashion) merge across
platforms only by barcode or identical name.

## Before the first run

1. **Scrape.do token**: the token in `.env` was rejected on 25 Nov 2026 (401 inactive). Renew it; the CLI
   checks the account and refuses to start without credits.
2. **Switch the platforms to Scrape.do** in `.env`:
   `SCRAPE_DO_SITES=amazon,noon,carrefour,jumbo,ounass,centrepoint,homecentre,talabat,deliveroo,noon-minutes`
   `npm run shopping:bulk:list` shows each platform's transport; anything not on Scrape.do is flagged.
3. **Measure the new sites** (a few credits): `node --env-file=.env -r ts-node/register src/benchmarks/scrapedo-probe.ts --only ounass,centrepoint,homecentre`
   after adding them to its target list, then drop ladder rungs in `scrapedo.profiles.ts` that never win.
4. **Backfill match keys** on products stored before this change, so new platforms merge into them:
   `npm run build && npm run ecommerce:match-keys-backfill:dev` (dry run) then add `-- --execute`.
5. S3 (`S3_*`, `CDN_URL`) must be set; a write run refuses to start without it.

## Commands

```bash
npm run shopping:bulk:list                                    # plan: categories × platforms × transport
npm run shopping:bulk:dry-run -- --categories air-fryers --count 5          # scrape + bundle, no S3, no DB
npm run shopping:bulk -- --categories air-fryers --count 5                  # pilot: one category, 5 per platform
npm run shopping:bulk -- --platforms homecentre,amazon --categories air-fryers,coffee-machines
npm run shopping:bulk                                         # every enabled category
npm run shopping:bulk:stop                                    # graceful stop (or Ctrl+C / SIGTERM)
```

Options: `--categories`, `--platforms`, `--count`, `--category-concurrency`, `--product-concurrency`,
`--dry-run`, `--catalog <file>`, `--include-disabled`, `--list`.

The scripts use `.env`. Writes go to `MONGODB_DB` / the database in `MONGODB_URI`; a production-named
database is refused unless `CONFIRM_PRODUCTION_DB=yes`. Only one bulk run at a time (`output/shopping-bulk.lock`).

## 24/7 mode from the API

The scraper service (`npm run start:scraper`) runs the bulk pipeline continuously on request — every route needs
the `x-api-key` header (`SCRAPER_API_KEY`):

| Route | Effect |
|---|---|
| `POST /api/shopping/bulk/start` | full pass → wait `SHOPPING_BULK_INTERVAL_HOURS` → next pass … until stopped. Optional JSON body: `count`, `categories`, `platforms`, `categoryConcurrency`, `productConcurrency`, `maxPages`, `freshHours`, `intervalHours` (otherwise the `SHOPPING_BULK_*` env) |
| `POST /api/shopping/bulk/stop` | no further passes; the pass in progress finishes its pages, saves checkpoints and exits |
| `GET /api/shopping/bulk/status` | `phase` (idle / running / waiting / stopping), passes, current pass, next pass time, last outcome |

The on/off switch is kept in `output/shopping-bulk.auto.json`, so a deploy or restart of the service resumes 24/7 mode
until `stop` is called. Each pass is a child process with the same lock as the CLI, so do not also run
`deploy/pm2.shopping-bulk.config.cjs` — use one or the other.

## Repeat passes: what is skipped

* Products scraped within `SHOPPING_BULK_FRESH_HOURS` (default 72 h) are not fetched again; Home Centre, Ounass and
  Carrefour (≈10 Scrape.do credits per page) use 168 h by default (`SHOPPING_BULK_FRESH_HOURS_BY_PLATFORM`).
* Each pass reads up to `SHOPPING_BULK_MAX_PAGES` (default 50) listing pages per platform to find products not seen yet.
* Images: `shopping_image_map` remembers retailer image URL → our S3 URL, so a refreshed product reuses its S3 images
  instead of downloading and uploading them again (stats: "reused from S3").

## Outcomes and resume

Per category: `complete` (every page scraped and written), `partial` (some pages failed, a platform was
paused, or the backend mapping did not apply), `failed` (nothing scraped), `stopped`, `skipped` (no
platform has a data source), `error` (scrape or write threw; other categories continue).

* **Credits used up / token revoked** → that category stops; scraped pages stay in the checkpoint,
  unscraped links are left pending (never marked failed), nothing from it is written. Renew and rerun:
  it resumes where it stopped.
* **A platform blocks or is down** (5 failed pages in a row) → that platform pauses for this category,
  the other platforms continue and are written; its remaining links stay in the checkpoint for the next run.
* **Stop signal** → pages in flight finish, checkpoints are kept, interrupted categories write nothing.
* Checkpoints older than `CHECKPOINT_MAX_AGE_HOURS` (20) are discarded, so old prices are never published.

Each run writes `output/shopping-bulk_<time>.json` (per category: platforms, scraped / failed pages,
products, products compared on 2+ platforms, images uploaded / failed, inserted / updated / merged,
Scrape.do credits per platform) and one scrape output file per category (`output/<n>sites_<category>_<time>.json`).

## Scale mode: products from search pages (Dec 2026)

Opening every product page costs 1–3 credits per product, and Amazon shows at most 7 pages (~336 products) per
search. Scale mode changes both:

* **Listing-only ingest** — `SHOPPING_BULK_LISTING_ONLY=true` (or `--listing-only`). On Amazon and Noon every
  search-result card becomes a product: title, price, struck price, image(s), rating, rating count. No product page
  is opened. Measured 10 Dec 2026: 16 listing pages → 600 products for 16 credits (~37 products per credit).
  Offers saved this way carry `detailLevel: 'listing'`. Other platforms still open product pages.
* **Product page on demand** — when someone opens a listing-only product, the backend calls
  `POST /api/shopping/enrich { productId }` (fire-and-forget). The scraper reads the product page(s) and pushes
  them through the normal pipeline: description, brand, barcode and gallery are filled, `detailLevel` is cleared.
  `GET /api/shopping/enrich/status` shows the queue. Limits: `SHOPPING_ENRICH_CONCURRENCY` (6),
  `SHOPPING_ENRICH_MAX_QUEUE` (1000), `SHOPPING_ENRICH_COOLDOWN_MINUTES` (360).
  A card refresh never downgrades an offer whose page was already read.
* **Amazon price bands** — each Amazon keyword is also searched in 9 price bands (`rh=p_36:<min>-<max>` in fils),
  each with its own 7 pages. Default on in listing-only mode; `SHOPPING_BULK_PRICE_BANDS` to change, `none` = off.
* **More catalogs** — `SHOPPING_BULK_CATALOG` takes several files, comma-separated:
  * `config/shopping-catalog-noon.json` — `node scripts/catalog-from-noon-sitemap.js` (`--brands` for ~120k
    category × brand pages). One entry per Noon UAE leaf category from Noon's public sitemap, paginated with
    `?page=N` (`listingUrl` entries, Noon only, no variants). Noon category pages go 40+ pages deep.
  * `config/shopping-catalog-brands.json` — `node --env-file=.env dist/src/shopping/catalog-from-db.cli.js`.
    One search per brand already in products_clean (read-only query), plus brand × sub-category searches.
  Noon's product sitemaps (~40M UAE product URLs) are not used: they carry no prices, so every product would
  need its own page (1+ credit). Amazon.ae publishes no product sitemap.
* **Splitting work between servers** — `SHOPPING_BULK_PLATFORMS` (e.g. `amazon` on one server,
  `noon,centrepoint,homecentre,ounass,carrefour` on the other) and/or `SHOPPING_BULK_SHARD=i/n` (stable hash of
  the catalog key; all variants of a keyword stay on one server). Two servers on the same platforms and no shard
  scrape the same pages twice.

Throughput is set by `SHOPPING_BULK_CATEGORY_CONCURRENCY × listing lanes × SHOPPING_BULK_LISTING_CONCURRENCY`
listing pages in flight, within the shared `SCRAPE_DO_TOTAL_CONCURRENCY` budget. With `SHOPPING_BULK_NEW_ONLY=true`
known products are skipped and pagination goes deeper (up to `SHOPPING_BULK_MAX_PAGES`) for new ones;
`SHOPPING_BULK_COUNT` (now up to 10000) is how many new products one job may collect per platform.
`--dry-run` no longer stores run statistics.

## Throughput: writes, images, query yield (Dec 2026, phase 2)

The scale audit (`reports/Scale-Audit-1M-New-Products-10-Dec-2026.md`) found the limit was not Scrape.do but the
write path: a lookup that scanned all of products_clean on every batch (18.8 s), ~19 updates per insert, one write
at a time per process, image uploads inside the run, and searches re-run long after they stopped finding anything new.

* **Lookup** — the candidate query uses only indexed fields (no ASIN `$regex`). Old Amazon offers stored without
  `externalId` are filled once by `npm run ecommerce:identity-backfill`; run it after deploying.
* **Same title, different listing** — a name match is no longer merged into a product that already holds another
  listing of the same retailer (it overwrote that offer). With the old unique `name_1` index the second listing is
  counted as a `nameCollisions` and skipped; drop that index (backend `indexes:prune --name-non-unique`) to keep both.
  Grocery keeps its old name merge.
* **Writes only what changed** — an update sets only the fields that differ; a refresh that only moves `lastSeenAt`
  is written at most every `SHOPPING_LAST_SEEN_REFRESH_HOURS` (6). Variant mapping is re-flagged (`pending`) only when
  name, description, brand, category, sub-category or tags change — not on price or stock. Updates of a batch go in one
  `bulkWrite`; a lost race (another server changed the product) is re-read and retried. Logs and run stats show
  `unchanged` and `nameCollisions`.
* **Parallel writes** — `SHOPPING_WRITE_CONCURRENCY` (4, 1–32) pushes per process. Parallel writers claim each new
  listing in `product_offer_identity` (`_id` = `retailer:id:EXTERNALID`) before inserting, so two writers (or two
  servers) never insert the same listing twice; a claim left by a crashed insert is taken over after 10 minutes.
* **Mapping requests** — the backend's ingest mapping is requested at most once per
  `SHOPPING_MAPPING_INTERVAL_SECONDS` (60) per process, plus once at the end of each chunk.
* **Background images** — `SHOPPING_IMAGES_ASYNC` (default on in listing-only mode). Images already on S3 are swapped
  in at once; hosts that refuse direct downloads (Carrefour via Scrape.do) are still uploaded first; others keep the
  retailer URL and the product gets `imagesPending: true`. The image worker (started inside the bulk run, or on its own
  with `npm run shopping:images:worker`; `:once` for one pass, `:status` for the backlog) uploads them, writing only if
  the product was not changed in between, and gives up on an image after 3 attempts (`imageUploadFailed`).
  It works on `SHOPPING_IMAGE_WORKER_LANES` (4) batches of `SHOPPING_IMAGE_WORKER_BATCH` (200) products at the same
  time, never the same product in two lanes, with `SHOPPING_IMAGE_WORKER_CONCURRENCY` (32) uploads at once in all.
  The backlog lives in the database (`imagesPending`), so a restart or deploy loses nothing. Run the worker inside the
  bulk run or on its own, not both.
* **Query yield** — every search records pages read, products found and new products in `shopping_query_stats`
  (EMA of new per listing page). With `SHOPPING_QUERY_PRIORITY` (default on in listing-only / new-only mode) searches
  are run best-yield first, unexplored ones get a prior, and a search below `SHOPPING_QUERY_MIN_YIELD` (1 new per
  page) rests `SHOPPING_QUERY_REST_HOURS` (24), doubling each time up to `SHOPPING_QUERY_MAX_REST_HOURS` (720).
  When every search is resting the run waits `SHOPPING_QUERY_IDLE_MINUTES` (30) and exits. `--categories` ignores it.
  Other knobs: `SHOPPING_QUERY_EMA_ALPHA` (0.5), `SHOPPING_QUERY_PRIOR` (8).
  Yield is kept per search and platform (`<key>@<platform>`; the platform's share of the new products is split by
  products collected), so a keyword exhausted on Noon still runs on Amazon, and resting applies per platform.
  Platforms take turns in the order: each adds its own best search next, so deep high-yield Noon category pages
  cannot starve the other platforms. Old bare-key stats are read only for single-platform listing-URL entries.
* **Early stop** — in deeper (new-only) pagination a search stops after `SHOPPING_BULK_LOW_YIELD_PAGES` (2) pages in
  a row where fewer than `SHOPPING_BULK_MIN_NEW_SHARE` (0.15) of the cards were new. `0` turns it off.
* **Trending catalog** — `npm run shopping:catalog:trending` builds `config/shopping-catalog-trending.json` from
  Noon's public trending-searches sitemap (~1,700 terms → ~600 searches with taxonomy; unmatched terms are left out).
  Add it to `SHOPPING_BULK_CATALOG`.
* **Scrape.do per process** — `SCRAPE_DO_PROCESS_MAX_CONCURRENCY` caps one process's share of the shared budget (and
  what it reports as demand), so e.g. grocery and dining cannot take slots the shopping run would use.
* **Chroma** — products are no longer pushed to Chroma Cloud (read-only since 7 Dec) unless `CHROMA_PUSH_ENABLED=true`.
* **Run statistics** — per platform: `inserted` (only for single-platform searches) and `listingPages`; per day:
  `unchanged`, `nameCollisions`, `imagesDeferred`, and time spent scraping / on images / writing. Each run stores a
  Scrape.do account snapshot. The admin panel **Scrape monitoring → Shopping scale** shows them.

## Background enrichment: product details and price comparison (Dec 2026)

Listing-only products (about two thirds of the catalogue) have a title, price and 1–3 images, but almost no
description, brand or barcode, and so almost never a price comparison. The enrichment job fixes that in the background,
within a daily Scrape.do credit cap.

What one product goes through:
1. **Pick**: products that still hold a search-card offer (`retailers.detailLevel: 'listing'`), categories in
   `SHOPPING_ENRICH_CATEGORIES` first (default: Electronics, Personal Care, Home & Kitchen, Baby & Kids, Fitness & Sports,
   Office, Pharmacy), then the rest. Each product is leased for 30 minutes (`enrichNextAt`), so parallel workers never
   scrape it twice. A partial index (`enrich_backlog`, built on the first pass) holds only the backlog.
2. **Scrape** the product page of every listing offer through Scrape.do.
3. **Write into the same document**: description, brand, barcode, rating and the full gallery, **uploaded to S3 now**
   (the gallery replaces the card image). The offer stops being listing-level, and the product is flagged for the
   backend's category / variant mapping. The job never inserts products.
4. **Price comparison**: looks for the same product stored from another retailer (same barcode, or the guarded brand +
   model match of `services/cross-match.ts`: no accessory/variant/brand conflict, similar title, prices within 2×) and
   merges the two documents into the **older** one. The removed document is saved in `product_merges`
   (`{ _id: removed id, into, at, reason, loser: full snapshot }`); the backend sends old links and cart lines to the
   product it became. A merge whose documents change meanwhile is undone automatically.
5. **Failures**: retried after 6 h, then 24 h, then 30 days; a removed listing (404) waits 30 days.

Credits: every Scrape.do credit the job spends (pages + images) goes into `shopping_enrich_daily` (UAE day). No product
starts once the day reaches `SHOPPING_ENRICH_DAILY_CREDITS`; the products in flight finish, so a pass can go slightly
over (about concurrency × one product's cost). The job also stops when the Scrape.do account falls below
`SHOPPING_ENRICH_MIN_ACCOUNT_CREDITS`.

| Env | Default | |
|---|---|---|
| `SHOPPING_ENRICH_DAILY_CREDITS` | 50000 | credits per UAE day; 0 = off |
| `SHOPPING_ENRICH_MIN_ACCOUNT_CREDITS` | 50000 | stop below this many credits left on the account |
| `SHOPPING_ENRICH_JOB_CONCURRENCY` | 16 | products in flight |
| `SHOPPING_ENRICH_PASS_MINUTES` | 60 | length of one pass |
| `SHOPPING_ENRICH_CATEGORIES` | see above | priority order, comma-separated |
| `SHOPPING_ENRICH_MERGE` | true | cross-retailer merges |
| `SHOPPING_ENRICH_MAX_ATTEMPTS` | 3 | then retry after 30 days |

Running it:
* **24/7 (recommended):** admin → System → Scraper Control → "Product details & price comparison" → Start 24/7, or
  `POST /api/shopping/enrich/auto/start` on the shopping server (body `{ "dailyCredits": 50000 }` optional). Passes run
  back to back; when the cap is reached or nothing is due, the loop waits `AUTO_LOOP_IDLE_MINUTES` (60) and checks
  again, so it resumes by itself after UAE midnight. It survives restarts until stopped.
* **By hand:** `npm run shopping:enrich:job` (one pass), `npm run shopping:enrich:preview` (next products, no
  scraping), `npm run shopping:enrich:status` (today's numbers and backlog).
* Progress: admin → Scrape monitoring → Shopping scale → "Product details & price comparison".
* Amazon product pages now also give the **brand** (product overview / details table, else the "Visit the … Store"
  byline); Noon pages give brand and barcode from their JSON-LD. Brand + model and barcode are what cross-store matching
  uses.
* **End-to-end test** (no credits, no S3, no production data): start a local MongoDB (e.g. `npx mongodb-memory-server`),
  then `E2E_MONGODB_URI=mongodb://127.0.0.1:<port> npm run test:e2e:enrich`. It runs the real service from an empty
  folder against mock Scrape.do / S3 / backend and drives start → daily cap → stop → start → stop through the API.
  `S3_ENDPOINT` (optional, any S3-compatible store) is what lets the test point uploads at the mock.

## Adding a platform or a category

* Category: add an entry to `config/shopping-catalog.json` (validated on load: platforms, taxonomy,
  count, and that `categoryKey` exists on at least one platform). For a category page, add the key to
  that platform's `categories` in `src/config/sites.ts`.
* Platform: `SiteKey` + `SITES` entry (`src/config/sites.ts`), product + listing parser
  (`src/parsers/`), Scrape.do profile (`scrapedo.profiles.ts`), parser registration
  (`services/scrapedo-transport.ts`), display name (`bundler.service.ts`), marketplace id
  (`product-identity.ts`), a trimmed fixture and tests. Logo/label in `shikhar-peppy-user/src/lib/retailer-logos.ts`.

## Tests

`npm run test:ecommerce` (parsers on real-page fixtures, cross-platform merge guards, lanes, stop/pause/resume,
orchestrator, offline end-to-end) and `npm run test:scrapedo`. All offline; `test/db-guard.ts` blanks credentials
and blocks non-local databases.
