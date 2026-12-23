/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose AvatarProfileRepository and avatar profile/command transaction types for PostgreSQL persistence.
 * invariants: Re-exports only the stable repository class and typed record/transaction contracts from avatar-profile-repository.ts.
 * forbidden: Do not add direct pool initialization, HTTP routing, or domain-level avatar rendering logic in this entry facade.
 * entry_usage: Imported by backend services and tests managing persisted avatar profile state and profile commands.
 */
export {AvatarProfileRepository, type AvatarCommandRecord, type AvatarProfileRecord,
  type AvatarProfileTransaction} from './avatar-profile-repository.ts';
