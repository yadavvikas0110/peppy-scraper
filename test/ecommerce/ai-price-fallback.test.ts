import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  acceptAnswer, aiFallbackSettings, createAiPriceFallback, pageExcerpt, priceAppearsIn, type AiPrice,
} from '../../src/services/ai-price-fallback';
import type { ProductData } from '../../src/parsers/types';

const PAGE = `<html><head><title>Sony WH-1000XM5 | Shop</title>
<meta property="product:price:amount" content="1299.00"></head>
<body><h1>Sony WH-1000XM5</h1><div class="p"><span>AED</span> <b>1,299</b><s>AED 1,599.00</s></div>
<p>Or pay AED 108.25/month</p><script>var x = 99999;</script></body></html>`;

function product(extra: Partial<ProductData> = {}): ProductData {
  return {
    productName: 'Sony WH-1000XM5', productUrl: 'https://shop.test/p', imageUrl: null, imageUrls: [], price: null, currency: null,
    ratings: null, reviewCount: null, description: null, inStock: null, category: null, ...extra,
  };
}
const on = { ...aiFallbackSettings({ AI_PARSE_FALLBACK: '1' } as any) };
const quiet = { warn() {}, log() {} };

describe('AI price fallback', () => {
  test('off by default; on only with AI_PARSE_FALLBACK', () => {
    assert.equal(aiFallbackSettings({} as any).enabled, false);
    assert.equal(on.enabled, true);
  });

  test('excerpt keeps price text and meta, drops scripts', () => {
    const ex = pageExcerpt(PAGE);
    assert.match(ex, /TITLE: Sony WH-1000XM5/);
    assert.match(ex, /product:price:amount: 1299\.00/);
    assert.match(ex, /1,299/);
    assert.doesNotMatch(ex, /99999/);
  });

  test('price must literally appear on the page', () => {
    const ex = pageExcerpt(PAGE);
    assert.equal(priceAppearsIn(1299, ex), true);
    assert.equal(priceAppearsIn(1599, ex), true);
    assert.equal(priceAppearsIn(108.25, ex), true);
    assert.equal(priceAppearsIn(1199, ex), false);
    assert.equal(priceAppearsIn(129, ex), false);
  });

  test('answers that do not hold up are dropped', () => {
    const ex = pageExcerpt(PAGE);
    const base: AiPrice = { price: 1299, currency: 'AED', originalPrice: 1599, inStock: true };
    assert.deepEqual(acceptAnswer(base, ex), { price: 1299, currency: 'AED', originalPrice: 1599, inStock: true });
    assert.equal(acceptAnswer({ ...base, price: 999 }, ex), null, 'invented price');
    assert.equal(acceptAnswer({ ...base, currency: 'USD' }, ex), null);
    assert.equal(acceptAnswer({ ...base, price: null }, ex), null);
    assert.equal(acceptAnswer({ ...base, originalPrice: 1000 }, ex)?.originalPrice, null, 'was-price below price ignored');
  });

  test('fills only a named product with no price; any failure keeps parser result', async () => {
    let calls = 0;
    const ok = createAiPriceFallback(on, async () => { calls++; return { price: 1299, currency: 'AED', originalPrice: 1599, inStock: null }; }, quiet);
    const filled = await ok.fill(product(), PAGE, 'https://shop.test/p');
    assert.equal(filled.price, 1299);
    assert.equal(filled.originalPrice, 1599);
    assert.equal((await ok.fill(product({ price: 10 }), PAGE, 'u')).price, 10);
    assert.equal((await ok.fill(product({ productName: null }), PAGE, 'u')).price, null);
    assert.equal(calls, 1);

    const broken = createAiPriceFallback(on, async () => { throw new Error('network down'); }, quiet);
    const kept = await broken.fill(product(), PAGE, 'u');
    assert.equal(kept.price, null);
    assert.equal(broken.stats.failed, 1);

    const disabled = createAiPriceFallback({ ...on, enabled: false }, async () => { throw new Error('must not run'); }, quiet);
    assert.equal((await disabled.fill(product(), PAGE, 'u')).price, null);
  });

  test('daily limit stops calls', async () => {
    let calls = 0;
    const fb = createAiPriceFallback({ ...on, dailyLimit: 2 }, async () => { calls++; return null; }, quiet);
    for (let i = 0; i < 5; i++) await fb.fill(product(), PAGE, 'u');
    assert.equal(calls, 2);
    assert.equal(fb.stats.skipped, 3);
  });
});
