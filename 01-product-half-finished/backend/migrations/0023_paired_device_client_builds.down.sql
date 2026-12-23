BEGIN;
ALTER TABLE paired_devices DROP COLUMN client_builds;
COMMIT;
