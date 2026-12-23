/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose realtime credential fence construction, tuple normalization, and admission/snapshot port types.
 * invariants: Re-exports createRealtimeCredentialFence, normalizeCredentialFenceTuple, and fence types from realtime-credential-fence.ts.
 * forbidden: Do not log raw credentials or weaken credential fence tuple validation in this entry facade.
 * entry_usage: Imported by realtime-core and gateway admission layers to enforce credential fencing across realtime sessions.
 */
export {createRealtimeCredentialFence, normalizeCredentialFenceTuple, type CredentialFenceAdmissionClient,
  type CredentialFencePort, type CredentialFenceSnapshot, type CredentialFenceTuple} from './realtime-credential-fence.ts';
