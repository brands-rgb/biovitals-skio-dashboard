-- The dashboard's database. The daily GitHub job writes the computed tables here;
-- the page reads them. Order history itself stays in Shopify, which keeps the SKU
-- and line name on every past order even after a product or variant is deleted.

-- The computed dashboard data: one row, gzip-compressed JSON, base64-encoded.
CREATE TABLE IF NOT EXISTS datasets (name TEXT PRIMARY KEY, json TEXT, computed_at TEXT);

-- Manual mapping for SKUs the rules don't recognise. family NULL = not a product.
CREATE TABLE IF NOT EXISTS sku_map (
  sku TEXT PRIMARY KEY,
  family TEXT,
  bottles INTEGER,
  updated_at TEXT,
  updated_by TEXT
);

-- One row each time a subscription's status or products change (from the first sync on),
-- so swaps, pauses and quantity changes stay visible over time.
CREATE TABLE IF NOT EXISTS subscription_history (
  subscription_id TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  status TEXT,
  lines TEXT,
  PRIMARY KEY (subscription_id, seen_at)
);

CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT,
  finished_at TEXT,
  ok INTEGER,
  message TEXT
);
