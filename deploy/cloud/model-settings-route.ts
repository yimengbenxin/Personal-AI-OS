#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {closeSync,cpSync,existsSync,mkdtempSync,openSync,rmSync} from 'node:fs';
import {DatabaseSync,backup} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {check} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/contracts.ts';
import {immutableReadOnly,validateModelSnapshot,type ModelRole,type SettingsDraftRequest} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-contract-entry.ts';
import {ModelSettingsAuthority} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-authority-entry.ts';
import {loadHostConfiguration} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/host-configuration.ts';
import {acquireProcessLock} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/process-lock.ts';
import {quarantineGate} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-authority-entry.ts';

/** Offline deployment change of a role's primary route or provider session header, or an undo. It stages a revision
 *  through the same draft/commit CAS as an owner settings change; the running service owns activation/ACK. */
async function main(){
  const {values}=parseArgs({options:{directory:{type:'string'},master:{type:'string'},environment:{type:'string'},
    'expected-revision':{type:'string'},'principal-id':{type:'string'},device:{type:'string'},
    role:{type:'string'},provider:{type:'string'},model:{type:'string'},undo:{type:'string'},apply:{type:'boolean'},
    config:{type:'string'},'session-affinity':{type:'string'}}});
  for(const key of ['expected-revision','principal-id','device'] as const)
    check(values[key],'MODEL_SETTINGS_CLI_ARGUMENT_REQUIRED');
  check(/^deployment-[a-z0-9-]{1,48}$/u.test(values.device!),'MODEL_SETTINGS_CLI_ARGUMENT_REQUIRED');
  const expected_revision=Number(values['expected-revision']);
  check(Number.isSafeInteger(expected_revision)&&expected_revision>0,'MODEL_SETTINGS_CLI_REVISION_INVALID');
  if(values.config||values['session-affinity']){
    check(values.config&&values.provider&&values['session-affinity']&&!values.role&&!values.model&&!values.undo&&
      !values.directory&&!values.master&&!values.environment,'MODEL_SETTINGS_CLI_ARGUMENT_REQUIRED');
    const config=await loadHostConfiguration(values.config) as {storage_root:string;lock_file:string;
      model_settings:{environment_id:string;master_key_file:string;projection_dir:string}};
    check(config.storage_root&&config.lock_file&&config.model_settings,'MODEL_SETTINGS_CLI_AUTHORITY_REQUIRED');
    const directory=join(config.storage_root,'model-settings'),path=join(directory,'model-settings.sqlite3');
    check(existsSync(path),'MODEL_SETTINGS_CLI_AUTHORITY_REQUIRED');
    const release=values.apply?await acquireProcessLock(config.lock_file):undefined;
    const temporary=mkdtempSync(join(tmpdir(),'paios-model-route-'));
    let source:DatabaseSync|undefined,preview:ModelSettingsAuthority|undefined,authority:ModelSettingsAuthority|undefined;
    try{
      source=new DatabaseSync(path,{readOnly:true});
      check(Number(source.prepare('SELECT MAX(revision) revision FROM model_revisions').get()!.revision)===expected_revision,
        'MODEL_SETTINGS_REVISION_CONFLICT',409);
      await backup(source,join(temporary,'model-settings.sqlite3'));
      const projections=join(temporary,'projections');
      if(existsSync(config.model_settings.projection_dir))cpSync(config.model_settings.projection_dir,projections,{recursive:true});
      const copy=new DatabaseSync(join(temporary,'model-settings.sqlite3'));
      try{copy.prepare("UPDATE meta SET value=? WHERE key='model_projection_directory'").run(projections);}finally{copy.close();}
      const options={environment_id:config.model_settings.environment_id,master_key_file:config.model_settings.master_key_file};
      preview=ModelSettingsAuthority.open(temporary,{...options,projection_dir:projections});
      const state=preview.read();quarantineGate(state);
      check(state.desired===expected_revision,'MODEL_SETTINGS_REVISION_CONFLICT',409);
      check(Object.values(state.groups).every(group=>group.status==='effective'&&group.desired===group.effective),
        'MODEL_SETTINGS_BUSY',409);
      const current=preview.readRevision(expected_revision).snapshot;
      const before=current.providers.find(provider=>provider.id===values.provider);
      check(before&&before.session_affinity===undefined,'MODEL_SETTINGS_PROVIDER_UNAVAILABLE',409);
      const request:SettingsDraftRequest={expected_revision,providers:[{...before,session_affinity:values['session-affinity']}],
        change_summary:`${values.provider}: add session affinity`};
      const actor={principal_id:values['principal-id']!,device_id:values.device!};
      const staged=preview.draft(actor,request);
      preview.commitDraft(actor,staged.draft_id,`${values.device}-${expected_revision}`);
      const backupPath=join(directory,`model-settings-before-${values.device}-${expected_revision}.sqlite3`);
      if(values.apply){
        closeSync(openSync(backupPath,'wx',0o600));
        await backup(source,backupPath);
        source.close();source=undefined;
        const saved=new DatabaseSync(backupPath,{readOnly:true});
        try{check(Number(saved.prepare('SELECT MAX(revision) revision FROM model_revisions').get()!.revision)===expected_revision,
          'MODEL_SETTINGS_REVISION_CONFLICT',409);}finally{saved.close();}
        authority=ModelSettingsAuthority.open(directory,{...options,projection_dir:config.model_settings.projection_dir});
        quarantineGate(authority.read());
        const draft=authority.draft(actor,request);
        authority.commitDraft(actor,draft.draft_id,`${values.device}-${expected_revision}`);
      }
      console.log(JSON.stringify({applied:values.apply===true,expected_revision,desired:values.apply?authority!.read().desired:expected_revision,
        next_revision:expected_revision+1,provider:values.provider,session_affinity:values['session-affinity'],backup:backupPath,
        groups:values.apply?authority!.read().groups:state.groups}));
    }finally{
      authority?.close();preview?.close();source?.close();rmSync(temporary,{recursive:true,force:true});await release?.();
    }
    return;
  }
  for(const key of ['directory','master','environment'] as const)check(values[key],'MODEL_SETTINGS_CLI_ARGUMENT_REQUIRED');
  const route=!!(values.role&&values.provider&&values.model);
  check(route!==!!values.undo&&(route||!values.role&&!values.provider&&!values.model),'MODEL_SETTINGS_CLI_ARGUMENT_REQUIRED');
  check(existsSync(join(values.directory!,'model-settings.sqlite3')),'MODEL_SETTINGS_CLI_AUTHORITY_REQUIRED');
  const authority=ModelSettingsAuthority.open(values.directory!,{environment_id:values.environment!,master_key_file:values.master!});
  try{
    check(authority.read().desired===expected_revision,'MODEL_SETTINGS_REVISION_CONFLICT',409);
    const current=authority.readRevision(expected_revision);
    let request:SettingsDraftRequest,change:Record<string,unknown>;
    if(route){
      const [profile,id]=values.role!.split('/');
      const before=current.snapshot.roles.find(role=>role.profile===profile&&role.id===id);
      // Only a role's own primary route moves; inherited, disabled and read-only mirrors stay owner decisions.
      check(before&&!before.read_only&&!before.disabled&&!before.inherit_from,'MODEL_SETTINGS_ROLE_UNAVAILABLE',409);
      const after:ModelRole={...structuredClone(before),provider_ref:values.provider!,model_id:values.model!};
      const snapshot={providers:current.snapshot.providers,roles:current.snapshot.roles.map(role=>role===before?after:role)};
      validateModelSnapshot(snapshot);immutableReadOnly(current.snapshot,snapshot);
      request={expected_revision,roles:[after],change_summary:`${values.role}: ${before.provider_ref}/${before.model_id} → ${after.provider_ref}/${after.model_id}`};
      change={role:values.role,before,after};
    }else{
      const target=Number(values.undo);
      check(Number.isSafeInteger(target)&&target>0&&target<expected_revision,'MODEL_SETTINGS_CLI_REVISION_INVALID');
      authority.readRevision(target);
      request={action:'undo',expected_revision,revision:target,change_summary:`undo to revision ${target}`};
      change={undo_to:target};
    }
    if(values.apply){
      const actor={principal_id:values['principal-id']!,device_id:values.device!};
      const draft=authority.draft(actor,request);
      authority.commitDraft(actor,draft.draft_id,`${values.device}-${expected_revision}`);
    }
    const state=authority.read();
    console.log(JSON.stringify({environment_id:authority.environment_id,expected_revision,applied:values.apply===true,...change,
      desired:state.desired,groups:state.groups}));
  }finally{authority.close();}
}
try{await main();}catch(error){
  const message=error instanceof Error?error.message:'';
  console.error(/^(?:MODEL_[A-Z_]+|PERSONAL_AIOS_ALREADY_RUNNING)$/u.test(message)?message:'MODEL_SETTINGS_ROUTE_MIGRATION_FAILED');
  process.exitCode=1;
}
