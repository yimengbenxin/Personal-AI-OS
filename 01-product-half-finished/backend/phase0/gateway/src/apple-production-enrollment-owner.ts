import { createApplePhysicalCanaryBindingPostgres, type AppleFormalWatchPairState, type AppleFormalWatchBindingReceipt, createProductionRealtimeCanonicalDeviceIdentityIssuer } from '../../../services/platform-data/src/apple-device-binding-entry.ts';
import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import type { createPostgresPool } from '../../../services/platform-data/src/postgres-pool-entry.ts';
import { createProductionRealtimeIdentityPort } from '../../../services/platform-data/src/realtime-identity-entry.ts';
import { withTransaction } from '../../../services/platform-data/src/transaction-entry.ts';
import { assertCanonicalTimestamp, type RealtimeCurrentBindingProjection } from '../../../services/realtime-core/src/types.ts';
import { DEVICE_SESSION_PURPOSE } from './paired-device-authority.ts';

type JsonRecord = Record<string, unknown>;
type RuntimePool = ReturnType<typeof createPostgresPool>;

export class AppleProductionEnrollmentOwnerError extends Error {
  readonly code: string;

  constructor(code: string, options: ErrorOptions = {}) {
    super(code, options);
    this.name = 'AppleProductionEnrollmentOwnerError';
    this.code = code;
  }
}

/**
 * One call must read the exact current row set from one PostgreSQL 18
 * `REPEATABLE READ READ ONLY` snapshot.  `readCurrentBindingSnapshot` is the
 * explicit name; `readCurrentBinding` is accepted for existing repository
 * adapters that document the same transaction contract.
 */
export interface AppleCurrentBindingSnapshotProvider {
  readonly readCurrentBindingSnapshotInAdmission?: (client: import('../../../services/platform-data/src/realtime-credential-fence-entry.ts').CredentialFenceAdmissionClient) => Promise<AppleCurrentBindingSnapshotEnvelope | undefined>;
  readonly readCurrentBindingSnapshot?: (lookup?: { readonly continuityId: string }) =>
    Promise<AppleCurrentBindingSnapshotResult | readonly AppleCurrentBindingSnapshotResult[] | undefined>;
  readonly readCurrentBinding?: (lookup?: { readonly continuityId: string }) =>
    Promise<AppleCurrentBindingSnapshotResult | readonly AppleCurrentBindingSnapshotResult[] | undefined>;
  readonly snapshotIsolation?: 'REPEATABLE READ';
  readonly readOnly?: true;
}

/** Optional metadata is authoritative only when returned by the same snapshot. */
export interface AppleCurrentBindingSnapshotEnvelope {
  readonly formalWatchBinding?: AppleFormalWatchBindingReceipt;
  readonly formalWatchPairState?: AppleFormalWatchPairState;
  readonly binding: RealtimeCurrentBindingProjection;
  readonly transportAliases?: readonly unknown[];
  readonly participantAudience?: unknown;
  readonly handoffDeviceId?: string;
  readonly toDeviceId?: string;
}

export type AppleCurrentBindingSnapshotResult =
  | RealtimeCurrentBindingProjection
  | AppleCurrentBindingSnapshotEnvelope;

function fail(code: string, cause?: unknown): never {
  throw new AppleProductionEnrollmentOwnerError(code, cause === undefined ? {} : { cause });
}

function isPlainRecord(value: unknown): value is JsonRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function assertNoReparse(path: string, code: string): void {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) fail(code);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    if (error instanceof AppleProductionEnrollmentOwnerError) throw error;
    fail(code, error);
  }
}

const CLI_OWNER_ACL_TIMEOUT_MS = 5_000;
const CLI_OWNER_ACL_TARGET_ENV = 'PAIOS_ENROLLMENT_ACL_TARGET';
const CLI_OWNER_ACL_SCRIPT = String.raw`& {
  $ErrorActionPreference = 'Stop'
  $path = [Environment]::GetEnvironmentVariable('PAIOS_ENROLLMENT_ACL_TARGET')
  if ([string]::IsNullOrWhiteSpace($path)) { exit 10 }
  $acl = Get-Acl -LiteralPath $path -ErrorAction Stop
  $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  if ($acl.Owner -cne $owner -or $acl.AreAccessRulesProtected -ne $true) { exit 11 }
  $rules = @($acl.Access | Where-Object { $_.IdentityReference.Value -ceq $owner })
  if ($rules.Count -ne 1 -or @($acl.Access).Count -ne 1) { exit 12 }
  $rule = $rules[0]
  if ($rule.AccessControlType -cne 'Allow' -or $rule.FileSystemRights -cne 'FullControl' -or
      $rule.IsInherited -ne $false -or $rule.InheritanceFlags -cne 'None' -or
      $rule.PropagationFlags -cne 'None') { exit 13 }
  exit 0
}`;

function encodedPowerShell(value: string): string {
  return Buffer.from(value, 'utf16le').toString('base64');
}

function windowsPowerShellEnvironment(path: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  const systemRoot = environment.SystemRoot ?? environment.WINDIR;
  if (systemRoot !== undefined) environment.PSModulePath = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\Modules`;
  delete environment.PSModuleAnalysisCachePath;
  environment[CLI_OWNER_ACL_TARGET_ENV] = path;
  return environment;
}

function cliFail(code: string, cause?: unknown): never {
  return fail(code, cause);
}

function runtimeFile(path: string, code: string, expectedKind: 'file' | 'directory' = 'file'): void {
  try {
    assertNoReparse(path, code);
    const facts = lstatSync(path);
    if (expectedKind === 'file' ? !facts.isFile() : !facts.isDirectory()) cliFail(code);
  } catch (error) {
    if (error instanceof AppleProductionEnrollmentOwnerError) throw error;
    cliFail(code, error);
  }
}

export function assertAppleEnrollmentOwnerProtectedPath(
  path: string, expectedKind: 'file' | 'directory' = 'file',
): void {
  if (expectedKind !== 'file' && expectedKind !== 'directory') cliFail('APPLE_ENROLLMENT_OWNER_KIND_INVALID');
  runtimeFile(path, 'APPLE_ENROLLMENT_OWNER_FILE_INVALID', expectedKind);
  if (process.platform !== 'win32') {
    const facts = lstatSync(path);
    if ((facts.mode & 0o077) !== 0 || facts.uid !== process.getuid?.() ||
        (expectedKind === 'directory' && (facts.mode & 0o700) !== 0o700)) {
      cliFail('APPLE_ENROLLMENT_OWNER_ACL_INVALID');
    }
    return;
  }
  try {
    execFileSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedPowerShell(CLI_OWNER_ACL_SCRIPT),
    ], {
      stdio: 'ignore',
      timeout: CLI_OWNER_ACL_TIMEOUT_MS,
      windowsHide: true,
      env: windowsPowerShellEnvironment(path),
    });
  } catch (error) {
    const exitStatus = typeof error === 'object' && error !== null &&
      typeof (error as { readonly status?: unknown }).status === 'number'
      ? (error as { readonly status: number }).status
      : undefined;
    void exitStatus;
    cliFail('APPLE_ENROLLMENT_OWNER_ACL_INVALID', error);
  }
}

function runtimeJsonValue(value: unknown, code: string): unknown {
  if (value === undefined || value === null) cliFail(code);
  if (typeof value === 'string') {
    try { return cloneJson(JSON.parse(value) as unknown); }
    catch (error) { cliFail(code, error); }
  }
  try { return cloneJson(value); }
  catch (error) { cliFail(code, error); }
}

function runtimeRecordValue(value: unknown, code: string): JsonRecord {
  const result = runtimeJsonValue(value, code);
  if (!isPlainRecord(result)) cliFail(code);
  return result;
}

function runtimeTimestampValue(value: unknown, code: string): string {
  const parsed = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(parsed.getTime())) cliFail(code);
  return parsed.toISOString();
}

function runtimeCurrentProjection(row: JsonRecord): RealtimeCurrentBindingProjection {
  const sessionRef = runtimeRecordValue(row.s_realtime_session_ref, 'APPLE_ENROLLMENT_CURRENT_SESSION_REF_INVALID');
  const leaseRef = runtimeRecordValue(row.l_device_lease_ref, 'APPLE_ENROLLMENT_CURRENT_LEASE_REF_INVALID');
  const activeLeaseRef = runtimeRecordValue(row.s_active_device_lease_ref, 'APPLE_ENROLLMENT_CURRENT_LEASE_REF_INVALID');
  const leaseSessionRef = runtimeRecordValue(row.l_realtime_session_ref, 'APPLE_ENROLLMENT_CURRENT_SESSION_REF_INVALID');
  const binding = runtimeRecordValue(row.s_binding, 'APPLE_ENROLLMENT_CURRENT_BINDING_INVALID');
  const capabilitiesValue = runtimeJsonValue(row.l_capabilities, 'APPLE_ENROLLMENT_CURRENT_CAPABILITIES_INVALID');
  if (!Array.isArray(capabilitiesValue) || capabilitiesValue.some((item) => typeof item !== 'string')) {
    cliFail('APPLE_ENROLLMENT_CURRENT_CAPABILITIES_INVALID');
  }
  if (row.s_user_id === undefined || row.s_continuity_id === undefined || row.s_active_device_id === undefined ||
      row.s_connection_epoch === undefined || row.s_revision === undefined || row.l_user_id === undefined ||
      row.l_device_id === undefined || row.l_continuity_id === undefined || row.l_purpose === undefined ||
      row.l_lease_version === undefined || row.l_fencing_token === undefined || row.l_policy_decision_ref === undefined ||
      row.s_continuity_expires_at === null || row.s_continuity_expires_at === undefined ||
      row.s_last_accepted_activity_at === null || row.s_last_accepted_activity_at === undefined ||
      row.l_issued_at === null || row.l_issued_at === undefined || row.l_expires_at === null || row.l_expires_at === undefined) {
    cliFail('APPLE_ENROLLMENT_CURRENT_BINDING_INVALID');
  }
  const session = {
    realtimeSessionRef: sessionRef,
    userId: String(row.s_user_id),
    continuityId: String(row.s_continuity_id),
    state: String(row.s_state),
    continuityState: String(row.s_continuity_state),
    connectionEpoch: String(row.s_connection_epoch) as never,
    continuityExpiresAt: runtimeTimestampValue(row.s_continuity_expires_at, 'APPLE_ENROLLMENT_CURRENT_EXPIRY_INVALID') as never,
    lastAcceptedUserActivityAt: runtimeTimestampValue(row.s_last_accepted_activity_at, 'APPLE_ENROLLMENT_CURRENT_EXPIRY_INVALID') as never,
    activeDeviceId: String(row.s_active_device_id),
    activeDeviceLeaseRef: activeLeaseRef,
    binding: binding as never,
    revision: String(row.s_revision) as never,
  };
  const lease = {
    deviceLeaseRef: leaseRef,
    realtimeSessionRef: leaseSessionRef,
    continuityId: String(row.l_continuity_id),
    userId: String(row.l_user_id),
    deviceId: String(row.l_device_id),
    state: String(row.l_state),
    capabilities: Object.freeze([...(capabilitiesValue as string[])]),
    purpose: String(row.l_purpose),
    issuedAt: runtimeTimestampValue(row.l_issued_at, 'APPLE_ENROLLMENT_CURRENT_EXPIRY_INVALID') as never,
    expiresAt: runtimeTimestampValue(row.l_expires_at, 'APPLE_ENROLLMENT_CURRENT_EXPIRY_INVALID') as never,
    revocable: row.l_revocable === true,
    leaseVersion: String(row.l_lease_version) as never,
    fencingToken: String(row.l_fencing_token) as never,
    policyDecisionRef: runtimeRecordValue(row.l_policy_decision_ref, 'APPLE_ENROLLMENT_CURRENT_POLICY_REF_INVALID'),
  };
  if (lease.revocable !== true) cliFail('APPLE_ENROLLMENT_CURRENT_BINDING_INVALID');
  return Object.freeze({ session, lease }) as RealtimeCurrentBindingProjection;
}

/**
 * Read the authoritative row and its optional Watch handoff target in one
 * RR/RO snapshot.  The repository remains the source of the pool and row contract;
 * this read-only query avoids the repository's lifecycle `FOR UPDATE` read.
 */
export function createRuntimeCurrentBindingProvider(
  repositoryPool: RuntimePool,
  selector: Readonly<{ readonly userId: string; readonly deviceId: string; readonly principalRef?: unknown; readonly readPrincipalRef?: () => unknown }>,
): AppleCurrentBindingSnapshotProvider {
  const companion = createApplePhysicalCanaryBindingPostgres({ pool: repositoryPool,
    identity: createProductionRealtimeIdentityPort({ clock: { now: () => assertCanonicalTimestamp(new Date().toISOString()) } }),
    canonicalDeviceIssuer: createProductionRealtimeCanonicalDeviceIdentityIssuer() });
  const readSnapshot = async (client: import('../../../services/platform-data/src/realtime-credential-fence-entry.ts').CredentialFenceAdmissionClient): Promise<AppleCurrentBindingSnapshotEnvelope | undefined> => {
        const result = await client.query([
          'SELECT',
          's.realtime_session_ref AS s_realtime_session_ref, s.user_id AS s_user_id,',
          's.continuity_id AS s_continuity_id, s.state AS s_state, s.continuity_state AS s_continuity_state,',
          's.connection_epoch AS s_connection_epoch, s.continuity_expires_at AS s_continuity_expires_at,',
          's.last_accepted_activity_at AS s_last_accepted_activity_at, s.active_device_id AS s_active_device_id,',
          's.active_device_lease_ref AS s_active_device_lease_ref, s.binding AS s_binding, s.revision AS s_revision,',
          'l.device_lease_ref AS l_device_lease_ref, l.realtime_session_ref AS l_realtime_session_ref,',
          'l.user_id AS l_user_id, l.device_id AS l_device_id, l.continuity_id AS l_continuity_id,',
          'l.state AS l_state, l.capabilities AS l_capabilities, l.purpose AS l_purpose,',
          'l.issued_at AS l_issued_at, l.expires_at AS l_expires_at, l.revocable AS l_revocable,',
          'l.lease_version AS l_lease_version, l.fencing_token AS l_fencing_token,',
          'l.policy_decision_ref AS l_policy_decision_ref',
          'FROM realtime_sessions AS s',
          "JOIN device_leases AS l ON l.lease_ref_id::text = s.active_device_lease_ref->>'ref_id'",
          "WHERE s.user_id = $1::uuid AND s.active_device_id = $2::uuid",
          "  AND s.state = 'active' AND s.continuity_state = 'active'",
          "  AND s.binding->>'state' = 'connected' AND l.state = 'active'",
          '  AND l.device_id = $2::uuid AND l.purpose = $3',
        ].join(' '), [selector.userId, selector.deviceId, DEVICE_SESSION_PURPOSE]);
        if (result.rows.length === 0) return undefined;
        if (result.rows.length !== 1) cliFail('APPLE_ENROLLMENT_CURRENT_BINDING_CONFLICT');
        const row = result.rows[0]!;
        const binding = runtimeCurrentProjection(row);
        const refs = { userId: selector.userId, deviceId: selector.deviceId };
        const formalWatchPairState = await companion.readFormalPairStateInTransaction(client, refs, selector.readPrincipalRef?.() ?? selector.principalRef);
        const formalWatchBinding = formalWatchPairState.requiresRebind ? undefined : await companion.readFormalByPrimaryInTransaction(client, refs);
        return Object.freeze({ binding, formalWatchPairState,
          ...(formalWatchBinding === undefined ? {} : { formalWatchBinding, handoffDeviceId: formalWatchBinding.watch.deviceId }),
        });
  };
  return Object.freeze({snapshotIsolation:'REPEATABLE READ' as const,readOnly:true as const,
    readCurrentBindingSnapshotInAdmission:readSnapshot,
    readCurrentBindingSnapshot:async()=>withTransaction(repositoryPool,readSnapshot,{isolation:'REPEATABLE READ',readOnly:true}),
  });
}
