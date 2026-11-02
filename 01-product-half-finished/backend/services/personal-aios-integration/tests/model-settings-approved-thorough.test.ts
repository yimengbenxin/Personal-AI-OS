import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {loadModelSettingsImport} from '../src/model-settings-import.ts';

const executorNames=['manager','executor','fast_agent','app_opener','structured_output'];

test('approved cloud thorough route reaches all executor consumers and preserves fast selections',t=>{
  const directory=mkdtempSync(join(tmpdir(),'approved-thorough-'));
  const authority=ModelSettingsAuthority.open(directory,{
    environment_id:'approved-thorough-fixture',
    master_key:Buffer.alloc(32,7),
    activate:async()=>{},
  });
  t.after(()=>{authority.close();rmSync(directory,{recursive:true,force:true});});

  const snapshot=loadModelSettingsImport(new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url));
  authority.bootstrap(snapshot,{deepseek:'dsk-test1',opencode:'oc-test1',siliconflow:'sf-test1',dashscope:'ds-test1'});

  const fast=authority.executorModels('fast') as any;
  assert.deepEqual(Object.keys(fast.roles),executorNames);
  for(const name of executorNames){
    assert.equal(fast.roles[name].model_id,'deepseek-flash',`${name} fast model`);
    assert.equal(fast.roles[name].provider.base_url,'https://api.deepseek.com',`${name} fast endpoint`);
  }

  const thorough=authority.executorModels('thorough') as any;
  assert.deepEqual(Object.keys(thorough.roles),executorNames);
  for(const name of executorNames){
    const route=thorough.roles[name];
    assert.equal(route.model_id,'glm-5.3-flash',`${name} thorough model`);
    assert.equal(route.provider.base_url,'https://opencode.ai/zen/go/v1',`${name} thorough endpoint`);
    assert.equal(route.provider.wire_protocol,'chat_completions',`${name} protocol`);
    assert.equal(route.parameters.temperature,0.2,`${name} temperature`);
    assert.deepEqual(route.parameters.extra_body,{thinking_budget:1024},`${name} native thinking budget`);
  }
});
