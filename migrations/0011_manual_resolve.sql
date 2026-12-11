-- Incidents can be resolved by hand from the dashboard, with a justification that's kept.
-- A manually resolved incident is "held" while its rule still fires: no new incident opens for
-- that check and rule until the condition has cleared (the rule's `resolveAfter` passing runs
-- without firing), so a resolve isn't undone on the next run (src/worker/monitoring/engine.ts).
--
-- Any future rebuild of `incidents` (as in 0007_notice_severity.sql) must keep these columns.

-- The Access identity that resolved the incident by hand; null when it recovered on its own.
ALTER TABLE incidents ADD COLUMN resolved_by TEXT;
-- Why it was resolved by hand (required then); null otherwise.
ALTER TABLE incidents ADD COLUMN resolution TEXT;
-- 1 while a manually resolved incident's rule still fires.
ALTER TABLE incidents ADD COLUMN held INTEGER NOT NULL DEFAULT 0;
