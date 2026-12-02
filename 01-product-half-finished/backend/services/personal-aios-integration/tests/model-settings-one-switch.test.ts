import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import dns from 'node:dns/promises';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {projectModelSettings} from '../src/model-settings-projection.ts';
import {probeModelConnection} from '../src/model-settings-probe.ts';
import {modelDestinationTransport} from '../src/model-settings-destination.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';
import {createFormalWireAjv} from '../../../phase0/gateway/src/personal-aios-formal-text.ts';
import {modelSettingsWire} from '../../../phase0/gateway/src/personal-aios-model-settings-wire.ts';
import {enabledToolSchemas} from '../src/tool-contracts.ts';

test('one settings commit switches brain endpoint, model and vault credential to any compatible provider',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'one-model-switch-'));
  const authority=ModelSettingsAuthority.open(directory,{environment_id:'switch-test',master_key:Buffer.alloc(32,5),activate:async()=>{}});
  t.after(()=>{authority.close();rmSync(directory,{recursive:true,force:true});});
  const actor={principal_id:'owner',device_id:'phone'};
  const providers=[
    {id:'deepseek',base_url:'https://deepseek.example/v1',model:'deepseek-fixture'},
    {id:'openai',base_url:'https://openai.example/v1',model:'gpt-fixture'},
    {id:'future-vendor',base_url:'https://unknown-provider.example/api/v9',model:'future-text-77'},
  ];
  const snapshot:ModelSnapshot={providers:providers.map(({id,base_url})=>({id,display_name:id,base_url,
    wire_protocol:'chat_completions',credential_ref:id})),roles:[{
    id:'brain',profile:'owner',provider_ref:providers[0]!.id,model_id:providers[0]!.model,
    parameters:{context_limit:262144,max_output_tokens:128},ordered_fallbacks:[],activation_boundary:'brain_idle'},
    {id:'auxiliary.compression',profile:'owner',inherit_from:'brain',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
  const keys=Object.fromEntries(providers.map(({id})=>[id,`fake-${id}-key`]));
  authority.bootstrap(snapshot,keys);
  t.mock.method(dns,'lookup',async()=>[{address:'203.0.113.34',family:4}]);
  const requests:{url:string;authorization:string;model:string}[]=[];
  t.mock.method(modelDestinationTransport,'request',async(url:string|URL,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    requests.push({url:String(url),authorization:(init.headers as Record<string,string>).Authorization!,model:body.model});
    return Response.json({model:body.model,choices:[{message:{role:'assistant',content:'OK'}}],usage:{prompt_tokens:2,completion_tokens:1}});
  });
  for(const selection of providers.slice(1)){
    const expected=authority.read().desired,before=authority.resolve(authority.environment_id,'owner','brain',authority.read().groups.brain.effective);
    const role={...snapshot.roles[0]!,provider_ref:selection.id,model_id:selection.model};
    const draft=authority.draft(actor,{expected_revision:expected,roles:[role]});
    authority.commitDraft(actor,draft.draft_id,'switch-'+selection.id);
    assert.equal(authority.resolve(authority.environment_id,'owner','brain',authority.read().groups.brain.effective).model_id,before.model_id);
    await authority.activateIdle('brain',true);
    const revision=authority.read().groups.brain.effective,route=authority.resolve(authority.environment_id,'owner','brain',revision);
    const projection=projectModelSettings(authority,'owner',revision,'brain'),model=projection.config.model as any;
    assert.equal(model.provider,selection.id);assert.equal(model.default,selection.model);assert.equal(model.base_url,selection.base_url);
    assert.deepEqual(projection.config.fallback_providers,[]);
    assert.equal(authority.resolve(authority.environment_id,'owner','auxiliary.compression',revision).model_id,selection.model);
    const key=authority.credential({environment_id:authority.environment_id,profile:'owner',revision,handle:route.credential_handle!});
    const result=await probeModelConnection({provider:route.provider!,model_id:route.model_id!,parameters:route.parameters,key});
    assert.equal(result.status,'passed');assert.equal(result.actual_model,selection.model);
    assert.deepEqual(requests.at(-1),{url:selection.base_url+'/chat/completions',authorization:'Bearer '+keys[selection.id],model:selection.model});
    assert.ok(!JSON.stringify(projection).includes('fake-'));
  }
  assert.equal(requests.length,2);
});


test('owner reasoning selections keep the fallback route independent',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'reasoning-switch-'));
  const options={environment_id:'switch-test',master_key:Buffer.alloc(32,5),activate:async()=>{}};
  let authority=ModelSettingsAuthority.open(directory,options);
  t.after(()=>{authority.close();rmSync(directory,{recursive:true,force:true});});
  const actor={principal_id:'owner',device_id:'phone'};
  const snapshot:ModelSnapshot={providers:['primary','fallback'].map(id=>({id,display_name:id,wire_protocol:'chat_completions',
    models:(id==='primary'?[['deepseek-flash',['high','max']],['new-fallback',['low']]]:
      [['deepseek-v4.1-flash',['low']],['new-primary',['high','max']]]).map(([model,efforts])=>
        ({id:model as string,purpose:'text' as const,reasoning_efforts:efforts as Array<'low'|'high'|'max'>})),
    base_url:`https://${id}.example/v1`,credential_ref:null})),roles:[{
      id:'brain',profile:'owner',provider_ref:'primary',model_id:'deepseek-flash',
      parameters:{context_limit:262144,max_output_tokens:8192,thinking:{enabled:true}},
      ordered_fallbacks:[{provider_ref:'fallback',model_id:'deepseek-v4.1-flash',parameters:{thinking:{enabled:true},reasoning_effort:'low'}}],
      activation_boundary:'brain_idle'},
    {id:'call.intent',profile:'owner',inherit_from:'brain',parameters:{thinking:{enabled:false},max_output_tokens:128,temperature:0},
      ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
  authority.bootstrap(snapshot);
  const validate=createFormalWireAjv().compile({$defs:modelSettingsWire.$defs,...modelSettingsWire.inputs.model_settings_draft!.definition as object});
  for(const effort of ['high','max']){
    const revision=authority.read().groups.brain.effective,old=projectModelSettings(authority,'owner',revision,'brain').config as any;
    const role=structuredClone(authority.readRevision(revision).snapshot.roles[0]!);
    role.parameters.reasoning_effort=effort;
    if(effort==='max'){
      role.provider_ref='fallback';role.model_id='new-primary';
      role.ordered_fallbacks[0]!.provider_ref='primary';role.ordered_fallbacks[0]!.model_id='new-fallback';
    }
    assert.equal(validate({operation:'model_settings_draft',control_id:'reasoning',request:{action:'commit',expected_revision:revision,providers:[],roles:[role],change_summary:'Change reasoning'}}),true,
      JSON.stringify(validate.errors));
    const draft=authority.draft(actor,{expected_revision:revision,roles:[role]});
    authority.commitDraft(actor,draft.draft_id,`reasoning-${effort}`);
    assert.deepEqual(projectModelSettings(authority,'owner',authority.read().groups.brain.effective,'brain').config,old);
    await authority.activateIdle('brain',true);
    const active=authority.read().groups.brain.effective,config=projectModelSettings(authority,'owner',active,'brain').config as any;
    assert.equal(config.model.request_overrides.reasoning_effort,effort);
    assert.equal(config.fallback_providers[0].request_overrides.reasoning_effort,'low');
    assert.deepEqual(config.auxiliary.call_intent.extra_body.thinking,{type:'disabled'});
    assert.equal(config.auxiliary.call_intent.extra_body.max_tokens,128);
    assert.equal(config.auxiliary.call_intent.extra_body.temperature,0);
    assert.equal(config.auxiliary.call_intent.fallback_chain[0].model,role.ordered_fallbacks[0]!.model_id);
    assert.deepEqual(config.auxiliary.call_intent.fallback_chain[0].extra_body.thinking,{type:'disabled'});
    assert.equal(config.auxiliary.call_intent.fallback_chain[0].extra_body.temperature,0);
    const child=authority.resolve(authority.environment_id,'owner','call.intent',active);
    assert.deepEqual([child.provider?.id,child.model_id,child.parameters],
      [role.provider_ref,role.model_id,snapshot.roles[1]!.parameters]);
    assert.deepEqual(child.ordered_fallbacks.map(({provider_ref,model_id,parameters})=>({provider_ref,model_id,parameters})),
      role.ordered_fallbacks.map(({provider_ref,model_id})=>({provider_ref,model_id,parameters:snapshot.roles[1]!.parameters})));
    assert.throws(()=>authority.draft(actor,{expected_revision:active,roles:[{...snapshot.roles[1]!,
      parameters:{...snapshot.roles[1]!.parameters,reasoning_effort:effort}}]}),/MODEL_SETTINGS_PARAMETERS_INVALID/);
  }
  authority.close();authority=ModelSettingsAuthority.open(directory,options);
  const config=projectModelSettings(authority,'owner',authority.read().groups.brain.effective,'brain').config as any;
  assert.equal(config.model.request_overrides.reasoning_effort,'max');
  assert.equal(config.fallback_providers[0].request_overrides.reasoning_effort,'low');
  assert.deepEqual(authority.resolve(authority.environment_id,'owner','call.intent',authority.read().groups.brain.effective).parameters,
    snapshot.roles[1]!.parameters);
});

test('the settings draft tool accepts configured provider models',()=>{
  const tool=enabledToolSchemas({memory:false,model_settings:true}).find(value=>value.name==='paios_model_settings_draft')!;
  const validate=createFormalWireAjv().compile(tool.parameters);
  assert.equal(validate({action:'commit',expected_revision:1,change_summary:'Configure models',providers:[{id:'provider',
    display_name:'Provider',wire_protocol:'chat_completions',base_url:'https://provider.invalid',credential_ref:null,
    models:[{id:'text-model',purpose:'text',reasoning_efforts:['low','high']}]}],roles:[]}),true,JSON.stringify(validate.errors));
});

test('a call model probe follows the selected model dialect',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'voice-model-switch-'));
  let probed:{dialect:string|undefined;transcription_model:string|undefined}|undefined;
  const authority=ModelSettingsAuthority.open(directory,{environment_id:'switch-test',master_key:Buffer.alloc(32,5),activate:async()=>{},
    probe:async input=>{probed={dialect:input.dialect,transcription_model:input.transcription_model};return {status:'passed',http_status:null,safe_error:null,trace_id:input.trace_id!,
      requested_model:input.model_id,actual_model:input.model_id,model_verification:'exact',latency_ms:0,usage:null,max_output_tokens:0,fallback_activated:false};}});
  t.after(()=>{authority.close();rmSync(directory,{recursive:true,force:true});});
  const actor={principal_id:'owner',device_id:'phone',device_type:'phone'} as const;
  const snapshot:ModelSnapshot={providers:[{id:'qwen',display_name:'Qwen',wire_protocol:'dashscope_realtime',
    base_url:'wss://dashscope.example.test/realtime',credential_ref:'qwen',region:'cn-beijing',models:[
      {id:'first',purpose:'realtime_voice',dialect:'nested-audio',transcription_model:'asr'},
      {id:'second',purpose:'realtime_voice',dialect:'flat-smart-turn-internal-asr'}]}],roles:[{
    id:'call.qwen',profile:'owner',provider_ref:'qwen',model_id:'first',parameters:{voice:'Tina'},
    ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
  authority.bootstrap(snapshot,{qwen:Buffer.alloc(24,7).toString('base64url')});
  const draft=authority.draft(actor,{expected_revision:1,roles:[{...snapshot.roles[0]!,model_id:'second'}]});
  await authority.testConnection(actor,{draft_id:draft.draft_id,profile:'owner',role:'call.qwen'});
  assert.deepEqual(probed,{dialect:'flat-smart-turn-internal-asr',transcription_model:undefined});
});
