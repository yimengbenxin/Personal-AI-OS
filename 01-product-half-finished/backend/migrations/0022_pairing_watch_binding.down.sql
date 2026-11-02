BEGIN;
-- A session cannot represent durable pairing authorization. Never discard it during rollback.
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM paired_devices WHERE watch_binding IS NOT NULL) THEN
    RAISE EXCEPTION 'PAIRING_WATCH_BINDING_DOWN_REQUIRES_EMPTY_BINDINGS';
  END IF;
END
$guard$;
DROP INDEX paired_watch_token_uq;
DROP INDEX paired_watch_active_installation_uq;
DROP INDEX paired_watch_binding_id_uq;
ALTER TABLE apple_physical_canary_bindings DROP CONSTRAINT apple_canary_only_ck;
ALTER TABLE paired_devices DROP CONSTRAINT paired_watch_token_ck, DROP CONSTRAINT paired_watch_binding_ck,
  DROP COLUMN watch_binding, DROP COLUMN watch_token_sha256, DROP COLUMN watch_token_expires_at, DROP COLUMN watch_token_revoked;
COMMIT;
