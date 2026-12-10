// Skio GraphQL API: every subscription (active and cancelled) with all its lines,
// including lines that were removed (Skio keeps them with removedAt).
// The Skio key can also change subscriptions; this code only ever reads.

const ENDPOINT = 'https://graphql.skio.com/v1/graphql';
const PAGE = 200;

function query(withUpsellFlag) {
  return `query($limit: Int!, $offset: Int!) {
    Subscriptions(order_by: [{createdAt: asc}, {id: asc}], limit: $limit, offset: $offset) {
      id platformId status statusContext createdAt cancelledAt cyclesCompleted
      StorefrontUser { platformId }
      BillingPolicy { interval intervalCount }
      SubscriptionLines { id quantity priceWithoutDiscount createdAt removedAt ${withUpsellFlag ? 'isOneTimeUpsell' : ''} ProductVariant { sku title } }
    }
  }`;
}

async function call(env, q, variables) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(env.TEST_SKIO_ENDPOINT || ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `API ${env.SKIO_API_TOKEN}` },
      body: JSON.stringify({ query: q, variables }),
    });
    if (res.status === 429 || res.status >= 500) { await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); continue; }
    const j = await res.json();
    return j;
  }
  throw new Error('Skio API unavailable; will retry next run');
}

export async function allSubscriptions(env) {
  // isOneTimeUpsell isn't in Skio's public docs; ask for it, and drop it if Skio says no.
  let withFlag = true;
  const out = [];
  for (let offset = 0; ; offset += PAGE) {
    let j = await call(env, query(withFlag), { limit: PAGE, offset });
    if (j.errors && withFlag && JSON.stringify(j.errors).includes('isOneTimeUpsell')) {
      withFlag = false;
      j = await call(env, query(false), { limit: PAGE, offset });
    }
    if (j.errors) throw new Error(`Skio API error: ${JSON.stringify(j.errors).slice(0, 500)}`);
    const rows = j.data.Subscriptions;
    for (const s of rows) {
      out.push({
        id: s.id, platformId: s.platformId, status: s.status, statusContext: s.statusContext,
        createdAt: s.createdAt, cancelledAt: s.cancelledAt, cyclesCompleted: s.cyclesCompleted,
        customerKey: s.StorefrontUser ? s.StorefrontUser.platformId : null,
        interval: s.BillingPolicy ? s.BillingPolicy.interval : null,
        intervalCount: s.BillingPolicy ? s.BillingPolicy.intervalCount : null,
        lines: (s.SubscriptionLines || []).map((l) => ({
          id: l.id, sku: l.ProductVariant ? l.ProductVariant.sku : null, title: l.ProductVariant ? l.ProductVariant.title : null,
          quantity: l.quantity, price: l.priceWithoutDiscount != null ? Number(l.priceWithoutDiscount) : null,
          createdAt: l.createdAt, removedAt: l.removedAt, isOneTimeUpsell: withFlag ? !!l.isOneTimeUpsell : null,
        })),
      });
    }
    if (rows.length < PAGE) break;
  }
  return { subscriptions: out, upsellFlagAvailable: withFlag };
}
