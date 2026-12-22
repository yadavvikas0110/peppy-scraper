// Deliveroo Hop (grocery) pilot — confirmed live store menu URLs in Dubai. Deliveroo stores are
// located by geohash (not numeric area ids like Talabat), so a pilot seeds known store URLs; full
// Dubai store discovery (enumerating Hop + partner grocery stores by location) is a follow-up.

export const DELIVEROO_RETAILER_ID = 'deliveroo';
export const DELIVEROO_RETAILER_NAME = 'Deliveroo Hop';

/**
 * Confirmed Deliveroo Hop grocery store menu URLs (carry geohash/day/time for delivery context).
 * Covers the three Dubai Hop dark stores (ops node list 2026-11-10):
 *   DH-JLT-01   Goldcrest Views, Cluster V        → JLT, Jumeirah Islands, Springs
 *   DH-DWTN-02  Burj Al Noujoum Tower, Al Asayel  → Downtown, Burj Khalifa zone
 *   DH-DLAND-03 Control Tower, Al Hebiah 1        → Motor City, Sports City, Dubailand
 */
export const DELIVEROO_PILOT_STORES: string[] = [
  'https://deliveroo.ae/menu/Dubai/hopjlt/deliveroo-hop-goldcrest?day=today&geohash=thrr3b148hez&time=ASAP',
  'https://deliveroo.ae/menu/Dubai/hopdt/deliveroo-hop-burj-al-noujoum-tower?day=today&geohash=thrr3fe45xk6&time=ASAP',
  'https://deliveroo.ae/menu/Dubai/hopmc/deliveroo-hop-motor-city?day=today&geohash=thrq24sm92j2&time=ASAP',
];

/** A grocery store on Deliveroo. Its offers carry the store's own name, as prices differ from HOP's. */
export interface DeliverooStore { url: string; retailerId: string; retailerName: string }

/** One chain, with its branches as "<area>/<store> <geohash>". */
const partner = (id: string, name: string, ...branches: string[]): DeliverooStore[] => branches.map(b => {
  const [path, geohash] = b.split(' ');
  return {
    url: `https://deliveroo.ae/menu/Dubai/${path}?day=today&geohash=${geohash}&time=ASAP`,
    retailerId: `deliveroo-${id}`,
    retailerName: `${name} (Deliveroo)`,
  };
});

/**
 * Supermarkets and speciality grocers on Deliveroo, from its Dubai listings (19 Dec 2026). The big chains have a few
 * branches in different areas, as their ranges differ: a second Spinneys added 2,748 products to the 6,838 of the first.
 * Carrefour is left out: it has its own crawl.
 */
export const DELIVEROO_PARTNER_STORES: DeliverooStore[] = [
  // The first branch of every chain comes before the second ones, so a request cap still reaches every chain
  ...partner('spinneys', 'Spinneys', 'marina/spinneys-marina-dubai thrnwtzbw05d'),
  ...partner('waitrose', 'Waitrose', 'downtown-dubai-mall/waitrose-dubai-mall thrr3g186feb'),
  ...partner('union-coop', 'Union Coop', 'al-barsha-3/union-coop-al-barsha thrqb5bcgsvr'),
  ...partner('choithrams', 'Choithrams', 'jbr/choithrams-marina thrnwtzbw05d'),
  ...partner('grandiose', 'Grandiose', 'south-barsha-arjan/grandiose-arjan thrq94c22s5p'),
  ...partner('geant', 'Géant', 'jebel-ali-village/geant-super-al-furjan-g104 thrnqu52gduq'),
  ...partner('park-n-shop', 'Park n Shop', 'al-safa-1/park-n-shop-al-safa thrr06dennpy'),
  ...partner('allday', 'Allday Market', 'jbr/all-day-market-jbr thrnwt73gq41'),
  ...partner('viva', 'Viva', 'marina-west/viva-supermarket-marina thrnwtzbw05d'),
  ...partner('nesto', 'Nesto', 'jumeirah-village-circle/nesto-hyper-market-jvc thrr38f9rb6b'),
  ...partner('well-mart', 'Well Mart', 'jlt-west/well-mart-jvc thrnwtzbw05d'),
  ...partner('al-adil', 'Al Adil', 'karama/al-adil-karama thrrdzt9neu2'),
  ...partner('west-zone', 'West Zone', 'jumeirah-village-circle/west-zone-fresh-supermarket-jumeirah-village-circle-1813 thrq35q3e9q9'),
  ...partner('aswaaq', 'Aswaaq', 'al-mizhar/aswaaq thrru4yrz98u'),
  ...partner('m-s', 'M&S', 'dubai-hills/m-s-dubai-hills-mall thrq35q3e9q9'),
  ...partner('monoprix', 'Monoprix', 'the-palm/monoprix-palm-nakheel-m904 thrnwtzbw05d'),
  ...partner('franprix', 'Franprix', 'dubai-hills/franprix-acacia-f202 thrr38f9rb6b'),
  ...partner('sainsburys', "Sainsbury's", 'jumeirah-village-circle/sainsburys-jvc thrquhz0ybfx'),
  ...partner('new-safestway', 'New Safestway', 'dubai-business-bay/new-safestway-supermarket-al-wasl-2001 thrrdzt9neu2'),
  ...partner('big-value', 'Big Value', 'dubai-satwa/big-value-supermarket-satwa thrrdzt9neu2'),
  ...partner('rich-way', 'Rich Way', 'garhoud/rich-way-supermarket thrrdzt9neu2'),
  ...partner('bigway', 'Bigway', 'mirdif/bigway-supermarket-mirdif thrrhufygvx6'),
  ...partner('best-mart', 'Best Mart', 'al-barari/best-mart-al-barari thrnwtzbw05d'),
  ...partner('buy-best', 'Buy Best', 'marina/buy-best-minimart thrnwtzbw05d'),
  ...partner('iceberg', 'Iceberg', 'jumeirah-village-circle/iceberg-supermarket thrq35q3e9q9'),
  ...partner('hippo-box', 'Hippo Box', 'downtown-dubai-mall/hippo-box-supermarket thrr38f9rb6b'),
  ...partner('al-qaymariyya', 'Al Qaymariyya', 'garhoud/al-qaymariyya-supermarket thrrdzt9neu2'),
  ...partner('al-shamsi', 'Al Shamsi', 'hor-al-anz-east/al-shamsi-supermarket thrrdzt9neu2'),
  ...partner('organic-foods', 'Organic Foods & Cafe', 'the-greens/organic-foods-and-cafe-greens thrnwtzbw05d'),
  ...partner('scoop-wholefoods', 'Scoop Wholefoods', 'meadows-8/scoop-wholefoods-dubai thrq83cgqbnj'),
  ...partner('gluten-free-grocer', 'Gluten Free Grocer', 'al-quoz-3/gluten-free-grocer thrqb5bcgsvr'),
  ...partner('bag-of-greens', 'Bag of Greens', 'dubai-international-city/bag-of-greens-marketplace thrrdzt9neu2'),
  ...partner('barakat', 'Barakat', 'jbr/barakat-vegetables-and-fruits-co-jbr thrnwtzbw05d'),
  ...partner('1004-gourmet', '1004 Gourmet', 'the-greens/1004-gourmet thrnwtzbw05d'),
  ...partner('family-mart', 'Family Mart Korean Grocery', 'al-barsha-1/family-mart-korean-grocery thrqb5bcgsvr'),
  ...partner('alfa-mart', 'Alfa Mart Indonesian Grocery', 'jafilia/alfa-mart-indonesian-grocery thrrdzt9neu2'),
  ...partner('prostor', 'Prostor', 'jbr/prostor-russian-supermarket-marina thrnwtzbw05d'),
  ...partner('ubazar', 'Ubazar', 'jumeirah-village-circle/ubazar-jvc thrq83cgqbnj'),
  ...partner('pechka', 'Pechka Market', 'jbr/pechka-market-jbr thrnwtzbw05d'),
  ...partner('qazaq-gourmet', 'Qazaq Gourmet', 'green-community-village/qazaq-gourmet-dip thrq83cgqbnj'),
  ...partner('eataly', 'Eataly', 'downtown-dubai-mall/eataly-retail thrr38f9rb6b'),
  ...partner('casinetto', 'Casinetto', 'dubai-investment-park-2/casinetto-dip thrq61kzq3hh'),
  ...partner('euromercato', 'Euromercato', 'al-safa-1/euromercato-galleria-mall thrr38f9rb6b'),
  ...partner('galata', 'Galata Fine Foods', 'ras-al-khor/galata-fine-foods-ras-al-khor thrrhufygvx6'),
  ...partner('odeon-gourmet', 'Odeon Gourmet', 'umm-suqeim-1/odeon-gourmet thrr38f9rb6b'),
  ...partner('prime-gourmet', 'Prime Gourmet', 'meadows-8/prime-gourmet-springs thrq35q3e9q9'),
  ...partner('quality-food', 'Quality Food', 'al-quoz-3/quality-food thrqb5bcgsvr'),
  ...partner('ikea', 'IKEA Swedish Food Market', 'festival-city/ikea-festival-city thrrdzt9neu2'),
  ...partner('al-rifai', 'Al Rifai', 'al-barsha-3/al-rifai-barsha-mall thrqb5bcgsvr'),
  ...partner('bayara', 'Bayara', 'marina-mall/bayara-world-marina-mall thrnwtzbw05d'),
  ...partner('bateel', 'Bateel', 'jbr/bateel-boutique-jumeirah-beach-residence thrnwtzbw05d'),
  ...partner('broz-butchery', 'Broz Butchery', 'south-barsha-arjan/broz-butchery thrq35q3e9q9'),
  ...partner('fitfuel', 'FitFuel', 'jlt/fitfuel-jlt thrnwtzbw05d'),
  ...partner('boots', 'Boots', 'al-barsha-3/boots-al-barsha-co-op-30802 thrqb5bcgsvr'),
  ...partner('k-secret', 'K-Secret', 'al-barsha-1/k-secret-moe thrqb5bcgsvr'),
  ...partner('fix-price', 'Fix Price', 'jbr/fix-price-jbr thrnwtzbw05d'),
  ...partner('world-of-pets', 'World of Pets', 'umm-suqeim-3/world-of-pets thrqb5bcgsvr'),
  // More branches of the big chains
  ...partner('spinneys', 'Spinneys', 'motor-city/spinneys-motor-city thrq35q3e9q9', 'karama/spinneys-trade-center-road thrrdzt9neu2', 'mirdif/spinneys-uptown-mirdiff thrru4yrz98u'),
  ...partner('waitrose', 'Waitrose', 'springs-1-and-2/waitrose-motor-city thrnwtzbw05d', 'al-barari/waitrose-al-barari thrq61kzq3hh'),
  ...partner('union-coop', 'Union Coop', 'lower-satwa/union-coop-al-wasl thrr38f9rb6b', 'motor-city/union-coop-motor-city thrq35q3e9q9', 'al-twar/union-coop-al-twar thrrdzt9neu2'),
  ...partner('choithrams', 'Choithrams', 'the-greens/choithrams-greens thrqb5bcgsvr', 'silicon-oasis/choithrams-silicon thrrhufygvx6'),
  ...partner('grandiose', 'Grandiose', 'jbr/grandiose-supermarket-jbr thrnwtzbw05d', 'silicon-oasis/grandiose-silicon thrrhufygvx6'),
  ...partner('geant', 'Géant', 'motor-city/geant-motor-city-g006 thrq35q3e9q9', 'downtown-dubai-mall/geant-express-burj-vista-g205 thrrdzt9neu2'),
  ...partner('park-n-shop', 'Park n Shop', 'green-community-village/park-n-shop-dip thrq35q3e9q9'),
  ...partner('allday', 'Allday Market', 'muhaisnah-1/all-day-market-madinat-badr thrrdzt9neu2'),
  ...partner('viva', 'Viva', 'silicon-oasis/viva-supermarket-silicon-oasis thrquhz0ybfx', 'deira/viva-supermarket-muraqqabat thrrdzt9neu2'),
  ...partner('aswaaq', 'Aswaaq', 'jumeirah-village-circle/aswaaq-jvc thrq83cgqbnj'),
  ...partner('m-s', 'M&S', 'festival-city/m-s thrrdzt9neu2'),
];

export const DELIVEROO_CRAWL_DEFAULTS = {
  /** Aisle pages of a store read at once */
  concurrency: Math.max(1, Number(process.env.DELIVEROO_CONCURRENCY) || 12),
  /**
   * Budget guard on Bright Data requests per run. NO CAP by default — crawl every configured store
   * fully. Re-impose a cap with DELIVEROO_MAX_REQUESTS. Each request ≈ 1 Unlocker credit.
   */
  maxRequests: process.env.DELIVEROO_MAX_REQUESTS ? Number(process.env.DELIVEROO_MAX_REQUESTS) : Infinity,
  pushBatchSize: Number(process.env.GROCERY_PUSH_BATCH || 200),
  requestDelayMs: Number(process.env.GROCERY_REQUEST_DELAY_MS || 250),
};

/**
 * Resolve the Deliveroo grocery stores to crawl. Default = the three HOP stores and the partner supermarkets.
 * Add the rest of Dubai's Hop stores via DELIVEROO_STORE_URLS (a JSON array of menu URLs, or a
 * comma-separated list). Each URL must carry its store's geohash/day/time query, e.g.
 *   https://deliveroo.ae/menu/Dubai/<slug>/<store>?day=today&geohash=<hash>&time=ASAP
 * (Deliveroo locates dark stores by geohash, not by area id, so each store needs its own URL.)
 */
export function resolveDeliverooStores(env: NodeJS.ProcessEnv = process.env): Array<string | DeliverooStore> {
  const raw = env.DELIVEROO_STORE_URLS?.trim();
  if (!raw) return [...DELIVEROO_PILOT_STORES, ...DELIVEROO_PARTNER_STORES];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every(u => typeof u === 'string' && u.length > 0)) return parsed;
  } catch {
    const list = raw.split(',').map(s => s.trim()).filter(Boolean);
    if (list.length) return list;
  }
  return DELIVEROO_PILOT_STORES;
}
