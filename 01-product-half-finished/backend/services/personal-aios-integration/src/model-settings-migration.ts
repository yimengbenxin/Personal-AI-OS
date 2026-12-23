// TEMPORARY: one-time N15-to-N16 conversion (254 lines with its two helpers); N17 deletes it once production holds an adoption receipt.
import {readFileSync} from 'node:fs';
import {canonical,check} from './contracts.ts';
import {inTransaction} from './memory/owner-db-entry.ts';
import {executorModelRoles,validateModelSnapshot,type ModelRole,type ModelProvider,type ModelParameters} from './model-settings-contract.ts';
import type {ModelSettingsAuthority} from './model-settings.ts';
import {splitRevision} from './model-settings-legacy-record.ts';
import {voiceSettingsFromActual,type ActualVoiceBaseline} from './model-settings-voice-migration.ts';
import {runtimeModelResources,type BundledWake} from './model-settings-installed-migration.ts';

type Projection={environment_id:string;revision:number;profile:string;group:'brain'|'build';config:unknown};
export type PhoneProfile={provider:string;model:string;base_url:string;temperature:number;kwargs:Record<string,any>;key_file:string};
export interface RunningModelSettings {
  schema:string;consumers:'legacy'|'authority';environment_id:string;expected_revision:number;
  projections:Record<'brain'|'build',Projection>;legacy_projections:Record<'brain'|'build',Projection>;
  phone:{source_file:string;profiles:Record<string,PhoneProfile>};local_states:unknown[];
  config:ActualVoiceBaseline&{voice_frontend:ActualVoiceBaseline['voice_frontend']&{key_file:string};tts?:ActualVoiceBaseline['tts']&{key_file:string};
    visual?:{embedding?:{model:string;endpoint:string}}};
  ocr?:{source_file:string;models:Record<string,{model_id:string;path:string;size:number}>};
}
export interface MigrationApproval {
  schema:string;id:string;role:{profile:string;id:string;model_id:string};
  provider_from:{profile:string;role:string};provider:Pick<ModelProvider,'wire_protocol'|'base_url'|'credential_ref'|'session_affinity'>;
}
const adoptionNonce='n16-runtime-adoption-v1';
/** Compare-and-set on the captured source; release.py reports field-level paths of a changed capture. */
function equal(actual:unknown,expected:unknown,path:string):void {
  if(canonical(actual??null)!==canonical(expected??null))throw Object.assign(Error('MODEL_SETTINGS_RUNNING_SOURCE_MISMATCH'),{paths:[path]});
}
/** Converts the actual SDK profile's request options, never the saved executor mirror. */
export function phoneParameters(profile:PhoneProfile):ModelParameters {
  const kwargs=profile.kwargs;
  check(['OpenAILike','DeepSeek'].includes(profile.provider),'MODEL_SETTINGS_PHONE_PROTOCOL_UNSUPPORTED',409);
  check(Object.keys(kwargs).every(key=>['api_key_file_env','session_affinity_header','additional_kwargs','is_chat_model',
    'is_function_calling_model','max_tokens','context_window'].includes(key)),'MODEL_SETTINGS_PHONE_PARAMETER_UNSUPPORTED',409);
  const additional=structuredClone(kwargs.additional_kwargs??{}),body={...additional.extra_body};delete additional.extra_body;
  Object.assign(body,additional);
  const parameters:ModelParameters={temperature:body.temperature??profile.temperature};delete body.temperature;
  if(body.max_tokens!==undefined||kwargs.max_tokens!==undefined)parameters.max_output_tokens=body.max_tokens??kwargs.max_tokens;
  delete body.max_tokens;
  if(kwargs.context_window!==undefined)parameters.context_limit=kwargs.context_window;
  if(body.reasoning_effort!==undefined){parameters.reasoning_effort=body.reasoning_effort;delete body.reasoning_effort;}
  if(body.thinking!==undefined){
    check(['enabled','disabled'].includes(body.thinking.type)&&Object.keys(body.thinking).every(key=>['type','budget_tokens'].includes(key)),
      'MODEL_SETTINGS_PHONE_THINKING_UNSUPPORTED',409);
    parameters.thinking={enabled:body.thinking.type==='enabled',...(body.thinking.budget_tokens===undefined?{}:{budget:body.thinking.budget_tokens})};
    delete body.thinking;
  }
  if(Object.keys(body).length)parameters.extra_body=body;
  return parameters;
}
/** Controlled authority migration: all source evidence is checked before any vault or settings commit. */
export async function migrateRunningModelSettings(authority:ModelSettingsAuthority,running:RunningModelSettings,
  wake:BundledWake,approval:MigrationApproval,actor:{principal_id:string;device_id:string},
  options:{readKey?:(path:string)=>string|Promise<string>}={}){
  const state=authority.read(),saved=authority.readRevision(state.desired);
  check(running?.schema==='paios.running-model-settings.v1','MODEL_SETTINGS_ACTUAL_SOURCE_REQUIRED',409);
  // Saved revisions are immutable, so the environment and revision identify the captured snapshot exactly.
  check(['legacy','authority'].includes(running.consumers)&&Array.isArray(running.local_states)&&running.projections?.brain&&running.projections?.build&&
    running.legacy_projections?.brain&&running.legacy_projections?.build,
    'MODEL_SETTINGS_ACTUAL_SOURCE_INCOMPLETE',409);
  equal(running.environment_id,authority.environment_id,'environment_id');
  equal(running.expected_revision,state.desired,'expected_revision');
  equal(running.local_states,authority.localStates(),'local_states');
  for(const group of ['brain','build'] as const){
    const current=state.groups[group],projection=running.projections[group];
    check(current.status==='effective'&&current.error===null&&current.desired===current.effective,
      'MODEL_SETTINGS_RUNNING_GROUP_PENDING',409);
    // The old reader already proved environment and group and that its own projector reproduces this file.
    equal(projection.revision,current.effective,`projections.${group}.revision`);
    equal(projection,running.legacy_projections[group],`projections.${group}`);
  }
  const summary=(desired:number,roles:ModelRole[],extra:object)=>({environment_id:authority.environment_id,source_revision:state.desired,
    desired,...extra,roles:roles.map(role=>({profile:role.profile,id:role.id,provider_ref:role.provider_ref,model_id:role.model_id})),
    continuity:{brain:true,build:true,source_verified:true}});
  const completed=authority.committedReceipt(actor,adoptionNonce);
  if(running.consumers==='authority'){validateModelSnapshot(saved.snapshot);
    return summary(state.desired,saved.snapshot.roles,completed?{already_adopted:true,adoption_revision:completed.desired}:{native:true});}
  const find=(id:string)=>saved.snapshot.roles.find(role=>role.profile==='executor'&&role.id===id);
  // Re-upgrade re-validates an adoption the saved revision still carries; one an N15 undo removed is adopted again below.
  const adopted=['det','cls','rec'].every(part=>find(`executor.ocr.${part}`))&&[...executorModelRoles.map(name=>`executor.fast.${name}`),'executor.thorough']
    .every(id=>!find(id)?.read_only&&find(id)?.activation_boundary==='brain_idle');
  if(completed&&adopted){validateModelSnapshot(saved.snapshot);
    return summary(state.desired,saved.snapshot.roles,{already_adopted:true,adoption_revision:completed.desired});}
  check(running.phone?.profiles&&running.config,'MODEL_SETTINGS_ACTUAL_SOURCE_INCOMPLETE',409);
  check(approval?.schema==='paios.model-settings-migration-approval.v1'&&approval.role?.profile==='executor'&&approval.role.id==='executor.thorough'&&approval.provider_from&&approval.provider,
    'MODEL_SETTINGS_MIGRATION_APPROVAL_REQUIRED',409);
  // What the owner chose through the settings authority wins and is listed: N16 records an N15 write overrode, and an
  // approval whose source role he has since changed (it covers only the approved difference it names).
  const differences:object[]=authority.overriddenByN15(state.desired).map(item=>({...item,change:'invalidated'}));
  const approved=authority.resolve(authority.environment_id,approval.provider_from.profile,approval.provider_from.role,state.desired);
  // It applies only while its source role still runs the approved provider with a credential (the atomic commit needs it).
  const changed=approved.disabled||!approved.provider||!approved.credential_handle?['approval.provider']:(['wire_protocol','base_url','credential_ref'] as const)
    .filter(field=>approved.provider![field]!==approval.provider[field]).map(field=>`approval.provider.${field}`);
  if(changed.length)differences.push({role:`${approval.role.profile}/${approval.role.id}`,change:'approval_not_applied',approval:approval.id,
    source:`${approval.provider_from.profile}/${approval.provider_from.role}`,paths:changed});
  // The approved header belongs to both the executor route and its shared provider.
  const affinity=approval.provider.session_affinity,thoroughProvider=approved.provider!;
  const keys=new Map<string,string>(),files=new Map<string,string>(),providers:ModelProvider[]=[],roles:ModelRole[]=[];
  const available=saved.snapshot.roles.flatMap(role=>{
    const route=authority.resolve(authority.environment_id,role.profile,role.id,state.desired);
    return [route,...route.ordered_fallbacks].filter(value=>value.credential_handle&&value.credential_version&&value.provider?.credential_ref&&
      authority.credentialConfigured(value.provider.credential_ref,value.credential_version,state.desired)).map(value=>({...value,profile:role.profile}));
  });
  const keyRef=async(file:string)=>{
    if(files.has(file))return files.get(file)!;
    const key=(await (options.readKey??(path=>readFileSync(path,'utf8')))(file)).trim();
    check(key.length>0,'MODEL_SETTINGS_ACTUAL_KEY_REQUIRED',409);
    const matches=available.filter(route=>authority.credential({environment_id:authority.environment_id,profile:route.profile,
      revision:state.desired,handle:route.credential_handle!})===key);
    const refs=new Set(matches.map(route=>route.provider!.credential_ref!));
    check(refs.size<=1,'MODEL_SETTINGS_ACTUAL_CREDENTIAL_AMBIGUOUS',409);
    const ref=refs.size?[...refs][0]!: `migration-${state.desired}-${keys.size+1}`;
    if(!matches.length){
      check(saved.versions[ref]===undefined&&!saved.snapshot.providers.some(provider=>provider.credential_ref===ref),
        'MODEL_SETTINGS_MIGRATION_CREDENTIAL_CONFLICT',409);
      keys.set(ref,key);
    }
    files.set(file,ref);return ref;
  };
  for(const name of [...executorModelRoles,'thorough']){
    const profile=running.phone?.profiles[name];check(profile,'MODEL_SETTINGS_ACTUAL_PHONE_PROFILE_REQUIRED',409);
    const id=name==='thorough'?'executor.thorough':`executor.fast.${name}`;
    const before=saved.snapshot.roles.find(role=>role.profile==='executor'&&role.id===id);
    const prior=saved.snapshot.providers.find(provider=>provider.id===before?.provider_ref);
    const ref=await keyRef(profile.key_file),affinity=profile.kwargs.session_affinity_header;
    const provider=prior&&prior.wire_protocol==='chat_completions'&&prior.base_url===profile.base_url&&prior.credential_ref===ref&&prior.session_affinity===affinity?
      prior:{id:`migration-${id.replaceAll('.','-')}-${state.desired}`,display_name:`运行中的 ${id}`,wire_protocol:'chat_completions' as const,
        base_url:profile.base_url,credential_ref:ref,...(affinity?{session_affinity:affinity}:{})};
    providers.push(provider);
    roles.push({id,profile:'executor',provider_ref:provider.id,model_id:profile.model,parameters:phoneParameters(profile),
      ordered_fallbacks:[],activation_boundary:'brain_idle'});
  }
  if(!changed.length){
    const thorough=roles.find(role=>role.id===approval.role.id)!;
    Object.assign(thorough,{provider_ref:thoroughProvider.id,model_id:approval.role.model_id,
      parameters:{...thorough.parameters,...(affinity?{session_affinity:affinity}:{})}});
    providers.push(thoroughProvider);
  }
  const front=running.config.voice_frontend;
  check(front?.key_file,'MODEL_SETTINGS_VOICE_ACTUAL_SOURCE_REQUIRED',409);
  const frontend=await keyRef(front.key_file),tts=running.config.tts?await keyRef(running.config.tts.key_file??front.key_file):undefined;
  const voice=voiceSettingsFromActual(running.config,{frontend,call:frontend,...(tts?{tts}:{})});
  const resources=runtimeModelResources(running,wake,frontend);
  const additions={providers:[...voice.providers,...resources.providers],roles:[...voice.roles,...resources.roles]};
  // The additions are what N15 runs now. A record of one that only N16 holds is the owner's N16 choice: the running value
  // replaces it and the change is listed, but only while N15 still runs what the first adoption captured. Any other
  // difference (one the N15 base holds, or running values that moved since) has no owner write behind it: refused.
  const base=splitRevision(saved).base.snapshot,first=completed&&authority.readRevision(completed.desired).snapshot,drift:string[]=[];
  type Item=Record<string,unknown>;
  const differing=(before:Item,after:Item,ignore:string[]=[])=>[...new Set([...Object.keys(before),...Object.keys(after)])]
    .filter(key=>!ignore.includes(key)&&canonical(before[key]??null)!==canonical(after[key]??null));
  for(const [kind,values] of [['providers',additions.providers],['roles',additions.roles]] as const)for(const value of values){
    const same=(item:ModelProvider|ModelRole)=>item.id===value.id&&(kind==='providers'||(item as ModelRole).profile===(value as ModelRole).profile);
    const find=(snapshot?:{providers:ModelProvider[];roles:ModelRole[]})=>(snapshot?.[kind] as Array<ModelProvider|ModelRole>|undefined)?.find(same);
    const prior=find(saved.snapshot);
    if(!prior||canonical(prior)===canonical(value))continue;
    const before=prior as unknown as Item,after=value as unknown as Item,name=kind==='roles'?`${(value as ModelRole).profile}/${value.id}`:value.id;
    // The bundled wake models come from the candidate, not from N15; a key ref follows the key, which an N16 rotation may have changed.
    const bundled=value.id==='candidate-client-wake'||(kind==='roles'&&value.id in wake),baseline=find(first) as Item|undefined;
    const moved=find(base)?differing(before,after):bundled?[]:baseline?differing(baseline,after,['credential_ref']):differing(before,after);
    if(moved.length){drift.push(...moved.map(field=>`${name}/${field}`));continue;}
    const fields=differing(before,after),pick=(item:Item)=>Object.fromEntries(fields.map(key=>[key,item[key]??null]));
    differences.push({[kind==='roles'?'role':'provider']:name,change:'replaced',saved:pick(before),running:pick(after)});
  }
  if(drift.length)throw Object.assign(Error('MODEL_SETTINGS_ACTUAL_SELECTION_CONFLICT'),{paths:drift});
  const selected=[...new Map(providers.filter(provider=>roles.some(role=>role.provider_ref===provider.id)).map(provider=>[provider.id,provider])).values()];
  const used=new Set([...selected,...additions.providers].map(provider=>provider.credential_ref));
  let expected=state.desired;
  const commit=(draft:ReturnType<ModelSettingsAuthority['draft']>,nonce=`${approval.id}-${expected}`)=>{
    authority.commitDraft(actor,draft.draft_id,nonce);expected++;
  };
  // Keys, executor routes, resources and the completion receipt commit as one unit. An interruption leaves the
  // source revision untouched, so a rerun starts over; after the receipt exists, reruns report already_adopted.
  try{
    inTransaction(authority.db,()=>{
      for(const [ref,key] of keys)if(used.has(ref))commit(authority.keyDraft(actor,{expected_revision:expected,credential_ref:ref,key}));
      commit(authority.executorSettingsDraft(actor,expected,{providers:selected,roles}));
      const approvedProvider=!changed.length&&affinity&&thoroughProvider.session_affinity===undefined?
        [{...thoroughProvider,session_affinity:affinity}]:[];
      commit(authority.draft(actor,{expected_revision:expected,...additions,providers:[...additions.providers,...approvedProvider],
        change_summary:'采用已核实的运行模型和安装资源'}),
        completed?`${adoptionNonce}-${state.desired}`:adoptionNonce);
    });
  }finally{keys.clear();}
  authority.checkpointPendingKeys();
  return summary(expected,[...roles,...additions.roles],{approval:changed.length?null:approval.id,differences,
    client_wake:Object.fromEntries(Object.entries(wake).map(([role,manifest])=>[role,{model_id:manifest.id,manifest_sha256:manifest.sha256}]))});
}
