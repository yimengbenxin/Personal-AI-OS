process.env.PAIOS_PUBLIC_API_URL = 'https://ai.example.invalid';
import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { RealtimePublicControlController } from '../../../phase0/gateway/src/realtime-public-control-controller.ts';
import { RealtimePublicControlRuntime } from '../../../phase0/gateway/src/realtime-public-control-runtime.ts';
import { validateAppleProductionEnrollmentBundle } from '../../../phase0/gateway/src/apple-production-enrollment-bundle.ts';
import { createRuntimeCurrentBindingProvider } from '../../../phase0/gateway/src/apple-production-enrollment-owner.ts';
import { T03_APPLE_CYCLING_PURPOSE } from '../../../phase0/gateway/src/t03-apple-cycling-lease-authority.ts';
import { createApplePhysicalCanaryBindingPostgres, type AppleFormalWatchMutationInput } from '../src/apple-physical-canary-binding-postgres.ts';
import { createProductionRealtimeCanonicalDeviceIdentityIssuer } from '../src/realtime-canonical-device-issuer.ts';
import { withTransaction } from '../src/transaction.ts';
import {
  applyWatchMigrations, connectWatchDatabase, createWatchIdentity, createWatchTestDatabase,
  endPhoneSession, seedActivePhoneSession, seedPairedIphone, watchTestDatabaseUrl,
} from './watch-pg-test-support.ts';

const makeOwner = (pool: ReturnType<typeof connectWatchDatabase>, identity = createWatchIdentity()) =>
  createApplePhysicalCanaryBindingPostgres({ pool, identity,
    canonicalDeviceIssuer: createProductionRealtimeCanonicalDeviceIdentityIssuer(),
    formalPrimaryAuthority: { resolve: async value => value as never } });

const childRequest = process.env.PAIOS_WATCH_CHILD;
if (childRequest) {
  const { input, auth } = JSON.parse(childRequest) as { input: AppleFormalWatchMutationInput; auth: unknown };
  const pool = connectWatchDatabase(watchTestDatabaseUrl!);
  try { process.stdout.write(JSON.stringify(await makeOwner(pool).mutateFormal(input, auth))); }
  finally { await pool.end(); }
} else test('formal Watch PostgreSQL owner preserves pairing across session rotation and CAS',
  { skip: !watchTestDatabaseUrl }, async () => {
    const migrations = new URL('../../../migrations/', import.meta.url);
    assert.equal(new URL(watchTestDatabaseUrl!).hostname, '127.0.0.1');
    assert.equal(new URL(watchTestDatabaseUrl!).port, '55439');
    const database = await createWatchTestDatabase(watchTestDatabaseUrl!, 'formal_watch');
    const { pool } = database;
    try {
      await applyWatchMigrations(pool, migrations);
      const identity = createWatchIdentity();
      const deviceId = identity.createConnectionId({ deviceId: 'fixture', requestId: 'primary' });
      const userId = identity.createConnectionId({ deviceId: deviceId as never, requestId: 'user' });
      const auth = { userId, deviceId, principalRef: userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(), purpose: T03_APPLE_CYCLING_PURPOSE,
        policyDecisionRef: { ref: 'policy:watch-formal' }, capabilities: ['audio', 'data'] };
      const continuityId = identity.createContinuityId({ userId, requestId: 'formal-continuity' });
      await seedPairedIphone(pool, auth);
      const firstPrimary = await seedActivePhoneSession(pool, identity, { userId, deviceId, continuityId,
        purpose: auth.purpose, policyDecisionRef: auth.policyDecisionRef, capabilities: auth.capabilities, requestSuffix: 'formal-first' });
      const api = makeOwner(pool, identity);
      const mutation = (requestId: string, action: AppleFormalWatchMutationInput['action'], expectedPairVersion: string,
        installationId = randomUUID()): AppleFormalWatchMutationInput => ({
        action, requestId, idempotencyKey: requestId, expectedPairVersion,
        ...(action === 'revoke' ? {} : { installationId }),
      });

      const routeOwner = createApplePhysicalCanaryBindingPostgres({ pool, identity,
        canonicalDeviceIssuer: createProductionRealtimeCanonicalDeviceIdentityIssuer(),
        formalPrimaryAuthority: { resolve: async bearer => {
          assert.deepEqual(bearer, { principal: userId, deviceId });
          return auth as never;
        } } });
      let bootstrapCalls = 0;
      const unused = async () => { bootstrapCalls += 1; throw new Error('UNEXPECTED_SESSION_OPERATION'); };
      const runtime = new RealtimePublicControlRuntime({ watchBinding: routeOwner,
        governance: { evaluate: unused }, sessions: { bootstrap: unused, refresh: unused, endContinuity: unused },
        mediaStop: { claim: unused, complete: unused }, e2ee: { issue: unused }, e2eeCiphertext: { resolve: unused },
        tokenSigner: { assertProjectUrl() {}, sign: unused, close() {} },
        participant: { connect: unused, disconnect: unused,
          snapshot: () => ({ connected: false, transportState: 'disconnected' }), close: async () => undefined } } as never);
      const controller = new RealtimePublicControlController({ enabled: true, controlHost: 'ai.example.invalid', runtime,
        edge: { authorize: async () => undefined }, bearer: { authorize: async input => {
          assert.equal(input.operation, 'bootstrap');
          assert.equal(input.request.operation, 'watch_binding');
          return { principal: userId, deviceId };
        } } });
      const route = async (input?: AppleFormalWatchMutationInput) => {
        const body = input === undefined ? { operation: 'watch_binding' } : {
          operation: 'watch_binding', action: input.action, request_id: input.requestId,
          idempotency_key: input.idempotencyKey, expected_pair_version: input.expectedPairVersion,
          ...(input.action === 'revoke' ? {} : { installation_id: input.installationId }),
        };
        const bytes = Buffer.from(JSON.stringify(body));
        const request = Readable.from([bytes]);
        Object.assign(request, { method: 'POST', url: input === undefined
          ? '/v1/realtime/watch-binding/read' : '/v1/realtime/watch-binding',
        socket: { remoteAddress: '127.0.0.1' }, rawHeaders: ['Content-Type', 'application/json',
          'Content-Length', String(bytes.length), 'Authorization', 'Bearer fixture-watch-formal-token'] });
        let status = 0;
        let response = '';
        const capture = { headersSent: false, writableEnded: false,
          writeHead(value: number) { status = value; this.headersSent = true; },
          end(value: string) { response = value; this.writableEnded = true; } };
        assert.equal(await controller.handle(request as never, capture as never), true);
        return { status, body: JSON.parse(response) as Record<string, any> };
      };
      const enrollmentProjection = createRuntimeCurrentBindingProvider(pool, { userId, deviceId, principalRef: userId });

      const initial = mutation('formal-register', 'register', '0');
      await assert.rejects(api.mutateFormal(initial, { ...auth,
        principalRef: identity.createConnectionId({ deviceId, requestId: 'wrong-principal' }) }), /APPLE_FORMAL_WATCH_AUTHORITY_MISMATCH/);
      await assert.rejects(api.mutateFormal(initial, { ...auth,
        capabilities: ['data'] }), /APPLE_FORMAL_WATCH_AUTHORITY_POLICY_MISMATCH/);
      await assert.rejects(api.mutateFormal({ ...initial, ttlSeconds: 600 } as never, auth), /APPLE_FORMAL_WATCH_INPUT_INVALID/);

      const canary = await api.issue({ requestId: 'legacy-canary', idempotencyKey: 'legacy-canary',
        realtimeSessionRef: firstPrimary.realtimeSessionRef, iphoneDeviceLeaseRef: firstPrimary.iphoneDeviceLeaseRef,
        iphoneCoreDeviceId: randomUUID(), iphoneLocalClientInstanceId: randomUUID(),
        watchCoreDeviceId: randomUUID(), watchLocalClientInstanceId: randomUUID(), ttlSeconds: 500 });
      assert.equal(canary.kind, 't02.apple.physical-canary-binding.v1');
      assert.equal((await api.readFormal({}, auth)).binding, undefined, 'a physical canary receipt is not formal pairing authority');
      const beforeFormal = await enrollmentProjection.readCurrentBindingSnapshot!();
      assert.equal((beforeFormal as any).formalWatchBinding, undefined);
      assert.deepEqual((beforeFormal as any).formalWatchPairState, { pairVersion: '0', status: 'absent', requiresRebind: false });
      assert.equal((beforeFormal as any).handoffDeviceId, undefined);
      assert.deepEqual(await route(), { status: 200, body: { operation: 'watch_binding',
        pair_state: { pair_version: '0', status: 'absent', requires_rebind: false }, binding: null } });

      const routeRegistration = await route(initial);
      assert.equal(routeRegistration.status, 200, JSON.stringify(routeRegistration.body));
      assert.equal(bootstrapCalls, 0, 'public Watch pairing uses the real PostgreSQL owner without bootstrapping a phone session');
      const registered = await api.mutateFormal(initial, auth);
      assert.equal(registered.status, 'active');
      assert.equal(registered.pairVersion, '1');
      assert.equal(registered.principalRef, userId);
      assert.deepEqual(routeRegistration.body.binding, registered,
        'the public mutation route and direct source API share the same PostgreSQL authority');
      const formal = await api.readFormal({}, auth);
      assert.deepEqual(formal.pairState, { pairVersion: '1', status: 'active', requiresRebind: false });
      assert.deepEqual(formal.binding, registered);
      assert.deepEqual(await route(), { status: 200, body: { operation: 'watch_binding',
        pair_state: { pair_version: '1', status: 'active', requires_rebind: false }, binding: registered } });
      const envelope = await enrollmentProjection.readCurrentBindingSnapshot!();
      assert.deepEqual((envelope as any).formalWatchBinding, registered);
      assert.deepEqual((envelope as any).formalWatchPairState, { pairVersion: '1', status: 'active', requiresRebind: false });
      assert.equal((envelope as any).handoffDeviceId, registered.watch.deviceId);
      const changedPrincipal = identity.createConnectionId({ deviceId, requestId: 'changed-snapshot-principal' });
      const changedGrant = await createRuntimeCurrentBindingProvider(pool, { userId, deviceId,
        readPrincipalRef: () => changedPrincipal }).readCurrentBindingSnapshot!();
      assert.equal((changedGrant as any).formalWatchBinding, undefined);
      assert.deepEqual((changedGrant as any).formalWatchPairState,
        { pairVersion: '1', status: 'active', requiresRebind: true },
        'a snapshot with a different authenticated principal cannot consume the pair');

      const canonicalBodies = Object.fromEntries([
        ['bootstrap', 'bootstrap'], ['realtime_e2ee_key_resolve', 'e2ee/key/resolve'],
        ['connected_credential_refresh', 'credentials/refresh'], ['media_stop', 'media/stop'],
        ['end_continuity', 'end-continuity'],
      ].map(([operation, path]) => {
        const body = Buffer.from(JSON.stringify({ operation }));
        return [operation, { route: `/v1/realtime/${path}`, body_base64: body.toString('base64'),
          body_sha256: createHash('sha256').update(body).digest('hex') }];
      }));
      const enrollmentBundle = { schema: 'paios.realtime-production-enrollment-bundle.v1',
        origin: 'https://ai.example.invalid',
        credential_ref: { ...(firstPrimary.realtimeSessionRef as Record<string, unknown>), ref_type: 'DeviceCredential' },
        expires_at: auth.expiresAt,
        binding: { realtime_session_ref: firstPrimary.realtimeSessionRef, device_lease_ref: firstPrimary.iphoneDeviceLeaseRef,
          continuity_id: continuityId, connection_epoch: '1' },
        canonical_bodies: canonicalBodies, formal_watch_binding: registered,
        formal_watch_pair_state: { pair_version: '1', status: 'active', requires_rebind: false } };
      assert.deepEqual((validateAppleProductionEnrollmentBundle(Buffer.from(JSON.stringify(enrollmentBundle))) as any)
        .formal_watch_binding, registered, 'enrollment accepts the real formal receipt');
      assert.throws(() => validateAppleProductionEnrollmentBundle(Buffer.from(JSON.stringify({ ...enrollmentBundle,
        formal_watch_binding: canary }))), /APPLE_FORMAL_WATCH_SOURCE_INVALID/,
      'enrollment rejects a canary receipt in the formal field');
      assert.throws(() => validateAppleProductionEnrollmentBundle(Buffer.from(JSON.stringify({ ...enrollmentBundle,
        formal_watch_binding: { ...registered, canonicalPayloadSha256: 'a'.repeat(64) } }))), /HASH_DRIFT/,
      'enrollment checks the formal receipt hash');
      assert.deepEqual(await api.readActiveByPrimary({ realtimeSessionRef: firstPrimary.realtimeSessionRef,
        iphoneDeviceLeaseRef: firstPrimary.iphoneDeviceLeaseRef }), canary,
      'the formal pair route leaves the separate physical-canary source unchanged');
      const storedBody = (await pool.query('SELECT watch_binding FROM paired_devices WHERE device_id=$1', [deviceId])).rows[0].watch_binding;
      assert.equal(storedBody.canonicalPayloadSha256, undefined, 'the pairing stores a hashless v2 receipt body');
      assert.deepEqual(await api.read(registered.bindingId), registered, 'the receipt hash is regenerated from the stored body');
      assert.deepEqual(await withTransaction(pool, client => api.readFormalByPrimaryInTransaction(client, { userId, deviceId }),
        { isolation: 'REPEATABLE READ', readOnly: true }), registered);

      const replay = await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['--experimental-strip-types', fileURLToPath(import.meta.url)], {
          env: { ...process.env, PAIOS_WATCH_TEST_DATABASE_URL: databaseUrl(database.name),
            PAIOS_WATCH_CHILD: JSON.stringify({ input: initial, auth }) }, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = ''; let stderr = '';
        child.stdout.on('data', chunk => stdout += chunk);
        child.stderr.on('data', chunk => stderr += chunk);
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
      });
      assert.deepEqual(JSON.parse(replay), registered, 'idempotent replay survives a new Node process');

      const ledger = (await pool.query("SELECT response_hash FROM idempotency_ledger WHERE scope='apple.watch.binding.mutate' AND idempotency_key=$1",
        [initial.idempotencyKey])).rows[0];
      assert.ok(ledger, 'formal mutation writes an idempotency record');
      await pool.query("UPDATE idempotency_ledger SET response_hash=$2 WHERE scope='apple.watch.binding.mutate' AND idempotency_key=$1",
        [initial.idempotencyKey, 'f'.repeat(64)]);
      await assert.rejects(api.mutateFormal(initial, auth), /IDEMPOTENCY_STATE_INVALID/);
      await pool.query("UPDATE idempotency_ledger SET response_hash=$2 WHERE scope='apple.watch.binding.mutate' AND idempotency_key=$1",
        [initial.idempotencyKey, ledger.response_hash]);
      await assert.rejects(api.mutateFormal({ ...initial, installationId: randomUUID() }, auth), /CONFLICT/);

      await pool.query(`CREATE FUNCTION reject_formal_watch() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.watch_binding->>'requestId'='rollback-replace' THEN RAISE EXCEPTION 'FIXTURE_INSERT_FAILURE'; END IF; RETURN NEW; END $$`);
      await pool.query('CREATE TRIGGER reject_formal_watch BEFORE UPDATE OF watch_binding ON paired_devices FOR EACH ROW EXECUTE FUNCTION reject_formal_watch()');
      const before = await pool.query(`SELECT
        (SELECT count(*) FROM idempotency_ledger WHERE scope='apple.watch.binding.mutate')::int AS ledger,
        (SELECT count(*) FROM outbox_events WHERE event_type LIKE 'apple.watch.binding.%')::int AS events`);
      await assert.rejects(api.mutateFormal(mutation('rollback-replace', 'replace', '1'), auth), /FIXTURE_INSERT_FAILURE/);
      assert.deepEqual((await api.readFormal({}, auth)).binding, registered, 'failed replacement rolls the pairing update back');
      assert.deepEqual((await pool.query(`SELECT
        (SELECT count(*) FROM idempotency_ledger WHERE scope='apple.watch.binding.mutate')::int AS ledger,
        (SELECT count(*) FROM outbox_events WHERE event_type LIKE 'apple.watch.binding.%')::int AS events`)).rows[0], before.rows[0],
      'rollback leaves neither an idempotency receipt nor an outbox event');
      await pool.query('DROP TRIGGER reject_formal_watch ON paired_devices');
      await pool.query('DROP FUNCTION reject_formal_watch()');

      const firstSnapshot = await withTransaction(pool,
        client => api.readFormalByPrimaryInTransaction(client, { userId, deviceId }),
        { isolation: 'REPEATABLE READ', readOnly: true });
      assert.deepEqual(firstSnapshot, registered);
      const contenders = [mutation('replace-one', 'replace', '1'), mutation('replace-two', 'replace', '1')];
      const outcomes = await withTransaction(pool, async client => {
        const prior = await api.readFormalByPrimaryInTransaction(client, { userId, deviceId });
        const writes = await Promise.allSettled(contenders.map(input => makeOwner(pool).mutateFormal(input, auth)));
        assert.deepEqual(await api.readFormalByPrimaryInTransaction(client, { userId, deviceId }), prior,
          'a repeatable-read snapshot keeps the pre-contender binding');
        return writes;
      }, { isolation: 'REPEATABLE READ', readOnly: true });
      assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(outcomes.filter(result => result.status === 'rejected').length, 1);
      const replacement = outcomes.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<typeof registered>;
      assert.equal(replacement.value.pairVersion, '2');
      assert.equal(await api.read(registered.bindingId), undefined, 'the paired row owns the current receipt, not formal history');

      const revoked = await api.mutateFormal(mutation('formal-revoke', 'revoke', '2'), auth);
      assert.equal(revoked.status, 'revoked');
      assert.equal(revoked.pairVersion, '3');
      assert.deepEqual(await api.readFormal({}, auth), {
        pairState: { pairVersion: '3', status: 'revoked', requiresRebind: true }, binding: undefined,
      });
      const reRegistered = await api.mutateFormal(mutation('formal-reregister', 'register', '3'), auth);
      assert.equal(reRegistered.pairVersion, '4');

      await endPhoneSession(pool, firstPrimary.sessionId, firstPrimary.leaseId);
      const secondPrimary = await seedActivePhoneSession(pool, identity, { userId, deviceId, continuityId,
        purpose: auth.purpose, policyDecisionRef: auth.policyDecisionRef, capabilities: auth.capabilities, requestSuffix: 'formal-second' });
      assert.deepEqual((await api.readFormal({}, auth)).binding, reRegistered,
        'the durable binding remains readable after the primary session and lease rotate');
      assert.notDeepEqual(secondPrimary.realtimeSessionRef, firstPrimary.realtimeSessionRef);

      const unpaired = await pool.query("UPDATE paired_devices SET status='revoked',revoked_at=now() WHERE device_id=$1", [deviceId]);
      assert.equal(unpaired.rowCount, 1);
      await assert.rejects(api.readFormal({}, auth), /APPLE_FORMAL_WATCH_AUTHORITY_MISMATCH/);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM apple_physical_canary_bindings WHERE companion_source='apple_watch_binding_v1'")).rows[0].n, 0,
        'formal state has no parallel canary-table copy');
    } finally {
      await database.close();
    }
  });

function databaseUrl(name: string): string {
  const value = watchTestDatabaseUrl!;
  const target = new URL(value);
  target.pathname = `/${name}`;
  return target.href;
}
