import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {validateModelSnapshot,type ModelSnapshot} from '../src/model-settings-contract.ts';

const actor={principal_id:'owner',device_id:'fixture'};
const live=(disabled=false):ModelSnapshot=>({providers:[{id:'live',display_name:'Live',wire_protocol:'openai_live',
  base_url:'https://api.openai.com/v1',credential_ref:'live-key'}],roles:[{id:'call.voice',profile:'owner',
  provider_ref:'live',model_id:'gpt-live-1',parameters:{voice:'cedar'},ordered_fallbacks:[],activation_boundary:'brain_idle',disabled}]});
function fixture(t:test.TestContext){
  const directory=mkdtempSync(join(tmpdir(),'live-authority-'));
  const authority=ModelSettingsAuthority.open(directory,{environment_id:'fixture',master_key:Buffer.alloc(32,11),activate:async()=>{}});
  t.after(()=>{authority.close();rmSync(directory,{recursive:true,force:true});});return authority;
}

test('PROBE_SETTINGS: Live provider with a null credential cannot enter a settings draft',t=>{
  const authority=fixture(t),snapshot=live();snapshot.providers[0]!.credential_ref=null;
  assert.throws(()=>authority.draft(actor,{expected_revision:0,...snapshot}),/MODEL_SETTINGS_CREDENTIAL_REQUIRED/);
  assert.equal(authority.read().desired,0);
});

test('Live confirmation requires a decryptable key and leaves the previous revision effective on failure',t=>{
  const authority=fixture(t);authority.bootstrap(live(true),{'live-key':'fixture-live-key'});
  const draft=authority.draft(actor,{expected_revision:1,roles:live().roles});
  authority.db.prepare("UPDATE model_credentials SET ciphertext='broken' WHERE ref='live-key'").run();
  assert.throws(()=>authority.commitDraft(actor,draft.draft_id,'enable'));
  assert.equal(authority.read().desired,1);assert.equal(authority.read().groups.brain.effective,1);
});

test('a read-only flag cannot waive the enabled Live credential requirement',t=>{
  const authority=fixture(t),snapshot=live();snapshot.roles[0]!.read_only=true;
  const draft=authority.draft(actor,{expected_revision:0,...snapshot});
  assert.throws(()=>authority.commitDraft(actor,draft.draft_id,'readonly'),/MODEL_SETTINGS_KEY_REENTRY_REQUIRED/);
  assert.equal(authority.read().desired,0);
});

test('PROBE_SETTINGS: egress proxy is accepted only for the Live protocol that consumes it',()=>{
  const snapshot=live();snapshot.providers[0]!.egress_proxy='https://relay.example:8443';
  assert.doesNotThrow(()=>validateModelSnapshot(snapshot));
  for(const protocol of ['chat_completions','codex_responses','anthropic_messages','local_onnx'] as const){
    const unsupported=structuredClone(snapshot);unsupported.providers[0]!.wire_protocol=protocol;unsupported.roles=[];
    assert.throws(()=>validateModelSnapshot(unsupported),/MODEL_SETTINGS_EGRESS_PROXY_UNSUPPORTED/,protocol);
    delete unsupported.providers[0]!.egress_proxy;
    assert.doesNotThrow(()=>validateModelSnapshot(unsupported));
  }
});

test('disabled Live setup may save its reference before key entry, but enabling waits for the key',async t=>{
  const authority=fixture(t),draft=authority.draft(actor,{expected_revision:0,...live(true)});
  authority.commitDraft(actor,draft.draft_id,'disabled');
  const enable=authority.draft(actor,{expected_revision:1,roles:live().roles});
  assert.throws(()=>authority.commitDraft(actor,enable.draft_id,'no-key'),/MODEL_SETTINGS_KEY_REENTRY_REQUIRED/);
  const key=authority.keyDraft(actor,{expected_revision:1,credential_ref:'live-key',key:'fixture-live-key'});
  authority.commitDraft(actor,key.draft_id,'key');
  const ready=authority.draft(actor,{expected_revision:2,roles:live().roles});
  authority.commitDraft(actor,ready.draft_id,'ready');await authority.activateIdle('brain',true);
  const route=authority.resolve('fixture','owner','call.voice',3);
  assert.equal(authority.credential({environment_id:'fixture',profile:'owner',revision:3,handle:route.credential_handle!}),'fixture-live-key');
});
