import {mkdirSync,writeFileSync,readFileSync,existsSync,renameSync,rmSync,mkdtempSync,copyFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {canonical,check,sha256} from './contracts.ts';
import type {ModelSettingsAuthority} from './model-settings.ts';
import {splitRevision} from './model-settings-legacy-record.ts';
import {auxiliaryModelRoles,type ModelParameters,type ModelResolution,type ModelProvider} from './model-settings-contract.ts';

const keyName=(ref:string)=>`PAIOS_MODEL_KEY_${sha256(ref).slice(0,24).toUpperCase()}`;
const layout: {version:number;immutable_directories:Record<string,string>} = JSON.parse(readFileSync(
  new URL('../../../../../integrations/hermes/personal_aios/model-settings-projection-layout.json',import.meta.url),'utf8'));
export const nativeModelSelectionFields:readonly string[] = JSON.parse(readFileSync(
  new URL('../../../../../integrations/hermes/personal_aios/model-settings-projection-fields.json',import.meta.url),'utf8'));
export function requestParameters(parameters:ModelParameters):Record<string,unknown> {
  return {...parameters.extra_body,...(parameters.max_output_tokens===undefined?{}:{max_tokens:parameters.max_output_tokens}),
    ...(parameters.temperature===undefined?{}:{temperature:parameters.temperature}),
    ...(parameters.thinking?{thinking:{type:parameters.thinking.enabled?'enabled':'disabled',
      ...(parameters.thinking.budget===undefined?{}:{budget_tokens:parameters.thinking.budget})}}:{}),
    ...(parameters.reasoning_effort?{reasoning_effort:parameters.reasoning_effort}:{})};
}
function sdkOverrides(parameters:ModelParameters):Record<string,unknown> {
  const {extra_body,...common}=parameters,{thinking,...standard}=requestParameters(common);
  const extra={...extra_body,...(thinking?{thinking}:{})};
  return {...standard,...(Object.keys(extra).length?{extra_body:extra}:{})};
}
/** Converts resolved facts to native Hermes fields; it never resolves or executes fallback. */
export function projectModelSettings(authority:ModelSettingsAuthority,profile:string,revision:number,group:'brain'|'build'){
  check(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(profile)&&Number.isSafeInteger(revision)&&revision>=0,'MODEL_SETTINGS_PROJECTION_INVALID');
  const snapshot=authority.readRevision(revision).snapshot,providers:Record<string,Record<string,unknown>>={},bindings=new Map<string,{name:string;handle:string}>();
  let configured=true;
  const credential=(provider:ModelProvider,handle?:string,version?:number)=>{
    if(provider.credential_ref===null)return {};
    const name=keyName(provider.credential_ref);check(handle,'MODEL_SETTINGS_CREDENTIAL_HANDLE_REQUIRED');bindings.set(name,{name,handle});
    if(!version||!authority.credentialConfigured(provider.credential_ref,version,revision))configured=false;return {key_env:name};
  };
  const route=(resolution:Pick<ModelResolution,'provider'|'model_id'|'parameters'|'credential_handle'|'credential_version'>)=>{
    const provider=resolution.provider!,body=requestParameters(resolution.parameters),binding=credential(provider,resolution.credential_handle,resolution.credential_version);
    if(!providers[provider.id])providers[provider.id]={api:provider.base_url,transport:provider.wire_protocol,...binding,
      ...(provider.egress_proxy?{egress_proxy:provider.egress_proxy}:{}),
      ...(resolution.parameters.context_limit?{context_length:resolution.parameters.context_limit}:{}),
      ...(Object.keys(body).length?{extra_body:body}:{}),...(provider.session_affinity?{session_affinity_header:provider.session_affinity}:{})};
    return {provider:provider.id,model:resolution.model_id!,base_url:provider.base_url,api_mode:provider.wire_protocol,...binding,
      ...(Object.keys(body).length?{request_overrides:sdkOverrides(resolution.parameters)}:{}),...(resolution.parameters.context_limit?{context_length:resolution.parameters.context_limit}:{})};
  };
  const resolved=snapshot.roles.filter(role=>role.profile===profile&&role.activation_boundary===(group==='brain'?'brain_idle':'build_idle'))
    .map(role=>authority.resolve(authority.environment_id,profile,role.id,revision));
  const main=resolved.find(role=>role.role==='brain'||role.role==='build.workshop');
  const config:Record<string,unknown>={model:{enabled:false},providers,fallback_providers:[],
    delegation:{enabled:false,independent_completions:true,max_concurrent_children:3,max_spawn_depth:2,oneshot_max_children:0,child_timeout_seconds:0},
    auxiliary:{transient_retries:2,...Object.fromEntries([...auxiliaryModelRoles,'call_intent'].map(role=>[role,{enabled:false}])),
      title_generation:{enabled:false,model_upgrade_enabled:false}},
    cron:{enabled:false,failure_delivery:{personal_aios:'raw_always'},wrap_response:false,allowed_scripts:['personal-aios-reminder.py','personal-aios-task.py']}};
  const native=(value:ModelResolution)=>({...route(value),fallback_providers:value.ordered_fallbacks.map(routeValue=>route({provider:routeValue.provider,model_id:routeValue.model_id,
    parameters:routeValue.parameters,...(routeValue.credential_handle?{credential_handle:routeValue.credential_handle}:{}),...(routeValue.credential_version===undefined?{}:{credential_version:routeValue.credential_version})}))});
  if(!main||main.disabled)configured=false;
  else{
    check(main.parameters.context_limit!==undefined&&main.parameters.max_output_tokens!==undefined,'MODEL_SETTINGS_MODEL_BUDGET_REQUIRED',409);
    const primary=native(main),{model:modelId,...modelConfig}=primary;
    config.model={...modelConfig,default:modelId};delete (config.model as Record<string,unknown>).fallback_providers;
    config.fallback_providers=primary.fallback_providers;
    for(const value of resolved.filter(value=>value!==main)){
      if(value.role.startsWith('auxiliary.')||value.role==='call.intent'){
        const auxiliary=(resolution:ModelResolution)=>{
          const managed=resolution.role==='auxiliary.vision'&&resolution.provider?.wire_protocol==='chat_completions'&&
            resolution.ordered_fallbacks.every(value=>value.provider.wire_protocol==='chat_completions');
          const projected=managed?{...resolution,ordered_fallbacks:[]}:resolution;
          const {request_overrides,fallback_providers,...selection}=native(projected);
          return {...selection,role_id:resolution.role,...(managed?{platform_vision:true}:{}),extra_body:requestParameters(resolution.parameters),fallback_chain:projected.ordered_fallbacks.map(fallback=>{
            const {request_overrides,...selection}=route({provider:fallback.provider,model_id:fallback.model_id,parameters:fallback.parameters,
              ...(fallback.credential_handle?{credential_handle:fallback.credential_handle}:{}),...(fallback.credential_version===undefined?{}:{credential_version:fallback.credential_version})});
            return {...selection,extra_body:requestParameters(fallback.parameters)};})};
        };
        (config.auxiliary as Record<string,unknown>)[value.role==='call.intent'?'call_intent':value.role.slice(10)]=value.disabled?
          {enabled:false,...(value.role==='auxiliary.title_generation'?{model_upgrade_enabled:false}:{})}:auxiliary(value);
      }
      else if(value.role==='delegation'){
        // Hermes routes a child only by provider/model fields; a direct base_url route loses key_env and sends the brain's key.
        const {base_url,key_env,...route}=native(value);
        config.delegation={...config.delegation as object,...(value.disabled?{enabled:false}:{enabled:true,...route})};
      }
      else if(value.role==='cron')config.cron={...config.cron as object,...(value.disabled?{enabled:false}:{enabled:true,...native(value),model_provider:value.provider!.id})};
      else if(value.role==='build.repair'&&!value.disabled)config.workshop={repair:native(value)};
    }
  }
  const auxiliary=config.auxiliary as Record<string,Record<string,unknown>>;
  auxiliary.background_review={...auxiliary.background_review,include_delegated:true};
  return {projection_version:layout.version,environment_id:authority.environment_id,profile,revision,group,config,credentials:[...bindings.values()],configured,
    selection_fields:nativeModelSelectionFields};
}
/** Immutable revision files are prepared before native activation. Only its acknowledgement publishes current. */
export function writeModelSettingsProjection(authority:ModelSettingsAuthority,directory:string,profile:string,revision:number,group:'brain'|'build',publish=false){
  const projection=projectModelSettings(authority,profile,revision,group),bytes=canonical(projection)+'\n';
  const immutable=layout.immutable_directories[String(layout.version)]!;
  const target=join(directory,immutable,String(revision),profile+'.json');mkdirSync(join(directory,immutable,String(revision)),{recursive:true,mode:0o700});
  if(existsSync(target))check(readFileSync(target,'utf8')===bytes,'MODEL_SETTINGS_PROJECTION_IMMUTABLE',409);
  else writeFileSync(target,bytes,{mode:0o400,flag:'wx'});
  if(publish){const current=join(directory,group==='brain'?'current.json':'build-current.json'),pending=current+'.'+randomUUID()+'.pending';
    try{writeFileSync(pending,bytes,{mode:0o400,flag:'wx'});renameSync(pending,current);}finally{rmSync(pending,{force:true});}}
  return projection;
}

/** The pre-N16 release's own authority and projection writer (its source tree), as that release runs them. */
export interface RollbackRelease {
  ModelSettingsAuthority:{open(directory:string,options:{environment_id:string;master_key_file?:string;master_key?:Buffer}):{
    read():{desired:number;roles:Array<{profile:string;id:string}>};close():void}};
  writeModelSettingsProjection(authority:unknown,directory:string,profile:string,revision:number,group:'brain'|'build',publish?:boolean):unknown;
}
/**
 * Rollback check, reading what N15 will read: the target release's real authority opens the same database and its
 * real writer projects each running revision. N15 must have a working conversation model wherever N16 has one, and
 * every role N16 saved that N15 can run. Never feeds N16's merged view to the old writer.
 */
export function verifyModelSettingsRollback(authority:ModelSettingsAuthority,directory:string,release:RollbackRelease,
  database:{directory:string;environment_id:string;master_key_file?:string;master_key?:Buffer},buildProfile='workshop'){
  const state=authority.read(),revisions=new Set([state.desired]);
  for(const group of ['brain','build'] as const){revisions.add(state.groups[group].desired);revisions.add(state.groups[group].effective);}
  const scratch=mkdtempSync(join(tmpdir(),'model-settings-rollback-reader-'));
  const legacy=release.ModelSettingsAuthority.open(database.directory,database);
  try{
    for(const revision of [...revisions].filter(value=>value>0))for(const group of ['brain','build'] as const){
      const profile=group==='brain'?'owner':buildProfile,immutable=layout.immutable_directories['1']!,relative=join(immutable,String(revision),profile+'.json');
      if(existsSync(join(directory,relative))){
        mkdirSync(join(scratch,immutable,String(revision)),{recursive:true,mode:0o700});
        copyFileSync(join(directory,relative),join(scratch,relative));
      }
      const old=release.writeModelSettingsProjection(legacy,scratch,profile,revision,group,true) as {configured:boolean;config:{model:{enabled?:boolean}}};
      const current=projectModelSettings(authority,profile,revision,group);
      check(old.configured===current.configured&&(old.config.model.enabled===false)===((current.config.model as {enabled?:boolean}).enabled===false),
        'MODEL_SETTINGS_ROLLBACK_MODEL_LOST',409);
    }
    const seen=new Set(legacy.read().roles.map(role=>`${role.profile}/${role.id}`));
    const missing=splitRevision(authority.readRevision(state.desired)).base.snapshot.roles.map(role=>`${role.profile}/${role.id}`).filter(key=>!seen.has(key));
    check(!missing.length,'MODEL_SETTINGS_ROLLBACK_ROLES_LOST',409);
    return {reader_projection_version:1,desired:state.desired,revisions:[...revisions].filter(value=>value>0).sort((a,b)=>a-b),n15_roles:seen.size};
  }finally{legacy.close();rmSync(scratch,{recursive:true,force:true});}
}
