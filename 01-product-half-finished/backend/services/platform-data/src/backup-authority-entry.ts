/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose the canonical BACKUP_MIGRATION_SHA256 authority digest for PostgreSQL backup verification.
 * invariants: Re-exports the immutable migration checksum constant directly from backup-authority-contract.ts.
 * forbidden: Do not mutate migration hashes dynamically or introduce runtime filesystem/database side effects in this entry.
 * entry_usage: Imported by backup, migration, and verification tooling to validate backup schema authority.
 */
export {BACKUP_MIGRATION_SHA256} from './backup-authority-contract.ts';
