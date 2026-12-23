/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose PostgreSQL connection pool creation, graceful shutdown, and PostgresPoolOptions configuration types.
 * invariants: Re-exports createPostgresPool, closePostgresPool, and PostgresPoolOptions cleanly from postgres-pool.ts.
 * forbidden: Do not instantiate module-global pools on import or couple pool lifecycle to gateway request state.
 * entry_usage: Imported by service bootstrappers, migrators, and integration tests to manage PostgreSQL pool lifecycles.
 */
export {closePostgresPool, createPostgresPool, type PostgresPoolOptions} from './postgres-pool.ts';
