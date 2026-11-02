import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  assertProductionMemoryIssuerReceipt,
  createProductionMemoryCanonicalIssuer,
  projectProductionMemoryIssuerReceipt,
  rehydrateProductionMemoryIssuerReceipt,
} from "../../../services/memory-os/src/canonical-issuer.ts";
import { assertSha256, canonicalRefKey, createCanonicalObjectVersionRef } from "../../../services/memory-os/src/canonical-ref.ts";
import { createPostgresPool, closePostgresPool, isPostgresConfigured } from "../src/postgres-pool.ts";
import { createMemoryAuthorityRepository } from "../src/memory-authority-repository.ts";
import type { MemoryCanonicalReceiptCodec } from "../src/memory-persistence-primitives.ts";

const RUN_REQUESTED = process.env.PAIOS_RUN_PG_INTEGRATION === "1";
const RUN = RUN_REQUESTED && isPostgresConfigured();
const SKIP_REASON = "set approved disposable PAIOS_PG_* credentials and PAIOS_RUN_PG_INTEGRATION=1";
const PORT = Number(process.env.PAIOS_PG_PORT);
const USER = `memory-append-only-pg-${process.pid}-${Date.now()}`;
const HASH = "a".repeat(64);

const t05Codec: MemoryCanonicalReceiptCodec = Object.freeze({
  assertReceipt: assertProductionMemoryIssuerReceipt,
  projectReceipt: projectProductionMemoryIssuerReceipt,
  rehydrateReceipt: rehydrateProductionMemoryIssuerReceipt,
});

function assertDisposableBinding(): void {
  assert.equal(process.env.PAIOS_PG_HOST, "127.0.0.1");
  assert.ok(Number.isSafeInteger(PORT) && PORT >= 1024 && PORT !== 5432 && PORT !== 55432,
    "explicit disposable PostgreSQL port required");
}

function candidate() {
  const evidenceRef = createCanonicalObjectVersionRef({
    refType: "Observation",
    refId: "01900000-0000-7000-8000-000000000001",
    objectVersion: "1",
    canonicalPayloadSha256: assertSha256(HASH),
  });
  return {
    kind: "create" as const,
    status: "candidate" as const,
    proposalId: "append-pg-proposal",
    slot: "append.pg.slot",
    value: { text: "tea" },
    evidenceRefs: [evidenceRef],
    sourceClass: "explicit_user_preference" as const,
    confidencePpm: 900_000,
    idempotencyKey: "append-pg-candidate",
    current: false as const,
    memoryKind: "preference_memory" as const,
    userId: USER,
    purposeScopes: ["conversation", "memory"],
    sensitivity: { classification: "normal" as const, userConfirmed: true },
    validity: { observedAt: "2026-08-23T00:00:00.000Z" },
  };
}

test("real PG append-only lifecycle preserves exact bytes, head CAS, and replay", { skip: !RUN ? SKIP_REASON : false, concurrency: false }, async () => {
  assertDisposableBinding();
  const pool = createPostgresPool({
    host: "127.0.0.1",
    port: PORT,
    database: process.env.PAIOS_PG_DATABASE!,
    user: process.env.PAIOS_PG_USER!,
    password: process.env.PAIOS_PG_PASSWORD!,
    applicationName: "memory-append-only-pg-integration",
  });
  const issuer = createProductionMemoryCanonicalIssuer({ nowMs: () => 1_700_000_060_000n });
  const item = candidate();
  const candidateCreate = issuer.issueCandidate({ candidate: item, context: { systemTime: "2026-08-23T00:00:00.000000Z" } });
  const candidateSuccessor = issuer.issueCandidateSuccessor({ previous: candidateCreate, status: "accepted", context: { systemTime: "2026-08-23T00:00:00.000000Z", reviewedAt: "2026-08-23T00:00:01.000Z" } });
  const memoryCreate = issuer.issueMemory({ candidate: item, candidateReceipt: candidateSuccessor, resolvedContent: "User prefers tea", context: { systemTime: "2026-08-23T00:00:00.000000Z", createdAt: "2026-08-23T00:00:00.000Z", updatedAt: "2026-08-23T00:00:01.000Z" } });
  const deletionCandidateSuccessor = issuer.issueCandidateSuccessor({ previous: candidateSuccessor, status: "accepted", context: { systemTime: "2026-08-23T00:00:00.000000Z", reviewedAt: "2026-08-23T00:00:02.000Z" } });
  const deletionMemorySuccessor = issuer.issueMemorySuccessor({
    previous: memoryCreate,
    candidate: item,
    candidateReceipt: deletionCandidateSuccessor,
    resolvedContent: "User prefers tea",
    status: "deleted",
    context: { systemTime: "2026-08-23T00:00:00.000000Z", createdAt: "2026-08-23T00:00:00.000Z", updatedAt: "2026-08-23T00:00:02.000Z", deletedAt: "2026-08-23T00:00:02.000Z" },
  });
  const repository = createMemoryAuthorityRepository(pool, { canonicalCodec: t05Codec });
  try {
    await pool.query("DELETE FROM memory_slot_heads WHERE user_id = $1", [USER]);
    await pool.query("DELETE FROM memory_candidate_heads WHERE candidate_ref_id = $1", [candidateCreate.candidateRef!.refId]);
    await pool.query("DELETE FROM idempotency_ledger WHERE scope = 'memory.canonical_append' AND idempotency_key LIKE $1", [`append-pg-%`]);
    await pool.query("DELETE FROM outbox_events WHERE idempotency_scope = 'memory.outbox' AND idempotency_key LIKE $1", [`append-pg-%`]);

    const candidateResult = await repository.appendCanonical({ idempotencyKey: "append-pg-candidate", fingerprint: assertSha256(createHash("sha256").update("append-pg-candidate").digest("hex")), receipt: candidateCreate });
    assert.equal(candidateResult.ok, true);
    const memoryResult = await repository.appendCanonical({ idempotencyKey: "append-pg-memory", fingerprint: assertSha256(createHash("sha256").update("append-pg-memory").digest("hex")), receipt: memoryCreate });
    assert.equal(memoryResult.ok, true);
    if (!memoryResult.ok) return;
    const read = await repository.readVersionByRef({ ref: memoryCreate.memoryRef! });
    assert.equal(read.ok, true);
    if (!read.ok) return;
    assert.equal(read.value.receipt.canonicalPayloadJcs, memoryCreate.canonicalPayloadJcs);
    assert.deepEqual(read.value.payload, memoryCreate.payload);

    const replay = await repository.appendCanonical({ idempotencyKey: "append-pg-memory", fingerprint: assertSha256(createHash("sha256").update("append-pg-memory").digest("hex")), receipt: memoryCreate });
    assert.equal(replay.ok, true);
    assert.deepEqual(replay, memoryResult);
    const sameKeyFingerprintDrift = await repository.appendCanonical({ idempotencyKey: "append-pg-memory", fingerprint: assertSha256(createHash("sha256").update("append-pg-memory-drift").digest("hex")), receipt: memoryCreate });
    assert.equal(sameKeyFingerprintDrift.ok, false);
    if (!sameKeyFingerprintDrift.ok) assert.equal(sameKeyFingerprintDrift.error.code, "IDEMPOTENCY_CONFLICT");
    const differentKeyExactDuplicate = await repository.appendCanonical({ idempotencyKey: "append-pg-memory-different-key", fingerprint: assertSha256(createHash("sha256").update("append-pg-memory-different-key").digest("hex")), receipt: memoryCreate });
    assert.equal(differentKeyExactDuplicate.ok, false);
    if (!differentKeyExactDuplicate.ok) assert.equal(differentKeyExactDuplicate.error.code, "IDEMPOTENCY_CONFLICT");
    const staleHead = await repository.appendCanonical({
      idempotencyKey: "append-pg-memory-stale-head",
      fingerprint: assertSha256(createHash("sha256").update("append-pg-memory-stale-head").digest("hex")),
      receipt: deletionMemorySuccessor,
      expectedHeadRef: createCanonicalObjectVersionRef({ refType: "PreferenceMemory", refId: "01900000-0000-7000-8000-000000009999", objectVersion: "1", canonicalPayloadSha256: assertSha256(HASH) }),
    });
    assert.equal(staleHead.ok, false);
    if (!staleHead.ok) assert.equal(staleHead.error.code, "CURRENT_VERSION_CONFLICT");

    const rows = await pool.query("SELECT canonical_payload_jcs, canonical_payload, canonical_receipt_projection, canonical_receipt_projection_jcs, canonical_receipt_projection_sha256 FROM memory_versions WHERE memory_ref_id = $1 AND memory_object_version = $2", [memoryCreate.memoryRef!.refId, memoryCreate.memoryRef!.objectVersion]);
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0]!.canonical_payload_jcs, memoryCreate.canonicalPayloadJcs);
    const projection = projectProductionMemoryIssuerReceipt(memoryCreate);
    assert.equal(rows.rows[0]!.canonical_receipt_projection_jcs, projection.projectionJcs);
    assert.equal(rows.rows[0]!.canonical_receipt_projection_sha256, projection.projectionSha256);
    assert.deepEqual(rows.rows[0]!.canonical_receipt_projection, projection);
    assert.equal(JSON.stringify(rows.rows[0]!.canonical_payload).includes("User prefers tea"), true);
    const heads = await pool.query("SELECT memory_ref_id, memory_object_version FROM memory_slot_heads WHERE user_id = $1 AND slot = $2", [USER, "append.pg.slot"]);
    assert.deepEqual(heads.rows.map((row) => `${row.memory_ref_id}:${row.memory_object_version}`), [`${memoryCreate.memoryRef!.refId}:${memoryCreate.memoryRef!.objectVersion}`]);
    assert.equal(canonicalRefKey(memoryCreate.memoryRef!), `${memoryCreate.memoryRef!.refType}:${memoryCreate.memoryRef!.refId}:${memoryCreate.memoryRef!.objectVersion}:${memoryCreate.memoryRef!.canonicalPayloadSha256}`);
    const memoryLedger = await pool.query("SELECT count(*)::text AS count FROM idempotency_ledger WHERE scope = 'memory.canonical_append' AND idempotency_key = $1", ["append-pg-memory"]);
    assert.equal(memoryLedger.rows[0]?.count, "1");
    const memoryOutbox = await pool.query("SELECT count(*)::text AS count FROM outbox_events WHERE idempotency_scope = 'memory.outbox' AND idempotency_key = $1", ["append-pg-memory"]);
    assert.equal(memoryOutbox.rows[0]?.count, "1");
  } finally {
    await pool.query("DELETE FROM outbox_events WHERE idempotency_scope = 'memory.outbox' AND idempotency_key LIKE $1", [`append-pg-%`]);
    await pool.query("DELETE FROM idempotency_ledger WHERE scope = 'memory.canonical_append' AND idempotency_key LIKE $1", [`append-pg-%`]);
    await pool.query("DELETE FROM memory_slot_heads WHERE user_id = $1", [USER]);
    await pool.query("DELETE FROM memory_candidate_heads WHERE candidate_ref_id = $1", [candidateCreate.candidateRef!.refId]);
    await closePostgresPool(pool);
  }
});
