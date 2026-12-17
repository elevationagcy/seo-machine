-- Owner decision, 17 Dec 2026 (DECISIONS.md D-031): the score target goes from 9.0 to 8.0,
-- because the OpenRouter reviewer scores about 1.1 points lower than the v2 reviewer.
-- Only a target still at the old default is changed (and only then audited); a value the
-- owner set is kept. A new database gets 8.0 from migrate.ts.
WITH u AS (
  UPDATE settings SET data = jsonb_set(data, '{target}', '8.0'::jsonb), version = version + 1, updated_at = now()
   WHERE id = 'runner' AND (data->>'target')::numeric = 9
  RETURNING 1
)
INSERT INTO audit_log (actor_type, action, reason, inputs)
SELECT 'system', 'queue.settings', 'owner decision D-031 (calibration): target 9.0 -> 8.0', '{"from": {"target": 9.0}, "to": {"target": 8.0}}'::jsonb FROM u;
