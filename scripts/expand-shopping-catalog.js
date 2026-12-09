#!/usr/bin/env node
/**
 * Adds sub-category and brand searches to config/shopping-catalog.json for the marketplaces (Amazon, Noon), whose
 * keyword searches stop after a few pages: many narrow keywords reach far more products than a few broad ones.
 *
 *   node scripts/expand-shopping-catalog.js            write the catalog (existing entries are never changed)
 *   node scripts/expand-shopping-catalog.js --dry-run  print what would be added
 *
 * Entries already present (same key or same search text) are skipped, so the script can be re-run after editing the
 * lists below. Every pair "Broad > Sub" must exist in src/config/taxonomy.ts (the catalog loader checks it).
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'config', 'shopping-catalog.json');
const PLATFORMS = ['amazon', 'noon'];
const COUNT = 300;

// "Broad > Sub": { types: plain searches, brands × brandTypes: "<brand> <type>" searches }
const LISTS = {
  'Electronics > Smartphones': {
    types: ['android phone', '5g smartphone', 'dual sim phone', 'foldable phone', 'flip phone', 'rugged phone', 'feature phone', 'senior phone', 'refurbished iphone', 'refurbished samsung phone', 'phone case', 'clear phone case', 'leather phone case', 'magsafe case', 'phone screen protector', 'privacy screen protector', 'camera lens protector', 'phone ring holder', 'phone grip', 'phone lanyard', 'car phone holder', 'magnetic phone mount', 'phone stand', 'wireless charger', 'magsafe charger', 'fast charger', 'usb c charger', 'charging cable', 'lightning cable', 'phone gimbal', 'selfie stick', 'phone tripod', 'phone cooling fan', 'sim card adapter', 'phone wallet case', 'waterproof phone pouch'],
    brands: ['samsung galaxy', 'iphone', 'xiaomi', 'redmi', 'poco', 'oppo', 'vivo', 'realme', 'oneplus', 'honor', 'huawei', 'nokia', 'motorola', 'google pixel', 'infinix', 'tecno', 'nothing phone', 'asus rog phone', 'sony xperia', 'zte'],
    brandTypes: ['phone'],
  },
  'Electronics > Laptops': {
    types: ['gaming laptop', '2 in 1 laptop', 'chromebook', 'ultrabook', 'business laptop', 'student laptop', 'touchscreen laptop', 'refurbished laptop', 'macbook air', 'macbook pro', 'laptop bag', 'laptop backpack', 'laptop sleeve', 'laptop stand', 'laptop cooling pad', 'laptop charger', 'laptop battery', 'laptop keyboard cover', 'laptop screen protector', 'laptop lock', 'laptop table', 'laptop docking station', 'laptop ram', 'laptop ssd'],
    brands: ['hp', 'dell', 'lenovo', 'asus', 'acer', 'msi', 'microsoft surface', 'huawei matebook', 'samsung galaxy book', 'gigabyte', 'razer', 'lg gram', 'apple'],
    brandTypes: ['laptop'],
  },
  'Electronics > Tablets': {
    types: ['android tablet', 'kids tablet', 'drawing tablet', 'graphics tablet', 'e reader', 'ipad air', 'ipad pro', 'ipad mini', 'tablet case', 'ipad case', 'tablet keyboard', 'tablet stand', 'stylus pen', 'apple pencil', 'tablet screen protector', 'tablet holder', 'kids tablet case', 'writing tablet lcd'],
    brands: ['samsung galaxy tab', 'lenovo tab', 'xiaomi pad', 'huawei matepad', 'honor pad', 'amazon fire', 'wacom', 'xp-pen', 'huion', 'kindle'],
    brandTypes: [''],
  },
  'Electronics > Televisions': {
    types: ['smart tv', '4k tv', 'oled tv', 'qled tv', '8k tv', '32 inch tv', '43 inch tv', '50 inch tv', '55 inch tv', '65 inch tv', '75 inch tv', '85 inch tv', 'android tv', 'google tv', 'tv wall mount', 'tv stand', 'tv remote', 'universal remote', 'streaming device', 'android tv box', 'tv antenna', 'hdmi cable', 'hdmi switch', 'soundbar', 'projector', 'mini projector', 'projector screen', 'tv backlight', 'tv cabinet'],
    brands: ['samsung', 'lg', 'sony', 'tcl', 'hisense', 'xiaomi', 'philips', 'panasonic', 'toshiba', 'sharp', 'nikai', 'skyworth'],
    brandTypes: ['tv'],
  },
  'Electronics > Audio & Headphones': {
    types: ['wireless earbuds', 'noise cancelling headphones', 'over ear headphones', 'on ear headphones', 'gaming headset', 'sports earphones', 'bone conduction headphones', 'kids headphones', 'wired earphones', 'bluetooth speaker', 'portable speaker', 'party speaker', 'smart speaker', 'bookshelf speakers', 'home theater system', 'subwoofer', 'av receiver', 'turntable', 'record player', 'microphone', 'usb microphone', 'lavalier microphone', 'wireless microphone', 'karaoke machine', 'headphone stand', 'earbuds case', 'audio interface', 'dj controller', 'studio monitors', 'mp3 player', 'radio', 'car speakers'],
    brands: ['sony', 'jbl', 'bose', 'apple airpods', 'samsung galaxy buds', 'beats', 'anker soundcore', 'sennheiser', 'jabra', 'marshall', 'harman kardon', 'skullcandy', 'audio technica', 'huawei freebuds', 'xiaomi', 'oneplus buds', 'nothing ear', 'edifier', 'bang olufsen', 'ultimate ears'],
    brandTypes: ['headphones', 'speaker'],
  },
  'Electronics > Wearables': {
    types: ['smartwatch', 'fitness tracker', 'kids smartwatch', 'gps watch', 'smart ring', 'smart glasses', 'watch strap', 'apple watch band', 'smartwatch charger', 'watch screen protector', 'heart rate monitor', 'vr headset', 'smart band'],
    brands: ['apple watch', 'samsung galaxy watch', 'garmin', 'fitbit', 'huawei watch', 'amazfit', 'xiaomi', 'polar', 'suunto', 'honor watch', 'oneplus watch', 'coros', 'whoop'],
    brandTypes: [''],
  },
  'Electronics > Gaming': {
    types: ['playstation 5', 'ps5 games', 'ps4 games', 'xbox series x', 'xbox games', 'nintendo switch', 'nintendo switch games', 'gaming console', 'handheld console', 'retro game console', 'gaming controller', 'ps5 controller', 'xbox controller', 'gaming chair', 'gaming desk', 'gaming keyboard', 'gaming mouse', 'gaming mouse pad', 'gaming monitor', 'gaming pc', 'gaming headset stand', 'controller charging station', 'racing wheel', 'flight stick', 'vr games', 'game capture card', 'gaming router', 'console skin', 'gift card playstation', 'steam deck', 'gaming glasses', 'rgb lights gaming'],
    brands: ['logitech g', 'razer', 'steelseries', 'hyperx', 'corsair', 'asus rog', 'msi', 'redragon', 'thrustmaster', '8bitdo', 'turtle beach', 'cooler master'],
    brandTypes: ['gaming'],
  },
  'Electronics > Cameras': {
    types: ['mirrorless camera', 'dslr camera', 'action camera', 'instant camera', 'digital camera', 'vlogging camera', '360 camera', 'camera lens', 'camera tripod', 'camera bag', 'camera strap', 'memory card camera', 'camera battery', 'ring light', 'softbox lighting', 'studio light', 'camera gimbal', 'drone', 'drone with camera', 'dash cam', 'security camera', 'wifi camera', 'doorbell camera', 'baby camera', 'trail camera', 'camera flash', 'lens filter', 'camera cleaning kit', 'photo printer', 'binoculars', 'telescope'],
    brands: ['canon', 'nikon', 'sony alpha', 'fujifilm', 'gopro', 'dji', 'insta360', 'panasonic lumix', 'olympus', 'kodak', 'polaroid', 'instax', 'sigma', 'tamron', 'godox', 'manfrotto', 'ezviz', 'tp-link tapo', 'ring', 'arlo'],
    brandTypes: ['camera'],
  },
  'Electronics > Monitors': {
    types: ['4k monitor', '27 inch monitor', '24 inch monitor', '32 inch monitor', 'curved monitor', 'ultrawide monitor', '144hz monitor', '240hz monitor', 'portable monitor', 'touchscreen monitor', 'monitor arm', 'monitor stand', 'monitor light bar', 'dual monitor stand', 'usb c monitor'],
    brands: ['samsung', 'lg', 'dell', 'asus', 'acer', 'benq', 'aoc', 'msi', 'viewsonic', 'philips', 'gigabyte', 'hp', 'lenovo'],
    brandTypes: ['monitor'],
  },
  'Electronics > Computer Accessories': {
    types: ['wireless mouse', 'ergonomic mouse', 'vertical mouse', 'mouse pad', 'wireless keyboard', 'mechanical keyboard', 'bluetooth keyboard', 'keyboard and mouse combo', 'usb hub', 'usb c hub', 'usb flash drive', 'external hard drive', 'portable ssd', 'internal ssd', 'nvme ssd', 'ram memory', 'graphics card', 'computer case', 'power supply pc', 'cpu cooler', 'case fans', 'motherboard', 'processor', 'wifi adapter', 'bluetooth adapter', 'ethernet cable', 'network switch', 'wifi router', 'mesh wifi', 'wifi extender', '4g router', 'ups battery backup', 'surge protector', 'extension cord', 'power bank', 'desktop computer', 'mini pc', 'all in one pc', 'computer speakers', 'webcam cover', 'cable organizer', 'laptop riser', 'screen cleaning kit', 'card reader', 'kvm switch', 'thermal paste'],
    brands: ['logitech', 'microsoft', 'anker', 'ugreen', 'baseus', 'sandisk', 'samsung', 'kingston', 'crucial', 'western digital', 'seagate', 'tp-link', 'd-link', 'netgear', 'asus', 'apc', 'belkin', 'orico', 'lexar', 'corsair'],
    brandTypes: ['accessories'],
  },
  'Electronics > Smart Home': {
    types: ['smart plug', 'smart bulb', 'smart light strip', 'smart switch', 'smart lock', 'video doorbell', 'smart thermostat', 'smart smoke detector', 'motion sensor', 'door sensor', 'smart hub', 'smart curtain', 'smart display', 'robot vacuum', 'smart remote', 'smart garage opener', 'smart water leak sensor', 'smart camera indoor'],
    brands: ['amazon echo', 'google nest', 'philips hue', 'tp-link kasa', 'xiaomi mi home', 'aqara', 'sonoff', 'ezviz', 'yale', 'eufy', 'meross', 'govee', 'wiz'],
    brandTypes: ['smart home'],
  },
  'Home & Kitchen > Kitchen Appliances': {
    types: ['air fryer oven', 'dual basket air fryer', 'pressure cooker', 'electric pressure cooker', 'slow cooker', 'rice cooker', 'multi cooker', 'stand mixer', 'hand mixer', 'hand blender', 'immersion blender', 'personal blender', 'juicer', 'cold press juicer', 'citrus juicer', 'food processor', 'chopper', 'meat grinder', 'coffee machine', 'espresso machine', 'capsule coffee machine', 'coffee grinder', 'milk frother', 'electric kettle', 'tea maker', 'toaster', 'sandwich maker', 'waffle maker', 'grill electric', 'contact grill', 'air fryer accessories', 'microwave oven', 'toaster oven', 'electric oven', 'induction cooker', 'hot plate', 'deep fryer', 'popcorn maker', 'ice cream maker', 'yogurt maker', 'bread maker', 'water dispenser', 'water filter', 'soda maker', 'food dehydrator', 'vacuum sealer', 'kitchen scale', 'egg cooker', 'pasta maker', 'cookware set', 'non stick pan', 'frying pan', 'cast iron skillet', 'saucepan', 'stock pot', 'wok', 'baking tray', 'cake mould', 'knife set', 'chef knife', 'cutting board', 'kitchen utensils set', 'spatula set', 'mixing bowls', 'measuring cups', 'food storage containers', 'lunch box', 'water bottle', 'thermos flask', 'vacuum flask', 'dinner set', 'plates set', 'glassware', 'tea cups', 'coffee mugs', 'cutlery set', 'serving tray', 'spice rack', 'dish rack', 'kitchen organizer', 'oil dispenser', 'grater', 'peeler', 'garlic press', 'can opener', 'pizza stone', 'arabic coffee pot', 'dallah', 'pressure cooker accessories', 'kitchen towel', 'apron'],
    brands: ['philips', 'tefal', 'moulinex', 'kenwood', 'braun', 'black and decker', 'ninja', 'cosori', 'instant pot', 'delonghi', 'nespresso', 'breville', 'russell hobbs', 'morphy richards', 'panasonic', 'sharp', 'geepas', 'sonashi', 'kitchenaid', 'bosch', 'nutribullet', 'dolce gusto', 'pyrex', 'lock and lock', 'tupperware', 'zwilling', 'prestige', 'royalford', 'hamilton beach', 'cuisinart'],
    brandTypes: ['kitchen appliance'],
  },
  'Home & Kitchen > Large Appliances': {
    types: ['refrigerator', 'double door refrigerator', 'side by side refrigerator', 'mini fridge', 'freezer', 'chest freezer', 'washing machine', 'front load washing machine', 'top load washing machine', 'washer dryer', 'clothes dryer', 'dishwasher', 'built in oven', 'gas cooker', 'cooking range', 'cooker hood', 'built in hob', 'split air conditioner', 'window air conditioner', 'portable air conditioner', 'water heater', 'wine cooler', 'ice maker', 'water cooler'],
    brands: ['samsung', 'lg', 'bosch', 'siemens', 'whirlpool', 'hisense', 'haier', 'midea', 'beko', 'electrolux', 'hitachi', 'toshiba', 'panasonic', 'gree', 'super general', 'nikai', 'daewoo', 'aftron', 'frigidaire', 'smeg'],
    brandTypes: ['appliance'],
  },
  'Home & Kitchen > Cleaning Appliances': {
    types: ['cordless vacuum', 'stick vacuum', 'handheld vacuum', 'canister vacuum', 'wet dry vacuum', 'car vacuum', 'robot vacuum mop', 'steam mop', 'spin mop', 'window cleaning robot', 'pressure washer', 'carpet cleaner', 'steam cleaner', 'vacuum bags', 'vacuum filter', 'garment steamer', 'steam iron', 'dry iron', 'ironing board', 'lint remover', 'cleaning supplies', 'microfiber cloth', 'broom and dustpan', 'trash can', 'laundry basket', 'clothes drying rack'],
    brands: ['dyson', 'philips', 'xiaomi', 'roborock', 'ecovacs', 'irobot roomba', 'dreame', 'karcher', 'bissell', 'black and decker', 'tefal', 'shark', 'hoover', 'eureka', 'tineco', 'midea'],
    brandTypes: ['vacuum'],
  },
  'Home & Kitchen > Air Treatment': {
    types: ['air purifier', 'hepa air purifier', 'humidifier', 'dehumidifier', 'cool mist humidifier', 'essential oil diffuser', 'tower fan', 'pedestal fan', 'table fan', 'ceiling fan', 'wall fan', 'bladeless fan', 'air cooler', 'desert cooler', 'portable fan', 'neck fan', 'usb fan', 'space heater', 'oil heater', 'air purifier filter', 'air freshener', 'bakhoor burner', 'incense burner electric'],
    brands: ['dyson', 'philips', 'xiaomi', 'levoit', 'honeywell', 'sharp', 'blueair', 'coway', 'geepas', 'black and decker', 'kenwood', 'delonghi', 'panasonic', 'midea'],
    brandTypes: ['air purifier', 'fan'],
  },
  'Home & Kitchen > Furniture & Bedding': {
    types: ['office chair', 'ergonomic chair', 'gaming chair', 'computer desk', 'standing desk', 'study table', 'dining table', 'dining chairs', 'coffee table', 'side table', 'console table', 'tv unit', 'bookshelf', 'shoe rack', 'wardrobe', 'chest of drawers', 'bedside table', 'bed frame', 'bunk bed', 'kids bed', 'sofa', 'sofa bed', 'recliner chair', 'bean bag', 'floor cushion', 'ottoman', 'bar stool', 'folding chair', 'folding table', 'outdoor furniture', 'mattress', 'memory foam mattress', 'mattress topper', 'mattress protector', 'pillow', 'memory foam pillow', 'duvet', 'comforter set', 'bed sheet set', 'fitted sheet', 'duvet cover', 'blanket', 'throw blanket', 'weighted blanket', 'electric blanket', 'baby bedding', 'pillow cases', 'cushion covers', 'bath towels', 'bath mat', 'shower curtain', 'storage boxes', 'closet organizer', 'hangers', 'vacuum storage bags', 'under bed storage', 'drawer organizer'],
    brands: ['ikea', 'pan emirates', 'home box', 'sleep number', 'tempur', 'simmons', 'serta', 'emma', 'utopia bedding', 'cannon', 'calvin klein home', 'mahmayi'],
    brandTypes: ['furniture'],
  },
  'Home & Kitchen > Home Decor': {
    types: ['wall art', 'canvas painting', 'framed wall art', 'islamic wall art', 'wall clock', 'wall mirror', 'floor mirror', 'photo frame', 'wall shelves', 'floating shelves', 'artificial plants', 'artificial flowers', 'vase', 'candles', 'scented candles', 'candle holder', 'lanterns', 'fairy lights', 'led strip lights', 'table lamp', 'floor lamp', 'desk lamp', 'pendant light', 'chandelier', 'wall lights', 'night light', 'curtains', 'blackout curtains', 'curtain rods', 'blinds', 'rugs', 'area rug', 'runner rug', 'doormat', 'prayer mat', 'cushions', 'decorative pillows', 'wall stickers', 'wallpaper', 'sculpture decor', 'decorative tray', 'bookends', 'coasters', 'table runner', 'tablecloth', 'ramadan decorations', 'eid decorations', 'christmas decorations', 'christmas tree', 'incense holder', 'oud burner', 'mabkhara', 'reed diffuser', 'clock table', 'jewelry box', 'key holder wall', 'storage baskets'],
    brands: ['ikea', 'home centre', 'pan home', 'yankee candle', 'philips hue', 'umbra'],
    brandTypes: ['decor'],
  },
  'Personal Care > Hair Care': {
    types: ['hair dryer', 'hair straightener', 'curling iron', 'hair curler', 'hot air brush', 'hair straightening brush', 'hair clipper', 'beard trimmer', 'hair styler', 'shampoo', 'anti dandruff shampoo', 'sulfate free shampoo', 'conditioner', 'hair mask', 'hair oil', 'argan oil', 'hair serum', 'leave in conditioner', 'hair spray', 'hair gel', 'hair wax', 'dry shampoo', 'hair color', 'hair dye', 'henna', 'hair growth serum', 'keratin treatment', 'heat protectant spray', 'hair brush', 'detangling brush', 'wide tooth comb', 'hair accessories', 'hair clips', 'scrunchies', 'hair extensions', 'wig', 'shower cap', 'hair towel', 'satin pillowcase'],
    brands: ['dyson', 'philips', 'braun', 'babyliss', 'remington', 'ghd', 'panasonic', 'rush brush', "l'oreal", 'pantene', 'head and shoulders', 'tresemme', 'garnier', 'dove', 'olaplex', 'moroccanoil', 'kerastase', 'schwarzkopf', 'wella', 'herbal essences', 'ogx', 'sunsilk', 'shea moisture', 'redken', 'matrix'],
    brandTypes: ['hair'],
  },
  'Personal Care > Grooming': {
    types: ['electric shaver', 'razor', 'razor blades', 'safety razor', 'shaving cream', 'shaving foam', 'after shave', 'beard oil', 'beard balm', 'beard kit', 'body groomer', 'nose hair trimmer', 'epilator', 'ipl hair removal', 'wax strips', 'hair removal cream', 'manicure set', 'nail clipper', 'pedicure kit', 'foot file', 'deodorant', 'antiperspirant', 'body spray', 'body wash', 'shower gel', 'soap bar', 'body lotion', 'hand cream', 'foot cream', 'talcum powder', 'mens grooming kit', 'tweezers', 'eyebrow trimmer'],
    brands: ['gillette', 'philips', 'braun', 'remington', 'wahl', 'panasonic', 'veet', 'nivea', 'old spice', 'axe', 'dove men', 'rexona', 'adidas', 'the art of shaving', 'king c gillette', 'schick', 'bic'],
    brandTypes: ['grooming'],
  },
  'Personal Care > Oral Care': {
    types: ['electric toothbrush', 'sonic toothbrush', 'kids electric toothbrush', 'toothbrush heads', 'manual toothbrush', 'water flosser', 'dental floss', 'toothpaste', 'whitening toothpaste', 'teeth whitening kit', 'whitening strips', 'mouthwash', 'tongue scraper', 'interdental brushes', 'denture care', 'miswak', 'travel toothbrush', 'toothbrush holder', 'orthodontic toothbrush'],
    brands: ['oral b', 'philips sonicare', 'colgate', 'sensodyne', 'crest', 'listerine', 'waterpik', 'signal', 'parodontax', 'xiaomi', 'oclean', 'aquafresh'],
    brandTypes: ['oral care'],
  },
  'Personal Care > Skincare': {
    types: ['face wash', 'cleanser', 'micellar water', 'toner', 'face serum', 'vitamin c serum', 'retinol serum', 'hyaluronic acid serum', 'niacinamide serum', 'moisturizer', 'night cream', 'eye cream', 'sunscreen', 'spf 50 sunscreen', 'face mask', 'sheet mask', 'clay mask', 'exfoliator', 'face scrub', 'acne treatment', 'pimple patches', 'dark spot corrector', 'lip balm', 'lip scrub', 'body scrub', 'body oil', 'stretch mark cream', 'self tanner', 'face roller', 'gua sha', 'facial cleansing brush', 'led face mask', 'derma roller', 'korean skincare', 'anti aging cream', 'whitening cream', 'makeup remover', 'cotton pads', 'face towel', 'aloe vera gel', 'rose water'],
    brands: ['cerave', 'la roche posay', 'the ordinary', 'neutrogena', 'nivea', 'garnier', "l'oreal paris", 'olay', 'cetaphil', 'bioderma', 'vichy', 'eucerin', 'clinique', 'estee lauder', 'kiehls', 'cosrx', 'some by mi', 'innisfree', 'laneige', 'paulas choice', 'avene', 'simple', 'the body shop', 'bio oil', 'vaseline', 'aveeno', 'clarins', 'shiseido', 'lancome', 'drunk elephant'],
    brandTypes: ['skincare'],
  },
  'Personal Care > Makeup': {
    types: ['foundation', 'concealer', 'face primer', 'setting powder', 'setting spray', 'bb cream', 'cc cream', 'blush', 'bronzer', 'highlighter', 'contour palette', 'eyeshadow palette', 'eyeliner', 'liquid eyeliner', 'kajal', 'mascara', 'false eyelashes', 'eyelash glue', 'eyebrow pencil', 'eyebrow gel', 'lipstick', 'matte lipstick', 'liquid lipstick', 'lip gloss', 'lip liner', 'lip tint', 'nail polish', 'gel nail polish', 'nail polish remover', 'press on nails', 'makeup brushes', 'makeup sponge', 'beauty blender', 'makeup bag', 'makeup organizer', 'makeup mirror', 'led makeup mirror', 'makeup kit', 'makeup set gift'],
    brands: ['maybelline', "l'oreal", 'mac', 'nyx', 'huda beauty', 'fenty beauty', 'charlotte tilbury', 'benefit', 'too faced', 'urban decay', 'nars', 'dior', 'estee lauder', 'bobbi brown', 'clinique', 'rimmel', 'revlon', 'essence', 'catrice', 'flormar', 'max factor', 'bourjois', 'milani', 'elf', 'anastasia beverly hills', 'kiko milano', 'rare beauty', 'makeup revolution', 'sephora collection', 'mac cosmetics'],
    brandTypes: ['makeup'],
  },
  'Personal Care > Fragrance': {
    types: ['perfume for men', 'perfume for women', 'unisex perfume', 'arabic perfume', 'oud perfume', 'attar oil', 'perfume oil', 'body mist', 'eau de toilette', 'eau de parfum', 'perfume gift set', 'travel perfume', 'perfume sampler', 'hair mist', 'bakhoor', 'oud wood', 'musk perfume', 'french perfume'],
    brands: ['lattafa', 'rasasi', 'ajmal', 'arabian oud', 'al haramain', 'swiss arabian', 'armaf', 'afnan', 'ard al zaafaran', 'nabeel', 'abdul samad al qurashi', 'victoria secret', 'bath and body works', 'zara', 'calvin klein', 'hugo boss', 'davidoff', 'versace', 'carolina herrera', 'paco rabanne', 'jean paul gaultier', 'giorgio armani', 'yves saint laurent', 'dior', 'chanel', 'gucci', 'prada', 'dolce gabbana', 'burberry', 'montblanc', 'lacoste', 'tommy hilfiger', 'issey miyake', 'creed', 'tom ford', 'givenchy', 'valentino', 'mancera', 'montale', 'xerjoff'],
    brandTypes: ['perfume'],
  },
  'Fitness & Sports > Cardio Equipment': {
    types: ['treadmill', 'folding treadmill', 'walking pad', 'exercise bike', 'spin bike', 'recumbent bike', 'elliptical', 'rowing machine', 'stair stepper', 'mini stepper', 'air bike', 'jump rope', 'mini trampoline', 'vibration plate', 'under desk bike', 'treadmill mat'],
    brands: ['skyland', 'sparnod', 'reebok', 'technogym', 'nordictrack', 'proform', 'xiaomi kingsmith', 'concept2', 'york fitness', 'marshal fitness'],
    brandTypes: ['fitness'],
  },
  'Fitness & Sports > Strength Training': {
    types: ['dumbbells', 'adjustable dumbbells', 'kettlebell', 'barbell', 'weight plates', 'weight bench', 'power rack', 'squat rack', 'pull up bar', 'dip station', 'resistance bands', 'resistance tubes', 'ab roller', 'push up board', 'hand grip strengthener', 'weighted vest', 'ankle weights', 'medicine ball', 'slam ball', 'battle rope', 'home gym', 'cable machine', 'lifting belt', 'lifting straps', 'gym gloves', 'gym mat', 'gym bag', 'foam roller', 'massage gun'],
    brands: ['bowflex', 'reebok', 'adidas', 'nike', 'decathlon domyos', 'skyland', 'theragun', 'hypervolt'],
    brandTypes: ['gym'],
  },
  'Fitness & Sports > Yoga': {
    types: ['yoga mat', 'thick yoga mat', 'travel yoga mat', 'yoga block', 'yoga strap', 'yoga wheel', 'yoga ball', 'pilates ring', 'pilates reformer', 'meditation cushion', 'yoga pants', 'yoga top', 'balance board', 'yoga towel', 'acupressure mat'],
    brands: ['lululemon', 'manduka', 'gaiam', 'liforme', 'reebok', 'adidas'],
    brandTypes: ['yoga'],
  },
  'Fitness & Sports > Supplements & Nutrition': {
    types: ['whey protein', 'isolate protein', 'plant protein', 'mass gainer', 'creatine', 'bcaa', 'pre workout', 'protein bar', 'protein shaker', 'collagen powder', 'l carnitine', 'fat burner', 'electrolyte powder', 'glutamine', 'casein protein', 'vegan protein', 'meal replacement shake', 'energy gel', 'peanut butter protein'],
    brands: ['optimum nutrition', 'myprotein', 'muscletech', 'dymatize', 'bsn', 'rule 1', 'cellucor', 'nutrex', 'scitec', 'applied nutrition', 'grenade', 'quest', 'kevin levrone', 'universal nutrition', 'mutant'],
    brandTypes: ['protein'],
  },
  'Fitness & Sports > Sports Accessories': {
    types: ['football', 'football boots', 'basketball', 'volleyball', 'tennis racket', 'tennis balls', 'padel racket', 'padel balls', 'badminton racket', 'shuttlecock', 'table tennis paddle', 'table tennis table', 'cricket bat', 'cricket ball', 'golf balls', 'golf clubs', 'golf bag', 'swimming goggles', 'swimming cap', 'swimsuit', 'kickboard', 'boxing gloves', 'punching bag', 'mma gloves', 'skipping rope', 'running shoes', 'running belt', 'sports water bottle', 'sports bag', 'cycling helmet', 'bicycle', 'mountain bike', 'kids bike', 'electric scooter', 'kick scooter', 'skateboard', 'roller skates', 'inline skates', 'camping tent', 'sleeping bag', 'hiking backpack', 'trekking poles', 'fishing rod', 'fishing reel', 'diving mask', 'snorkel set', 'life jacket', 'paddle board', 'knee support', 'ankle brace', 'compression socks', 'sports socks', 'sweatband', 'whistle', 'stopwatch', 'goal post', 'basketball hoop', 'dart board', 'chess set'],
    brands: ['nike', 'adidas', 'puma', 'under armour', 'wilson', 'head', 'babolat', 'yonex', 'spalding', 'molten', 'speedo', 'arena', 'everlast', 'decathlon', 'coleman', 'xiaomi', 'segway', 'asics', 'new balance', 'mizuno'],
    brandTypes: ['sports'],
  },
  'Office > Printers': {
    types: ['inkjet printer', 'laser printer', 'color laser printer', 'all in one printer', 'wireless printer', 'photo printer', 'portable printer', 'label printer', 'thermal printer', 'receipt printer', '3d printer', '3d printer filament', 'printer ink', 'ink cartridge', 'toner cartridge', 'printer paper', 'a4 paper', 'photo paper', 'scanner', 'document scanner', 'laminator', 'paper shredder'],
    brands: ['hp', 'canon', 'epson', 'brother', 'xerox', 'ricoh', 'kyocera', 'pantum', 'zebra', 'creality', 'bambu lab', 'anycubic', 'dymo', 'fellowes'],
    brandTypes: ['printer'],
  },
  'Office > Storage Devices': {
    types: ['external ssd', '1tb external hard drive', '2tb external hard drive', '4tb hard drive', 'usb 3.0 flash drive', 'usb c flash drive', 'micro sd card', 'sd card', 'nas storage', 'hard drive enclosure', 'ssd enclosure', 'memory card reader', 'cloud storage device', 'blu ray drive', 'dvd writer'],
    brands: ['samsung', 'sandisk', 'western digital', 'seagate', 'toshiba', 'kingston', 'lexar', 'crucial', 'transcend', 'synology', 'lacie', 'pny', 'adata', 'hp'],
    brandTypes: ['storage'],
  },
  'Office > Peripherals': {
    types: ['wireless presenter', 'conference speakerphone', 'conference camera', 'headset with microphone', 'call center headset', 'drawing pad', 'barcode scanner', 'pos system', 'cash drawer', 'money counter', 'document camera', 'digital voice recorder', 'calculator', 'scientific calculator', 'desk organizer', 'office supplies', 'whiteboard', 'notice board', 'filing cabinet', 'office desk', 'footrest', 'wrist rest', 'monitor riser', 'desk mat', 'label maker', 'stapler', 'paper cutter', 'binding machine', 'safe box', 'time attendance machine'],
    brands: ['logitech', 'jabra', 'poly', 'casio', 'deli', 'kangaro', 'fellowes', 'brother', 'zebra', 'honeywell'],
    brandTypes: ['office'],
  },
  'Baby & Kids > Toys & Games': {
    types: ['building blocks', 'educational toys', 'stem toys', 'montessori toys', 'puzzle', 'jigsaw puzzle', 'board games', 'card games', 'dolls', 'doll house', 'action figures', 'remote control car', 'rc helicopter', 'drone for kids', 'toy cars', 'train set', 'kids kitchen set', 'doctor set toy', 'play tent', 'ride on car', 'kids electric car', 'balance bike', 'tricycle', 'kids scooter', 'swing set', 'slide for kids', 'trampoline kids', 'water gun', 'nerf gun', 'bubble machine', 'play dough', 'kinetic sand', 'slime kit', 'art and craft kit', 'coloring books', 'crayons', 'magnetic tiles', 'plush toys', 'teddy bear', 'baby toys', 'rattle', 'activity gym', 'musical toys', 'kids microphone', 'walkie talkie kids', 'kids camera', 'science kit', 'robot toy', 'coding robot', 'fidget toys', 'rubiks cube', 'magic set', 'outdoor toys', 'sand toys', 'pool float', 'inflatable pool', 'kids tablet toy'],
    brands: ['lego', 'barbie', 'hot wheels', 'fisher price', 'vtech', 'melissa and doug', 'playmobil', 'hasbro', 'mattel', 'nerf', 'play doh', 'monopoly', 'uno', 'disney', 'marvel', 'pokemon', 'paw patrol', 'peppa pig', 'baby shark', 'little tikes', 'step2', 'chicco', 'spin master', 'magformers', 'crayola', 'funko pop', 'transformers', 'ravensburger', 'beyblade', 'squishmallows'],
    brandTypes: ['toys'],
  },
  'Baby & Kids > Baby Care': {
    types: ['diapers', 'diapers size 1', 'diapers size 4', 'pull ups', 'baby wipes', 'diaper cream', 'baby shampoo', 'baby lotion', 'baby oil', 'baby powder', 'baby bath tub', 'baby towel', 'baby nail clipper', 'nasal aspirator', 'baby thermometer', 'baby grooming kit', 'diaper bag', 'changing mat', 'diaper pail', 'baby laundry detergent', 'teething gel', 'baby sunscreen'],
    brands: ['pampers', 'huggies', 'johnsons baby', 'molfix', 'sanita', 'babyjoy', 'mustela', 'sebamed', 'aveeno baby', 'cetaphil baby', 'water wipes', 'fine baby', 'bebem'],
    brandTypes: ['baby'],
  },
  'Baby & Kids > Feeding': {
    types: ['baby bottles', 'anti colic bottle', 'bottle sterilizer', 'bottle warmer', 'formula dispenser', 'breast pump', 'electric breast pump', 'nursing pillow', 'nursing cover', 'breast milk storage bags', 'nipple cream', 'baby food maker', 'sippy cup', 'baby spoon', 'baby plates', 'bibs', 'high chair', 'booster seat', 'pacifier', 'teether', 'baby formula', 'baby cereal', 'baby snacks', 'kids lunch box', 'kids water bottle'],
    brands: ['philips avent', 'tommee tippee', 'dr browns', 'medela', 'chicco', 'nuk', 'pigeon', 'mam', 'lansinoh', 'comotomo', 'aptamil', 'nan', 'similac', 'cerelac', 'beaba'],
    brandTypes: ['baby feeding'],
  },
  'Baby & Kids > Baby Gear': {
    types: ['stroller', 'lightweight stroller', 'travel system stroller', 'double stroller', 'baby carrier', 'baby wrap', 'car seat', 'infant car seat', 'booster car seat', 'baby walker', 'baby bouncer', 'baby swing', 'baby rocker', 'play yard', 'baby monitor', 'video baby monitor', 'baby gate', 'baby safety locks', 'corner guards', 'baby helmet', 'stroller organizer', 'stroller fan', 'baby travel bed'],
    brands: ['chicco', 'joie', 'graco', 'maxi cosi', 'cybex', 'britax', 'bugaboo', 'babyzen yoyo', 'ergobaby', 'baby jogger', 'evenflo', 'moon', 'teknum', 'infantino', 'motorola baby'],
    brandTypes: ['baby'],
  },
  'Baby & Kids > Nursery': {
    types: ['baby crib', 'baby cot', 'bassinet', 'bedside crib', 'crib mattress', 'baby bedding set', 'swaddle', 'sleeping bag baby', 'baby blanket', 'baby pillow', 'mosquito net baby', 'nursery decor', 'night light baby', 'white noise machine', 'baby wardrobe', 'changing table', 'toy storage', 'kids room decor', 'kids desk', 'kids chair'],
    brands: ['ikea', 'chicco', 'graco', 'joie', 'moon', 'aden anais', 'hatch', 'summer infant'],
    brandTypes: ['nursery'],
  },
  'Baby & Kids > Clothing': {
    types: ['baby clothes', 'baby romper', 'baby bodysuit', 'newborn clothes', 'baby sleepsuit', 'baby socks', 'baby shoes', 'baby hat', 'baby mittens', 'baby girl dress', 'baby boy outfit', 'baby clothing set', 'baby jacket'],
    brands: ['carters', 'mothercare', 'babyshop', 'h and m baby', 'zara baby', 'gap baby', 'juniors'],
    brandTypes: ['baby clothes'],
  },
  'Fashion > Women Clothing': {
    types: ['women dress', 'maxi dress', 'midi dress', 'party dress', 'evening gown', 'summer dress', 'women tops', 'women blouse', 'women t shirt', 'women shirt', 'women jeans', 'women trousers', 'women leggings', 'women skirt', 'women jacket', 'women coat', 'women blazer', 'women hoodie', 'women sweater', 'women cardigan', 'women jumpsuit', 'women shorts', 'women pajamas', 'women nightwear', 'women lingerie', 'women bra', 'women underwear', 'sports bra', 'women activewear', 'women tracksuit', 'women swimwear', 'plus size women clothing', 'maternity clothes', 'women co ord set', 'women kaftan'],
    brands: ['zara', 'h and m', 'mango', 'shein', 'max fashion', 'splash', 'nike women', 'adidas women', 'puma women', 'calvin klein women', 'tommy hilfiger women', 'levis women', 'only', 'vero moda', 'koton', 'lc waikiki', 'defacto', 'marks and spencer', 'nike', 'victoria secret'],
    brandTypes: ['women clothing'],
  },
  'Fashion > Men Clothing': {
    types: ['men t shirt', 'men polo shirt', 'men shirt', 'men formal shirt', 'men casual shirt', 'men jeans', 'men trousers', 'men chinos', 'men shorts', 'men joggers', 'men tracksuit', 'men hoodie', 'men sweatshirt', 'men jacket', 'men leather jacket', 'men blazer', 'men suit', 'men coat', 'men sweater', 'men vest', 'men underwear', 'men boxers', 'men socks', 'men pajamas', 'men activewear', 'men gym shorts', 'men swim shorts', 'kandura', 'thobe', 'men big and tall'],
    brands: ['nike men', 'adidas men', 'puma men', 'under armour men', 'calvin klein men', 'tommy hilfiger men', 'levis men', 'jack and jones', 'h and m men', 'zara men', 'polo ralph lauren', 'lacoste men', 'hugo boss men', 'gap men', 'max fashion men', 'american eagle', 'us polo assn', 'diesel', 'guess men', 'reebok men'],
    brandTypes: ['men clothing'],
  },
  'Fashion > Footwear': {
    types: ['men sneakers', 'women sneakers', 'men running shoes', 'women running shoes', 'men formal shoes', 'men loafers', 'men sandals', 'men slippers', 'men boots', 'women heels', 'women flats', 'women sandals', 'women slippers', 'women boots', 'women wedges', 'women mules', 'kids shoes', 'kids sneakers', 'kids sandals', 'school shoes', 'flip flops', 'slides', 'arabic sandals', 'safety shoes', 'walking shoes', 'basketball shoes', 'football shoes', 'tennis shoes', 'hiking shoes', 'shoe care kit', 'shoe insoles', 'shoe organizer'],
    brands: ['nike', 'adidas', 'puma', 'skechers', 'new balance', 'asics', 'reebok', 'under armour', 'vans', 'converse', 'crocs', 'birkenstock', 'clarks', 'timberland', 'dr martens', 'steve madden', 'aldo', 'ecco', 'fila', 'on running', 'hoka', 'salomon', 'jordan', 'geox', 'nine west'],
    brandTypes: ['shoes'],
  },
  'Fashion > Accessories': {
    types: ['men watch', 'women watch', 'kids watch', 'sunglasses', 'polarized sunglasses', 'blue light glasses', 'men wallet', 'women wallet', 'card holder', 'women handbag', 'tote bag', 'crossbody bag', 'clutch bag', 'backpack', 'laptop backpack', 'travel backpack', 'school bag', 'belt', 'men belt', 'women belt', 'tie', 'cufflinks', 'scarf', 'cap', 'baseball cap', 'bucket hat', 'beanie', 'gloves', 'umbrella', 'keychain', 'necklace', 'bracelet', 'earrings', 'ring', 'jewelry set', 'gold plated jewelry', 'silver jewelry', 'anklet', 'brooch', 'hair accessories women', 'watch box', 'jewelry organizer', 'travel wallet', 'passport holder', 'phone crossbody bag'],
    brands: ['casio', 'fossil', 'michael kors', 'guess', 'tissot', 'seiko', 'citizen', 'daniel wellington', 'swatch', 'timex', 'ray ban', 'oakley', 'carrera', 'polaroid sunglasses', 'tommy hilfiger', 'calvin klein', 'pandora', 'swarovski', 'samsonite', 'american tourister', 'herschel', 'jansport', 'coach', 'charles and keith', 'aldo accessories', 'g shock', 'skagen', 'armani exchange', 'hugo boss', 'mvmt'],
    brandTypes: ['accessories'],
  },
  'Fashion > Modest Wear': {
    types: ['abaya', 'open abaya', 'black abaya', 'embroidered abaya', 'kaftan', 'jalabiya', 'hijab', 'chiffon hijab', 'jersey hijab', 'instant hijab', 'hijab pins', 'niqab', 'prayer dress', 'modest dress', 'modest swimwear', 'burkini', 'shayla', 'underscarf', 'modest maxi skirt', 'long cardigan', 'sheila'],
    brands: ['haya', 'modanisa', 'aab', 'inayah'],
    brandTypes: ['abaya'],
  },
  'Fashion > Kids': {
    types: ['boys t shirt', 'boys shorts', 'boys jeans', 'boys tracksuit', 'boys shirt', 'boys pajamas', 'girls dress', 'girls tops', 'girls leggings', 'girls skirt', 'girls pajamas', 'kids jacket', 'kids hoodie', 'kids swimwear', 'school uniform', 'kids socks', 'kids underwear', 'kids costume', 'kids sunglasses', 'kids cap', 'kids backpack', 'kids watch'],
    brands: ['carters', 'nike kids', 'adidas kids', 'puma kids', 'h and m kids', 'zara kids', 'gap kids', 'max kids', 'lc waikiki kids', 'disney kids', 'splash kids', 'mothercare'],
    brandTypes: ['kids clothing'],
  },
  'Luxury > Watches': {
    types: ['luxury watch men', 'luxury watch women', 'automatic watch', 'chronograph watch', 'diving watch', 'skeleton watch', 'watch winder', 'gold watch', 'diamond watch'],
    brands: ['rolex', 'omega', 'tag heuer', 'longines', 'tissot', 'hamilton', 'rado', 'breitling', 'cartier', 'hublot', 'bulova', 'seiko presage', 'oris', 'movado', 'frederique constant', 'maurice lacroix', 'raymond weil', 'versace watch', 'emporio armani watch', 'gucci watch'],
    brandTypes: ['watch'],
  },
  'Luxury > Bags': {
    types: ['designer handbag', 'leather handbag', 'designer backpack', 'designer wallet', 'luxury tote bag', 'designer crossbody bag', 'designer clutch'],
    brands: ['gucci', 'prada', 'michael kors', 'coach', 'kate spade', 'furla', 'tory burch', 'longchamp', 'marc jacobs', 'guess', 'calvin klein', 'tommy hilfiger', 'karl lagerfeld', 'versace jeans couture', 'love moschino', 'mcm', 'tumi'],
    brandTypes: ['bag'],
  },
  'Luxury > Designer Fashion': {
    types: ['designer sneakers', 'designer t shirt', 'designer sunglasses', 'designer belt', 'designer scarf', 'designer jewelry', 'luxury pen', 'designer perfume set'],
    brands: ['hugo boss', 'armani', 'versace', 'dolce gabbana', 'balenciaga', 'off white', 'moschino', 'burberry', 'ralph lauren', 'montblanc', 'calvin klein', 'diesel', 'kenzo', 'givenchy', 'valentino', 'alexander mcqueen', 'philipp plein', 'dsquared2'],
    brandTypes: ['designer'],
  },
  'General > Automotive': {
    types: ['car vacuum cleaner', 'tire inflator', 'car jump starter', 'car battery', 'car charger', 'car phone holder', 'car seat cover', 'car floor mats', 'steering wheel cover', 'car sun shade', 'car air freshener', 'car perfume', 'car organizer', 'car trunk organizer', 'dash camera', 'reverse camera', 'car stereo', 'android car stereo', 'car speakers', 'car amplifier', 'car led lights', 'headlight bulbs', 'car polish', 'car wax', 'car shampoo', 'microfiber car towel', 'car cover', 'car wash kit', 'tire pressure gauge', 'obd2 scanner', 'jumper cables', 'tow rope', 'roof rack', 'bike rack car', 'motorcycle helmet', 'motorcycle accessories', 'engine oil', 'wiper blades', 'car tool kit', 'car first aid kit', 'car fridge', 'car seat cushion', 'car neck pillow', 'gps tracker', 'car alarm'],
    brands: ['michelin', 'bosch', 'castrol', 'mobil 1', 'shell helix', 'meguiars', 'turtle wax', 'chemical guys', '3m', 'baseus', 'anker', '70mai', 'xiaomi', 'pioneer', 'jbl car', 'kenwood car', 'philips car', 'osram'],
    brandTypes: ['car accessories'],
  },
  'General > Pet Supplies': {
    types: ['dry cat food', 'wet cat food', 'cat litter', 'clumping cat litter', 'cat litter box', 'self cleaning litter box', 'cat tree', 'cat scratcher', 'cat toys', 'cat bed', 'cat carrier', 'cat treats', 'dry dog food', 'wet dog food', 'puppy food', 'dog treats', 'dog bed', 'dog leash', 'dog harness', 'dog collar', 'dog toys', 'dog crate', 'dog bowl', 'automatic pet feeder', 'pet water fountain', 'pet grooming kit', 'pet shampoo', 'flea and tick treatment', 'pet hair remover', 'pet stroller', 'bird cage', 'bird food', 'fish tank', 'aquarium filter', 'fish food', 'hamster cage', 'rabbit food', 'pet clothes', 'pet gps tracker'],
    brands: ['royal canin', 'whiskas', 'purina', 'pro plan', 'felix', 'friskies', 'pedigree', 'hills science diet', 'acana', 'orijen', 'catsan', 'ever clean', 'kong', 'trixie', 'tetra', 'me o', 'josera', 'monge', 'applaws', 'sheba'],
    brandTypes: ['pet'],
  },
  'General > Garden & Outdoor': {
    types: ['garden hose', 'hose reel', 'sprinkler', 'drip irrigation kit', 'lawn mower', 'grass trimmer', 'hedge trimmer', 'leaf blower', 'chainsaw', 'garden tools set', 'pruning shears', 'plant pots', 'self watering pots', 'planter box', 'potting soil', 'plant fertilizer', 'seeds', 'grow lights', 'artificial grass', 'garden lights', 'solar lights', 'outdoor string lights', 'bbq grill', 'charcoal grill', 'gas grill', 'bbq tools', 'outdoor heater', 'patio umbrella', 'hammock', 'garden furniture set', 'outdoor rug', 'camping chair', 'camping table', 'cooler box', 'insect killer', 'mosquito repellent', 'bird feeder', 'garden fountain', 'water pump', 'garden shed'],
    brands: ['karcher', 'bosch garden', 'black and decker', 'gardena', 'weber', 'coleman', 'makita', 'ryobi', 'greenworks', 'worx', 'keter', 'miracle gro'],
    brandTypes: ['garden'],
  },
  'General > Books & Media': {
    types: ['novels', 'fiction books', 'non fiction books', 'self help books', 'business books', 'biography books', 'children books', 'arabic books', 'quran', 'islamic books', 'cookbooks', 'comics', 'manga', 'kids story books', 'activity books', 'educational books', 'english learning books', 'board books baby', 'audiobooks', 'blu ray movies', 'dvd movies', 'vinyl records', 'music cd', 'diary', 'journal'],
    brands: ['penguin', 'harpercollins', 'usborne', 'dk books', 'marvel comics', 'dc comics', 'scholastic', 'oxford'],
    brandTypes: ['books'],
  },
  'General > Travel': {
    types: ['luggage set', 'hard shell luggage', 'carry on luggage', 'cabin luggage', 'large suitcase', 'kids luggage', 'travel bag', 'duffel bag', 'garment bag', 'packing cubes', 'travel pillow', 'neck pillow', 'eye mask', 'travel adapter', 'universal adapter', 'luggage scale', 'luggage lock', 'luggage tag', 'toiletry bag', 'travel bottles', 'money belt', 'travel organizer', 'compression bags', 'luggage cover', 'foldable bag'],
    brands: ['samsonite', 'american tourister', 'delsey', 'travelpro', 'it luggage', 'tumi', 'rimowa', 'vip', 'skybags', 'giordano', 'aerolite', 'senator'],
    brandTypes: ['luggage'],
  },
  'General > Party & Gifts': {
    types: ['birthday decorations', 'balloons', 'foil balloons', 'balloon arch kit', 'party supplies', 'party plates', 'party banner', 'cake toppers', 'birthday candles', 'gift box', 'gift bags', 'gift wrapping paper', 'greeting cards', 'gift set for men', 'gift set for women', 'gift for kids', 'personalized gifts', 'photo album', 'ramadan gifts', 'eid gifts', 'wedding decorations', 'baby shower decorations', 'gender reveal', 'graduation decorations', 'confetti', 'party lights', 'pinata', 'costumes adults', 'halloween costumes', 'party favors'],
    brands: ['hallmark', 'amscan', 'party city'],
    brandTypes: ['party'],
  },
  'General > Musical Instruments': {
    types: ['acoustic guitar', 'electric guitar', 'bass guitar', 'classical guitar', 'ukulele', 'guitar strings', 'guitar amplifier', 'guitar capo', 'guitar tuner', 'guitar stand', 'guitar bag', 'digital piano', 'keyboard piano', 'midi keyboard', 'drum set', 'electronic drum set', 'cajon', 'drum sticks', 'violin', 'cello', 'flute', 'saxophone', 'trumpet', 'harmonica', 'oud instrument', 'darbuka', 'kalimba', 'xylophone', 'metronome', 'music stand', 'sheet music', 'studio headphones', 'condenser microphone', 'pa system', 'mixer audio'],
    brands: ['yamaha', 'casio', 'fender', 'gibson', 'ibanez', 'roland', 'korg', 'squier', 'epiphone', 'cort', 'alesis', 'behringer', 'shure', 'boss', 'marshall amp'],
    brandTypes: ['music'],
  },
  'General > Stationery & Art': {
    types: ['notebooks', 'spiral notebook', 'planner', 'diary 2026', 'sticky notes', 'pens', 'gel pens', 'fountain pen', 'ballpoint pens', 'highlighters', 'markers', 'whiteboard markers', 'pencils', 'mechanical pencil', 'colored pencils', 'eraser', 'sharpener', 'pencil case', 'geometry set', 'school supplies', 'backpack school', 'glue stick', 'scissors', 'tape', 'file folders', 'binders', 'envelopes', 'acrylic paint', 'watercolor paint', 'oil paint', 'paint brushes', 'canvas boards', 'sketchbook', 'drawing pencils', 'easel', 'calligraphy set', 'arabic calligraphy pens', 'craft supplies', 'origami paper', 'scrapbooking', 'washi tape', 'stamps kids', 'clay modeling', 'resin art kit', 'diamond painting', 'paint by numbers', 'embroidery kit', 'knitting kit', 'sewing machine', 'sewing kit'],
    brands: ['faber castell', 'staedtler', 'pilot', 'uni ball', 'bic', 'parker', 'moleskine', 'stabilo', 'sharpie', 'crayola', 'winsor newton', 'pentel', 'deli', 'maped', 'paper mate', 'cross pen', 'lamy', 'copic', 'singer'],
    brandTypes: ['stationery'],
  },
  'Pharmacy > Health Devices': {
    types: ['blood pressure monitor', 'digital thermometer', 'infrared thermometer', 'pulse oximeter', 'glucose meter', 'glucose test strips', 'nebulizer', 'tens machine', 'massage chair', 'neck massager', 'foot massager', 'back massager', 'heating pad', 'hot water bottle', 'cold pack', 'body fat scale', 'bathroom scale', 'hearing aid', 'mobility walker', 'wheelchair', 'walking stick', 'knee brace', 'back support belt', 'posture corrector', 'compression stockings', 'pill organizer', 'cpap', 'humidifier medical', 'stethoscope', 'reading glasses', 'contact lens solution', 'eye massager', 'sleep apnea', 'snoring aid'],
    brands: ['omron', 'braun', 'beurer', 'microlife', 'rossmax', 'accu chek', 'one touch', 'freestyle libre', 'contour', 'renpho', 'xiaomi', 'theragun', 'homedics', 'philips health', 'medisana'],
    brandTypes: ['health'],
  },
  'Pharmacy > Vitamins & Supplements': {
    types: ['multivitamin', 'multivitamin for women', 'multivitamin for men', 'kids multivitamin', 'vitamin d3', 'vitamin c', 'vitamin b12', 'vitamin b complex', 'vitamin e', 'zinc supplement', 'magnesium', 'calcium', 'iron supplement', 'omega 3', 'fish oil', 'cod liver oil', 'probiotics', 'collagen supplement', 'biotin', 'hair skin nails vitamins', 'glucosamine', 'turmeric curcumin', 'ashwagandha', 'melatonin', 'apple cider vinegar gummies', 'gummy vitamins', 'prenatal vitamins', 'folic acid', 'coq10', 'spirulina', 'black seed oil', 'moringa', 'elderberry', 'immune support', 'electrolytes tablets', 'fiber supplement', 'weight loss supplement'],
    brands: ['centrum', 'nature made', 'solgar', 'now foods', 'natures bounty', 'vitabiotics', 'jamieson', 'garden of life', 'swisse', 'blackmores', 'natrol', 'vitafusion', 'olly', 'doctors best', 'nordic naturals', 'holland and barrett', 'puritans pride', 'sports research', 'nature way', 'kirkland'],
    brandTypes: ['vitamins'],
  },
  'Pharmacy > First Aid & Care': {
    types: ['first aid kit', 'bandages', 'adhesive bandages', 'gauze', 'medical tape', 'antiseptic', 'antiseptic cream', 'hand sanitizer', 'face masks medical', 'disposable gloves', 'cotton balls', 'cotton swabs', 'elastic bandage', 'wound care', 'burn cream', 'insect bite relief', 'pain relief patch', 'muscle rub', 'eye drops', 'ear drops', 'nasal spray', 'saline spray', 'cough drops', 'throat lozenges', 'incontinence pads', 'adult diapers', 'sanitary pads', 'tampons', 'menstrual cup', 'pregnancy test', 'ovulation test', 'condoms', 'lubricant', 'foot care', 'corn removal', 'blister plasters', 'scar gel', 'lice treatment'],
    brands: ['dettol', 'savlon', 'johnson and johnson', 'band aid', 'hansaplast', 'voltaren', 'deep heat', 'tiger balm', 'always', 'whisper', 'kotex', 'durex', 'tena', 'clearblue', 'vicks', 'strepsils', 'betadine', 'mederma', 'scholl', 'lifebuoy'],
    brandTypes: ['care'],
  },
};

function slug(s) {
  return s.toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
function titleCase(s) { return s.replace(/\b\w/g, c => c.toUpperCase()); }

function build(existing) {
  const keys = new Set(existing.map(c => c.key));
  const searches = new Set(existing.map(c => c.category.toLowerCase().trim()));
  const added = [];
  for (const [pair, list] of Object.entries(LISTS)) {
    const [broadCategory, subCategory] = pair.split(' > ');
    const terms = [...(list.types ?? [])];
    for (const brand of list.brands ?? []) for (const t of list.brandTypes ?? ['']) terms.push(`${brand} ${t}`.trim());
    for (const raw of terms) {
      const category = raw.replace(/\s+/g, ' ').trim().toLowerCase();
      if (!category || searches.has(category)) continue;
      let key = `x-${slug(category)}`;
      if (keys.has(key)) key = `x-${slug(subCategory)}-${slug(category)}`;
      if (keys.has(key)) continue;
      keys.add(key);
      searches.add(category);
      added.push({ key, label: titleCase(category), category, broadCategory, subCategory, count: COUNT, platforms: PLATFORMS });
    }
  }
  return added;
}

if (require.main === module) {
  const catalog = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const added = build(catalog.categories);
  const bySub = {};
  for (const a of added) bySub[`${a.broadCategory} > ${a.subCategory}`] = (bySub[`${a.broadCategory} > ${a.subCategory}`] ?? 0) + 1;
  console.log(`${catalog.categories.length} existing categories, ${added.length} to add`);
  for (const [k, n] of Object.entries(bySub)) console.log(`  ${k}: ${n}`);
  if (!process.argv.includes('--dry-run')) {
    catalog.categories.push(...added);
    fs.writeFileSync(FILE, JSON.stringify(catalog, null, 2) + '\n');
    console.log(`written ${FILE} (${catalog.categories.length} categories)`);
  }
}

module.exports = { LISTS, build };
