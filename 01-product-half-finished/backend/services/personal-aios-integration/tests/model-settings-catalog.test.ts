import {modelDestinationTransport} from '../src/model-settings-destination.ts';
import {modelSettingsPage} from '../src/model-settings-view.ts';
import {ModelUsage} from '../src/model-usage.ts';
import {createFormalWireAjv} from '../../../phase0/gateway/src/personal-aios-formal-text.ts';
import {modelSettingsWire} from '../../../phase0/gateway/src/personal-aios-model-settings-wire.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import type {ModelProvider} from '../src/model-settings-contract.ts';

const source={device_id:'phone',principal_id:'owner'},now=Date.parse('2026-10-24T12:00:00.000Z');
const provider:ModelProvider={id:'custom',display_name:'Custom',wire_protocol:'chat_completions',base_url:'https://127.0.0.1/v1',credential_ref:'custom',catalog_capability:'models'};
function fixture(t:test.TestContext,selected=provider){
 let usage:ModelUsage;
 const home=mkdtempSync(join(tmpdir(),'model-catalog-')),authority=ModelSettingsAuthority.open(home,{environment_id:'test',master_key:Buffer.alloc(32,7),now:()=>now,allow_private_hosts:['127.0.0.1'],probeUsage:()=>usage});
 usage=new ModelUsage(authority.db,{now:()=>now,notify:async()=>{}});
 t.after(()=>{authority.close();rmSync(home,{recursive:true,force:true});});
 authority.bootstrap({providers:[selected],roles:[]},{custom:'fake-current-key'});
 const draft=authority.keyDraft(source,{expected_revision:1,credential_ref:'custom',key:'fake-draft-key'});
 const read=(offset=0)=>authority.catalog(source,{draft_id:draft.draft_id,provider_ref:'custom',offset});
 return {home,authority,draft,read,usage};
}
test('catalog reads frozen provider and staged key server-side, pages IDs, and returns only safe provenance',async t=>{
 const f=fixture(t);let calls=0;
 t.mock.method(modelDestinationTransport,'request',async(url:URL,init:RequestInit)=>{
  calls++;assert.equal(url.href,'https://127.0.0.1/v1/models');assert.equal(init.method,undefined);
  assert.deepEqual(init.headers,{Authorization:'Bearer fake-draft-key'});
  return Response.json({data:Array.from({length:19},(_,i)=>({id:`vendor/model-${i}`,headers:{Authorization:'fake-draft-key'},secret:'fake-draft-key'}))});
 });
 const first=await f.read();assert.equal(first.status,'available');assert.equal(first.source,'provider_models_api');assert.equal(first.fetched_at,new Date(now).toISOString());
 assert.equal(first.credential_ref,'custom');assert.equal(first.credential_version,2);assert.equal(first.next_offset,16);assert.equal(first.models.length,16);
 const second=await f.read(first.next_offset!);assert.equal(second.models.length,3);assert.equal(second.next_offset,null);assert.equal(calls,2);
 assert.equal(f.authority.read().desired,1);assert.ok(!JSON.stringify(first).includes('fake-draft-key'));assert.ok(!JSON.stringify(first).includes('Authorization'));
 await assert.rejects(f.authority.catalog({...source,device_id:'other'},{draft_id:f.draft.draft_id,provider_ref:'custom'}),/MODEL_SETTINGS_DRAFT_SOURCE_MISMATCH/);
});
test('provider explicit no-list and model-list 404 are distinct from authorization and transport failures',async t=>{
 const f=fixture(t);let status=404;
 t.mock.method(modelDestinationTransport,'request',async()=>Response.json({error:{message:'fake-draft-key',headers:{Authorization:'fake-draft-key'}}},{status}));
 const missing=await f.read();assert.equal(missing.status,'unavailable');assert.equal(missing.source,'configured');assert.equal(missing.message,'服务商未提供模型列表，可填写模型 ID');
 status=401;const rejected=await f.read();assert.equal(rejected.status,'failed');assert.equal(rejected.safe_error,'MODEL_SETTINGS_CATALOG_FAILED');assert.equal(rejected.message,null);
 assert.ok(!JSON.stringify(rejected).includes('fake-draft-key'));
 const unavailable=fixture(t,{...provider,catalog_capability:'unavailable'});
 t.mock.method(modelDestinationTransport,'request',async()=>{assert.fail('no network when provider has no list');});
 assert.equal((await unavailable.read()).status,'unavailable');
});
test('Anthropic uses its native list headers and pagination; malformed or credential-echo payloads never leak',async t=>{
 const f=fixture(t,{...provider,wire_protocol:'anthropic_messages'});let calls=0;
 t.mock.method(modelDestinationTransport,'request',async(url:URL,init:RequestInit)=>{
  assert.deepEqual(init.headers,{'x-api-key':'fake-draft-key','anthropic-version':'2023-06-01'});calls++;
  if(calls===1)return Response.json({data:[{id:'model-a',display_name:'Model A'}],has_more:true,last_id:'model-a'});
  assert.equal(url.searchParams.get('after_id'),'model-a');return Response.json({data:[{id:'model-b'}],has_more:false});
 });
 assert.deepEqual((await f.read()).models,[{id:'model-a',display_name:'Model A',source:'provider_models_api'},{id:'model-b',source:'provider_models_api'}]);
 t.mock.method(modelDestinationTransport,'request',async()=>Response.json({data:[{id:'fake-draft-key'}]}));
 const invalid=await f.read();assert.equal(invalid.status,'failed');assert.deepEqual(invalid.models,[]);assert.ok(!JSON.stringify(invalid).includes('fake-draft-key'));
});

test('configured model options survive both provider draft paths and merge with or replace an unavailable catalog',async t=>{
 const f=fixture(t),models:NonNullable<ModelProvider['models']>=[{id:'shared',display_name:'Configured',purpose:'text',reasoning_efforts:['low','high'],thinking_toggle:true},
  {id:'configured-only',purpose:'vision',voices:['voice-a']}];
 const edited={...provider,models},draft=f.authority.draft(source,{expected_revision:1,providers:[edited]});
 f.authority.commitDraft(source,draft.draft_id,'models');
 assert.deepEqual(f.authority.read().providers[0]!.models,models);
 const keyDraft=f.authority.keyDraft(source,{expected_revision:2,credential_ref:'custom',key:'fixture-catalog-credential',provider:edited});
 const read=()=>f.authority.catalog(source,{draft_id:keyDraft.draft_id,provider_ref:'custom'});
 let status=200,data:Array<{id:string;display_name?:string}>=[{id:'shared',display_name:'API'},{id:'remote'}];
 t.mock.method(modelDestinationTransport,'request',async()=>Response.json({data},{status}));
 const merged=await read();assert.equal(merged.status,'available');assert.equal(merged.source,'provider_models_api');
 const wire=createFormalWireAjv().compile({$defs:modelSettingsWire.$defs,...modelSettingsWire.$defs.ms_catalog_result as object});
 assert.ok(wire(merged),JSON.stringify(wire.errors));
 assert.deepEqual(merged.models,[{...models[0],source:'configured'},{id:'remote',source:'provider_models_api'},{...models[1],source:'configured'}]);
 data=[];const empty=await read();assert.equal(empty.source,'provider_models_api');assert.equal(empty.models.length,2);
 status=404;const missing=await read();assert.equal(missing.status,'available');assert.equal(missing.source,'configured');assert.equal(missing.models.length,2);
 status=401;const failed=await read();assert.equal(failed.status,'available');assert.equal(failed.safe_error,'MODEL_SETTINGS_CATALOG_FAILED');assert.equal(failed.models.length,2);
 f.authority.commitDraft(source,keyDraft.draft_id,'models-with-key');
 assert.deepEqual(f.authority.read().providers[0]!.models,models);
 const reopened=ModelSettingsAuthority.open(f.home,{environment_id:'test',master_key:Buffer.alloc(32,7),now:()=>now,allow_private_hosts:['127.0.0.1']});
 try{assert.deepEqual(reopened.read().providers[0]!.models,models);}finally{reopened.close();}
});
test('a configured vision model serves both text and vision roles',t=>{
 const {authority}=fixture(t),roles=['brain','auxiliary.vision'].map(id=>({id,profile:'owner',provider_ref:'custom',
  model_id:'vision-model',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle' as const}));
 const draft=authority.draft(source,{expected_revision:1,providers:[{...provider,models:[{id:'vision-model',purpose:'vision'}]}],roles});
 authority.commitDraft(source,draft.draft_id,'shared-vision-model');
 for(const role of roles)assert.equal(authority.resolve('test','owner',role.id,2).model_id,'vision-model');
 assert.throws(()=>authority.draft(source,{expected_revision:2,providers:[{...provider,models:[{id:'vision-model',purpose:'text'}]}]}),
  /MODEL_SETTINGS_ROLE_MODEL_PURPOSE_INVALID/);
});
test('provider drafts fit the real settings page before they can be committed',t=>{
 const f=fixture(t),models=Array.from({length:120},(_,i)=>({id:`m${i}`,purpose:'text' as const,display_name:'xxxxx'}));
 const draft=f.authority.draft(source,{expected_revision:1,providers:[{...provider,models}]});
 const page=modelSettingsPage(f.authority,source,{draft_id:draft.draft_id},f.usage.summary(f.authority.environment_id,source.principal_id));
 assert.ok(Buffer.byteLength(JSON.stringify(page))<=8000);
 const prepared=f.authority.keyDraft(source,{expected_revision:1,credential_ref:provider.credential_ref!,key:'size-fixture',
  provider:{...provider,models},probe:{provider_ref:provider.id,model_id:'m0',parameters:{}}});
 const keyPage=modelSettingsPage(f.authority,source,{draft_id:prepared.draft_id},f.usage.summary(f.authority.environment_id,source.principal_id));
 assert.equal((keyPage.items.find(item=>item.kind==='provider')!.value as ModelProvider).models!.length,120);
 f.authority.commitDraft(source,draft.draft_id,'catalog-size');
 assert.equal(f.authority.read().providers[0]!.models!.length,120);
 const oversized={...provider,models:[{id:'large',purpose:'text' as const,display_name:'x'.repeat(7700)}]};
 assert.ok(Buffer.byteLength(JSON.stringify({kind:'provider',value:oversized}))<8000);
 assert.throws(()=>f.authority.draft(source,{expected_revision:2,providers:[oversized]}),/MODEL_SETTINGS_ROW_TOO_LARGE/);
 assert.throws(()=>f.authority.keyDraft(source,{expected_revision:2,credential_ref:provider.credential_ref!,key:'size-fixture',provider:oversized}),/MODEL_SETTINGS_ROW_TOO_LARGE/);
 assert.throws(()=>fixture(t,oversized),/MODEL_SETTINGS_ROW_TOO_LARGE/);
 assert.equal(f.authority.read().desired,2);
});
test('Unicode catalog pages stay under the formal byte budget',async t=>{
 const f=fixture(t);
 t.mock.method(modelDestinationTransport,'request',async()=>Response.json({data:Array.from({length:20},(_,i)=>({id:String(i)+'模'.repeat(190),display_name:'型'.repeat(200)}))}));
 const page=await f.read();assert.equal(page.status,'available');assert.ok(page.models.length<16);assert.ok(page.next_offset);assert.ok(Buffer.byteLength(JSON.stringify(page))<=8000);
});
