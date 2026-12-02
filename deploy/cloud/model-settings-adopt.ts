#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {check,canonical} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/contracts.ts';
import {ModelSettingsAuthority} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-authority-entry.ts';
import {loadModelSettingsImport} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-import-entry.ts';

/** Explicit offline adoption of saved non-LLM routes. This command never reads legacy provider key files. */
async function main(){
  const {values}=parseArgs({options:{directory:{type:'string'},master:{type:'string'},environment:{type:'string'},
    'expected-revision':{type:'string'},'principal-id':{type:'string'},device:{type:'string'},
    'adopt-file':{type:'string'},'keys-stdin':{type:'boolean'},'vidu-journal':{type:'string'},'vidu-revision':{type:'string'},apply:{type:'boolean'}}});
  for(const field of ['directory','master','environment','expected-revision','principal-id','device'] as const)
    check(values[field],'MODEL_SETTINGS_CLI_ARGUMENT_REQUIRED');
  check(/^deployment-[a-z0-9-]{1,48}$/u.test(values.device!)&&!!(values['adopt-file']||values['vidu-journal']),
    'MODEL_SETTINGS_CLI_ARGUMENT_REQUIRED');
  const expected=Number(values['expected-revision']);
  check(Number.isSafeInteger(expected)&&expected>0,'MODEL_SETTINGS_CLI_REVISION_INVALID');
  check(existsSync(join(values.directory!,'model-settings.sqlite3')),'MODEL_SETTINGS_CLI_AUTHORITY_REQUIRED');
  const authority=ModelSettingsAuthority.open(values.directory!,{environment_id:values.environment!,master_key_file:values.master!});
  let journal:ReturnType<typeof import('../../01-product-half-finished/backend/phase0/gateway/src/vidu-live-journal.ts').createViduLiveJournal>|undefined;
  try{
    check(authority.read().desired===expected,'MODEL_SETTINGS_REVISION_CONFLICT',409);
    const saved=authority.readRevision(expected).snapshot;
    const addition=values['adopt-file']?loadModelSettingsImport(values['adopt-file']):{providers:[],roles:[]};
    check(addition.roles.every(role=>role.profile==='owner'&&['visual.embedding','video.generate','visual.windows','client.apple.wakeword','client.glasses.wakeword'].includes(role.id)||
      role.profile==='executor'&&['executor.ocr.det','executor.ocr.cls','executor.ocr.rec'].includes(role.id))&&
      addition.providers.every(provider=>addition.roles.some(role=>role.provider_ref===provider.id)),
      'MODEL_SETTINGS_ADOPTION_SCOPE_INVALID');
    for(const role of addition.roles){const prior=saved.roles.find(value=>value.profile===role.profile&&value.id===role.id);
      check(!prior||canonical(prior)===canonical(role),'MODEL_SETTINGS_ADOPTION_CONFLICT',409);}
    for(const provider of addition.providers){const prior=saved.providers.find(value=>value.id===provider.id);
      check(!prior||canonical(prior)===canonical(provider),'MODEL_SETTINGS_ADOPTION_CONFLICT',409);}
    const actor={principal_id:values['principal-id']!,device_id:values.device!};
    if(values.apply){
      const keys=values['keys-stdin']?JSON.parse(readFileSync(0,'utf8')) as Record<string,string>:{};
      for(const [credential_ref,key] of Object.entries(keys)){
        check(addition.providers.some(provider=>provider.credential_ref===credential_ref),'MODEL_SETTINGS_CREDENTIAL_UNKNOWN');
        const draft=authority.keyDraft(actor,{expected_revision:authority.read().desired,credential_ref,key});
        authority.commitDraft(actor,draft.draft_id,`${values.device}-key-${authority.read().desired}`);
      }
      if(addition.roles.some(role=>!saved.roles.some(prior=>prior.profile===role.profile&&prior.id===role.id))){
        const draft=authority.draft(actor,{expected_revision:authority.read().desired,...addition,change_summary:'将已保存的模型角色接入统一设置'});
        authority.commitDraft(actor,draft.draft_id,`${values.device}-adopt-${authority.read().desired}`);
      }
    }
    let legacy_sessions:number|undefined;
    if(values['vidu-journal']){
      const revision=Number(values['vidu-revision']);
      check(Number.isSafeInteger(revision)&&revision>0&&existsSync(values['vidu-journal']),'MODEL_SETTINGS_CLI_REVISION_INVALID');
      const route=authority.resolve(authority.environment_id,'owner','video.generate',revision);
      check(route.provider?.wire_protocol==='vidu_component'&&route.credential_handle,'MODEL_SETTINGS_VIDEO_ROUTE_UNSUPPORTED');
      const key=()=>authority.credential({environment_id:authority.environment_id,profile:'owner',revision,handle:route.credential_handle!});
      key(); // Prove the explicitly selected historical credential exists before changing the journal.
      const {createViduLiveJournal}=await import('../../01-product-half-finished/backend/phase0/gateway/src/vidu-live-journal.ts');
      journal=createViduLiveJournal(values['vidu-journal'],{retain:(id,revision)=>authority.retainVideoRoute(id,revision),
        release:id=>authority.releaseVideoRoute(id),key});
      legacy_sessions=journal.legacySize;
      if(values.apply)journal.adoptLegacy(revision,route.provider.base_url);
    }
    console.log(JSON.stringify({applied:values.apply===true,desired:authority.read().desired,groups:authority.read().groups,addition,
      ...(legacy_sessions===undefined?{}:{legacy_sessions})}));
  }finally{await journal?.stop();authority.close();}
}
try{await main();}catch(error){
  const message=error instanceof Error?error.message:'';
  console.error(/^(?:MODEL|VIDU)_[A-Z_]+$/u.test(message)?message:'MODEL_SETTINGS_ADOPTION_FAILED');process.exitCode=1;
}
