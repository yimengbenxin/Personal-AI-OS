/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose PostgreSQL Apple physical canary/watch device binding and canonical realtime device identity issuer ports.
 * invariants: Re-exports only public binding receipts, port types, error types, and canonical issuer factories from internal modules.
 * forbidden: Do not embed SQL queries, business authorization policy, or direct gateway/client runtime imports in this entry facade.
 * entry_usage: Imported by gateway and realtime-core services to bind Apple companion/watch devices and issue canonical device identities.
 */
export {assertAppleFormalWatchBindingReceipt, createApplePhysicalCanaryBindingPostgres,
  ApplePhysicalCanaryBindingPostgresError, type AppleFormalWatchPairState, type AppleFormalWatchBindingReceipt,
  type AppleCompanionBindingPostgresPort, type ApplePhysicalCanaryBindingReceipt, type ApplePhysicalCanaryBindingPostgresPort} from './apple-physical-canary-binding-postgres.ts';
export {createProductionRealtimeCanonicalDeviceIdentityIssuer} from './realtime-canonical-device-issuer.ts';
