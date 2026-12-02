import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import dns from 'node:dns/promises';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {handleModelSettingsHttp} from '../src/model-settings-http.ts';
import {loadModelSettingsImport} from '../src/model-settings-import.ts';
import {modelDestinationTransport} from '../src/model-settings-destination.ts';
import {projectModelSettings} from '../src/model-settings-projection.ts';
import type {PersonalAIOSRuntime} from '../src/runtime.ts';

const actor={principal_id:'owner',device_id:'phone'},token='fixture-service'.repeat(3);
const names=['manager','executor','fast_agent','app_opener','structured_output'];
function fixture(legacy=false,activate:()=>Promise<void>=async()=>{},visionFallback=false,missingBackup=false){
  const home=mkdtempSync(join(tmpdir(),'settings-executor-'));
  const authority=ModelSettingsAuthority.open(home,{environment_id:'test',master_key:Buffer.alloc(32,7),activate});
  const snapshot=loadModelSettingsImport(new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url));
  if(visionFallback){
    snapshot.providers.push({id:'qwen-fixture',display_name:'Qwen',wire_protocol:'chat_completions',
      base_url:'https://qwen-fixture.example/v1',credential_ref:'dashscope'});
    for(const profile of ['owner','workshop'])Object.assign(snapshot.roles.find(role=>role.profile===profile&&role.id==='auxiliary.vision')!,{
      provider_ref:'opencode-paios',model_id:'glm-5.3-flash',ordered_fallbacks:[{provider_ref:'qwen-fixture',model_id:'qwen3-vl-plus',parameters:{max_output_tokens:8192}}]});
  }
  if(legacy)for(const role of snapshot.roles.filter(role=>role.profile==='executor'&&!role.id.startsWith('executor.ocr.'))){
    role.read_only=true;role.activation_boundary='read_only';
    if(role.id==='executor.thorough'){
      role.provider_ref='siliconflow-paios';role.model_id='production-thorough';
      role.parameters={temperature:0.2,thinking:{enabled:true,budget:1024}};
    }
  }
  authority.bootstrap(snapshot,{deepseek:'fake-deepseek',opencode:'fake-opencode',siliconflow:'fake-siliconflow',
    ...(missingBackup?{}:{dashscope:'fake-dashscope'})});
  return {authority,snapshot,close(){authority.close();rmSync(home,{recursive:true,force:true});}};
}

test('missing vision backup credential does not disable the primary model projection',t=>{
  const f=fixture(false,async()=>{},true,true);t.after(f.close);
  for(const [profile,group] of [['owner','brain'],['workshop','build']] as const){
    const projection=projectModelSettings(f.authority,profile,1,group);
    assert.equal(projection.configured,true);
    const vision=(projection.config.auxiliary as {vision:{fallback_chain:unknown[]}}).vision;
    assert.deepEqual(vision.fallback_chain,[]);
    assert.equal(f.authority.resolve('test',profile,'auxiliary.vision',1).ordered_fallbacks[0]!.model_id,'qwen3-vl-plus');
  }
});

test('other vision protocols keep their existing native route',t=>{
  const f=fixture();t.after(f.close);
  const role=f.snapshot.roles.find(value=>value.profile==='owner'&&value.id==='auxiliary.vision')!;
  const draft=f.authority.draft(actor,{expected_revision:1,providers:[{id:'other-vision',display_name:'Other',
    wire_protocol:'anthropic_messages',base_url:'https://other.example/v1',credential_ref:null}],
    roles:[{...role,ordered_fallbacks:[{provider_ref:'other-vision',model_id:'other',parameters:{}}]}]});
  f.authority.commitDraft(actor,draft.draft_id,'vision-protocol');
  const vision=(projectModelSettings(f.authority,'owner',2,'brain').config.auxiliary as {vision:{fallback_chain:Array<{model:string}>;platform_vision?:boolean}}).vision;
  assert.equal(vision.platform_vision,undefined);assert.equal(vision.fallback_chain[0]!.model,'other');
});

test('workshop vision uses its saved fallback on provider 500 and keeps image and attempt identity',async t=>{
  const f=fixture(false,async()=>{},true);t.after(f.close);
  const attempts:Record<string,unknown>[]=[],wire:{model:string;messages:unknown;response_format:unknown;affinity?:string}[]=[];
  t.mock.method(dns,'lookup',async()=>[{address:'93.184.216.34',family:4}] as any);
  let outcome=500,slow=false,broken=false,stalledBody=false,brokenStream=false,unfinished=false,oversized=false,primarySuccess=false;
  t.mock.method(modelDestinationTransport,'request',async(_url:string|URL,options:Parameters<typeof modelDestinationTransport.request>[1])=>{
    const body=JSON.parse(options.body!) as {model:string;messages:unknown;response_format:unknown;stream?:boolean};
    wire.push({...body,...(options.headers['x-opencode-session']?{affinity:options.headers['x-opencode-session']}:{})});
    if(body.model==='glm-5.3-flash'&&!options.headers['x-opencode-session'])
      return Response.json({error:{type:'MissingSessionID'}},{status:400});
    if(slow&&body.model==='glm-5.3-flash')await new Promise<void>((_resolve,reject)=>{
      options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true});
    });
    if(broken&&body.model==='glm-5.3-flash')return new Response(new ReadableStream({start(controller){
      controller.error(new Error('provider body interrupted'));
    }}));
    if(stalledBody&&body.model==='glm-5.3-flash')return new Response(new ReadableStream({start(controller){
      options.signal.addEventListener('abort',()=>controller.error(options.signal.reason),{once:true});
    }}));
    if(brokenStream&&body.model==='glm-5.3-flash'){
      let first=true;
      return new Response(new ReadableStream({pull(controller){
        if(first){first=false;controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));}
        else controller.error(new Error('provider stream interrupted'));
      }}));
    }
    if(unfinished&&body.model==='glm-5.3-flash')return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    if(oversized&&body.model==='glm-5.3-flash')return new Response(new Uint8Array(1024*1024+1));
    if(body.stream)return new Response('data: {"choices":[{"delta":{"content":"fallback"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    if(primarySuccess&&body.model==='glm-5.3-flash')return Response.json({model:body.model,choices:[{message:{content:'image'}}]});
    return body.model==='glm-5.3-flash'?Response.json({error:{message:'synthetic'}},{status:outcome}):
      Response.json({model:body.model,choices:[{message:{content:'{"caption":"desk"}'}}]});
  });
  let pauseStart:Promise<void>|undefined,pauseFailure:Promise<void>|undefined,started=()=>{},failed=()=>{},failureRecorded=()=>{},cancelled=()=>{},closed=()=>{};
  const runtime={modelSettingsAuthority:f.authority,recordModelWireAttempt:async (fact:Record<string,unknown>)=>{
    attempts.push(fact);
    if(fact.status==='started'&&pauseStart){started();await pauseStart;}
    if(fact.status==='failed'&&pauseFailure){failed();await pauseFailure;failureRecorded();}
    if(fact.status==='cancelled')cancelled();
  }} as unknown as PersonalAIOSRuntime;
  const server=createServer((request,response)=>{response.once('close',()=>closed());void handleModelSettingsHttp(request,response,runtime,token,1024*1024);});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const url=`http://127.0.0.1:${address.port}/internal/model-settings/vision`;
  const input={messages:[{role:'user',content:[{type:'text',text:'Describe this picture'},
    {type:'image_url',image_url:{url:'data:image/png;base64,aW1hZ2U='}}]}],
    response_format:{type:'json_object'},stream:false};
  const body={binding:{environment_id:'test',profile:'workshop',revision:1,group:'build'},timeout_ms:undefined as number|undefined,
    context:{role:'auxiliary.vision',run_id:'run',session_id:'session',request_id:'request'},input};
  const call=(authorization=`Bearer ${token}`)=>fetch(url,{method:'POST',headers:{authorization,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await call('Bearer denied')).status,401);assert.equal(wire.length,0);
  primarySuccess=true;
  for(let i=0;i<2;i++)assert.equal((await call()).status,200);
  assert.deepEqual(wire.map(value=>value.affinity),['session','session']);
  wire.length=0;body.context.session_id='';
  assert.equal((await call()).status,200);assert.equal(wire[0]!.affinity,'run');
  wire.length=0;body.context.session_id='session';primarySuccess=false;
  const response=await call();assert.equal(response.status,200);
  assert.equal((await response.json() as {model:string}).model,'qwen3-vl-plus');
  assert.deepEqual(wire.map(value=>value.model),['glm-5.3-flash','qwen3-vl-plus']);
  assert.equal(wire[0]!.affinity,'session');assert.equal(wire[1]!.affinity,undefined);
  assert.ok(wire.every(value=>JSON.stringify(value.messages)===JSON.stringify(input.messages)&&
    JSON.stringify(value.response_format)===JSON.stringify(input.response_format)));
  const metadata=JSON.parse(Buffer.from(response.headers.get('x-paios-vision-attempts')!,'base64url').toString());
  assert.equal(attempts.length,1);assert.equal(attempts[0]!.provider_id,'opencode-paios');
  assert.equal(metadata.failed[0].status,'failed');assert.equal(metadata.selected.provider_id,'qwen-fixture');
  wire.length=0;outcome=200;
  const malformed=await call();assert.equal((await malformed.json() as {model:string}).model,'qwen3-vl-plus');
  assert.deepEqual(wire.map(value=>value.model),['glm-5.3-flash','qwen3-vl-plus']);
  wire.length=0;broken=true;
  const interruptedBody=await call();assert.equal((await interruptedBody.json() as {model:string}).model,'qwen3-vl-plus');
  assert.deepEqual(wire.map(value=>value.model),['glm-5.3-flash','qwen3-vl-plus']);
  wire.length=0;attempts.length=0;broken=false;stalledBody=true;body.timeout_ms=500;
  const delayed=await call();assert.equal((await delayed.json() as {model:string}).model,'qwen3-vl-plus');
  assert.deepEqual(wire.map(value=>value.model),['glm-5.3-flash','qwen3-vl-plus']);
  assert.equal(attempts[0]!.fallback_reason,'timeout');stalledBody=false;body.timeout_ms=undefined;
  wire.length=0;attempts.length=0;outcome=200;input.stream=true;brokenStream=true;
  const stream=await call();assert.match(await stream.text(),/fallback/u);
  assert.deepEqual(wire.map(value=>value.model),['glm-5.3-flash','qwen3-vl-plus']);
  wire.length=0;brokenStream=false;unfinished=true;
  assert.match(await (await call()).text(),/fallback/u);
  assert.deepEqual(wire.map(value=>value.model),['glm-5.3-flash','qwen3-vl-plus']);
  wire.length=0;unfinished=false;oversized=true;
  assert.match(await (await call()).text(),/fallback/u);
  assert.deepEqual(wire.map(value=>value.model),['glm-5.3-flash','qwen3-vl-plus']);
  input.stream=false;oversized=false;
  wire.length=0;attempts.length=0;outcome=408;
  const timeout=await call();assert.equal((await timeout.json() as {model:string}).model,'qwen3-vl-plus');
  assert.deepEqual(wire.map(value=>value.model),['glm-5.3-flash','qwen3-vl-plus']);
  assert.equal(attempts[0]!.fallback_reason,'timeout');
  wire.length=0;outcome=400;
  assert.equal((await call()).status,200);assert.deepEqual(wire.map(value=>value.model),['glm-5.3-flash','qwen3-vl-plus']);
  const role=f.snapshot.roles.find(value=>value.profile==='workshop'&&value.id==='auxiliary.vision')!;
  const draft=f.authority.draft(actor,{expected_revision:1,roles:[{...role,ordered_fallbacks:[]}]});
  f.authority.commitDraft(actor,draft.draft_id,'no-vision-fallback');
  wire.length=0;body.binding.revision=2;
  assert.equal((await call()).status,400);assert.deepEqual(wire.map(value=>value.model),['glm-5.3-flash']);
  body.binding.revision=1;
  wire.length=0;attempts.length=0;outcome=500;
  body.binding.profile='owner';body.binding.group='brain';
  Object.assign(body.context,{source_context:{kind:'run',run_id:'run',session_id:'session',principal_id:'owner',processed_event_id:'event'}});
  const owner=await call();assert.equal(owner.status,200);await owner.text();
  assert.ok(wire.every(value=>JSON.stringify(value.messages)===JSON.stringify(input.messages)));
  assert.deepEqual(attempts.map(fact=>[fact.provider_id,fact.status]),[
    ['opencode-paios','started'],['opencode-paios','failed'],['qwen-fixture','started']]);
  const selected=JSON.parse(Buffer.from(owner.headers.get('x-paios-vision-attempts')!,'base64url').toString()).selected;
  assert.equal(selected.provider_id,'qwen-fixture');assert.equal(selected.phase,'terminal');
  wire.length=0;attempts.length=0;slow=true;body.timeout_ms=500;
  assert.equal((await call()).status,200);
  assert.deepEqual(wire.map(value=>value.model),['glm-5.3-flash','qwen3-vl-plus']);
  assert.equal(attempts[1]!.fallback_reason,'timeout');
  slow=false;body.timeout_ms=undefined;
  wire.length=0;attempts.length=0;
  let resume=()=>{};
  pauseStart=new Promise<void>(resolve=>{resume=resolve;});
  const startSignal=new Promise<void>(resolve=>{started=resolve;}),cancelSignal=new Promise<void>(resolve=>{cancelled=resolve;}),
    closeSignal=new Promise<void>(resolve=>{closed=resolve;}),controller=new AbortController();
  const interrupted=fetch(url,{method:'POST',headers:{authorization:`Bearer ${token}`,'Content-Type':'application/json'},
    body:JSON.stringify(body),signal:controller.signal}).catch(error=>error);
  await startSignal;controller.abort();await interrupted;await closeSignal;resume();await cancelSignal;
  assert.deepEqual(attempts.map(fact=>fact.status),['started','cancelled']);assert.equal(wire.length,0);
  attempts.length=0;pauseStart=undefined;
  pauseFailure=new Promise<void>(resolve=>{resume=resolve;});
  const failSignal=new Promise<void>(resolve=>{failed=resolve;}),recordSignal=new Promise<void>(resolve=>{failureRecorded=resolve;}),
    secondClose=new Promise<void>(resolve=>{closed=resolve;}),secondController=new AbortController();
  const failedRequest=fetch(url,{method:'POST',headers:{authorization:`Bearer ${token}`,'Content-Type':'application/json'},
    body:JSON.stringify(body),signal:secondController.signal}).catch(error=>error);
  await failSignal;secondController.abort();await failedRequest;await secondClose;resume();await recordSignal;
  assert.deepEqual(attempts.map(fact=>fact.status),['started','failed']);
});
test('Mac first import supplies both phone executor tiers through the authority vault',t=>{
  const source=new URL('../../../../../deploy/mac-product/model-settings-import.example.json',import.meta.url);
  if(!existsSync(source)){t.skip('Requires the separately supplied Mac model-settings import');return;}
  const home=mkdtempSync(join(tmpdir(),'mac-executor-seed-'));
  const mac=ModelSettingsAuthority.open(home,{environment_id:'test',master_key:Buffer.alloc(32,7)});
  t.after(()=>{mac.close();rmSync(home,{recursive:true,force:true});});
  const imported=loadModelSettingsImport(source);
  mac.bootstrap(imported,{deepseek:'fake-deepseek',siliconflow:'fake-siliconflow'});
  for(const tier of ['fast','thorough'] as const){
    const actual=mac.executorModels(tier);
    for(const name of names){
      const role=imported.roles.find(role=>role.profile==='executor'&&role.id===(tier==='fast'?`executor.fast.${name}`:'executor.thorough'))!;
      const baseline=imported.providers.find(provider=>provider.id===role.provider_ref)!;
      const route=actual.roles[name]!;
      assert.equal(route.model_id,role.model_id);assert.deepEqual(route.parameters,role.parameters);
      assert.equal(route.provider.base_url,baseline.base_url);assert.equal(route.provider.wire_protocol,baseline.wire_protocol);
    }
  }
});
test('OCR settings use the same effective executor revision without credentials or fallback',async t=>{
  const f=fixture();t.after(f.close);
  const initial=f.authority.executorModels('fast') as any;
  assert.deepEqual(Object.keys(initial.ocr),['det','cls','rec']);
  for(const route of Object.values(initial.ocr) as any[]){
    assert.equal(route.provider.wire_protocol,'local_onnx');assert.equal(route.api_key,undefined);
  }
  const role=f.snapshot.roles.find(role=>role.id==='executor.ocr.rec')!;
  const draft=f.authority.draft(actor,{expected_revision:1,roles:[{...role,model_id:'installed-alternative.onnx'}]});
  f.authority.commitDraft(actor,draft.draft_id,'ocr-switch');
  assert.equal((f.authority.executorModels('fast') as any).ocr.rec.model_id,initial.ocr.rec.model_id);
  await f.authority.activateIdle('brain',true);
  assert.equal((f.authority.executorModels('thorough') as any).ocr.rec.model_id,'installed-alternative.onnx');
  assert.notEqual(initial.ocr.rec.model_id,'installed-alternative.onnx');
  const disable=f.authority.draft(actor,{expected_revision:2,roles:[{...role,disabled:true}]});
  f.authority.commitDraft(actor,disable.draft_id,'ocr-disabled');await f.authority.activateIdle('brain',true);
  assert.throws(()=>f.authority.executorModels('fast'),/MODEL_SETTINGS_EXECUTOR_OCR_UNSUPPORTED/);
});
test('executor read-only mirror upgrade preserves persisted choices and remains a CAS settings commit',async()=>{
  const f=fixture(true);try{
    // A deployed N15 authority may have different providers/models than the new-image import example.
    const legacy=f.snapshot.roles.filter(role=>role.profile==='executor'&&!role.id.startsWith('executor.ocr.'));
    const actual={providers:f.snapshot.providers,roles:legacy.map(({read_only,activation_boundary,...role})=>({...role,activation_boundary:'brain_idle' as const,
      ...(role.id==='executor.thorough'?{parameters:{temperature:0.2,extra_body:{thinking_budget:1024}}}:{})}))};
    actual.providers=actual.providers.filter(provider=>actual.roles.some(role=>role.provider_ref===provider.id));
    const draft=f.authority.executorSettingsDraft(actor,1,actual);
    assert.equal(f.authority.read().desired,1);
    f.authority.commitDraft(actor,draft.draft_id,'upgrade');
    assert.equal(f.authority.read().groups.brain.effective,1);
    const upgraded=f.authority.readRevision(2).snapshot.roles.filter(role=>role.profile==='executor'&&!role.id.startsWith('executor.ocr.'));
    assert.deepEqual(upgraded,legacy.map(({read_only,activation_boundary,...role})=>({...role,activation_boundary:'brain_idle',
      ...(role.id==='executor.thorough'?{parameters:{temperature:0.2,extra_body:{thinking_budget:1024}}}:{})})));
    assert.throws(()=>f.authority.executorSettingsDraft(actor,1,actual),/MODEL_SETTINGS_REVISION_CONFLICT/);
    assert.throws(()=>f.authority.executorSettingsDraft(actor,2),/MODEL_SETTINGS_ACTUAL_SOURCE_REQUIRED/);
    await f.authority.activateIdle('brain',true);
    const role=upgraded.find(role=>role.id==='executor.thorough')!;
    const change=f.authority.draft(actor,{expected_revision:2,roles:[{...role,model_id:'owner-selected'}]});
    f.authority.commitDraft(actor,change.draft_id,'owner-change');
    assert.equal(f.authority.resolve('test','executor',role.id,3).model_id,'owner-selected');
  }finally{f.close();}
});

test('executor service returns handle-only routes and reveals a key only through its scoped credential route',async t=>{
  const f=fixture();t.after(f.close);
  const runtime={modelSettingsAuthority:f.authority} as PersonalAIOSRuntime;
  const server=createServer((request,response)=>{void handleModelSettingsHttp(request,response,runtime,token,65536);});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const request=(path:string,body:unknown,authorization=`Bearer ${token}`)=>fetch(`http://127.0.0.1:${address.port}/internal/model-settings/${path}`,{
    method:'POST',headers:{authorization,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const resolve=(tier:string,authorization=`Bearer ${token}`)=>request('executor',{tier},authorization);
  const reveal=(body:unknown,authorization=`Bearer ${token}`)=>request('credential',body,authorization);
  assert.equal((await resolve('fast','Bearer denied')).status,401);
  assert.equal((await resolve('unknown')).status,400);
  assert.equal((await request('routes',{profile:'owner',group:'brain'},'Bearer denied')).status,401);
  assert.equal((await request('routes',{profile:'owner',group:'unknown'})).status,400);
  const routesResponse=await request('routes',{profile:'owner',group:'brain'});
  assert.equal(routesResponse.status,200);
  const routes=await routesResponse.json() as any;
  assert.deepEqual(routes,f.authority.effectiveRoutes('owner','brain'));
  assert.equal(JSON.stringify(routes).includes('fake-'),false);
  const fastResponse=await resolve('fast');assert.equal(fastResponse.status,200);
  const fast=await fastResponse.json() as any;
  assert.equal(fast.profile,'executor');assert.equal(fast.revision,1);
  assert.deepEqual(Object.keys(fast.roles),names);
  for(const name of names){
    const route=fast.roles[name];assert.equal(route.model_id,'deepseek-flash');
    assert.equal(Object.hasOwn(route,'api_key'),false);
    assert.equal(route.credential_version,1);
    assert.equal(typeof route.credential_handle,'string');
  }
  assert.equal(JSON.stringify(fast).includes('fake-deepseek'),false);
  assert.equal(JSON.stringify(fast).includes('fake-opencode'),false);
  const deep=await (await resolve('thorough')).json() as any;
  for(const name of names){
    assert.equal(deep.roles[name].model_id,'glm-5.3-flash');
    assert.equal(Object.hasOwn(deep.roles[name],'api_key'),false);
    assert.equal(deep.roles[name].credential_version,1);
  }
  assert.equal(JSON.stringify(deep).includes('fake-opencode'),false);
  const deepHandle=deep.roles.executor.credential_handle;
  const credentialInput={environment_id:deep.environment_id,profile:deep.profile,revision:deep.revision,handle:deepHandle};
  assert.equal((await reveal(credentialInput,'Bearer denied')).status,401);
  assert.deepEqual(await (await reveal(credentialInput)).json(),{key:'fake-opencode'});
  for(const changes of [{environment_id:'other'},{profile:'owner'},{revision:999},{handle:'unknown-handle'}]){
    const denied=await reveal({...credentialInput,...changes});
    assert.equal(denied.ok,false,`credential scope unexpectedly accepted ${Object.keys(changes)[0]}`);
  }
  const provider={id:'new-provider',display_name:'Compatible provider',wire_protocol:'chat_completions' as const,
    base_url:'https://unlisted.example/v9',credential_ref:'new-key'};
  const key=f.authority.keyDraft(actor,{expected_revision:1,credential_ref:'new-key',key:'fake-next-key'});
  f.authority.commitDraft(actor,key.draft_id,'key');
  const before=f.authority.readRevision(2).snapshot.roles.find(role=>role.profile==='executor'&&role.id==='executor.thorough')!;
  const draft=f.authority.draft(actor,{expected_revision:2,providers:[provider],roles:[{...before,
    provider_ref:provider.id,model_id:'any-compatible-model',parameters:{temperature:0.3,extra_body:{thinking_budget:1024}}}]});
  f.authority.commitDraft(actor,draft.draft_id,'route');
  assert.equal(((await (await resolve('thorough')).json()) as any).revision,1);
  await f.authority.activateIdle('brain',true);
  const next=await (await resolve('thorough')).json() as any;
  assert.equal(next.revision,3);
  for(const value of Object.values(next.roles) as any[]){
    assert.equal(value.provider.base_url,provider.base_url);assert.equal(value.model_id,'any-compatible-model');
    assert.equal(Object.hasOwn(value,'api_key'),false);assert.equal(value.credential_version,1);
    assert.deepEqual(value.parameters.extra_body,{thinking_budget:1024});
  }
  // An already admitted task retains its own immutable provider/model/key while the next task uses the new revision.
  assert.equal(deep.roles.manager.model_id,'glm-5.3-flash');
  const latestHandle=next.roles.manager.credential_handle;
  assert.deepEqual(await (await reveal({environment_id:next.environment_id,profile:next.profile,revision:next.revision,handle:latestHandle})).json(),
    {key:'fake-next-key'});
  assert.ok(!JSON.stringify(f.authority.read()).includes('fake-next-key'));
});

test('effective gateway routes retain all role identities through pending and failed activation',async()=>{
  let fail=false;
  const f=fixture(false,async()=>{if(fail)throw Error('fixture activation unavailable');});
  try{
    const verify=(profile:string,group:'brain'|'build')=>{
      const snapshot=f.authority.effectiveRoutes(profile,group);
      assert.equal(snapshot.revision,f.authority.read().groups[group].effective);
      for(const role of snapshot.roles){
        const resolved=f.authority.resolve(snapshot.environment_id,profile,role.role,snapshot.revision);
        const {route_handle,ordered_fallbacks,...selection}=role;
        const {ordered_fallbacks:expectedFallbacks,...expected}=resolved;
        assert.deepEqual(selection,expected);
        assert.equal(role.revision,snapshot.revision);
        assert.deepEqual(route_handle,role.disabled?undefined:{environment_id:snapshot.environment_id,profile,
          role:role.role,revision:snapshot.revision,route_index:0});
        assert.deepEqual(ordered_fallbacks.map(({route_handle,...fallback})=>fallback),expectedFallbacks);
        for(const [index,fallback] of ordered_fallbacks.entries())assert.deepEqual(fallback.route_handle,
          {environment_id:snapshot.environment_id,profile,role:role.role,revision:snapshot.revision,route_index:index+1});
      }
      assert.equal(JSON.stringify(snapshot).includes('fake-'),false);
      return snapshot;
    };
    const initial=verify('owner','brain'),build=verify('workshop','build');
    for(const id of ['brain','delegation','cron','auxiliary.compression'])assert.ok(initial.roles.some(role=>role.role===id),id);
    assert.ok(build.roles.some(role=>role.role==='build.workshop'));
    assert.ok(verify('builder','build').roles.some(role=>role.role==='build.repair'));
    const brain=f.snapshot.roles.find(role=>role.profile==='owner'&&role.id==='brain')!;
    const draft=f.authority.draft(actor,{expected_revision:1,roles:[{...brain,model_id:'next-main',
      ordered_fallbacks:[{provider_ref:'opencode-paios',model_id:'fallback-main',parameters:{}}]}]});
    f.authority.commitDraft(actor,draft.draft_id,'routes-next');
    assert.deepEqual(verify('owner','brain'),initial);
    fail=true;await f.authority.activateIdle('brain',true);
    assert.equal(f.authority.read().groups.brain.status,'failed');
    assert.deepEqual(verify('owner','brain'),initial);
    fail=false;await f.authority.activateIdle('brain',true);
    const switched=verify('owner','brain');
    assert.equal(switched.revision,2);
    assert.equal(switched.roles.find(role=>role.role==='brain')!.model_id,'next-main');
    assert.equal(initial.roles.find(role=>role.role==='brain')!.model_id,brain.model_id);
    assert.deepEqual(verify('workshop','build'),build,'brain ACK does not mix build generations');
  }finally{f.close();}
});
