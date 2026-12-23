import type {Json} from './contracts.ts';

export type ScheduleSelfCheckInput={id:string;source:string;title?:string;evidence_ref?:Json};
export interface ScheduleOwnerContext {
  principal_id:string; device_id:string; allow_owner_mutation:boolean; allow_reasoning_create:boolean;
  origin_processed_event_id?:string; build_input_ref?:string; build_origin?:{[key:string]:Json};
}

export interface PlatformOperationContext {
  principal_id: string;
  session_id: string;
  run_id: string;
  tool_call_id: string;
  device_id: string;
  readonly call_key: string;
  schedule_context?: (self_check?: ScheduleSelfCheckInput) => Promise<ScheduleOwnerContext>;
  owner_action_context?: () => Promise<{granted:boolean; origin_processed_event_id:string}>;
  owner_access(): Promise<boolean>;
}

export interface PlatformOperation {
  id: `platform:${string}`;
  invalid_code?: string;
  owner_request?: (args: Record<string, unknown>) => boolean;
  owner_request_before_validation?: true;
  gesture_denied?: (args: Record<string, unknown>) => boolean;
  owner_scope?: true;
  run: (args: Record<string, unknown>, context: PlatformOperationContext) => Promise<unknown>;
}
