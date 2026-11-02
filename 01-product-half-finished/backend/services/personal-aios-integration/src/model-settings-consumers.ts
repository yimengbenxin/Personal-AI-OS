import {canonical} from './contracts.ts';
import type {ModelSettingsAuthority} from './model-settings.ts';
import {executorModelRoles} from './model-settings-contract.ts';
import {phoneParameters,type PhoneProfile} from './model-settings-migration.ts';
import {splitRevision} from './model-settings-legacy-record.ts';

/** What a pre-N16 release's consumers use, as its own readers emitted it while it ran (observe.ts/observe.py). */
export interface LegacyConsumers {
  phone?:{profiles:Record<string,PhoneProfile>};
  ocr?:{models:Record<string,{model_id:string}>};
  config?:{voice_frontend?:{model:string;voice:string;call?:{model?:string;voice?:string}};
    tts?:{model:string;voice:string;sample_rate:number};visual?:{embedding?:{model:string;endpoint:string}}};
}
export interface ConsumerDifference {role:string;consumer:string;saved:unknown;effective:unknown}

/**
 * Exact list of choices that differ between the authority's saved revision and consumers that do not read it.
 * Availability first: callers report this list; it never blocks a rollback.
 */
export function legacyConsumerDifferences(authority:ModelSettingsAuthority,consumers:LegacyConsumers,
  revision=authority.read().desired):ConsumerDifference[] {
  const roles=authority.readRevision(revision).snapshot.roles,differences:ConsumerDifference[]=[],compared=new Set<string>();
  const saved=(profile:string,id:string,pick:(route:ReturnType<ModelSettingsAuthority['resolve']>)=>unknown)=>{
    if(!roles.some(role=>role.profile===profile&&role.id===id))return null;
    const route=authority.resolve(authority.environment_id,profile,id,revision);return route.disabled?{disabled:true}:pick(route);
  };
  const compare=(consumer:string,profile:string,id:string,pick:(route:ReturnType<ModelSettingsAuthority['resolve']>)=>unknown,effective:unknown)=>{
    const value=saved(profile,id,pick);compared.add(`${profile}/${id}`);
    if(canonical(value)!==canonical(effective))differences.push({role:`${profile}/${id}`,consumer,saved:value,effective});
  };
  if(consumers.phone)for(const name of [...executorModelRoles,'thorough']){
    const profile=consumers.phone.profiles[name];
    compare('phone executor (N15 image Mobilerun YAML)','executor',name==='thorough'?'executor.thorough':`executor.fast.${name}`,
      route=>({base_url:route.provider!.base_url,model_id:route.model_id,parameters:route.parameters}),
      profile?{base_url:profile.base_url,model_id:profile.model,parameters:phoneParameters(profile)}:null);
  }
  if(consumers.ocr)for(const part of ['det','cls','rec'])
    compare('phone OCR (installed RapidOCR)','executor',`executor.ocr.${part}`,route=>route.model_id,consumers.ocr.models[part]?.model_id??null);
  const config=consumers.config;
  if(config){
    const front=config.voice_frontend,voice=(route:ReturnType<ModelSettingsAuthority['resolve']>)=>({model_id:route.model_id,voice:route.parameters.voice});
    compare('call (release runtime.json)','owner','call.qwen',voice,
      front?{model_id:front.call?.model??front.model,voice:front.call?.voice??front.voice}:null);
    compare('voice frontend (release runtime.json)','owner','voice.frontend',voice,front?{model_id:front.model,voice:front.voice}:null);
    compare('reply TTS (release runtime.json)','owner','reply.tts',route=>({...voice(route),sample_rate:route.parameters.extra_body?.sample_rate}),
      config.tts?{model_id:config.tts.model,voice:config.tts.voice,sample_rate:config.tts.sample_rate}:null);
    compare('visual embedding (release runtime.json)','owner','visual.embedding',route=>({model_id:route.model_id,endpoint:route.provider!.base_url}),
      config.visual?.embedding?{model_id:config.visual.embedding.model,endpoint:config.visual.embedding.endpoint}:null);
  }
  // What the N15 authority itself reads is the base record: N16-only roles are absent there, and roles N15 runs keep
  // their model and provider but lose their N16-only parameters and fallbacks. Those are listed per parameter.
  const {base,extension}=splitRevision(authority.readRevision(revision));
  for(const role of extension.roles){
    const key=`${role.profile}/${role.id}`;
    if(compared.has(key)||role.profile==='executor'||role.disabled||['client.apple.wakeword','client.glasses.wakeword'].includes(role.id))continue;
    differences.push({role:key,consumer:'N15 authority (base record only)',saved:saved(role.profile,role.id,route=>({model_id:route.model_id})),effective:null});
  }
  for(const [key,overlay] of Object.entries(extension.overlay)){
    if(compared.has(key))continue;
    differences.push({role:key,consumer:'N15 authority (base record only)',
      saved:{n16_parameters:Object.keys(overlay.parameters).sort(),...(overlay.ordered_fallbacks?{fallbacks:overlay.ordered_fallbacks.length}:{})},
      effective:{n16_parameters:[],...(overlay.ordered_fallbacks?{fallbacks:base.snapshot.roles
        .find(role=>`${role.profile}/${role.id}`===key)!.ordered_fallbacks.length}:{})}});
  }
  // N16-only parameters an N15 write has since overridden (the base won), reported on re-upgrade.
  for(const item of authority.overriddenByN15(revision))
    differences.push({role:item.role,consumer:'N16 overlay overridden by an N15 change',saved:{n16_parameters:item.parameters,reason:item.reason},effective:null});
  return differences;
}
