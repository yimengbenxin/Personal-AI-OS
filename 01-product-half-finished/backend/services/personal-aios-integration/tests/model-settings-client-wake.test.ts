import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {ModelSettingsControl} from '../src/model-settings-control.ts';
import {modelSettingsState} from '../src/model-settings-view.ts';
import {spawnSync} from 'node:child_process';

test('client wake startup snapshots are committed authority roles and never server runtime ACKs',t=>{
  const directory=mkdtempSync(join(tmpdir(),'client-wake-')),authority=ModelSettingsAuthority.open(directory,{environment_id:'fixture',master_key:Buffer.alloc(32,7)});
  t.after(()=>{authority.close();rmSync(directory,{recursive:true,force:true});});
  const provider={id:'local',display_name:'Installed bundle',wire_protocol:'local_onnx' as const,base_url:'',credential_ref:null};
  const role={id:'client.apple.wakeword',profile:'owner',provider_ref:'local',model_id:'zipformer-epoch12-v1',parameters:{},ordered_fallbacks:[],activation_boundary:'client_restart' as const};
  authority.bootstrap({providers:[provider],roles:[role]});
  assert.throws(()=>authority.draft({principal_id:'owner',device_id:'phone'},
    {expected_revision:1,roles:[{...role,activation_boundary:'brain_idle'}]}),/MODEL_SETTINGS_CLIENT_ROLE_INVALID/);
  const before=authority.read().groups,actor={principal_id:'owner',device_id:'phone'};
  const draft=authority.draft(actor,{expected_revision:1,roles:[{...role,model_id:'not-installed'}]});
  assert.equal(modelSettingsState(authority).client_models!.roles[0]!.model_id,'zipformer-epoch12-v1');
  authority.commitDraft(actor,draft.draft_id,'approve');
  const state=modelSettingsState(authority);
  assert.deepEqual(state.groups,before);
  assert.equal(state.client_models!.semantics,'committed_startup_snapshot');
  assert.equal(state.client_models!.revision,2);
  assert.equal(state.client_models!.roles[0]!.model_id,'not-installed');
  assert.equal('effective' in state.client_models!,false);
});

test('paired glasses can watch its client snapshot but cannot read settings or mutate them',async()=>{
  const source={principal_id:'owner',device_id:'glasses',device_type:'glasses' as const};
  const authority={read:()=>({environment_id:'fixture',desired:1,groups:{},roles:[],credentials:{}})};
  const control=new ModelSettingsControl({authority:authority as never,keys:{} as never,revalidate:async()=>source as never,devices:async()=>[]});
  const state=await control.dispatch(source as never,{operation:'model_settings_watch'});
  assert.deepEqual(state,{environment_id:'fixture',desired:1,groups:{}});
  await assert.rejects(control.dispatch(source as never,{operation:'model_settings_read'}),/MODEL_SETTINGS_TERMINAL_NOT_ALLOWED/);
  await assert.rejects(control.dispatch(source as never,{operation:'model_settings_draft',request:{}}),/MODEL_SETTINGS_TERMINAL_NOT_ALLOWED/);
});

test('explicit old-database adoption preserves saved settings and imports the existing packaged wake identity',()=>{
  const root=mkdtempSync(join(tmpdir(),'client-wake-adopt-')),directory=join(root,'authority'),master=join(root,'master.key');
  writeFileSync(master,Buffer.alloc(32,7),{mode:0o600});
  const options={environment_id:'fixture',master_key_file:master};
  let authority=ModelSettingsAuthority.open(directory,options);
  try {
    const original={id:'saved',profile:'owner',provider_ref:'local',model_id:'saved-original',parameters:{},ordered_fallbacks:[],activation_boundary:'read_only' as const};
    authority.bootstrap({providers:[{id:'local',display_name:'Original',wire_protocol:'local_onnx',base_url:'',credential_ref:null}],roles:[original]});
    const groups=authority.read().groups;authority.close();
    const cli=new URL('../../../../../deploy/cloud/model-settings-adopt.ts',import.meta.url);
    const input=new URL('../../../../../deploy/cloud/model-settings-client-wake-adopt.example.json',import.meta.url);
    const run=(apply=false)=>spawnSync(process.execPath,[cli.pathname,'--directory',directory,'--master',master,'--environment','fixture',
      '--expected-revision','1','--principal-id','owner','--device','deployment-client-wake','--adopt-file',input.pathname,...(apply?['--apply']:[])],{encoding:'utf8'});
    const preview=run();assert.equal(preview.status,0,preview.stderr);assert.equal(JSON.parse(preview.stdout).desired,1);
    const applied=run(true);assert.equal(applied.status,0,applied.stderr);
    authority=ModelSettingsAuthority.open(directory,options);
    assert.deepEqual(authority.read().groups,groups);
    assert.deepEqual(authority.readRevision(2).snapshot.roles.find(role=>role.id==='saved'),original);
    const manifest=JSON.parse(readFileSync(new URL('../../../../apple/current-mac-source-20260930/clients/phase0/apple-native/VoiceWake/Sources/VoiceWake/Resources/kws/manifest.json',import.meta.url),'utf8'));
    for(const role of modelSettingsState(authority).client_models!.roles)assert.equal(role.model_id,manifest.id);
  }finally{authority.close();rmSync(root,{recursive:true,force:true});}
});
