import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {check} from './contracts.ts';
import {loadLocalModelCatalog} from './model-settings-local-catalog.ts';
import {ModelSettingsAuthority} from './model-settings.ts';
import {createPlatformModelTasks} from './model-settings-tasks.ts';
import {ModelUsage} from './model-usage.ts';
import {projectModelSettings,writeModelSettingsProjection} from './model-settings-projection.ts';
import type {PersonalAIOSRuntime} from './runtime.ts';

export interface ModelSettingsConfiguration {
  environment_id:string;master_key_file:string;service_key_file:string;projection_dir:string;import_file?:string;
  local_catalog_file?:string;build_activation_url?:string;
}
function validateBuildActivationUrl(value:string):string{
  let url:URL;
  try{url=new URL(value);}catch{check(false,'MODEL_SETTINGS_BUILD_TARGET_INVALID');}
  const port=Number(url.port);
  check(url.protocol==='http:'&&url.hostname==='127.0.0.1'&&Number.isInteger(port)&&port>=1&&port<=65535
    &&!url.username&&!url.password&&(url.pathname===''||url.pathname==='/')&&!url.search&&!url.hash
    &&value.replace(/\/$/u,'')===`http://127.0.0.1:${port}`,'MODEL_SETTINGS_BUILD_TARGET_INVALID');
  return `http://127.0.0.1:${port}`;
}
async function activateNative(url:string,token:string,body:object):Promise<{status:number;body:{status:string;revision:number}}> {
  const response=await fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
    body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
  return {status:response.status,body:await response.json() as {status:string;revision:number}};
}
/** Composition of the existing integration process, native runtime and owner data volume. */
export function openModelSettingsResources(directory:string,config:ModelSettingsConfiguration,nativeUrl:string,serviceToken:string,
  taskOptions?:{maxBytes?:number;timeoutMs?:number}){
  const buildTarget=config.build_activation_url?validateBuildActivationUrl(config.build_activation_url):undefined;
  let usage:ModelUsage|undefined;
  const profileFor=(group:'brain'|'build')=>group==='brain'?'owner':'workshop';
  const authority=ModelSettingsAuthority.open(join(directory,'model-settings'),{
    environment_id:config.environment_id,master_key_file:config.master_key_file,projection_dir:config.projection_dir,
    ...(config.local_catalog_file?{local_catalog:()=>loadLocalModelCatalog(config.local_catalog_file!)}:{}),
    probeUsage:()=>{check(usage,'MODEL_SETTINGS_USAGE_UNAVAILABLE',503);return usage;},
    onEffective:(group,revision,owner)=>writeModelSettingsProjection(owner,config.projection_dir,profileFor(group),revision,group,true),
    onAction:draft=>{
      if(draft.action!=='pause'&&draft.action!=='resume')return;
      check(usage,'MODEL_SETTINGS_USAGE_UNAVAILABLE',503);
      if(draft.action==='resume'){usage.resume(config.environment_id,draft.principal_id);return;}
      usage.setPausePolicy(config.environment_id,draft.principal_id,draft.payload.pause_on_limit===true,draft.payload.owner_reserve_cny as number|undefined);
    },
    activate:async(group,revision,owner)=>{
      const profile=profileFor(group),projection=projectModelSettings(owner,profile,revision,group);
      check(projection.configured||(projection.config.model as {enabled?:boolean}).enabled===false,
        'MODEL_SETTINGS_KEY_REENTRY_REQUIRED',409);
      writeModelSettingsProjection(owner,config.projection_dir,profile,revision,group,false);
      const nativeBase=nativeUrl.replace(/\/$/u,'');
      const targets=group==='build'&&buildTarget&&buildTarget!==nativeBase?[nativeBase,buildTarget]:[nativeBase];
      for(const base of targets){
        const response=await activateNative(base+'/api/model-settings/activate',serviceToken,{revision,projections:[projection]});
        if(response.status===409)throw Object.assign(Error('MODEL_SETTINGS_BUSY'),{code:'MODEL_SETTINGS_BUSY'});
        check(response.status>=200&&response.status<300,'MODEL_SETTINGS_ACTIVATION_FAILED',502);
        const receipt=response.body;
        check(receipt.status==='effective'&&receipt.revision===revision,'MODEL_SETTINGS_ACTIVATION_FAILED',502);
      }
    },
  });
  try{
    if(!authority.read().desired&&config.import_file)authority.bootstrap(JSON.parse(readFileSync(config.import_file,'utf8')));
    const state=authority.read();
    for(const group of ['brain','build'] as const){
      if(state.groups[group].error==='MODEL_SETTINGS_QUARANTINED')continue;
      writeModelSettingsProjection(authority,config.projection_dir,profileFor(group),state.groups[group].effective,group,true);
    }
    let attachedRuntime:PersonalAIOSRuntime|undefined;
    const tasks=createPlatformModelTasks({authority,recordAttempt:async body=>{
      if(attachedRuntime)await attachedRuntime.recordModelWireAttempt(body);
    },...taskOptions});
    return {authority,tasks,attach(runtime:PersonalAIOSRuntime){
      attachedRuntime=runtime;
      runtime.installModelSettings(authority);
      usage=new ModelUsage(authority.db,{time_zone:runtime.time_zone,notify:notice=>runtime.modelUsageNotice(notice),resumeWork:()=>queueMicrotask(()=>runtime.resumeModelUsageWork())});
      runtime.installModelUsage(usage,config.environment_id);
    },close:async()=>{await authority.stopLocalActivations();authority.close();}};
  }catch(error){authority.close();throw error;}
}
