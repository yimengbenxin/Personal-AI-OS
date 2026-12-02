import {check} from './contracts.ts';
import type {ModelUsage} from './model-usage.ts';
import type {RegisteredDevice} from './source-authority.ts';
import type {ModelSettingsAuthority} from './model-settings.ts';
import {modelSettingsPageLimit,selectedCallRole} from './model-settings-contract.ts';
export type ModelSettingsUsageSummary=ReturnType<ModelUsage['summary']>;
export interface ModelSettingsPageRequest {revision?:number;offset?:number;draft_id?:string}
const integrityView=(value:ReturnType<ModelSettingsAuthority['read']>['integrity'])=>value?
  {...value,object_count:value.objects.length,objects:value.objects.slice(0,8)}:undefined;
function effectiveCall(authority:ModelSettingsAuthority) {
  const revision=authority.read().groups.brain?.effective;if(!revision)return;
  const snapshot=authority.readRevision(revision).snapshot,role=selectedCallRole(snapshot);
  if(!role)return;
  const provider=snapshot.providers.find(value=>value.id===role.provider_ref)!;
  return {provider_ref:provider.id,provider_name:provider.display_name,model_id:role.model_id!,voice:role.parameters.voice!};
}
export function modelSettingsState(authority:ModelSettingsAuthority,source?:RegisteredDevice) {
  const {environment_id,desired,groups,local_models,roles,integrity}=authority.read();
  const clients=roles.filter(role=>role.activation_boundary==='client_restart'&&
    (source?.device_type!=='glasses'||role.id==='client.glasses.wakeword'));
  const notices=source?.device_type==='glasses'?[]:authority.notices(desired);
  const call=source?.device_type==='glasses'?undefined:effectiveCall(authority);
  return {environment_id,desired,groups:source?.device_type==='glasses'?{}:groups,...(call?{call}:{}),...(notices.length?{notices}:{}),
    ...(integrity&&source?.device_type!=='glasses'?{integrity:integrityView(integrity)}:{}),
    ...(local_models&&source?.device_type!=='glasses'?{local_models}:{}),
    ...(clients.length?{client_models:{semantics:'committed_startup_snapshot' as const,revision:desired,
      roles:clients.map(role=>({role:role.id,model_id:role.model_id??null,enabled:role.disabled!==true}))}}:{})};
}
/** Pages one immutable revision or frozen draft; no key ciphertext enters the view. */
export function modelSettingsPage(authority:ModelSettingsAuthority,source:Pick<RegisteredDevice,'principal_id'|'device_id'>|undefined,request:ModelSettingsPageRequest={},usage:ModelSettingsUsageSummary|null=null) {
  check(!(request.revision!==undefined&&request.draft_id!==undefined),'MODEL_SETTINGS_PAGE_INVALID');
  const current=authority.read();
  const draft=request.draft_id?authority.getDraft(source!,request.draft_id):undefined;
  const value=draft??authority.readRevision(request.revision??current.desired);
  const currentVersions=authority.readRevision(current.desired).versions;
  const credentials=Object.entries(value.versions).map(([credential_ref,version])=>({credential_ref,version,
    ...(currentVersions[credential_ref]===version?current.credentials[credential_ref]:
      {configured:false,last4:null,updated_at:null,test_status:'key_reentry_required'})}));
  const localKinds=new Set(current.local_models?.map(model=>String(model.kind))??[]);
  const aliases:Record<string,string>={'local.speaker':'voiceprint','local.kws':'wakeword','local.faces':'face'};
  const roles=value.snapshot.roles.filter(role=>role.profile!=='local'||!localKinds.has(aliases[role.id]??role.id.slice(6)));
  const rows=[...value.snapshot.providers.map(value=>({kind:'provider' as const,value})),
    ...roles.map(value=>({kind:'role' as const,value})),...credentials.map(value=>({kind:'credential' as const,value}))];
  const offset=request.offset??0;check(Number.isSafeInteger(offset)&&offset>=0&&offset<=rows.length,'MODEL_SETTINGS_PAGE_INVALID');
  const call=effectiveCall(authority);
  const result={environment_id:current.environment_id,revision:value.revision,desired:current.desired,groups:current.groups,usage,...(call?{call}:{}),
    ...(current.integrity?{integrity:integrityView(current.integrity)}:{}),...(current.local_models?{local_models:current.local_models}:{}),
    ...(draft?{draft:{draft_id:draft.draft_id,action:draft.action,
      payload:Object.fromEntries(Object.entries(draft.payload).filter(([field])=>!['provider','providers','roles','change_summary','local_entry','local_pin','local_catalog_id'].includes(field)))}}:{}),
    items:[] as typeof rows,next_offset:null as number|null};
  for(let index=offset;index<rows.length&&result.items.length<8;index++){
    const next={...result,items:[...result.items,rows[index]!],next_offset:index+1<rows.length?index+1:null};
    if(Buffer.byteLength(JSON.stringify(next))>modelSettingsPageLimit){check(result.items.length>0,'MODEL_SETTINGS_ROW_TOO_LARGE',413);break;}
    result.items=next.items;result.next_offset=next.next_offset;
  }
  return result;
}
