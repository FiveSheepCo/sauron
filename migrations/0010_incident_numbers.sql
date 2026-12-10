-- Incidents get a number (#1, #2, …), in the order they opened, so people can refer to them
-- (`#12` in a note links to incident 12). New incidents take the next number when they're
-- first saved (src/worker/monitoring/store.ts). Numbers are never reused or changed.
--
-- Any future rebuild of `incidents` (as in 0007_notice_severity.sql) must keep this column.

ALTER TABLE incidents ADD COLUMN number INTEGER;

UPDATE incidents SET number = (
    SELECT COUNT(*) FROM incidents AS earlier
    WHERE earlier.opened_at < incidents.opened_at
       OR (earlier.opened_at = incidents.opened_at AND earlier.id <= incidents.id)
);

CREATE UNIQUE INDEX incidents_by_number ON incidents (number);
