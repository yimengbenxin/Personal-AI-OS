/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose realtime external effect coordinator factory and media cleanup/stop intent port types.
 * invariants: Re-exports createRealtimeExternalEffectCoordinator and its typed contracts from realtime-external-effect-coordinator.ts.
 * forbidden: Do not execute external side effects directly on import or bypass coordinator durability in this entry.
 * entry_usage: Imported by realtime-core and gateway services coordinating durable external realtime media cleanup effects.
 */
export {createRealtimeExternalEffectCoordinator, type RealtimeExternalEffectCoordinatorPort, type JsonRecord,
  type RealtimeExternalEffectExecutor, type RealtimeMediaCleanupStage, type RealtimeMediaStopIntent} from './realtime-external-effect-coordinator.ts';
