import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {openModelSettingsResources} from '../src/model-settings-resources.ts';
import {modelSettingsState} from '../src/model-settings-view.ts';
import {authorityCallTurns} from '../src/model-settings-voice-runtime.ts';
import {parseCallTurnConfiguration} from '../src/voice/turn-model.mjs';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';

/** The owner can always change his call voice; the thinking sound plays only on the voice it was rendered for. */
const tracked=parseCallTurnConfiguration(JSON.parse(readFileSync(new URL('../../../../../deploy/cloud/cloud.json',import.meta.url),'utf8')
  .replaceAll('${PAIOS_MODEL_ROOT}','/opt/paios-models')).voice_frontend.call.turn_manager);
const actor={principal_id:'owner',device_id:'phone'};
const snapshot:ModelSnapshot={providers:[{id:'dashscope-call',display_name:'DashScope 通话',wire_protocol:'dashscope_realtime',
  base_url:'wss://dashscope.invalid/api-ws/v1/realtime',region:'cn-beijing',credential_ref:'dashscope'}],
roles:[{id:'call.qwen',profile:'owner',provider_ref:'dashscope-call',model_id:'qwen3.8-omni-flash-realtime',
  parameters:{voice:'longanlingxin',extra_body:{dialect:'nested-audio',transcription_model:'qwen3-asr-flash'}},
  ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
const sound=new Int16Array(480).fill(3);

function open(turns=tracked){
  const directory=mkdtempSync(join(tmpdir(),'call-thinking-sound-')),master=join(directory,'master.key');
  writeFileSync(master,Buffer.alloc(32,9),{mode:0o600});
  const config={environment_id:'thinking-fixture',master_key_file:master,service_key_file:join(directory,'service.key'),
    projection_dir:join(directory,'projections')};
  const seed=ModelSettingsAuthority.open(join(directory,'model-settings'),{environment_id:'thinking-fixture',master_key_file:master});
  seed.bootstrap(snapshot,{dashscope:'fixture-dashscope-key'});seed.close();
  const resources=openModelSettingsResources(directory,config,'http://127.0.0.1:9','fixture-service-token-24chars',turns);
  return {resources,close:async()=>{await resources.close();rmSync(directory,{recursive:true,force:true});}};
}
const changeVoice=(authority:ModelSettingsAuthority,voice:string)=>{
  const draft=authority.draft(actor,{expected_revision:authority.read().desired,
    roles:[{...snapshot.roles[0]!,parameters:{...snapshot.roles[0]!.parameters,voice}}]});
  authority.commitDraft(actor,draft.draft_id,`voice-${voice}-${authority.read().desired}`);
};
// Calls open on the effective revision; this fixture has no native runtime, so the brain group is made current directly.
const takeEffect=(authority:ModelSettingsAuthority)=>
  authority.db.prepare("UPDATE model_groups SET effective=desired,status='ready',error=NULL WHERE name='brain'").run();

test('a call voice change saves while the thinking sound is on; calls on it run without the sound and switching back restores it',async()=>{
  assert.equal(tracked.enabled,true,'production enables the thinking sound');
  const {resources,close}=open();
  try{
    const authority=resources.authority,turns=authorityCallTurns(authority,tracked,async()=>1,sound);
    assert.equal(modelSettingsState(authority).notices,undefined,'the voice the sound was rendered for needs no note');
    assert.equal(turns.thinking,sound);
    changeVoice(authority,'Cherry');
    assert.equal(authority.read().desired,2,'the owner\'s voice change is saved');
    assert.deepEqual(modelSettingsState(authority).notices,[{code:'CALL_THINKING_SOUND_OFF',
      text:'新的通话声音还没有思考提示音，通话里暂时不放；换回原来的声音会恢复。'}]);
    takeEffect(authority);
    assert.equal(turns.thinking,undefined,'a call opened on Cherry runs without the sound');
    changeVoice(authority,'longanlingxin');takeEffect(authority);
    assert.equal(modelSettingsState(authority).notices,undefined);
    assert.equal(turns.thinking,sound,'switching back restores the sound');
  }finally{await close();}
});

test('without an enabled thinking sound a voice change carries no note and calls have no sound',async()=>{
  const off={...tracked,enabled:false};
  const {resources,close}=open(off);
  try{
    changeVoice(resources.authority,'Cherry');takeEffect(resources.authority);
    assert.equal(modelSettingsState(resources.authority).notices,undefined);
    assert.equal(authorityCallTurns(resources.authority,off,async()=>1,sound).thinking,undefined);
  }finally{await close();}
});
