/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose createRealtimePublicOperationReceipts for durable realtime public-control operation receipt storage.
 * invariants: Re-exports the operation receipts factory from realtime-public-operation-receipts.ts with stable persistence contracts.
 * forbidden: Do not forge receipt states or bypass PostgreSQL durability in this entry facade.
 * entry_usage: Imported by gateway and realtime-core public-control handlers to record and query operation receipts.
 */
export {createRealtimePublicOperationReceipts} from './realtime-public-operation-receipts.ts';
