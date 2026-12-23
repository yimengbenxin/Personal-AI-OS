/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose withTransaction for executing atomic PostgreSQL transactions.
 * invariants: Re-exports withTransaction from transaction.ts preserving commit/rollback isolation semantics.
 * forbidden: Do not swallow rollback errors or leak unmanaged client connections in this entry facade.
 * entry_usage: Imported by platform-data repositories and backend services requiring atomic multi-statement PostgreSQL work.
 */
export {withTransaction} from './transaction.ts';
