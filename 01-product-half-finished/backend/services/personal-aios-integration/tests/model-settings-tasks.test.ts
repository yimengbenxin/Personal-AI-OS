import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPersonalAIOSAssembly} from '../src/assembly.ts';
import {RawArchive} from '../src/archive.ts';
import {packageCatalog} from '../src/capability/packages.ts';
import {EVENT_SCHEMA,sha256} from '../src/contracts.ts';
import {modelDestinationTransport} from '../src/model-settings-destination.ts';
import {openModelSettingsResources} from '../src/model-settings-resources.ts';
import {extractChatCompletionUsage} from '../src/model-settings-tasks.ts';
import {ModelUsage} from '../src/model-usage.ts';
import {PaymentAuthority} from '../src/payment/authority.ts';
import {PHONE_CAPABILITIES} from '../src/source-authority.ts';
import {PosixStorage} from '../src/storage.ts';
import {describeVision} from '../src/visual/models.ts';
import type {VisualMemory} from '../src/visual/store.ts';
import {nativeSubmission,sourceClient} from './native-source-fixture.ts';
import {scope,TEST_HANG_TIMEOUT_MS,waitForCondition} from './support/harness.ts';

const image=Buffer.from([255,216,255,217]),owner={principal_id:'owner',device_id:'phone'};
const event={schema_version:EVENT_SCHEMA,device_id:'phone',device_type:'phone',source:{channel:'chat'},representation:'uploaded_original'} as const;
const trusted={...owner,device_type:'phone',consent_ref:'consent',channel:'chat',submission:'observation'} as const;
const run={run_id:'task-run',session_id:'session',conversation_session_id:'session',status:'running'};

async function fixture(t:test.TestContext){
  const directory=mkdtempDisposableSync(join(tmpdir(),'platform-tasks-')),root=directory.path;
  scope(t).defer(()=>directory.remove());
  const requests:{model:string;response_format?:unknown;messages:{role:string;content:unknown}[]}[]=[];
  const reply={content:'',hang:false},providers=[];
  for(const id of ['primary','backup']){
    const server=createServer(async(req,res)=>{
      let data='';for await(const chunk of req)data+=chunk;
      requests.push(JSON.parse(data));
      if(reply.hang)return;
      if(id==='primary'){res.writeHead(503).end();return;}
      res.end(JSON.stringify({choices:[{message:{content:reply.content}}],usage:{input_tokens:13,output_tokens:5,
        prompt_tokens_details:{cached_tokens:0,cache_write_tokens:3},cached_tokens:9,completion_tokens_details:{reasoning_tokens:2}}}));
    });
    await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
    scope(t).defer(()=>{server.closeAllConnections();server.close();});
    const address=server.address();assert.ok(address&&typeof address==='object');
    providers.push({id,display_name:id,wire_protocol:'chat_completions' as const,credential_ref:null,
      base_url:`https://93.184.216.34:${address.port}/v1`});
  }
  // Redirect only the transport to loopback. Production destination and protocol checks stay enabled.
  t.mock.method(modelDestinationTransport,'request',(url:string,options:Parameters<typeof modelDestinationTransport.request>[1])=>
    fetch(url.replace('https://93.184.216.34','http://127.0.0.1'),options));
  const master=join(root,'master');writeFileSync(master,Buffer.alloc(32,7),{mode:0o600});
  const settings=openModelSettingsResources(root,{environment_id:'test',master_key_file:master,service_key_file:join(root,'service'),
    projection_dir:join(root,'projections')},'http://127.0.0.1:1','unused');
  scope(t).defer(settings.close);
  settings.authority.bootstrap({providers,roles:['brain','auxiliary.vision','call.intent'].map(id=>({
    id,profile:'owner',activation_boundary:'brain_idle',provider_ref:'primary',model_id:'first',parameters:{},
    ordered_fallbacks:[{provider_ref:'backup',model_id:'second',parameters:{max_output_tokens:80,reasoning_effort:'low',
      thinking:{enabled:false},extra_body:{response_format:{type:'text'}}}}]}))});
  const native=sourceClient({create:async()=>run,status:async()=>run,cancel:async()=>({...run,status:'cancelled'})});
  const unreachable=t.mock.fn(async():Promise<never>=>{throw Error('HERMES_UNREACHABLE');});
  native.analyzeVision=native.classifyCall=native.auxiliary=unreachable;
  const storage=new PosixStorage(join(root,'data')),archive=new RawArchive(storage,1048576);
  const assembly=createPersonalAIOSAssembly({storage,archive,native,model_settings:settings,skill:'fixture',
    payment:PaymentAuthority.open(join(root,'payments')),max_event_bytes:1048576,max_read_bytes:1048576,
    visual_memory:{bindArchive(){},imageBytes:async()=>image} as unknown as VisualMemory,
    devices:[{...owner,device_type:'phone',channel:'chat',capabilities:PHONE_CAPABILITIES,consent_ref:'consent',
      route_version:'r1',output_modes:['text'],token_sha256:sha256('device')}],
    admission:{max_pending_events:4,max_pending_bytes:100000,max_event_age_ms:60000,poll_interval_ms:5,
      native_idempotency_retention_ms:86400000,policy_version:'tasks'},
    http:{internal_token:'fixture-internal-token-123456',max_request_bytes:1048576,request_timeout_ms:10000}});
  scope(t).defer(assembly.close);
  scope(t).defer(()=>assert.equal(unreachable.mock.callCount(),0));
  const wire=t.mock.method(assembly.runtime,'recordModelWireAttempt');
  const usage=new ModelUsage(settings.authority.db,{notify:async()=>{}});
  return {runtime:assembly.runtime,archive,native,tasks:settings.tasks,usage,requests,reply,
    facts:()=>wire.mock.calls.map(call=>call.arguments[0]),saved:()=>usage.recentAttempts('test','owner')};
}

test('call classification meters both routes, enforces the four-key decision and checks pause before dispatch',{timeout:TEST_HANG_TIMEOUT_MS},async t=>{
  const {tasks,archive,usage,reply,requests,facts,saved}=await fixture(t);
  const audio=await archive.archive({...event,event_id:'audio',captured_at:new Date().toISOString(),media_type:'audio',
    mime:'audio/wav',payload:Buffer.from('audio')},trusted);
  await archive.bindCallTrack(audio.raw_ref,{call_id:'call',principal_id:'owner',track:'microphone'});
  const source={...owner,kind:'call' as const,call_id:'call',continuity:'live',raw_ref:audio.raw_ref,archive_revision:audio.archive_revision};
  const intent={stop:false,guests:'unchanged',directed:true,hangup:true};
  reply.content=JSON.stringify(intent);
  assert.deepEqual(await tasks.classifyCall('再见',undefined,source),intent);
  assert.deepEqual(requests.map(r=>r.model),['first','second']);
  assert.deepEqual(facts().map(f=>[f.phase,f.status]),[['started','started'],['terminal','failed'],['started','started'],['terminal','completed']]);
  const [done,failed]=saved();
  assert.equal(failed!.fallback_reason,'provider_error');assert.equal(done!.request_id,failed!.request_id);
  assert.notEqual(done!.attempt_id,failed!.attempt_id);assert.deepEqual(done!.source_context,source);
  assert.deepEqual([done!.input_tokens,done!.output_tokens,done!.max_tokens,done!.thinking,done!.reasoning_effort],[13,5,80,'disabled','low']);
  assert.deepEqual(done!.original_usage,{prompt_tokens:13,completion_tokens:5,cached_tokens:0,cache_creation_input_tokens:3,reasoning_tokens:2});
  for(const invalid of ['invalid','{}',JSON.stringify({...intent,extra:1}),JSON.stringify({...intent,directed:false}),JSON.stringify({...intent,stop:0})]){
    reply.content=invalid;await assert.rejects(tasks.classifyCall('再见'),{code:'PLATFORM_CALL_INTENT_INVALID',status:502});
  }
  usage.pause('test','owner');
  await usage.record({...done!,attempt_id:'reserve',cost:{kind:'known',amount:1,currency:'CNY'}});
  const count=requests.length;
  await assert.rejects(tasks.classifyCall('再见',undefined,source),{code:'MODEL_USAGE_PAUSED'});
  assert.equal(requests.length,count);
  const deadline=t.mock.method(AbortSignal,'timeout',()=>AbortSignal.abort(new DOMException('expired','TimeoutError')));
  await assert.rejects(tasks.classifyCall('再见'),{name:'TimeoutError'});
  assert.equal(deadline.mock.calls[0]!.arguments[0],3000);
});

test('structured captions, desktop descriptions and cancelled captures preserve schema and attribution',{timeout:TEST_HANG_TIMEOUT_MS},async t=>{
  const {tasks,archive,reply,requests,saved,facts}=await fixture(t);
  const frame=await archive.archive({...event,event_id:'frame',captured_at:new Date().toISOString(),media_type:'visual',
    mime:'image/jpeg',payload:image},trusted);
  const source={...owner,kind:'capture' as const,raw_ref:frame.raw_ref,archive_revision:frame.archive_revision};
  const caption={caption:'桌子',ocr:''};reply.content=JSON.stringify(caption);
  assert.deepEqual(await describeVision((bytes,prompt)=>tasks.analyzeVision(bytes,prompt,undefined,source),image),caption);
  assert.deepEqual(requests.map(r=>r.response_format),[{type:'json_object'},{type:'json_object'}]);
  assert.deepEqual(saved()[0]!.source_context,source);assert.equal(saved()[0]!.status,'completed');
  const desktop={prompt:'describe',response_schema:{type:'object',properties:{description:{type:'string'}},required:['description'],additionalProperties:false}};
  const count=facts().length;
  reply.content=' { "description": "desk" } ';
  assert.equal(await tasks.analyzeVision(image,desktop),'{"description":"desk"}');
  for(const invalid of ['not JSON','{"description":1}']){
    reply.content=invalid;await assert.rejects(tasks.analyzeVision(image,desktop),{code:'PLATFORM_VISION_RESPONSE_INVALID',status:502});
  }
  assert.equal(facts().length,count);
  reply.hang=true;const controller=new AbortController(),before=requests.length;
  const pending=tasks.analyzeVision(image,'describe',controller.signal,source);
  await waitForCondition(()=>requests.length>before);assert.equal(saved()[0]!.status,'started');
  controller.abort();await assert.rejects(pending,{name:'AbortError'});assert.equal(saved()[0]!.status,'cancelled');
});

test('owner image tool and ride gate use platform tasks and link usage to the admitted run',{timeout:TEST_HANG_TIMEOUT_MS},async t=>{
  const {runtime,native,reply,requests,saved,facts}=await fixture(t);
  const selection={enabled:['phone'],gateway:['phone']};
  native.capability=async()=>({tools:[],managed_packages:[]});
  runtime.capabilityGateway.tools.clear();
  for(const [id,tool] of packageCatalog(selection))runtime.capabilityGateway.tools.set(id,tool);
  await runtime.wireCapabilities(selection);
  const phone=await runtime.authenticate('device');
  const submitted=await runtime.submit({...event,event_id:'request',captured_at:new Date().toISOString(),media_type:'text',
    mime:'text/plain;charset=utf-8',payload:Buffer.from('帮我叫车去机场')},phone,run.session_id,true);
  const admission=runtime.admission;
  await waitForCondition(()=>admission.getAsync('owner',run.session_id,submitted.processed_event.processed_event_id),row=>!!row?.run_id);
  reply.content=' desk ';
  assert.equal(await runtime.tool('paios_visual_analyze',{context:{run_id:run.run_id,session_id:run.session_id,tool_call_id:'view'},
    args:{frame_id:'frame',question:'what?'}}),'desk');
  assert.deepEqual(requests[0]!.messages,[{role:'user',content:[{type:'text',text:'what?'},{type:'image_url',image_url:{url:`data:image/jpeg;base64,${image.toString('base64')}`}}]}]);
  const root={session_id:run.session_id,turn_id:'root-turn',task_id:'root-task'},child={session_id:'child',turn_id:'turn',task_id:'task'};
  await admission.observeHook({hook:'pre_llm_call',payload:{...root,input_sha256:sha256(nativeSubmission(native,run.run_id).input)}},'default');
  await admission.observeHook({hook:'subagent_start',payload:{parent_session_id:root.session_id,parent_turn_id:root.turn_id,
    parent_subagent_id:root.task_id,child_session_id:child.session_id,child_subagent_id:child.task_id}},'default');
  await admission.observeHook({hook:'pre_llm_call',payload:{...child,input_sha256:sha256('ride')}},'default');
  reply.content=JSON.stringify({verdict:'requests_ride',quote:'叫车'});
  const decision=await runtime.capabilityCall('decide',{...child,api_request_id:'request',tool_call_id:'ride',tool_name:'mcp__phone__phone_task',
    args:{task_type:'ride_request',goal:'去机场',owner_requested:true},middleware_trace:[]});
  assert.ok(decision&&'action' in decision&&decision.action==='modify',JSON.stringify(decision));
  assert.deepEqual(saved().slice(0,2).map(a=>[a.role,a.run_id,a.status]),[['call.intent',run.run_id,'completed'],['call.intent',run.run_id,'failed']]);
  assert.ok(facts().every(f=>!('phase' in f)&&!('source_context' in f)&&f.session_id===run.session_id));
});

test('billing counters exclude unsafe values while provider measurements retain finite numeric leaves',()=>{
  assert.deepEqual(extractChatCompletionUsage({prompt_tokens:-1,output_tokens:true,details:{cost:0.5},reasoning_tokens:Infinity,
    prompt_cache_hit_tokens:3,cache_write_tokens:2}),{input_tokens:null,output_tokens:null,
    original_usage:{cached_tokens:3,cache_creation_input_tokens:2},provider_usage:{prompt_tokens:-1,'details.cost':0.5,prompt_cache_hit_tokens:3,cache_write_tokens:2}});
});
