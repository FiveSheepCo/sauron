-- Hourly and daily summaries of check results, so long-term history doesn't need raw results.
-- Raw results are pruned after a while; daily rollups are kept indefinitely, hourly ones for a year.
-- Times are Unix milliseconds; buckets start at the hour or UTC day they cover.
CREATE TABLE check_rollups (
    check_key TEXT NOT NULL,
    granularity TEXT NOT NULL CHECK (granularity IN ('hour', 'day')),
    bucket INTEGER NOT NULL,
    runs INTEGER NOT NULL,
    passes INTEGER NOT NULL,
    failures INTEGER NOT NULL,
    latency_min INTEGER,
    latency_avg REAL,
    latency_max INTEGER,
    latency_p95 INTEGER,
    -- JSON: { "<metric>": { "min": n, "avg": n, "max": n, "last": n } }, or NULL
    metrics TEXT,
    PRIMARY KEY (check_key, granularity, bucket)
);
-- The dashboard reads every check's rollups for a time range.
CREATE INDEX check_rollups_by_time ON check_rollups (granularity, bucket);

-- UTC days whose results have been rolled up. Raw results of a day are only pruned after this.
CREATE TABLE rollup_days (
    date TEXT PRIMARY KEY,
    built_at INTEGER NOT NULL,
    results INTEGER NOT NULL
);

-- Rolling up reads a day of results, and pruning deletes by age, across all checks.
CREATE INDEX check_results_by_time ON check_results (ran_at);
