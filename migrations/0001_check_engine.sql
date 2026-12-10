-- Check engine: raw check results, the latest state per check, incidents, and incident timelines.
-- Times are Unix milliseconds. Check keys are "<service id>/<check id>".

-- One row per check run. Kept for a limited time; rollups will keep the long-term history.
CREATE TABLE check_results (
    id INTEGER PRIMARY KEY,
    check_key TEXT NOT NULL,
    ran_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pass', 'fail')),
    latency_ms INTEGER,
    message TEXT NOT NULL,
    metrics TEXT -- JSON object of numbers, or NULL
);
CREATE INDEX check_results_by_check_time ON check_results (check_key, ran_at);

-- The latest state of each check, so the dashboard and conditions don't scan results.
CREATE TABLE check_state (
    check_key TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('pass', 'fail')),
    status_since INTEGER NOT NULL,
    last_ran_at INTEGER NOT NULL,
    last_message TEXT NOT NULL,
    last_latency_ms INTEGER,
    consecutive_failures INTEGER NOT NULL,
    consecutive_passes INTEGER NOT NULL
);

-- An incident per check and rule. Never rolled up or pruned.
CREATE TABLE incidents (
    id TEXT PRIMARY KEY,
    check_key TEXT NOT NULL,
    service_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'warning')),
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
    opened_at INTEGER NOT NULL,
    resolved_at INTEGER,
    last_failure_at INTEGER NOT NULL,
    last_message TEXT NOT NULL,
    -- Consecutive runs without the rule firing; the incident resolves when this reaches the rule's threshold.
    clear_streak INTEGER NOT NULL DEFAULT 0,
    last_notified_at INTEGER,
    -- A notification that still has to be sent (retried on later runs if sending fails).
    pending_notification TEXT CHECK (pending_notification IN ('opened', 'reminder', 'resolved'))
);
-- At most one open incident per check and rule.
CREATE UNIQUE INDEX incidents_one_open_per_rule ON incidents (check_key, rule_id) WHERE status = 'open';
CREATE INDEX incidents_active ON incidents (check_key) WHERE status = 'open' OR pending_notification IS NOT NULL;
CREATE INDEX incidents_by_opened ON incidents (opened_at);

-- What happened during an incident. Entries copy their evidence instead of referencing check results,
-- so pruning results never breaks an incident.
CREATE TABLE incident_events (
    id INTEGER PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id),
    at INTEGER NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('opened', 'changed', 'notified', 'notify_failed', 'resolved')),
    message TEXT NOT NULL,
    data TEXT -- JSON evidence, or NULL
);
CREATE INDEX incident_events_by_incident ON incident_events (incident_id, at);
