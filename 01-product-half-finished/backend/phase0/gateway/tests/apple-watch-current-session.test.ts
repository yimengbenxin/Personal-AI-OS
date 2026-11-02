import assert from 'node:assert/strict';
import test from 'node:test';
import { AppleWatchCredentialError } from '../../../services/platform-data/src/apple-physical-canary-binding-postgres.ts';
import { canonical, ContractError, digest } from '../../../services/personal-aios-integration/src/contracts.ts';
import type { RealtimeCurrentBindingProjection } from '../../../services/realtime-core/src/types.ts';
import { PHONE_CAPABILITIES } from '../../../services/personal-aios-integration/src/source-authority.ts';
import { FormalSourceAuthority } from '../src/personal-aios-formal-source.ts';

const NOW = Date.parse('2026-08-30T10:00:10.000Z');
const FUTURE = '2030-01-01T00:00:00.000Z';
const SESSION_1 = { ref_type: 'realtime_session', ref_id: 'phone-session-1' };
const LEASE_1 = { ref_type: 'device_lease', ref_id: 'phone-lease-1' };
const SESSION_2 = { ref_type: 'realtime_session', ref_id: 'phone-session-2' };
const LEASE_2 = { ref_type: 'device_lease', ref_id: 'phone-lease-2' };

test('direct Watch source follows session rotation, rejects an S1 source, and keeps pairing revocation separate', async () => {
  const token = 'watch-credential';
  const binding = {
    kind: 't02.apple.watch-binding.v2', bindingId: 'watch-binding', pairVersion: '2', userId: 'actual-owner', status: 'active',
    principalRef: 'actual-owner', iphone: { deviceId: 'phone', clientInstanceId: 'phone-client' },
    watch: { deviceId: 'watch-source', clientInstanceId: 'watch-client' }, installationId: 'watch-installation',
    issuedAt: '2026-08-30T10:00:00.000Z', objectVersion: '1', requestFingerprintSha256: 'a'.repeat(64),
    requestId: 'watch-request', idempotencyKey: 'watch-idempotency', canonicalPayloadSha256: 'b'.repeat(64),
  };
  let sessionRef = SESSION_1;
  let leaseRef = LEASE_1;
  let continuityId = 'continuity-1';
  let revoked = false;
  let sessionAvailable = true;
  let current: RealtimeCurrentBindingProjection | undefined;
  const lookups: unknown[] = [];
  const setCurrent = (epoch: string) => {
    current = { session: { userId: 'actual-owner', continuityId, connectionEpoch: epoch, state: 'active', continuityState: 'active',
      activeDeviceId: 'phone', continuityExpiresAt: FUTURE } as never,
      lease: { purpose: 'typed-submit', deviceLeaseRef: leaseRef, state: 'active', expiresAt: FUTURE } as never } as RealtimeCurrentBindingProjection;
  };
  setCurrent('1');
  const authority = new FormalSourceAuthority({
    watchCredentials: {
      resolveCredential: async (value: string) => {
        assert.equal(value, token);
        if (revoked) throw new AppleWatchCredentialError('credential_revoked', 403);
        if (!sessionAvailable) throw new AppleWatchCredentialError('service_unavailable', 503);
        return { binding, governance: { consent_record_refs: [{ ref_type: 'ConsentRecord', ref_id: 'watch-consent' }] },
          expiresAt: FUTURE, continuityId, realtimeSessionRef: sessionRef, iphoneDeviceLeaseRef: leaseRef };
      },
      withCredentialAdmission: async (_value: string, consume: (resolved: never, client: never) => Promise<unknown>) =>
        consume(undefined as never, undefined as never),
    } as never,
    ownerContext: { resolve: async () => { throw new Error('DIRECT_WATCH_MUST_NOT_RESOLVE_IPHONE_BEARER'); } },
    readCurrentBinding: async lookup => {
      lookups.push(lookup);
      assert.deepEqual(lookup, { realtimeSessionRef: sessionRef });
      return current;
    },
    sameRef: (left, right) => canonical(left) === canonical(right),
    resolveSource: async () => { throw new Error('DIRECT_WATCH_MUST_NOT_RESOLVE_PRIMARY_SOURCE'); },
    now: () => NOW,
  });
  const credential = authority.credentialForWatch(token);
  const source1 = await authority.authenticate(credential);
  assert.deepEqual(await authority.captureWatchContext(source1), { session: 'continuity-1', pairVersion: '2' });

  sessionRef = SESSION_2;
  leaseRef = LEASE_2;
  continuityId = 'continuity-2';
  setCurrent('3');
  const source2 = await authority.authenticate(credential);
  const captured = await authority.captureSource(source2);
  assert.equal(captured.trusted.device_id, 'watch-source');
  assert.equal(captured.trusted.channel, 'watch_https');
  assert.deepEqual(captured.binding, { realtimeSessionRef: SESSION_2, deviceLeaseRef: LEASE_2, continuityId: 'continuity-2',
    connectionEpoch: '3', userId: 'actual-owner', deviceId: 'watch-source', purpose: 'typed-submit' });
  assert.deepEqual(await authority.captureWatchContext(source2), { session: 'continuity-2', pairVersion: '2' });

  const unavailable = (error: unknown) => error instanceof ContractError && error.code === 'service_unavailable' && error.status === 503;
  await assert.rejects(authority.revalidate(source1), unavailable);
  await assert.rejects(authority.captureSource(source1), unavailable);
  await assert.rejects(authority.captureWatchContext(source1), unavailable);
  let consumed = false;
  await assert.rejects(authority.withVoiceAction(source1, 'data', async () => { consumed = true; }), unavailable);
  assert.equal(consumed, false);

  sessionAvailable = false;
  await assert.rejects(authority.authenticate(credential), error => error instanceof AppleWatchCredentialError &&
    error.reason === 'service_unavailable' && error.status === 503);
  assert.equal(binding.status, 'active', 'loss of the phone session must not revoke the durable pairing');
  sessionAvailable = true;
  current = undefined;
  await assert.rejects(authority.captureWatchContext(source2), unavailable);
  assert.equal(binding.status, 'active');
  setCurrent('3');
  revoked = true;
  await assert.rejects(authority.authenticate(credential), error => error instanceof AppleWatchCredentialError &&
    error.reason === 'credential_revoked' && error.status === 403);
  assert.ok(lookups.length >= 4);
});

test('WatchConnectivity routes through the rotated iPhone session and rejects the same pairing after revoke', async () => {
  const continuityId = 'continuity-after-rotation';
  const bindingRef = { ref_type: 'realtime_session', ref_id: 'rotated-phone-session' };
  const leaseRef = { ref_type: 'device_lease', ref_id: 'rotated-phone-lease' };
  const current = { session: { realtimeSessionRef: bindingRef, userId: 'actual-owner', continuityId, state: 'active',
      continuityState: 'active', connectionEpoch: '3', continuityExpiresAt: FUTURE, activeDeviceId: 'phone',
      activeDeviceLeaseRef: leaseRef, revision: '2', binding: { state: 'connected', realtimeSessionRef: bindingRef,
        deviceLeaseRef: leaseRef, continuityId, deviceId: 'phone', connectionEpoch: '3' } },
    lease: { realtimeSessionRef: bindingRef, deviceLeaseRef: leaseRef, continuityId, userId: 'actual-owner', deviceId: 'phone',
      state: 'active', expiresAt: FUTURE } } as unknown as RealtimeCurrentBindingProjection;
  const pairState = { pairVersion: '2', status: 'active', requiresRebind: false };
  const formalBinding = { kind: 't02.apple.watch-binding.v2', bindingId: 'durable-watch-binding', pairVersion: '2',
    userId: 'actual-owner', status: 'active', iphone: { deviceId: 'phone', clientInstanceId: 'phone-client' },
    watch: { deviceId: 'watch-source', clientInstanceId: 'watch-client' }, issuedAt: '2026-08-30T09:00:00.000Z' };
  const snapshot = { binding: current, formalWatchPairState: pairState, formalWatchBinding: formalBinding };
  const input = { request: { request_id: 'bootstrap' }, bearer: { principal: { opaque_ref: 'actual-owner' }, deviceId: 'phone' },
    governance: { accepted: true }, authority: { gateway: { identity: 'test-gateway', roomName: 'room' } },
    currentBinding: { realtimeSessionRef: bindingRef, deviceLeaseRef: leaseRef, continuityId, connectionEpoch: '3' },
    enabledMedia: { data: true, audio: false, video: false } } as never;
  const authority = new FormalSourceAuthority({
    ownerContext: { resolve: async () => ({ userId: 'actual-owner', deviceId: 'phone', purpose: 'typed-submit',
      capabilities: ['data'], occurredAt: '2026-08-30T10:00:00.000Z' as never }) },
    readCurrentBinding: async lookup => { assert.deepEqual(lookup, { realtimeSessionRef: bindingRef }); return current; },
    sameRef: (left, right) => canonical(left) === canonical(right),
    resolveSource: async () => ({ device_type: 'phone', channel: 'rtc_typed_text', capabilities: PHONE_CAPABILITIES,
      consent_ref: 'submit-consent', route_version: 'primary-route-after-rotation', output_modes: ['text'] }),
    watchSnapshot: { snapshotIsolation: 'REPEATABLE READ', readOnly: true,
      readCurrentBindingSnapshot: async lookup => { assert.deepEqual(lookup, { continuityId }); return snapshot as never; } },
  });
  const primary = await authority.authenticate(authority.credentialForBootstrap(input));
  const event = { principal_id: 'actual-owner', device_id: 'watch-source', device_type: 'watch', origin: 'device_observation',
    source: { channel: 'watch_connectivity', relay_device_id: 'phone' },
    content: { app_event: { origin: { device_id: 'watch-source', client_instance_id: 'watch-client' } } } } as never;
  const route = `route:watch:${digest({ primary: primary.route_version, device: 'watch-source', client: 'watch-client', pair: '2' })}`;
  assert.equal(Object.hasOwn(formalBinding, 'realtimeSessionRef'), false);
  assert.equal(Object.hasOwn(formalBinding, 'expiresAt'), false);
  await authority.verifyOutputRecipient(primary, event, route);

  pairState.status = 'revoked';
  pairState.requiresRebind = true;
  formalBinding.status = 'revoked';
  await assert.rejects(authority.verifyOutputRecipient(primary, event, route),
    error => error instanceof ContractError && error.code === 'SOURCE_WATCH_BINDING_DENIED' && error.status === 403);
});
