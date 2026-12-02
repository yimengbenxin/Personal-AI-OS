import {canonical,check,ContractError} from './contracts.ts';
import {inTransaction} from './memory/owner-db-entry.ts';
import {mergeRevision,splitRevision,type RevisionExtension,type SavedRevision} from './model-settings-legacy-record.ts';
import type {DatabaseSync} from 'node:sqlite';
import type {ModelSnapshot,ModelRole,ModelProvider} from './model-settings-contract.ts';
import type {QwenVoiceConfiguration} from './voice/qwen-resources.mjs';
const {DASHSCOPE_DIALECTS}=await import(new URL('../../qwen-embedded/shared/realtime-model-catalog.mjs',import.meta.url).href);

/** Move the persisted realtime options to their provider/model owner without choosing between conflicting roles. */
export function migrateVoiceSnapshot(snapshot:ModelSnapshot):boolean {
  if(!Array.isArray(snapshot?.roles)||!Array.isArray(snapshot?.providers)||
    !snapshot.roles.some(role=>role&&['voice.frontend','call.qwen'].includes(role.id)&&role.parameters?.extra_body?.dialect))return false;
  let changed=false;const dialects=new Map<string,{dialect:string;role:string}>();
  for(const role of snapshot.roles){
    if(!role||!['voice.frontend','call.qwen'].includes(role.id)||!role.provider_ref||!role.model_id)continue;
    const provider=snapshot.providers.find(value=>value?.id===role.provider_ref),options=role.parameters?.extra_body;
    if(provider?.wire_protocol!=='dashscope_realtime'||provider.models!==undefined&&!Array.isArray(provider.models))continue;
    const model=provider.models?.find(value=>value?.id===role.model_id),dialect=options?.dialect??model?.dialect;
    if(typeof dialect!=='string'||!Object.hasOwn(DASHSCOPE_DIALECTS,dialect))continue;
    const prior=dialects.get(role.model_id);
    if(prior&&prior.dialect!==dialect)throw Object.assign(new ContractError('MODEL_SETTINGS_VOICE_MIGRATION_CONFLICT',409),
      {model_id:role.model_id,roles:[prior.role,role.id]});
    dialects.set(role.model_id,{dialect:String(dialect),role:role.id});
    if(!options?.dialect)continue;
    check(!model||model.purpose==='realtime_voice'&&(!model.dialect||model.dialect===dialect)&&
      (model.transcription_model===undefined||model.transcription_model===options.transcription_model),'MODEL_SETTINGS_VOICE_MIGRATION_CONFLICT',409);
    const selected={...(model??{id:role.model_id,purpose:'realtime_voice' as const}),dialect:options.dialect,
      ...(options.transcription_model===undefined?{}:{transcription_model:options.transcription_model})} as NonNullable<ModelProvider['models']>[number];
    if(model)Object.assign(model,selected);else (provider.models??=[]).push(selected);
    const {dialect:_,transcription_model:__,...rest}=options;
    if(Object.keys(rest).length)role.parameters.extra_body=rest;else delete role.parameters.extra_body;
    changed=true;
  }
  return changed;
}

/** Upgrade saved revisions atomically before the stored-object integrity scan. */
export function migrateStoredVoiceSettings(db:DatabaseSync):void {
  inTransaction(db,()=>{
    const rows=db.prepare(`SELECT r.revision,r.body,e.body AS extension FROM model_revisions r
      LEFT JOIN model_revision_extensions e ON e.revision=r.revision ORDER BY r.revision`).all() as {revision:number;body:string;extension:string|null}[];
    for(const row of rows){
      const base=JSON.parse(row.body) as SavedRevision;
      const value=row.extension?mergeRevision(base,JSON.parse(row.extension) as RevisionExtension).value:base;
      if(!migrateVoiceSnapshot(value.snapshot))continue;
      const converted=splitRevision(value);
      db.prepare('UPDATE model_revisions SET body=? WHERE revision=?').run(canonical(converted.base),row.revision);
      db.prepare('INSERT INTO model_revision_extensions VALUES(?,?) ON CONFLICT(revision) DO UPDATE SET body=excluded.body')
        .run(row.revision,canonical(converted.extension));
    }
  });
}

/** Already expanded actual HostConfiguration, not an example or unexpanded deployment template. */
export interface ActualVoiceBaseline {
  voice_frontend:Pick<QwenVoiceConfiguration,'model'|'voice'|'endpoint'|'region'|'dialect'|'transcription_model'> & {
    call?:Pick<NonNullable<QwenVoiceConfiguration['call']>,'model'|'voice'|'dialect'|'transcription_model'>;
  };
  tts?:{model:string;voice:string;sample_rate:number;endpoint?:string};
}
/** Pure conversion. The controlled caller establishes each ref's exact actual key/version in the existing vault. */
export function voiceSettingsFromActual(actual:ActualVoiceBaseline,refs:{frontend:string;call:string;tts?:string}):ModelSnapshot {
  const front=actual.voice_frontend,call=front.call;
  const dialect=front.dialect!,transcription=front.transcription_model;
  if(call?.model===front.model&&call.dialect&&call.dialect!==dialect)
    throw Object.assign(new ContractError('MODEL_SETTINGS_VOICE_MIGRATION_CONFLICT',409),{model_id:front.model,roles:['voice.frontend','call.qwen']});
  const providers:ModelProvider[]=[],roles:ModelRole[]=[];
  const realtime=(id:'call.qwen'|'voice.frontend',credential_ref:string,model:string,voice:string,
    selectedDialect:NonNullable<QwenVoiceConfiguration['dialect']>,transcription_model:string|undefined)=>{
    const provider_ref=id==='call.qwen'?'dashscope-call':'dashscope-front';
    providers.push({id:provider_ref,display_name:id==='call.qwen'?'DashScope 通话':'DashScope 语音前端',
      wire_protocol:'dashscope_realtime',base_url:front.endpoint,region:front.region,credential_ref,
      catalog_capability:'unavailable',usage_capability:'unknown',models:[{id:model,purpose:'realtime_voice',dialect:selectedDialect,
        ...(!DASHSCOPE_DIALECTS[selectedDialect].internalTranscription&&transcription_model?{transcription_model}:{})}]});
    roles.push({id,profile:'owner',provider_ref,model_id:model,parameters:{voice},ordered_fallbacks:[],activation_boundary:'brain_idle'});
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
