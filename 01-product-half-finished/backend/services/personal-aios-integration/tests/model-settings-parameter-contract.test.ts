import {scope} from './support/harness.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {validateModelSnapshot,type ModelSnapshot} from '../src/model-settings-contract.ts';
import {projectModelSettings} from '../src/model-settings-projection.ts';

const actor={principal_id:'owner',device_id:'phone'};
const seed:ModelSnapshot={providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions',
  base_url:'https://models.example/v1',credential_ref:null}],roles:[{id:'brain',profile:'owner',provider_ref:'fixture',
  model_id:'fixture-model',parameters:{max_output_tokens:8192,context_limit:262144,thinking:{enabled:true}},ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
const schema={type:'json_schema',json_schema:{name:'answer',strict:true,schema:{type:'object',properties:{key:{type:'string'},
  azure_api_key:{type:'string'}},required:['key','azure_api_key'],additionalProperties:false}}};
function fixture(t:import('node:test').TestContext){
  const home=mkdtempSync(join(tmpdir(),'model-parameters-r2-'));
  const authority=ModelSettingsAuthority.open(home,{environment_id:'fixture',master_key:Buffer.alloc(32,6)});
  scope(t).defer(()=>rmSync(home,{recursive:true,force:true}));scope(t).defer(()=>{authority.close();});return {home,authority};
}
for(const fallback of [false,true])test(`positive provider contract refuses unknown credential containers in ${fallback?'fallback':'primary'} routes`,t=>{
  const {authority}=fixture(t);authority.bootstrap(seed);
  const role=structuredClone(seed.roles[0]!),parameters={extra_body:{provider_options:{azure_api_key:['synthetic','only'].join('-')}}};
  if(fallback)role.ordered_fallbacks=[{provider_ref:'fixture',model_id:'fallback-model',parameters}];else role.parameters=parameters;
  assert.throws(()=>authority.draft(actor,{expected_revision:1,roles:[role]}),/MODEL_SETTINGS_EXTRA_BODY_INVALID/);
});

test('provider parameters have protocol-specific types',()=>{
  for(const extra_body of [{thinking_budget:'many'},{response_format:{type:'json_schema',json_schema:{name:'invalid',schema:{type:'object',azure_api_key:'forbidden'}}}}]){
    const snapshot=structuredClone(seed);snapshot.roles[0]!.parameters.extra_body=extra_body;
    assert.throws(()=>validateModelSnapshot(snapshot),/MODEL_SETTINGS_EXTRA_BODY_INVALID/);
  }
  const nonText=structuredClone(seed);nonText.providers[0]!.wire_protocol='local_onnx';
  nonText.roles[0]!.parameters.extra_body={thinking_budget:1024};
  assert.throws(()=>validateModelSnapshot(nonText),/MODEL_SETTINGS_EXTRA_BODY_INVALID/);
  const unknownFallback=structuredClone(seed);
  unknownFallback.roles[0]!.ordered_fallbacks=[{provider_ref:'fixture',model_id:'fallback-model',parameters:{},provider_options:{}} as never];
  assert.throws(()=>validateModelSnapshot(unknownFallback),/MODEL_SETTINGS_FALLBACK_INVALID/);
});

test('configured models constrain purpose, reasoning, thinking and voice on primary and fallback routes',()=>{
  const snapshot=structuredClone(seed),provider=snapshot.providers[0]!,role=snapshot.roles[0]!;
  provider.models=[{id:'fixture-model',purpose:'text',reasoning_efforts:['low'],thinking_toggle:false},
    {id:'fallback-model',purpose:'text',reasoning_efforts:['low'],thinking_toggle:false}];
  role.parameters.reasoning_effort='low';
  role.ordered_fallbacks=[{provider_ref:provider.id,model_id:'fallback-model',parameters:{reasoning_effort:'low'}}];
  assert.doesNotThrow(()=>validateModelSnapshot(snapshot));
  for(const route of [role,role.ordered_fallbacks[0]!]){
    route.parameters.reasoning_effort='high';assert.throws(()=>validateModelSnapshot(snapshot),/MODEL_SETTINGS_PARAMETERS_INVALID/);
    route.parameters.reasoning_effort='low';route.parameters.thinking={enabled:false};
    assert.throws(()=>validateModelSnapshot(snapshot),/MODEL_SETTINGS_PARAMETERS_INVALID/);delete route.parameters.thinking;
  }
  provider.models[1]!.purpose='realtime_voice';assert.throws(()=>validateModelSnapshot(snapshot),/MODEL_SETTINGS_ROLE_MODEL_PURPOSE_INVALID/);
  provider.models[1]!.purpose='text';role.id='auxiliary.vision';assert.throws(()=>validateModelSnapshot(snapshot),/MODEL_SETTINGS_ROLE_MODEL_PURPOSE_INVALID/);
  const live:ModelSnapshot={providers:[{...provider,wire_protocol:'openai_live',credential_ref:'fixture',models:[
    {id:'gpt-live-1',purpose:'realtime_voice',voices:['marin']}]}],roles:[{id:'call.voice',profile:'owner',provider_ref:provider.id,
      model_id:'gpt-live-1',parameters:{voice:'marin'},ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
  assert.doesNotThrow(()=>validateModelSnapshot(live));live.roles[0]!.parameters.voice='new-voice';
  assert.throws(()=>validateModelSnapshot(live),/MODEL_SETTINGS_VOICE_INVALID/);
  delete live.providers[0]!.models;assert.doesNotThrow(()=>validateModelSnapshot(live));
  live.roles[0]!.parameters.voice=' ';assert.doesNotThrow(()=>validateModelSnapshot(live));
  live.roles[0]!.parameters.voice='';assert.throws(()=>validateModelSnapshot(live),/MODEL_SETTINGS_VOICE_INVALID/);
});

test('default, const and enum in an output schema hold only literals (N16-DELTA-D-RR6-P2-04)',()=>{
  const withSchema=(property:Record<string,unknown>)=>{const snapshot=structuredClone(seed);snapshot.roles[0]!.parameters.extra_body={
    response_format:{type:'json_schema',json_schema:{name:'answer',schema:{type:'object',properties:{answer:{type:'string',...property}}}}}};return snapshot;};
  const container={provider_options:{azure_api_key:['synthetic','only'].join('-')}};
  for(const property of [{default:container},{const:container},{enum:[container]},{default:[container]},{enum:['a',['b']]}])
    assert.throws(()=>validateModelSnapshot(withSchema(property)),/MODEL_SETTINGS_EXTRA_BODY_INVALID/,JSON.stringify(property));
  for(const property of [{default:'yes'},{const:3},{enum:['a','b',null,true]},{default:['a','b']},{const:false}])
    assert.doesNotThrow(()=>validateModelSnapshot(withSchema(property)),JSON.stringify(property));
});

test('a session header is a parameter of a phone executor route only (N16-DELTA-D-RR6-P2-01)',()=>{
  const executor=structuredClone(seed);Object.assign(executor.roles[0]!,{id:'executor.thorough',profile:'executor'});
  executor.roles[0]!.parameters.session_affinity='x-opencode-session';
  assert.doesNotThrow(()=>validateModelSnapshot(executor));
  const owner=structuredClone(seed);owner.roles[0]!.parameters.session_affinity='x-opencode-session';
  assert.throws(()=>validateModelSnapshot(owner),/MODEL_SETTINGS_PARAMETERS_INVALID/);
  const header=structuredClone(executor);header.roles[0]!.parameters.session_affinity='X Session';
  assert.throws(()=>validateModelSnapshot(header),/MODEL_SETTINGS_PARAMETERS_INVALID/);
});

test('JSON Schema property names are typed output declarations, including key, for primary and fallback',t=>{
  const {authority}=fixture(t),snapshot=structuredClone(seed);
  snapshot.roles[0]!.parameters.extra_body={response_format:schema};
  snapshot.roles[0]!.ordered_fallbacks=[{provider_ref:'fixture',model_id:'fallback-model',parameters:{extra_body:{response_format:schema}}}];
  authority.bootstrap(snapshot);
  const draft=authority.draft(actor,{expected_revision:1,providers:[{...snapshot.providers[0]!,display_name:'Renamed'}]});
  assert.ok(!!draft.draft_id);assert.ok(authority.readRevision(1).snapshot.roles[0]!.parameters.extra_body!==undefined);
});

test('a legal pre-upgrade schema snapshot permits unrelated edits after reopening',t=>{
  const {home,authority}=fixture(t);authority.bootstrap(seed);
  const row=authority.readRevision(1);row.snapshot.roles[0]!.parameters.extra_body={response_format:schema};
  authority.db.prepare('UPDATE model_revisions SET body=? WHERE revision=1').run(JSON.stringify(row));authority.close();
  const reopened=ModelSettingsAuthority.open(home,{environment_id:'fixture',master_key:Buffer.alloc(32,6)});scope(t).defer(()=>reopened.close());
  const draft=reopened.draft(actor,{expected_revision:1,providers:[{...seed.providers[0]!,display_name:'Renamed'}]});
  assert.ok(!!draft.draft_id);
});

test('production-shaped thinking/max_tokens and both import examples retain their exact selections',t=>{
  for(const path of ['../../../../../deploy/cloud/model-settings-import.example.json','../../../../../deploy/mac-product/model-settings-import.example.json']){
    const snapshot=JSON.parse(readFileSync(new URL(path,import.meta.url),'utf8')) as ModelSnapshot;
    assert.doesNotThrow(()=>validateModelSnapshot(snapshot));
  }
  const {authority}=fixture(t),snapshot=structuredClone(seed);
  snapshot.providers[0]={id:'deepseek-paios',display_name:'DeepSeek',wire_protocol:'chat_completions',base_url:'https://api.deepseek.com',credential_ref:null};
  snapshot.roles[0]!.provider_ref='deepseek-paios';snapshot.roles[0]!.model_id='deepseek-flash';
  const configured=JSON.parse(readFileSync(new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url),'utf8')) as ModelSnapshot;
  const go=configured.providers.find(provider=>provider.id==='opencode-paios')!;
  snapshot.providers.push({...go,credential_ref:null});
  snapshot.roles[0]!.ordered_fallbacks=[{provider_ref:go.id,model_id:'deepseek-v4.1-flash',parameters:{max_output_tokens:8192}}];
  snapshot.roles.push({id:'auxiliary.compression',profile:'owner',inherit_from:'brain',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle'});
  authority.bootstrap(snapshot);const projection=projectModelSettings(authority,'owner',1,'brain');
  const model=projection.config.model as {default:string;request_overrides:{max_tokens:number;extra_body:{thinking:{type:string}}}};
  assert.equal(model.default,'deepseek-flash');assert.equal(model.request_overrides.max_tokens,8192);
  assert.equal(model.request_overrides.extra_body.thinking.type,'enabled');
});
