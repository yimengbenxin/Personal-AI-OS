SELECT bool_and(p) AS complete,
  EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.paired_devices') AND NOT attisdropped
    AND attname IN ('watch_binding','watch_token_sha256','watch_token_expires_at','watch_token_revoked'))
  OR bool_or(p) AS touched FROM (VALUES
  ((SELECT count(*)=4 FROM pg_attribute WHERE attrelid=to_regclass('public.paired_devices') AND NOT attisdropped AND
    ((attname='watch_binding' AND atttypid='jsonb'::regtype AND NOT attnotnull)
      OR (attname='watch_token_sha256' AND atttypid='text'::regtype AND NOT attnotnull)
      OR (attname='watch_token_expires_at' AND atttypid='timestamptz'::regtype AND NOT attnotnull)
      OR (attname='watch_token_revoked' AND atttypid='bool'::regtype AND attnotnull)))),
  (EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.paired_devices') AND conname='paired_watch_binding_ck' AND convalidated)),
  (EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.paired_devices') AND conname='paired_watch_token_ck' AND convalidated)),
  (EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.apple_physical_canary_bindings') AND conname='apple_canary_only_ck' AND convalidated)),
  (EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.paired_watch_binding_id_uq') AND indisunique AND indisvalid)),
  (EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.paired_watch_active_installation_uq') AND indisunique AND indisvalid)),
  (EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.paired_watch_token_uq') AND indisunique AND indisvalid))
) AS checks(p);
