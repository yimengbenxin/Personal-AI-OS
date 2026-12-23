import {check} from './contracts.ts';
import type {ModelSettingsAuthority} from './model-settings.ts';
import type {TtsSelection} from './tts.ts';
import {createQwenVoiceResources,type QwenVoiceConfiguration} from './voice/qwen-resources.mjs';

import {resolveCallFront,resolveDashScopeVoice} from './voice/model-selection.ts';
import {selectedCallRole} from './model-settings-contract-entry.ts';
export {resolveDashScopeVoice} from './voice/model-selection.ts';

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
  const resource=()=>createQwenVoiceResources({...options,
    configuration:dashScopeVoiceConfiguration(authority,'voice.frontend',policy)});
  const front=resource();
  return {...front,
    create:(callbacks:Parameters<typeof front.create>[0])=>resource().create(callbacks),
    resolveCallFront:()=>resolveCallFront(authority,policy),
    createFront:(callbacks:Parameters<typeof front.createFront>[0])=>resolveCallFront(authority,policy).create(callbacks),
    get frontVision(){return resolveCallFront(authority,policy).vision;},
    frontExpressive:policy.call?.expressive!==false,
    ambientSilenceMs:policy.call?.ambient_silence_ms??25000,
    ...(policy.call?.thinking_mode?{thinkingMode:policy.call.thinking_mode}:{}),
    ...(policy.call?.greeting?{frontGreeting:policy.call.greeting}:{}),
  };
}

/** Resolved after TTS acquires its existing serial lock; one route owns the entire utterance. */
export function authorityTtsSelection(authority:ModelSettingsAuthority,instructions:string,instruction?:string,forCall=false):TtsSelection{
  const revision=authority.read().groups.brain.effective;
  const resolved=authority.resolve(authority.environment_id,'owner','reply.tts',revision);
  check(!resolved.disabled&&
    ['dashscope_tts','breeze_tts'].includes(resolved.provider?.wire_protocol??'')&&
    !resolved.ordered_fallbacks.length,'MODEL_SETTINGS_VOICE_ROUTE_UNSUPPORTED',409);
  if(resolved.provider!.wire_protocol==='breeze_tts'){
    const options=resolved.parameters.extra_body!;
    const apiKey=resolved.credential_handle?authority.credential({environment_id:authority.environment_id,
      profile:'owner',revision,handle:resolved.credential_handle}):undefined;
    check(resolved.model_id&&resolved.parameters.voice&&options.sample_rate===24000&&
      (options.transport==='hosted'||options.transport==='vllm_omni')&&
      (options.transport!=='hosted'||apiKey),'TTS_PROVIDER_NOT_CONFIGURED',409);
    // A Breeze voice ID belongs to reply.tts, including call readouts; the Qwen call voice is not a Breeze voice.
    return {generation:revision,configuration:{provider:'breeze',endpoint:resolved.provider!.base_url,
      transport:options.transport,apiKey},
      synthesis:{model:resolved.model_id,voice:resolved.parameters.voice,sample_rate:24000,
        ...(instruction?{instruction}:{})}};
  }
  const route=resolveDashScopeVoice(authority,'reply.tts',revision);
  const role=forCall&&revision?selectedCallRole(authority.readRevision(revision).snapshot):undefined;
  const voice=role?.id==='call.qwen'?resolveDashScopeVoice(authority,'call.qwen',revision).voice:route.voice;
  return {generation:revision,configuration:{usable:true,provider:'dashscope',model:route.model,
    voice,endpoint:route.endpoint,region:route.region,apiKey:route.apiKey,instructions},
    synthesis:{model:route.model,voice,sample_rate:route.sample_rate!,endpoint:route.endpoint,...(instruction?{instruction}:{})}};
}
