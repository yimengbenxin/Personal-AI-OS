import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {ModelUsage} from '../src/model-usage.ts';
import {modelDestinationTransport} from '../src/model-settings-destination.ts';

for(const echo of ['key','decorated','encoded','base64','base64url','hex','unexpected-model','other-fields'] as const){
  test(`probe output rejects upstream ${echo} before settings or receipts receive it`,async t=>{
    const home=mkdtempSync(join(tmpdir(),'model-probe-safety-')),key='synthetic/probe+credential';let usage:ModelUsage;
    const authority=ModelSettingsAuthority.open(home,{environment_id:'fixture',master_key:Buffer.alloc(32,8),
      allow_private_hosts:['127.0.0.1'],probeUsage:()=>usage});
    t.after(()=>{authority.close();rmSync(home,{recursive:true,force:true});});
    usage=new ModelUsage(authority.db,{notify:async()=>{}});
    const snapshot={providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions' as const,
      base_url:'https://127.0.0.1/v1',credential_ref:'fixture-key'}],roles:[{id:'brain',profile:'owner',
      provider_ref:'fixture',model_id:'requested-model',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle' as const}]};
    authority.bootstrap(snapshot,{'fixture-key':key});
    const model=echo==='key'?key:echo==='decorated'?`model-${key}`:echo==='encoded'?encodeURIComponent(key):
      echo==='base64'?Buffer.from(key).toString('base64'):echo==='base64url'?Buffer.from(key).toString('base64url'):
      echo==='hex'?Buffer.from(key).toString('hex'):
      echo==='unexpected-model'?'unapproved-model':'requested-model';
    t.mock.method(modelDestinationTransport,'request',async()=>Response.json({model,
      usage:{prompt_tokens:key,completion_tokens:1,[key]:1,prompt_tokens_details:{cached_tokens:key}},
      error:{code:key},id:key,choices:[{message:{content:key}}]}));
    const actor={principal_id:'owner',device_id:'phone'},draft=authority.draft(actor,{expected_revision:1,...snapshot});
    const result=await authority.testConnection(actor,{draft_id:draft.draft_id,profile:'owner',role:'brain'});
    assert.deepEqual(result.usage,{completion_tokens:1});
    if(echo==='other-fields'||echo==='unexpected-model'){
      assert.equal(result.status,'passed');
      assert.equal(result.actual_model,echo==='other-fields'?'requested-model':null);
      assert.equal(result.model_verification,echo==='other-fields'?'exact':'uncertain');
    }else{
      assert.equal(result.status,'failed');assert.equal(result.actual_model,null);
      assert.equal(result.safe_error,'MODEL_SETTINGS_PROBE_FAILED');
    }
    for(const forbidden of [key,encodeURIComponent(key),Buffer.from(key).toString('base64'),
      Buffer.from(key).toString('base64url'),Buffer.from(key).toString('hex')]){
      assert.ok(!JSON.stringify(result).includes(forbidden));
      assert.ok(!JSON.stringify(usage.recentAttempts('fixture','owner')).includes(forbidden));
      assert.ok(!readFileSync(join(home,'model-settings.sqlite3')).includes(Buffer.from(forbidden)));
    }
  });
}
