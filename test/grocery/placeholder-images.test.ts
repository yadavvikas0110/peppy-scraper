import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { isPlaceholderImage, dropPlaceholderImages } from '../../src/grocery/placeholder-images';
import { fixPlaceholderImages, planPlaceholderFix } from '../../src/grocery/fix-grocery-placeholder-images.cli';
import { itemToBundle } from '../../src/grocery/talabat-grocery.collector';
import { uploadGroceryImages } from '../../src/grocery/grocery.images';
import { parseNoonMinutes } from '../../src/grocery/noon-minutes.parser';

const CDN = 'https://d19bgv5zjo9a9u.cloudfront.net/grocery/products';
const PH_SVG = `${CDN}/b8aeae7dcf312337e07ac58916fea43e6915ba406414f58b3f79cc54af7c3b1c.svg`;
const NESTO_LOGO = `${CDN}/46e54ae498d835d7d1b0b377b0e189a28916b4a52b8a9b3d7dbbe74bdbe257ac.jpg`;
const REAL = `${CDN}/57e9007457d2a06b0215fc039dd6f1230befcbf328342e605a94807e63d30fc6.jpg`;
const DELIVEROO_PH = 'https://consumer-component-library.roocdn.com/25.3.0/static/images/placeholder.svg';
const DELIVEROO_PHOTO = 'https://rs-menus-api.roocdn.com/images/b9351cb3-f1dc-49bb-b05f-ae568cbfa1a1/image.jpeg?auto=webp&format=jpg&height={h}';

describe('placeholder images', () => {
  test('known by platform URL or by our S3 content hash; real photos pass', () => {
    assert.equal(isPlaceholderImage(DELIVEROO_PH), true);
    assert.equal(isPlaceholderImage(PH_SVG), true);
    assert.equal(isPlaceholderImage(NESTO_LOGO), true);
    assert.equal(isPlaceholderImage('https://k.nooncdn.com/instant/cms-36x36/chilled.1750252160.9105446.png'), true);
    assert.equal(isPlaceholderImage('https://z.nooncdn.com/rn/instant/icons/calendar.png'), true);
    assert.equal(isPlaceholderImage(DELIVEROO_PHOTO), false);
    assert.equal(isPlaceholderImage(REAL), false);
    assert.equal(isPlaceholderImage('https://f.nooncdn.com/p/pzsku/Z7ADBCD212165A1D68B7EZ/45/1750/v1/1.jpg?width=320'), false);
    assert.equal(isPlaceholderImage(null), false);
  });

  test('an item whose only picture is a placeholder is left out', () => {
    const ctx = { subCategory: 'Groceries', tags: [], retailerId: 'deliveroo-best-mart', retailerName: 'Best Mart', sourceUrl: 'https://deliveroo.ae/en/menu/Dubai/a/b', observedAt: 'x' };
    const item = { id: '1', sku: '1', title: 'Tea', slug: '1', price: 4, image: DELIVEROO_PH, images: [DELIVEROO_PH], stockAmount: 1 } as any;
    assert.equal(itemToBundle(item, ctx), null);
    const ok = itemToBundle({ ...item, images: [DELIVEROO_PH, DELIVEROO_PHOTO] }, ctx)!;
    assert.deepEqual(ok.images, [DELIVEROO_PHOTO]);
    assert.equal(ok.retailers[0].imageUrl, DELIVEROO_PHOTO);
  });

  test('upload: a store logo is dropped by its content hash; the bundle takes a merged offer\'s picture', async () => {
    const bundle: any = { images: ['https://store/logo.jpg'], retailers: [{ imageUrl: 'https://store/logo.jpg' }, { imageUrl: 'https://other/photo.jpg' }] };
    const map: Record<string, string> = { 'https://store/logo.jpg': NESTO_LOGO, 'https://other/photo.jpg': REAL };
    await uploadGroceryImages([bundle], async u => map[u], { warn() {} });
    assert.deepEqual(bundle.images, [REAL]);
    assert.equal(bundle.retailers[0].imageUrl, null);
    assert.equal(bundle.retailers[1].imageUrl, REAL);
    const b2: any = dropPlaceholderImages({ images: [PH_SVG], retailers: [{ imageUrl: PH_SVG }] });
    assert.deepEqual(b2.images, []);
  });

  test('noon Minutes: a badge icon before the photo in media is skipped', () => {
    const photo = 'https://f.nooncdn.com/p/pzsku/ZX/45/1/v1/1.jpg?width=400';
    const html = `<script>{type:"instantPLPItem",data:$R[1]={type:"product",product:$R[2]={brand:"Puck",sku:"ZX-1",title:"Puck Cheese",price:12,isBuyable:!0,media:$R[3]=[$R[4]={path:"https://z.nooncdn.com/rn/instant/icons/calendar.png",type:"image"},$R[5]={path:"${photo}",type:"image"}]}}}</script>`;
    const parsed = parseNoonMinutes(html, 'https://minutes.noon.com/uae-en/x');
    const item = parsed.items.find(i => i.sku === 'ZX-1');
    assert.ok(item, 'item parsed');
    assert.deepEqual(item!.images, ['https://f.nooncdn.com/p/pzsku/ZX/45/1/v1/1.jpg?width=320']);
  });
});

describe('stored placeholder clean-up', () => {
  test('plan: clean, take an offer picture, or report image-less', () => {
    assert.equal(planPlaceholderFix({ images: [REAL], retailers: [{ imageUrl: REAL }] }).kind, 'none');
    const a = planPlaceholderFix({ images: [PH_SVG, REAL], retailers: [{ imageUrl: PH_SVG }] });
    assert.ok(a.kind === 'update' && a.images[0] === REAL && a.retailers[0].imageUrl === null && !a.fromOffer);
    const b = planPlaceholderFix({ images: [PH_SVG], retailers: [{ imageUrl: PH_SVG }, { imageUrl: REAL }] });
    assert.ok(b.kind === 'update' && b.images[0] === REAL && b.fromOffer);
    assert.equal(planPlaceholderFix({ images: [PH_SVG], retailers: [{ imageUrl: PH_SVG }] }).kind, 'imageless');
  });

  test('dry run writes nothing; apply updates guarded on updatedAt; deletes only with deleteImageless', async () => {
    const docs = [
      { _id: 1, name: 'a', images: [PH_SVG], retailers: [{ retailerId: 'deliveroo-x', imageUrl: PH_SVG }, { retailerId: 'lulu', imageUrl: REAL }], updatedAt: 't1' },
      { _id: 2, name: 'b', images: [PH_SVG], retailers: [{ retailerId: 'deliveroo-x', imageUrl: PH_SVG }], updatedAt: 't2' },
    ];
    const writes: any[][] = [];
    const col = {
      find: () => ({ async *[Symbol.asyncIterator]() { yield* docs; } }),
      bulkWrite: async (ops: any[]) => { writes.push(ops); return { modifiedCount: ops.filter(o => o.updateOne).length, deletedCount: ops.filter(o => o.deleteOne).length }; },
    };
    const dry = await fixPlaceholderImages(col, { apply: false, log: { log() {} } });
    assert.equal(writes.length, 0);
    assert.deepEqual([dry.cleaned, dry.tookOfferImage, dry.imageless], [1, 1, 1]);
    const r = await fixPlaceholderImages(col, { apply: true, log: { log() {} } });
    assert.equal(r.written, 1);
    assert.equal(r.deleted, 0);
    assert.deepEqual(writes[0][0].updateOne.filter, { _id: 1, updatedAt: 't1' });
    assert.deepEqual(writes[0][0].updateOne.update.$set.images, [REAL]);
    const d = await fixPlaceholderImages(col, { apply: true, deleteImageless: true, log: { log() {} } });
    assert.equal(d.deleted, 1);
    assert.deepEqual(writes[1][1].deleteOne.filter, { _id: 2, updatedAt: 't2' });
  });
});

describe('merge with a stored placeholder', () => {
  test('a scraped real photo replaces a stored placeholder; nothing new keeps what is stored', async () => {
    const { mergeImages } = await import('../../src/cron/push-pipeline');
    const own = (u: string) => u.startsWith(CDN);
    assert.deepEqual(mergeImages([PH_SVG], [REAL], { isOwnImage: own }), [REAL]);
    assert.deepEqual(mergeImages([NESTO_LOGO], [REAL], { isOwnImage: own }), [REAL]);
    assert.deepEqual(mergeImages([PH_SVG], [], { isOwnImage: own }), [PH_SVG]);
    assert.deepEqual(mergeImages([REAL], [`${CDN}/other.jpg`], { isOwnImage: own }), [REAL]);
  });
});

describe('borrowing a same-name photo', () => {
  test('an image-less product takes the borrowed photo; others stay image-less', async () => {
    const { nameKey } = await import('../../src/grocery/fix-grocery-placeholder-images.cli');
    assert.equal(nameKey('Rani Peach Juice, 240ml'), nameKey('rani peach juice 240ML'));
    const b = planPlaceholderFix({ images: [PH_SVG], retailers: [{ imageUrl: PH_SVG }] }, REAL);
    assert.ok(b.kind === 'update' && b.borrowed && b.images[0] === REAL);
    const docs = [
      { _id: 1, name: 'Rani Peach Juice, 240ml', images: [PH_SVG], retailers: [{ imageUrl: PH_SVG }], updatedAt: 't1' },
      { _id: 2, name: 'Unknown Item', images: [PH_SVG], retailers: [{ imageUrl: PH_SVG }], updatedAt: 't2' },
    ];
    const col = { find: () => ({ maxTimeMS() {}, async *[Symbol.asyncIterator]() { yield* docs; } }), bulkWrite: async () => ({ modifiedCount: 0, deletedCount: 0 }) };
    const rep = await fixPlaceholderImages(col, { apply: false, borrow: new Map([[nameKey('rani peach juice 240ml'), REAL]]), log: { log() {} } });
    assert.deepEqual([rep.borrowed, rep.imageless], [1, 1]);
  });
});
