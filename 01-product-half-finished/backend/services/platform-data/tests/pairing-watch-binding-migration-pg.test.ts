import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createApplePhysicalCanaryBindingPostgres } from '../src/apple-physical-canary-binding-postgres.ts';
import { createProductionRealtimeCanonicalDeviceIdentityIssuer } from '../src/realtime-canonical-device-issuer.ts';
import {
  applyWatchMigrations, createWatchIdentity, createWatchTestDatabase,
  seedActivePhoneSession, seedPairedIphone, watchTestDatabaseUrl,
} from './watch-pg-test-support.ts';

test('0022 adopts eligible Watch receipts once and refuses to discard durable pairings on down',
  { skip: !watchTestDatabaseUrl }, async () => {
    assert.equal(new URL(watchTestDatabaseUrl!).hostname, '127.0.0.1');
    assert.equal(new URL(watchTestDatabaseUrl!).port, '55439');
    const migrations = new URL('../../../migrations/', import.meta.url);
    const up = await readFile(new URL('0022_pairing_watch_binding.up.sql', migrations), 'utf8');
    const down = await readFile(new URL('0022_pairing_watch_binding.down.sql', migrations), 'utf8');
    const verify = await readFile(new URL('0022_pairing_watch_binding.verify.sql', migrations), 'utf8');
    const database = await createWatchTestDatabase(watchTestDatabaseUrl!, 'watch_migration');
    const { pool } = database;
    let emptyDatabase: Awaited<ReturnType<typeof createWatchTestDatabase>> | undefined;
    try {
      await applyWatchMigrations(pool, migrations, file => file.startsWith('0022_'));
      const identity = createWatchIdentity();
      const canonicalDeviceIssuer = createProductionRealtimeCanonicalDeviceIdentityIssuer();
      const api = createApplePhysicalCanaryBindingPostgres({ pool, identity, canonicalDeviceIssuer,
        formalPrimaryAuthority: { resolve: async value => value as never } });
      const makePrimary = async (suffix: string) => {
        const deviceId = identity.createConnectionId({ deviceId: 'fixture', requestId: `migration-device-${suffix}` });
        const userId = identity.createConnectionId({ deviceId: deviceId as never, requestId: `migration-user-${suffix}` });
        const auth = { userId, deviceId, principalRef: userId, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          purpose: 'cycling_assistant', policyDecisionRef: { ref: `policy:${suffix}` }, capabilities: ['audio', 'data'] };
        const continuityId = identity.createContinuityId({ userId, requestId: `migration-continuity-${suffix}` });
        await seedPairedIphone(pool, auth);
        const primary = await seedActivePhoneSession(pool, identity, { userId, deviceId, continuityId,
          purpose: auth.purpose, policyDecisionRef: auth.policyDecisionRef, capabilities: auth.capabilities, requestSuffix: `migration-${suffix}` });
        return { auth, primary };
      };
      const adoptable = await makePrimary('adoptable');
      const mismatched = await makePrimary('mismatched-principal');

      const promoteLegacy = async (subject: typeof adoptable, input: {
        version: string; status: 'active' | 'revoked'; principalRef?: unknown; expired?: boolean;
      }) => {
        const requestId = `legacy-${randomUUID()}`;
        const canary = await api.issue({ requestId, idempotencyKey: requestId,
          realtimeSessionRef: subject.primary.realtimeSessionRef,
          iphoneDeviceLeaseRef: subject.primary.iphoneDeviceLeaseRef,
          iphoneCoreDeviceId: randomUUID(), iphoneLocalClientInstanceId: randomUUID(),
          watchCoreDeviceId: randomUUID(), watchLocalClientInstanceId: randomUUID(), ttlSeconds: 600 });
        const installationId = randomUUID();
        const principalRef = input.principalRef ?? subject.auth.userId;
        const issuedAt = input.expired ? new Date(Date.now() - 2 * 86_400_000).toISOString() : canary.issuedAt;
        const expiresAt = input.expired ? new Date(Date.now() - 86_400_000).toISOString() : canary.expiresAt;
        const { canonicalPayloadSha256: _canaryHash, ...canaryBody } = canary;
        const receiptBody = { ...canaryBody, kind: 't02.apple.watch-binding.v1', issuedAt, expiresAt,
          pairVersion: input.version, installationId, userId: subject.auth.userId, principalRef, status: input.status };
        const canonicalPayloadSha256 = createHash('sha256')
          .update(`paios.t02.apple-watch-binding.receipt.v1\n${canonicalJson(receiptBody)}`, 'utf8').digest('hex');
        const receipt = { ...receiptBody, canonicalPayloadSha256 };
        const revokedAt = input.status === 'revoked' ? new Date().toISOString() : null;
        const token = randomBytes(32).toString('base64url');
        const tokenHash = createHash('sha256').update(token).digest('hex');
        await pool.query(`UPDATE apple_physical_canary_bindings SET companion_source='apple_watch_binding_v1',
          user_id=$2,watch_installation_id=$3,pair_version=$4,principal_ref=$5::jsonb,state=$6,revoked_at=$7,
          issued_at=$8,expires_at=$9,receipt_jcs=$10,canonical_payload_sha256=$11,
          watch_token_sha256=$12,watch_token_expires_at=$9
          WHERE binding_id=$1`, [canary.bindingId, subject.auth.userId, installationId, input.version,
          JSON.stringify(principalRef), input.status, revokedAt, issuedAt, expiresAt, canonicalJson(receipt), canonicalPayloadSha256, tokenHash]);
        return { canary, receipt, token, tokenHash };
      };

      const retired = await promoteLegacy(adoptable, { version: '1', status: 'revoked' });
      const latest = await promoteLegacy(adoptable, { version: '2', status: 'active', expired: true });
      const rejectedByPrincipal = await promoteLegacy(mismatched, { version: '1', status: 'active',
        principalRef: identity.createConnectionId({ deviceId: mismatched.auth.deviceId, requestId: 'not-the-pair-owner' }) });
      const legacyProof = (await pool.query('SELECT receipt_jcs,canonical_payload_sha256 FROM apple_physical_canary_bindings WHERE binding_id=$1',
        [latest.canary.bindingId])).rows[0];
      assert.equal(legacyProof.receipt_jcs, canonicalJson(latest.receipt), 'the pickup seed is canonical legacy v1 receipt JSON');
      assert.equal(legacyProof.canonical_payload_sha256, latest.receipt.canonicalPayloadSha256,
        'the legacy row hash matches the v1 formal receipt domain');
      const legacyWatchLeaseIds = [retired, latest, rejectedByPrincipal].map(item =>
        (item.canary.watch.deviceLeaseRef as { readonly ref_id: string }).ref_id);

      await pool.query(up);
      const adoptedRow = (await pool.query('SELECT watch_binding,watch_token_sha256,watch_token_expires_at FROM paired_devices WHERE device_id=$1',
        [adoptable.auth.deviceId])).rows[0];
      assert.equal(adoptedRow.watch_binding.kind, 't02.apple.watch-binding.v2');
      assert.equal(adoptedRow.watch_binding.bindingId, latest.canary.bindingId,
        'the highest active pair version is adopted even when its session-derived expiry elapsed');
      assert.equal(adoptedRow.watch_binding.installationId, latest.receipt.installationId,
        'the Watch installation identity survives adoption');
      assert.equal(adoptedRow.watch_binding.iphone.deviceId, latest.receipt.iphone.deviceId);
      assert.equal(adoptedRow.watch_binding.iphone.clientInstanceId, latest.receipt.iphone.clientInstanceId);
      assert.equal(adoptedRow.watch_binding.watch.deviceId, latest.receipt.watch.deviceId);
      assert.equal(adoptedRow.watch_binding.watch.clientInstanceId, latest.receipt.watch.clientInstanceId);
      assert.equal(adoptedRow.watch_binding.pairVersion, '2');
      assert.equal(adoptedRow.watch_binding.principalRef, adoptable.auth.userId);
      assert.equal(adoptedRow.watch_binding.canonicalPayloadSha256, undefined);
      assert.equal(adoptedRow.watch_binding.realtimeSessionRef, undefined);
      assert.equal(adoptedRow.watch_binding.expiresAt, undefined);
      assert.equal(adoptedRow.watch_binding.iphone.deviceLeaseRef, undefined);
      assert.equal(adoptedRow.watch_binding.watch.deviceLeaseRef, undefined);
      assert.equal(adoptedRow.watch_token_sha256, latest.tokenHash);
      assert.ok(Date.parse(adoptedRow.watch_token_expires_at) < Date.now());

      const apiAfterMigration = createApplePhysicalCanaryBindingPostgres({ pool, identity, canonicalDeviceIssuer,
        formalPrimaryAuthority: { resolve: async value => value as never } });
      const regenerated = await apiAfterMigration.read(latest.canary.bindingId);
      assert.equal(regenerated?.kind, 't02.apple.watch-binding.v2');
      assert.match((regenerated as any).canonicalPayloadSha256, /^[0-9a-f]{64}$/);
      assert.deepEqual(await apiAfterMigration.readFormal({}, adoptable.auth).then(value => value.binding), regenerated);
      await assert.rejects(apiAfterMigration.resolveCredential(latest.token), /credential_expired/,
        'the valid but expired legacy bearer remains expired after its hash is adopted');
      const refresh = await apiAfterMigration.credential({ action: 'refresh', requestId: randomUUID(),
        watchDeviceId: latest.receipt.watch.deviceId, installationId: latest.receipt.installationId,
        expectedPairVersion: '2' }, adoptable.auth);
      assert.equal(refresh.status, 'credential', 'an expired adopted bearer can be refreshed through the authenticated pairing');
      assert.equal((await apiAfterMigration.resolveCredential(refresh.token as string)).binding.bindingId, latest.canary.bindingId);
      await assert.rejects(apiAfterMigration.resolveCredential(latest.token), /credential_invalid/,
        'the authenticated refresh replaces the expired bearer hash');
      const issue = await apiAfterMigration.credential({ action: 'issue', requestId: randomUUID(),
        watchDeviceId: latest.receipt.watch.deviceId, installationId: latest.receipt.installationId,
        expectedPairVersion: '2' }, adoptable.auth);
      assert.equal(issue.status, 'credential', 'a migrated active binding can issue a new bearer');
      assert.equal((await apiAfterMigration.resolveCredential(issue.token as string)).binding.bindingId, latest.canary.bindingId);
      await assert.rejects(apiAfterMigration.resolveCredential(refresh.token as string), /credential_invalid/,
        'issuing a replacement invalidates the prior bearer hash');
      assert.deepEqual(await apiAfterMigration.readFormal({}, mismatched.auth), {
        pairState: { pairVersion: '0', status: 'absent', requiresRebind: false }, binding: undefined,
      }, 'a binding whose principal differs from the iPhone owner is not adopted');

      assert.equal((await pool.query("SELECT count(*)::int AS n FROM apple_physical_canary_bindings WHERE companion_source='apple_watch_binding_v1'")).rows[0].n, 0,
        'legacy formal rows are removed after adoption');
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM device_leases WHERE lease_ref_id=ANY($1::uuid[]) AND state=\'released\'',
        [legacyWatchLeaseIds])).rows[0].n, legacyWatchLeaseIds.length,
      'all old companion leases are retired, including rows not adopted');
      assert.equal((await pool.query('SELECT state FROM device_leases WHERE lease_ref_id=$1', [adoptable.primary.leaseId])).rows[0].state, 'active',
        'the iPhone primary lease remains active');

      const verification = (await pool.query(verify)).rows[0];
      assert.equal(verification.complete, true);
      assert.equal(verification.touched, true);
      await pool.query(up);
      assert.deepEqual((await apiAfterMigration.read(latest.canary.bindingId)), regenerated,
        'rerunning the migration is idempotent');
      await assert.rejects(pool.query(down), /PAIRING_WATCH_BINDING_DOWN_REQUIRES_EMPTY_BINDINGS/);
      await pool.query('ROLLBACK');
      assert.deepEqual((await apiAfterMigration.readFormal({}, adoptable.auth)).binding, regenerated,
        'a refused down migration leaves the durable binding intact');

      emptyDatabase = await createWatchTestDatabase(watchTestDatabaseUrl!, 'watch_migration_empty');
      await applyWatchMigrations(emptyDatabase.pool, migrations, file => file.startsWith('0022_'));
      await emptyDatabase.pool.query(up);
      assert.equal((await emptyDatabase.pool.query(verify)).rows[0].complete, true);
      await emptyDatabase.pool.query(down);
      const absent = (await emptyDatabase.pool.query(verify)).rows[0];
      assert.equal(absent.complete, false);
      assert.equal(absent.touched, false, 'down removes the schema only after the binding table is empty');
    } finally {
      if (emptyDatabase) await emptyDatabase.close();
      await database.close();
    }
  });

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}
