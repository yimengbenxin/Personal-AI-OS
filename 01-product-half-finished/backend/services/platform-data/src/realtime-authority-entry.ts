/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose createRealtimeAuthorityRepository for PostgreSQL-backed realtime session and lease authority persistence.
 * invariants: Re-exports only the repository factory from realtime-authority-repository.ts with stable port signatures.
 * forbidden: Do not embed realtime transport orchestration or bypass authority fencing in this entry facade.
 * entry_usage: Imported by realtime-core and gateway bootstrap code to construct the production realtime authority store.
 */
export {createRealtimeAuthorityRepository} from './realtime-authority-repository.ts';
