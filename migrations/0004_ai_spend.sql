-- AI spend from OpenRouter, and exchange rates for comparing it with App Store proceeds.

-- Daily OpenRouter usage per API key and model. key_hash '*' is the whole account.
CREATE TABLE openrouter_usage (
    date TEXT NOT NULL, -- UTC day, YYYY-MM-DD
    key_hash TEXT NOT NULL,
    model TEXT NOT NULL,
    requests INTEGER NOT NULL,
    usage_usd REAL NOT NULL,
    prompt_tokens INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    PRIMARY KEY (date, key_hash, model)
);

-- Which days have been imported per key, including days without usage.
CREATE TABLE openrouter_usage_days (
    date TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    imported_at INTEGER NOT NULL,
    PRIMARY KEY (date, key_hash)
);

-- Daily snapshots of exchange rates: how many US dollars one unit of `currency` is worth.
CREATE TABLE fx_rates (
    date TEXT NOT NULL,
    currency TEXT NOT NULL,
    usd_per_unit REAL NOT NULL,
    PRIMARY KEY (date, currency)
);
