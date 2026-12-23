/* AI_NATIVE_SPEC
 * role: core
 * responsibility: Expose the Node WebSocket implementation to consumers.
 * invariants: The entry re-exports the named WebSocket binding unchanged.
 * forbidden: Do not add connection policy or open sockets on import.
 * entry_usage: Import { WebSocket } from the node-websocket-entry.mjs module.
 */
export { WebSocket } from './node-websocket.mjs'
