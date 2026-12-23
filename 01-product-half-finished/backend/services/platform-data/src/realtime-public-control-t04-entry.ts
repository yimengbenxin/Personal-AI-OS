/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Expose the T04 realtime public-control owner writer factory and AcceptedActivityRecord type.
 * invariants: Re-exports createRealtimePublicControlT04OwnerWriter and AcceptedActivityRecord from internal T04/activity modules.
 * forbidden: Do not mutate accepted activity streams outside the owner writer contract or add transport logic here.
 * entry_usage: Imported by realtime-core and gateway T04 public-control flows to persist accepted activity records.
 */
export {createRealtimePublicControlT04OwnerWriter} from './realtime-public-control-t04-owner-writer.ts';
export type {AcceptedActivityRecord} from './accepted-activity-stream.ts';
