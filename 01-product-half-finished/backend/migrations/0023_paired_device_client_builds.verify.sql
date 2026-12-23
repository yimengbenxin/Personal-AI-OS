SELECT EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.paired_devices') AND NOT attisdropped
    AND attname='client_builds' AND atttypid='jsonb'::regtype AND NOT attnotnull
) AS complete, EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.paired_devices') AND NOT attisdropped
    AND attname='client_builds'
) AS touched;
