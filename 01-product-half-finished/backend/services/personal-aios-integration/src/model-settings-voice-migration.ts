import {check} from './contracts.ts';
import type {ModelSnapshot,ModelRole,ModelProvider} from './model-settings-contract.ts';
import type {QwenVoiceConfiguration} from './voice/qwen-resources.mjs';

/** Already expanded actual HostConfiguration, not an example or unexpanded deployment template. */
export interface ActualVoiceBaseline {
  voice_frontend:Pick<QwenVoiceConfiguration,'model'|'voice'|'endpoint'|'region'|'dialect'|'transcription_model'> & {
    call?:Pick<NonNullable<QwenVoiceConfiguration['call']>,'model'|'voice'|'dialect'|'transcription_model'>;
  };
  tts?:{model:string;voice:string;sample_rate:number;endpoint?:string};
}
/** Pure conversion. The controlled caller establishes each ref's exact actual key/version in the existing vault. */
export function voiceSettingsFromActual(actual:ActualVoiceBaseline,refs:{frontend:string;call:string;tts?:string}):ModelSnapshot {
  // The settings contract validates dialect and transcription model when the adoption draft is saved.
  const front=actual.voice_frontend,call=front.call;
  const dialect=front.dialect!,transcription=front.transcription_model!;
  const providers:ModelProvider[]=[],roles:ModelRole[]=[];
  const realtime=(id:'call.qwen'|'voice.frontend',credential_ref:string,model:string,voice:string,
    selectedDialect:NonNullable<QwenVoiceConfiguration['dialect']>,transcription_model:string)=>{
    const provider_ref=id==='call.qwen'?'dashscope-call':'dashscope-front';
    providers.push({id:provider_ref,display_name:id==='call.qwen'?'DashScope 通话':'DashScope 语音前端',
      wire_protocol:'dashscope_realtime',base_url:front.endpoint,region:front.region,credential_ref,
      catalog_capability:'unavailable',usage_capability:'unknown'});
    roles.push({id,profile:'owner',provider_ref,model_id:model,parameters:{voice,
      extra_body:{dialect:selectedDialect,transcription_model}},ordered_fallbacks:[],activation_boundary:'brain_idle'});
  };
  realtime('voice.frontend',refs.frontend,front.model,front.voice,dialect,transcription);
  realtime('call.qwen',refs.call,call?.model??front.model,call?.voice??front.voice,
    call?.dialect??dialect,call?.transcription_model??transcription);
  if(actual.tts){
    check(refs.tts,'MODEL_SETTINGS_VOICE_CREDENTIAL_REQUIRED',409);
    const endpoint=new URL(actual.tts.endpoint??front.endpoint);
    if(!actual.tts.endpoint){endpoint.pathname='/api-ws/v1/inference';endpoint.search='';}
    providers.push({id:'dashscope-reply-tts',display_name:'DashScope 回复 TTS',wire_protocol:'dashscope_tts',
      base_url:endpoint.href,region:front.region,credential_ref:refs.tts,
      catalog_capability:'unavailable',usage_capability:'unknown'});
    roles.push({id:'reply.tts',profile:'owner',provider_ref:'dashscope-reply-tts',model_id:actual.tts.model,
      parameters:{voice:actual.tts.voice,extra_body:{sample_rate:actual.tts.sample_rate}},
      ordered_fallbacks:[],activation_boundary:'brain_idle'});
  }
  return {providers,roles};
}
