export interface CategoryDef {
  broadCategory: string;
  subCategory: string;
  baseTags: string[]; // always applied regardless of vector score
}

// Canonical category hierarchy — broadCategory → subCategory → base tags
export const TAXONOMY_BASE_TAGS: Record<string, Record<string, string[]>> = {
  Groceries: {
    'Fruits & Vegetables': ['grocery', 'groceries', 'fresh', 'fruits-vegetables'],
    'Dairy & Eggs':        ['grocery', 'groceries', 'dairy'],
    'Bakery':              ['grocery', 'groceries', 'bakery'],
    'Beverages':           ['grocery', 'groceries', 'beverages'],
    'Pantry & Staples':    ['grocery', 'groceries', 'pantry'],
    'Snacks':              ['grocery', 'groceries', 'snacks'],
    'Household':           ['grocery', 'groceries', 'household'],
    'Baby':                ['grocery', 'groceries', 'baby'],
    'General':             ['grocery', 'groceries'],
  },
  Electronics: {
    Smartphones:           ['electronics', 'mobile', 'smartphone'],
    Laptops:               ['electronics', 'computing', 'laptop'],
    Tablets:               ['electronics', 'tablet'],
    'Audio & Headphones':  ['electronics', 'audio'],
    Televisions:           ['electronics', 'television'],
    Cameras:               ['electronics', 'camera', 'photography'],
    Wearables:             ['electronics', 'wearables'],
    Gaming:                ['electronics', 'gaming'],
    Monitors:              ['electronics', 'computing', 'monitor'],
    'Computer Accessories':['electronics', 'computing'],
    'Smart Home':          ['electronics', 'smart-home'],
  },
  'Home & Kitchen': {
    'Kitchen Appliances':  ['kitchen', 'appliances'],
    'Large Appliances':    ['appliances'],
    'Home Decor':          ['home', 'home-decor'],
    'Furniture & Bedding': ['home', 'furniture'],
    'Cleaning Appliances': ['appliances', 'cleaning'],
    'Air Treatment':       ['appliances', 'home'],
  },
  'Personal Care': {
    'Hair Care':           ['personal-care', 'hair-care'],
    Grooming:              ['personal-care', 'grooming'],
    'Oral Care':           ['personal-care', 'oral-care'],
    'Skin & Beauty':       ['personal-care', 'beauty', 'skincare'],
    Fragrance:             ['personal-care', 'beauty', 'fragrance'],
    Skincare:              ['personal-care', 'beauty', 'skincare'],
    Makeup:                ['personal-care', 'beauty', 'makeup'],
  },
  'Fitness & Sports': {
    'Cardio Equipment':    ['fitness', 'sports'],
    'Strength Training':   ['fitness', 'sports', 'weights'],
    Yoga:                  ['fitness', 'sports', 'yoga'],
    'Supplements & Nutrition': ['fitness', 'sports', 'supplements'],
    'Sports Accessories':  ['fitness', 'sports'],
  },
  Office: {
    Printers:              ['office', 'computing', 'printer'],
    'Storage Devices':     ['office', 'computing', 'storage'],
    Peripherals:           ['office', 'computing'],
    Webcams:               ['office', 'computing', 'webcam'],
    Hubs:                  ['office', 'computing', 'hub'],
  },
  // Keys must match the subCategory strings used in scrape-master.ts QUERIES exactly —
  // a missing pair silently yields no base tags.
  'Baby & Kids': {
    'Baby Essentials':     ['baby', 'kids'],
    Toys:                  ['kids', 'toys', 'entertainment'],
    'Toys & Games':        ['kids', 'toys', 'entertainment'],
    Strollers:             ['baby', 'stroller', 'baby-gear'],
    'Baby Gear':           ['baby', 'baby-gear'],
    Safety:                ['baby', 'baby-safety'],
    Nursery:               ['baby', 'nursery'],
    Feeding:               ['baby', 'feeding'],
    'Baby Care':           ['baby', 'baby-care'],
    Clothing:              ['baby', 'kids', 'clothing'],
  },
  Fashion: {
    Clothing:              ['fashion', 'clothing'],
    'Women Clothing':      ['fashion', 'clothing', 'women'],
    'Men Clothing':        ['fashion', 'clothing', 'men'],
    Footwear:              ['fashion', 'footwear'],
    Accessories:           ['fashion', 'accessories'],
    'Modest Wear':         ['fashion', 'clothing', 'women', 'modest-wear'],
    Kids:                  ['fashion', 'clothing', 'kids'],
  },
  // Designer / premium goods (custom scraper). The backend's 'Luxury' category rules
  // (shikhar-peppy-backend src/constants/product-categories.ts) match the same product types.
  Luxury: {
    Fragrances:            ['luxury', 'fragrance', 'perfume'],
    Bags:                  ['luxury', 'fashion', 'bags'],
    Watches:               ['luxury', 'watches'],
    'Designer Fashion':    ['luxury', 'fashion', 'designer'],
  },
  // Backend product categories 'Pharmacy' and 'General' (shikhar-peppy-backend src/constants/product-categories.ts):
  // health products, and the departments with no category of their own (car, pets, garden, books, travel, party).
  Pharmacy: {
    'Health Devices':      ['health', 'pharmacy', 'health-devices'],
    'Vitamins & Supplements': ['health', 'pharmacy', 'vitamins'],
    'First Aid & Care':    ['health', 'pharmacy', 'first-aid'],
  },
  General: {
    Automotive:            ['automotive', 'car'],
    'Pet Supplies':        ['pets', 'pet-supplies'],
    'Garden & Outdoor':    ['garden', 'outdoor'],
    'Books & Media':       ['books', 'media'],
    'Travel':              ['travel'],
    'Party & Gifts':       ['party', 'gifts'],
    'Musical Instruments': ['music', 'instruments'],
    'Stationery & Art':    ['stationery', 'art'],
  },
};

export function getBroadCategoryBaseTags(broadCategory: string, subCategory: string): string[] {
  return TAXONOMY_BASE_TAGS[broadCategory]?.[subCategory] ?? [];
}
