-- An incident's notes can have one pinned note, shown with the incident in lists (the status
-- page's recent incidents and the incident history) so it's readable without opening it.
-- Pinning another note unpins the previous one (enforced in code, src/worker/incidents.ts).
ALTER TABLE incident_notes ADD COLUMN pinned_at INTEGER;
