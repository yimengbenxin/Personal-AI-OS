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
import {n15Consumers} from './model-settings-prod-fixture.ts';
import {splitRevision} from '../src/model-settings-legacy-record.ts';
import {canonical,sha256} from '../src/contracts.ts';
import {DatabaseSync} from 'node:sqlite';

const voiceRoutes=[
  {id:'call.qwen',provider_ref:'qwen-call',model_id:'qwen3.8-omni-flash-realtime',
    parameters:{voice:'longanlingxin'}},
  {id:'voice.frontend',provider_ref:'qwen-frontend',model_id:'qwen3.8-omni-flash-realtime',
    parameters:{voice:'Tina'}},
  {id:'reply.tts',provider_ref:'qwen-reply-tts',model_id:'qwen-audio-3.0-tts-plus',
    parameters:{voice:'longanlingxin',extra_body:{sample_rate:22050}}},
];
const voiceProviders=[
  {id:'qwen-call',display_name:'Qwen call fixture',wire_protocol:'dashscope_realtime',
    base_url:'wss://dashscope.example.test/api-ws/v1/realtime',credential_ref:'qwen-call-key',region:'cn-beijing',
    catalog_capability:'unavailable',usage_capability:'unknown',models:[{id:'qwen3.8-omni-flash-realtime',purpose:'realtime_voice',dialect:'nested-audio',transcription_model:'qwen3-asr-flash-realtime'},{id:'qwen-audio-3.1-realtime-plus',purpose:'realtime_voice',dialect:'flat-smart-turn-internal-asr'}]},
  {id:'qwen-frontend',display_name:'Qwen frontend fixture',wire_protocol:'dashscope_realtime',
    base_url:'wss://dashscope.example.test/api-ws/v1/realtime',credential_ref:'qwen-front-key',region:'cn-beijing',
    catalog_capability:'unavailable',usage_capability:'unknown',models:[{id:'qwen3.8-omni-flash-realtime',purpose:'realtime_voice',dialect:'nested-audio',transcription_model:'qwen3-asr-flash-realtime'}]},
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
      assert.deepEqual(route.parameters,selected.parameters);
      if(provider.wire_protocol==='dashscope_realtime')assert.equal(route.dialect,'nested-audio');
      assert.equal(route.disabled,false);
      assert.deepEqual(route.ordered_fallbacks,[]);
    }
    const candidate={...voiceRoutes[0]!,model_id:'qwen-audio-3.1-realtime-plus',
      parameters:{voice:'longanqian_v3.1'},
      profile:'owner',ordered_fallbacks:[],activation_boundary:'brain_idle'};
    const draft=authority.draft({principal_id:'owner',device_id:'qwen-voice-fixture'},
      {expected_revision:1,roles:[candidate] as any});
    assert.ok(draft.draft_id);
    assert.equal(authority.resolve('qwen-voice-fixture','owner','call.qwen',1).model_id,'qwen3.8-omni-flash-realtime',
      'an uncommitted 3.1 candidate cannot change the effective call front');
    assert.throws(()=>authority.draft({principal_id:'owner',device_id:'qwen-voice-fixture'},
      {expected_revision:1,roles:[{...candidate,parameters:{...candidate.parameters,
        extra_body:{dialect:'nested-audio'}}}] as any}),/MODEL_SETTINGS_EXTRA_BODY_INVALID/);
    const provider=voiceProviders[0]!,model=provider.models![0]!;
    for(const invalid of [{...model,voices:['bad voice']},{...model,transcription_model:undefined},
      {...model,dialect:'flat-smart-turn-internal-asr'}]){
      assert.throws(()=>authority.draft({principal_id:'owner',device_id:'qwen-voice-fixture'},
        {expected_revision:1,providers:[{...provider,models:[invalid]}] as any}),/MODEL_SETTINGS_PROVIDER_INVALID/);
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

test('stored voice settings and pending approval retain their effective values after migration',t=>{
  const home=mkdtempSync(join(tmpdir(),'qwen-voice-migrate-'));
  const actor={principal_id:'owner',device_id:'phone'},options={environment_id:'voice-migrate',master_key:Buffer.alloc(32,14)};
  let authority=ModelSettingsAuthority.open(home,options);
  t.after(()=>{authority.close();rmSync(home,{recursive:true,force:true});});
  const actual=n15Consumers(home).config.voice_frontend;
  const snapshot=voiceSettingsFromActual(n15Consumers(home).config as never,{frontend:'front',call:'call',tts:'tts'});
  const key=Buffer.alloc(24,9).toString('base64url');authority.bootstrap(snapshot,{front:key,call:key,tts:key});
  const draft=authority.draft(actor,{expected_revision:1,roles:[snapshot.roles[0]!]});
  const legacy=structuredClone(snapshot);
  for(const role of legacy.roles.filter(role=>role.id==='voice.frontend'||role.id==='call.qwen')){
    const provider=legacy.providers.find(provider=>provider.id===role.provider_ref)!,model=provider.models![0]!;
    role.parameters.extra_body={dialect:model.dialect,transcription_model:model.transcription_model};delete provider.models;
  }
  const imported=ModelSettingsAuthority.open(join(home,'import'),options);
  imported.bootstrap(legacy);
  assert.equal(imported.resolve('voice-migrate','owner','voice.frontend',1).dialect,actual.dialect);
  assert.equal(imported.resolve('voice-migrate','owner','call.qwen',1).transcription_model,actual.call!.transcription_model);
  imported.close();
  const saved=authority.readRevision(1),split=splitRevision({...saved,snapshot:legacy}),conflicting=structuredClone(legacy);
  conflicting.roles.find(role=>role.id==='call.qwen')!.parameters.extra_body!.dialect='flat-smart-turn';
  const conflict=splitRevision({...saved,snapshot:conflicting});
  authority.db.prepare('UPDATE model_revisions SET body=? WHERE revision=1').run(canonical(conflict.base));
  authority.db.prepare('UPDATE model_revision_extensions SET body=? WHERE revision=1').run(canonical(conflict.extension));
  const raw=JSON.parse((authority.db.prepare('SELECT body FROM model_drafts WHERE id=?').get(draft.draft_id) as {body:string}).body);
  raw.snapshot=legacy;raw.payload.roles=[legacy.roles[0]];
  raw.change_sha256=sha256(canonical({action:raw.action,payload:raw.payload,snapshot:raw.snapshot,versions:raw.versions}));
  const signed=canonical(raw);
  authority.db.prepare('UPDATE model_drafts SET body=? WHERE id=?').run(signed,draft.draft_id);
  const receipt=canonical({...authority.read(),providers:legacy.providers,roles:legacy.roles});
  authority.db.prepare('INSERT INTO model_receipts VALUES(?,?,?,?,?,?)').run(actor.principal_id,actor.device_id,'legacy-receipt',draft.draft_id,null,receipt);
  authority.close();
  assert.throws(()=>ModelSettingsAuthority.open(home,options),/MODEL_SETTINGS_VOICE_MIGRATION_CONFLICT/);
  const db=new DatabaseSync(join(home,'model-settings.sqlite3'));
  assert.equal((db.prepare('SELECT body FROM model_revision_extensions WHERE revision=1').get() as {body:string}).body,canonical(conflict.extension));
  db.prepare('UPDATE model_revision_extensions SET body=? WHERE revision=1').run(canonical(split.extension));db.close();
  authority=ModelSettingsAuthority.open(home,options);
  for(const [id,before] of [['voice.frontend',actual],['call.qwen',actual.call!]] as const){
    const route=authority.resolve('voice-migrate','owner',id,1);
    assert.equal(route.dialect,before.dialect);assert.equal(route.transcription_model,before.transcription_model);
    assert.equal(route.parameters.extra_body,undefined);
  }
  assert.equal((authority.db.prepare('SELECT body FROM model_drafts WHERE id=?').get(draft.draft_id) as {body:string}).body,signed);
  assert.equal((authority.db.prepare('SELECT body FROM model_receipts WHERE nonce=?').get('legacy-receipt') as {body:string}).body,receipt);
  assert.equal(authority.committedReceipt(actor,'legacy-receipt')!.roles.find(role=>role.id==='call.qwen')!.parameters.extra_body,undefined);
  assert.equal(authority.getDraft(actor,draft.draft_id).change_sha256,raw.change_sha256);
  assert.equal(authority.read().integrity,undefined);
  assert.equal(authority.commitDraft(actor,draft.draft_id,'voice-migration').desired,2);
});
