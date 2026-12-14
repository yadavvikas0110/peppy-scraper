/**
 * End-to-end test of the background enrichment job, through the REAL scraper service and its HTTP API.
 *
 * Runs the compiled service (dist/src/index.js) in an empty temp folder (so no .env is loaded) against:
 *   • a LOCAL MongoDB (E2E_MONGODB_URI — refused unless localhost / 127.0.0.1), database peppy_enrich_e2e (dropped first);
 *   • a mock Scrape.do API (SCRAPE_DO_BASE_URL) that serves Amazon / Noon product pages and a 404;
 *   • a mock S3 (S3_ENDPOINT) that records every uploaded image, and a mock image host;
 *   • a mock backend (PEPPY_BE_URL) that records the "apply mapping" call.
 * Nothing real is called (no Scrape.do credits, no S3, no production database).
 *
 *   npm run build
 *   npx mongodb-memory-server   # or any local mongod
 *   E2E_MONGODB_URI=mongodb://127.0.0.1:27017 node test/e2e/shopping-enrich.e2e.cjs
 *
 * Scenario (start → daily cap → stop → start → nothing due → stop, all through the API):
 *   A  Amazon listing-only Philips Airfryer  → page read, gallery to S3, merged into B (same brand + model, Noon)
 *   B  Noon product page-level (older)       → survivor: Noon + Amazon offers = price comparison
 *   C  Noon listing-only Anker power bank    → page JSON-LD gives brand + barcode, merged into D (same barcode)
 *   D  Carrefour product (older, barcode)    → survivor
 *   E  Amazon listing-only, page gone (404)  → parked 30 days, not retried
 *   F  Amazon listing-only SanDisk card      → enriched, nothing to merge with
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { MongoClient, ObjectId } = require('mongodb');

const ROOT = path.resolve(__dirname, '../..');
const MONGO = process.env.E2E_MONGODB_URI;
const DB = 'peppy_enrich_e2e';
const API_KEY = 'e2e-key';
const CDN = 'https://cdn.e2e.test';
if (!MONGO || !/^mongodb:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(MONGO)) {
  console.error('E2E_MONGODB_URI must point at a local MongoDB (mongodb://127.0.0.1:<port>)');
  process.exit(2);
}
const { crossMatchKeys } = require(path.join(ROOT, 'dist/src/services/cross-match.js'));

let failures = 0;
const check = (ok, label, detail) => {
  console.log(`${ok ? '  ✔' : '  ✘'} ${label}${!ok && detail !== undefined ? ` — got ${JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Mocks: Scrape.do, image host, S3, backend ─────────────────────────────────
const record = { scrapeDo: [], s3: [], images: [], mapping: 0 };
let BASE = '';
const img = name => `${BASE}/img/${name}.jpg`;
const noonImg = (sku, n) => `${BASE}/p/pzsku/${sku}/45/_/${n}.jpg`;

const PAGES = {
  'https://www.amazon.ae/dp/B0E2E00001': () => `<html><head><title>Amazon.ae</title></head><body>
    <span id="productTitle">Philips Airfryer XXL HD9650/90, 7.3L, Black</span>
    <a id="bylineInfo">Visit the Philips Store</a>
    <div id="productOverview_feature_div"><table><tr><td><span>Brand</span></td><td><span>Philips</span></td></tr></table></div>
    <div id="corePriceDisplay_desktop_feature_div"><span class="a-price"><span class="a-offscreen">AED 899.00</span></span></div>
    <img id="landingImage" src="${img('a1')}" data-a-dynamic-image='${JSON.stringify({ [img('a1')]: [1500, 1500], [img('a2')]: [1500, 1500], [img('a3')]: [1500, 1500] })}'>
    <span id="acrPopover" title="4.6 out of 5 stars"></span><span id="acrCustomerReviewText">1,204 ratings</span>
    <div id="availability">In stock</div>
    <div id="feature-bullets"><ul><li>Rapid Air technology for crispy results with little or no oil</li><li>7.3 L family size, 1.4 kg capacity</li></ul></div>
  </body></html>`,
  'https://www.noon.com/uae-en/anker-powercore-10000/N70000003A/p/': () => `<html><head><title>noon</title>
    <script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Product', name: 'Anker PowerCore 10000 Power Bank Black', brand: { '@type': 'Brand', name: 'Anker' }, gtin13: '0848061067211', offers: { '@type': 'Offer', price: '79.00', priceCurrency: 'AED', availability: 'https://schema.org/InStock' }, aggregateRating: { ratingValue: 4.7, reviewCount: 3100 } })}</script>
    </head><body><main><h1>Anker PowerCore 10000 Power Bank Black</h1>
    <div data-qa="div-price-now">79.00</div>
    <img src="${noonImg('N70000003A', 1)}"><img src="${noonImg('N70000003A', 2)}">
    <div class="highlightsCtr">Highlights 10000 mAh, PowerIQ fast charging, palm-sized</div>
    <button data-qa="pdp-add-to-cart">Add to cart</button></main></body></html>`,
  'https://www.amazon.ae/dp/B0E2E00003': () => `<html><head><title>Amazon.ae</title></head><body>
    <span id="productTitle">SanDisk Ultra 128GB microSDXC UHS-I Card with Adapter, 140MB/s</span>
    <a id="bylineInfo">Brand: SanDisk</a>
    <div id="corePriceDisplay_desktop_feature_div"><span class="a-price"><span class="a-offscreen">AED 54.00</span></span></div>
    <img id="landingImage" src="${img('f1')}" data-a-dynamic-image='${JSON.stringify({ [img('f1')]: [1000, 1000], [img('f2')]: [1000, 1000] })}'>
    <div id="availability">In stock</div>
    <div id="feature-bullets"><ul><li>Up to 140MB/s read speed</li><li>A1 rated for faster apps</li></ul></div>
  </body></html>`,
};

function jpeg(seed) {
  // A valid JPEG header + per-image bytes: uploads are content-hashed, so each image must differ
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]), Buffer.from(`e2e-${seed}`), Buffer.from([0xff, 0xd9])]);
}

const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.method === 'GET' && u.pathname === '/' && u.searchParams.get('url')) {
      const target = u.searchParams.get('url');
      record.scrapeDo.push(target);
      const page = PAGES[target];
      const headers = { 'content-type': 'text/html', 'scrape.do-request-cost': '1', 'scrape.do-remaining-credits': '999999' };
      if (!page) { res.writeHead(404, { ...headers, 'scrape.do-initial-status-code': '404' }); return res.end('<html><title>Not found</title>Page not found</html>'); }
      res.writeHead(200, headers); return res.end(page());
    }
    if (req.method === 'GET' && (u.pathname.startsWith('/img/') || u.pathname.startsWith('/p/pzsku/'))) {
      record.images.push(u.pathname);
      res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(jpeg(u.pathname));
    }
    if (req.method === 'PUT' && u.pathname.startsWith('/e2e-bucket/')) {
      record.s3.push(u.pathname.replace('/e2e-bucket/', ''));
      res.writeHead(200, { ETag: '"e2e"' }); return res.end();
    }
    if (req.method === 'POST' && u.pathname === '/api/v1/admin/scraper/ingest/apply-mapping') {
      record.mapping++;
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ success: true, data: { mapped: 0 } }));
    }
    res.writeHead(404); res.end();
  });
});

async function api(port, method, p, body) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
}

async function waitFor(fn, label, ms = 120_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(500); }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${mock.address().port}`;
  const client = await MongoClient.connect(MONGO);
  const db = client.db(DB);
  await db.dropDatabase();
  const products = db.collection('products_clean');

  // ── Seed: B and D are older (stored earlier from product pages); A, C, E, F come from search cards ──
  const t0 = Math.floor(Date.now() / 1000);
  const id = s => ObjectId.createFromTime(t0 - s);
  const listing = (extra) => ({ tags: ['seed'], createdAt: new Date(), updatedAt: new Date(), ingestMappingStatus: 'mapped', imagesPending: true, ...extra });
  const ids = { B: id(5000), D: id(4000), A: id(300), C: id(200), E: id(100), F: id(50) };
  await products.insertMany([
    { _id: ids.B, name: 'Philips Airfryer XXL HD9650/90 Black', brand: 'Philips', category: 'Home & Kitchen', subcategory: 'Kitchen Appliances',
      description: 'Philips air fryer', images: [`${CDN}/products/images/b1.jpg`], tags: ['kitchen'], matchKeys: crossMatchKeys('Philips Airfryer XXL HD9650/90 Black', 'Philips'),
      retailers: [{ retailerId: 'noon', retailerName: 'Noon', price: 849, currency: 'AED', inStock: true, stockStatus: 'available', productUrl: 'https://www.noon.com/uae-en/philips-airfryer/N60000001B/p/', externalId: 'N60000001B' }],
      lowestPrice: 849, highestPrice: 849, createdAt: new Date(Date.now() - 86400e3), updatedAt: new Date(Date.now() - 86400e3), ingestMappingStatus: 'mapped' },
    { _id: ids.D, name: 'Anker PowerCore 10000 Portable Charger', brand: 'Anker', category: 'Electronics', subcategory: 'Mobile Accessories',
      images: [`${CDN}/products/images/d1.jpg`], tags: ['power'], gtins: ['0848061067211'],
      retailers: [{ retailerId: 'carrefour', retailerName: 'Carrefour', price: 85, currency: 'AED', inStock: true, stockStatus: 'available', productUrl: 'https://www.carrefouruae.com/mafuae/en/p/123456', gtin: '0848061067211' }],
      lowestPrice: 85, highestPrice: 85, createdAt: new Date(Date.now() - 86400e3), updatedAt: new Date(Date.now() - 86400e3), ingestMappingStatus: 'mapped' },
    listing({ _id: ids.A, name: 'Philips Airfryer XXL HD9650/90', category: 'Home & Kitchen', subcategory: 'Kitchen Appliances', images: [img('card-a')],
      retailers: [{ retailerId: 'amazon', retailerName: 'Amazon', price: 899, currency: 'AED', inStock: true, stockStatus: 'available', productUrl: 'https://www.amazon.ae/dp/B0E2E00001', externalId: 'B0E2E00001', imageUrl: img('card-a'), detailLevel: 'listing' }] }),
    listing({ _id: ids.C, name: 'Anker PowerCore 10000', category: 'Electronics', subcategory: 'Mobile Accessories', images: [noonImg('N70000003A', 9)],
      retailers: [{ retailerId: 'noon', retailerName: 'Noon', price: 79, currency: 'AED', inStock: true, stockStatus: 'available', productUrl: 'https://www.noon.com/uae-en/anker-powercore-10000/N70000003A/p/', externalId: 'N70000003A', imageUrl: noonImg('N70000003A', 9), detailLevel: 'listing' }] }),
    listing({ _id: ids.E, name: 'Discontinued USB Hub', category: 'Electronics', subcategory: 'Peripherals', images: [img('card-e')],
      retailers: [{ retailerId: 'amazon', retailerName: 'Amazon', price: 30, currency: 'AED', inStock: true, stockStatus: 'available', productUrl: 'https://www.amazon.ae/dp/B0E2E00404', externalId: 'B0E2E00404', imageUrl: img('card-e'), detailLevel: 'listing' }] }),
    listing({ _id: ids.F, name: 'SanDisk Ultra 128GB microSDXC', category: 'Electronics', subcategory: 'Storage', images: [img('card-f')],
      retailers: [{ retailerId: 'amazon', retailerName: 'Amazon', price: 54, currency: 'AED', inStock: true, stockStatus: 'available', productUrl: 'https://www.amazon.ae/dp/B0E2E00003', externalId: 'B0E2E00003', imageUrl: img('card-f'), detailLevel: 'listing' }] }),
  ]);
  console.log(`seeded 6 products in ${DB}; mocks on ${BASE}`);

  // ── The real service, from an empty folder (no .env), only with the env below ──
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-e2e-'));
  const port = 18000 + Math.floor(Math.random() * 1000);
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', PORT: String(port),
    MONGODB_URI: MONGO, MONGODB_DB: DB, SCRAPER_API_KEY: API_KEY, ENABLE_CRON: 'false',
    SCRAPE_DO_TOKEN: 'e2e-token', SCRAPE_DO_BASE_URL: `${BASE}/`,
    S3_ACCESS_KEY_ID: 'e2e', S3_SECRET_ACCESS_KEY: 'e2e', S3_BUCKET: 'e2e-bucket', S3_REGION: 'us-east-1', S3_ENDPOINT: BASE, CDN_URL: CDN,
    PEPPY_BE_URL: BASE, SHOPPING_ENRICH_JOB_CONCURRENCY: '1', SHOPPING_ENRICH_MIN_ACCOUNT_CREDITS: '0', SHOPPING_ENRICH_PASS_MINUTES: '5',
  };
  const log = fs.openSync(path.join(cwd, 'service.log'), 'a');
  const svc = spawn(process.execPath, [path.join(ROOT, 'dist/src/index.js')], { cwd, env, stdio: ['ignore', log, log] });
  const stopService = () => { try { svc.kill('SIGTERM'); } catch {} };
  process.on('exit', stopService);

  try {
    await waitFor(async () => (await api(port, 'GET', '/api/shopping/enrich/auto/status').catch(() => ({ status: 0 }))).status === 200, 'service to start', 60_000);
    console.log(`service up on :${port} (log: ${path.join(cwd, 'service.log')})`);

    // ── Phase 1: start via API with a 2-credit daily cap ──
    console.log('\nPhase 1 — POST /api/shopping/enrich/auto/start { dailyCredits: 2 }');
    const s1 = await api(port, 'POST', '/api/shopping/enrich/auto/start', { dailyCredits: 2 });
    check(s1.status === 200 && s1.body?.started === true, 'start accepted', s1);
    const st1 = await waitFor(async () => { const s = (await api(port, 'GET', '/api/shopping/enrich/auto/status')).body; return s?.lastPass ? s : null; }, 'first pass');
    check(/idle/.test(st1.lastPass.outcome), 'pass ended at the daily cap (idle)', st1.lastPass);
    const day1 = await db.collection('shopping_enrich_daily').findOne({});
    check(day1 && day1.credits >= 2 && day1.credits <= 3, 'credits stopped at the 2-credit cap (± the product in flight)', day1?.credits);
    check(day1?.cap === 2, 'cap recorded on the daily document', day1?.cap);
    const due1 = await products.countDocuments({ 'retailers.detailLevel': 'listing', $or: [{ enrichNextAt: null }, { enrichNextAt: { $lte: new Date() } }] });
    check(due1 >= 1, 'products left for later (cap respected)', due1);
    const stop1 = await api(port, 'POST', '/api/shopping/enrich/auto/stop');
    check(stop1.status === 200 && stop1.body?.stopped === true, 'stop accepted', stop1);
    check((await api(port, 'GET', '/api/shopping/enrich/auto/status')).body?.enabled === false, 'status shows the loop off');

    // ── Phase 2: start again with room for everything ──
    console.log('\nPhase 2 — POST /api/shopping/enrich/auto/start { dailyCredits: 100 }');
    await waitFor(async () => (await api(port, 'GET', '/api/shopping/enrich/auto/status')).body?.phase !== 'stopping', 'loop to stop', 30_000);
    const s2 = await api(port, 'POST', '/api/shopping/enrich/auto/start', { dailyCredits: 100 });
    check(s2.status === 200 && s2.body?.started === true, 'restart accepted', s2);
    await waitFor(async () => {
      const due = await products.countDocuments({ 'retailers.detailLevel': 'listing', $or: [{ enrichNextAt: null }, { enrichNextAt: { $lte: new Date() } }] });
      const s = (await api(port, 'GET', '/api/shopping/enrich/auto/status')).body;
      return due === 0 && s?.phase !== 'running' ? s : null;
    }, 'backlog to drain');
    const stop2 = await api(port, 'POST', '/api/shopping/enrich/auto/stop');
    check(stop2.status === 200, 'stop accepted again', stop2);

    // ── Results ──
    console.log('\nResults');
    const all = await products.find({}).toArray();
    const by = Object.fromEntries(all.map(d => [String(d._id), d]));
    const merges = await db.collection('product_merges').find({}).toArray();
    const daily = await db.collection('shopping_enrich_daily').findOne({});

    // Product details + S3
    const B = by[String(ids.B)];
    const D = by[String(ids.D)];
    const F = by[String(ids.F)];
    const E = by[String(ids.E)];
    check(!by[String(ids.A)], 'A (Amazon airfryer) merged away');
    check(!by[String(ids.C)], 'C (Noon power bank) merged away');
    check(merges.length === 2, 'two merge records kept (snapshots for redirects / undo)', merges.length);
    check(merges.some(m => String(m._id) === String(ids.A) && String(m.into) === String(ids.B) && m.reason === 'brand_model'), 'A → B by brand + model', merges.map(m => [String(m._id), String(m.into), m.reason]));
    check(merges.some(m => String(m._id) === String(ids.C) && String(m.into) === String(ids.D) && m.reason === 'gtin'), 'C → D by barcode');
    check(merges.every(m => m.loser && m.loser.name), 'merge records hold the full removed document');

    check(B && B.retailers.map(r => r.retailerId).sort().join(',') === 'amazon,noon', 'B: price comparison Noon + Amazon', B?.retailers.map(r => r.retailerId));
    check(B && B.lowestPrice === 849 && B.highestPrice === 899, 'B: price range across stores', [B?.lowestPrice, B?.highestPrice]);
    const bAmazon = B?.retailers.find(r => r.retailerId === 'amazon');
    check(bAmazon && bAmazon.detailLevel === undefined, 'B: Amazon offer is page-level now', bAmazon?.detailLevel);
    check(B?.images.filter(u => u.startsWith(`${CDN}/`)).length >= 4, 'B: Noon image + Amazon gallery (3) on S3/CDN', B?.images);
    check(B?.ingestMappingStatus === 'pending', 'B: flagged for backend category / variant mapping', B?.ingestMappingStatus);

    check(D && D.retailers.map(r => r.retailerId).sort().join(',') === 'carrefour,noon', 'D: price comparison Carrefour + Noon', D?.retailers.map(r => r.retailerId));
    check(D && D.lowestPrice === 79 && D.highestPrice === 85, 'D: price range across stores', [D?.lowestPrice, D?.highestPrice]);
    check(D?.images.some(u => u.startsWith(`${CDN}/products/images/`) && u !== `${CDN}/products/images/d1.jpg`), 'D: Noon gallery uploaded to S3', D?.images);

    check(F && !F.retailers.some(r => r.detailLevel === 'listing'), 'F: page read (no longer listing-only)');
    check(F && /140MB\/s/.test(F.description ?? ''), 'F: description from the product page', F?.description);
    check(F?.brand === 'SanDisk', 'F: brand from the product page', F?.brand);
    check(F && F.images.length === 2 && F.images.every(u => u.startsWith(`${CDN}/products/images/`)), 'F: gallery replaced the card image, all on S3', F?.images);
    check(F && F.imagesPending !== true, 'F: no images waiting for the background uploader', F?.imagesPending);
    check(F && F.enrichedAt instanceof Date && F.enrichNextAt === undefined, 'F: marked enriched', [F?.enrichedAt, F?.enrichNextAt]);
    check(F && F.retailers.length === 1, 'F: no merge (nothing to compare with)');

    check(E && E.retailers[0].detailLevel === 'listing', 'E: 404 page left as is');
    check(E && /404|removed/i.test(E.enrichError ?? ''), 'E: error recorded', E?.enrichError);
    check(E && E.enrichNextAt && (E.enrichNextAt - Date.now()) > 29 * 86400e3, 'E: parked for 30 days', E?.enrichNextAt);

    // Scraping and credits
    const listingUrls = ['https://www.amazon.ae/dp/B0E2E00001', 'https://www.noon.com/uae-en/anker-powercore-10000/N70000003A/p/', 'https://www.amazon.ae/dp/B0E2E00003', 'https://www.amazon.ae/dp/B0E2E00404'];
    check(listingUrls.every(u => record.scrapeDo.filter(x => x === u).length === 1), 'each listing product\'s page requested exactly once', record.scrapeDo);
    check(!record.scrapeDo.some(u => /N60000001B|123456/.test(u)), 'products already page-level were not scraped');
    // A 404 is a failed Scrape.do request: the fetcher counts failed requests as 0 credits
    const served = record.scrapeDo.filter(u => PAGES[u]).length;
    check(daily?.credits === served, 'credits counted = successful page requests × 1 credit (the 404 counts 0)', [daily?.credits, served]);
    check(daily?.enriched === 3 && daily?.merged === 2 && daily?.notFound === 1, 'daily stats: 3 enriched, 2 merged, 1 removed listing', daily);
    check(record.s3.length >= 7, 'images uploaded to S3 (3 airfryer + 2 power bank + 2 SanDisk)', record.s3.length);
    check(record.s3.every(k => k.startsWith('products/images/')), 'S3 keys in the products/images folder', record.s3);
    check(record.mapping >= 1, 'backend asked to apply category / variant mapping', record.mapping);
    const idx = (await products.indexes()).find(i => i.name === 'enrich_backlog');
    check(!!idx && !!idx.partialFilterExpression, 'backlog partial index created');
  } finally {
    stopService();
    await sleep(500);
    await client.close();
    mock.close();
  }
  console.log(`\n${failures ? `✘ ${failures} check(s) failed` : '✔ all checks passed'}`);
  process.exit(failures ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
