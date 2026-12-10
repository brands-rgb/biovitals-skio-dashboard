// Builds a SQL file that loads the Shopify and Skio CSV exports into a LOCAL test database.
// Usage: node test/seed-local.mjs <orders_export.csv> <skio_subscriptions.csv> > test/local-seed.sql
// Contains customer data: the output is git-ignored and must never be committed.
import fs from 'node:fs';
import Papa from 'papaparse';
const [ordersCsv, subsCsv] = process.argv.slice(2);
const read = (f) => Papa.parse(fs.readFileSync(f, 'utf8'), { header: true, skipEmptyLines: true }).data;
const q = (v) => (v == null || v === '' ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const out = [];
let lineNo = 0;
for (const r of read(ordersCsv)) {
  const id = `order/${r.Name}`;
  if (r['Financial Status']) {
    const iso = new Date(r['Created at'].replace(' ', 'T').replace(/ ([+-]\d\d)(\d\d)$/, '$1:$2')).toISOString();
    out.push(`INSERT INTO orders (id,name,created_at,local_time,updated_at,customer_key,tags,cancelled_at,test) VALUES (${q(id)},${q(r.Name)},${q(iso)},${q(r['Created at'].slice(0, 19))},${q(iso)},${q((r.Email || '').toLowerCase() || null)},${q(r.Tags)},${q(r['Cancelled at'])},0);`);
  }
  out.push(`INSERT INTO order_lines (id,order_id,sku,title,quantity,unit_price,discount,variant_deleted) VALUES (${q('line/' + ++lineNo)},${q(id)},${q(r['Lineitem sku'])},${q(r['Lineitem name'])},${Number(r['Lineitem quantity']) || 0},${Number(r['Lineitem price']) || 0},${Number(r['Lineitem discount']) || 0},0);`);
}
const seen = new Set();
for (const r of read(subsCsv)) {
  if (!seen.has(r.subscriptionId)) {
    seen.add(r.subscriptionId);
    out.push(`INSERT INTO subscriptions (id,platform_id,status,created_at,cancelled_at,cycles_completed,customer_key) VALUES (${q(r.subscriptionId)},${q(r.subscriptionShopifyId)},${q(r.status)},${q(r.createdAt)},${q(r.cancelledAt)},${q(Number(r.cyclesCompleted))},${q(r.storefrontUserEmail)});`);
  }
  out.push(`INSERT INTO subscription_lines (id,subscription_id,sku,title,quantity,price,removed_at,is_one_time_upsell) VALUES (${q(r.subscriptionLineId)},${q(r.subscriptionId)},${q(r.subscriptionLineProductVariantSku)},${q(r.subscriptionLineProductVariantTitle)},${Number(r.subscriptionLineQuantity) || 0},${Number(r.subscriptionLinePrice) || 0},NULL,${String(r.subscriptionLineIsOneTimeUpsell).toLowerCase() === 'true' ? 1 : 0});`);
}
out.push(`INSERT OR REPLACE INTO state (key,value) VALUES ('backfill_done','1');`);
process.stdout.write(out.join('\n') + '\n');
