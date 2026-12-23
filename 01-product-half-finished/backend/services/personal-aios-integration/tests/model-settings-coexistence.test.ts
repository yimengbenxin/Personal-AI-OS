import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import type {ModelRole,ModelSnapshot} from '../src/model-settings-contract.ts';
import {resolveCallFront} from '../src/voice/model-selection.ts';
import {createFormalWireAjv} from '../../../phase0/gateway/src/personal-aios-formal-text.ts';
import {modelSettingsWire} from '../../../phase0/gateway/src/personal-aios-model-settings-wire.ts';

test('one settings revision preserves Live voice, executor tiers, OCR and client startup selections together',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'settings-coexistence-'));
  const authority=ModelSettingsAuthority.open(directory,{environment_id:'merge-test',master_key:Buffer.alloc(32,6),activate:async()=>{}});
  t.after(()=>{authority.close();rmSync(directory,{recursive:true,force:true});});
  const role=(id:string,profile:string,provider_ref:string,model_id:string,parameters:ModelRole['parameters']={},
    activation_boundary:ModelRole['activation_boundary']='brain_idle'):ModelRole=>
    ({id,profile,provider_ref,model_id,parameters,activation_boundary,ordered_fallbacks:[]});
  const snapshot:ModelSnapshot={providers:[
    {id:'text',display_name:'Text',wire_protocol:'chat_completions',base_url:'https://text.example/v1',credential_ref:'text-key'},
    {id:'live',display_name:'Live',wire_protocol:'openai_live',base_url:'https://live.example/v1',credential_ref:'live-key',egress_proxy:'https://proxy.example/'},
    {id:'local',display_name:'Installed',wire_protocol:'local_onnx',base_url:'',credential_ref:null},
    {id:'embedding',display_name:'Embedding',wire_protocol:'dashscope_embedding',base_url:'https://embedding.example/v1',credential_ref:'embedding-key'},
    {id:'video',display_name:'Video',wire_protocol:'vidu_component',base_url:'https://video.example/v1',credential_ref:'video-key'},
  ],roles:[
    role('brain','owner','text','text-v1',{extra_body:{thinking_budget:1024}}),
    role('call.voice','owner','live','gpt-live-1',{voice:'cedar'}),
    role('visual.embedding','owner','embedding','embedding-v1',{dimensions:1024}),
    role('video.generate','owner','video','video-v1'),
    ...['manager','executor','fast_agent','app_opener','structured_output'].map(name=>role('executor.fast.'+name,'executor','text','fast-v1')),
    role('executor.thorough','executor','text','thorough-v1'),
    ...['det','cls','rec'].map(part=>role('executor.ocr.'+part,'executor','local',part+'.onnx')),
    ...['apple','glasses'].map(client=>role('client.'+client+'.wakeword','owner','local','wake-v1',{},'client_restart')),
  ]};
  const validate=createFormalWireAjv().compile({$defs:modelSettingsWire.$defs,...modelSettingsWire.inputs.model_settings_draft!.definition as object});
  assert.equal(validate({operation:'model_settings_draft',control_id:'combined',request:{action:'commit',expected_revision:1,...snapshot,
    change_summary:'Preserve both settings feature sets'}}),true,
    JSON.stringify(validate.errors));
  const keys=Object.fromEntries(snapshot.providers.filter(provider=>provider.credential_ref).map(provider=>[provider.credential_ref!,'fixture-'+provider.id]));
  authority.bootstrap(snapshot,keys);
  const initial=authority.executorModels('fast'),live=resolveCallFront(authority,{instructions:'Fixture.'});
  const front=live.create({instructions:'Fixture.',onEvent:()=>{}});assert.equal(front.soundVoice?.voice,'cedar');front.close();
  assert.equal(initial.roles.manager!.model_id,'fast-v1');assert.equal('api_key' in initial.roles.manager!,false);
  assert.equal(authority.credential({environment_id:initial.environment_id,profile:initial.profile,revision:initial.revision,
    handle:initial.roles.manager!.credential_handle}),keys['text-key']);
  assert.equal(authority.executorModels('thorough').roles.executor!.model_id,'thorough-v1');
  assert.equal(initial.ocr.rec!.model_id,'rec.onnx');
  const changes=snapshot.roles.filter(value=>['brain','call.voice','executor.ocr.rec','client.apple.wakeword'].includes(value.id))
    .map(value=>value.id==='call.voice'?{...value,parameters:{voice:'marin'}}:
      {...value,model_id:value.id==='executor.ocr.rec'?'next-rec.onnx':value.id==='brain'?'text-v2':'wake-v2'});
  const draft=authority.draft({principal_id:'owner',device_id:'phone'},{expected_revision:1,roles:changes});
  authority.commitDraft({principal_id:'owner',device_id:'phone'},draft.draft_id,'combined-switch');
  assert.equal(resolveCallFront(authority,{instructions:'Fixture.'}).revision,live.revision);
  assert.equal(authority.executorModels('fast').ocr.rec!.model_id,'rec.onnx');
  await authority.activateIdle('brain',true);
  const revision=authority.read().groups.brain.effective;
  assert.equal(revision,2);const next=resolveCallFront(authority,{instructions:'Fixture.'}).create({instructions:'Fixture.',onEvent:()=>{}});assert.equal(next.soundVoice?.voice,'marin');next.close();
  assert.equal(authority.resolve(authority.environment_id,'owner','brain',revision).model_id,'text-v2');
  assert.deepEqual(authority.resolve(authority.environment_id,'owner','brain',revision).parameters.extra_body,{thinking_budget:1024});
  assert.equal(authority.resolve(authority.environment_id,'owner','visual.embedding',revision).parameters.dimensions,1024);
  assert.equal(authority.resolve(authority.environment_id,'owner','client.apple.wakeword',revision).model_id,'wake-v2');
  assert.equal(authority.resolve(authority.environment_id,'owner','client.glasses.wakeword',revision).model_id,'wake-v1');
  assert.equal(authority.executorModels('thorough').ocr.rec!.model_id,'next-rec.onnx');
  assert.equal(initial.ocr.rec!.model_id,'rec.onnx');
});
