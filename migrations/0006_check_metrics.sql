-- The metrics of a check's latest run (such as spend as a share of proceeds, or days of credit
-- left), so the dashboard can show key numbers without reading raw results.
-- JSON object of { name: number }, or NULL.
ALTER TABLE check_state ADD COLUMN last_metrics TEXT;
