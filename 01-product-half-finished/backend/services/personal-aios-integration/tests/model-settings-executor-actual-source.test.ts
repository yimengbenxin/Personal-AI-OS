import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {loadModelSettingsImport} from '../src/model-settings-import.ts';

const actor={principal_id:'owner',device_id:'phone'};
const names=['manager','executor','fast_agent','app_opener','structured_output'];
const cloudSeed=new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url);

test('executor schema migration drafts the actual six phone routes, not the saved mirror',()=>{
  const home=mkdtempSync(join(tmpdir(),'executor-actual-source-'));
  const authority=ModelSettingsAuthority.open(home,{environment_id:'actual-source-fixture',master_key:Buffer.alloc(32,11)});
  try{
    const saved=loadModelSettingsImport(cloudSeed);
    for(const role of saved.roles.filter(role=>role.profile==='executor'&&!role.id.startsWith('executor.ocr.'))){
      role.read_only=true;
      role.activation_boundary='read_only';
      if(role.id==='executor.thorough'){
        role.provider_ref='executor-siliconflow';
        role.model_id='saved-thorough-mirror';
        role.parameters={temperature:0.2,extra_body:{thinking_budget:1024,top_k:11}};
      }
    }
    authority.bootstrap(saved,{deepseek:'synthetic-deepseek-key',opencode:'synthetic-opencode-key',
      siliconflow:'synthetic-siliconflow-key',dashscope:'synthetic-dashscope-key'});

    const actualProviders=[
      {id:'n15-actual-fast',display_name:'N15 actual fast',wire_protocol:'chat_completions',
        base_url:'https://actual-fast.example/v2',credential_ref:'deepseek',session_affinity:'x-actual-fast'},
      {id:'n15-actual-thorough',display_name:'N15 actual thorough',wire_protocol:'chat_completions',
        base_url:'https://actual-thorough.example/v3',credential_ref:'opencode',session_affinity:'x-actual-thorough'}];
    const actual={providers:actualProviders,roles:structuredClone(saved.roles.filter(role=>
      role.profile==='executor'&&!role.id.startsWith('executor.ocr.')))};
    for(const role of actual.roles){
      role.read_only=true;
      role.activation_boundary='read_only';
      role.provider_ref=role.id==='executor.thorough'?'n15-actual-thorough':'n15-actual-fast';
      role.model_id=role.id==='executor.thorough'?'n15-actual-thorough-model':`n15-actual-fast-${role.id.slice('executor.fast.'.length)}`;
      role.parameters=role.id==='executor.thorough'
        ?{temperature:0.37,extra_body:{thinking_budget:1536,top_k:47}}
        :{temperature:0.31,max_output_tokens:477,extra_body:{top_k:47}};
    }

    const migrate=authority.executorSettingsDraft.bind(authority) as (...args:any[])=>{draft_id:string};
    const draft=migrate(actor,1,actual);
    const proposed=authority.getDraft(actor,draft.draft_id).snapshot;
    const routes=proposed.roles.filter(role=>role.profile==='executor'&&!role.id.startsWith('executor.ocr.'));
    assert.equal(routes.length,6);
    for(const role of routes){
      const source=actual.roles.find(value=>value.profile==='executor'&&value.id===role.id)!;
      assert.equal(role.provider_ref,source.provider_ref,`${role.id} provider must come from actual N15 state`);
      assert.equal(role.model_id,source.model_id,`${role.id} model must come from actual N15 state`);
      assert.deepEqual(role.parameters,source.parameters,`${role.id} parameters must come from actual N15 state`);
      assert.equal(role.activation_boundary,'brain_idle');
      assert.equal(role.read_only,undefined);
    }
    for(const id of ['n15-actual-fast','n15-actual-thorough']){
      assert.deepEqual(proposed.providers.find(provider=>provider.id===id),actual.providers.find(provider=>provider.id===id),
        `${id} provider values must come from actual N15 state`);
    }
    assert.equal(routes.find(role=>role.id==='executor.thorough')!.parameters.extra_body?.thinking_budget,1536,
      'the actual thorough budget must be preserved exactly');
    assert.throws(()=>migrate(actor,1),/MODEL_SETTINGS_ACTUAL_SOURCE_REQUIRED/,
      'migration without an actual N15 source must fail closed');
  }finally{
    authority.close();
    rmSync(home,{recursive:true,force:true});
  }
});
