// Checks that the app's calculations reproduce the original dashboard exactly.
// Usage: node test/parity.mjs <orders_export.csv> <skio_subscriptions.csv> <reference_dir>
// The exports contain customer data: keep them out of the repository.
import fs from 'node:fs';
import path from 'node:path';
import Papa from 'papaparse';
import { computeAll } from '../src/compute.js';
import { toLocalString } from '../src/time.js';

const [ordersCsv, subsCsv, refDir] = process.argv.slice(2);
const read = (f) => Papa.parse(fs.readFileSync(f, 'utf8'), { header: true, skipEmptyLines: true }).data;
const num = (v) => (v === '' || v == null ? null : Number(v));

// Shopify CSV: one row per line item; order fields only on the first row.
const byName = new Map();
let tzChecked = 0, tzBad = 0;
for (const r of read(ordersCsv)) {
  let o = byName.get(r.Name);
  if (!o) { o = { name: r.Name, lines: [] }; byName.set(r.Name, o); }
  if (r['Financial Status']) {
    const iso = new Date(r['Created at'].replace(' ', 'T').replace(/ ([+-]\d\d)(\d\d)$/, '$1:$2')).toISOString();
    o.localTime = toLocalString(iso, 'America/New_York');
    tzChecked += 1; if (o.localTime !== r['Created at'].slice(0, 19)) tzBad += 1;
    o.email = r.Email || null; o.tags = r.Tags || ''; o.cancelledAt = r['Cancelled at'] || null;
  }
  o.lines.push({ sku: r['Lineitem sku'] || null, title: r['Lineitem name'], quantity: num(r['Lineitem quantity']) || 0,
    unitPrice: num(r['Lineitem price']) || 0, discount: num(r['Lineitem discount']) || 0, variantDeleted: false });
}
const orders = [...byName.values()];

const subById = new Map();
for (const r of read(subsCsv)) {
  let s = subById.get(r.subscriptionId);
  if (!s) {
    s = { id: r.subscriptionId, status: r.status, createdAt: r.createdAt, cancelledAt: r.cancelledAt || null,
      cyclesCompleted: num(r.cyclesCompleted), email: r.storefrontUserEmail, lines: [] };
    subById.set(r.subscriptionId, s);
  }
  s.lines.push({ sku: r.subscriptionLineProductVariantSku || null, quantity: num(r.subscriptionLineQuantity) || 0,
    price: num(r.subscriptionLinePrice) || 0, removedAt: null, isOneTimeUpsell: String(r.subscriptionLineIsOneTimeUpsell).toLowerCase() === 'true' });
}

const out = computeAll({ orders, subscriptions: [...subById.values()], now: new Date('2026-12-07T00:00:00Z'),
  periodEnd: new Date('2026-12-08T00:00:00Z') });
console.log(`time zone check: ${tzChecked - tzBad}/${tzChecked} order times match the store's local time`);

// ---- compare with the reference JSON the original dashboard uses ----
const KEYS = { monthly: ['family', 'month'], cohorts: ['family', 'cohort'], families: ['family'], revenue_cohorts: ['family', 'cohort'], sku_master: ['sku'] };
const SKIP = { sku_master: ['shopify_status'], revenue_cohorts: ['o13plus'] }; // shopify_status came from the sales report (the app reads it from Shopify); the 13+ total column was dropped
let bad = 0;
for (const [name, keys] of Object.entries(KEYS)) {
  const ref = JSON.parse(fs.readFileSync(path.join(refDir, `${name}.json`), 'utf8')).rows;
  const mine = new Map(out[name].map((r) => [keys.map((k) => r[k]).join('|'), r]));
  let diffs = 0;
  for (const r of ref) {
    const k = keys.map((kk) => r[kk]).join('|');
    const m = mine.get(k);
    if (!m) { diffs++; if (diffs <= 5) console.log(`  ${name}: missing row ${k}`); continue; }
    for (const [f, v] of Object.entries(r)) {
      if ((SKIP[name] || []).includes(f)) continue;
      const w = m[f];
      const same = (v == null && w == null) || v === w || (typeof v === 'number' && typeof w === 'number' && Math.abs(v - w) <= 0.011);
      if (!same) { diffs++; if (diffs <= 8) console.log(`  ${name} ${k} ${f}: reference ${JSON.stringify(v)} vs app ${JSON.stringify(w)}`); }
    }
    mine.delete(k);
  }
  if (mine.size) { diffs += mine.size; console.log(`  ${name}: ${mine.size} extra rows, e.g. ${[...mine.keys()].slice(0, 3)}`); }
  console.log(`${name}: ${ref.length} rows, ${diffs} differences`);
  bad += diffs;
}
console.log(`unmapped SKUs found: ${out.unmapped.length}`, out.unmapped.slice(0, 5).map((u) => u.sku));
process.exit(bad ? 1 : 0);
