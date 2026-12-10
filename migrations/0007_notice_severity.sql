-- A third severity, "notice": a known condition worth keeping in view (such as AI spend above
-- half of proceeds) that isn't a malfunction. SQLite can't change a CHECK constraint in place,
-- so the incidents table is rebuilt with the same columns and indexes. incident_events
-- references it, and dropping a referenced table fails at commit even with deferred foreign
-- keys, so the timeline is set aside first and restored afterwards, IDs included.

CREATE TABLE incident_events_copy AS SELECT * FROM incident_events;
DROP TABLE incident_events;

CREATE TABLE incidents_new (
    id TEXT PRIMARY KEY,
    check_key TEXT NOT NULL,
    service_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'warning', 'notice')),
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
INSERT INTO incidents_new (id, check_key, service_id, rule_id, severity, status, opened_at, resolved_at,
        last_failure_at, last_message, clear_streak, last_notified_at, pending_notification)
    SELECT id, check_key, service_id, rule_id, severity, status, opened_at, resolved_at,
        last_failure_at, last_message, clear_streak, last_notified_at, pending_notification
    FROM incidents;
DROP TABLE incidents;
ALTER TABLE incidents_new RENAME TO incidents;

-- At most one open incident per check and rule.
CREATE UNIQUE INDEX incidents_one_open_per_rule ON incidents (check_key, rule_id) WHERE status = 'open';
CREATE INDEX incidents_active ON incidents (check_key) WHERE status = 'open' OR pending_notification IS NOT NULL;
CREATE INDEX incidents_by_opened ON incidents (opened_at);

-- The timeline, as in 0001_check_engine.sql.
CREATE TABLE incident_events (
    id INTEGER PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id),
    at INTEGER NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('opened', 'changed', 'notified', 'notify_failed', 'resolved')),
    message TEXT NOT NULL,
    data TEXT -- JSON evidence, or NULL
);
INSERT INTO incident_events (id, incident_id, at, type, message, data)
    SELECT id, incident_id, at, type, message, data FROM incident_events_copy ORDER BY id;
DROP TABLE incident_events_copy;
CREATE INDEX incident_events_by_incident ON incident_events (incident_id, at);
