-- Everything the dashboard needs, stored once and kept: deleting a product in
-- Shopify never removes or rewrites anything here.

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,            -- Shopify order GID
  name TEXT,                      -- e.g. BIOVITALS#10031
  created_at TEXT,                -- UTC ISO
  local_time TEXT,                -- store time zone, 'YYYY-MM-DD HH:MM:SS'
  updated_at TEXT,
  customer_key TEXT,              -- Shopify customer GID (links renewals to first orders)
  tags TEXT,                      -- comma-separated, as Shopify shows them
  cancelled_at TEXT,
  test INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS order_lines (
  id TEXT PRIMARY KEY,            -- Shopify line item GID
  order_id TEXT NOT NULL,
  sku TEXT,                       -- SKU at the time of sale; kept after the variant is deleted
  title TEXT,                     -- line name at the time of sale, e.g. 'CoQ10 - 3 Bottles'
  quantity INTEGER,
  unit_price REAL,                -- before discounts
  discount REAL,                  -- discounts allocated to this line
  variant_deleted INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS order_lines_order ON order_lines(order_id);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,            -- Skio subscription id
  platform_id TEXT,               -- Shopify SubscriptionContract GID
  status TEXT,
  status_context TEXT,
  created_at TEXT,
  cancelled_at TEXT,
  cycles_completed INTEGER,
  customer_key TEXT,              -- Shopify customer GID
  billing_interval TEXT,
  billing_interval_count INTEGER,
  last_sig TEXT,                  -- status + current lines, to notice changes
  synced_at TEXT
);

CREATE TABLE IF NOT EXISTS subscription_lines (
  id TEXT PRIMARY KEY,            -- Skio subscription line id
  subscription_id TEXT NOT NULL,
  sku TEXT,
  title TEXT,
  quantity INTEGER,
  price REAL,                     -- per unit, before discounts
  created_at TEXT,
  removed_at TEXT,                -- Skio keeps removed lines; NULL = current
  is_one_time_upsell INTEGER
);
CREATE INDEX IF NOT EXISTS sub_lines_sub ON subscription_lines(subscription_id);

-- One row each time a subscription's status or products change, so swaps,
-- pauses and quantity changes stay visible over time.
CREATE TABLE IF NOT EXISTS subscription_history (
  subscription_id TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  status TEXT,
  lines TEXT,
  PRIMARY KEY (subscription_id, seen_at)
);

-- Manual mapping for SKUs the rules don't recognise. family NULL = not a product.
CREATE TABLE IF NOT EXISTS sku_map (
  sku TEXT PRIMARY KEY,
  family TEXT,
  bottles INTEGER,
  updated_at TEXT,
  updated_by TEXT
);

-- SKUs that exist in the Shopify catalog right now (refreshed every sync).
CREATE TABLE IF NOT EXISTS live_skus (sku TEXT PRIMARY KEY);

CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT);

-- The computed dashboard data, ready to serve.
CREATE TABLE IF NOT EXISTS datasets (name TEXT PRIMARY KEY, json TEXT, computed_at TEXT);

CREATE TABLE IF NOT EXISTS sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT,
  finished_at TEXT,
  ok INTEGER,
  message TEXT
);
