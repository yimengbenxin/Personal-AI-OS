BEGIN;
ALTER TABLE paired_devices ADD COLUMN IF NOT EXISTS client_builds jsonb;
COMMIT;
