import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import dns from 'node:dns/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadModelSettingsImport} from '../src/model-settings-import.ts';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {projectModelSettings,writeModelSettingsProjection} from '../src/model-settings-projection.ts';
import {requestVision} from '../src/model-settings-vision.ts';
import {modelDestinationTransport} from '../src/model-settings-destination.ts';
import {acquireProcessLock} from '../src/process-lock.ts';

const imported=()=>loadModelSettingsImport(new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url));
const role=(snapshot:ReturnType<typeof imported>,profile:string,id:string)=>snapshot.roles.find(value=>value.profile===profile&&value.id===id)!;

test('the owner and workshop vision imports use OpenCode Go and the approved Qwen backup',()=>{
  const snapshot=imported();
  for(const profile of ['owner','workshop']){
    const vision=role(snapshot,profile,'auxiliary.vision');
    assert.deepEqual([vision.provider_ref,vision.model_id],['opencode-paios','glm-5.3-flash']);
    assert.deepEqual(vision.ordered_fallbacks,[{provider_ref:'dashscope-paios',model_id:'qwen3-vl-plus',parameters:{max_output_tokens:8192}}]);
    assert.equal(snapshot.providers.find(value=>value.id===vision.provider_ref)!.base_url,'https://opencode.ai/zen/go/v1');
  }
});

test('deployment adds only the missing provider session header after a backup, and vision sends it',async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-affinity-')),directory=join(root,'model-settings'),master=join(root,'master.key'),
    lock=join(root,'owner.lock'),config=join(root,'config.json'),projections=join(root,'projections');
  writeFileSync(master,Buffer.alloc(32,7),{mode:0o600});
  writeFileSync(config,JSON.stringify({storage_root:root,lock_file:lock,model_settings:{environment_id:'test',master_key_file:master,
    projection_dir:projections}}));
  let authority=ModelSettingsAuthority.open(directory,{environment_id:'test',master_key_file:master,projection_dir:projections,activate:async()=>{}});
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  const snapshot=imported(),provider=snapshot.providers.find(value=>value.id==='opencode-paios')!;
  provider.id='opencode-go-paios';delete provider.session_affinity;
  for(const role of snapshot.roles){
    if(role.provider_ref==='opencode-paios')role.provider_ref=provider.id;
    for(const fallback of role.ordered_fallbacks)if(fallback.provider_ref==='opencode-paios')fallback.provider_ref=provider.id;
  }
  authority.bootstrap(snapshot,{deepseek:'fake-deepseek',opencode:'fake-opencode',siliconflow:'fake-siliconflow',dashscope:'fake-dashscope'});
  const actor={principal_id:'owner',device_id:'fixture'};
  for(let revision=1;revision<9;revision++){
    const brain=authority.readRevision(revision).snapshot.roles.find(role=>role.profile==='owner'&&role.id==='brain')!;
    const draft=authority.draft(actor,{expected_revision:revision,roles:[{...brain,parameters:{...brain.parameters,max_output_tokens:4096+revision}}]});
    authority.commitDraft(actor,draft.draft_id,`fixture-${revision}`);
    for(const group of ['brain','build'] as const)await authority.activateIdle(group,true);
  }
  writeModelSettingsProjection(authority,projections,'owner',9,'brain',true);
  writeModelSettingsProjection(authority,projections,'workshop',authority.read().groups.build.effective,'build',true);
  const before=authority.readRevision(9);authority.close();
  const database=join(directory,'model-settings.sqlite3'),projection=join(projections,'current.json'),
    databaseBefore=readFileSync(database),projectionBefore=readFileSync(projection);
  const command=[new URL('../../../../../deploy/cloud/model-settings-route.ts',import.meta.url).pathname,'--config',config,
    '--provider','opencode-go-paios','--session-affinity','x-opencode-session','--expected-revision','9',
    '--principal-id','owner','--device','deployment-rq207'];
  const run=(...args:string[])=>spawnSync(process.execPath,[...command,...args],{encoding:'utf8'});
  const backupPath=join(directory,'model-settings-before-deployment-rq207-9.sqlite3'),release=await acquireProcessLock(lock);
  try{
    const preview=run();assert.equal(preview.status,0,preview.stderr);
    assert.equal(JSON.parse(preview.stdout).desired,9);assert.equal(existsSync(backupPath),false);
    assert.deepEqual(readFileSync(database),databaseBefore);assert.deepEqual(readFileSync(projection),projectionBefore);
    assert.ok(!preview.stdout.includes('fake-'));
    const blocked=run('--apply');assert.notEqual(blocked.status,0);assert.match(blocked.stderr,/PERSONAL_AIOS_ALREADY_RUNNING/);
    assert.equal(existsSync(backupPath),false);
  }finally{await release();}
  const stale=run('--expected-revision','8','--apply');assert.notEqual(stale.status,0);assert.match(stale.stderr,/MODEL_SETTINGS_REVISION_CONFLICT/);
  assert.equal(existsSync(backupPath),false);
  const applied=run('--apply');assert.equal(applied.status,0,applied.stderr);
  assert.equal(JSON.parse(applied.stdout).desired,10);
  const saved=new DatabaseSync(backupPath,{readOnly:true});
  try{assert.equal(saved.prepare('SELECT MAX(revision) revision FROM model_revisions').get()!.revision,9);}finally{saved.close();}
  authority=ModelSettingsAuthority.open(directory,{environment_id:'test',master_key_file:master});
  const after=authority.readRevision(10);
  assert.deepEqual(after.snapshot.providers,before.snapshot.providers.map(value=>value.id===provider.id?{...value,session_affinity:'x-opencode-session'}:value));
  assert.deepEqual(after.snapshot.roles,before.snapshot.roles);assert.deepEqual(after.versions,before.versions);
  assert.notEqual(run('--apply').status,0);
  t.mock.method(dns,'lookup',async()=>[{address:'93.184.216.34',family:4}] as any);
  let header:string|undefined;
  t.mock.method(modelDestinationTransport,'request',async(_url:string|URL,options:Parameters<typeof modelDestinationTransport.request>[1])=>{
    header=options.headers['x-opencode-session'];return Response.json({choices:[{message:{content:'desk'}}]});
  });
  const result=await requestVision(authority,{environment_id:'test',profile:'owner',revision:10,group:'brain'},
    {messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,aW1hZ2U='}}]}]},
    4096,new AbortController().signal,undefined,'session-207',async()=>{});
  assert.equal(result.response.status,200);assert.equal(header,'session-207');
});

test('the deployment route CLI previews, CAS-stages one route, refuses mirrors, and undoes through the authority',()=>{
  const directory=mkdtempSync(join(tmpdir(),'model-route-')),db=join(directory,'models'),master=join(directory,'master.key');
  writeFileSync(master,Buffer.alloc(32,7),{mode:0o600});
  let authority=ModelSettingsAuthority.open(db,{environment_id:'test',master_key_file:master});
  try{
    // N15 production: vision on the SiliconFlow account that now answers HTTP 402.
    const snapshot=imported();Object.assign(role(snapshot,'owner','auxiliary.vision'),{provider_ref:'siliconflow-paios',model_id:'zai-org/GLM-5.3-Flash'});
    for(const role of snapshot.roles.filter(role=>role.profile==='executor')){role.read_only=true;role.activation_boundary='read_only';}
    authority.bootstrap(snapshot,{deepseek:'fake-deepseek-key',opencode:'fake-opencode-key',siliconflow:'fake-siliconflow-key',dashscope:'fake-dashscope-key'});authority.close();
    const command=[new URL('../../../../../deploy/cloud/model-settings-route.ts',import.meta.url).pathname,
      '--directory',db,'--master',master,'--environment','test','--principal-id','owner','--device','deployment-vision-opencode'];
    const run=(...args:string[])=>spawnSync(process.execPath,[...command,...args],{encoding:'utf8'});
    const move=['--role','owner/auxiliary.vision','--provider','opencode-paios','--model','glm-5.3-flash'];
    const preview=run(...move,'--expected-revision','1');assert.equal(preview.status,0,preview.stderr);
    assert.equal(JSON.parse(preview.stdout).applied,false);assert.equal(JSON.parse(preview.stdout).desired,1);
    assert.equal(JSON.parse(preview.stdout).after.provider_ref,'opencode-paios');
    const mirror=run('--role','executor/executor.thorough','--provider','opencode-paios','--model','glm-5.3-flash','--expected-revision','1','--apply');
    assert.notEqual(mirror.status,0);assert.match(mirror.stderr,/MODEL_SETTINGS_ROLE_UNAVAILABLE/);
    const unknown=run('--role','owner/auxiliary.vision','--provider','nowhere','--model','glm-5.3-flash','--expected-revision','1','--apply');
    assert.notEqual(unknown.status,0);assert.match(unknown.stderr,/MODEL_SETTINGS_ROUTE_INVALID/);
    const stale=run(...move,'--expected-revision','2','--apply');assert.notEqual(stale.status,0);assert.match(stale.stderr,/MODEL_SETTINGS_REVISION_CONFLICT/);
    const applied=run(...move,'--expected-revision','1','--apply');assert.equal(applied.status,0,applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout).groups.brain,{desired:2,effective:1,status:'pending',error:null});
    assert.deepEqual(JSON.parse(applied.stdout).groups.build,{desired:1,effective:1,status:'effective',error:null});
    assert.notEqual(run(...move,'--expected-revision','1','--apply').status,0);
    authority=ModelSettingsAuthority.open(db,{environment_id:'test',master_key_file:master});
    const before=authority.readRevision(1),after=authority.readRevision(2);
    assert.deepEqual(after.versions,before.versions);assert.deepEqual(after.snapshot.providers,before.snapshot.providers);
    const others=(value:typeof before)=>value.snapshot.roles.filter(item=>!(item.profile==='owner'&&item.id==='auxiliary.vision'));
    assert.deepEqual(others(after),others(before));
    const vision=(projectModelSettings(authority,'owner',2,'brain').config as {auxiliary:{vision:Record<string,unknown>}}).auxiliary.vision;
    assert.deepEqual([vision.provider,vision.model,vision.base_url,vision.fallback_chain],['opencode-paios','glm-5.3-flash','https://opencode.ai/zen/go/v1',[]]);
    authority.close();
    const undone=run('--undo','1','--expected-revision','2','--apply');assert.equal(undone.status,0,undone.stderr);
    assert.equal(JSON.parse(undone.stdout).desired,3);
    authority=ModelSettingsAuthority.open(db,{environment_id:'test',master_key_file:master});
    assert.deepEqual(authority.readRevision(3).snapshot,before.snapshot);
    for(const output of [preview,applied,undone])assert.ok(!output.stdout.includes('fake-'));
  }finally{authority.close();rmSync(directory,{recursive:true,force:true});}
});
