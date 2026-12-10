// Maps any SKU — current or deleted — to a product family and a number of bottles.
// Rules first; a manual override table (sku_map in the database) wins over the rules.

export const FAMILY = {
  ashwagandha: 'Ashwagandha', berberine: 'Berberine', coq10: 'CoQ10',
  melatonin: 'Melatonin', magnesium: 'Magnesium Glycinate',
  'magnesium-glycinate': 'Magnesium Glycinate', lcarnitine: 'L-Carnitine',
  probiotics: 'Probiotics', 'turmeric-ginger': 'Turmeric & Ginger',
  'menopause-complex': 'Menopause Complex', nad: 'NAD+',
  'glucosamine-complex-plus': 'Glucosamine Complex Plus',
  'mushroom-complex': 'Mushroom Complex', 'vitamin-d3k2': 'Vitamin D3+K2',
  'omega3-fish-oil': 'Omega 3 Fish Oil', ltheanine: 'L-Theanine',
  fbalance: 'FemBalance', 'glp-1': 'GLP-1 Support Complex',
  resveratrol: 'Resveratrol', multivitamins: 'Daily Multivitamin',
  'creatine-monohydrate': 'Creatine Monohydrate', 'hair-growth-complex': 'Hair Growth Complex',
  'multi-collagen': 'Multi Collagen', colon: 'Colon Flush Pro+', greens: 'Power Greens',
  'bundle-fatburn': 'Fat-Burn Reset Stack (bundle)', 'bundle-cortisol': 'Cortisol Defense Set (bundle)',
  'bundle-sleep': 'Deep Sleep Stack (bundle)', 'bundle-menopause': 'Menopause Control Kit (bundle)',
};

// Placeholder SKUs seen on a handful of early orders
const SPECIAL = { SKU2: ['Melatonin', 1], SKU3: ['Melatonin', 2] };

// SKUs that are not products (gifts, inserts, shipping). Never listed as "unmapped".
const NOT_PRODUCT = [
  /^biovitals-/i, /^shipping( protection)?$/i, /^ebook/i, /-gift$/i, /^pill-holder$/i, /^bio-box/i,
];

export const isNotProduct = (sku) => typeof sku === 'string' && NOT_PRODUCT.some((r) => r.test(sku.trim()));

const ALL_FAMILIES = [...new Set(Object.values(FAMILY))];

/**
 * @returns {{family: string|null, bottles: number, naming: string|null}}
 * naming: 'bio- SKU' | 'older 645… SKU' | 'bundle SKU' | 'placeholder SKU' | 'no SKU' | 'manual'
 */
export function parseSku(sku, lineName, overrides) {
  if (overrides && typeof sku === 'string' && overrides.has(sku)) {
    const o = overrides.get(sku);
    if (!o.family) return { family: null, bottles: 0, naming: null }; // marked "not a product"
    return { family: o.family, bottles: o.bottles, naming: o.naming || namingOf(sku) };
  }
  if (typeof sku !== 'string' || !sku) {
    if (typeof lineName === 'string' && lineName.includes(' - ')) {
      const [base, variant] = lineName.split(/ - (.*)/s);
      const m = /^(\d+)/.exec(variant);
      for (const fam of ALL_FAMILIES) {
        if (base.startsWith(fam.split(' (')[0])) return { family: fam, bottles: m ? +m[1] : 1, naming: 'no SKU' };
      }
    }
    return { family: null, bottles: 0, naming: null };
  }
  if (SPECIAL[sku]) return { family: SPECIAL[sku][0], bottles: SPECIAL[sku][1], naming: 'placeholder SKU' };
  let s = sku.toLowerCase();
  const naming = namingOf(sku);
  s = s.replace(/^bio-/, '');
  const m = /-?x(\d+)$/.exec(s);
  const bottles = m ? +m[1] : 1;
  s = s.replace(/-?x\d+$/, '').replace(/-6453387153\d\d$/, '');
  const fam = FAMILY[s];
  return fam ? { family: fam, bottles, naming } : { family: null, bottles: 0, naming: null };
}

function namingOf(sku) {
  const s = sku.toLowerCase();
  return s.startsWith('bio-') ? 'bio- SKU' : s.startsWith('bundle-') ? 'bundle SKU' : 'older 645… SKU';
}

export const familyList = () => ALL_FAMILIES.slice();
