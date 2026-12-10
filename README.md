# BioVitals product analytics

A dashboard inside the BioVitals Shopify admin that shows every product's full history: orders, revenue, bottles, subscriptions, cohorts, revenue cohorts and a SKU master. Old and new SKUs are combined, so deleting products or variants in Shopify never breaks the history.

It replaces the snapshot dashboard built in Claude from the 7 Dec 2026 exports. The calculations are the same code, checked against that dashboard: on those exports, every figure matches.

## How it works

- **Once a day, a GitHub Actions job** (`.github/workflows/sync.yml`):
  - reads the full Shopify order history and the current catalog;
  - reads every Skio subscription, active and cancelled;
  - recalculates every table;
  - saves the result to a small Cloudflare D1 database.
- **The Cloudflare Worker** serves the page and that saved data inside Shopify admin. It does almost no work, so it runs on Cloudflare's **free plan**. Only staff with access to the app can see it, and only from this store's admin.
- **Deleting products doesn't break history.** Shopify keeps the SKU and line name on every past order even after a product or variant is deleted, and the app never looks anything up in the current catalog.
- **SKU rules** (`src/skumap.js`) map every SKU to a product and a bottle count. They strip the `bio-` prefix, the 645… product code and the `xN` pack size. Any SKU the rules don't recognise appears at the top of the dashboard under **New SKUs to map**.
- **It only reads.** It never changes anything in Shopify or Skio.

## What it costs

Nothing extra:
- **Cloudflare:** the Workers free plan and the D1 free tier.
- **GitHub Actions:** the daily job takes a few minutes, which should fit within the free monthly minutes on your GitHub plan.
- **Shopify and Skio API access:** included in your plans.

## One-time setup (about 45 minutes)

Use **company accounts** for everything, so the app keeps running when people leave.

You need:
- Node.js 20 or later on your computer.
- A Cloudflare account (free).
- A Shopify staff account with the **App developer** role.
- Admin access in Skio.
- Admin access to this GitHub repository.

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
1. Open the **Dev Dashboard** (dev.shopify.com), signed in with the store's organization, and create an app called "Product analytics". It must be created in the **store's own organization**; that's what lets the daily job get its own access tokens.
2. Create a version with:
   - **App URL:** the address from step 3.
   - **Embed app in Shopify admin:** on.
   - **Access scopes:** `read_orders`, `read_all_orders`, `read_products`, `read_customers`.
3. Release the version, then install the app on the store (approve the permissions it asks for).
4. Under **Settings → Access requests**:
   - click **Enable bulk queries** (it lapses if no bulk query runs for 31 days; the daily sync keeps it active);
   - under **Protected customer data access → Manage**, request the basic customer data access and leave Name, Email, Phone and Address unticked. The app needs only the customer ID, to link renewals to first orders. It stores no names, emails or addresses.
5. Under the app's **Settings**, copy the **Client ID** and **Client secret**.

### 5. Finish the Worker
1. Put the Client ID in `wrangler.toml` as `SHOPIFY_CLIENT_ID`. It isn't secret.
2. Add the client secret and redeploy:
   ```bash
   npx wrangler secret put SHOPIFY_CLIENT_SECRET   # paste the Client secret when asked
   npm run deploy
   ```
   The Worker uses the secret only to check that a request really comes from your Shopify admin.

### 6. Create a Cloudflare API token for the daily job
In Cloudflare, go to **My Profile → API Tokens → Create Token → Custom token**:
- **Permissions:** Account → D1 → Edit.
- **Account resources:** your company account.

Copy the token. Also note your **Account ID**, shown on the right of the Workers & Pages overview page.

### 7. Give the daily job its settings in GitHub
In this repository, go to **Settings → Secrets and variables → Actions**.

Under the **Variables** tab:

| Name | Value |
| --- | --- |
| `SHOP_DOMAIN` | the store's `.myshopify.com` domain |
| `SHOPIFY_CLIENT_ID` | the Client ID from step 4 |
| `CLOUDFLARE_ACCOUNT_ID` | from step 6 |
| `D1_DATABASE_ID` | the `database_id` from step 2 |

Under the **Secrets** tab:

| Name | Value |
| --- | --- |
| `SHOPIFY_CLIENT_SECRET` | the Client secret from step 4 |
| `SKIO_API_TOKEN` | a new key from Skio: **API & Integrations → API** |
| `CLOUDFLARE_API_TOKEN` | the token from step 6 |

### 8. First update
1. In the repository, go to **Actions → Sync dashboard → Run workflow**. It takes a few minutes; most of it is Shopify preparing the full order export.
2. Open the app in Shopify admin (**Apps → Product analytics**). The dashboard is filled in.
3. If the run fails, the reason shows in the run's log in GitHub and at the top of the dashboard.

### 9. Check it against the Claude dashboard
- Pick Ashwagandha and CoQ10, and compare months up to November 2026 with the snapshot dashboard.
- Small differences are expected:
  - Shopify test orders are now left out.
  - Subscriptions that were missing from the Skio export (like the one behind order #1784) are now included.
  - Customers are matched by Shopify customer ID instead of email.

### 10. Give people access
In Shopify admin, give staff access to the app under **Settings → Users and permissions**.

## Day to day

- **Updates:** run automatically every day at 04:17 UTC. For weekly updates instead, change the `cron` line in `.github/workflows/sync.yml` to `'17 4 * * 1'` (Mondays). To update right away, use **Update now** on the dashboard; it opens the GitHub page where you click **Run workflow**.
- **Deleting products or variants:** nothing to do. The SKU master marks deleted SKUs as "Deleted from Shopify".
- **New SKUs:** if a new SKU follows the naming pattern (`bio-name`, `bio-namexN`, `name-6453387153NNxN`), it's mapped automatically. If not, it appears under **New SKUs to map**. Pick the product and bottle count, or mark it "Not a product". The mapping counts from the next daily update.
- **A whole new product line:** either map its SKUs on the page, or add it to `FAMILY` in `src/skumap.js` and push.

## When someone with access leaves

Make sure that:
- the Cloudflare account and the GitHub organization have another admin;
- the Shopify app lives in the store's own organization;
- the keys are rotated:
  - **Skio:** create a new key, update the `SKIO_API_TOKEN` secret in GitHub, delete the old key in Skio.
  - **Cloudflare:** do the same for the API token.

## Development

- `npm run test:parity -- <orders_export.csv> <skio_subscriptions.csv> <reference_dir>` checks the calculations against exported data and a set of reference results.
- To try the page locally:
  1. Create `.dev.vars` with `DEV_SKIP_AUTH=1` (sign-in checks are skipped **only on localhost**).
  2. Load data with `node test/local-payload.mjs <orders.csv> <subscriptions.csv> > test/local-seed.sql` and `npx wrangler d1 execute biovitals_analytics --local --file test/local-seed.sql`.
  3. Run `npm run dev`.
- **Never commit exports, `.dev.vars` or `test/local-seed.sql`.** `.gitignore` already excludes them.

### Not yet tested against the live services

The daily job was tested end to end against mock Shopify, Skio and Cloudflare database services that use the same request and response formats, because the build environment couldn't reach the real ones. If the first real run reports an API error, it's most likely a field name in `src/shopify.js` or `src/skio.js`. The error message names it.
