import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createApplePhysicalCanaryBindingPostgres } from '../src/apple-physical-canary-binding-postgres.ts';
import { createProductionRealtimeCanonicalDeviceIdentityIssuer } from '../src/realtime-canonical-device-issuer.ts';
import { loadMigrations, migrateDatabase } from '../src/schema-migrator.ts';
import {
  connectWatchDatabase, createWatchIdentity, createWatchTestDatabase, endPhoneSession,
  seedActivePhoneSession, seedPairedIphone, watchTestDatabaseUrl,
} from './watch-pg-test-support.ts';

test('HTTPS Watch credentials rotate with the paired device and fence unpair during admission',
  { skip: !watchTestDatabaseUrl }, async context => {
    const logs: unknown[][] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      context.mock.method(console, method, (...args: unknown[]) => { logs.push(args); });
    }
    assert.equal(new URL(watchTestDatabaseUrl!).hostname, '127.0.0.1');
    assert.equal(new URL(watchTestDatabaseUrl!).port, '55439');
    const database = await createWatchTestDatabase(watchTestDatabaseUrl!, 'watch_credential');
    const { pool } = database;
    try {
      const migrations = new URL('../../../migrations/', import.meta.url);
      assert.equal((await migrateDatabase(pool, fileURLToPath(migrations))).verified, loadMigrations(fileURLToPath(migrations)).length);
      assert.equal((await migrateDatabase(pool, fileURLToPath(migrations))).applied.length, 0,
        'a second migrator pass verifies the already applied schema');

      const identity = createWatchIdentity();
      const deviceId = identity.createConnectionId({ deviceId: 'fixture', requestId: 'credential-phone' });
      const userId = identity.createConnectionId({ deviceId, requestId: 'credential-user' });
      const auth = { userId, deviceId, principalRef: userId, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        purpose: 'cycling_assistant', policyDecisionRef: { ref: 'policy:watch-credential' }, capabilities: ['audio', 'data'] };
      const continuityId = identity.createContinuityId({ userId, requestId: 'credential-continuity' });
      const governance = await seedPairedIphone(pool, auth);
      let primary = await seedActivePhoneSession(pool, identity, { userId, deviceId, continuityId,
        purpose: auth.purpose, policyDecisionRef: auth.policyDecisionRef, capabilities: auth.capabilities, requestSuffix: 'credential-one' });
      const owner = (resolve: (value: unknown) => Promise<unknown> = async value => value) =>
        createApplePhysicalCanaryBindingPostgres({ pool, identity,
          canonicalDeviceIssuer: createProductionRealtimeCanonicalDeviceIdentityIssuer(),
          formalPrimaryAuthority: { resolve: async value => await resolve(value) as never } });
      const api = owner();
      const register = { action: 'register' as const, requestId: 'credential-binding', idempotencyKey: 'credential-binding',
        expectedPairVersion: '0', installationId: randomUUID() };
      const binding = await api.mutateFormal(register, auth);
      assert.equal(binding.pairVersion, '1');
      assert.equal(binding.principalRef, userId);
      const readFormal = () => api.readFormal({}, auth);
      const assertCurrentPair = async (version: string, watchDeviceId: string) => {
        const formal = await readFormal();
        assert.deepEqual(formal.pairState, { pairVersion: version, status: 'active', requiresRebind: false });
        assert.equal(formal.binding?.pairVersion, version);
        assert.equal(formal.binding?.watch.deviceId, watchDeviceId);
      };
      await assertCurrentPair('1', binding.watch.deviceId);

      const issue = { action: 'issue' as const, requestId: randomUUID(), watchDeviceId: binding.watch.deviceId,
        installationId: binding.installationId, expectedPairVersion: binding.pairVersion };
      const issued = await api.credential(issue, auth);
      assert.equal(issued.status, 'credential');
      assert.equal(issued.pair_version, '1');
      assert.equal(issued.watch_device_id, binding.watch.deviceId);
      const firstToken = issued.token as string;
      assert.equal((await api.resolveCredential(firstToken)).binding.bindingId, binding.bindingId);
      await assertCurrentPair('1', binding.watch.deviceId);

      const { token: omittedToken, ...issuedOutcome } = issued;
      assert.equal(typeof omittedToken, 'string');
      const replay = await owner().credential(issue, auth);
      const { token: replayToken, ...replayOutcome } = replay;
      assert.deepEqual(replayOutcome, issuedOutcome);
      assert.notEqual(replayToken, omittedToken, 'idempotent credential replay returns a fresh bearer token');
      await assert.rejects(api.resolveCredential(omittedToken as string), /credential_invalid/);
      assert.equal((await api.resolveCredential(replayToken as string)).binding.bindingId, binding.bindingId);

      const concurrent = await Promise.all([api.credential(issue, auth), api.credential(issue, auth)]);
      for (const result of concurrent) {
        const { token, ...outcome } = result;
        assert.deepEqual(outcome, issuedOutcome);
        assert.notEqual(token, replayToken);
      }
      assert.notEqual(concurrent[0]!.token, concurrent[1]!.token);
      await assert.rejects(api.resolveCredential(replayToken as string), /credential_invalid/);
      const currentTokens = await Promise.allSettled(concurrent.map(result => api.resolveCredential(result.token as string)));
      assert.equal(currentTokens.filter(result => result.status === 'fulfilled').length, 1,
        'concurrent replay leaves only the last committed token active');
      for (const result of currentTokens) {
        if (result.status === 'rejected') assert.match(result.reason.message, /credential_invalid/);
      }
      let activeToken = concurrent[currentTokens.findIndex(result => result.status === 'fulfilled')]!.token as string;

      await assert.rejects(api.credential({ ...issue, action: 'refresh' }, auth), /request_conflict/);
      assert.deepEqual(await api.credential({ ...issue, requestId: randomUUID(), expectedPairVersion: '9' }, auth),
        { status: 'failed', reason: 'pair_version_conflict' });
      assert.deepEqual(await api.credential({ ...issue, requestId: randomUUID(), watchDeviceId: randomUUID() }, auth),
        { status: 'failed', reason: 'watch_scope_denied' });
      for (const token of ['', 'bad', 'x'.repeat(43)]) await assert.rejects(api.resolveCredential(token), /credential_invalid/);

      for (const drift of [
        { principalRef: identity.createConnectionId({ deviceId, requestId: 'credential-other-principal' }) },
        { policyDecisionRef: { changed: true } },
        { deviceId: identity.createConnectionId({ deviceId, requestId: 'credential-other-device' }) },
        { purpose: 'changed-purpose' },
        { capabilities: ['data'] },
      ]) {
        let reads = 0;
        const changing = owner(async value => ++reads === 1 ? value : { ...auth, ...drift });
        await assert.rejects(changing.credential({ ...issue, requestId: randomUUID() }, auth), /watch_scope_denied/);
        assert.equal(reads, 2, 'credential mutation rechecks the authenticated authority after locking the pairing');
      }

      const { token: currentToken, ...credentialOutcome } = await api.credential({ ...issue, requestId: randomUUID() }, auth);
      activeToken = currentToken as string;
      const storedPair = (await pool.query(`SELECT watch_binding,watch_token_sha256,watch_token_expires_at,watch_token_revoked
        FROM paired_devices WHERE device_id=$1`, [deviceId])).rows[0];
      assert.equal(storedPair.watch_binding.canonicalPayloadSha256, undefined);
      assert.equal(storedPair.watch_binding.realtimeSessionRef, undefined);
      assert.equal(storedPair.watch_binding.expiresAt, undefined);
      assert.equal(storedPair.watch_binding.iphone.deviceLeaseRef, undefined);
      assert.equal(storedPair.watch_binding.watch.deviceLeaseRef, undefined);
      assert.equal(storedPair.watch_token_revoked, false);
      assert.equal(storedPair.watch_token_sha256, createHash('sha256').update(currentToken as string).digest('hex'));
      assert.ok(Date.parse(storedPair.watch_token_expires_at) > Date.now());
      assert.deepEqual(governance.policy_decision_refs[0], auth.policyDecisionRef);
      assert.deepEqual(governance.purpose_scopes, [auth.purpose]);
      assert.equal(credentialOutcome.status, 'credential');

      const initialSession = primary;
      await endPhoneSession(pool, primary.sessionId, primary.leaseId);
      const secondContinuityId = identity.createContinuityId({ userId, requestId: 'credential-continuity-two' });
      primary = await seedActivePhoneSession(pool, identity, { userId, deviceId, continuityId: secondContinuityId,
        purpose: auth.purpose, policyDecisionRef: auth.policyDecisionRef, capabilities: auth.capabilities, requestSuffix: 'credential-two' });
      const rotated = await api.resolveCredential(activeToken);
      assert.equal(rotated.binding.bindingId, binding.bindingId, 'the credential remains bound to the paired Watch');
      assert.equal(rotated.continuityId, secondContinuityId,
        'a durable pairing resolves against the new session continuity, not the prior continuity');
      assert.notEqual(rotated.continuityId, initialSession.continuityId);
      assert.deepEqual(rotated.realtimeSessionRef, primary.realtimeSessionRef);
      assert.deepEqual(rotated.iphoneDeviceLeaseRef, primary.iphoneDeviceLeaseRef);
      assert.notDeepEqual(primary.realtimeSessionRef, initialSession.realtimeSessionRef);
      await assertCurrentPair('1', binding.watch.deviceId);

      await endPhoneSession(pool, primary.sessionId, primary.leaseId);
      assert.deepEqual((await readFormal()).binding, binding, 'the durable pairing stays active without a live phone session');
      await assert.rejects(api.resolveCredential(activeToken), (error: any) =>
        error.reason === 'service_unavailable' && error.status === 503);

      const thirdContinuityId = identity.createContinuityId({ userId, requestId: 'credential-continuity-three' });
      primary = await seedActivePhoneSession(pool, identity, { userId, deviceId, continuityId: thirdContinuityId,
        purpose: auth.purpose, policyDecisionRef: auth.policyDecisionRef, capabilities: auth.capabilities, requestSuffix: 'credential-three' });
      const restored = await api.resolveCredential(activeToken);
      assert.deepEqual(restored.realtimeSessionRef, primary.realtimeSessionRef);
      assert.equal(restored.continuityId, thirdContinuityId);

      const refresh = { ...issue, action: 'refresh' as const, requestId: randomUUID() };
      const refreshed = await api.credential(refresh, auth);
      assert.equal(refreshed.status, 'credential');
      assert.notEqual(refreshed.token, activeToken);
      await assert.rejects(api.resolveCredential(activeToken), /credential_invalid/);
      await pool.query("UPDATE paired_devices SET watch_token_expires_at=now()-interval '1 second' WHERE device_id=$1", [deviceId]);
      await assert.rejects(api.resolveCredential(refreshed.token as string), /credential_expired/);
      const usable = await api.credential({ ...issue, action: 'refresh', requestId: randomUUID() }, auth);
      assert.equal(usable.pair_version, '1');

      const revokeRequest = { ...issue, action: 'revoke' as const, requestId: randomUUID() };
      const credentialRevoked = await api.credential(revokeRequest, auth);
      assert.equal(credentialRevoked.status, 'revoked');
      assert.equal(credentialRevoked.token, undefined);
      await assert.rejects(api.resolveCredential(usable.token as string), (error: any) =>
        error.reason === 'credential_revoked' && error.status === 403);
      const newer = await api.credential({ ...issue, requestId: randomUUID() }, auth);
      assert.equal(newer.status, 'credential');
      assert.deepEqual(await owner().credential(revokeRequest, auth), credentialRevoked,
        'replaying a credential revoke does not revoke a later credential issue');
      assert.equal((await api.resolveCredential(newer.token as string)).binding.bindingId, binding.bindingId);

      let revokeEntered!: () => void;
      let revokeRelease!: () => void;
      const revokeInside = new Promise<void>(resolve => { revokeEntered = resolve; });
      const revokeGate = new Promise<void>(resolve => { revokeRelease = resolve; });
      const admittedForRevoke = api.withCredentialAdmission(newer.token as string, async () => {
        revokeEntered();
        await revokeGate;
        return 'admitted';
      });
      await revokeInside;
      const bindingRevoke = api.mutateFormal({ action: 'revoke', requestId: randomUUID(), idempotencyKey: randomUUID(), expectedPairVersion: '1' }, auth);
      void bindingRevoke.catch(() => undefined);
      let revokeQueued = false;
      for (let attempt = 0; attempt < 200 && !revokeQueued; attempt++) {
        revokeQueued = (await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
          AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE 'SELECT *, transaction_timestamp() AS observed_at FROM paired_devices%'`)).rows.length > 0;
        if (!revokeQueued) await new Promise(resolve => setTimeout(resolve, 10));
      }
      revokeRelease();
      assert.equal(await admittedForRevoke, 'admitted');
      assert.equal((await bindingRevoke).pairVersion, '2');
      assert.equal(revokeQueued, true, 'formal unpair waits until admitted Watch work completes');
      await assert.rejects(api.resolveCredential(newer.token as string), (error: any) =>
        error.reason === 'credential_revoked' && error.status === 403);
      assert.deepEqual(await api.credential(issue, auth), { status: 'failed', reason: 'pair_version_conflict' },
        'credential replay rechecks the current pair version');

      const reRegistered = await api.mutateFormal({ ...register, requestId: 'credential-reregister',
        idempotencyKey: 'credential-reregister', expectedPairVersion: '2', installationId: randomUUID() }, auth);
      assert.equal(reRegistered.pairVersion, '3');
      const ownerToken = await api.credential({ ...issue, requestId: randomUUID(), watchDeviceId: reRegistered.watch.deviceId,
        installationId: reRegistered.installationId, expectedPairVersion: '3' }, auth);
      await pool.query("UPDATE paired_devices SET status='revoked',revoked_at=now() WHERE device_id=$1", [deviceId]);
      await assert.rejects(api.resolveCredential(ownerToken.token as string), (error: any) =>
        error.reason === 'watch_unregistered' && error.status === 403,
      'a valid bearer stops authorizing when its owning iPhone pairing is revoked');

      const rePairedDeviceId = identity.createConnectionId({ deviceId: 'fixture', requestId: 'credential-re-paired-phone' });
      const rePairedAuth = { ...auth, deviceId: rePairedDeviceId, principalRef: userId,
        policyDecisionRef: { ref: 'policy:watch-credential-re-pair' } };
      await seedPairedIphone(pool, rePairedAuth);
      const rePairedApi = owner();
      assert.equal((await rePairedApi.readFormal({}, rePairedAuth)).binding, undefined,
        'a newly paired iPhone for the same user does not inherit the revoked phone’s Watch binding');
      await assert.rejects(rePairedApi.resolveCredential(ownerToken.token as string), (error: any) =>
        error.reason === 'watch_unregistered' && error.status === 403,
      'an old bearer stays unregistered after the same user pairs a new iPhone');
      await assert.rejects(rePairedApi.credential(issue, rePairedAuth), (error: any) =>
        error.reason === 'watch_unregistered' && error.status === 403,
      'the new iPhone must enroll its own Watch binding before issuing credentials');

      const rows = (await pool.query('SELECT row_to_json(ledger)::text AS value FROM idempotency_ledger ledger')).rows;
      assert.ok(rows.length > 0);
      const bearerPattern = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/;
      for (const row of rows) assert.ok(!bearerPattern.test(row.value), 'no idempotency row contains a plaintext bearer token');
      const durable = (await pool.query("SELECT response FROM idempotency_ledger WHERE scope='apple.watch.credential' AND idempotency_key=$1",
        [`${userId}:${issue.requestId}`])).rows[0].response;
      assert.deepEqual(durable, issuedOutcome, 'the stored result contains only the non-secret credential outcome');
      assert.ok(!bearerPattern.test(JSON.stringify(logs)), 'no captured application log contains a bearer token');
    } finally {
      await database.close();
    }
  });
