// Daily sync, run by GitHub Actions (.github/workflows/sync.yml).
// 1. Reads the full Shopify order history (one bulk export) and the live catalog.
// 2. Reads every Skio subscription, active and cancelled.
// 3. Recalculates every table and saves it, compressed, to the Cloudflare D1 database,
//    where the dashboard page reads it. Also records subscription changes and a sync log.
// It only reads from Shopify and Skio; it never changes anything there.
import { gzipSync } from 'node:zlib';
import * as shopify from '../src/shopify.js';
import { allSubscriptions } from '../src/skio.js';
import { computeAll } from '../src/compute.js';
import { toLocalString } from '../src/time.js';
import { d1, insertMany } from '../src/d1rest.js';

const env = process.env;
const REQUIRED = ['SHOP_DOMAIN', 'SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET', 'SKIO_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'D1_DATABASE_ID'];
const missing = REQUIRED.filter((k) => !env[k]);
if (missing.length) { console.error(`Missing settings: ${missing.join(', ')}`); process.exit(1); }

const started = new Date();
const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);

async function main() {
  const notes = [];
  // ---- Shopify ----
  const token = await shopify.getToken(env);
  const tz = await shopify.shopTimezone(env, token);
  log(`Store time zone: ${tz}.`);

  // Preflight: name exactly what's missing before the bulk export (which only says ACCESS_DENIED).
  const inst = await shopify.gql(env, token, '{ currentAppInstallation { accessScopes { handle } } }');
  const granted = inst.currentAppInstallation.accessScopes.map((s) => s.handle);
  log(`Shopify permissions granted to the app: ${granted.join(', ') || '(none)'}`);
  const needed = ['read_orders', 'read_all_orders', 'read_products', 'read_customers'];
  const lacking = needed.filter((s) => !granted.includes(s) && !(s === 'read_orders' && granted.includes('write_orders')) && !(s === 'read_products' && granted.includes('write_products')) && !(s === 'read_customers' && granted.includes('write_customers')));
  if (lacking.length) throw new Error(`The Shopify app is missing these permissions: ${lacking.join(', ')}. Add them in a new app version in the Dev Dashboard, release it, and approve the update in Shopify admin.`);
  const probe = (fields) => shopify.gql(env, token, `{ orders(first: 1, sortKey: CREATED_AT) { nodes { ${fields} } } }`);
  await probe('id name createdAt cancelledAt test tags lineItems(first: 1) { nodes { sku name quantity variant { id } originalUnitPriceSet { shopMoney { amount } } totalDiscountSet { shopMoney { amount } } } }');
  try { await probe('id customer { id }'); }
  catch (e) { throw new Error(`Shopify won't share the customer on orders (needed to link renewals to first orders). Check that the app has the read_customers scope and Protected customer data access (Dev Dashboard > Settings > Access requests). Details: ${e.message}`); }
  log('Permission check passed. Starting the full order export…');
  const bulkId = await shopify.startBulkOrders(env, token);
  let st;
  for (let waited = 0; ; waited += 10) {
    st = await shopify.bulkStatus(env, token, bulkId);
    if (st.status === 'COMPLETED') break;
    if (['FAILED', 'CANCELED', 'EXPIRED'].includes(st.status)) throw new Error(`Shopify order export ${st.status.toLowerCase()} (${st.errorCode || 'no code'})`);
    if (waited > 40 * 60) throw new Error('Shopify order export took more than 40 minutes');
    if (waited % 60 === 0) log(`Export ${st.status.toLowerCase()}, ${st.objectCount || 0} records so far`);
    await shopify.sleep(10000);
  }
  const rawOrders = st.url ? await shopify.readBulkOrders(st.url) : [];
  log(`${rawOrders.length} orders read`);
  const live = await shopify.liveSkus(env, token);
  log(`${live.size} SKUs in the catalog now`);

  // ---- Skio ----
  const { subscriptions, upsellFlagAvailable } = await allSubscriptions(env);
  log(`${subscriptions.length} Skio subscriptions read`);
  if (!upsellFlagAvailable) notes.push('Skio did not return the one-time upsell flag; upsell lines count as products.');

  // ---- what people set in the dashboard, and what we saw last time ----
  const map = await d1(env, 'SELECT sku, family, bottles FROM sku_map');
  const overrides = new Map(map.map((r) => [r.sku, { family: r.family, bottles: r.bottles || 1, naming: 'manual' }]));
  const prevRow = (await d1(env, "SELECT value FROM state WHERE key = 'subscription_sigs'"))[0];
  const prev = prevRow ? JSON.parse(prevRow.value) : {};

  // ---- subscription change history ----
  const sigs = {};
  const changes = [];
  for (const s of subscriptions) {
    const current = s.lines.filter((l) => !l.removedAt).map((l) => `${l.sku}×${l.quantity}@${l.price}`).sort();
    const sig = `${s.status}|${current.join(',')}`;
    sigs[s.id] = sig;
    if (prev[s.id] !== sig) changes.push([s.id, started.toISOString(), s.status, JSON.stringify(current)]);
  }
  await insertMany(env, 'subscription_history', ['subscription_id', 'seen_at', 'status', 'lines'], changes, { orIgnore: true });
  await d1(env, "INSERT INTO state (key, value) VALUES ('subscription_sigs', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(sigs)]);
  notes.push(`${rawOrders.length} orders, ${subscriptions.length} subscriptions (${changes.length} changed since the last sync).`);

  // ---- recalculate ----
  const orders = rawOrders.map((o) => ({
    name: o.name, localTime: toLocalString(o.createdAt, tz), email: o.customerKey,
    tags: o.test ? `${o.tags ? o.tags + ', ' : ''}TEST` : o.tags, // Shopify test orders are not real sales
    cancelledAt: o.cancelledAt, lines: o.lines,
  }));
  const subs = subscriptions.map((s) => ({ id: s.id, status: s.status, createdAt: s.createdAt, cancelledAt: s.cancelledAt,
    cyclesCompleted: s.cyclesCompleted, email: s.customerKey, lines: s.lines }));
  const now = new Date();
  const data = computeAll({ orders, subscriptions: subs, now, overrides, liveSkus: live });
  if (data.unmapped.length) notes.push(`${data.unmapped.length} SKU(s) need mapping.`);

  const payload = gzipSync(Buffer.from(JSON.stringify({ computed_at: now.toISOString(), data }))).toString('base64');
  await d1(env, "INSERT INTO datasets (name, json, computed_at) VALUES ('dashboard', ?, ?) ON CONFLICT(name) DO UPDATE SET json = excluded.json, computed_at = excluded.computed_at",
    [payload, now.toISOString()]);
  log(`Saved dashboard data (${Math.round(payload.length / 1024)} KB compressed)`);
  return notes.join(' ');
}

main().then(async (message) => {
  await d1(env, 'INSERT INTO sync_log (started_at, finished_at, ok, message) VALUES (?, ?, 1, ?)', [started.toISOString(), new Date().toISOString(), message]);
  log(`Done. ${message}`);
}).catch(async (e) => {
  const msg = String((e && e.message) || e).slice(0, 1000);
  console.error(msg);
  try { await d1(env, 'INSERT INTO sync_log (started_at, finished_at, ok, message) VALUES (?, ?, 0, ?)', [started.toISOString(), new Date().toISOString(), msg]); } catch {}
  process.exit(1);
});
