import {check,isIdentifier,type ProcessedEvent} from './contracts.ts';
import type {NativeProfile} from './owner-authority.ts';
import type {AgentHarnessPort,CapabilityHostPort,ChildExporter,HarnessConsumerScope,HarnessRouteTable,
  HarnessRunBinding,HarnessTaskProfile,Reminder} from './harness-contract.ts';
export * from './harness-contract.ts';
import type {PlatformModelPort} from './model-settings-tasks.ts';

export interface HarnessBindingPort {
  supportsExtension?(op:keyof NativeLegacyExtensions):boolean;
  profileHome?(profile?:NativeProfile,harnessId?:string):string|undefined;
  profileHomes?():string[];
  resolveHarnessTarget?(taskProfile:HarnessTaskProfile,profile:NativeProfile):{harness_id:string;profile_home?:string};
}
export interface NativeLegacyExtensions extends CapabilityHostPort,PlatformModelPort,ChildExporter {
  consumerScope(binding:HarnessRunBinding):HarnessConsumerScope;
  mirrorCallTurn(d:ProcessedEvent,session:string,signal?:AbortSignal):Promise<string>;
  reminders(principal:string,signal?:AbortSignal):Promise<Reminder[]>;
  sessions(limit:number,signal?:AbortSignal,scope?:HarnessConsumerScope):Promise<{id:string}[]>;
  session(sessionId:string,scope?:HarnessConsumerScope):Promise<{id:string;ended_at:number|null;end_reason:string|null}>;
  messages(sessionId:string,limit:number,signal?:AbortSignal,offset?:number,scope?:HarnessConsumerScope,includeCompacted?:boolean):
    Promise<{role:string;id?:unknown;display_kind?:unknown;content?:unknown;timestamp?:unknown;tool_calls?:unknown;tool_name?:unknown;tool_call_id?:unknown;finish_reason?:unknown}[]>;
  completion(sessionId:string,unit:string,scope:HarnessConsumerScope,signal?:AbortSignal):Promise<{id:number;timestamp:number}|undefined>;
}
export type AgentHarnessClient=AgentHarnessPort & HarnessBindingPort & NativeLegacyExtensions;

export function harnessConsumerScope(binding:HarnessRunBinding,
  resolveProfileHome?:(profile:NativeProfile,harnessId?:string)=>string|undefined):HarnessConsumerScope {
  if(resolveProfileHome)check(binding.profile_home===resolveProfileHome(binding.profile,binding.harness_id),'NATIVE_PROFILE_BINDING_CONFLICT',503);
  const {requested_session_id,profile,profile_home,task_profile,harness_id}=binding;
  return {conversation_session_id:requested_session_id,profile,...(profile_home?{profile_home}:{}),
    ...(task_profile?{task_profile}:{}),...(harness_id?{harness_id}:{})};
}

export function validateHarnessRouteTable(routes:HarnessRouteTable,availableIds:ReadonlySet<string>):HarnessRouteTable {
  check(isIdentifier(routes?.default),'HARNESS_ROUTE_INVALID');
  const {profiles}=routes;
  check(profiles===undefined||profiles!==null&&typeof profiles==='object'&&!Array.isArray(profiles),'HARNESS_ROUTE_INVALID');
  for(const id of [routes.default,...Object.values(profiles??{})]){
    check(isIdentifier(id),'HARNESS_ROUTE_INVALID');
    check(availableIds.has(id),'HARNESS_ROUTE_TARGET_UNKNOWN');
  }
  return Object.freeze({default:routes.default,...(profiles?{profiles:Object.freeze({...profiles})}:{})});
}
