# Retailer access review

Checked on 21 December 2026. We read each shop's public robots.txt and its public terms page, once each. No product pages were opened. This is a technical reading, not legal advice: have a lawyer confirm before relying on it.

**Result: no shop clearly allows commercial data collection.** Four shops forbid bots, four allow personal use only, four showed no ban we could find but need confirmation, and seven refused our check.

"robots.txt" below means the rules for the pages Peppy reads today.

## 1. Bots forbidden in the terms: permission, API or feed needed

| Shop | robots.txt | What the terms say |
|---|---|---|
| Amazon UAE | Allows our pages | No collection of product listings, descriptions or prices; no data mining or robots without written consent ([terms](https://www.amazon.ae/gp/help/customer/display.html?nodeId=GLSBYFE9MGKKQXXM)) |
| Jumbo | Allows our pages | No data mining, robots or similar tools ([terms](https://www.jumbo.ae/about-jumbo/terms-conditions)) |
| Letstango | Allows our pages | No spidering, crawling or scraping ([terms](https://www.letstango.com/policies/terms-of-service)). Its robots.txt says public product pages may be crawled, so the two conflict: ask the shop |
| Carrefour UAE | Refused our check | No spiders or robots to browse or search the site; personal, non-commercial use only ([terms](https://www.carrefouruae.com/mafuae/en/helpcenter/topics/216-terms-and-conditions?articleId=4222), read through a search engine). Carrefour Now is on the same site |

## 2. Personal use only: written permission needed for commercial use

| Shop | robots.txt | What the terms say |
|---|---|---|
| Ounass | Product pages allowed; **page 2 and later of listings forbidden** (`fh_start_index`) | "Prohibition on commercial use"; copying content for publication prohibited ([terms](https://www.ounass.ae/content/terms-and-conditions)) |
| Mumzworld | Allows our pages | No commercial use without written permission ([terms](https://www.mumzworld.com/en/terms-and-conditions)) |
| Sharaf DG | Allows our pages | Copying or storing content beyond personal, non-commercial use needs permission ([terms](https://uae.sharafdg.com/terms-and-conditions/)) |
| Deliveroo (restaurants, Hop) | Allows our pages | Customers confirm personal, non-commercial use; no bot clause found ([terms, Arabic](https://a.storyblok.com/f/62776/x/627b5853d1/uae_terms-of-service-june-2026-docx-en-ar-c-docx.pdf)) |

## 3. No ban found, but the terms were not read

| Shop | robots.txt | What is missing |
|---|---|---|
| Centrepoint | Allows our pages | General website terms not found, only campaign terms |
| Home Centre | Allows our pages | General website terms not found, only offer terms |
| Kibsons | Allows our pages | Its robots.txt keeps bots off its policy pages, so a person has to read them |
| Keeta | Allows our pages | The address we tried for the terms showed no text |

## 4. The site refused our check

We did not try again or use another route.

| Shop | What happened |
|---|---|
| Noon, Noon Food | Connection closed on robots.txt. Noon's affiliate terms also forbid scraping ([terms](https://affiliates.noon.com/en/terms), read through a search engine) |
| Namshi | Connection closed on robots.txt |
| Talabat (restaurants, Mart) | 403 on robots.txt |
| Careem | robots.txt allows our pages and asks for 5 seconds between requests; terms page returned 403 |
| Lulu | robots.txt allows our pages; terms page returned 403. A search engine shows that commercial use of its content needs written permission ([terms](https://gcc.luluhypermarket.com/en-ae/termsAndConditions)) |
| Spinneys | robots.txt allows our pages; the terms address we tried returned 403 |

Noon Minutes allows our pages in its own robots.txt. It is part of Noon, so ask Noon about both together.

## Decisions needed

1. Someone reads the website terms of Centrepoint, Home Centre, Kibsons and Keeta in a normal browser and sends us the wording on bots and commercial use.
2. Choose which shops to contact for written permission, an API or a product feed.
3. Decide what to do meanwhile about shops in sections 1 and 2 that are collected through Scrape.do. Their terms apply to that collection too.
