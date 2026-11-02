import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {ModelSettingsAuthority} from '../src/model-settings.ts';

test('explicit OCR adoption adds only missing installed choices and refuses replacement',()=>{
  const root=mkdtempSync(join(tmpdir(),'adopt-ocr-')),directory=join(root,'authority'),master=join(root,'master.key');
  writeFileSync(master,Buffer.alloc(32,6),{mode:0o600});
  let authority=ModelSettingsAuthority.open(directory,{environment_id:'test',master_key_file:master});
  try{
    const saved={providers:[{id:'current',display_name:'Current',wire_protocol:'chat_completions' as const,base_url:'https://current.example/v1',credential_ref:'current'}],
      roles:[{id:'brain',profile:'owner',provider_ref:'current',model_id:'saved-model',parameters:{context_limit:32768,max_output_tokens:128},ordered_fallbacks:[],activation_boundary:'brain_idle' as const}]};
    authority.bootstrap(saved,{current:'fake-current-key'});authority.close();
    const addition=JSON.parse(readFileSync(new URL('../../../../../deploy/cloud/model-settings-ocr-adopt.example.json',import.meta.url),'utf8'));
    const file=join(root,'adopt.json');writeFileSync(file,JSON.stringify(addition));
    const cli=new URL('../../../../../deploy/cloud/model-settings-adopt.ts',import.meta.url);
    const run=(revision:number,...extra:string[])=>spawnSync(process.execPath,[cli.pathname,'--directory',directory,'--master',master,
      '--environment','test','--expected-revision',String(revision),'--principal-id','owner','--device','deployment-model-config',
      '--adopt-file',file,...extra],{encoding:'utf8'});
    assert.equal(run(1).status,0);assert.equal(run(1,'--apply').status,0);
    authority=ModelSettingsAuthority.open(directory,{environment_id:'test',master_key_file:master});
    const snapshot=authority.readRevision(2).snapshot;
    assert.deepEqual(snapshot.roles.filter(role=>role.profile==='executor'),addition.roles);
    assert.deepEqual(snapshot.roles.find(role=>role.id==='brain'),saved.roles[0]);
    assert.equal(authority.read().groups.brain.effective,1);authority.close();
    assert.equal(run(2,'--apply').status,0);
    addition.roles[0].model_id='another-installed.onnx';writeFileSync(file,JSON.stringify(addition));
    const conflict=run(2,'--apply');assert.notEqual(conflict.status,0);assert.match(conflict.stderr,/MODEL_SETTINGS_ADOPTION_CONFLICT/);
  }finally{authority.close();rmSync(root,{recursive:true,force:true});}
});

test('explicit deployment adoption previews, imports keys privately, and preserves all existing settings',()=>{
  const root=mkdtempSync(join(tmpdir(),'adopt-settings-')),directory=join(root,'authority'),master=join(root,'master.key');
  writeFileSync(master,Buffer.alloc(32,6),{mode:0o600});
  let authority=ModelSettingsAuthority.open(directory,{environment_id:'test',master_key_file:master});
  try{
    const provider={id:'current',display_name:'Current',wire_protocol:'chat_completions' as const,base_url:'https://current.example/v1',credential_ref:'current'};
    const brain={id:'brain',profile:'owner',provider_ref:'current',model_id:'saved-model',parameters:{context_limit:262144,max_output_tokens:128},ordered_fallbacks:[],activation_boundary:'brain_idle' as const};
    authority.bootstrap({providers:[provider],roles:[brain]},{current:'fake-current-key'});authority.close();
    const added={providers:[{id:'embedding',display_name:'Saved embedding',wire_protocol:'dashscope_embedding',base_url:'https://embedding.example/existing',credential_ref:'embedding',region:'cn-beijing'}],
      roles:[{id:'visual.embedding',profile:'owner',provider_ref:'embedding',model_id:'saved-embedding-model',parameters:{dimensions:1024},ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
    const file=join(root,'adopt.json');writeFileSync(file,JSON.stringify(added));
    const cli=new URL('../../../../../deploy/cloud/model-settings-adopt.ts',import.meta.url);
    const run=(...extra:string[])=>spawnSync(process.execPath,[cli.pathname,'--directory',directory,'--master',master,
      '--environment','test','--expected-revision','1','--principal-id','owner','--device','deployment-model-config',
      '--adopt-file',file,...extra],{encoding:'utf8',input:JSON.stringify({embedding:'fake-imported-key'})});
    const preview=run();assert.equal(preview.status,0,preview.stderr);
    assert.equal(JSON.parse(preview.stdout).desired,1);assert.equal(JSON.parse(preview.stdout).applied,false);
    const applied=run('--keys-stdin','--apply');assert.equal(applied.status,0,applied.stderr);
    authority=ModelSettingsAuthority.open(directory,{environment_id:'test',master_key_file:master});
    const state=authority.read();assert.equal(state.desired,3);assert.equal(state.groups.brain.effective,1);
    assert.deepEqual(authority.readRevision(3).snapshot.roles.find(role=>role.id==='brain'),brain);
    assert.deepEqual(authority.readRevision(3).snapshot.providers.find(p=>p.id==='current'),provider);
    const route=authority.resolve('test','owner','visual.embedding',3);
    assert.equal(route.model_id,'saved-embedding-model');
    assert.equal(authority.credential({environment_id:'test',profile:'owner',revision:3,handle:route.credential_handle!}),'fake-imported-key');
    assert.ok(!preview.stdout.includes('fake-')&&!applied.stdout.includes('fake-'));
    authority.close();
    const stale=run('--apply');assert.notEqual(stale.status,0);assert.match(stale.stderr,/MODEL_SETTINGS_REVISION_CONFLICT/);
  }finally{authority.close();rmSync(root,{recursive:true,force:true});}
});
