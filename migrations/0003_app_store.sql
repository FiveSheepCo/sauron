-- App Store data Sauron collects: the apps it discovered, and daily sales per app and product.

-- Every app in App Store Connect, as last seen by the daily notification setup check.
CREATE TABLE app_store_apps (
    bundle_id TEXT PRIMARY KEY,
    apple_id TEXT NOT NULL,
    sku TEXT NOT NULL,
    name TEXT NOT NULL,
    -- Where its App Store Server Notifications go: 'payment-backend', 'other', or 'none'.
    notification_target TEXT NOT NULL CHECK (notification_target IN ('payment-backend', 'other', 'none')),
    -- Set once the app has been seen sending to payment-backend, and never cleared automatically,
    -- so an app that stops sending there keeps being flagged until it's fixed or ignored.
    expects_payment_backend INTEGER NOT NULL DEFAULT 0,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
);

-- Daily summary sales, aggregated per app, product, kind of sale, and currency.
-- Proceeds are in `currency` (Apple's "Currency of Proceeds"); conversion happens on read.
CREATE TABLE app_store_sales (
    date TEXT NOT NULL, -- Apple's report day, YYYY-MM-DD
    parent_sku TEXT NOT NULL, -- SKU of the app the sale belongs to
    product_sku TEXT NOT NULL,
    product_type TEXT NOT NULL,
    subscription TEXT NOT NULL, -- 'New', 'Renewal', or '' when not a subscription
    period TEXT NOT NULL, -- subscription period such as '1 Month', or ''
    currency TEXT NOT NULL,
    units INTEGER NOT NULL,
    proceeds REAL NOT NULL,
    PRIMARY KEY (date, parent_sku, product_sku, product_type, subscription, period, currency)
);
CREATE INDEX app_store_sales_by_app ON app_store_sales (parent_sku, date);

-- Which report days have been imported, including days without sales.
CREATE TABLE app_store_sales_days (
    date TEXT PRIMARY KEY,
    imported_at INTEGER NOT NULL,
    rows INTEGER NOT NULL
);
