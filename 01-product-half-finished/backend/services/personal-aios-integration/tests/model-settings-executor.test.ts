import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {handleModelSettingsHttp} from '../src/model-settings-http.ts';
import {loadModelSettingsImport} from '../src/model-settings-import.ts';
import type {PersonalAIOSRuntime} from '../src/runtime.ts';

const actor={principal_id:'owner',device_id:'phone'},token='fixture-service'.repeat(3);
const names=['manager','executor','fast_agent','app_opener','structured_output'];
function fixture(legacy=false){
  const home=mkdtempSync(join(tmpdir(),'settings-executor-'));
  const authority=ModelSettingsAuthority.open(home,{environment_id:'test',master_key:Buffer.alloc(32,7),activate:async()=>{}});
  const snapshot=loadModelSettingsImport(new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url));
  if(legacy)for(const role of snapshot.roles.filter(role=>role.profile==='executor'&&!role.id.startsWith('executor.ocr.'))){
    role.read_only=true;role.activation_boundary='read_only';
    if(role.id==='executor.thorough'){
      role.provider_ref='siliconflow-paios';role.model_id='production-thorough';
      role.parameters={temperature:0.2,thinking:{enabled:true,budget:1024}};
    }
  }
  authority.bootstrap(snapshot,{deepseek:'fake-deepseek',opencode:'fake-opencode',siliconflow:'fake-siliconflow',dashscope:'fake-dashscope'});
  return {authority,snapshot,close(){authority.close();rmSync(home,{recursive:true,force:true});}};
}
test('Mac first import supplies both phone executor tiers through the authority vault',t=>{
  const source=new URL('../../../../../deploy/mac-product/model-settings-import.example.json',import.meta.url);
  if(!existsSync(source)){t.skip('Requires the separately supplied Mac model-settings import');return;}
  const home=mkdtempSync(join(tmpdir(),'mac-executor-seed-'));
  const mac=ModelSettingsAuthority.open(home,{environment_id:'test',master_key:Buffer.alloc(32,7)});
  t.after(()=>{mac.close();rmSync(home,{recursive:true,force:true});});
  const imported=loadModelSettingsImport(source);
  mac.bootstrap(imported,{deepseek:'fake-deepseek',siliconflow:'fake-siliconflow'});
  for(const tier of ['fast','thorough'] as const){
    const actual=mac.executorModels(tier);
    for(const name of names){
      const role=imported.roles.find(role=>role.profile==='executor'&&role.id===(tier==='fast'?`executor.fast.${name}`:'executor.thorough'))!;
      const baseline=imported.providers.find(provider=>provider.id===role.provider_ref)!;
      const route=actual.roles[name]!;
      assert.equal(route.model_id,role.model_id);assert.deepEqual(route.parameters,role.parameters);
      assert.equal(route.provider.base_url,baseline.base_url);assert.equal(route.provider.wire_protocol,baseline.wire_protocol);
    }
  }
});
test('OCR settings use the same effective executor revision without credentials or fallback',async t=>{
  const f=fixture();t.after(f.close);
  const initial=f.authority.executorModels('fast') as any;
  assert.deepEqual(Object.keys(initial.ocr),['det','cls','rec']);
  for(const route of Object.values(initial.ocr) as any[]){
    assert.equal(route.provider.wire_protocol,'local_onnx');assert.equal(route.api_key,undefined);
  }
  const role=f.snapshot.roles.find(role=>role.id==='executor.ocr.rec')!;
  const draft=f.authority.draft(actor,{expected_revision:1,roles:[{...role,model_id:'installed-alternative.onnx'}]});
  f.authority.commitDraft(actor,draft.draft_id,'ocr-switch');
  assert.equal((f.authority.executorModels('fast') as any).ocr.rec.model_id,initial.ocr.rec.model_id);
  await f.authority.activateIdle('brain',true);
  assert.equal((f.authority.executorModels('thorough') as any).ocr.rec.model_id,'installed-alternative.onnx');
  assert.notEqual(initial.ocr.rec.model_id,'installed-alternative.onnx');
  const disable=f.authority.draft(actor,{expected_revision:2,roles:[{...role,disabled:true}]});
  f.authority.commitDraft(actor,disable.draft_id,'ocr-disabled');await f.authority.activateIdle('brain',true);
  assert.throws(()=>f.authority.executorModels('fast'),/MODEL_SETTINGS_EXECUTOR_OCR_UNSUPPORTED/);
});
test('executor read-only mirror upgrade preserves persisted choices and remains a CAS settings commit',async()=>{
  const f=fixture(true);try{
    // A deployed N15 authority may have different providers/models than the new-image import example.
    const legacy=f.snapshot.roles.filter(role=>role.profile==='executor'&&!role.id.startsWith('executor.ocr.'));
    const actual={providers:f.snapshot.providers,roles:legacy.map(({read_only,activation_boundary,...role})=>({...role,activation_boundary:'brain_idle' as const,
      ...(role.id==='executor.thorough'?{parameters:{temperature:0.2,extra_body:{thinking_budget:1024}}}:{})}))};
    actual.providers=actual.providers.filter(provider=>actual.roles.some(role=>role.provider_ref===provider.id));
    const draft=f.authority.executorSettingsDraft(actor,1,actual);
    assert.equal(f.authority.read().desired,1);
    f.authority.commitDraft(actor,draft.draft_id,'upgrade');
    assert.equal(f.authority.read().groups.brain.effective,1);
    const upgraded=f.authority.readRevision(2).snapshot.roles.filter(role=>role.profile==='executor'&&!role.id.startsWith('executor.ocr.'));
    assert.deepEqual(upgraded,legacy.map(({read_only,activation_boundary,...role})=>({...role,activation_boundary:'brain_idle',
      ...(role.id==='executor.thorough'?{parameters:{temperature:0.2,extra_body:{thinking_budget:1024}}}:{})})));
    assert.throws(()=>f.authority.executorSettingsDraft(actor,1,actual),/MODEL_SETTINGS_REVISION_CONFLICT/);
    assert.throws(()=>f.authority.executorSettingsDraft(actor,2),/MODEL_SETTINGS_ACTUAL_SOURCE_REQUIRED/);
    await f.authority.activateIdle('brain',true);
    const role=upgraded.find(role=>role.id==='executor.thorough')!;
    const change=f.authority.draft(actor,{expected_revision:2,roles:[{...role,model_id:'owner-selected'}]});
    f.authority.commitDraft(actor,change.draft_id,'owner-change');
    assert.equal(f.authority.resolve('test','executor',role.id,3).model_id,'owner-selected');
  }finally{f.close();}
});

test('executor service returns handle-only routes and reveals a key only through its scoped credential route',async t=>{
  const f=fixture();t.after(f.close);
  const runtime={modelSettingsAuthority:f.authority} as PersonalAIOSRuntime;
  const server=createServer((request,response)=>{void handleModelSettingsHttp(request,response,runtime,token,65536);});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const request=(path:string,body:unknown,authorization=`Bearer ${token}`)=>fetch(`http://127.0.0.1:${address.port}/internal/model-settings/${path}`,{
    method:'POST',headers:{authorization,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const resolve=(tier:string,authorization=`Bearer ${token}`)=>request('executor',{tier},authorization);
  const reveal=(body:unknown,authorization=`Bearer ${token}`)=>request('credential',body,authorization);
  assert.equal((await resolve('fast','Bearer denied')).status,401);
  assert.equal((await resolve('unknown')).status,400);
  const fastResponse=await resolve('fast');assert.equal(fastResponse.status,200);
  const fast=await fastResponse.json() as any;
  assert.equal(fast.profile,'executor');assert.equal(fast.revision,1);
  assert.deepEqual(Object.keys(fast.roles),names);
  for(const name of names){
    const route=fast.roles[name];assert.equal(route.model_id,'deepseek-flash');
    assert.equal(Object.hasOwn(route,'api_key'),false);
    assert.equal(route.credential_version,1);
    assert.equal(typeof route.credential_handle,'string');
  }
  assert.equal(JSON.stringify(fast).includes('fake-deepseek'),false);
  assert.equal(JSON.stringify(fast).includes('fake-opencode'),false);
  const deep=await (await resolve('thorough')).json() as any;
  for(const name of names){
    assert.equal(deep.roles[name].model_id,'glm-5.3-flash');
    assert.equal(Object.hasOwn(deep.roles[name],'api_key'),false);
    assert.equal(deep.roles[name].credential_version,1);
  }
  assert.equal(JSON.stringify(deep).includes('fake-opencode'),false);
  const deepHandle=deep.roles.executor.credential_handle;
  const credentialInput={environment_id:deep.environment_id,profile:deep.profile,revision:deep.revision,handle:deepHandle};
  assert.equal((await reveal(credentialInput,'Bearer denied')).status,401);
  assert.deepEqual(await (await reveal(credentialInput)).json(),{key:'fake-opencode'});
  for(const changes of [{environment_id:'other'},{profile:'owner'},{revision:999},{handle:'unknown-handle'}]){
    const denied=await reveal({...credentialInput,...changes});
    assert.equal(denied.ok,false,`credential scope unexpectedly accepted ${Object.keys(changes)[0]}`);
  }
  const provider={id:'new-provider',display_name:'Compatible provider',wire_protocol:'chat_completions' as const,
    base_url:'https://unlisted.example/v9',credential_ref:'new-key'};
  const key=f.authority.keyDraft(actor,{expected_revision:1,credential_ref:'new-key',key:'fake-next-key'});
  f.authority.commitDraft(actor,key.draft_id,'key');
  const before=f.authority.readRevision(2).snapshot.roles.find(role=>role.profile==='executor'&&role.id==='executor.thorough')!;
  const draft=f.authority.draft(actor,{expected_revision:2,providers:[provider],roles:[{...before,
    provider_ref:provider.id,model_id:'any-compatible-model',parameters:{temperature:0.3,extra_body:{thinking_budget:1024}}}]});
  f.authority.commitDraft(actor,draft.draft_id,'route');
  assert.equal(((await (await resolve('thorough')).json()) as any).revision,1);
  await f.authority.activateIdle('brain',true);
  const next=await (await resolve('thorough')).json() as any;
  assert.equal(next.revision,3);
  for(const value of Object.values(next.roles) as any[]){
    assert.equal(value.provider.base_url,provider.base_url);assert.equal(value.model_id,'any-compatible-model');
    assert.equal(Object.hasOwn(value,'api_key'),false);assert.equal(value.credential_version,1);
    assert.deepEqual(value.parameters.extra_body,{thinking_budget:1024});
  }
  // An already admitted task retains its own immutable provider/model/key while the next task uses the new revision.
  assert.equal(deep.roles.manager.model_id,'glm-5.3-flash');
  const latestHandle=next.roles.manager.credential_handle;
  assert.deepEqual(await (await reveal({environment_id:next.environment_id,profile:next.profile,revision:next.revision,handle:latestHandle})).json(),
    {key:'fake-next-key'});
  assert.ok(!JSON.stringify(f.authority.read()).includes('fake-next-key'));
});
