// One sync run: Shopify orders (full history once, then changes), the live catalog,
// all Skio subscriptions, then recompute the dashboard data.
import * as shopify from './shopify.js';
import { allSubscriptions } from './skio.js';
import { computeAll } from './compute.js';
import { toLocalString } from './time.js';

const { getState, setState, sleep } = shopify;
const BATCH = 80;

export async function runSync(env, { maxWaitMs = 10 * 60 * 1000 } = {}) {
  const db = env.DB;
  const started = new Date().toISOString();
  const log = await db.prepare('INSERT INTO sync_log (started_at, ok, message) VALUES (?, 0, ?) RETURNING id').bind(started, 'running').first();
  const notes = [];
  try {
    const token = await shopify.getToken(env, db);
    let tz = await getState(db, 'shop_timezone');
    if (!tz) { tz = await shopify.shopTimezone(env, token); await setState(db, 'shop_timezone', tz); }

    // 1. Orders
    if ((await getState(db, 'backfill_done')) !== '1') {
      const done = await backfill(env, db, token, tz, maxWaitMs, notes);
      if (!done) { await finish(db, log.id, true, notes.join(' ')); return { ok: true, pending: true, notes }; }
    } else {
      const since = await getState(db, 'orders_watermark');
      let n = 0;
      for await (const page of shopify.ordersUpdatedSince(env, token, since)) { await saveOrders(db, page, tz); n += page.length; }
      await setState(db, 'orders_watermark', new Date(Date.parse(started) - 2 * 3600 * 1000).toISOString());
      notes.push(`${n} new or changed orders.`);
    }

    // 2. Live catalog SKUs (to tell which SKUs were deleted)
    const live = await shopify.liveSkus(env, token);
    await db.prepare('DELETE FROM live_skus').run();
    await runBatched(db, [...live].map((s) => db.prepare('INSERT OR IGNORE INTO live_skus (sku) VALUES (?)').bind(s)));

    // 3. Skio subscriptions
    const { subscriptions, upsellFlagAvailable } = await allSubscriptions(env);
    const changed = await saveSubscriptions(db, subscriptions, started);
    notes.push(`${subscriptions.length} subscriptions (${changed} changed).`);
    if (!upsellFlagAvailable) notes.push('Skio did not return the one-time upsell flag; upsell lines count as products.');

    // 4. Recompute
    await recompute(env);
    await finish(db, log.id, true, notes.join(' '));
    return { ok: true, notes };
  } catch (e) {
    await finish(db, log.id, false, String(e && e.message || e).slice(0, 1000));
    throw e;
  }
}

async function backfill(env, db, token, tz, maxWaitMs, notes) {
  let id = await getState(db, 'bulk_id');
  if (!id) {
    id = await shopify.startBulkOrders(env, token);
    await setState(db, 'bulk_id', id);
    await setState(db, 'bulk_started', new Date().toISOString());
  }
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const st = await shopify.bulkStatus(env, token, id);
    if (st.status === 'COMPLETED') {
      const orders = st.url ? await shopify.readBulkOrders(st.url) : [];
      await saveOrders(db, orders, tz);
      const startedAt = await getState(db, 'bulk_started');
      await setState(db, 'orders_watermark', new Date(Date.parse(startedAt) - 2 * 3600 * 1000).toISOString());
      await setState(db, 'backfill_done', '1');
      await db.prepare("DELETE FROM state WHERE key IN ('bulk_id')").run();
      notes.push(`Loaded full order history: ${orders.length} orders.`);
      return true;
    }
    if (['FAILED', 'CANCELED', 'EXPIRED'].includes(st.status)) {
      await db.prepare("DELETE FROM state WHERE key IN ('bulk_id')").run();
      throw new Error(`Shopify full export ${st.status.toLowerCase()} (${st.errorCode || 'no code'}); it will restart next run.`);
    }
    if (Date.now() > deadline) { notes.push(`Full order history is still exporting in Shopify (${st.objectCount || 0} records so far).`); return false; }
    await sleep(10000);
  }
}

async function saveOrders(db, orders, tz) {
  const stmts = [];
  for (const o of orders) {
    stmts.push(db.prepare(`INSERT INTO orders (id, name, created_at, local_time, updated_at, customer_key, tags, cancelled_at, test)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, updated_at=excluded.updated_at,
      customer_key=excluded.customer_key, tags=excluded.tags, cancelled_at=excluded.cancelled_at, test=excluded.test`)
      .bind(o.id, o.name, o.createdAt, toLocalString(o.createdAt, tz), o.updatedAt, o.customerKey, o.tags, o.cancelledAt, o.test ? 1 : 0));
    stmts.push(db.prepare('DELETE FROM order_lines WHERE order_id = ?').bind(o.id));
    for (const l of o.lines) {
      stmts.push(db.prepare(`INSERT INTO order_lines (id, order_id, sku, title, quantity, unit_price, discount, variant_deleted)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(l.id, o.id, l.sku, l.title, l.quantity, l.unitPrice, l.discount, l.variantDeleted ? 1 : 0));
    }
  }
  await runBatched(db, stmts);
}

async function saveSubscriptions(db, subs, now) {
  const prev = new Map((await db.prepare('SELECT id, last_sig FROM subscriptions').all()).results.map((r) => [r.id, r.last_sig]));
  const stmts = [];
  let changed = 0;
  for (const s of subs) {
    const current = s.lines.filter((l) => !l.removedAt).map((l) => `${l.sku}×${l.quantity}@${l.price}`).sort();
    const sig = `${s.status}|${current.join(',')}`;
    if (prev.get(s.id) !== sig) {
      changed += 1;
      stmts.push(db.prepare('INSERT OR IGNORE INTO subscription_history (subscription_id, seen_at, status, lines) VALUES (?, ?, ?, ?)')
        .bind(s.id, now, s.status, JSON.stringify(current)));
    }
    stmts.push(db.prepare(`INSERT INTO subscriptions (id, platform_id, status, status_context, created_at, cancelled_at, cycles_completed,
      customer_key, billing_interval, billing_interval_count, last_sig, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, status_context=excluded.status_context, cancelled_at=excluded.cancelled_at,
      cycles_completed=excluded.cycles_completed, customer_key=excluded.customer_key, billing_interval=excluded.billing_interval,
      billing_interval_count=excluded.billing_interval_count, last_sig=excluded.last_sig, synced_at=excluded.synced_at`)
      .bind(s.id, s.platformId, s.status, s.statusContext, s.createdAt, s.cancelledAt, s.cyclesCompleted, s.customerKey,
        s.interval, s.intervalCount, sig, now));
    stmts.push(db.prepare('DELETE FROM subscription_lines WHERE subscription_id = ?').bind(s.id));
    for (const l of s.lines) {
      stmts.push(db.prepare(`INSERT INTO subscription_lines (id, subscription_id, sku, title, quantity, price, created_at, removed_at, is_one_time_upsell)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(l.id, s.id, l.sku, l.title, l.quantity, l.price, l.createdAt, l.removedAt,
        l.isOneTimeUpsell == null ? null : l.isOneTimeUpsell ? 1 : 0));
    }
  }
  await runBatched(db, stmts);
  return changed;
}

/** Reads everything stored, recomputes every dataset and saves it for the page. */
export async function recompute(env) {
  const db = env.DB;
  const [ordersRes, linesRes, subsRes, subLinesRes, mapRes, liveRes] = await db.batch([
    db.prepare('SELECT id, name, local_time, customer_key, tags, cancelled_at, test FROM orders'),
    db.prepare('SELECT order_id, sku, title, quantity, unit_price, discount, variant_deleted FROM order_lines'),
    db.prepare('SELECT id, status, created_at, cancelled_at, cycles_completed, customer_key FROM subscriptions'),
    db.prepare('SELECT subscription_id, sku, title, quantity, price, removed_at, is_one_time_upsell FROM subscription_lines'),
    db.prepare('SELECT sku, family, bottles FROM sku_map'),
    db.prepare('SELECT sku FROM live_skus'),
  ]);
  const orders = new Map();
  for (const o of ordersRes.results) {
    // Shopify test orders are not real sales.
    const tags = o.test ? `${o.tags ? o.tags + ', ' : ''}TEST` : o.tags || '';
    orders.set(o.id, { name: o.name, localTime: o.local_time, email: o.customer_key, tags, cancelledAt: o.cancelled_at, lines: [] });
  }
  for (const l of linesRes.results) {
    const o = orders.get(l.order_id);
    if (o) o.lines.push({ sku: l.sku, title: l.title, quantity: l.quantity, unitPrice: l.unit_price, discount: l.discount, variantDeleted: !!l.variant_deleted });
  }
  const subs = new Map(subsRes.results.map((s) => [s.id, { id: s.id, status: s.status, createdAt: s.created_at, cancelledAt: s.cancelled_at, cyclesCompleted: s.cycles_completed, email: s.customer_key, lines: [] }]));
  for (const l of subLinesRes.results) {
    const s = subs.get(l.subscription_id);
    if (s) s.lines.push({ sku: l.sku, title: l.title, quantity: l.quantity, price: l.price, removedAt: l.removed_at, isOneTimeUpsell: l.is_one_time_upsell === 1 });
  }
  const overrides = new Map(mapRes.results.map((r) => [r.sku, { family: r.family, bottles: r.bottles || 1, naming: 'manual' }]));
  const now = new Date();
  const out = computeAll({ orders: [...orders.values()], subscriptions: [...subs.values()], now, overrides,
    liveSkus: liveRes.results.length ? new Set(liveRes.results.map((r) => r.sku)) : null });
  const at = now.toISOString();
  await db.batch(Object.entries(out).map(([name, value]) =>
    db.prepare('INSERT INTO datasets (name, json, computed_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET json=excluded.json, computed_at=excluded.computed_at')
      .bind(name, JSON.stringify(value), at)));
  return at;
}

async function runBatched(db, stmts) {
  for (let i = 0; i < stmts.length; i += BATCH) await db.batch(stmts.slice(i, i + BATCH));
}

async function finish(db, id, ok, message) {
  await db.prepare('UPDATE sync_log SET finished_at = ?, ok = ?, message = ? WHERE id = ?').bind(new Date().toISOString(), ok ? 1 : 0, message, id).run();
  await db.prepare('DELETE FROM sync_log WHERE id < ? - 200').bind(id).run();
}
