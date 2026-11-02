import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createPostgresPool } from '../src/postgres-pool.ts';
import { createProductionRealtimeIdentityPort } from '../src/realtime-identity-issuer.ts';

export const watchTestDatabaseUrl = process.env.PAIOS_WATCH_TEST_DATABASE_URL;
export type WatchPool = ReturnType<typeof createPostgresPool>;
export type WatchIdentity = ReturnType<typeof createProductionRealtimeIdentityPort>;

export function connectWatchDatabase(value: string): WatchPool {
  const parsed = new URL(value);
  return createPostgresPool({ host: parsed.hostname, port: Number(parsed.port), database: parsed.pathname.slice(1),
    user: parsed.username, password: parsed.password, max: 8 });
}

export async function createWatchTestDatabase(value: string, prefix: string) {
  const admin = connectWatchDatabase(value);
  const name = `${prefix}_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const parsed = new URL(value);
  parsed.pathname = `/${name}`;
  const pool = connectWatchDatabase(parsed.href);
  let closed = false;
  return {
    name,
    pool,
    async close() {
      if (closed) return;
      closed = true;
      await pool.end();
      try { await admin.query(`DROP DATABASE ${name}`); }
      finally { await admin.end(); }
    },
  };
}

export async function applyWatchMigrations(pool: WatchPool, migrationsUrl: URL, exclude: (file: string) => boolean = () => false) {
  const files = (await readdir(migrationsUrl)).filter(file => file.endsWith('.up.sql') && !exclude(file)).sort();
  for (const file of files) await pool.query(await readFile(new URL(file, migrationsUrl), 'utf8'));
  return files;
}

export function createWatchIdentity(): WatchIdentity {
  return createProductionRealtimeIdentityPort({ clock: { now: () => new Date().toISOString() as never } });
}

export interface WatchAuthFixture {
  readonly userId: string;
  readonly deviceId: string;
  readonly principalRef: string;
  readonly purpose: string;
  readonly policyDecisionRef: Record<string, unknown>;
  readonly capabilities: string[];
  readonly expiresAt: string;
}

export async function seedPairedIphone(pool: WatchPool, auth: WatchAuthFixture) {
  const tokenSha256 = createHash('sha256').update(randomBytes(32)).digest('hex');
  const recipientPublicKey = randomBytes(32).toString('base64url');
  const governance = { policy_decision_refs: [auth.policyDecisionRef], purpose_scopes: [auth.purpose],
    consent_record_refs: [{ ref_type: 'ConsentRecord', ref_id: randomUUID() }] };
  await pool.query(`INSERT INTO paired_devices(device_id,user_id,device_class,token_sha256,recipient_public_key,
    recipient_public_key_sha256,device_credential_ref,media,governance,status,paired_at)
    VALUES($1,$2,'iphone',$3,$4,$5,'{}',$6::text[],$7::jsonb,'active',now())`,
  [auth.deviceId, auth.userId, tokenSha256, recipientPublicKey,
    createHash('sha256').update(recipientPublicKey).digest('hex'), auth.capabilities, JSON.stringify(governance)]);
  return governance;
}

export async function seedActivePhoneSession(pool: WatchPool, identity: WatchIdentity,
  input: { userId: string; deviceId: string; continuityId: string; purpose: string;
    policyDecisionRef: Record<string, unknown>; capabilities: string[]; requestSuffix: string }) {
  const continuityId = input.continuityId;
  const realtimeSessionRef = identity.createSessionRef({ continuityId, userId: input.userId, requestId: `session-${input.requestSuffix}` });
  const iphoneDeviceLeaseRef = identity.createDeviceLeaseRef({ sessionRef: realtimeSessionRef, deviceId: input.deviceId,
    requestId: `lease-${input.requestSuffix}` });
  const sessionId = (realtimeSessionRef as any).ref_id as string;
  const leaseId = (iphoneDeviceLeaseRef as any).ref_id as string;
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  await pool.query(`INSERT INTO realtime_sessions(session_ref_id,realtime_session_ref,session_object_version,session_payload_sha256,
    user_id,continuity_id,continuity_ref,active_device_lease_ref,active_device_id,binding,state,connection_epoch,
    last_accepted_activity_at,continuity_expires_at)
    VALUES($1,$2,'1',$3,$4,$5,'{}',$6,$7,'{"state":"connected"}','active',1,now(),$8)`,
  [sessionId, realtimeSessionRef, (realtimeSessionRef as any).canonical_payload_sha256, input.userId, continuityId,
    iphoneDeviceLeaseRef, input.deviceId, expiresAt]);
  await pool.query(`INSERT INTO device_leases(lease_ref_id,device_lease_ref,lease_object_version,lease_payload_sha256,
    session_ref_id,realtime_session_ref,continuity_ref,user_id,device_id,continuity_id,capabilities,purpose,
    policy_decision_ref,capability_scope,purpose_scope,policy_binding,state,lease_version,fencing_token,issued_at,acquired_at,expires_at)
    VALUES($1,$2,'1',$3,$4,$5,'{}',$6,$7,$8,$9::jsonb,$10,$11::jsonb,'{}','{}','{}','active',1,1,now(),now(),$12)`,
  [leaseId, iphoneDeviceLeaseRef, (iphoneDeviceLeaseRef as any).canonical_payload_sha256, sessionId, realtimeSessionRef,
    input.userId, input.deviceId, continuityId, JSON.stringify(input.capabilities), input.purpose,
    JSON.stringify(input.policyDecisionRef), expiresAt]);
  return { continuityId, sessionId, leaseId, realtimeSessionRef, iphoneDeviceLeaseRef, expiresAt };
}

export async function endPhoneSession(pool: WatchPool, sessionId: string, leaseId: string) {
  await pool.query(`UPDATE realtime_sessions SET state='ended',continuity_state='ended',active_device_lease_ref=NULL,
    continuity_expires_at=now()-interval '1 second',terminal_at=now(),terminal_reason='superseded_by_new_start' WHERE session_ref_id=$1`, [sessionId]);
  await pool.query(`UPDATE device_leases SET state='released',released_at=now(),updated_at=now() WHERE lease_ref_id=$1`, [leaseId]);
}
