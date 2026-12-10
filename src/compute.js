// Turns stored orders and subscriptions into the dashboard's datasets.
// Pure functions: no database or network access, so the same code runs in the
// Worker and in the local test that compares it with the original exports.
import { parseSku, isNotProduct } from './skumap.js';

const EXCLUDE_TAG = /(?:^|,\s*)(?:test|ignore)(?:\s*,|$)/i;
const ORDER_NO = /Subscription Order: (\d+)/;
const MAXN = 12; // order numbers 2..12 get their own column, then a 13+ total, then 13..max

// ---------- small helpers ----------
// Python's round() rounds halves to even; match it so figures agree with the original build.
function roundHalfEven(x, d = 0) {
  if (x == null || !Number.isFinite(x)) return null;
  const f = 10 ** d;
  const v = x * f;
  const r = Math.round(v);
  const isHalf = Math.abs(Math.abs(v - Math.trunc(v)) - 0.5) < 1e-9;
  const out = isHalf ? (Math.trunc(v) % 2 === 0 ? Math.trunc(v) : Math.trunc(v) + Math.sign(v)) : r;
  return out / f;
}
const r2 = (x) => roundHalfEven(x, 2);
const mean = (arr) => {
  const v = arr.filter((x) => x != null && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const ym = (d) => d.toISOString().slice(0, 7);
function addMonths(date, k) {
  const y = date.getUTCFullYear(), m = date.getUTCMonth() + k;
  const ty = y + Math.floor(m / 12), tm = ((m % 12) + 12) % 12;
  const dim = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return new Date(Date.UTC(ty, tm, Math.min(date.getUTCDate(), dim), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()));
}
function monthRange(first, last) {
  const out = [];
  let [y, m] = first.split('-').map(Number);
  const [ly, lm] = last.split('-').map(Number);
  while (y < ly || (y === ly && m <= lm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
  return out;
}
const key = (...a) => a.join('\u0001');

/**
 * @param {object} input
 *   orders: [{id, name, localTime:'YYYY-MM-DD HH:MM:SS', email, tags:string, cancelledAt, lines:[{sku, title, quantity, unitPrice, discount, variantDeleted}]}]
 *   subscriptions: [{id, status, createdAt:ISO, cancelledAt:ISO|null, cyclesCompleted, email, lines:[{sku, quantity, price, removedAt, isOneTimeUpsell?}]}]
 *   now: Date, overrides: Map<sku,{family,bottles}>, liveSkus: Set<sku>|null
 */
export function computeAll({ orders, subscriptions, now, periodEnd = now, overrides = new Map(), liveSkus = null }) {
  const nowMonth = ym(now);

  // ---------- order lines ----------
  const all = [];
  for (const o of orders) {
    const tags = o.tags || '';
    const excluded = !!o.cancelledAt || EXCLUDE_TAG.test(tags);
    let orderType = 'One-time';
    if (tags.includes('Subscription First Order')) orderType = 'Subscription first order';
    if (tags.includes('Subscription Recurring Order')) orderType = 'Subscription renewal';
    const n = ORDER_NO.exec(tags);
    const orderNo = orderType === 'Subscription first order' ? 1 : n ? +n[1] : null;
    for (const l of o.lines) {
      const p = parseSku(l.sku, l.title, overrides);
      const qty = l.quantity || 0;
      const gross = (l.unitPrice || 0) * qty;
      all.push({
        order: o.name, month: o.localTime.slice(0, 7), localTime: o.localTime, email: o.email || null,
        excluded, orderType, orderNo, sku: l.sku || null, title: l.title, variantDeleted: !!l.variantDeleted,
        family: p.family, bpu: p.bottles, naming: p.naming, qty, gross, net: gross - (l.discount || 0), bottles: qty * p.bottles,
      });
    }
  }
  const lines = all.filter((l) => l.family && !l.excluded);

  // ---------- monthly order metrics ----------
  const perOrder = new Map(); // month,family,order → {..}
  for (const l of lines) {
    const k = key(l.month, l.family, l.order);
    let r = perOrder.get(k);
    if (!r) { r = { month: l.month, family: l.family, order: l.order, type: l.orderType, email: l.email, gross: 0, net: 0, bottles: 0 }; perOrder.set(k, r); }
    r.gross += l.gross; r.net += l.net; r.bottles += l.bottles;
  }
  const mon = new Map(); // month,family → row
  const monRow = (month, family) => {
    const k = key(month, family);
    let r = mon.get(k);
    if (!r) {
      r = { month, family, new_subs: 0, cancelled_subs: 0, active_subs_end: 0, orders: 0, customers: 0, gross_sales: 0, net_sales: 0,
        bottles: 0, sub_first_orders: 0, sub_renewal_orders: 0, one_time_orders: 0, bottles_bio_sku: 0, bottles_older_sku: 0, bottles_other_sku: 0,
        _emails: new Set() };
      mon.set(k, r);
    }
    return r;
  };
  for (const o of perOrder.values()) {
    const r = monRow(o.month, o.family);
    r.orders += 1; r.gross_sales += o.gross; r.net_sales += o.net; r.bottles += o.bottles;
    if (o.email) r._emails.add(o.email);
    if (o.type === 'Subscription first order') r.sub_first_orders += 1;
    else if (o.type === 'Subscription renewal') r.sub_renewal_orders += 1;
    else r.one_time_orders += 1;
  }
  for (const l of lines) {
    const r = monRow(l.month, l.family);
    if (l.naming === 'bio- SKU') r.bottles_bio_sku += l.bottles;
    else if (l.naming === 'older 645… SKU') r.bottles_older_sku += l.bottles;
    else r.bottles_other_sku += l.bottles;
  }

  // ---------- subscriptions ----------
  const subs = []; // one row per subscription × family
  const subSkuCounts = new Map();
  for (const s of subscriptions) {
    const byFam = new Map();
    for (const l of s.lines) {
      if (l.removedAt) continue;
      if (l.sku) subSkuCounts.set(l.sku, (subSkuCounts.get(l.sku) || 0) + 1);
      if (l.isOneTimeUpsell) continue;
      const p = parseSku(l.sku, null, overrides);
      if (!p.family) continue;
      byFam.set(p.family, (byFam.get(p.family) || 0) + (l.price || 0) * (l.quantity || 0));
    }
    for (const [family, lineValue] of byFam) {
      subs.push({ id: s.id, family, created: new Date(s.createdAt), cancelled: s.cancelledAt ? new Date(s.cancelledAt) : null,
        cycles: s.cyclesCompleted ?? null, lineValue });
    }
  }

  const firstMonth = [...lines.map((l) => l.month), ...subs.map((s) => ym(s.created))].sort()[0] || nowMonth;
  const months = monthRange(firstMonth, nowMonth);
  const nowEnd = now.getTime();
  const periodEndMs = periodEnd.getTime(); // last moment counted in the monthly subscription counts
  const subsByFam = groupBy(subs, (s) => s.family);
  for (const [family, d] of subsByFam) {
    for (const m of months) {
      const [y, mm] = m.split('-').map(Number);
      const start = Date.UTC(y, mm - 1, 1);
      const end = Math.min(Date.UTC(y, mm, 1) - 1, periodEndMs);
      const r = monRow(m, family);
      for (const s of d) {
        const c = s.created.getTime(), x = s.cancelled ? s.cancelled.getTime() : null;
        if (c >= start && c <= end) r.new_subs += 1;
        if (x != null && x >= start && x <= end) r.cancelled_subs += 1;
        if (c <= end && (x == null || x > end)) r.active_subs_end += 1;
      }
    }
  }
  const monthly = [...mon.values()].map((r) => {
    const { _emails, ...rest } = r;
    rest.customers = _emails.size;
    rest.gross_sales = r2(rest.gross_sales); rest.net_sales = r2(rest.net_sales);
    rest.avg_order_value = rest.orders > 0 ? r2(rest.net_sales / rest.orders) : null;
    rest.partial_month = rest.month === nowMonth;
    return rest;
  }).sort((a, b) => cmp(a.family, b.family) || cmp(a.month, b.month));

  // ---------- subscription cohorts ----------
  const cohorts = [];
  for (const [k, d] of groupBy(subs, (s) => key(s.family, ym(s.created)))) {
    const [family, cohort] = k.split('\u0001');
    const r = { family, cohort, subs: d.length, aoc: r2(mean(d.map((s) => s.cycles))),
      ltv_est: r2(mean(d.map((s) => (s.cycles == null ? null : s.cycles * s.lineValue)))),
      still_active: d.filter((s) => !s.cancelled).length };
    for (const kk of [1, 2, 3, 4, 5, 6, 9, 12]) {
      const due = d.map((s) => addMonths(s.created, kk));
      const eligible = d.map((s, i) => [s, due[i]]).filter(([, t]) => t.getTime() <= nowEnd);
      if (eligible.length === 0 || eligible.length < 0.5 * d.length) { r[`m${kk}`] = null; continue; }
      const alive = eligible.filter(([s, t]) => !s.cancelled || s.cancelled.getTime() > t.getTime()).length;
      r[`m${kk}`] = roundHalfEven((alive / eligible.length) * 100);
    }
    cohorts.push(r);
  }
  cohorts.sort((a, b) => cmp(a.family, b.family) || cmp(a.cohort, b.cohort));

  // ---------- revenue cohorts (by month of the first order) ----------
  const subLines = lines.filter((l) => l.orderNo != null);
  const per = new Map();
  for (const l of subLines) {
    const email = (l.email || '').trim().toLowerCase();
    const k = key(l.family, email, l.order, l.orderNo, l.localTime, l.month);
    let r = per.get(k);
    if (!r) { r = { family: l.family, email, order: l.order, orderNo: l.orderNo, ts: l.localTime, month: l.month, net: 0 }; per.set(k, r); }
    r.net += l.net;
  }
  const perRows = [...per.values()];
  const firsts = perRows.filter((r) => r.orderNo === 1).sort((a, b) => cmp(a.ts, b.ts));
  const firstsBy = groupBy(firsts, (r) => key(r.family, r.email));
  const linked = [], unlinked = [];
  for (const r of perRows.filter((x) => x.orderNo > 1)) {
    const cands = firstsBy.get(key(r.family, r.email)) || [];
    let hit = null;
    for (const f of cands) { if (f.ts <= r.ts) hit = f; else break; }
    (hit ? linked : unlinked).push(hit ? { ...r, cohort: hit.month } : r);
  }
  const topN = linked.reduce((m, r) => Math.max(m, r.orderNo), 0);
  const ncols = [...range(2, MAXN).map((n) => `o${n}`), `o${MAXN + 1}plus`, ...range(MAXN + 1, topN).map((n) => `o${n}`)];
  const rc = new Map();
  for (const [k, d] of groupBy(firsts, (r) => key(r.family, r.month))) {
    const [family, cohort] = k.split('\u0001');
    const row = { family, cohort, first_orders: new Set(d.map((r) => r.order)).size, initial_revenue: sum(d.map((r) => r.net)),
      recurring_revenue: 0, multiplier: null, aoc_revenue: null, renewal_orders: 0 };
    for (const c of ncols) row[c] = 0;
    row._ren = new Set();
    rc.set(k, row);
  }
  for (const r of linked) {
    const row = rc.get(key(r.family, r.cohort));
    row.recurring_revenue += r.net; row._ren.add(r.order);
    row[r.orderNo <= MAXN ? `o${r.orderNo}` : `o${MAXN + 1}plus`] += r.net;
    if (r.orderNo > MAXN) row[`o${r.orderNo}`] += r.net;
  }
  const revenue_cohorts = [...rc.values()].map((row) => {
    const { _ren, ...out } = row;
    out.renewal_orders = _ren.size;
    out.initial_revenue = r2(out.initial_revenue); out.recurring_revenue = r2(out.recurring_revenue);
    for (const c of ncols) out[c] = r2(out[c]);
    out.multiplier = out.initial_revenue > 0 ? r2(out.recurring_revenue / out.initial_revenue) : null;
    out.aoc_revenue = out.multiplier == null ? null : r2(out.multiplier + 1);
    return out;
  }).sort((a, b) => cmp(a.family, b.family) || cmp(a.cohort, b.cohort));

  // ---------- product totals ----------
  const famMap = new Map();
  const famRow = (family) => {
    let r = famMap.get(family);
    if (!r) { r = { family, orders: 0, net_sales: 0, bottles: 0, first_order: null, subscriptions: 0, aoc: 0, active_now: 0, unlinked_renewals: 0, unlinked_revenue: 0, _o: new Set() }; famMap.set(family, r); }
    return r;
  };
  for (const l of lines) {
    const r = famRow(l.family);
    r._o.add(l.order); r.net_sales += l.net; r.bottles += l.bottles;
    if (!r.first_order || l.localTime < r.first_order) r.first_order = l.localTime;
  }
  for (const [family, d] of subsByFam) {
    const r = famRow(family);
    r.subscriptions = new Set(d.map((s) => s.id)).size;
    r.aoc = mean(d.map((s) => s.cycles)) ?? 0;
    r.active_now = d.filter((s) => !s.cancelled).length;
  }
  for (const [family, d] of groupBy(unlinked, (r) => r.family)) {
    const r = famRow(family);
    r.unlinked_renewals = new Set(d.map((x) => x.order)).size;
    r.unlinked_revenue = sum(d.map((x) => x.net));
  }
  const families = [...famMap.values()].map(({ _o, ...r }) => ({
    ...r, orders: _o.size, net_sales: r2(r.net_sales), aoc: r2(r.aoc), unlinked_revenue: r2(r.unlinked_revenue),
    first_order: r.first_order ? r.first_order.slice(0, 10) : '0',
  })).sort((a, b) => b.net_sales - a.net_sales);

  // ---------- SKU master ----------
  const skuAgg = new Map();
  for (const l of all) {
    if (!l.family || !l.sku) continue;
    let r = skuAgg.get(l.sku);
    if (!r) { r = { first: l.localTime, last: l.localTime, orders: new Set(), units: 0, del: 0, live: 0 }; skuAgg.set(l.sku, r); }
    if (l.localTime < r.first) r.first = l.localTime;
    if (l.localTime > r.last) r.last = l.localTime;
    r.orders.add(l.order); r.units += l.qty;
    if (l.variantDeleted) r.del += l.qty; else r.live += l.qty;
  }
  const sku_master = [];
  for (const [sku, r] of skuAgg) {
    const p = parseSku(sku, null, overrides);
    let status = 'Exists in Shopify';
    if (r.del && !r.live) status = 'Deleted from Shopify';
    else if (r.del && r.live) status = 'Partly deleted (an old variant with this SKU was removed)';
    else if (liveSkus && !liveSkus.has(sku)) status = 'Deleted from Shopify';
    sku_master.push({ sku, family: p.family, bottles_per_unit: p.bottles, sku_naming: p.naming, shopify_status: status,
      first_order: r.first.slice(0, 10), last_order: r.last.slice(0, 10), orders: r.orders.size, units: r.units,
      on_skio_subscriptions_now: subSkuCounts.get(sku) || 0 });
  }
  for (const [sku, n] of subSkuCounts) {
    const p = parseSku(sku, null, overrides);
    if (p.family && !skuAgg.has(sku)) {
      sku_master.push({ sku, family: p.family, bottles_per_unit: p.bottles, sku_naming: p.naming,
        shopify_status: liveSkus && !liveSkus.has(sku) ? 'Not in Shopify catalog' : 'Exists in Shopify',
        first_order: null, last_order: null, orders: 0, units: 0, on_skio_subscriptions_now: n });
    }
  }
  sku_master.sort((a, b) => cmp(a.family, b.family) || a.bottles_per_unit - b.bottles_per_unit || cmp(a.sku, b.sku));

  // ---------- SKUs no rule recognises (shown so someone can map them) ----------
  const unm = new Map();
  for (const l of all) {
    if (l.family || !l.sku || isNotProduct(l.sku)) continue;
    let r = unm.get(l.sku);
    if (!r) { r = { sku: l.sku, example_name: l.title || '', units: 0, orders: new Set(), last_seen: l.localTime, on_subscriptions: 0 }; unm.set(l.sku, r); }
    r.units += l.qty; r.orders.add(l.order); if (l.localTime > r.last_seen) r.last_seen = l.localTime;
  }
  for (const s of subscriptions) for (const l of s.lines) {
    if (l.removedAt || !l.sku || isNotProduct(l.sku) || parseSku(l.sku, null, overrides).family) continue;
    let r = unm.get(l.sku);
    if (!r) { r = { sku: l.sku, example_name: l.title || '', units: 0, orders: new Set(), last_seen: '', on_subscriptions: 0 }; unm.set(l.sku, r); }
    r.on_subscriptions += 1;
  }
  const unmapped = [...unm.values()].map((r) => ({ ...r, orders: r.orders.size, last_seen: r.last_seen.slice(0, 10) }))
    .filter((r) => !(overrides.has(r.sku))).sort((a, b) => b.units - a.units);

  return { monthly, cohorts, families, sku_master, revenue_cohorts, unmapped, order_columns: ncols };
}

// ---------- utilities ----------
function groupBy(arr, fn) {
  const m = new Map();
  for (const x of arr) { const k = fn(x); const a = m.get(k); if (a) a.push(x); else m.set(k, [x]); }
  return m;
}
function sum(a) { return a.reduce((s, x) => s + (x || 0), 0); }
function range(a, b) { const o = []; for (let i = a; i <= b; i++) o.push(i); return o; }
function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
