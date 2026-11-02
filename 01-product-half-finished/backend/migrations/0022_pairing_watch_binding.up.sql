BEGIN;
-- Watch authorization is an attribute of the durable iPhone pairing, retained with its keys.
-- Store the receipt body once; the platform emits its canonical v2 hash when reading it.
ALTER TABLE paired_devices
  ADD COLUMN IF NOT EXISTS watch_binding jsonb,
  ADD COLUMN IF NOT EXISTS watch_token_sha256 text,
  ADD COLUMN IF NOT EXISTS watch_token_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS watch_token_revoked boolean NOT NULL DEFAULT false;

WITH latest AS (
  SELECT DISTINCT ON (b.iphone_device_id) b.*
  FROM apple_physical_canary_bindings b JOIN paired_devices p ON p.device_id=b.iphone_device_id
  WHERE b.companion_source='apple_watch_binding_v1' AND b.state='active'
    AND p.status='active' AND p.device_class='iphone' AND b.user_id=p.user_id
    AND b.principal_ref=to_jsonb(p.user_id::text)
    AND b.receipt_jcs::jsonb->'principalRef'=b.principal_ref
  ORDER BY b.iphone_device_id, b.pair_version::numeric DESC
)
UPDATE paired_devices p SET
  watch_binding=(b.receipt_jcs::jsonb - ARRAY['canonicalPayloadSha256','realtimeSessionRef','expiresAt']) ||
    jsonb_build_object('kind','t02.apple.watch-binding.v2',
      'iphone',(b.receipt_jcs::jsonb->'iphone')-'deviceLeaseRef',
      'watch',(b.receipt_jcs::jsonb->'watch')-'deviceLeaseRef'),
  watch_token_sha256=b.watch_token_sha256, watch_token_expires_at=b.watch_token_expires_at,
  watch_token_revoked=b.watch_token_revoked
FROM latest b WHERE p.device_id=b.iphone_device_id AND p.watch_binding IS NULL;
-- Ignore the old session-derived expiry during this one-time adoption: it is the defect.
-- Retire the old companion leases without changing the iPhone session or its own lease.
UPDATE device_leases SET state='released', released_at=transaction_timestamp(), updated_at=transaction_timestamp()
WHERE state='active' AND lease_ref_id IN
  (SELECT watch_lease_ref_id FROM apple_physical_canary_bindings WHERE companion_source='apple_watch_binding_v1');
DELETE FROM apple_physical_canary_bindings WHERE companion_source='apple_watch_binding_v1';

DO $constraints$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='paired_devices'::regclass AND conname='paired_watch_binding_ck') THEN
    ALTER TABLE paired_devices ADD CONSTRAINT paired_watch_binding_ck CHECK (watch_binding IS NULL OR (
      device_class='iphone' AND jsonb_typeof(watch_binding)='object'
      AND watch_binding ?& ARRAY['kind','bindingId','pairVersion','installationId','userId','principalRef','status','iphone','watch',
        'issuedAt','objectVersion','requestId','idempotencyKey','requestFingerprintSha256']
      AND watch_binding->>'kind'='t02.apple.watch-binding.v2'
      AND watch_binding->>'userId'=user_id::text AND watch_binding->'principalRef'=to_jsonb(user_id::text)
      AND watch_binding->'iphone'->>'deviceId'=device_id::text
      AND watch_binding->>'status' IN ('active','revoked') AND watch_binding->>'pairVersion' ~ '^[1-9][0-9]{0,37}$'
      AND NOT watch_binding ?| ARRAY['realtimeSessionRef','expiresAt','canonicalPayloadSha256']
      AND NOT (watch_binding->'iphone') ? 'deviceLeaseRef' AND NOT (watch_binding->'watch') ? 'deviceLeaseRef') IS TRUE);
    ALTER TABLE paired_devices ADD CONSTRAINT paired_watch_token_ck CHECK (
      (watch_token_sha256 IS NULL AND watch_token_expires_at IS NULL) OR
      (watch_binding IS NOT NULL AND watch_token_sha256 IS NOT NULL AND watch_token_sha256 ~ '^[0-9a-f]{64}$' AND watch_token_expires_at IS NOT NULL));
    ALTER TABLE apple_physical_canary_bindings ADD CONSTRAINT apple_canary_only_ck
      CHECK (companion_source='apple_physical_canary_binding_v1');
  END IF;
END
$constraints$;
CREATE UNIQUE INDEX IF NOT EXISTS paired_watch_binding_id_uq ON paired_devices((watch_binding->>'bindingId')) WHERE watch_binding IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS paired_watch_active_installation_uq ON paired_devices((watch_binding->>'installationId'))
  WHERE status='active' AND watch_binding->>'status'='active';
CREATE UNIQUE INDEX IF NOT EXISTS paired_watch_token_uq ON paired_devices(watch_token_sha256) WHERE watch_token_sha256 IS NOT NULL;
COMMIT;
