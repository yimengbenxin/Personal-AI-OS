import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { T03_APPLE_CYCLING_PURPOSE } from '../../../phase0/gateway/src/t03-apple-cycling-lease-authority.ts';
import { createApplePhysicalCanaryBindingPostgres } from '../src/apple-physical-canary-binding-postgres.ts';
import { createProductionRealtimeCanonicalDeviceIdentityIssuer } from '../src/realtime-canonical-device-issuer.ts';
import {
  applyWatchMigrations, connectWatchDatabase, createWatchIdentity, createWatchTestDatabase,
  endPhoneSession, seedActivePhoneSession, seedPairedIphone, watchTestDatabaseUrl,
} from './watch-pg-test-support.ts';

test('formal Watch pairing survives a real primary-session rotation', { skip: !watchTestDatabaseUrl }, async () => {
  assert.equal(new URL(watchTestDatabaseUrl!).hostname, '127.0.0.1');
  assert.equal(new URL(watchTestDatabaseUrl!).port, '55439');
  const database = await createWatchTestDatabase(watchTestDatabaseUrl!, 'watch_rotation');
  const { pool } = database;
  try {
    const migrations = new URL('../../../migrations/', import.meta.url);
    const files = await applyWatchMigrations(pool, migrations);
    const durable = Boolean((await pool.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='paired_devices' AND column_name='watch_binding'`)).rows.length);
    assert.equal(durable, files.some(file => file.startsWith('0022_')),
      'the scenario selects the available source contract, not an unknown-field fallback');

    const identity = createWatchIdentity();
    const deviceId = identity.createConnectionId({ deviceId: 'fixture', requestId: 'rotation-primary' });
    const userId = identity.createConnectionId({ deviceId: deviceId as never, requestId: 'rotation-user' });
    const auth = { userId, deviceId, principalRef: userId, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      purpose: T03_APPLE_CYCLING_PURPOSE, policyDecisionRef: { ref: randomUUID() }, capabilities: ['audio', 'data'] };
    const continuityId = identity.createContinuityId({ userId, requestId: 'rotation-continuity' });
    await seedPairedIphone(pool, auth);
    const source = createApplePhysicalCanaryBindingPostgres({ pool, identity,
      canonicalDeviceIssuer: createProductionRealtimeCanonicalDeviceIdentityIssuer(),
      formalPrimaryAuthority: { resolve: async value => value as never } });
    const firstPrimary = await seedActivePhoneSession(pool, identity, { userId, deviceId, continuityId,
      purpose: auth.purpose, policyDecisionRef: auth.policyDecisionRef, capabilities: auth.capabilities, requestSuffix: 'rotation-first' });
    const requestId = randomUUID();
    const input = (durable ? {
      action: 'register', requestId, idempotencyKey: requestId, expectedPairVersion: '0', installationId: randomUUID(),
    } : {
      action: 'register', requestId, idempotencyKey: requestId, expectedPairVersion: '0', installationId: randomUUID(), ttlSeconds: 600,
      realtimeSessionRef: firstPrimary.realtimeSessionRef, iphoneDeviceLeaseRef: firstPrimary.iphoneDeviceLeaseRef,
    }) as never;
    const registered = await source.mutateFormal(input, auth);
    assert.equal(registered.pairVersion, '1');

    const readFor = (primary: typeof firstPrimary) => durable
      ? source.readFormal({}, auth)
      : source.readFormal({ realtimeSessionRef: primary.realtimeSessionRef,
        iphoneDeviceLeaseRef: primary.iphoneDeviceLeaseRef } as never, auth);
    assert.equal((await readFor(firstPrimary)).binding?.bindingId, registered.bindingId);

    await endPhoneSession(pool, firstPrimary.sessionId, firstPrimary.leaseId);
    const secondContinuityId = identity.createContinuityId({ userId, requestId: 'rotation-continuity-second' });
    const secondPrimary = await seedActivePhoneSession(pool, identity, { userId, deviceId, continuityId: secondContinuityId,
      purpose: auth.purpose, policyDecisionRef: auth.policyDecisionRef, capabilities: auth.capabilities, requestSuffix: 'rotation-second' });
    assert.notDeepEqual(secondPrimary.realtimeSessionRef, firstPrimary.realtimeSessionRef);
    assert.notEqual(secondPrimary.continuityId, firstPrimary.continuityId);
    const afterRotation = await readFor(secondPrimary);
    assert.equal(afterRotation.binding?.bindingId, registered.bindingId,
      'the pairing remains authoritative after the original RealtimeSession and DeviceLease end');
    assert.deepEqual(afterRotation.pairState, { pairVersion: '1', status: 'active', requiresRebind: false });
  } finally {
    await database.close();
  }
});
