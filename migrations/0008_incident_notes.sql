-- Notes on incidents: a small thread per incident where the team writes down what happened,
-- open or resolved. Written by people through the dashboard, never by the engine, and never
-- included in alerts. Like incidents and their timelines, notes are never pruned.
--
-- Any future rebuild of `incidents` (as in 0007_notice_severity.sql) must set this table aside
-- and restore it too, since it references incidents.

CREATE TABLE incident_notes (
    id INTEGER PRIMARY KEY,
    incident_id TEXT NOT NULL REFERENCES incidents (id),
    -- The Access identity's email of whoever wrote it.
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX incident_notes_by_incident ON incident_notes (incident_id, created_at);
