import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {validateModelSnapshot,type ModelSnapshot} from '../src/model-settings-contract.ts';
import {authorityTtsSelection} from '../src/model-settings-voice-runtime.ts';
import {fetchModelCatalog} from '../src/model-settings-catalog.ts';

const actor={principal_id:'owner',device_id:'phone'};
const fixture:ModelSnapshot={
  providers:[
    {id:'dashscope',display_name:'existing reply TTS',wire_protocol:'dashscope_tts',
      base_url:'wss://dash.example.test/api-ws/v1/inference',region:'cn-beijing',credential_ref:'dash-key'},
    {id:'call',display_name:'existing realtime',wire_protocol:'dashscope_realtime',
      base_url:'wss://dash.example.test/api-ws/v1/realtime',region:'cn-beijing',credential_ref:'call-key',models:[{id:'realtime-model',purpose:'realtime_voice',dialect:'nested-audio',transcription_model:'asr-model'}]},
    {id:'breeze-official',display_name:'Breeze hosted',wire_protocol:'breeze_tts',
      base_url:'https://api.breeze.blue',credential_ref:'breeze-key',catalog_capability:'unavailable'},
    {id:'breeze-local',display_name:'Breeze home PC',wire_protocol:'breeze_tts',
      base_url:'https://breeze-home.example.test',credential_ref:null,catalog_capability:'unavailable'},
  ],
  roles:[
    {id:'reply.tts',profile:'owner',provider_ref:'dashscope',model_id:'dash-model',
      parameters:{voice:'dash-voice',extra_body:{sample_rate:22050}},
      ordered_fallbacks:[],activation_boundary:'brain_idle'},
    {id:'call.qwen',profile:'owner',provider_ref:'call',model_id:'realtime-model',
      parameters:{voice:'qwen-call-voice'},
      ordered_fallbacks:[],activation_boundary:'brain_idle'},
  ]
};
const selected=(provider_ref:string,model_id:string,voice:string,transport:'hosted'|'vllm_omni')=>({
  ...fixture.roles[0]!,provider_ref,model_id,parameters:{voice,extra_body:{sample_rate:24000,transport}}
});
test('Breeze model settings accept only reply.tts with 24 kHz, an explicit transport and no fallback',()=>{
  const remote=structuredClone(fixture);
  remote.roles[0]=selected('breeze-official','owner-model','voc_owner','hosted');
  assert.doesNotThrow(()=>validateModelSnapshot(remote));
  const local=structuredClone(fixture);
  local.roles[0]=selected('breeze-local','owner-local-model','S4','vllm_omni');
  assert.doesNotThrow(()=>validateModelSnapshot(local));
  for(const extra_body of [{sample_rate:22050,transport:'hosted'},{sample_rate:24000},
    {sample_rate:24000,transport:'unknown'}]){
    const invalid=structuredClone(remote);invalid.roles[0]!.parameters.extra_body=extra_body;
    assert.throws(()=>validateModelSnapshot(invalid),/MODEL_SETTINGS_EXTRA_BODY_INVALID/);
  }
  const missingKey=structuredClone(remote);
  missingKey.providers.find(value=>value.id==='breeze-official')!.credential_ref=null;
  assert.throws(()=>validateModelSnapshot(missingKey),/MODEL_SETTINGS_CREDENTIAL_REQUIRED/);
  const fallback=structuredClone(remote);
  fallback.roles[0]!.ordered_fallbacks=[{provider_ref:'dashscope',model_id:'dash-model',
    parameters:{voice:'dash-voice',extra_body:{sample_rate:22050}}}];
  assert.throws(()=>validateModelSnapshot(fallback),/MODEL_SETTINGS_VOICE_ROLE_INVALID/);
  const wrongRole=structuredClone(remote);wrongRole.roles[0]!.id='auxiliary.title_generation';
  assert.throws(()=>validateModelSnapshot(wrongRole),/MODEL_SETTINGS_VOICE_ROLE_INVALID/);
});

test('effective owner revision alone switches provider/model/voice; call readout keeps Breeze voice',async t=>{
  const home=mkdtempSync(join(tmpdir(),'breeze-model-settings-'));
  const authority=ModelSettingsAuthority.open(home,{environment_id:'breeze-test',
    master_key:Buffer.alloc(32,45),activate:async()=>{}});
  t.after(()=>{authority.close();rmSync(home,{recursive:true,force:true});});
  authority.bootstrap(fixture,{'dash-key':'synthetic-dash-key','call-key':'synthetic-call-key',
    'breeze-key':'fixture8'});
  const initial=authorityTtsSelection(authority,'fixture');
  assert.equal(initial.configuration.provider,'dashscope');
  assert.equal(initial.synthesis.voice,'dash-voice');
  const draft=authority.draft(actor,{expected_revision:1,
    roles:[selected('breeze-official','chosen-model','voc_personal','hosted')]});
  authority.commitDraft(actor,draft.draft_id,'breeze-selected');
  assert.equal(authorityTtsSelection(authority,'fixture').configuration.provider,'dashscope',
    'desired route cannot activate before brain_idle');
  await authority.activateIdle('brain',true);
  const hosted=authorityTtsSelection(authority,'fixture','natural');
  assert.equal(hosted.generation,2);
  assert.deepEqual(hosted.configuration,{provider:'breeze',endpoint:'https://api.breeze.blue',
    transport:'hosted',apiKey:'fixture8'});
  assert.deepEqual(hosted.synthesis,{model:'chosen-model',voice:'voc_personal',
    sample_rate:24000,instruction:'natural'});
  assert.equal(authorityTtsSelection(authority,'fixture',undefined,true).synthesis.voice,'voc_personal');
  const local=authority.draft(actor,{expected_revision:2,
    roles:[selected('breeze-local','local-checkpoint','S4','vllm_omni')]});
  authority.commitDraft(actor,local.draft_id,'local-selected');
  await authority.activateIdle('brain',true);
  const selfHosted=authorityTtsSelection(authority,'fixture');
  assert.deepEqual(selfHosted.configuration,{provider:'breeze',
    endpoint:'https://breeze-home.example.test',transport:'vllm_omni',apiKey:undefined});
  assert.equal(selfHosted.synthesis.model,'local-checkpoint');
  assert.equal(selfHosted.synthesis.voice,'S4');
});

test('Breeze catalog is unavailable rather than querying an incompatible /models endpoint',async()=>{
  const result=await fetchModelCatalog({provider:fixture.providers[2]!,key:'synthetic-key'});
  assert.equal(result.status,'unavailable');
});

test('Breeze connection tests only use a newly supplied hosted key',async t=>{
  const home=mkdtempSync(join(tmpdir(),'breeze-probe-'));
  const authority=ModelSettingsAuthority.open(home,{environment_id:'breeze-probe',master_key:Buffer.alloc(32,45),
    probe:(async()=>{throw Error('unexpected provider call');}) as any});
  t.after(()=>{authority.close();rmSync(home,{recursive:true,force:true});});
  authority.bootstrap(fixture,Object.fromEntries(fixture.providers.flatMap(provider=>provider.credential_ref?
    [[provider.credential_ref,provider.credential_ref.repeat(2)]]:[])));
  for(const [provider,transport] of [['breeze-official','hosted'],['breeze-local','vllm_omni']] as const){
    const draft=authority.draft(actor,{expected_revision:1,roles:[selected(provider,'voice-model','voice',transport)]});
    await assert.rejects(authority.testConnection(actor,{draft_id:draft.draft_id,profile:'owner',role:'reply.tts'}),
      /MODEL_SETTINGS_PROBE_PROTOCOL_UNSUPPORTED/);
  }
});
