# 24/7 scraping — shopping, grocery, dining

The scraper service (`npm run start:scraper`) runs each module in a loop on request: one pass, a pause, the next pass …
until stopped. Every route needs the `x-api-key` header (`SCRAPER_API_KEY`). The on/off switch of each module is kept
in `output/<module>.auto.json`, so a deploy or restart resumes the loops that were on.

| Module | Start | Stop | Status | One pass |
|---|---|---|---|---|
| Shopping | `POST /api/shopping/bulk/start` | `POST /api/shopping/bulk/stop` | `GET /api/shopping/bulk/status` | every enabled category of `config/shopping-catalog.json` × its platforms (Amazon, Noon, Carrefour, Jumbo, Ounass, Centrepoint, Home Centre), products seen within `SHOPPING_BULK_FRESH_HOURS` skipped |
| Grocery | `POST /api/grocery/auto/start` | `POST /api/grocery/auto/stop` | `GET /api/grocery/auto/status` | every platform of `GROCERY_JOBS` (src/grocery/grocery-all.ts) in parallel, written to `grocery_products`, same product merged across platforms |
| Dining | `POST /api/dining/auto/start` | `POST /api/dining/auto/stop` | `GET /api/dining/auto/status` | the next `DINING_AUTO_AREAS_PER_PASS` areas of `config/dining-areas.json`: listings of every platform → new restaurants imported (menus EN+AR, images to S3) → linked across platforms |

`GET /api/auto/status` returns all three at once.

Start bodies (all optional — otherwise the env defaults in `.env.example`):

* shopping: `count`, `categories`, `platforms`, `categoryConcurrency`, `productConcurrency`, `listingConcurrency`, `maxPages`, `freshHours`, `intervalHours`, `newOnly` (true = new products only)
* grocery: `platforms` (e.g. `["talabat","noon-minutes"]`), `intervalHours`
* dining: `areas`, `platforms`, `areasPerPass`, `perPlatform`, `pages`, `maxCredits`, `concurrency`, `intervalHours`

## Bulk speed (grocery and dining using the full Scrape.do plan)

`SCRAPE_DO_TOTAL_CONCURRENCY` only sets the ceiling, shared by every process on every server. How much of it is used depends
on how much work is in flight:

* Grocery: up to `GROCERY_STORE_CONCURRENCY` × `GROCERY_SUBCATEGORY_CONCURRENCY` requests. Stores at once are lowered to
  `GROCERY_MAX_REQUESTS` / 300, so a small request cap also slows the pass. Writes run one batch at a time, in the background.
* Dining: `DINING_AUTO_AREA_CONCURRENCY` areas at once, `DINING_AUTO_CONCURRENCY` restaurants in total. A restaurant spends most
  of its time on images and writes, so requests in flight stay well below that number.
* An area whose whole listing was read and imported is skipped for `DINING_AUTO_LISTING_FRESH_HOURS` (6), so reading many
  listing pages does not spend credits again on every pass.
* A Talabat store with failed subcategories is tried again in the next passes (3 at most) instead of counting as finished.

## Refresh after N hours (default: once a week)

| Module | Setting | What is skipped until it is due |
|---|---|---|
| Shopping | `SHOPPING_BULK_FRESH_HOURS=168` (+ optional `SHOPPING_BULK_FRESH_HOURS_BY_PLATFORM`) | products scraped within the window |
| Grocery | `GROCERY_FRESH_HOURS=168` | Talabat areas and stores, noon Minutes / Carrefour Now categories, Deliveroo Hop stores refreshed within the window (state in `grocery_refresh_state`; a capped Talabat crawl continues with the stores it has not reached, and a store cut mid-crawl resumes at its next unfinished subcategory) |
| Dining | `DINING_REFRESH_HOURS=168`, `DINING_AUTO_REFRESH_PER_PLATFORM=30` | stored restaurants whose menu was scraped within the window; older ones are re-imported (oldest first) after the new restaurants of each area |

**New products only (no refreshes):** `SHOPPING_BULK_NEW_ONLY=true`, `GROCERY_NEW_ONLY=true`, `DINING_NEW_ONLY=true`
(or `"newOnly": true` in the shopping start body). Shopping then skips every product already in `products_clean`,
however old; grocery crawls only stores/categories never crawled; dining imports only new restaurants. Unset to refresh again.

**Discovery (shopping):** `config/shopping-catalog.json` has ~3,000 search keywords (sub-categories and brands; regenerate
with `node scripts/expand-shopping-catalog.js`). Amazon returns at most 7 pages per search, so each keyword also runs
sorted by price ↑, price ↓, newest and reviews (`SHOPPING_BULK_SORTS`), which reach different products. Run statistics are
stored every `SHOPPING_BULK_CHUNK` (100) categories, so daily numbers appear while a long pass is running.

A grocery or dining pass with nothing new and nothing due exits with "nothing due" and the loop waits `AUTO_LOOP_IDLE_MINUTES`
(default 60) before checking again, even with interval 0.

Stop never kills work half-way: the pass in progress finishes what is in flight (shopping: pages, dining: restaurants
being imported, then links them) and exits; no further pass starts.

By hand (same code, one pass): `node dist/src/shopping/shopping-bulk.cli.js`, `node dist/src/grocery/grocery-all.cli.js --push`,
`node dist/src/dining/bulk/dining-auto.cli.js`. Production writes need `CONFIRM_PRODUCTION_DB=yes`.

Platforms per module (Priority 1):

* Grocery: Talabat Mart; noon Minutes (every page of every category, 1 credit per page of 200 products); Deliveroo (every aisle of the three HOP stores and of the supermarkets in `DELIVEROO_PARTNER_STORES`, 1 credit per aisle; a supermarket's offers are stored as their own retailer, e.g. `deliveroo-spinneys`); Carrefour Now (`carrefour-now`, ~10 credits per listing page of ~60 products; cap with `CARREFOUR_NOW_MAX_REQUESTS`). All but Talabat save as they go.
* Dining: Deliveroo, Talabat, Careem (`careem`, 1 credit per menu page), noon Food (`noon-food`, menu from noon's own JSON API by POST, ~10 credits per language).
* Not possible from the public web (app-only or location-gated): Careem Quik and Amazon Now (grocery), Keeta menus (dining; its listing parser exists for coverage only).
