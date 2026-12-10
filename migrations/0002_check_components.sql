-- The parts a check looked at individually in its latest run (for example each dependency of
-- a service's health check), so the dashboard can show them separately.
-- JSON array of { name, status, latencyMs?, message? }, or NULL.
ALTER TABLE check_state ADD COLUMN last_components TEXT;
