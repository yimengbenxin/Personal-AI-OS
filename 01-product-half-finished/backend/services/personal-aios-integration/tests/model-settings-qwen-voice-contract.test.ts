import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {loadModelSettingsImport} from '../src/model-settings-import.ts';
import {voiceSettingsFromActual} from '../src/model-settings-voice-migration.ts';
import {createFormalWireAjv} from '../../../phase0/gateway/src/personal-aios-formal-text.ts';
import {modelSettingsWire} from '../../../phase0/gateway/src/personal-aios-model-settings-wire.ts';

const voiceRoutes=[
  {id:'call.qwen',provider_ref:'qwen-call',model_id:'qwen3.8-omni-flash-realtime',
    parameters:{voice:'longanlingxin',extra_body:{dialect:'nested-audio',transcription_model:'qwen3-asr-flash-realtime'}}},
  {id:'voice.frontend',provider_ref:'qwen-frontend',model_id:'qwen3.8-omni-flash-realtime',
    parameters:{voice:'Tina',extra_body:{dialect:'nested-audio',transcription_model:'qwen3-asr-flash-realtime'}}},
  {id:'reply.tts',provider_ref:'qwen-reply-tts',model_id:'qwen-audio-3.0-tts-plus',
    parameters:{voice:'longanlingxin',extra_body:{sample_rate:22050}}},
];
const voiceProviders=[
  {id:'qwen-call',display_name:'Qwen call fixture',wire_protocol:'dashscope_realtime',
    base_url:'wss://dashscope.example.test/api-ws/v1/realtime',credential_ref:'qwen-call-key',region:'cn-beijing',
    catalog_capability:'unavailable',usage_capability:'unknown'},
  {id:'qwen-frontend',display_name:'Qwen frontend fixture',wire_protocol:'dashscope_realtime',
    base_url:'wss://dashscope.example.test/api-ws/v1/realtime',credential_ref:'qwen-front-key',region:'cn-beijing',
    catalog_capability:'unavailable',usage_capability:'unknown'},
  {id:'qwen-reply-tts',display_name:'Qwen reply TTS fixture',wire_protocol:'dashscope_tts',
    base_url:'wss://dashscope.example.test/api-ws/v1/inference',credential_ref:'qwen-tts-key',region:'cn-beijing',
    catalog_capability:'unavailable',usage_capability:'unknown'},
];

test('model settings authority accepts separately owned Qwen call, frontend and reply TTS routes',()=>{
  const home=mkdtempSync(join(tmpdir(),'qwen-voice-authority-'));
  const authority=ModelSettingsAuthority.open(home,{environment_id:'qwen-voice-fixture',master_key:Buffer.alloc(32,13)});
  try{
    const snapshot=loadModelSettingsImport(new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url));
    (snapshot as any).providers.push(...voiceProviders);
    (snapshot as any).roles.push(...voiceRoutes.map(role=>({...role,profile:'owner',ordered_fallbacks:[],activation_boundary:'brain_idle'})));
    assert.doesNotThrow(()=>authority.bootstrap(snapshot as any,{
      deepseek:'synthetic-deepseek-key',opencode:'synthetic-opencode-key',siliconflow:'synthetic-siliconflow-key',
      dashscope:'synthetic-dashscope-key',vidu:'synthetic-vidu-key',
      'qwen-call-key':'synthetic-qwen-call-key','qwen-front-key':'synthetic-qwen-front-key',
      'qwen-tts-key':'synthetic-qwen-tts-key',
    }),'the owner authority must accept production-shaped Qwen route selections');

    for(const selected of voiceRoutes){
      const route=authority.resolve('qwen-voice-fixture','owner',selected.id,1);
      const provider=voiceProviders.find(value=>value.id===selected.provider_ref)!;
      assert.equal(route.model_id,selected.model_id);
      assert.equal(route.provider?.wire_protocol,provider.wire_protocol);
      assert.equal(route.provider?.base_url,provider.base_url);
      assert.equal(route.parameters.voice,selected.parameters.voice);
      assert.deepEqual(route.parameters.extra_body,selected.parameters.extra_body);
      assert.equal(route.disabled,false);
      assert.deepEqual(route.ordered_fallbacks,[]);
    }
  }finally{
    authority.close();
    rmSync(home,{recursive:true,force:true});
  }
});

test('formal model settings draft accepts actual Qwen call, frontend and reply TTS selections',()=>{
  const actual={voice_frontend:{model:'qwen3.8-omni-flash-realtime',voice:'Tina',
    endpoint:'wss://dashscope.example.test/api-ws/v1/realtime',region:'cn-beijing',dialect:'nested-audio',
    transcription_model:'qwen3-asr-flash-realtime',call:{model:'qwen3.8-omni-flash-realtime',voice:'longanlingxin',
      dialect:'nested-audio',transcription_model:'qwen3-asr-flash-realtime'}},
    tts:{model:'qwen-audio-3.0-tts-plus',voice:'longanlingxin',sample_rate:22050,
      endpoint:'wss://dashscope.example.test/api-ws/v1/inference'}} as const;
  const selected=voiceSettingsFromActual(actual,{frontend:'qwen-front-key',call:'qwen-call-key',tts:'qwen-tts-key'});
  const validate=createFormalWireAjv().compile({$defs:modelSettingsWire.$defs,...modelSettingsWire.inputs.model_settings_draft!.definition as object});
  const request={expected_revision:1,providers:selected.providers,roles:selected.roles,
    change_summary:'Adopt actual Qwen call, frontend and reply TTS routes'};
  const wire={operation:'model_settings_draft',control_id:'qwen-voice-import',request};
  assert.equal(validate(wire),true,JSON.stringify(validate.errors));

  const home=mkdtempSync(join(tmpdir(),'qwen-voice-wire-'));
  const actor={principal_id:'owner',device_id:'qwen-wire-fixture'};
  const authority=ModelSettingsAuthority.open(home,{environment_id:'qwen-wire-fixture',master_key:Buffer.alloc(32,14)});
  try{
    const snapshot=loadModelSettingsImport(new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url));
    authority.bootstrap(snapshot as any,{
      deepseek:'synthetic-deepseek-key',opencode:'synthetic-opencode-key',siliconflow:'synthetic-siliconflow-key',
      dashscope:'synthetic-dashscope-key',vidu:'synthetic-vidu-key',
    });
    for(const [index,[credential_ref,key]] of ([
      ['qwen-front-key','synthetic-qwen-front-key'],['qwen-call-key','synthetic-qwen-call-key'],['qwen-tts-key','synthetic-qwen-tts-key'],
    ] as const).entries()){
      const revision=authority.read().desired;
      const draft=authority.keyDraft(actor,{expected_revision:revision,credential_ref,key});
      authority.commitDraft(actor,draft.draft_id,`qwen-voice-key-${index}`);
    }
    const revision=authority.read().desired;
    const draft=authority.draft(actor,{...request,expected_revision:revision});
    const committed=authority.commitDraft(actor,draft.draft_id,'qwen-voice-routes');
    for(const selectedRole of selected.roles){
      const route=authority.resolve('qwen-wire-fixture','owner',selectedRole.id,committed.desired);
      assert.equal(route.model_id,selectedRole.model_id);
      assert.equal(route.provider?.wire_protocol,selected.providers.find(provider=>provider.id===selectedRole.provider_ref)?.wire_protocol);
      assert.deepEqual(route.parameters,selectedRole.parameters);
    }
  }finally{
    authority.close();
    rmSync(home,{recursive:true,force:true});
  }
});
