import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {RawArchive} from '../src/archive.ts';
import {canonical,digest,EVENT_SCHEMA} from '../src/contracts.ts';
import {UnifiedIngress} from '../src/ingress.ts';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {modelDestinationTransport} from '../src/model-settings-destination.ts';
import {deriveModelProxyKey} from '../src/model-settings-proxy.ts';
import type {TextModelProtocol} from '../src/model-settings-vision.ts';
import {ModelUsage} from '../src/model-usage.ts';
import {OutputAuthority} from '../src/output.ts';
import {PaymentAuthority} from '../src/payment/authority.ts';
import {createPersonalAIOSServer} from '../src/server.ts';
import {PosixStorage} from '../src/storage.ts';
import {PersonalAIOSRuntime,RunAdmission,sourceClient} from './native-source-fixture.ts';
import {policy} from './sealed-replay-check.ts';
import {scope,waitForCondition} from './support/harness.ts';

const service='fixture-model-service-abcdefghijklmnop',key=deriveModelProxyKey(service);
const bearer={Authorization:`Bearer ${key}`},context={...bearer,'x-paios-run-id':'run','x-paios-session-id':'session'};
const brain='/internal/model-proxy/owner/brain/',chat=brain+'v1/chat/completions',bound=brain+'runs/run/session/v1/';
const timeout={timeout:30000};

async function fixture(t:test.TestContext,protocol:TextModelProtocol,reply:(model:string)=>Response){
  const dir=mkdtempDisposableSync(join(tmpdir(),'model-proxy-')),root=dir.path;
  scope(t).defer(()=>dir.remove());
  const authority=ModelSettingsAuthority.open(join(root,'models'),{environment_id:'test',master_key:Buffer.alloc(32,7)});
  scope(t).defer(()=>authority.close());
  const parameters={max_output_tokens:80,reasoning_effort:'high',temperature:0.3};
  const role={profile:'owner',activation_boundary:'brain_idle' as const,parameters,ordered_fallbacks:[]};
  authority.bootstrap({providers:[
    {id:'primary',display_name:'Primary',wire_protocol:protocol,base_url:'https://192.0.2.1/v1',credential_ref:'first',session_affinity:'x-session'},
    {id:'backup',display_name:'Backup',wire_protocol:'chat_completions',base_url:'https://192.0.2.2/v1',credential_ref:'second'}],
    roles:[{...role,id:'brain',provider_ref:'primary',model_id:'main',ordered_fallbacks:[{provider_ref:'backup',model_id:'other',parameters}]},
      {...role,id:'delegation',inherit_from:'brain'},{...role,id:'disabled',disabled:true},{...role,id:'locked',inherit_from:'brain',read_only:true}]},
    {first:'fixture-primary-credential',second:'fixture-backup-credential'});
  const run={run_id:'run',session_id:'session',conversation_session_id:'session',status:'running'};
  const native=sourceClient({create:async()=>run,status:async()=>run,cancel:async()=>({...run,status:'cancelled'})});
  const storage=new PosixStorage(join(root,'data')),archive=new RawArchive(storage,8192),admission=new RunAdmission(storage,native,policy);
  const runtime=new PersonalAIOSRuntime({storage,archive,admission,native,output:new OutputAuthority(storage),skill:'test',max_read_bytes:8192,
    payment:PaymentAuthority.open(join(root,'payment')),payment_devices:async()=>[]});
  scope(t).defer(()=>runtime.close());
  const usage=new ModelUsage(authority.db,{notify:async()=>{}});
  runtime.installModelSettings(authority);runtime.installModelUsage(usage,'test');
  const d=await new UnifiedIngress(archive).accept({schema_version:EVENT_SCHEMA,event_id:'event',device_id:'phone',device_type:'phone',
    captured_at:new Date().toISOString(),source:{channel:'fixture'},media_type:'text',mime:'text/plain;charset=utf-8',
    representation:'uploaded_original',payload:Buffer.from('hello')},
    {principal_id:'owner',device_id:'phone',device_type:'phone',consent_ref:'fixture',channel:'fixture',submission:'explicit_text'});
  await storage.publish('processed-events',digest({principal_id:d.principal_id,processed_event_id:d.processed_event_id}),Buffer.from(canonical(d)));
  await admission.admit(d,run.session_id,'test');
  await waitForCondition(async()=>(await admission.readOnly('owner',run.session_id,d.processed_event_id))?.run_id===run.run_id);
  const calls:{url:string;headers:Record<string,string>;body:Record<string,unknown>;signal:AbortSignal}[]=[];
  t.mock.method(modelDestinationTransport,'request',(url:string,options:Parameters<typeof modelDestinationTransport.request>[1])=>{
    const body=JSON.parse(options.body!);
    calls.push({url,headers:options.headers,body,signal:options.signal});
    return Promise.resolve(reply(body.model));
  });
  const server=createPersonalAIOSServer(runtime,{internal_token:'internal-fixture-abcdefghijklmnop',model_settings_key:service,
    max_request_bytes:1024,request_timeout_ms:30000});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  scope(t).defer(()=>server.closeAndDrain());
  const address=server.address();assert.ok(address&&typeof address==='object');
  const post=(path:string,body:object={},headers:Record<string,string>=context)=>fetch(`http://127.0.0.1:${address.port}${path}`,
    {method:'POST',headers,body:JSON.stringify(body),signal:t.signal});
  return {post,calls,server,usage,attempts:()=>usage.recentAttempts('test','owner')};
}

test('proxy authority is one-way and denies invalid context, roles, mismatched primary and paused work before transport',timeout,async t=>{
  const {post,calls,usage}=await fixture(t,'codex_responses',()=>Response.json({}));
  for(const route of ['credential','routes','usage'])assert.equal((await post('/internal/model-settings/'+route)).status,401);
  assert.equal((await post(chat,{},{...context,Authorization:'Bearer '+service})).status,401);
  assert.equal((await post(chat,{},bearer)).status,403);
  assert.equal((await post(chat,{},{...context,'x-paios-session-id':'wrong'})).status,403);
  assert.equal((await post(bound+'responses',{},{...context,'x-paios-run-id':'wrong'})).status,400);
  for(const role of ['disabled','locked','missing'])assert.equal((await post(chat.replace('/brain/',`/${role}/`))).status,403);
  const mismatch=await post(chat);
  assert.equal(mismatch.status,409);assert.deepEqual(await mismatch.json(),{error:{code:'MODEL_PROXY_PROTOCOL_UNSUPPORTED'}});
  usage.pause('test','owner');
  const paused=await post('/internal/model-proxy/owner/delegation/responses');
  assert.equal(paused.status,409);assert.match(await paused.text(),/MODEL_USAGE_PAUSED/);
  assert.equal(calls.length,0);
});

test('four live Chat streams release the body budget, deliver bytes before EOF and cancel upstream on disconnect',timeout,async t=>{
  const streams:ReadableStreamDefaultController<Uint8Array>[]=[],cancelled:number[]=[];
  const {post,server,calls,attempts}=await fixture(t,'chat_completions',()=>{
    const index=streams.length;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller){streams.push(controller);controller.enqueue(Buffer.from('data: {"choices":[],"usage":null}\n\n'));},
      cancel(){cancelled.push(index);},
    }));
  });
  const readers=await Promise.all(Array.from({length:4},async()=>{
    const response=await post(chat,{stream:true,messages:[{role:'user',content:'a'.repeat(2048)}]});
    const reader=response.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value),/choices/);
    return reader;
  }));
  const budget=server.bodyBudgetSnapshot();
  assert.equal(budget.active,0);assert.equal(budget.reserved_bytes,0);
  await Promise.all(Array.from({length:6},async()=>{
    const res=await post('/internal/model-settings/routes',{profile:'owner',group:'brain'},{Authorization:'Bearer '+service});
    assert.equal(res.status,200);await res.text();
  }));
  await readers[0]!.cancel();
  await waitForCondition(()=>attempts().some(row=>row.status==='cancelled'));
  assert.equal(cancelled.length,1);assert.ok(calls[cancelled[0]!]!.signal.aborted);
  assert.deepEqual(attempts()[0]!.original_usage,{});
  for(const [i,stream] of streams.entries())if(!cancelled.includes(i))stream.close();
  await Promise.all(readers.slice(1).map(reader=>reader.read()));
  assert.equal(attempts().filter(row=>row.status==='completed').length,3);
});

for(const status of [402,503])test(`Chat retries ${status} before headers, enforces the backup route and records split SSE usage`,timeout,async t=>{
  const {post,calls,attempts}=await fixture(t,'chat_completions',model=>model==='main'?new Response(null,{status}):
    new Response(new ReadableStream({start(controller){
      controller.enqueue(Buffer.from('data: {"usage":{"prompt_tokens":15,"completion_tokens":3,"prompt_tokens_det'));
      controller.enqueue(Buffer.from('ails":{"cached_tokens":7}}}\r\n\r\ndata: [DONE]\n\n'));controller.close();
    }})));
  const tools=[{type:'function',function:{name:'lookup'}}];
  const res=await post(chat,{model:'override',tools,stream:true,max_completion_tokens:100,stream_options:{include_usage:false}});
  assert.equal(res.headers.get('x-paios-model-provider'),'backup');assert.match(await res.text(),/\[DONE\]/);
  assert.equal(calls[0]!.headers.Authorization,'Bearer fixture-primary-credential');
  const call=calls[1]!;
  assert.equal(call.headers.Authorization,'Bearer fixture-backup-credential');assert.equal(call.url,'https://192.0.2.2/v1/chat/completions');
  assert.deepEqual(call.body,{model:'other',tools,stream:true,max_tokens:80,stream_options:{include_usage:true},temperature:0.3,reasoning_effort:'high'});
  const [done,failed]=attempts();
  assert.equal(failed!.status,'failed');assert.equal(failed!.request_id,done!.request_id);assert.equal(done!.status,'completed');
  assert.ok(done!.first_chunk_ms!>=0);assert.deepEqual(done!.original_usage,{prompt_tokens:15,completion_tokens:3,cached_tokens:7});
});

test('Responses preserves reasoning options, clamps output and records terminal detail counters',timeout,async t=>{
  const usage={input_tokens:19,output_tokens:9,input_tokens_details:{cached_tokens:4},output_tokens_details:{reasoning_tokens:6}};
  const {post,calls,attempts}=await fixture(t,'codex_responses',()=>new Response(`data: ${JSON.stringify({type:'response.completed',response:{usage}})}\n\n`));
  const res=await post(bound+'responses',{stream:true,input:'hello',max_output_tokens:150,reasoning:{summary:'auto',effort:'low'}},bearer);
  assert.equal(res.status,200);await res.text();
  const {url,body,headers}=calls[0]!;
  assert.equal(url,'https://192.0.2.1/v1/responses');assert.equal(headers['x-session'],'session');
  assert.equal(body.max_output_tokens,80);assert.deepEqual(body.reasoning,{summary:'auto',effort:'high'});
  const row=attempts()[0]!;
  assert.deepEqual([row.input_tokens,row.output_tokens,row.cache_read_tokens,row.reasoning_tokens],[19,9,4,6]);
});

test('Messages exchanges the proxy key, forwards Anthropic options and merges start and delta accounting',timeout,async t=>{
  const {post,calls,attempts}=await fixture(t,'anthropic_messages',()=>new Response(
    'data: {"type":"message_start","message":{"usage":{"input_tokens":11,"cache_read_input_tokens":3,"cache_creation_input_tokens":4}}}\n\n'+
    'data: {"type":"message_delta","usage":{"output_tokens":7}}\n\n'));
  const options={'anthropic-version':'2023-09-01','anthropic-beta':'tools'};
  const res=await post(bound+'messages',{stream:true,system:'test',max_tokens:50},{...options,'x-api-key':key});
  assert.equal(res.status,200);await res.text();
  const {url,headers,body}=calls[0]!;
  assert.equal(url,'https://192.0.2.1/v1/messages');assert.equal(body.max_tokens,50);assert.equal(body.system,'test');
  assert.deepEqual(headers,{'Content-Type':'application/json','x-session':'session','x-api-key':'fixture-primary-credential',...options});
  const row=attempts()[0]!;
  assert.deepEqual([row.input_tokens,row.output_tokens,row.cache_read_tokens,row.cache_write_tokens],[11,7,3,4]);
});

test('pre-header transport failure exhausts only compatible routes, passes 422 through and records JSON usage',timeout,async t=>{
  const replies=[new Response(null,{status:429}),Response.json({error:'invalid'},{status:422}),Response.json({usage:{input_tokens:7,output_tokens:2}})];
  const {post,attempts}=await fixture(t,'codex_responses',()=>replies.shift()!);
  const exhausted=await post(bound+'responses');
  assert.equal(exhausted.status,503);assert.deepEqual(await exhausted.json(),{error:{code:'MODEL_PROXY_ROUTES_EXHAUSTED'}});
  const invalid=await post(bound+'responses');
  assert.equal(invalid.status,422);assert.deepEqual(await invalid.json(),{error:'invalid'});
  await (await post(bound+'responses')).text();
  assert.deepEqual(attempts().map(row=>row.fallback_reason??row.input_tokens),[7,'provider_error','rate_limit']);
});

test('an upstream reset after the first chunk fails the attempt without replaying on the fallback',timeout,async t=>{
  let upstream:ReadableStreamDefaultController<Uint8Array>;
  const {post,calls,attempts}=await fixture(t,'chat_completions',()=>new Response(new ReadableStream<Uint8Array>({
    start(controller){upstream=controller;controller.enqueue(Buffer.from('data: {"choices":[]}\n\n'));}
  })));
  const reader=(await post(chat,{stream:true})).body!.getReader();
  assert.ok((await reader.read()).value);
  upstream!.error(new Error('connection reset'));
  await assert.rejects(reader.read());
  assert.equal(attempts()[0]!.status,'failed');assert.equal(calls.length,1);
});
