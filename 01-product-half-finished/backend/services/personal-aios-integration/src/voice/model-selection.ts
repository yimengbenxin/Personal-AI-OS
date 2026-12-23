import {check} from '../contracts.ts';
import type {ModelSettingsAuthority} from '../model-settings-authority-entry.ts';
import {selectedCallRole} from '../model-settings-contract-entry.ts';
import {createCallFront,createQwenCallFront,frontSees,type DashScopeDialect,type QwenVoiceConfiguration} from './qwen-resources.mjs';
import type {CallFront,CallFrontInit} from './contracts.ts';

type VoiceRole='call.qwen'|'voice.frontend'|'reply.tts';
/** Routes and credentials come from the same effective owner revision. No deployment route argument. */
export function resolveDashScopeVoice(authority:ModelSettingsAuthority,role:VoiceRole,revision=authority.read().groups.brain.effective){
  const resolved=authority.resolve(authority.environment_id,'owner',role,revision);
  const protocol=role==='reply.tts'?'dashscope_tts':'dashscope_realtime';
  check(!resolved.disabled&&resolved.provider?.wire_protocol===protocol&&!resolved.ordered_fallbacks.length,
    'MODEL_SETTINGS_VOICE_ROUTE_UNSUPPORTED',409);
  const provider=resolved.provider!,options=resolved.parameters.extra_body!;
  const apiKey=authority.credential({environment_id:authority.environment_id,profile:'owner',revision,
    handle:resolved.credential_handle!});
  return {revision,model:resolved.model_id!,voice:resolved.parameters.voice!,endpoint:provider.base_url,apiKey,
    region:provider.region as QwenVoiceConfiguration['region'],
    dialect:resolved.dialect as DashScopeDialect|undefined,
    transcription_model:resolved.transcription_model,
    sample_rate:options?.sample_rate as number|undefined};
}

export interface CallFrontSelection {
  revision:number;role:'call.voice'|'call.qwen';vision:boolean;
  create(callbacks:CallFrontInit):CallFront;
  fallback?:{role:'call.qwen';create(callbacks:CallFrontInit):CallFront};
}
type CallFrontPolicy={instructions:string;call?:Omit<NonNullable<QwenVoiceConfiguration['call']>,'model'|'voice'|'dialect'|'transcription_model'>};

/** One effective revision owns selection, credentials, fallback and every later reconnect. */
export function resolveCallFront(authority:ModelSettingsAuthority,policy:CallFrontPolicy):CallFrontSelection {
  const revision=authority.read().groups.brain.effective;
  check(revision!==0,'MODEL_SETTINGS_CALL_ROLE_UNAVAILABLE',409);
  const snapshot=authority.readRevision(revision).snapshot,role=selectedCallRole(snapshot);
  check(role,'MODEL_SETTINGS_CALL_ROLE_UNAVAILABLE',409);
  const available=<T>(resolve:()=>T)=>{
    try{return resolve();}catch(error){
      if((error as {code?:string}).code!=='MODEL_SETTINGS_KEY_REENTRY_REQUIRED')throw error;
      check(false,'MODEL_SETTINGS_CALL_ROLE_UNAVAILABLE',409);
    }
  };
  const qwen=()=>available(()=>{
    const route=resolveDashScopeVoice(authority,'call.qwen',revision);
    const configuration={provider:'dashscope',...route,...policy.call,manualTurns:policy.call?.turn_manager?.enabled===true};
    return {revision,role:'call.qwen' as const,vision:frontSees(route.dialect),
      create:(callbacks:CallFrontInit)=>createQwenCallFront(configuration,{...callbacks,reader_instructions:policy.call?.thinking_mode?.reader_instructions})};
  });
  if(role.id==='call.qwen')return qwen();
  const resolved=authority.resolve(authority.environment_id,'owner','call.voice',revision),provider=resolved.provider;
  check(!resolved.disabled&&provider?.wire_protocol==='openai_live','MODEL_SETTINGS_CALL_ROLE_UNAVAILABLE',409);
  const selected={destination:provider,model:resolved.model_id!,voice:resolved.parameters.voice!,baseURL:provider.base_url,
    apiKey:available(()=>authority.credential({environment_id:authority.environment_id,profile:'owner',revision,handle:resolved.credential_handle!})),
    ...(provider.egress_proxy?{egress_proxy:provider.egress_proxy}:{})};
  let fallback:CallFrontSelection['fallback'];
  if(snapshot.roles.some(item=>item.profile==='owner'&&item.id==='call.qwen'&&!item.disabled)){
    try{fallback={role:'call.qwen',create:qwen().create};}catch(error){
      if(!['MODEL_SETTINGS_CALL_ROLE_UNAVAILABLE','MODEL_SETTINGS_VOICE_ROUTE_UNSUPPORTED'].includes((error as {code:string}).code))throw error;
    }
  }
  return {revision,role:'call.voice',vision:false,...(fallback?{fallback}:{}),
    create:callbacks=>createCallFront(selected,{...callbacks,reader_instructions:policy.call?.thinking_mode?.reader_instructions},
      fallback?()=>fallback.create(callbacks):undefined)};
}
