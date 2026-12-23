import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { extractAmazonVariation, parseAmazon } from '../../src/parsers/amazon.parser';
import { buildOffer } from '../../src/services/bundler.service';
import { toMongoOffer, mergeOffer } from '../../src/cron/push-pipeline';

// The shape of amazon.ae's variation data (WaterWipes B0CKF4W4Z8, 23 Dec 2026), trimmed to three listings
const PAGE = `<html><body><span id="productTitle">WaterWipes Sensitive Newborn &amp; Baby Wipes, 28 Wipes</span>
<script>var data = {"currentAsin" : "B0CKF4W4Z8", "parentAsin" : "B0FVX3WWY2",
"variationDisplayLabels" : {"style_name":"Style"},
"dimensionValuesDisplayData" : {"B0CKF4W4Z8":["28 Count (Pack of 1)"],"B08ZMYG9RC":["240 Count (Pack of 4)"],"B08MXT5VDK":["540 Count (Pack of 9)"]}};</script>
</body></html>`;
const URL = 'https://www.amazon.ae/dp/B0CKF4W4Z8';

describe('Amazon variation family', () => {
  test('parent ASIN, own option label and option name', () => {
    assert.deepEqual(extractAmazonVariation(PAGE, URL), { parentId: 'B0FVX3WWY2', label: '28 Count (Pack of 1)', dimension: 'Style', familySize: 3 });
    assert.equal(parseAmazon(PAGE, URL).variation?.parentId, 'B0FVX3WWY2');
  });

  test('two dimensions are joined; own ASIN from the URL when the page does not name it', () => {
    const page = `"parentAsin":"B0PARENT01","variationDisplayLabels":{"color_name":"Colour","size_name":"Size"},"dimensionValuesDisplayData":{"B0CHILD001":["Black","256 GB"],"B0CHILD002":["Blue","512 GB"]}`;
    assert.deepEqual(extractAmazonVariation(page, 'https://www.amazon.ae/dp/B0CHILD002?th=1'), { parentId: 'B0PARENT01', label: 'Blue · 512 GB', dimension: 'Colour / Size', familySize: 2 });
  });

  test('no family: no parent, a single listing, or an unreadable block', () => {
    assert.equal(extractAmazonVariation('<html></html>', URL), null);
    assert.equal(extractAmazonVariation(`"parentAsin":"B0FVX3WWY2","dimensionValuesDisplayData":{"B0CKF4W4Z8":["28 Count"]}`, URL), null);
    assert.equal(extractAmazonVariation(`"parentAsin":"B0FVX3WWY2","dimensionValuesDisplayData":{broken}`, URL), null);
  });

  test('carried to the stored offer, and kept when a later search-card refresh does not read it', () => {
    const data = { ...parseAmazon(PAGE, URL), price: 23.15, currency: 'AED', inStock: true };
    const offer = toMongoOffer(buildOffer('amazon', data))!;
    assert.equal(offer.variation?.label, '28 Count (Pack of 1)');
    const refresh = toMongoOffer({ ...buildOffer('amazon', { ...data, variation: null }), observedAt: new Date(Date.now() + 1000).toISOString() })!;
    assert.equal(mergeOffer(offer, refresh).variation?.parentId, 'B0FVX3WWY2');
  });
});

describe('variation and backend mapping', () => {
  test('a newly read variation family re-flags the product for mapping; an unchanged one does not', async () => {
    const { planUpdate } = await import('../../src/cron/push-pipeline');
    const now = new Date();
    const offer = { retailerId: 'amazon', price: 23, lastSeenAt: now };
    const withVar = { ...offer, variation: { parentId: 'B0FVX3WWY2', label: '28 Count' } };
    const base = { name: 'x', ingestMappingStatus: 'mapped', retailers: [offer] };
    assert.equal(planUpdate(base, { retailers: [withVar] }, now)?.ingestMappingStatus, 'pending');
    const base2 = { ...base, retailers: [withVar] };
    assert.equal(planUpdate(base2, { retailers: [{ ...withVar, price: 22 }] }, now)?.ingestMappingStatus, undefined);
  });
});
