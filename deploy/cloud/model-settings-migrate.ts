#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {DatabaseSync,backup} from 'node:sqlite';
import {cpSync,existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {check,sha256} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/contracts.ts';
import {loadHostConfiguration} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/host-configuration.ts';
import {ModelSettingsAuthority} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-authority-entry.ts';
import {migrateRunningModelSettings,type RunningModelSettings,type MigrationApproval} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-migration-entry.ts';
import {quarantineGate} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-authority-entry.ts';
import {legacyConsumerDifferences,type LegacyConsumers} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-migration-entry.ts';
import type {BundledWake} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-migration-entry.ts';
import {writeModelSettingsProjection,verifyModelSettingsRollback,type RollbackRelease} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-authority-entry.ts';

const wakeManifests={'client.apple.wakeword':'apple/current-mac-source-20260930/clients/phase0/apple-native/VoiceWake/Sources/VoiceWake/Resources/kws/manifest.json',
  'client.glasses.wakeword':'glasses-android/app/src/main/assets/kws/manifest.json'};
/** This candidate's own client bundles: N16 clients are built from this source and check the same manifest at runtime. */
function bundledWakeManifests():BundledWake {
  return Object.fromEntries(Object.entries(wakeManifests).map(([role,path])=>{
    const bytes=readFileSync(new URL(path,new URL('../../01-product-half-finished/',import.meta.url)),'utf8');
    const manifest=JSON.parse(bytes) as {id:string;protocol:string;files:string[]};
    check(typeof manifest.id==='string'&&manifest.id.length>0&&manifest.protocol==='sherpa_zipformer_kws_v1'&&
      Array.isArray(manifest.files)&&manifest.files.length===5&&new Set(manifest.files).size===5,'MODEL_SETTINGS_CLIENT_MANIFEST_INVALID',409);
    return [role,{id:manifest.id,sha256:sha256(bytes)}];
  })) as BundledWake;
}
async function main(){
  const {values}=parseArgs({options:{config:{type:'string'},'input-stdin':{type:'boolean'},'legacy-root':{type:'string'},
    apply:{type:'boolean'},stopped:{type:'boolean'},'verify-only':{type:'boolean'},'source-commit':{type:'string'},'consumers-stdin':{type:'boolean'}}});
  check(values.config&&(values['input-stdin']||values['verify-only'])&&values['legacy-root'],'MODEL_SETTINGS_CLI_ARGUMENT_REQUIRED');
  check(!values.apply||values.stopped,'MODEL_SETTINGS_MIGRATION_WRITERS_MUST_BE_STOPPED',409);
  const input=values['verify-only']?undefined:JSON.parse(readFileSync(0,'utf8')) as RunningModelSettings;
  // Rollback: what the target release's consumers use, captured from them while they ran before this release.
  const consumers=values['consumers-stdin']?JSON.parse(readFileSync(0,'utf8')) as LegacyConsumers:undefined;
  // Client wake identities come from this candidate's own bundled manifests, bound to its source commit.
  const wake=bundledWakeManifests(),source_commit=values['source-commit']??null;
  const config=await loadHostConfiguration(values.config) as {storage_root:string;visual?:unknown;model_settings:{environment_id:string;master_key_file:string;projection_dir:string}};
  check(config.model_settings&&config.storage_root,'MODEL_SETTINGS_MIGRATION_AUTHORITY_REQUIRED');
  const settings=config.model_settings,directory=join(config.storage_root,'model-settings');
  const approval=JSON.parse(readFileSync(new URL('./model-settings-n16-approval.json',import.meta.url),'utf8')) as MigrationApproval;
  // The rollback target's own authority and writer read the database exactly as that release will.
  const source=(name:string)=>pathToFileURL(join(values['legacy-root']!,'01-product-half-finished/backend/services/personal-aios-integration/src',name)).href;
  const legacy={...await import(source('model-settings-projection.ts')),...await import(source('model-settings.ts'))} as RollbackRelease;
  const actor={principal_id:'owner',device_id:'deployment-n16-model-migration'};
  const options={environment_id:settings.environment_id,master_key_file:settings.master_key_file,activate:async()=>{}};
  const temporary=mkdtempSync(join(tmpdir(),'paios-model-migrate-'));
  let database:DatabaseSync|undefined,preview:ModelSettingsAuthority|undefined,formal:ModelSettingsAuthority|undefined;
  try{
    database=new DatabaseSync(join(directory,'model-settings.sqlite3'),{readOnly:true});
    await backup(database,join(temporary,'model-settings.sqlite3'));database.close();database=undefined;
    // Stored-integrity runs on copies of the real database and projections; only the formal open below quarantines.
    const live=join(temporary,'live-projections');
    if(existsSync(settings.projection_dir))cpSync(settings.projection_dir,live,{recursive:true});
    const copy=new DatabaseSync(join(temporary,'model-settings.sqlite3'));
    try{copy.prepare("UPDATE meta SET value=? WHERE key='model_projection_directory'").run(live);}finally{copy.close();}
    preview=ModelSettingsAuthority.open(temporary,{...options,projection_dir:live});
    if(values['verify-only']){
      // Rollback restores service: quarantined objects are reported, never a reason to stay down.
      const copy={directory:temporary,environment_id:settings.environment_id,master_key_file:settings.master_key_file};
      console.log(JSON.stringify({...verifyModelSettingsRollback(preview,settings.projection_dir,legacy,copy),
        differences:consumers?legacyConsumerDifferences(preview,consumers):[],integrity:preview.read().integrity?.objects??[]}));
      return;
    }
    const integrity=quarantineGate(preview.read());
    const result=await migrateRunningModelSettings(preview,input!,wake,approval,actor);
    for(const group of ['brain','build'] as const){
      const state=await preview.activateIdle(group,true);
      check(state.status==='effective','MODEL_SETTINGS_MIGRATION_ACTIVATION_FAILED',409);
    }
    // The startup owner of the embedding index checks an existing legacy index against the adopted route.
    if(config.visual)preview.registerRemoteEmbeddingBaseline();
    const state=preview.read(),projections=join(temporary,'projections');
    const revisions=new Set([state.desired,...Object.values(state.groups).flatMap(group=>[group.desired,group.effective])]);
    for(const revision of revisions)for(const group of ['brain','build'] as const)
      writeModelSettingsProjection(preview,projections,input!.projections[group].profile,revision,group,false);
    const rollback={...verifyModelSettingsRollback(preview,settings.projection_dir,legacy,
      {directory:temporary,environment_id:settings.environment_id,master_key_file:settings.master_key_file},input!.projections.build.profile),
      // Saved choices versus the running pre-N16 consumers: the rollback list, and on re-upgrade saved versus effective.
      differences:input!.phone?legacyConsumerDifferences(preview,input as LegacyConsumers):[]};
    if(!values.apply){console.log(JSON.stringify({applied:false,...result,source_commit,rollback,integrity}));return;}
    // A cold release is the only caller allowed to ACK without a live native actuator.
    formal=ModelSettingsAuthority.open(directory,{...options,projection_dir:settings.projection_dir});
    quarantineGate(formal.read());
    const applied=await migrateRunningModelSettings(formal,input!,wake,approval,actor);
    for(const group of ['brain','build'] as const){
      const state=await formal.activateIdle(group,true);
      check(state.status==='effective','MODEL_SETTINGS_MIGRATION_ACTIVATION_FAILED',409);
      writeModelSettingsProjection(formal,settings.projection_dir,input!.projections[group].profile,state.effective,group,true);
    }
    console.log(JSON.stringify({applied:true,...applied,source_commit,rollback_verified:true,rollback_differences:rollback.differences,
      integrity:formal.read().integrity?.objects??[]}));
  }finally{
    try{formal?.close();preview?.close();database?.close();}finally{rmSync(temporary,{recursive:true,force:true});}
  }
}
try{await main();}catch(error){
  const failure=error as {code?:string;message?:string;paths?:string[];objects?:Array<Record<string,unknown>>};
  // Safe object diff only: identity, static code and contract path, never stored values.
  if(failure.objects)failure.paths=failure.objects.map(item=>`${item.kind}:${item.object_id}:${item.code}:${item.paths}`);
  const code=failure.code??failure.message??'';
  console.error(JSON.stringify({error:/^MODEL_[A-Z_]+$/u.test(code)?code:'MODEL_SETTINGS_MIGRATION_FAILED',
    ...(Array.isArray(failure.paths)?{paths:failure.paths}:{}),...(failure.objects?{objects:failure.objects}:{})}));
  process.exitCode=1;
}
