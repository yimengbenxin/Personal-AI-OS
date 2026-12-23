import {check, IDENTIFIER_PATTERN, isIdentifier, utc} from './contracts.ts';

export const SKY_HARNESS_LAUNCH_SCHEMA='paios.sky_harness.launch.v1';
export const SKY_HARNESS_EVENT_SCHEMA='paios.sky_harness.event.v1';
export const SKY_HARNESS_GRANT_MIN_TTL_S=60, SKY_HARNESS_GRANT_MAX_TTL_S=900, SKY_HARNESS_GRANT_DEFAULT_TTL_S=600;

export type SkySendChannel='wechat';
export type SkyAuthorizedSendRecipient={channel:SkySendChannel;recipient:string};
export type SkyHarnessToolInput =
  | {action:'send';channel:SkySendChannel;recipient:string;instruction:string;harness_session_id?:string;
      context_summary?:string;target_app?:string;device_id?:string}
  | {action:'start';goal:string;context_summary?:string;target_app?:string;device_id?:string}
  | {action:'steer';harness_session_id:string;instruction:string}
  | {action:'status';harness_session_id?:string}
  | {action:'stop';harness_session_id:string;reason?:string;summary?:string};
export type SkyHarnessLiveKitContext={call_id:string;device_id:string;continuity?:string;owner_verified:true;voice?:string;recent_turns:string[]};
export type SkyHarnessModelGrant={provider:'dashscope';model:string;voice:string;dialect:string;realtime_url:string;ephemeral_token:string;expires_at:string};
export type SkyHarnessLaunchContract={
  schema:typeof SKY_HARNESS_LAUNCH_SCHEMA;harness_session_id:string;principal_id:string;device_id:string;
  conversation_session_id:string;run_id:string;goal:string;context_summary:string;target_app?:string;
  authorized_send_recipients?:SkyAuthorizedSendRecipient[];
  livekit_context:SkyHarnessLiveKitContext|null;model_grant:SkyHarnessModelGrant;
  l5_sync:{event_endpoint:'/v1/sky-harness/events';media_chunk_endpoint:'/v1/media/chunks';
    harness_session_id:string;conversation_session_id:string;call_id?:string};
};
const kinds=['session_started','action_executed','screen_checkpoint','user_utterance','user_text','assistant_utterance','session_ended'] as const;
export type SkyHarnessEvent={
  schema:typeof SKY_HARNESS_EVENT_SCHEMA;harness_session_id:string;seq:number;at:string;kind:typeof kinds[number];summary:string;
  action?:{tool:string;target?:string;outcome:'ok'|'blocked'|'failed';detail?:string};
  l5_video_ref?:string;l5_audio_ref?:string;final_status?:'completed'|'cancelled'|'paused'|'failed';
};
export type SkyHarnessRefs={l5_event_refs:string[];l5_video_refs:string[];l5_audio_refs:string[]};
export type SkyHarnessToolOutput=
  | {status:'started'|'steered';harness_session_id:string}
  | ({status:'stopped';harness_session_id:string}&SkyHarnessRefs)
  | ({active:boolean;session:{harness_session_id:string;device_id:string;status:string}|null;recent_events:SkyHarnessEvent[]}&SkyHarnessRefs);

export interface SkyDesktopRelayPort {
  resolveTarget(binding:{principal_id:string;target_device_id?:string}):Promise<{device_id:string}>;
  invoke(binding:{principal_id:string;target_device_id:string},tool:'sky_harness_start'|'sky_harness_steer'|'sky_harness_status'|'sky_harness_stop',
    args:Record<string,unknown>,signal?:AbortSignal):Promise<{device_id:string;structured:Record<string,unknown>}>;
}
export interface SkyCallContextPort {
  snapshot(principal_id:string,target_device_id:string):SkyHarnessLiveKitContext|null;
  yieldCallFloor(call_id:string,harness_session_id:string):Promise<boolean>;
  resumeCallFloor(call_id:string,harness_session_id:string,summary?:string):Promise<void>;
}
export interface SkyRealtimeGrantPort {mint(ttlSeconds?:number,signal?:AbortSignal):Promise<SkyHarnessModelGrant>}

const text={type:'string',minLength:1,pattern:'\\S'}, identifier={type:'string',pattern:IDENTIFIER_PATTERN};
const instruction={...text,maxLength:2000};
const launchFields={context_summary:{type:'string',maxLength:4000},target_app:text,device_id:identifier};
export const skyFields={
  start:{goal:instruction,...launchFields},
  send:{channel:{enum:['wechat']},recipient:{...text,maxLength:200},instruction,harness_session_id:identifier,...launchFields},
  steer:{harness_session_id:identifier,instruction},status:{harness_session_id:identifier},
  stop:{harness_session_id:identifier,reason:text,summary:text}
};
export const skyRequired={send:['channel','recipient','instruction'],start:['goal'],steer:['harness_session_id','instruction'],status:[],stop:['harness_session_id']};
export function validateSkyHarnessToolInput(value:Record<string,unknown>):asserts value is SkyHarnessToolInput {
  const action=value.action as SkyHarnessToolInput['action'], code='SKY_HARNESS_INPUT_INVALID';
  check(typeof action==='string'&&Object.hasOwn(skyFields,action)&&skyRequired[action].every(key=>Object.hasOwn(value,key)),code);
  for(const [key,item] of Object.entries(value)){
    if(key==='action')continue;
    const fields:Record<string,{pattern?:string;maxLength?:number;enum?:string[]}>=skyFields[action];
    const rule=fields[key];
    check(Object.hasOwn(fields,key)&&rule&&typeof item==='string'&&(!rule.pattern||new RegExp(rule.pattern,'u').test(item))&&
      (!rule.enum||rule.enum.includes(item))&&(!rule.maxLength||[...item].length<=rule.maxLength),code);
  }
}

export function validateSkyHarnessEvent(value:unknown):asserts value is SkyHarnessEvent {
  const e=value as SkyHarnessEvent, code='SKY_HARNESS_EVENT_INVALID';
  check(e?.schema===SKY_HARNESS_EVENT_SCHEMA&&isIdentifier(e.harness_session_id)&&Number.isSafeInteger(e.seq)&&e.seq>=0&&
    kinds.includes(e.kind)&&typeof e.summary==='string'&&[...e.summary].length<=2000&&
    Object.keys(e).every(k=>['schema','harness_session_id','seq','at','kind','summary','action','l5_video_ref','l5_audio_ref','final_status'].includes(k)),code);
  try{utc(e.at);}catch{check(false,code);}
  const a=e.action;
  if(a!==undefined)check(a&&typeof a.tool==='string'&&a.tool.trim()&&['ok','blocked','failed'].includes(a.outcome)&&
    Object.keys(a).every(k=>['tool','target','outcome','detail'].includes(k))&&
    (a.target===undefined||typeof a.target==='string')&&(a.detail===undefined||typeof a.detail==='string'),code);
  for(const ref of [e.l5_video_ref,e.l5_audio_ref])if(ref!==undefined)check(typeof ref==='string'&&/^l5:[a-f0-9]{64}$/.test(ref),code);
  if(e.final_status!==undefined)check(['completed','cancelled','paused','failed'].includes(e.final_status),code);
}
