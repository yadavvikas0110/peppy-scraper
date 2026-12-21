# Amazon pilot runbook

A small, supervised comparison: 20 Amazon.ae pages, each fetched once by our own HTTP client and once by Scrape.do, at most
45 requests in total. The result is one JSON file. The pilot does not touch the database, S3 or any running pipeline.

**Status: not authorized.** Nobody starts a live run until every box in section 1 is ticked. Each live run needs its own approval,
also a repeat after an aborted one: the request cap counts per run.

## 1. Before the pilot

- [ ] Written authorization is on file (section 2)
- [ ] The client has confirmed the user agent and its contact address (section 3)
- [ ] One server is designated, and its name and id are noted (section 4)
- [ ] It is decided whether a proxy is used, and which (section 5)
- [ ] The Scrape.do account has credits for 20 requests, and the client accepts the cost
- [ ] The page list is agreed, and the dry run on the designated server shows no blockers (section 8)
- [ ] The client has approved this run, with a date, and one person watches it from start to end

## 2. Written authorization

A document from someone entitled to decide, in one of these forms:

- permission from Amazon, or an agreement that covers automated access to these pages, or
- the client's written decision, after legal review of Amazon's conditions of use, that it orders this test and takes
  responsibility for it.

It must name: www.amazon.ae, product and search pages, the purpose, the request cap (45), the period, the server or IP address, the user
agent, Scrape.do as the second provider, and who may stop the test.

`robots.txt` allowing a page is a technical minimum, not permission. The reference to the document goes into `--authorization`,
for example `"Contract 2026-14, section 3"`: 8 to 200 plain characters with a number or date. The command checks the form only. It cannot
check that the document exists, so the operator must.

## 3. User agent

`Name/Version (+https://page-about-the-bot)` or `Name/Version (contact@example.com)`

- The page or mailbox must exist and be read during the pilot.
- Browser and search-engine names (Mozilla, Chrome, Googlebot, …) and any extra text are refused.
- The name is also our token in `robots.txt`: a group for it applies instead of the group for `*`.

Scrape.do sends its own user agent, so this identifies only our own client's requests.

## 4. Designated server

The server is identified twice: by hostname, and by an id derived from `/etc/machine-id`. Both must match, because two servers can
share a hostname or a copied `.env`.

1. Run the dry run (section 8) on **every** crawl server and note `host` and `hostId`.
2. The `hostId` values must differ. If two are equal, the servers were cloned: give one a new machine id first.
3. Choose one server. Its values become `CRAWL_TRIAL_HOST` and `CRAWL_TRIAL_HOST_ID`.

The run is refused if either value is missing or malformed, if the hostname is `localhost` or an IP address, or if the server has no
machine id (macOS; containers without the host's file mounted). There is no option to skip this. On the chosen server `CRAWL_PROVIDER` must not
send Amazon through our client, and the trial must not be started by PM2.

## 5. Proxy

Not required. Without one, requests leave from the server's own IP address, which should then be the address in the authorization.

If the client wants a proxy, they must provide: protocol (http, https or socks5), host, port, login, whether the exit address is fixed, its
country, the connection limit, and confirmation that the provider permits this use. Only **one fixed** proxy may be used. Rotating addresses
would hide who is asking, which contradicts sections 2 and 3. An HTTPS proxy has never been tested with this client.

If the proxy fails, the page fails. The request is never sent directly instead.

## 6. Installation and environment

Use a separate checkout of the approved commit, not the folder production runs from:

```
git clone REPOSITORY peppy-pilot && cd peppy-pilot && git checkout APPROVED_COMMIT && npm ci
```

Its `.env` holds `SCRAPE_DO_TOKEN` and nothing else. The command also blanks database, S3 and other service credentials itself.
Set the rest in the shell of the run, so that no other process sees it:

| Variable | Required | Value |
|---|---|---|
| `SCRAPE_DO_TOKEN` | yes | in the checkout's `.env` |
| `CRAWL_TRIAL_HOST` | yes | `host` of the designated server |
| `CRAWL_TRIAL_HOST_ID` | yes | `hostId` of the designated server |
| `CRAWL_HTTP_USER_AGENT` | yes | section 3 |
| `CRAWL_PROXY_PLATFORMS`, `CRAWL_PROXY_URL`, `CRAWL_PROXY_ID`, `CRAWL_PROXY_MAX_CONNECTIONS` | only with a proxy | `amazon`, the address, a name for the report, `1` |

Fixed by the command, whatever the environment says: robots.txt required, only `/dp/` and `/s?` pages of www.amazon.ae, no retries, no fallback.
Scrape.do gets one plain request per page: no residential address, no retry, no redirect followed.

## 7. Page list

`pages.txt`, one address per line, `#` for comments, at most 20:

- 15 product pages as `https://www.amazon.ae/dp/ASIN`, from several categories, some discounted, some out of stock
- 5 search pages as `https://www.amazon.ae/s?k=WORDS`

Use the short product address. A longer one can redirect, which costs one of the four spare requests on our side and counts as a failed page
for Scrape.do.

## 8. Dry run

Sends nothing. Do it on the designated server with the variables of section 6 set:

```
npm run -s crawl:trial -- --retailer amazon --provider both --max-requests 45 --urls pages.txt \
  --authorization "REFERENCE" > plan.json; echo "exit $?"
```

Continue only if the exit code is 0 and `plan.json` shows:

| Field | Expected |
|---|---|
| `mode`, `status`, `requestsSent` | `dry-run`, `planned`, `0` |
| `liveBlockers` | `[]` |
| `plan.pages`, `plan.requestsWithoutRedirects`, `plan.cap`, `plan.fitsInCap` | `40`, `41`, `45`, `true` |
| `host`, `hostId`, `settings.userAgent`, `settings.robotsAgent`, `settings.proxy` | as agreed; `proxy` is `null` without one |
| `targets` | exactly the agreed 20 pages |

## 9. Live run

**Only after approval of this run.** The same command with `--live`:

```
npm run -s crawl:trial -- --retailer amazon --provider both --max-requests 45 --urls pages.txt \
  --authorization "REFERENCE" --live > report.json; echo "exit $?"
```

Leave `--concurrency` (1) and `--delay-ms` (5000) at their defaults. The delays alone take about 3.5 minutes; page loading comes on top. One line per
page appears in the terminal. Do not start it with `nohup`, cron or PM2.

**Request cap.** 1 for robots.txt + 20 + 20 = 41, and 4 spare for redirects. 45 is a constant in the code; the option can only lower it. Every request
of either provider is counted before it is sent, redirects and robots.txt included. What Scrape.do does inside its own service is not visible
to us; its retries and redirects are switched off for the pilot.

## 10. When it stops

The run ends itself, for **both** providers, at the first of these. Waiting pages are not sent and open requests are cancelled.

| Event | `stopReason` | Exit code |
|---|---|---|
| 403, captcha or challenge page, login page, 429, through either provider | `refused` | 3 |
| robots.txt unreadable or refused | `policy` | 3 |
| Request cap reached (requests already sent may finish) | `cap_reached` | 3 |
| Scrape.do token, credits or concurrency problem | `account` | 3 |
| Settings mistake found during the run | `config` | 3 |
| Ctrl+C | `cancelled` | 3 |

Exit code 0: all pages were tried. 1: unexpected error. 2: refused to start, nothing sent.

Single pages that robots.txt excludes, do not exist, time out or fail with a 5xx are reported, and the run continues. The operator presses Ctrl+C when
several pages in a row fail, when anything unusual happens to production, or when the client or Amazon asks for it.

**After `refused`, do not repeat the run**, not with another address, user agent, proxy or longer delay either. The refusal is the result. The client
clarifies it with Amazon first.

## 11. The report

Printed, and saved as `output/crawl-trial/amazon_TIME.json`. Values of tokens, passwords and proxy logins are removed before it is written; request
headers and page contents are never in it.

```
{
  "mode": "live", "host": "…", "hostId": "…",
  "settings": { "authorization": "…", "userAgent": "…", "proxy": null, "maxRequests": 45, … },
  "status": "complete",            // or "ended_early", with "stopReason"
  "startedAt": "…", "finishedAt": "…", "requestsSent": 41,
  "providers": {
    "internal-http": { "pages", "notAttempted", "fetchSuccessRate", "usableRate", "statuses", "errors", "refusals", "latency", "cost", "productFields", "cardFields" },
    "scrape-do":     { … the same, "cost" with credits }
  },
  "comparison": { "product": { "pages", "fields" }, "listing": { … }, "notComparable": [], "differences": [] },
  "notes": [ … ],
  "pages": [ { "url", "provider", "outcome", "status", "error", "requests", "requestMs", "extract" } ]
}
```

## 12. Comparing the two providers

Both providers' pages go through the production parsers in memory, and the results are compared there. Nothing is saved to the database, so nothing can
be written twice. Do **not** switch `CRAWL_PROVIDER` or run `shopping:bulk` to compare: that writes products and prices.

1. `usableRate` of both: pages that contained a readable product. A fetched page that is not usable counts for nothing.
2. `comparison.product.fields.price`: `same`, `different`, `onlyInternal`, `onlyScrapeDo`. Check each entry in `differences` by hand.
3. `productFields` and `cardFields`: how often each field was filled.
4. `notComparable`: pages missing on one side, with the reason.
5. `latency.medianMs`, and `cost` (requests, megabytes, credits).

Keep in mind: the two pages of a pair are fetched seconds apart, search results vary by visitor, and Scrape.do runs here without the more expensive options it
uses in production. Twenty pages show whether the approach works. They do not show a block rate at production volume.

## 13. Manual recovery

| Situation | What to do |
|---|---|
| Ctrl+C does not end it | Press it again: the command quits at once, without a report |
| "another trial is running", but none is | Check with `ps aux \| grep trial.cli`. If there is none, look at the process id in `/tmp/peppy-crawl-trial.lock` (or `$TMPDIR`), then delete the file |
| Terminal or connection lost | Check with `ps` whether it still runs, and stop it with `kill -INT PID`. The report is in `output/crawl-trial/` |
| No report was written | Count the requests from the terminal lines and note the run as spent. A new run needs new approval |
| Amazon refuses the server's address afterwards | Leave Amazon's pages alone from this address and tell the client. Production Amazon crawling through Scrape.do does not use this address |

## 14. Rollback

The pilot changes no configuration, data or running process, so there is nothing to restore. To clean up: close the shell (the variables disappear), copy the
report to the client's records, and delete the separate checkout with its `.env`.

Check afterwards that production is as before: `CRAWL_PROVIDER` is not set for Amazon in any production `.env`, and the shopping worker still runs.

Switching production to our own client is not part of this pilot and needs its own approval. Its rollback is to remove `CRAWL_PROVIDER` and restart.
