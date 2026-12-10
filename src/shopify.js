// Shopify Admin API: access token (client credentials grant), orders and the live catalog.
// The app must be created in the store's own Dev Dashboard so the client credentials
// grant works (app and store in the same Shopify organization). Tokens last 24 hours.

export const API_VERSION = '2026-10';
// Only for local tests against a mock server; production always talks to the store itself.
const base = (env) => env.TEST_SHOPIFY_BASE || `https://${env.SHOP_DOMAIN}`;

export async function getToken(env, db) {
  const cached = await getState(db, 'shopify_token');
  if (cached) {
    const t = JSON.parse(cached);
    if (t.expires_at > Date.now() + 5 * 60 * 1000) return t.access_token;
  }
  const res = await fetch(`${base(env)}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'client_credentials', client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET }),
  });
  if (!res.ok) throw new Error(`Shopify token request failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  const expiresIn = (j.expires_in || 86399) * 1000;
  await setState(db, 'shopify_token', JSON.stringify({ access_token: j.access_token, expires_at: Date.now() + expiresIn }));
  return j.access_token;
}

export async function gql(env, token, query, variables = {}) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(`${base(env)}/admin/api/${API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 429 || res.status >= 500) { await sleep(2000 * (attempt + 1)); continue; }
    const j = await res.json();
    if (j.errors) {
      const throttled = j.errors.some((e) => e.extensions && e.extensions.code === 'THROTTLED');
      if (throttled) { await sleep(2000 * (attempt + 1)); continue; }
      throw new Error(`Shopify API error: ${JSON.stringify(j.errors).slice(0, 500)}`);
    }
    // Stay under the cost limit: wait if the bucket is running low.
    const t = j.extensions && j.extensions.cost && j.extensions.cost.throttleStatus;
    if (t && t.currentlyAvailable < 300) await sleep(Math.ceil((300 - t.currentlyAvailable) / (t.restoreRate || 50)) * 1000);
    return j.data;
  }
  throw new Error('Shopify API kept throttling; will retry next run');
}

export async function shopTimezone(env, token) {
  const d = await gql(env, token, '{ shop { ianaTimezone } }');
  return d.shop.ianaTimezone;
}

const LINE_FIELDS = `id sku name quantity variant { id }
  originalUnitPriceSet { shopMoney { amount } } totalDiscountSet { shopMoney { amount } }`;
const ORDER_FIELDS = `id name createdAt updatedAt cancelledAt test tags customer { id }`;

/** Orders changed since `sinceIso`, newest changes last. Yields normalised orders page by page. */
export async function* ordersUpdatedSince(env, token, sinceIso) {
  let cursor = null;
  const q = `query($cursor: String, $q: String) {
    orders(first: 20, after: $cursor, sortKey: UPDATED_AT, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { ${ORDER_FIELDS} lineItems(first: 40) { pageInfo { hasNextPage } nodes { ${LINE_FIELDS} } } }
    }
  }`;
  for (;;) {
    const d = await gql(env, token, q, { cursor, q: `updated_at:>='${sinceIso}'` });
    yield d.orders.nodes.map((o) => normaliseOrder(o, o.lineItems.nodes, o.lineItems.pageInfo.hasNextPage));
    if (!d.orders.pageInfo.hasNextPage) break;
    cursor = d.orders.pageInfo.endCursor;
  }
}

// ---------- full history: one bulk operation (needs read_all_orders for orders older than 60 days) ----------
const BULK_QUERY = `{ orders { edges { node { ${ORDER_FIELDS} lineItems { edges { node { ${LINE_FIELDS} } } } } } } }`;

export async function startBulkOrders(env, token) {
  const d = await gql(env, token, `mutation($q: String!) { bulkOperationRunQuery(query: $q) { bulkOperation { id status } userErrors { field message } } }`, { q: BULK_QUERY });
  const r = d.bulkOperationRunQuery;
  if (r.userErrors && r.userErrors.length) throw new Error(`Bulk export refused: ${JSON.stringify(r.userErrors)}`);
  return r.bulkOperation.id;
}

export async function bulkStatus(env, token, id) {
  const d = await gql(env, token, `query($id: ID!) { node(id: $id) { ... on BulkOperation { id status errorCode objectCount url partialDataUrl } } }`, { id });
  return d.node;
}

/** Downloads a finished bulk export and returns normalised orders. */
export async function readBulkOrders(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Bulk download failed (${res.status})`);
  const text = await res.text();
  const orders = new Map();
  const lines = new Map();
  for (const row of text.split('\n')) {
    if (!row) continue;
    const o = JSON.parse(row);
    if (o.__parentId) { const a = lines.get(o.__parentId); if (a) a.push(o); else lines.set(o.__parentId, [o]); }
    else orders.set(o.id, o);
  }
  return [...orders.values()].map((o) => normaliseOrder(o, lines.get(o.id) || [], false));
}

/** Every SKU in the catalog now (archived products included), to tell deleted SKUs apart. */
export async function liveSkus(env, token) {
  const skus = new Set();
  let cursor = null;
  for (;;) {
    const d = await gql(env, token, `query($c: String) { productVariants(first: 250, after: $c) { pageInfo { hasNextPage endCursor } nodes { sku } } }`, { c: cursor });
    for (const v of d.productVariants.nodes) if (v.sku) skus.add(v.sku);
    if (!d.productVariants.pageInfo.hasNextPage) break;
    cursor = d.productVariants.pageInfo.endCursor;
  }
  return skus;
}

function normaliseOrder(o, lineNodes, truncated) {
  return {
    id: o.id, name: o.name, createdAt: o.createdAt, updatedAt: o.updatedAt, cancelledAt: o.cancelledAt || null,
    test: !!o.test, tags: (o.tags || []).join(', '), customerKey: o.customer ? o.customer.id : null, truncated,
    lines: lineNodes.map((l) => ({
      id: l.id, sku: l.sku || null, title: l.name, quantity: l.quantity || 0,
      unitPrice: Number(l.originalUnitPriceSet && l.originalUnitPriceSet.shopMoney.amount) || 0,
      discount: Number(l.totalDiscountSet && l.totalDiscountSet.shopMoney.amount) || 0,
      variantDeleted: !l.variant,
    })),
  };
}

// ---------- small shared helpers ----------
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function getState(db, key) {
  const r = await db.prepare('SELECT value FROM state WHERE key = ?').bind(key).first();
  return r ? r.value : null;
}
export async function setState(db, key, value) {
  await db.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value).run();
}
