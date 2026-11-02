import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { closePostgresPool, createPostgresPool, isPostgresConfigured } from "../src/postgres-pool.ts";

const RUN = process.env.PAIOS_RUN_PG_INTEGRATION === "1";
const SKIP_REASON = "set PAIOS_PG_DATABASE, PAIOS_PG_USER, PAIOS_PG_PASSWORD and PAIOS_RUN_PG_INTEGRATION=1";

test("0003 rerun upgrades a legacy allow-zero clock/default without lowering a positive watermark", { skip: !RUN || !isPostgresConfigured() ? SKIP_REASON : false, concurrency: false }, async () => {
  const pool = createPostgresPool({ applicationName: "memory-legacy-clock-upgrade-pg-integration" });
  const client = await pool.connect();
  try {
    await client.query(await readFile(new URL("../../../migrations/0001_idempotency_outbox.up.sql", import.meta.url), "utf8"));
    await client.query(await readFile(new URL("../../../migrations/0002_realtime_authority.up.sql", import.meta.url), "utf8"));
    await client.query(await readFile(new URL("../../../migrations/0003_memory_authority.up.sql", import.meta.url), "utf8"));
    const up = await readFile(new URL("../../../migrations/0003_memory_authority.up.sql", import.meta.url), "utf8");
    const upBody = up.replace(/^\s*BEGIN;\s*/iu, "").replace(/\s*COMMIT;\s*$/iu, "");
    await client.query("BEGIN");
    await client.query("ALTER TABLE memory_authority_clock DROP CONSTRAINT IF EXISTS memory_authority_clock_watermark_ck");
    await client.query("ALTER TABLE memory_authority_clock DROP CONSTRAINT IF EXISTS memory_authority_clock_watermark_check");
    await client.query("ALTER TABLE memory_authority_clock ALTER COLUMN watermark SET DEFAULT '0'");
    await client.query("ALTER TABLE memory_authority_clock ADD CONSTRAINT memory_authority_clock_watermark_check CHECK (watermark ~ '^(0|[1-9][0-9]*)$')");
    await client.query("UPDATE memory_authority_clock SET watermark = '0' WHERE clock_id = TRUE");
    await client.query(upBody);
    const legacyUpgrade = await client.query("SELECT watermark FROM memory_authority_clock WHERE clock_id = TRUE");
    const upgradedCatalog = await client.query("SELECT column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'memory_authority_clock' AND column_name = 'watermark'");
    const upgradedConstraints = await client.query("SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = 'memory_authority_clock'::regclass AND conname IN ('memory_authority_clock_watermark_ck', 'memory_authority_clock_watermark_check')");
    assert.equal(legacyUpgrade.rows[0]?.watermark, "1");
    assert.equal(upgradedCatalog.rows[0]?.column_default, "'1'::text");
    assert.deepEqual(upgradedConstraints.rows, [{ conname: "memory_authority_clock_watermark_ck", definition: "CHECK ((watermark ~ '^[1-9][0-9]*$'::text))" }]);
    await client.query("UPDATE memory_authority_clock SET watermark = '987654321987654321' WHERE clock_id = TRUE");
    await client.query(upBody);
    const repeat = await client.query("SELECT watermark FROM memory_authority_clock WHERE clock_id = TRUE");
    assert.equal(repeat.rows[0]?.watermark, "987654321987654321");
    await client.query("ROLLBACK");
  } finally {
    await client.release();
    await closePostgresPool(pool);
  }
});
