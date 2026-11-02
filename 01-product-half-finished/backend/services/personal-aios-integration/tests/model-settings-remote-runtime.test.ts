import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {resolveModelSettingsVideo} from '../src/model-settings-video-runtime.ts';
import {fetchModelCatalog} from '../src/model-settings-catalog.ts';
import {probeModelConnection} from '../src/model-settings-probe.ts';
import {createViduLiveJournal} from '../../../phase0/gateway/src/vidu-live-journal.ts';

test('Vidu call pins settings and restart retirement uses its retained key after owner rotation',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'settings-video-')),path=join(directory,'lives.json');
  const options={environment_id:'fixture',master_key:Buffer.alloc(32,6),activate:async()=>{}};
  let authority=ModelSettingsAuthority.open(directory,options);
  const provider={id:'video',display_name:'Video',wire_protocol:'vidu_component' as const,base_url:'https://video.invalid',credential_ref:'video-key'};
  const role={id:'video.generate',profile:'owner',provider_ref:provider.id,model_id:'video-a',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle' as const};
  authority.bootstrap({providers:[provider],roles:[role]},{'video-key':'old-fixture-key'});
  const assets={provider:'vidu_component' as const,api_key_file:'/never-read',base_url:'https://ignored.invalid',component_model:'ignored',avatar_id:'avatar',action_library_id:'library'};
  const routes=()=>({retain:(id:string,revision:number)=>authority.retainVideoRoute(id,revision),release:(id:string)=>authority.releaseVideoRoute(id),
    key:(revision:number)=>resolveModelSettingsVideo(authority,assets,revision).apiKey});
  let journal=createViduLiveJournal(path,routes());
  try{
    const pinned=resolveModelSettingsVideo(authority,assets);
    assert.equal(pinned.configuration.component_model,'video-a');assert.equal(pinned.configuration.base_url,provider.base_url);
    journal.remember(pinned.configuration.base_url,'live-a');
    assert.throws(()=>journal.adoptLegacy(pinned.modelRevision,'https://wrong.invalid'),/LEGACY_ORIGIN_CONFLICT/);
    assert.equal(journal.legacySize,1);journal.adoptLegacy(pinned.modelRevision,pinned.configuration.base_url);
    assert.equal(journal.legacySize,0);
    const actor={principal_id:'owner',device_id:'phone'};
    let draft=authority.draft(actor,{expected_revision:1,roles:[{...role,model_id:'video-b'}]});authority.commitDraft(actor,draft.draft_id,'model-change');
    await authority.activateIdle('brain',true);
    draft=authority.keyDraft(actor,{expected_revision:2,credential_ref:'video-key',key:'new-fixture-key'});authority.commitDraft(actor,draft.draft_id,'key-change');
    await authority.activateIdle('brain',true);
    assert.equal(resolveModelSettingsVideo(authority,assets).apiKey,'new-fixture-key');
    assert.equal(resolveModelSettingsVideo(authority,assets).configuration.component_model,'video-b');
    assert.equal(pinned.apiKey,'old-fixture-key');
    await journal.stop();authority.close();authority=ModelSettingsAuthority.open(directory,options);
    journal=createViduLiveJournal(path,routes());
    const headers:string[]=[];
    await journal.reconcile({apiKey:'unused-current-key',connect:()=>({readyState:3}) as never,fetch:async(url,init)=>{
      assert.equal(String(url),'https://video.invalid/live/v1/lives/live-a');headers.push((init!.headers as Record<string,string>).Authorization!);
      return Response.json({live:{status:'ended',billed_seconds:1,credits_cost:1}});}});
    assert.deepEqual(headers,['Token old-fixture-key']);assert.equal(journal.size,0);
    assert.equal(authority.db.prepare("SELECT count(*) n FROM model_activation_leases WHERE name LIKE 'video:%'").get()!.n,0);
    assert.equal(readFileSync(path,'utf8'),'[]');
    assert.equal(resolveModelSettingsVideo(authority,assets).apiKey,'new-fixture-key');
  }finally{await journal.stop();authority.close();rmSync(directory,{recursive:true,force:true});}
});

test('unsupported inference probes reject embedding and billed video before outbound transport',async()=>{
  for(const wire_protocol of ['dashscope_embedding','vidu_component'] as const){
    const provider={id:'fixture',display_name:'fixture',wire_protocol,base_url:'https://never-resolve.invalid',credential_ref:null};
    await assert.rejects(probeModelConnection({provider,model_id:'fixture',parameters:{},key:''}),/PROBE_PROTOCOL_UNSUPPORTED/);
    assert.equal((await fetchModelCatalog({provider,key:''})).status,'unavailable');
  }
});
