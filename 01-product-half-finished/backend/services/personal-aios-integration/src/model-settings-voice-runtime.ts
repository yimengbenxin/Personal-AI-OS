import {check} from './contracts.ts';
import type {ModelSettingsAuthority} from './model-settings.ts';
import {createQwenVoiceResources,type CallTurnResources,type DashScopeDialect,type QwenVoiceConfiguration} from './voice/qwen-resources.mjs';
import {callThinkingSoundFits,type CallTurnConfiguration} from './voice/turn-model.mjs';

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
    dialect:options?.dialect as DashScopeDialect|undefined,
    transcription_model:options?.transcription_model as string|undefined,
    sample_rate:options?.sample_rate as number|undefined};
}

/** Policy input deliberately has no provider/model/endpoint/voice/key fields. */
export function dashScopeVoiceConfiguration(authority:ModelSettingsAuthority,role:'call.qwen'|'voice.frontend',
  policy:{instructions:string;call?:Omit<NonNullable<QwenVoiceConfiguration['call']>,'model'|'voice'|'dialect'|'transcription_model'>}){
  const route=resolveDashScopeVoice(authority,role);
  return {usable:true,provider:'dashscope',model:route.model,voice:route.voice,endpoint:route.endpoint,
    region:route.region,apiKey:route.apiKey,instructions:policy.instructions,dialect:route.dialect!,
    transcription_model:route.transcription_model!,
    ...(role==='call.qwen'?{call:{...policy.call,model:route.model,voice:route.voice,dialect:route.dialect!,
      transcription_model:route.transcription_model!}}:{})} satisfies QwenVoiceConfiguration;
}

/** Factories bind one owner generation per session; the existing Qwen provider owns transport and Live selection. */
export function createAuthorityVoiceResources(authority:ModelSettingsAuthority,
  policy:Parameters<typeof dashScopeVoiceConfiguration>[2],options:Omit<Parameters<typeof createQwenVoiceResources>[0],'configuration'>){
  const resource=(role:'call.qwen'|'voice.frontend')=>createQwenVoiceResources({...options,
    configuration:dashScopeVoiceConfiguration(authority,role,policy)});
  const front=resource('voice.frontend'),call=resource('call.qwen');
  return {...front,...call,
    create:(callbacks:Parameters<typeof front.create>[0])=>resource('voice.frontend').create(callbacks),
    createFront:(callbacks:Parameters<typeof call.createFront>[0])=>resource('call.qwen').createFront(callbacks),
    get frontVision(){return resource('call.qwen').frontVision;},
  };
}

/** Resolved after TTS acquires its existing serial lock; one route owns the entire utterance. */
export function authorityTtsSelection(authority:ModelSettingsAuthority,instructions:string,instruction?:string,forCall=false){
  const revision=authority.read().groups.brain.effective,route=resolveDashScopeVoice(authority,'reply.tts',revision);
  const voice=forCall?resolveDashScopeVoice(authority,'call.qwen',revision).voice:route.voice;
  return {generation:revision,configuration:{usable:true,provider:'dashscope' as const,model:route.model,
    voice,endpoint:route.endpoint,region:route.region,apiKey:route.apiKey,instructions},
    synthesis:{model:route.model,voice,sample_rate:route.sample_rate!,endpoint:route.endpoint,...(instruction?{instruction}:{})}};
}

/** Call turns whose thinking sound is read when a call opens: it plays only on the effective call model and voice it fits. */
export function authorityCallTurns(authority:ModelSettingsAuthority,config:CallTurnConfiguration,
  score:CallTurnResources['score'],sound:Int16Array):CallTurnResources {
  return {config,score,get thinking(){
    const call=authority.resolve(authority.environment_id,'owner','call.qwen',authority.read().groups.brain.effective);
    return callThinkingSoundFits(config,call.model_id,call.parameters.voice)?sound:undefined;}};
}
