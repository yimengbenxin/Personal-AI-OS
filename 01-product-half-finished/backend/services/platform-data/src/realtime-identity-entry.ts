/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose createProductionRealtimeIdentityPort for issuing and verifying production realtime identities.
 * invariants: Re-exports the identity port factory from realtime-identity-issuer.ts without modifying signing contracts.
 * forbidden: Do not hardcode signing secrets or embed unauthenticated fallback identities in this entry.
 * entry_usage: Imported by realtime-core and gateway production wiring to provision realtime identity ports.
 */
export {createProductionRealtimeIdentityPort} from './realtime-identity-issuer.ts';
