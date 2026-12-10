# BioVitals product analytics

A dashboard inside the BioVitals Shopify admin that shows every product's full history: orders, revenue, bottles, subscriptions, cohorts, revenue cohorts and a SKU master. Old and new SKUs are combined, so deleting products or variants in Shopify never breaks the history.

It replaces the snapshot dashboard built in Claude from the 7 Dec 2026 exports. The calculations are the same code, checked against that dashboard: on those exports, every figure matches.

## How it works

- **A Cloudflare Worker** syncs every hour:
  - **Shopify orders:** the full history once, using a bulk export, then only new or changed orders.
  - **The Shopify catalog:** which SKUs still exist.
  - **Skio subscriptions:** all of them, active and cancelled.
- **A Cloudflare D1 database** keeps all of it. Orders are stored with the SKU and line name they had when sold. Shopify keeps those even after a product is deleted, so nothing here ever depends on the current catalog.
- **SKU rules** (`src/skumap.js`) map every SKU to a product and a bottle count. They strip the `bio-` prefix, the 645… product code and the `xN` pack size. Any SKU the rules don't recognise appears at the top of the dashboard under **New SKUs to map**.
- **The page** opens inside Shopify admin. Only staff with access to the app can see it, and only from this store's admin.
- **It only reads.** It never changes anything in Shopify or Skio.

## What it costs

- **Cloudflare Workers Paid:** $5/month. The free plan's 10 ms CPU limit is too small for the sync. Storage and requests stay well inside the included amounts.
- **Shopify and Skio API access:** included in your plans.

## One-time setup (about 45 minutes)

Use **company accounts** for everything, so the app keeps running when people leave.

You need:
- Node.js 20 or later on your computer.
- A Cloudflare account on the Workers Paid plan.
- A Shopify staff account with the **App developer** role.
- Admin access in Skio.

### 1. Get the code
```bash
git clone https://github.com/brands-rgb/biovitals-skio-dashboard
cd biovitals-skio-dashboard
npm install
```

### 2. Create the database
```bash
npx wrangler login                       # log in with the company Cloudflare account
npx wrangler d1 create biovitals_analytics
```
Copy the `database_id` it prints into `wrangler.toml`, then:
```bash
npm run db:migrate
```

### 3. First deploy (to get the app's web address)
In `wrangler.toml`, set `SHOP_DOMAIN` to the store's `.myshopify.com` domain. You'll find it in Shopify admin under **Settings → Domains**. Then:
```bash
npm run deploy
```
Note the address it prints, for example `https://biovitals-skio-dashboard.<your-subdomain>.workers.dev`.

### 4. Create the Shopify app
1. Open the **Dev Dashboard** (dev.shopify.com), signed in with the store's organization, and create an app called "Product analytics". It must be created in the **store's own organization**; that's what lets the server get its own access tokens.
2. Create a version with:
   - **App URL:** the address from step 3.
   - **Embed app in Shopify admin:** on.
   - **Access scopes:** `read_orders`, `read_all_orders`, `read_products`.
3. If Shopify asks for **protected customer data** access, request access to customer data. The app needs only the customer ID, to link renewals to first orders. It stores no names, emails or addresses.
4. Release the version, then install the app on the store.
5. Under the app's **Settings**, copy the **Client ID** and **Client secret**.

### 5. Add the keys and redeploy
1. Put the Client ID in `wrangler.toml` as `SHOPIFY_CLIENT_ID`. It isn't secret.
2. Add the two secrets. Each command asks you to paste the value; it's never written to a file.
   ```bash
   npx wrangler secret put SHOPIFY_CLIENT_SECRET
   npx wrangler secret put SKIO_API_TOKEN      # create it in Skio: API & Integrations → API
   npm run deploy
   ```

### 6. First sync
1. Open the app in Shopify admin (**Apps → Product analytics**) and click **Sync now**.
2. Shopify prepares the full order history in the background. The page says so while it's running. The next hourly sync, at most an hour later, finishes the load and the dashboard fills in.

### 7. Check it against the Claude dashboard
- Pick Ashwagandha and CoQ10, and compare months up to November 2026 with the snapshot dashboard.
- Small differences are expected:
  - Shopify test orders are now left out.
  - Subscriptions that were missing from the Skio export (like the one behind order #1784) are now included.
  - Customers are matched by Shopify customer ID instead of email.

### 8. Give people access
In Shopify admin, give staff access to the app under **Settings → Users and permissions**.

## Day to day

- **Deleting products or variants:** nothing to do. History is already stored. The SKU master marks deleted SKUs as "Deleted from Shopify".
- **New SKUs:** if a new SKU follows the naming pattern (`bio-name`, `bio-namexN`, `name-6453387153NNxN`), it's mapped automatically. If not, it appears under **New SKUs to map**. Pick the product and bottle count, or mark it "Not a product". Its sales are left out until then.
- **A whole new product line:** either map its SKUs on the page, or add it to `FAMILY` in `src/skumap.js` and deploy.
- **If a sync fails:** the reason shows at the top of the page. For details, run `npx wrangler tail` while clicking **Sync now**.

## When someone with access leaves

Make sure that:
- the Cloudflare account and the GitHub organization have another admin;
- the Shopify app lives in the store's own organization;
- the Skio key is rotated: create a new key in Skio, run `npx wrangler secret put SKIO_API_TOKEN`, then delete the old key in Skio.

## Development

- `npm run test:parity -- <orders_export.csv> <skio_subscriptions.csv> <reference_dir>` checks the calculations against exported data and a set of reference results.
- To run locally, create `.dev.vars` with `DEV_SKIP_AUTH=1` (sign-in checks are skipped **only on localhost**). Load test data with `node test/seed-local.mjs`, then run `npm run dev`.
- **Never commit exports or `.dev.vars`.** They contain customer data or keys. `.gitignore` already excludes them.

### Not yet tested against the live APIs

The sync was tested against a mock Shopify and Skio that use the same request and response formats, because the build environment couldn't reach the real services. If the first real sync reports an API error, it's most likely a field name in `src/shopify.js` or `src/skio.js`. The error message names it.
