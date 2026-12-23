/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose createRealtimeE2eeDurableReplayPostgres for durable PostgreSQL E2EE replay protection.
 * invariants: Re-exports the durable replay store factory from realtime-e2ee-durable-replay-postgres.ts without altering replay window guarantees.
 * forbidden: Do not substitute volatile memory replay caches or bypass durable nonce tracking in this entry.
 * entry_usage: Imported by realtime-core and gateway E2EE handlers to persist and verify durable replay guards.
 */
export {createRealtimeE2eeDurableReplayPostgres} from './realtime-e2ee-durable-replay-postgres.ts';
