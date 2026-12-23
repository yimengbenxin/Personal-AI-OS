import {check} from './contracts.ts';
import type {NativeProfile,NativeRunBinding} from './owner-authority.ts';

export interface NativeRun {
  run_id: string; session_id?: string; conversation_session_id?: string; status: string; output?: string; replayed?: boolean; turn_exit_reason?: string;
  platform_session_id?:string;
  schema?: 'hermes.run.v2'|'paios.harness.v1'; shape_sha256?: string; profile_home?: string;
  updated_at?:number; seq?:number; activity_events?:NativeRunEvent[];
  approval?: NativeApproval; approval_results?: NativeApprovalResult[];
  native_final_response?: NativeFinalResponse | null; native_final_response_error?: unknown;
  unprocessed_amendment_ids?: string[];
}
export interface NativeApproval {request_id:string;question:string;expires_at_ms:number}
export interface OwnerConfirmation {confirmation_id:string;confirmed_by:string;surface:{device_id:string;device_type:string};confirmed_at:string}
export interface NativeApprovalResult extends NativeApproval {confirmation?:OwnerConfirmation;choice:'once'|'deny';reason:'resolved'|'timeout'|'interrupted'|'session_closed'|'notify_failed'}
export interface NativeFinalResponse {
  schema: 'hermes.final-response.v1'; run_id: string; session_id: string; turn_id: string;
  message_id: number; sha256: string; phase: 'final_buffer'; after_tool_call_id: string | null; after_tool_name: string | null;
  last_tool_message_id: number | null; previous_message_id: number | null; previous_message_role: string | null;
}
export interface NativeRunEvent {
  event:string;run_id:string;timestamp:number;seq?:number;run?:NativeRun;activity_events?:NativeRunEvent[];
  requested_seq?:number;oldest_retained_seq?:number;
  text?:string;subagent_id?:string;parent_id?:string|null;child_session_id?:string;goal?:string;status?:string;error?:boolean;
  tool_call_id?:string;public_intent?:string;progress?:number;total?:number;
  exit_reason?:string;outcome?:'succeeded'|'partial'|'failed'|'cancelled';outcome_reason?:string;
}
/** Native statuses that end a run. Admission and output both read this one set, so every run admission finishes is sealable. */
export const NATIVE_TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed','failed','cancelled','canceled','interrupted','expired']);
export interface Reminder {id:string;text:string;fire_at:string}
export type NativeConsumerScope = HarnessConsumerScope;
export type ChildExportCursor={segment:number;after_id:number|null};
export type ChildExportPage={state:'ok';started_at:string;messages:{segment:string;message:Record<string,unknown>}[];
  attachments:{path:string;data_base64:string}[];next:ChildExportCursor|null}|
  {state:'missing'|'active'|'too_large'|'native_unavailable'|'attachment_unavailable'};
export type NativeChildObservation={state:'ok';active:boolean;session:'present'|'missing'}|{state:'native_unavailable'};
export interface ChildExporter {
  exportChild(grant:string,cursor:ChildExportCursor|null,budget:number,scope:NativeConsumerScope):Promise<ChildExportPage>;
  observeChild(grant:string,scope:NativeConsumerScope,signal?:AbortSignal):Promise<NativeChildObservation>;
}

export const nativeProfiles:readonly NativeProfile[]=['default','yimi-guest','yimi-uncertain','yimi-care','yimi-build'];
export type HarnessTaskProfile='default'|'coding'|'research'|(string & {});
export interface HarnessRunBinding extends NativeRunBinding {task_profile?:HarnessTaskProfile;harness_id?:string}
export interface HarnessRouteTable {default:string;profiles?:Readonly<Record<string,string>>}
export interface HarnessConsumerScope {
  conversation_session_id:string;profile_home?:string;profile?:NativeProfile;
  task_profile?:HarnessTaskProfile;harness_id?:string;
}

/** paios.harness.v1 — routing metadata travels only in scope. */
export interface AgentHarnessPort {
  ready(maximumBytes:number):Promise<boolean>;
  create(body:{input:string;instructions:string;session_id:string;turn_budget?:'background'},
    key:string,signal?:AbortSignal,scope?:HarnessConsumerScope):Promise<NativeRun>;
  status(runId:string,scope?:HarnessConsumerScope,signal?:AbortSignal,amendments?:true):Promise<NativeRun>;
  cancel(runId:string,scope?:HarnessConsumerScope):Promise<NativeRun>;
  amendRun(runId:string,text:string,amendmentId:string,scope:HarnessConsumerScope):Promise<'queued'|'not_running'>;
  approve(runId:string,requestId:string,choice:'once'|'deny',scope:HarnessConsumerScope,
    confirmation?:Omit<OwnerConfirmation,'confirmed_at'>):Promise<OwnerConfirmation|undefined>;
  events(runId:string,onEvent:(event:NativeRunEvent)=>void|Promise<void>,signal?:AbortSignal,afterSeq?:number,scope?:HarnessConsumerScope):Promise<void>;
  profileHome?(profile?:NativeProfile):string|undefined;
}
export interface CapabilityHostPort {
  capability(operation:string,body:unknown,signal?:AbortSignal):Promise<any>;
}
export interface HarnessMcpTokenRequest {run_id:string;requested_session_id:string;idempotency_key:string}
export interface HarnessMcpBinding {
  mintRunToken(request:HarnessMcpTokenRequest):{url:string;token:string};
  revokeRunToken(runId:string):void;
}
export type HarnessFactory=(mount:{mcp?:HarnessMcpBinding})=>AgentHarnessPort & {close?:()=>Promise<void>};

export function validateHarnessRun(value:unknown,profile?:string,expectedRun?:string,expectedConversation?:string):NativeRun {
  const run=structuredClone(value) as NativeRun;
  const approval=(a:NativeApproval)=>typeof a?.request_id==='string'&&!!a.request_id&&
    typeof a.question==='string'&&Number.isFinite(a.expires_at_ms);
  check(run?.schema==='paios.harness.v1'&&typeof run.run_id==='string'&&run.run_id.trim()&&typeof run.status==='string'&&
    (['session_id','conversation_session_id','output','turn_exit_reason','profile_home','platform_session_id'] as const)
      .every(key=>run[key]===undefined||typeof run[key]==='string')&&
    (run.replayed===undefined||typeof run.replayed==='boolean')&&
    (run.seq===undefined||Number.isSafeInteger(run.seq)&&run.seq>=0)&&
    (run.updated_at===undefined||Number.isFinite(run.updated_at))&&
    (run.activity_events===undefined||Array.isArray(run.activity_events)&&run.activity_events.every(event=>
      event?.run_id===run.run_id&&typeof event.event==='string'&&Number.isFinite(event.timestamp)&&
      (event.seq===undefined||Number.isSafeInteger(event.seq)&&event.seq>=0)))&&
    (run.approval===undefined||approval(run.approval))&&
    (run.approval_results===undefined||Array.isArray(run.approval_results)&&run.approval_results.every(result=>{
      const c=result?.confirmation;
      return approval(result)&&['once','deny'].includes(result.choice)&&
        ['resolved','timeout','interrupted','session_closed','notify_failed'].includes(result.reason)&&
        (c===undefined||[c?.confirmation_id,c?.confirmed_by,c?.confirmed_at,c?.surface?.device_id,c?.surface?.device_type]
          .every(field=>typeof field==='string'));
    })),'HARNESS_RUN_INVALID',502);
  check(profile===undefined||run.profile_home===undefined||run.profile_home===profile,'NATIVE_PROFILE_BINDING_CONFLICT',502);
  check(expectedRun===undefined||run.run_id===expectedRun,'HARNESS_RUN_BINDING_INVALID',502);
  if(expectedConversation!==undefined){
    check(expectedConversation.length>0&&expectedConversation.length<=512,'NATIVE_CONVERSATION_SCOPE_UNAVAILABLE',502);
    check(run.conversation_session_id===undefined||run.conversation_session_id===expectedConversation,'NATIVE_CONVERSATION_SCOPE_MISMATCH',502);
    run.platform_session_id=expectedConversation;
  }
  return run;
}
