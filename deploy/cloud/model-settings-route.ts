#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {check} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/contracts.ts';
import {immutableReadOnly,validateModelSnapshot,type ModelRole,type SettingsDraftRequest} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-contract.ts';
import {ModelSettingsAuthority} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/model-settings.ts';

/** Offline deployment change of one role's primary route, or an undo to an earlier revision. It stages a revision
 *  through the same draft/commit CAS as an owner settings change; the running service owns activation/ACK. */
function main(){
  const {values}=parseArgs({options:{directory:{type:'string'},master:{type:'string'},environment:{type:'string'},
    'expected-revision':{type:'string'},'principal-id':{type:'string'},device:{type:'string'},
    role:{type:'string'},provider:{type:'string'},model:{type:'string'},undo:{type:'string'},apply:{type:'boolean'}}});
  for(const key of ['directory','master','environment','expected-revision','principal-id','device'] as const)
    check(values[key],'MODEL_SETTINGS_CLI_ARGUMENT_REQUIRED');
  const route=!!(values.role&&values.provider&&values.model);
  check(route!==!!values.undo&&(route||!values.role&&!values.provider&&!values.model),'MODEL_SETTINGS_CLI_ARGUMENT_REQUIRED');
  check(/^deployment-[a-z0-9-]{1,48}$/u.test(values.device!),'MODEL_SETTINGS_CLI_ARGUMENT_REQUIRED');
  const expected_revision=Number(values['expected-revision']);
  check(Number.isSafeInteger(expected_revision)&&expected_revision>0,'MODEL_SETTINGS_CLI_REVISION_INVALID');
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
try{main();}catch(error){
  const message=error instanceof Error?error.message:'';
  console.error(/^MODEL_[A-Z_]+$/u.test(message)?message:'MODEL_SETTINGS_ROUTE_MIGRATION_FAILED');
  process.exitCode=1;
}
