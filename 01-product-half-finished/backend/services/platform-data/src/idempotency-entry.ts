/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose PostgreSQL idempotency ledger claim, completion, and read operations with IdempotencyRecord type.
 * invariants: Re-exports idempotency ledger functions directly from idempotency-ledger.ts preserving atomic claim/complete contracts.
 * forbidden: Do not introduce in-memory fallback caches or bypass ledger uniqueness constraints in this entry facade.
 * entry_usage: Imported by backend write handlers and realtime coordinators to enforce idempotent execution.
 */
export {claimIdempotency, completeIdempotency, readIdempotency, type IdempotencyRecord} from './idempotency-ledger.ts';
