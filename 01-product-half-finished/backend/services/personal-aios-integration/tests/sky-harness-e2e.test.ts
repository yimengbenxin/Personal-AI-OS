import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createPersonalAIOSAssembly} from '../src/assembly.ts';
import {RawArchive} from '../src/archive.ts';
import {StreamArchive} from '../src/stream-archive.ts';
import {MediaProcessor} from '../src/media/processing.ts';
import {MediaService} from '../src/media/service.ts';
import {PosixStorage} from '../src/storage.ts';
import {EVENT_SCHEMA,digest,ownerActionGrant,sha256} from '../src/contracts.ts';
import {MAC_CAPABILITIES,StaticFixtureDeviceAuthority} from '../src/source-authority.ts';
import {SkyHarnessController,createDashScopeEphemeralGrantPort} from '../src/sky-harness/index.ts';
import {SKY_HARNESS_EVENT_SCHEMA,type SkyHarnessLaunchContract} from '../src/sky-harness-contract.ts';
import {SEND_CONSENTS} from '../src/capability/send-identity.ts';
import {revokeSendConsent} from '../src/capability/send-consent.ts';
import {nativeSubmission,sourceClient,type NativeRun,type NativeClient} from './native-source-fixture.ts';
import {policy} from './sealed-replay-check.ts';
import {scope,waitForCondition as until} from './support/harness.ts';

async function setup(t:import('node:test').TestContext){
  const cleanup=scope(t),dir=mkdtempDisposableSync(join(tmpdir(),'sky-'));
  cleanup.defer(()=>dir.remove());
  const storage=new PosixStorage(dir.path),budget={max_chunk_bytes:65536,max_total_bytes:65536,max_chunks:8,max_revisions:8,max_seq:8};
  const archive=new RawArchive(storage,65536,undefined,budget),streamArchive=new StreamArchive(storage,budget);
  const processor=new MediaProcessor(storage,new Map(),{policy_version:'sky',max_inflight:1,max_input_bytes:65536,
    timeout_ms:60000,allow_external:false,allow_replay:false,allow_partial:true});
  const media=new MediaService({storage,archive,streamArchive,processor,capabilities:async()=>[],fixtureOnly:true,
    align:{max_chunks:8,max_visual_refs:1,max_frame_gap_ms:100,max_uncertainty_ms:2},max_segments:4,max_window_ms:10000});
  const runs=new Map<string,NativeRun>();
  const fixture:NativeClient={create:async body=>{
    const run={run_id:randomUUID(),session_id:body.session_id,conversation_session_id:body.session_id,status:'running'};
    runs.set(run.run_id,run);return run;
  },status:async id=>runs.get(id)!,cancel:async id=>({...runs.get(id)!,status:'cancelled'})};
  const native=sourceClient(fixture);
  const device={principal_id:'owner',device_id:'mac',device_type:'mac' as const,capabilities:MAC_CAPABILITIES,channel:'chat',
    consent_ref:'fixture',route_version:'route',output_modes:['text'],token_sha256:sha256('mac')};
  const sourceAuthority=Object.assign(new StaticFixtureDeviceAuthority([device,{...device,device_id:'another',token_sha256:sha256('other')},
    {...device,channel:'background_scheduled',token_sha256:sha256('scheduled')}]),{scheduled:async()=>sourceAuthority.authenticate('scheduled')});
  let launch!:SkyHarnessLaunchContract;
  const actions:string[]=[],steers:Record<string,unknown>[]=[];
  const sky_harness=new SkyHarnessController({desktopRelay:{
    async resolveTarget(){return {device_id:'mac'};},
    async invoke(_,name,args){
      actions.push(name);if(name==='sky_harness_steer')steers.push(args);
      if(name==='sky_harness_start')launch=args as SkyHarnessLaunchContract;
      return {device_id:'mac',structured:args};
    }},callContext:{
    snapshot:(_,device_id)=>({call_id:'call',owner_verified:true,device_id,recent_turns:['review slides']}),
    async yieldCallFloor(){actions.push('yield');return true;},
    async resumeCallFloor(call,id,summary){assert.equal(id,launch.harness_session_id);actions.push([call,summary].join(':'));}
  },grant:createDashScopeEphemeralGrantPort({resolveRoute:()=>({model:'omni',voice:'v',dialect:'nested-audio',
    endpoint:'wss://fixture.invalid/api-ws/v1/realtime',apiKey:'fixture-long'}),fetcher:async()=>Response.json({token:'st-fixture',expires_at:Date.now()/1000+600})})});
  const internal_token=randomUUID();
  const {runtime,server,close,harnessMcp}=createPersonalAIOSAssembly({storage,native,admission:policy,sourceAuthority,archive,media,sky_harness,
    skill:'fixture',max_event_bytes:65536,max_read_bytes:65536,http:{internal_token,max_request_bytes:65536,request_timeout_ms:10000}});
  cleanup.defer(close);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const base='http://127.0.0.1:'+address.port,source=await runtime.authenticate('mac');
  const post=(path:string,body:unknown,token='mac')=>fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+token,
    'content-type':'application/json'},body:JSON.stringify(body)});
  const client=new Client({name:'fixture',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL('/internal/capability/mcp',base),
    {requestInit:{headers:{authorization:'Bearer '+internal_token}}}) as Parameters<Client['connect']>[0]);
  cleanup.defer(()=>client.close());
  const name='paios_sky_harness',start={action:'start',goal:'review slides'};
  const raw=(app:object)=>({schema_version:EVENT_SCHEMA,event_id:randomUUID(),captured_at:new Date().toISOString(),
    device_id:'mac',device_type:'mac' as const,source:{channel:'chat'},media_type:'app_event' as const,
    mime:'application/json',representation:'uploaded_original' as const,payload:Buffer.from(JSON.stringify(app))});
  const admitted=(id:string)=>until(()=>[...runs.keys()].map(run=>runtime.admission.find(run)).find(e=>e?.d.processed_event_id===id),Boolean);
  return {runtime,native,storage,archive,source,client,post,base,harnessMcp,name,start,raw,admitted,runs,actions,steers,get launch(){return launch;}};
}

test('Mac call → platform_ts → Sky → single L5 publication → harness MCP continuation and handback',{timeout:60000},async t=>{
  const fixture=await setup(t),{runtime,archive,source,client,post,base,harnessMcp,name,start,raw,admitted,runs,actions}=fixture;
  for(const app of [{kind:'source_observation'},{kind:'voice_turn',speaker:'speaker:guest',user:'work'},
    {kind:'proactive_care',care_id:'care',signal:{type:'sound',summary:'fixture'},recent:[]}]){
    const d=await runtime.submit(raw(app),source,randomUUID(),false),{record}=await admitted(d.processed_event.processed_event_id);
    await assert.rejects(runtime.tool(name,{context:{run_id:record.run_id!,session_id:record.session_id,tool_call_id:randomUUID()},args:start}),
      {status:403,code:app.kind==='source_observation'?'OWNER_REQUEST_REQUIRED':'RUN_SCOPE_TOOL_DENIED'});
  }
  assert.equal(actions.length,0);
  const owner=await runtime.submitCallTurn(raw({kind:'voice_turn',call_id:'call',turn:1,user:'review slides',speaker:'owner',route:'handoff'}),source,'chat');
  const {record}=await admitted(owner.processed_event.processed_event_id);
  const result=await client.callTool({name,arguments:{...start,_context:{run_id:record.run_id,session_id:record.session_id,tool_call_id:randomUUID()}}});
  assert.equal((result.structuredContent as any).status.state,'accepted');
  assert.doesNotMatch(JSON.stringify(result),/st-fixture|fixture-long|ephemeral_token/);
  const {launch}=fixture;
  assert.equal(launch.model_grant.ephemeral_token,'st-fixture');assert.equal(launch.livekit_context?.call_id,'call');
  const {harness_session_id,l5_sync}=launch;
  const refs:string[]=[];
  for(const modality of ['visual','audio']){
    const visual=modality==='visual',stream_epoch=modality+'-epoch';
    const reply=await post(l5_sync.media_chunk_endpoint,{harness_session_id,event_id:randomUUID(),captured_at:new Date().toISOString(),
      representation:'uploaded_original',media_type:modality,mime:visual?'video/h264':'audio/pcm',payload_base64:Buffer.alloc(320).toString('base64'),
      track:{track_id:modality,modality,format:visual?'h264':'pcm_s16le:16000:1',seq:0,stream_epoch,
        source_range:{kind:'interval',timebase_id:'samples',stream_epoch,start_ms:0,end_ms:10}}});
    const value=await reply.json() as any;assert.equal(reply.status,202,JSON.stringify(value));refs.push(value.event.raw_ref);
  }
  const event={schema:SKY_HARNESS_EVENT_SCHEMA,harness_session_id,at:new Date().toISOString(),seq:0,kind:'action_executed',
    summary:'opened',l5_video_ref:refs[0],l5_audio_ref:refs[1]};
  const path=l5_sync.event_endpoint,prior=runs.size;
  assert.equal((await post(path,event,'other')).status,403);
  assert.equal((await post(path,{...event,origin_processed_event_id:'forged'})).status,400);
  await assert.rejects(runtime.submit(raw({kind:'sky_harness_event',harness_session_id}),source,'chat',false),{code:'SKY_HARNESS_EVENT_INVALID'});
  const writes=t.mock.method(archive,'archive');
  const pair=await Promise.all([post(path,event),post(path,event)]);
  assert.deepEqual(pair.map(r=>r.status).sort(),[202,400]);
  const first=await pair.find(r=>r.ok)!.json() as any;
  assert.equal(first.notify_main,false);assert.equal(runs.size,prior);
  runs.get(record.run_id!)!.status='completed';
  const eventRefs=[first.raw_ref];
  for(const [kind,args] of [['user_utterance',{action:'steer',instruction:'advance'}],['screen_checkpoint',{action:'stop',summary:'reviewed'}]] as const){
    const next=await post(path,{...event,seq:eventRefs.length,kind,summary:'next page',l5_video_ref:undefined,l5_audio_ref:undefined});
    const decision=await next.json() as any;assert.equal(next.status,202,JSON.stringify(decision));assert.equal(decision.notify_main,true);
    eventRefs.push(decision.raw_ref);
    assert.equal(writes.mock.calls.length,eventRefs.length);
    const entry=await until(()=>[...runs.keys()].map(run=>runtime.admission.find(run)).find(e=>e?.d.raw_ref===decision.raw_ref),Boolean);
    assert.equal((entry.d.content.app_event as any).origin_processed_event_id,owner.processed_event.processed_event_id);
    assert.deepEqual(await ownerActionGrant(entry.d,async()=>owner.processed_event,{payment_source:{...source,chat_ui:true}}),[]);
    const {token}=harnessMcp.mintRunToken({run_id:entry.record.run_id!,requested_session_id:entry.native_binding.requested_session_id,
      idempotency_key:entry.record.idempotency_key},base);
    const response=await post('/internal/harness/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{...args,harness_session_id}}},token);
    const reply=await response.json() as any;
    assert.equal(reply.result?.structuredContent?.status.state,args.action==='steer'?'accepted':'succeeded',JSON.stringify(reply));
    runs.get(entry.record.run_id!)!.status='completed';
    if(args.action==='stop'){
      const row=JSON.parse(reply.result.structuredContent.content[0].text);
      assert.deepEqual(row.l5_event_refs,eventRefs);
      assert.deepEqual([...row.l5_video_refs,...row.l5_audio_refs],refs);
    }
  }
  assert.deepEqual(actions,['yield','sky_harness_start','sky_harness_steer','sky_harness_stop','call:reviewed']);
});

for(const upgrade of [false,true])test(`WeChat first send after completion: ${upgrade?'L5 → ACP steer':'native gateway → start'}`,
  {timeout:60000},async t=>{
  const f=await setup(t),{runtime,native,storage,runs,name,source,post,admitted,raw,actions}=f;
  const transport=t.mock.method(native,'capability');
  const authorized={channel:'wechat',recipient:'李四'},instruction='回复收到',send={action:'send',...authorized,instruction};
  const owner=await runtime.submit({...raw({}),media_type:'text',mime:'text/plain;charset=utf-8',payload:Buffer.from('微信联系李四')},source,'chat',true);
  let entry=await admitted(owner.processed_event.processed_event_id);
  const invoke=async(args:object)=>{
    const {token}=f.harnessMcp.mintRunToken({run_id:entry.record.run_id!,requested_session_id:entry.native_binding.requested_session_id,
      idempotency_key:entry.record.idempotency_key},f.base);
    const response=await post('/internal/harness/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},token);
    assert.equal(response.status,200);
    return (await response.json() as any).result;
  };
  if(upgrade){
    const direct=await f.client.callTool({name,arguments:{...send,_context:{session_id:entry.record.session_id,
      run_id:entry.record.run_id,tool_call_id:randomUUID()}}});
    assert.equal((direct.structuredContent as any).status.reason_code,'EXECUTION_IDENTITY_REQUIRED');
    assert.equal((await invoke({...send,instruction:''})).content[0].text,'CAPABILITY_TOOL_ARGUMENT_INVALID');
    const read=await invoke({action:'start',goal:'查聊天',target_app:'com.tencent.xinWeChat'});
    assert.equal(read.structuredContent.status.state,'accepted');
    assert.deepEqual(f.launch.authorized_send_recipients??[],[]);
    assert.deepEqual(await runtime.voiceConfirmations(source),[]);
    runs.get(entry.record.run_id!)!.status='completed';
    const {harness_session_id,l5_sync}=f.launch;
    const response=await post(l5_sync.event_endpoint,{schema:SKY_HARNESS_EVENT_SCHEMA,harness_session_id,
      at:new Date().toISOString(),seq:0,kind:'user_utterance',summary:'给李四回复收到'});
    const event=await response.json() as any;
    entry=await until(()=>[...runs.keys()].map(id=>runtime.admission.find(id)).find(e=>e?.d.raw_ref===event.raw_ref),Boolean);
    const waited=await invoke({...send,harness_session_id});
    assert.equal(Boolean(waited.isError),false);
    assert.equal(waited.structuredContent.status.state,'waiting');
  }else{
    const run=entry.record.run_id!,root={session_id:runs.get(run)!.session_id!,task_id:'worker',turn_id:randomUUID()};
    await runtime.admission.observeHook({hook:'pre_llm_call',payload:{...root,input_sha256:sha256(nativeSubmission(native,run).input)}});
    const hook={session_id:randomUUID(),task_id:randomUUID(),turn_id:randomUUID()};
    await runtime.admission.observeHook({hook:'subagent_start',payload:{parent_session_id:root.session_id,parent_turn_id:root.turn_id,
      parent_subagent_id:root.task_id,child_session_id:hook.session_id,child_subagent_id:hook.task_id}});
    await runtime.admission.observeHook({hook:'pre_llm_call',payload:{...hook,input_sha256:sha256(instruction)}});
    const decision=await runtime.capabilityCall('decide',{...hook,middleware_trace:[],tool_call_id:randomUUID(),api_request_id:randomUUID(),
      tool_name:'mcp__platform_ts__'+name,args:{...send,recipient:'weixin:name:李四'}});
    assert.equal((decision as {action:string}).action,'block');
  }
  assert.deepEqual(actions,upgrade?['yield','sky_harness_start']:[]);
  const cards=await runtime.voiceConfirmations(source);
  assert.equal(cards.length,1);assert.match(cards[0]!.text!,/发给：李四\n内容：回复收到/);
  const {confirmation_id}=cards[0]!,{session_id,run_id}=entry.record;
  runs.get(run_id!)!.status='completed';
  await until(async()=>(await runtime.admission.getAsync('owner',session_id,entry.d.processed_event_id))?.state==='completed');
  await runtime.confirmVoice(source,{confirmation_id,choice:'approve',auth:'touch_id'});
  const rows=await until(()=>runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:run_id!}),
    rows=>rows.some(row=>row.receipt.status.state!=='waiting'));
  assert.equal(rows.at(-1)!.receipt.status.state,'accepted');
  assert.equal(transport.mock.calls.some(c=>c.arguments[0]==='execute'),false);
  assert.deepEqual(actions,['yield','sky_harness_start',...(upgrade?['sky_harness_steer']:[])]);
  const {harness_session_id}=f.launch;
  if(upgrade)assert.deepEqual(f.steers,[{harness_session_id,instruction,authorized_send_recipient:authorized}]);
  else assert.deepEqual(f.launch.authorized_send_recipients,[authorized]);
  if(upgrade)return;
  const scope={principal_id:'owner',kind:'send',recipient:'wechat:name:李四',task_type:'message.text'};
  const grant=JSON.parse(Buffer.from(await storage.read(SEND_CONSENTS,digest(scope))).toString());
  assert.equal(grant.confirmation_id,confirmation_id);
  const file={...scope,recipient:'wechat:name:张三',task_type:'message.file'};
  await storage.publish(SEND_CONSENTS,digest(file),Buffer.from(JSON.stringify({...grant,...file})));
  const next=await runtime.submit({...raw({}),media_type:'text',mime:'text/plain;charset=utf-8',payload:Buffer.from('发微信')},source,randomUUID(),true);
  entry=await admitted(next.processed_event.processed_event_id);
  const literal='wechat:'+'李'.repeat(188),long={...scope,recipient:'wechat:name:'+literal};
  await storage.publish(SEND_CONSENTS,digest(long),Buffer.from(JSON.stringify({...grant,...long})));
  for(const recipient of ['李四','张三','name:'+literal])assert.equal((await invoke({...send,harness_session_id,recipient})).structuredContent.status.state,'accepted');
  for(const recipient of ['','搜索','wechat:id:wxid_1'])
    assert.equal((await invoke({...send,recipient})).content[0].text,'没找到这个联系人，请主人说清楚是谁。');
  await revokeSendConsent({admission:runtime.admission,storage,ownerOrigin:async()=>undefined},
    {run_id:entry.record.run_id!,session_id:entry.record.session_id,tool_call_id:randomUUID()},scope);
  assert.equal((await invoke({...send,harness_session_id})).content[0].text,'授权已撤销');
  assert.deepEqual(await runtime.voiceConfirmations(source),[]);
  assert.deepEqual(f.steers.map(s=>s.authorized_send_recipient),[authorized,{...authorized,recipient:'张三'},{...authorized,recipient:literal}]);
});
