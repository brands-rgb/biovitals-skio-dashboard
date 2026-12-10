// Builds SQL that loads dashboard data computed from CSV exports into a LOCAL test database,
// so the page can be tried with `npm run dev`. Output contains business figures but no
// customer details; it is git-ignored anyway.
// Usage: node test/local-payload.mjs <orders_export.csv> <skio_subscriptions.csv> > test/local-seed.sql
import fs from 'node:fs';
import { gzipSync } from 'node:zlib';
import Papa from 'papaparse';
import { computeAll } from '../src/compute.js';
const [ordersCsv, subsCsv] = process.argv.slice(2);
const read = (f) => Papa.parse(fs.readFileSync(f, 'utf8'), { header: true, skipEmptyLines: true }).data;
const num = (v) => (v === '' || v == null ? 0 : Number(v));
const byName = new Map();
for (const r of read(ordersCsv)) {
  let o = byName.get(r.Name);
  if (!o) { o = { name: r.Name, lines: [] }; byName.set(r.Name, o); }
  if (r['Financial Status']) Object.assign(o, { localTime: r['Created at'].slice(0, 19), email: (r.Email || '').toLowerCase() || null, tags: r.Tags || '', cancelledAt: r['Cancelled at'] || null });
  o.lines.push({ sku: r['Lineitem sku'] || null, title: r['Lineitem name'], quantity: num(r['Lineitem quantity']), unitPrice: num(r['Lineitem price']), discount: num(r['Lineitem discount']), variantDeleted: false });
}
const subs = new Map();
for (const r of read(subsCsv)) {
  let s = subs.get(r.subscriptionId);
  if (!s) { s = { id: r.subscriptionId, status: r.status, createdAt: r.createdAt, cancelledAt: r.cancelledAt || null, cyclesCompleted: num(r.cyclesCompleted), lines: [] }; subs.set(r.subscriptionId, s); }
  s.lines.push({ sku: r.subscriptionLineProductVariantSku || null, quantity: num(r.subscriptionLineQuantity), price: num(r.subscriptionLinePrice), removedAt: null, isOneTimeUpsell: String(r.subscriptionLineIsOneTimeUpsell).toLowerCase() === 'true' });
}
const now = new Date();
const data = computeAll({ orders: [...byName.values()], subscriptions: [...subs.values()], now });
const b64 = gzipSync(Buffer.from(JSON.stringify({ computed_at: now.toISOString(), data }))).toString('base64');
process.stdout.write(`INSERT OR REPLACE INTO datasets (name, json, computed_at) VALUES ('dashboard', '${b64}', '${now.toISOString()}');\n` +
  `INSERT INTO sync_log (started_at, finished_at, ok, message) VALUES ('${now.toISOString()}', '${now.toISOString()}', 1, 'Local test data from CSV exports.');\n`);
