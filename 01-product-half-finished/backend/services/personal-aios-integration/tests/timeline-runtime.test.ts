import {scope as cleanupScope,TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import {waitForCondition as until} from './native-run-stream-fixture.ts';
import {succeeded} from '../../../../../capability/sdk/ts/receipt.ts';
import test from 'node:test';
import {channel} from 'node:diagnostics_channel';
import assert from 'node:assert/strict';
import {mkdtemp,rm,appendFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {PersonalAIOSRuntime,RunAdmission,HermesClient,NATIVE_RUN_SHAPE_SHA256,type NativeRun,type PendingVoiceConfirmation,type ErrandProgress} from './native-source-fixture.ts';
import {HealthStore} from '../src/health/store.ts';
import {RuntimeEventStore,installRuntimeEventStore} from '../src/self-events.ts';
import {PosixStorage} from '../src/storage.ts';
import {UnifiedIngress} from '../src/ingress.ts';
import {RawArchive} from '../src/archive.ts';
import {OutputAuthority} from '../src/output.ts';
import {EVENT_SCHEMA,canonical,digest,sha256,runScope,principalAttribution,ownerActionGrant,type RawEvent} from '../src/contracts.ts';
import {PHONE_CAPABILITIES,MAC_CAPABILITIES,GLASSES_CAPABILITIES,StaticFixtureDeviceAuthority,type RegisteredDevice} from '../src/source-authority.ts';
import {nativeApprovalId} from '../src/voiceprint/confirmation.ts';
import {decideSend} from '../src/capability/send-consent.ts';
import {SEND_CONSENTS} from '../src/capability/send-identity.ts';
import {parseErrandResult} from '../../../phase0/gateway/src/errand-spool.ts';
import {buildTimelineContext} from '../src/timeline.ts';
import {handoffWorkId} from '../src/work-record.ts';

async function fixture(t:test.TestContext,notifications?:{title:string;body:string}[]|((notice:{title:string;body:string})=>Promise<void>),voice?:{calls:number},stagingOutreach?:ConstructorParameters<typeof PersonalAIOSRuntime>[0]['staging_outreach'],historyWait?:{aborted:number}){
  const root=await mkdtemp(join(tmpdir(),'paios-timeline-runtime-')),storage=new PosixStorage(join(root,'storage'));
  const runs=new Map<string,NativeRun>(),inputs=new Map<string,{input:string;session_id:string}>(),decisions:unknown[]=[],mirrors=new Map<string,{session:string;input:string;captured_at:string}>(),bodies:{input:string;instructions:string;session_id:string;turn_budget?:string}[]=[];let sequence=0;
  const histories=new Map<string,{role:string;content:string;timestamp:number;tool_calls?:unknown}[]>();
  const interims=new Set<string>();
  // Exercise HermesClient's actual wire decoder and approval response validation.
  const native=new HermesClient('http://127.0.0.1:1','fixture-token-abcdefghijklmnop',1000000,1048576,'/fixture',async(input,init)=>{
    const url=new URL(String(input)),prefix=url.pathname.match(/^\/p\/([^/]+)/u),path=prefix?url.pathname.slice(prefix[0].length):url.pathname,
      profileHome=prefix?`/fixture/profiles/${prefix[1]}`:'/fixture',body=init?.body?JSON.parse(String(init.body)):undefined;
    if(path==='/v1/paios/front-turn'){
      const session=`native-front-${body.session_id}`;
      // The native endpoint is idempotent per processed event: a replay returns the same transcript without a second message.
      if(!mirrors.has(body.processed_event_id)){
        const messages=histories.get(session)??[];histories.set(session,messages);
        messages.push({role:'user',content:body.input,timestamp:Date.parse(body.captured_at)/1000});
      }
      mirrors.set(body.processed_event_id,{session,input:body.input,captured_at:body.captured_at});
      return Response.json({session_id:session,processed_event_id:body.processed_event_id});
    }
    if(path==='/api/sessions'){
      if(historyWait)await new Promise<void>((_resolve,reject)=>init!.signal!.addEventListener('abort',()=>{historyWait.aborted++;reject(init!.signal!.reason);},{once:true}));
      return Response.json({data:[...histories.keys()].reverse().map(id=>({id}))});
    }
    if(path.startsWith('/api/sessions/'))return Response.json({data:histories.get(decodeURIComponent(path.split('/')[3]!))??[]});
    if(path==='/v1/runs'){
      inputs.set(body.session_id,body);
      bodies.push(body);const messages=histories.get(body.session_id)??[];histories.set(body.session_id,messages);
      messages.push({role:'user',content:body.input,timestamp:Date.now()/1000});
      const run:NativeRun={run_id:`run-${++sequence}`,session_id:body.session_id,conversation_session_id:body.session_id,status:'running'};runs.set(run.run_id,run);
      return Response.json({schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:profileHome,...run},{status:202});
    }
    const run=runs.get(path.split('/')[3]!)!;
    if(path.endsWith('/events')){
      let timer:ReturnType<typeof setTimeout>|undefined,closed=false,seq=0,previous='';
      return new Response(new ReadableStream<Uint8Array>({start(controller){
        const close=()=>{if(closed)return;closed=true;clearTimeout(timer);controller.close();};
        init?.signal?.addEventListener('abort',close,{once:true});
        const emit=(event:Record<string,unknown>)=>controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({run_id:run.run_id,timestamp:Date.now()/1000,...event})}\n\n`));
        const observe=()=>{
          if(closed)return;
          const current=JSON.stringify(run);
          if(current!==previous){
            emit({event:previous?'run.updated':'run.snapshot',seq:++seq,activity_events:[],
              run:{schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:profileHome,...run}});
            if(!previous&&interims.delete(run.conversation_session_id!)){
              const interim={event:'message.interim',seq:++seq,text:'正在核对日程'};
              emit(interim);emit(interim);
            }
            previous=current;
          }
          if(['completed','failed','cancelled','canceled','interrupted','expired'].includes(run.status)){close();return;}
          timer=setTimeout(observe,5);
        };observe();
      },cancel(){closed=true;clearTimeout(timer);}}),{headers:{'content-type':'text/event-stream'}});
    }
    if(path.endsWith('/approval')){
      decisions.push(body);run.approval_results=[{...run.approval!,choice:body.choice,reason:'resolved',
        ...(body.confirmation?{confirmation:{...body.confirmation,confirmed_at:'2026-10-22T00:00:00.000Z'}}:{})}];delete run.approval;run.status='running';
      return Response.json({object:'hermes.run.approval_response',run_id:run.run_id,request_id:body.request_id,choice:body.choice,
        ...(run.approval_results[0]!.confirmation?{confirmation:run.approval_results[0]!.confirmation}:{})});
    }
    if(path.endsWith('/stop'))run.status='cancelled';
    return Response.json({schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:profileHome,...run});
  });
  const devices=[['phone','phone','owner',PHONE_CAPABILITIES],['mac','mac','owner',MAC_CAPABILITIES],['glasses','glasses','owner',GLASSES_CAPABILITIES],['foreign','mac','other',MAC_CAPABILITIES]].map(([device_id,device_type,principal_id,capabilities])=>({
    principal_id,device_id,device_type,capabilities,channel:'fixture',consent_ref:'fixture',route_version:'route',output_modes:voice?['text','voice']:['text'],token_sha256:sha256(String(device_id))}));
  const health=HealthStore.open(join(root,'health'));
  const admission=new RunAdmission(storage,native,{max_pending_events:8,max_pending_bytes:65536,max_event_age_ms:100000,poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'timeline-test'});
  const output=new OutputAuthority(storage,{listRunReceipts:async()=>({sources:[]}),...(voice?{tts:{synthesize:async()=>{voice.calls++;throw new Error('UNEXPECTED_CALL_TTS');}}}:{})});
  const authority=Object.assign(new StaticFixtureDeviceAuthority([...devices,
    {...devices[0],channel:'background_scheduled',token_sha256:sha256('scheduled')} ] as never),{
    scheduled:async()=>authority.authenticate('scheduled')});
  const errors:unknown[]=[],archive=new RawArchive(storage,8192),runtime=new PersonalAIOSRuntime({storage,archive,native,health,
    admission,time_zone:'Asia/Shanghai',
    output,sourceAuthority:authority,skill:'controlled',max_read_bytes:8192,automatic_output:{onError:error=>errors.push(error)},
    ...(stagingOutreach?{staging_outreach:stagingOutreach}:{}),
    ...(notifications?{notify:async(notice:{title:string;body:string})=>{if(typeof notifications==='function')await notifications(notice);else notifications.push(notice);}}:{})});
  await runtime.configureTimeline({directory:join(root,'timeline')});
  cleanupScope(t).defer(()=>rm(root,{recursive:true,force:true}));cleanupScope(t).defer(async()=>{await runtime.close();});
  const [phone,mac,glasses,foreign]=await Promise.all(['phone','mac','glasses','foreign'].map(id=>runtime.authenticate(id)));
  const raw=(source:RegisteredDevice,event_id:string,payload:string|object):RawEvent=>({schema_version:EVENT_SCHEMA,event_id,device_id:source.device_id,device_type:source.device_type,
    captured_at:new Date().toISOString(),source:{channel:'fixture'},media_type:typeof payload==='string'?'text':'app_event',mime:typeof payload==='string'?'text/plain;charset=utf-8':'application/json',representation:'uploaded_original',payload:Buffer.from(typeof payload==='string'?payload:JSON.stringify(payload))});
  const admittedRun=async(source:RegisteredDevice,session:string,processed:string)=>{
    const event=await until(()=>runtime.event(source,session,processed),value=>!!value.admission.run_id);
    const run=runs.get(event.admission.run_id!);assert.ok(run);
    const binding=await admission.getNativeBinding(source.principal_id,session,processed);assert.ok(binding);
    assert.equal(event.admission.session_id,session);
    assert.equal(run.conversation_session_id,binding.requested_session_id);
    assert.equal(run.session_id,binding.requested_session_id);
    const raw=await native.status(run.run_id,native.consumerScope(binding));
    assert.equal(raw.profile_home,binding.profile_home);
    return run;
  };
  return {admittedRun,runtime,output,archive,storage,native,admission,health,authority,root,phone:phone!,mac:mac!,glasses:glasses!,foreign:foreign!,raw,runs,inputs,decisions,errors,mirrors,bodies,histories,interims};
}
const ownerConfirmation=(run_id:string,request_id='')=>({confirmation_id:nativeApprovalId('owner',run_id,request_id),
  confirmed_by:'owner',surface:{device_id:'phone',device_type:'phone'},confirmed_at:'2026-10-22T00:00:00.000Z'});

test('typed submission survives its native history deadline without resending or claiming history is empty',async t=>{
  const historyWait={aborted:0},f=await fixture(t,undefined,undefined,undefined,historyWait);
  const raw=f.raw(f.phone,'history-deadline','controlled request');
  raw.captured_at='2026-11-25T23:30:00.000Z';
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-25T23:35:37.000Z')});
  const accepted=await f.runtime.submit(raw,f.phone,'history-deadline-session',true);
  assert.equal(accepted.processed_event.event_id,'history-deadline');
  assert.equal(historyWait.aborted,1,'the existing timeline deadline cancels the stalled history HTTP read');
  await until(()=>f.bodies.length,count=>count===1);
  assert.equal(f.bodies[0]!.instructions,'controlled','run instructions stay the byte-stable skill');
  assert.equal(f.bodies[0]!.session_id,'history-deadline-session');
  const admitted=await until(()=>f.runtime.event(f.phone,'history-deadline-session',accepted.processed_event.processed_event_id),value=>value.admission.run_id==='run-1');
  assert.equal(admitted.admission.run_id,'run-1');
  assert.equal(f.runtime.turnContext({run_id:'run-1'}).context,
    '本轮收到时间（本地）：2026-11-26T07:35:37.000+08:00\n【同一条时间线】暂不可读取，不能据此认定此前没有对话。');
  assert.equal(f.bodies.length,1,'the first submitted D starts one native run without a terminal resend');
});

test('timeline history deadline handling preserves caller cancellation and actual service errors',async()=>{
  const caller=new AbortController(),cancelled=new Error('controlled caller cancellation');caller.abort(cancelled);
  await assert.rejects(buildTimelineContext({signal:caller.signal,sessionOwner:async()=>undefined},'owner','session'),error=>error===cancelled);
  for(const failure of [new Error('controlled history failure'),new DOMException('controlled upstream timeout','TimeoutError')])
    await assert.rejects(buildTimelineContext({sessionOwner:async()=>undefined,
      native:{sessions:async()=>{throw failure;},messages:async()=>[],toolName:()=>undefined}},'owner','session'),error=>error===failure);
});

test('native user metadata cannot become an owner turn or hide valid timeline history',async t=>{
  const f=await fixture(t),session='native-metadata-history',text='Retain the source owner request.';
  const accepted=await f.runtime.submit(f.raw(f.phone,'native-metadata-owner',text),f.phone,session,true);
  const run=await f.admittedRun(f.phone,session,accepted.processed_event.processed_event_id);
  const rows=f.histories.get(run.session_id!)!,at=Date.now()/1000;
  rows.push({role:'user',content:JSON.stringify({principal_id:'owner',processed_event_id:'d:'+'f'.repeat(64)}),timestamp:at},
    {role:'assistant',content:'This answer followed metadata rather than an owner turn.',timestamp:at+1},
    {role:'user',content:JSON.stringify(accepted.processed_event),timestamp:at+2},
    {role:'assistant',content:'The authenticated owner request remains visible.',timestamp:at+3});
  const context=await buildTimelineContext({native:{sessions:f.native.sessions.bind(f.native),messages:f.native.messages.bind(f.native),
    toolName:name=>f.runtime.capabilityGateway.resolve(name)?.tool.name},
    sessionOwner:async id=>id===run.session_id?'owner':undefined},'owner',run.session_id!);
  assert.match(context,/主人：Retain the source owner request\./);
  assert.match(context,/依米：The authenticated owner request remains visible\./);
  assert.ok(!context.includes('This answer followed metadata'));
  assert.ok(!context.includes('processed_event_id'));
});

test('package confirmation uses the existing owner surface and starts exactly one new native run for its result',async t=>{
  const f=await fixture(t),session='package-confirmation';
  await f.runtime.submit(f.raw(f.phone,'package-request','把消息发给小李'),f.phone,session,true);
  const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),value=>!!value);
  const bound=await until(()=>f.admission.find(run!.run_id,session),value=>!!value);
  const root={session_id:run!.session_id!,turn_id:'fixture-parent-turn',task_id:'fixture-parent'};
  await f.admission.observeHook({hook:'pre_llm_call',payload:{...root,input_sha256:sha256(f.inputs.get(root.session_id)!.input)}});
  await f.admission.observeHook({hook:'subagent_start',payload:{parent_session_id:root.session_id,parent_turn_id:root.turn_id,
    parent_subagent_id:root.task_id,child_session_id:'fixture-child-session',child_subagent_id:'native-child'}});
  await f.admission.observeHook({hook:'pre_llm_call',payload:{session_id:'fixture-child-session',turn_id:'fixture-child-turn',
    task_id:'native-child',input_sha256:sha256('fixture child')}});
  const receipts:unknown[]=[],executed:unknown[]=[];
  await f.runtime.attachCapabilityConsent({
    result:async()=>undefined,execute:async call=>{executed.push(call);return succeeded();},
    spend:async()=>({action:'block',message:'CASHIER_REQUIRED'}),selfChange:async()=>({action:'block',message:'RELEASE_REQUIRED'}),
    receipt:async(_,body)=>{receipts.push(body);},error:error=>f.errors.push(error),
    followUp:async(call,body,id)=>{await f.runtime.capabilityFollowUp(call,{receipt_ref:'fixture-ledger-result',model_view:JSON.stringify(body)},id);}
  });
  f.native.capability=async(operation,body:any)=>{
    assert.equal(operation,'prepare');return {args:body.args,consent:{target:body.args.target,message_kind:'text'}};
  };
  await f.runtime.capabilityCall('decide',{tool_name:'send_message',session_id:'fixture-child-session',
    task_id:'native-child',turn_id:'fixture-child-turn',tool_call_id:'send',api_request_id:'fixture-attempt',middleware_trace:[],
    args:{action:'send',target:'email:fixture@example.com',message:'原文',owner_requested:true}});
  const [card]=await f.runtime.voiceConfirmations(f.phone);assert.equal(card!.kind,'native_approval');
  await f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'waiting'},args:{reply_mode:'none'}});
  run!.status='completed';
  await until(()=>f.runtime.event(f.phone,session,bound!.d.processed_event_id),value=>value.admission.state==='completed');
  await f.runtime.confirmVoice(f.phone,{confirmation_id:card!.confirmation_id,choice:'approve'});
  await until(()=>f.runs.size,value=>value===2);
  await assert.rejects(f.runtime.scheduleContext({run_id:run!.run_id,session_id:session,tool_call_id:'send'}),/SCHEDULE_RUN_BINDING_REQUIRED/);
  const result=f.bodies.at(-1)!;assert.ok(result.input.includes('capability_result'));
  assert.ok(!result.input.includes('fixture-ledger-result'));
  assert.ok(result.input.includes('model_view'));
  await f.runtime.confirmVoice(f.phone,{confirmation_id:card!.confirmation_id,choice:'approve'});
  await until(()=>f.storage.list('capability-followup-inputs'),value=>value.length===1);
  assert.equal(executed.length,1);assert.equal(f.runs.size,2);
  const resultRun=[...f.runs.values()].find(value=>value.run_id!==run!.run_id)!;
  const followup=await until(()=>f.admission.find(resultRun.run_id,session),value=>!!value);
  assert.equal((followup!.d.content.app_event as {receipt_ref:string}).receipt_ref,'fixture-ledger-result');
  assert.deepEqual(await ownerActionGrant(followup!.d,async()=>bound!.d,{payment_source:{...f.phone,chat_ui:true}}),[]);
});

test('rollback status persists offline as an operational event without owner outreach',async t=>{
  const events:unknown[]=[],bus=channel('paios.runtime.events'),listener=(event:unknown)=>events.push(event);
  bus.subscribe(listener);cleanupScope(t).defer(()=>bus.unsubscribe(listener));
  const f=await fixture(t),value={principal_id:'owner',device_id:'phone',id:'release-rollback:drill-1',text:'系统消息：已回退。',captured_at:new Date().toISOString(),
    system_event:{type:'release_rollback' as const,release_id:'drill-1',reason:'unhealthy_window' as const,
      images:[{service:'gateway',variable:'PAIOS_GATEWAY_IMAGE',candidate:`sha256:${'a'.repeat(64)}`,previous:`sha256:${'b'.repeat(64)}`}]}};
  const store=new RuntimeEventStore({directory:join(f.root,'runtime-events')}),detach=installRuntimeEventStore(store);
  cleanupScope(t).defer(async()=>{detach();await store.close();});
  await f.runtime.scheduledDelivery(value);
  const first=await store.read();
  assert.equal(first.length,1);
  assert.deepEqual(first.map(({kind,status})=>({kind,status})),[{kind:'release_rollback',status:'completed'}]);
  assert.equal((await f.storage.list('system-events')).length,1);
  assert.deepEqual(f.runtime.timeline!.page('owner').items,[]);
  let delivered=0;
  const stopCare=await f.runtime.watchCare(f.phone,async()=>{delivered++;return true;});
  cleanupScope(t).defer(stopCare);
  await f.runtime.scheduledDelivery(value);
  await f.runtime.scheduledDelivery(value);
  assert.equal(delivered,0);
  assert.equal((await f.storage.list('system-notice-deliveries')).length,0);
  assert.equal(f.runtime.timeline!.page('owner').items.length,0);
  await assert.rejects(f.runtime.scheduledDelivery({...value,text:'different evidence'}),/SYSTEM_EVENT_CONFLICT/);
  assert.equal(f.runs.size,0);
  assert.deepEqual(events.map(event=>(event as {kind:string}).kind),['release_rollback']);
  assert.deepEqual(await store.read(),first,'notification retries and duplicate delivery do not repeat diagnostics');
  detach();await stopCare();
  const detached={...value,id:'release-rollback:drill-detached',system_event:{...value.system_event,release_id:'drill-detached'}};
  await f.runtime.scheduledDelivery(detached);
  assert.equal(f.runtime.timeline!.page('owner').items.length,0);
  assert.equal(events.length,2,'the producer still publishes after the store detaches');
  assert.deepEqual(await store.read(),first,'detach removes the installed bus listener');
});

test('parallel rollback records remain silent and malformed system evidence is rejected',async t=>{
  const f=await fixture(t),value={principal_id:'owner',device_id:'phone',id:'release-rollback:drill-2',text:'系统消息：已回退。',captured_at:new Date().toISOString(),
    system_event:{type:'release_rollback' as const,release_id:'drill-2',reason:'restart_storm' as const,
      images:[{service:'gateway',variable:'PAIOS_GATEWAY_IMAGE',candidate:`sha256:${'a'.repeat(64)}`,previous:`sha256:${'b'.repeat(64)}`}]}};
  let delivered=0;
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>{delivered++;return true;}));
  await Promise.all([f.runtime.scheduledDelivery(value),f.runtime.scheduledDelivery(value)]);
  assert.equal(delivered,0);assert.equal((await f.storage.list('system-events')).length,1);
  await assert.rejects(f.runtime.scheduledDelivery({...value,system_event:null as never}),/SYSTEM_EVENT_REQUIRED/);
});

test('release status records stay out of owner conversation and reject malformed evidence',async t=>{
  const events:unknown[]=[],bus=channel('paios.runtime.events'),listener=(event:unknown)=>events.push(event);
  bus.subscribe(listener);cleanupScope(t).defer(()=>bus.unsubscribe(listener));
  const f=await fixture(t),delivered:string[]=[];
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async(id)=>{delivered.push(id);return true;}));
  const shipped={principal_id:'owner',device_id:'phone',id:'release-shipped:0123abcd-20261020T010000Z',text:'系统消息：依米修好了「x」。',captured_at:new Date().toISOString(),
    system_event:{type:'release_shipped' as const,release_id:'0123abcd-20261020T010000Z',request_id:'a1b2c3d4e5f6',commit:'c'.repeat(40)}};
  const reverted={...shipped,id:'release-reverted:0123abcd-20261020T010000Z',text:'系统消息：已按你的要求换回上一个版本。',
    system_event:{type:'release_reverted' as const,release_id:'0123abcd-20261020T010000Z',commit:'d'.repeat(40)}};
  await f.runtime.scheduledDelivery(shipped);await f.runtime.scheduledDelivery(shipped);await f.runtime.scheduledDelivery(reverted);
  assert.deepEqual(delivered,[]);
  assert.deepEqual(f.runtime.timeline!.page('owner').items,[]);
  assert.deepEqual(events.map(event=>(event as {kind:string}).kind),['release_shipped','release_reverted']);
  await assert.rejects(f.runtime.scheduledDelivery({...shipped,id:'release-shipped:other',system_event:{...shipped.system_event,release_id:'other',commit:'short'}}),/SYSTEM_EVENT_REQUIRED/);
  await assert.rejects(f.runtime.scheduledDelivery({...shipped,id:'release-rollback:0123abcd-20261020T010000Z'}),/SYSTEM_EVENT_REQUIRED/);
  await assert.rejects(f.runtime.scheduledDelivery({...shipped,id:'release-shipped:x2',system_event:{...shipped.system_event,release_id:'x2',request_id:'NOT-HEX'}}),/SYSTEM_EVENT_REQUIRED/);
});

test('RQ-102 reset notice queued by release.py uses the ordinary owner scheduled-delivery path',async t=>{
  const {execFileSync}=await import('node:child_process'),{fileURLToPath}=await import('node:url');
  const f=await fixture(t),root=fileURLToPath(new URL('../../../../../',import.meta.url));
  const state=join(f.root,'release-state'),releaseId='a'.repeat(64),receipt=join(state,'data-reset-RQ-102-N15.json');
  const python=process.env.PAIOS_HERMES_PYTHON??'python3';
  const producer=[
    'import json',
    'import sys',
    'from pathlib import Path',
    'from types import SimpleNamespace',
    'root=Path(sys.argv[1]); state=Path(sys.argv[2]); state.mkdir(parents=True,exist_ok=True)',
    "sys.path.insert(0,str(root/'deploy/cloud'))",
    'from release import notice',
    "host=SimpleNamespace(config={'owner':{'principal_id':'owner','device_id':'phone'}},lock_path=lambda:state/'release.lock')",
    "path=state/'notices'/('reset-backup-failed-'+sys.argv[3]+'.json')",
    "if sys.argv[5]=='requeue': path.unlink()",
    "notice(host,'reset-backup-failed',sys.argv[3],'RQ-102 保留副本校验失败。请检查：local-0.tar。完整列表见 '+sys.argv[4],",
    "       fixed=True,captured_at='2026-10-29T12:34:56.000Z')",
    "print(json.dumps({'body':json.loads(path.read_text()),'bytes':path.read_bytes().hex()}))",
  ].join('\n');
  const produce=(mode:string)=>JSON.parse(execFileSync(python,['-c',producer,root,state,releaseId,receipt,mode],
    {cwd:root,encoding:'utf8',timeout:15000,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}}));
  const first=produce('initial'),queued=first.body;
  assert.deepEqual(Object.keys(queued).sort(),['captured_at','device_id','id','principal_id','text']);
  assert.equal(queued.captured_at,'2026-10-29T12:34:56.000Z');
  assert.equal(queued.id,`reset-backup-failed:${releaseId}`);
  assert.equal('system_event' in queued,false);
  const delivered:string[]=[];
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async(id,text)=>{delivered.push(id);assert.equal(text,queued.text);return true;}));
  await f.runtime.scheduledDelivery(queued as never);
  await f.runtime.scheduledDelivery(queued as never);
  const requeued=produce('requeue');
  assert.deepEqual(requeued,first,'the fixed notice can be requeued byte-for-byte after outbox consumption');
  await f.runtime.scheduledDelivery(requeued.body as never);
  assert.deepEqual(delivered,[queued.id]);
  assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>[item.item_id,item.kind,item.via]),
    [[`her-${queued.id}`,'yimi','proactive']]);
  assert.equal((await f.storage.list('scheduled-deliveries')).length,1);
  assert.equal((await f.storage.list('system-events')).length,0);
});

test('rollback context carries the current owner utterance exactly and never observation text',async t=>{
  const f=await fixture(t),words=['请把依米服务器软件退回上一版。','刚部署的服务器软件不合适，恢复部署前那版。',
    '撤销这次依米服务端软件更新，用之前的版本。','  换回原来的。\r\n"保留原话" e\u0301 🐦\t'+'先前版本。'.repeat(110)];
  for(const [index,text] of words.entries()){
    const session=`rollback-${index}`,accepted=await f.runtime.submit(f.raw(f.phone,session,text),f.phone,session,true);
    const run=await until(()=>f.admission.get('owner',session,accepted.processed_event.processed_event_id)?.run_id,Boolean);
    const context={run_id:run!,session_id:session,tool_call_id:`rollback-call-${index}`};
    assert.deepEqual(Buffer.from((await f.runtime.scheduleContext(context)).owner_request_text!),Buffer.from(text));
    await assert.rejects(f.runtime.scheduleContext({...context,session_id:'unbound'}),/SCHEDULE_RUN_BINDING_REQUIRED/);
  }
  const observed=await f.runtime.submit(f.raw(f.phone,'rollback-observation',{kind:'device_status',text:'换回原来的。'}),f.phone,'observation',false);
  const run=await until(()=>f.admission.get('owner','observation',observed.processed_event.processed_event_id)?.run_id,Boolean);
  const context=await f.runtime.scheduleContext({run_id:run!,session_id:'observation',tool_call_id:'observation-call'});
  assert.equal(context.allow_owner_mutation,false);assert.equal(context.owner_request_text,null);
});

test('call observations reach the main turn with archived audio and only verified owner speech grants instructions',async t=>{
  const f=await fixture(t),end=Date.now(),start=end-200;
  const original=await f.archive.archive({schema_version:EVENT_SCHEMA,event_id:'call-audio',device_id:f.phone.device_id,device_type:f.phone.device_type,
    captured_at:new Date(start).toISOString(),source:{channel:f.phone.channel},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',
    time_range:{kind:'interval',timebase_id:'utc_epoch_ms',start_ms:start,end_ms:end},payload:Buffer.alloc(6400)}, {...f.phone,submission:'observation'});
  for(const speaker of ['owner','owner_uncertain','speaker:1','unknown']){
    const session=`call-${speaker}`,accepted=await f.runtime.submitCallTurn(f.raw(f.phone,`speech-${speaker}`,{kind:'voice_turn',call_id:'call',turn:0,
      speaker,route:'handoff',user:speaker==='unknown'?'电视剧里的人说他中了五百万':'周五交方案',assistant:'',audio:{raw_ref:original.raw_ref,archive_revision:original.archive_revision,start_ms:start,end_ms:end}}),f.phone,session);
    const binding=await f.admission.getNativeBinding('owner',session,accepted.processed_event.processed_event_id);assert.ok(binding);
    const input=await until(()=>f.inputs.get(binding.requested_session_id),Boolean),d=JSON.parse(input!.input);
    const confirmation=speaker==='owner_uncertain'?f.runtime.voiceConfirmationFact(accepted.processed_event):null;
    if(speaker==='owner_uncertain')assert.equal(confirmation,null,'archived call observations never reopen a live identity card');
    assert.deepEqual(d,speaker==='owner'?accepted.processed_event:{...accepted.processed_event,voice_confirmation:confirmation});
    assert.ok(Array.isArray(d.content.audio_observations));
    const observation=d.content.audio_observations[0] as {speaker_ref:string;instruction_eligible:boolean;evidence_status:string;
      evidence:{raw_ref:string;processed_event_id:string}};
    assert.equal(observation.speaker_ref,speaker);assert.equal(observation.instruction_eligible,speaker==='owner');
    assert.equal(observation.evidence.raw_ref,original.raw_ref);assert.equal(observation.evidence.processed_event_id,d.processed_event_id);
    assert.equal(observation.evidence_status,'archived_audio');
    assert.equal(Object.hasOwn(input!,'memory_write'),false);assert.equal(principalAttribution(d),speaker==='owner'?'owner_call_turn':null);
    assert.equal(binding.scope,speaker==='owner'?'owner':speaker==='owner_uncertain'?'owner_uncertain':'guest');
    assert.equal(input!.session_id,binding.requested_session_id);
    if(speaker!=='owner')assert.notEqual(binding.requested_session_id,session);
    assert.deepEqual(await ownerActionGrant(d),speaker==='owner'?['desktop','terminal','file']:[]);
    const run=await until(()=>f.admission.get('owner',session,d.processed_event_id)?.run_id,Boolean);
    const context={run_id:run!,session_id:session,tool_call_id:`rollback-${speaker}`};
    if(speaker==='owner')assert.equal((await f.runtime.scheduleContext(context)).owner_request_text,(d.content.app_event as {user:string}).user);
    else await assert.rejects(f.runtime.scheduleContext(context),/SCHEDULE_OWNER_REQUIRED/);
    assert.equal((await f.archive.read(observation.evidence.raw_ref,'owner',original.archive_revision)).length,6400);
    if(speaker!=='owner'){
      const text=`${speaker==='owner_uncertain'?'声音待确认':'未确认说话人'}：${(d.content.app_event as {user:string}).user}`;
      assert.ok(f.runtime.timeline!.observations('owner').some(line=>line.text===text));
      assert.ok(!f.runtime.timeline!.page('owner').items.some(item=>item.text===text));
      if(speaker==='owner_uncertain'){
        await until(()=>f.runtime.event(f.phone,session,d.processed_event_id),value=>value.admission.state==='running');
        const live=f.runs.get(run!)!;
        live.output='我听见了。';live.status='completed';
        const {result}=await f.runtime.result(f.phone,session,d.processed_event_id);
        assert.ok(result.warnings.includes('OPEN_REQUIRED'));
        assert.equal(result.say,'');
      }
    }
  }
  await assert.rejects(f.runtime.submitCallTurn(f.raw(f.phone,'foreign-audio',{kind:'voice_turn',call_id:'call',turn:1,speaker:'owner',user:'x',
    audio:{raw_ref:original.raw_ref,archive_revision:'f'.repeat(64),start_ms:start,end_ms:end}}),f.phone,'bad-session'));
  const ownerItem=f.runtime.timeline!.page('owner').items.find(item=>item.text==='周五交方案')!;
  assert.ok(ownerItem);await f.archive.delete(original.raw_ref,'owner');
  assert.ok(!f.runtime.timeline!.page('owner').items.some(item=>item.item_id===ownerItem.item_id));
  const d=JSON.parse(f.inputs.get('call-owner')!.input);
  await assert.rejects(f.runtime.event(f.phone,'call-owner',d.processed_event_id),/RAW_DELETED/);
});

test('typed phone and Mac finals enter the conversation when sealed, before any ACK; a later ACK never duplicates them; attested call transcripts mirror the owner conversation',async t=>{
  const f=await fixture(t,[]);
  for(const source of [f.phone,f.mac]){
    const session=`session-${source.device_id}`,event=`typed-${source.device_id}`,raw=f.raw(source,event,`来自${source.device_id}`);
    const accepted=await f.runtime.submit(raw,source,session,true),d=accepted.processed_event;
    const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),value=>!!value);
    await until(()=>f.runtime.event(source,session,d.processed_event_id),value=>value.admission.state==='running');
    run!.output=`答复${source.device_id}`;run!.status='completed';
    const final=await until(()=>f.runtime.result(source,session,d.processed_event_id),value=>value.result.reply_phase==='sealed');
    assert.equal(final.result.reply_text,run!.output);
    assert.equal(final.result.say,'');
    // Zero ACKs: the owner left the app before her reply finished. What she said is history; delivery stays per device.
    assert.equal(final.result.delivery_status,'unknown');
    assert.equal(f.runtime.timeline!.page('owner').items.filter(item=>item.item_id===`her-${d.processed_event_id}`).length,1);
    await acknowledge(f.runtime,source,session,d.processed_event_id,final);
    assert.equal((await f.runtime.result(source,session,d.processed_event_id)).result.delivery_status,'rendered');
    await f.runtime.submit(raw,source,session,true);await f.runtime.result(source,session,d.processed_event_id);
    const items=f.runtime.timeline!.page('owner').items;
    assert.equal(items.filter(item=>item.item_id===`me-${event}`).length,1);assert.equal(items.filter(item=>item.item_id===`her-${d.processed_event_id}`).length,1);
    assert.equal(items.find(item=>item.item_id===`me-${event}`)!.source_class,source.device_type==='phone'?'iphone':'mac');
    assert.equal(items.find(item=>item.item_id===`her-${d.processed_event_id}`)!.text,run!.output);
  }
  const before=f.runtime.timeline!.page('owner').items;
  const call=await f.runtime.submitCallTurn(f.raw(f.phone,'call-turn',{kind:'voice_turn',call_id:'call-1',turn:0,speaker:'owner',route:'handoff',user:'电话里的话',assistant:'电话答复'}),f.phone,'call-session');
  const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id==='call-session'),value=>!!value);
  await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:'call-session',tool_call_id:'open'},args:{reply_mode:'text'}}),value=>(value as {status?:string}).status==='opened');
  run!.output='电话的最终答复';run!.status='completed';
  await until(()=>f.runtime.event(f.phone,'call-session',call.processed_event.processed_event_id),value=>value.admission.state==='completed');
  await f.runtime.result(f.phone,'call-session',call.processed_event.processed_event_id);
  await until(()=>f.runtime.timeline!.page('owner').items.some(item=>item.text==='电话的最终答复'),Boolean);
  assert.deepEqual(f.runtime.timeline!.page('owner').items.slice(0,before.length),before);
  assert.deepEqual(f.runtime.timeline!.page('owner').items.slice(before.length).map(item=>item.text),['电话里的话','电话答复','电话的最终答复']);assert.deepEqual(f.runtime.timeline!.page('other').items,[]);assert.deepEqual(f.errors,[]);
});

test('platform outreach during a call uses notification instead of sending text to the front',async t=>{
  const notices:{title:string;body:string}[]=[],f=await fixture(t,notices);let shown=0,spoken=0;
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>{shown++;return true;},async()=>{spoken++;return true;},undefined,()=>true,
    undefined,undefined,{session:'call',inCall:()=>true}));
  await f.runtime.scheduledDelivery({principal_id:'owner',device_id:'phone',id:'reminder',text:'该喝水了',captured_at:new Date().toISOString()});
  assert.equal(spoken,0);assert.equal(shown,0);assert.deepEqual(notices.map(value=>value.body),['该喝水了']);
});

test('only explicit call handoffs start a native run; other voice turns remain observations',async t=>{
  const f=await fixture(t);
  const delivered=t.mock.fn(async()=>true);
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,delivered,delivered));
  const turn={kind:'voice_turn',call_id:'front-call',turn:0,user:'你好',assistant:'你好呀',route:'front_only',speaker:'owner'};
  const raw=f.raw(f.phone,'front-turn',turn);
  const accepted=await f.runtime.submitCallTurn(raw,f.phone,'front-session');
  assert.equal(accepted.admission,null);assert.equal(f.runs.size,0);
  assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>item.text),['你好','你好呀']);
  await f.runtime.submitCallTurn(raw,f.phone,'front-session');
  assert.equal(f.runtime.timeline!.page('owner').items.length,2);assert.equal(f.runs.size,0);
  assert.equal(f.mirrors.size,1);
  const context=await f.runtime.callContext(f.phone,'next-call',undefined,'UTC',undefined,'owner');
  assert.match(context,/主人：你好/);assert.match(context,/依米：你好呀/);
  assert.equal(context.match(/你好呀/gu)?.length,1,'the native voice_turn contains the spoken reply once');
  assert.doesNotMatch(await f.runtime.callContext(f.foreign,'foreign-call',undefined,'UTC',undefined,'owner'),/你好呀/);
  assert.deepEqual(accepted.processed_event.content.app_event,turn);
  const handoff=await f.runtime.submitCallTurn(f.raw(f.phone,'handoff-turn',{...turn,turn:1,route:'handoff',handoff:{difficulty:'complex',intent:'安排明天',thinking:'enabled'}}),f.phone,'handoff-session');
  // Admission is limited to the explicit handoff.
  await until(()=>f.runtime.event(f.phone,'handoff-session',handoff.processed_event.processed_event_id),value=>!!value.admission.run_id);
  assert.equal(f.runs.size,1);
  assert.equal([...f.runs.values()][0]!.status,'running');
  const legacy=await f.runtime.submitCallTurn(f.raw(f.phone,'legacy-turn',{kind:'voice_turn',call_id:'legacy-call',turn:0,user:'记住这件事',assistant:'好的'}),f.phone,'legacy-session');
  assert.equal(legacy.admission,null);assert.equal(f.runs.size,1);
  for(const speaker of ['unknown','owner_uncertain','speaker:guest']){
    const other=await f.runtime.submitCallTurn(f.raw(f.phone,`other-front-turn:${speaker}`,{...turn,turn:2,user:'旁边有人在说话',speaker}),f.phone,'other-session');
    assert.equal(other.admission,null);assert.equal(f.runs.size,1);assert.equal(f.mirrors.size,1);
  }
  const minimal=await f.runtime.submitCallTurn(f.raw(f.phone,'legacy-minimal-turn',{kind:'voice_turn',speaker:'owner',user:'旧协议只有原话',assistant:'收到',route:'front_only'}),f.phone,'legacy-minimal-session');
  assert.equal(minimal.admission,null);
  assert.ok(f.runtime.timeline!.page('owner').items.some(item=>item.text==='旧协议只有原话'));
  const run=[...f.runs.values()][0]!,d=handoff.processed_event;
  await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:'handoff-session',tool_call_id:'silent'},args:{reply_mode:'none'}}),
    value=>(value as {status?:string}).status==='silent');
  run.output='这句不能播。';run.status='completed';
  const final=await f.runtime.result(f.phone,'handoff-session',d.processed_event_id);
  assert.equal(final.result.reply_mode,'none');
  await f.runtime.persistCallResult(f.phone,'handoff-session',d.processed_event_id);
  assert.equal(delivered.mock.callCount(),0);
  assert.deepEqual(f.errors,[]);
});

test('interrupted call replies retain the heard prefix or explicitly record an unknown in the timeline and call context',async t=>{
  const f=await fixture(t),session='heard-call';
  for(const [turn,assistant,assistant_heard] of [[0,'今天天气不错','partial'],[1,'','unknown'],[2,'我们明天见',undefined]] as const){
    await f.runtime.submitCallTurn(f.raw(f.phone,`heard-${turn}`,{kind:'voice_turn',call_id:'heard',turn,user:turn===1?'':`请求${turn}`,
      assistant,interrupted:turn!==2,...(assistant_heard?{assistant_heard}:{}),...(turn===0?{reply_to_turn:7,reply_to_message_id:'source-event'}:{}),route:'front_only',speaker:'owner'}),f.phone,session);
  }
  const items=f.runtime.timeline!.page('owner').items;
  assert.deepEqual(items.map(item=>item.text),['请求0','今天天气不错（回复被打断，以上是估计听到的前缀）','（回复被打断，实际听到的内容未知）','请求2','我们明天见']);
  assert.equal(items[1]!.call?.turn,7);
  const context=await f.runtime.callContext(f.phone,'next-call',undefined,'UTC',undefined,'owner');
  assert.match(context,/今天天气不错（回复被打断，以上是估计听到的前缀）/u);
  assert.match(context,/回复被打断，实际听到的内容未知/u);
  const [nativeSession,messages]=[...f.histories].find(([id])=>id.startsWith('native-front-'))!;
  const unknown=messages.findIndex(message=>JSON.parse(message.content).content.app_event.assistant_heard==='unknown');
  messages.splice(unknown+1,0,{role:'assistant',content:'',timestamp:messages[unknown]!.timestamp,tool_calls:[{function:{name:'paios_open_reply',arguments:'{"reply_mode":"none"}'}}]});
  const history=await buildTimelineContext({sessionOwner:async id=>id===nativeSession?'owner':undefined,native:{
    sessions:f.native.sessions.bind(f.native),messages:f.native.messages.bind(f.native),toolName:name=>name}},'owner','next-call');
  assert.match(history,/回复被打断，实际听到的内容未知/u);
  const next=await f.runtime.submitCallTurn(f.raw(f.phone,'heard-next',{kind:'voice_turn',call_id:'heard',turn:3,user:'下一个问题',assistant:'',route:'handoff',speaker:'owner'}),f.phone,session);
  const run=await f.admittedRun(f.phone,session,next.processed_event.processed_event_id);
  const receipt=await f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:session,tool_call_id:'heard-open'},args:{reply_mode:'text'}}) as {current_call_context:{text:string}[]};
  assert.ok(receipt.current_call_context.some(line=>line.text.includes('今天天气不错（回复被打断')));
  assert.ok(receipt.current_call_context.some(line=>line.text.includes('实际听到的内容未知')));
});

test('owner speech directed at another person stays sourced context without instruction eligibility or native admission',async t=>{
  const f=await fixture(t);
  const turn={kind:'voice_turn',call_id:'side-call',turn:0,user:'你先坐，我打个电话',assistant:'',route:'front_only',speaker:'owner',addressed_to_assistant:false};
  const accepted=await f.runtime.submitCallTurn(f.raw(f.phone,'side-turn',turn),f.phone,'side-session');
  assert.equal(accepted.admission,null);assert.equal(f.runs.size,0);assert.equal(f.mirrors.size,1);
  const [observation]=accepted.processed_event.content.audio_observations as {speaker_ref:string;instruction_eligible:boolean;text:string}[];
  assert.equal(observation!.speaker_ref,'owner');assert.equal(observation!.instruction_eligible,false);assert.equal(observation!.text,turn.user);
  assert.deepEqual(accepted.processed_event.content.app_event,turn);
  assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>item.text),[turn.user]);assert.deepEqual(f.errors,[]);
});

test('detached native task publishes its initial acknowledgement once while the next owner turn runs; final seal stays separate',async t=>{
  const f=await fixture(t),session='dispatch-session';
  assert.deepEqual(f.runtime.turnWork('owner'),{foreground_replies:[],background_work_count:0});
  const original=await f.runtime.submit(f.raw(f.mac,'original-task','整理这批资料'),f.mac,session,true);
  const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),value=>!!value);
  run!.output='我去整理，完成后告诉你。';run!.turn_exit_reason='delegation_waiting';
  const ackId=`dispatch-${original.processed_event.processed_event_id}`;
  await until(()=>f.runtime.timeline!.page('owner').items,items=>items.some(item=>item.item_id===ackId));
  const ack=f.runtime.timeline!.page('owner').items.find(item=>item.item_id===ackId)!;
  assert.equal(ack.kind,'notice');assert.equal(ack.text,run!.output);assert.equal(run!.status,'running');
  assert.equal(f.runtime.turnWork('owner').background_work_count,1);
  assert.equal(f.runtime.turnWork('other').background_work_count,0);
  await f.runtime.submit(f.raw(f.mac,'next-owner-turn','再检查一下日期'),f.mac,session,true);
  await until(()=>f.runs.size,size=>size===2);
  assert.equal(f.runtime.timeline!.page('owner').items.filter(item=>item.item_id===ackId).length,1);
  await f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'final-open'},args:{reply_mode:'text'}});
  run!.output='资料已整理，日期也已核对。';run!.turn_exit_reason='completed';run!.status='completed';
  await until(()=>f.runtime.result(f.mac,session,original.processed_event.processed_event_id),value=>value.result.reply_phase==='sealed'&&value.admission.state==='completed');
  const items=f.runtime.timeline!.page('owner').items;
  assert.equal(items.filter(item=>item.item_id===ackId).length,1);
  assert.equal(items.find(item=>item.item_id===`her-${original.processed_event.processed_event_id}`)?.text,run!.output);
  assert.equal(f.runtime.turnWork('owner').background_work_count,0);
  assert.deepEqual(f.errors,[]);
});

test('repeated delegation waits retain each opened reply across owner turns and terminal replay',async t=>{
  const f=await fixture(t),session='repeated-dispatch';
  const accepted=await f.runtime.submit(f.raw(f.mac,'multi-stage','整理资料，再核对日期'),f.mac,session,true),d=accepted.processed_event.processed_event_id;
  const run=await until(()=>[...f.runs.values()][0],value=>!!value);assert.ok(run);
  await until(()=>f.runtime.event(f.mac,session,d),value=>!!value.admission.run_id);
  const messages=f.histories.get(session)!,at=Date.now()/1000;
  const waitReply=async(id:string,text:string)=>{
    await f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:session,tool_call_id:id},args:{reply_mode:'text'}});
    messages.push({role:'tool',content:'{}',timestamp:at,tool_call_id:id} as never,
      {role:'assistant',content:text,timestamp:at,finish_reason:'stop'} as never);
    Object.assign(run,{output:text,turn_exit_reason:'delegation_waiting'});
    await until(()=>f.runtime.timeline!.page('owner').items,items=>items.some(item=>item.text===text));
  };
  await waitReply('open-first','我先整理资料。');
  await f.runtime.submit(f.raw(f.mac,'interleaved-owner','我还在，先告诉我现在几点'),f.mac,session,true);
  await until(()=>f.runs.size,size=>size===2);
  await waitReply('open-second','资料整理好了，我继续核对日期。');
  await f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:session,tool_call_id:'open-final'},args:{reply_mode:'text'}});
  Object.assign(run,{output:'日期核对完成。',turn_exit_reason:'completed',status:'completed'});
  await until(()=>f.runtime.result(f.mac,session,d),value=>value.result.reply_phase==='sealed');
  await f.runtime.result(f.mac,session,d);
  const replies=f.runtime.timeline!.page('owner').items.filter(item=>item.item_id===`her-${d}`||item.item_id.startsWith(`dispatch-${d}`));
  assert.deepEqual(replies.map(item=>[item.item_id,item.text]),[
    [`dispatch-${d}`,'我先整理资料。'],[`dispatch-${d}:2`,'资料整理好了，我继续核对日期。'],[`her-${d}`,'日期核对完成。']]);
  assert.equal(f.runs.get('run-2')!.status,'running','older task finalization leaves the current owner turn running');
  assert.deepEqual(f.errors,[]);
});

test('detached task link, progress, choice and first-send approval reach the owner during a newer turn; cancel keeps that turn',async t=>{
  const f=await fixture(t),session='interleaved-interim',cards:unknown[]=[],approvals:PendingVoiceConfirmation[][]=[];
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>true,undefined,undefined,undefined,undefined,undefined,
    {session,deliver:async card=>{cards.push(card);}}));
  await f.runtime.ownerInput(f.phone);
  cleanupScope(t).defer(await f.runtime.watchVoiceConfirmations(f.phone,async rows=>{approvals.push(rows);},error=>f.errors.push(error)));
  const original=await f.runtime.submit(f.raw(f.phone,'child-origin','发消息前先让我确认'),f.phone,session,true);
  const run=await until(()=>[...f.runs.values()][0],value=>!!value);assert.ok(run);
  const context={run_id:run.run_id,session_id:session,tool_call_id:'link'};
  await until(()=>f.runtime.event(f.phone,session,original.processed_event.processed_event_id),value=>!!value.admission.run_id);
  await f.runtime.tool('paios_open_reply',{context,args:{reply_mode:'text'}});
  Object.assign(run,{turn_exit_reason:'delegation_waiting',output:'请打开云手机链接：https://phone.example.test/session/isolated'});
  await until(()=>f.runtime.timeline!.page('owner').items,items=>items.some(item=>item.text===run.output));
  await f.runtime.submit(f.raw(f.phone,'newer-turn','先回答我另一个问题'),f.phone,session,true);
  await until(()=>f.runs.size,size=>size===2);
  await f.runtime.tool('paios_open_reply',{context:{...context,tool_call_id:'progress'},args:{reply_mode:'text'}});
  run.output='你刚问的进度：收件人已核对，等待你的选择。';
  await until(()=>f.runtime.timeline!.page('owner').items,items=>items.some(item=>item.text===run.output));
  const question=await f.runtime.tool('paios_terminal_question',{context:{...context,tool_call_id:'choice'},
    args:{question:'选择哪一个收件人？',options:[{id:'a',label:'张一',lines:[]},{id:'b',label:'张二',lines:[]}]}});
  assert.deepEqual(cards,[question]);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  run.approval={request_id:'first-send',question:'首次向张一发送这类消息，是否确认？',expires_at_ms:Date.now()+60000};
  run.status='waiting_for_approval';
  const pending=await until(()=>approvals.at(-1)??[],rows=>rows.some(row=>row.text===run.approval!.question));
  assert.equal(f.runs.get('run-2')!.status,'running');
  await f.runtime.confirmVoice(f.phone,{confirmation_id:pending[0]!.confirmation_id,choice:'approve'});
  assert.deepEqual(f.decisions.map(({confirmation,...decision}:any)=>decision),[{request_id:'first-send',choice:'once'}]);
  await f.runtime.cancelRunControl(f.phone,session,original.processed_event.processed_event_id);
  await until(()=>f.runtime.event(f.phone,session,original.processed_event.processed_event_id),value=>value.admission.state==='cancelled');
  assert.equal(f.runs.get('run-2')!.status,'running');
  assert.deepEqual(f.errors,[]);
});

test('a run resumed by delegated results keeps both opened replies: the earlier one reaches the timeline before the sealed one',async t=>{
  const f=await fixture(t),session='resumed-session';
  const original=await f.runtime.submit(f.raw(f.mac,'compound-task','改 Excel、发微信、开净化器'),f.mac,session,true),d=original.processed_event.processed_event_id;
  const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),value=>!!value);
  await until(()=>f.runtime.event(f.mac,session,d),value=>!!value.admission.run_id);
  const at=Date.now()/1000,summary='几件事分开说：Excel 算完了，微信也发了。',followUp='空气净化器办好了。';
  const open=(id:string)=>({role:'assistant',content:'',timestamp:at,tool_calls:[{id,type:'function',function:{name:'paios_open_reply',arguments:'{"reply_mode":"text"}'}}]});
  const opened=(id:string)=>({role:'tool',content:'{"status": "opened", "error_code": null}',timestamp:at,tool_call_id:id,tool_name:'paios_open_reply'});
  // Regression: the native delegation completion was already queued, so the run resumed right after its first final reply.
  await f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'open-summary'},args:{reply_mode:'text'}});
  f.histories.get(session)!.push(open('open-summary'),opened('open-summary'),{role:'assistant',content:summary,timestamp:at,finish_reason:'stop'} as never,
    {role:'user',content:'Native delegated work completed. Synthesize the verified results for the owner.',timestamp:at});
  await f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'open-follow-up'},args:{reply_mode:'text'}});
  f.histories.get(session)!.push(open('open-follow-up'),opened('open-follow-up'),{role:'assistant',content:followUp,timestamp:at,finish_reason:'stop'} as never);
  Object.assign(run!,{output:followUp,status:'completed'});
  await until(()=>f.runtime.timeline!.page('owner').items,items=>items.some(item=>item.item_id===`her-${d}`));
  const items=f.runtime.timeline!.page('owner').items.filter(item=>item.kind!=='owner');
  assert.deepEqual(items.map(item=>[item.item_id,item.text]),[[`dispatch-${d}`,summary],[`her-${d}`,followUp]]);
  assert.equal((await f.runtime.result(f.mac,session,d)).result.reply_text,followUp);
  assert.equal(f.runtime.timeline!.page('owner').items.filter(item=>item.text===summary).length,1);
  assert.deepEqual(f.errors,[]);
});

test('a result subscription to a D that ended without a run fails instead of waiting forever',async t=>{
  const f=await fixture(t),session='ended-unsent';
  await f.runtime.submit(f.raw(f.mac,'busy-turn','先做这个'),f.mac,session,true);
  await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),value=>!!value);
  const queued=await f.runtime.submit(f.raw(f.mac,'queued-turn','再做那个'),f.mac,session,true),d=queued.processed_event.processed_event_id;
  await f.runtime.cancelRunControl(f.mac,session,d);
  await until(()=>f.runtime.event(f.mac,session,d),value=>value.admission.state==='cancelled');
  // The errand spool resubscribes on every sweep; a silent wait here kept a finished errand `.done` forever.
  const failed=Promise.withResolvers<unknown>();
  await f.runtime.subscribeResult(f.mac,session,d,async()=>{failed.reject(new Error('no result exists'));},failed.resolve);
  assert.match(String((await failed.promise as {code?:string}).code),/RUN_NOT_ACCEPTED/);
});

for(const outbound of [true,false])test(`shared tool cap reports incomplete work once without OPEN or a successful final seal; notifier=${outbound}`,async t=>{
  const notifications:{title:string;body:string}[]=[],f=await fixture(t,outbound?notifications:undefined),session='cap-session';
  const accepted=await f.runtime.submit(f.raw(f.mac,'cap-task','整理资料并检查缺失项'),f.mac,session,true);
  const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),value=>!!value);
  run!.output='已完成：整理了三份资料。尚缺：核对第四份日期。';run!.turn_exit_reason='tool_call_cap_reached';run!.status='failed';
  const noticeId=`cap-${accepted.processed_event.processed_event_id}`;
  await until(()=>f.runtime.timeline!.page('owner').items,items=>items.some(item=>item.item_id===noticeId));
  if(outbound)await until(()=>notifications,list=>list.length===1);
  const notice=f.runtime.timeline!.page('owner').items.find(item=>item.item_id===noticeId)!;
  assert.equal(notice.kind,'notice');assert.match(notice.text,/任务未完成/);assert.ok(notice.text.includes(run!.output));
  if(outbound)assert.equal(notifications[0]!.body,notice.text);
  for(let n=0;n<2;n++){
    const result=await f.runtime.result(f.mac,session,accepted.processed_event.processed_event_id);
    assert.equal(result.admission.state,'failed');assert.equal(result.result.reply_phase,'failed');assert.equal(result.result.reply_text,'');assert.deepEqual(result.result.output_plan,[]);
  }
  assert.equal(f.runtime.timeline!.page('owner').items.filter(item=>item.item_id===noticeId).length,1);assert.equal(notifications.length,outbound?1:0);
  assert.equal(f.runtime.timeline!.page('owner').items.some(item=>item.item_id===`her-${accepted.processed_event.processed_event_id}`),false);assert.deepEqual(f.errors,[]);
});

test('paired Mac confirms native approvals with Touch ID within its principal',async t=>{
  const f=await fixture(t),phoneViews:PendingVoiceConfirmation[][]=[],macViews:PendingVoiceConfirmation[][]=[],macActionViews:PendingVoiceConfirmation[][]=[],foreignViews:PendingVoiceConfirmation[][]=[];
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>true));cleanupScope(t).defer(await f.runtime.watchCare(f.mac,async()=>true));await f.runtime.ownerInput(f.phone);
  const fail=(error:unknown)=>assert.fail(String(error));
  cleanupScope(t).defer(await f.runtime.watchVoiceConfirmations(f.phone,async rows=>{phoneViews.push(rows);},fail));
  cleanupScope(t).defer(await f.runtime.watchVoiceConfirmations(f.mac,async rows=>{macViews.push(rows);},fail,true));
  cleanupScope(t).defer(await f.runtime.watchVoiceConfirmations(f.foreign,async rows=>{foreignViews.push(rows);},fail,true));
  cleanupScope(t).defer(await f.runtime.watchVoiceConfirmations(f.mac,async rows=>{macActionViews.push(rows);},fail));
  await assert.rejects(f.runtime.watchVoiceConfirmations(f.glasses,async()=>{},fail,true),/VOICE_CONFIRMATION_DEVICE_REQUIRED/);
  await f.runtime.submit(f.raw(f.phone,'approval-event','请执行这次操作'),f.phone,'approval-session',true);
  const run=await until(()=>[...f.runs.values()][0],value=>!!value);assert.ok(run);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  run!.approval={request_id:'approval-1',question:'execute_code script execution. The script can spawn subprocesses or mutate files without passing through terminal command approval; approval is one-shot for this run.',expires_at_ms:Date.now()+60000};run!.status='waiting_for_approval';
  const pending=await until(()=>macViews.at(-1)??[],rows=>rows.length===1),id=pending[0]!.confirmation_id;
  await until(()=>phoneViews.at(-1)??[],rows=>rows.some(row=>row.confirmation_id===id));
  assert.equal(pending[0]!.kind,'native_approval');
  await until(()=>macActionViews.at(-1)??[],rows=>rows.some(row=>row.confirmation_id===id));
  assert.equal(pending[0]!.text,'执行代码可能启动进程或修改文件，且不会逐条经过终端命令审批。本次同意只对这次执行有效。');
  assert.equal((await f.runtime.voiceConfirmations(f.phone))[0]!.text,pending[0]!.text);
  assert.deepEqual((phoneViews.at(-1)??[]).map(row=>row.confirmation_id),pending.map(row=>row.confirmation_id));
  await assert.rejects(f.runtime.confirmVoice(f.mac,{confirmation_id:id,choice:'approve'}),/VOICE_CONFIRMATION_APP_UPDATE_REQUIRED/);
  await assert.rejects(f.runtime.confirmVoice(f.mac,{confirmation_id:id,choice:'approve',auth:'face_id'}),/VOICE_CONFIRMATION_BIOMETRIC_INVALID/);
  await assert.rejects(f.runtime.confirmVoice(f.foreign,{confirmation_id:id,choice:'approve',auth:'touch_id'}),/VOICE_CONFIRMATION_SCOPE_DENIED/);
  await assert.rejects(f.runtime.confirmVoice({...f.mac},{confirmation_id:id,choice:'approve',auth:'touch_id'}),/DEVICE_REGISTRY_BINDING_REQUIRED/);
  assert.deepEqual(f.decisions,[]);assert.ok(foreignViews.every(rows=>rows.length===0));
  await f.runtime.confirmVoice(f.mac,{confirmation_id:id,choice:'approve',auth:'touch_id'});
  await until(()=>macViews.at(-1),rows=>rows?.length===0);await until(()=>phoneViews.at(-1),rows=>rows?.length===0);
  assert.deepEqual((f.decisions[0] as any).confirmation.surface,{device_id:'mac',device_type:'mac'});
  assert.deepEqual(f.decisions.map(({confirmation,...decision}:any)=>decision),[{request_id:'approval-1',choice:'once'}]);assert.deepEqual(f.errors,[]);
});

test('native cron failure enters the original owner session once without becoming an owner instruction',async t=>{
  const f=await fixture(t),session='owner-cron-origin';
  const origin=await f.runtime.submit(f.raw(f.phone,'create-cron','以后只读查价格'),f.phone,session,true);
  const ownerRun=await f.admittedRun(f.phone,session,origin.processed_event.processed_event_id);ownerRun.status='completed';ownerRun.output='';
  const failure={failure_source:'cron' as const,job_id:'cron-job:fire-one',title:'定时查价格',task:'只读查价格',
    terminal_reason:'failed' as const,answer:'第1步模型等待超时',evidence_ref:{tool:'cronjob_manage',action:'list',job_id:'cron-job'}};
  const request={principal_id:'owner',device_id:'phone',job_id:'cron-job',occurrence_id:'failure:fire-one',
    captured_at:new Date().toISOString(),origin_processed_event_id:origin.processed_event.processed_event_id,prompt:'只读查价格',skills:[],failure};
  const first=await f.runtime.scheduledTask(request),again=await f.runtime.scheduledTask(request);
  assert.equal(first.processed_event.processed_event_id,again.processed_event.processed_event_id);
  await until(()=>f.bodies.length,count=>count===2);
  const input=JSON.parse(f.bodies[1]!.input);
  const binding=await f.admission.getNativeBinding('owner',session,first.processed_event.processed_event_id);assert.ok(binding);
  assert.equal(binding.scope,'owner');assert.equal(binding.profile,'default');
  assert.equal(first.admission.session_id,session);assert.equal(f.bodies[1]!.session_id,binding.requested_session_id);assert.match(binding.requested_session_id,/^paios-selfcheck-/u);
  assert.equal(input.origin,'device_observation');
  assert.equal(principalAttribution(input),null);assert.equal(input.content.app_event.kind,'task_failure');
  assert.deepEqual(input.content.app_event.evidence_ref,failure.evidence_ref);
  assert.equal(input.content.app_event.title,failure.title);
  assert.deepEqual((await f.admission.getNativeBinding('owner',first.admission.session_id,first.processed_event.processed_event_id))?.grant_toolsets,['desktop','terminal','file']);
  [...f.runs.values()][1]!.status='completed';
});

for(const kind of ['scheduled_task','build_task'])test(`failed admitted ${kind} reports to the original owner session`,async t=>{
  const f=await fixture(t),session=`owner-${kind}`;
  const origin=await f.runtime.submit(f.raw(f.phone,`create-${kind}`,'检查并修复问题'),f.phone,session,true);
  const ownerRun=await until(()=>[...f.runs.values()][0],value=>!!value);ownerRun!.status='completed';ownerRun!.output='';
  const accepted=await f.runtime.scheduledTask({principal_id:'owner',device_id:'phone',job_id:'background-job',occurrence_id:'once',
    captured_at:new Date().toISOString(),origin_processed_event_id:origin.processed_event.processed_event_id,prompt:'只读检查',skills:[],
    ...(kind==='build_task'?{build_input_ref:origin.processed_event.processed_event_id}:{})});
  const run=await until(()=>[...f.runs.values()][1],value=>!!value);
  run!.status='failed';run!.output='native model step 1 failed';run!.updated_at=Date.now()/1000;
  await until(()=>f.bodies.length,count=>count===3);
  const body=f.bodies[2]!,app=JSON.parse(body.input).content.app_event;
  const failureD=JSON.parse(body.input),binding=await f.admission.getNativeBinding('owner',session,failureD.processed_event_id);assert.ok(binding);
  assert.equal(binding.scope,'owner');assert.equal(binding.profile,'default');
  assert.equal((await f.admission.getAsync('owner',session,failureD.processed_event_id))?.session_id,session);assert.equal(body.session_id,binding.requested_session_id);assert.match(binding.requested_session_id,/^paios-selfcheck-/u);assert.equal(app.kind,'task_failure');assert.equal(app.terminal_reason,'failed');
  assert.equal(app.failure_source,kind==='build_task'?'workshop':'cron');
  assert.deepEqual(app.evidence_ref,{tool:'session_search',session_id:run!.session_id,run_id:run!.run_id});
  assert.equal(app.answer,'native model step 1 failed');
  assert.notEqual(accepted.processed_event.processed_event_id,JSON.parse(body.input).processed_event_id);
  [...f.runs.values()][2]!.status='completed';
});

for(const terminal_reason of ['timed_out','failed','error','interrupted','cancelled_by_user'])
test(`phone ${terminal_reason} enters the main session once as source evidence`,async t=>{
  const f=await fixture(t),job_id='job-0123456789ab',session=`failure-${terminal_reason}`;
  const evidence={tool:'phone_status',job_id},result=parseErrandResult({principal_id:'owner',job_id,
    task:'只读查千问香辣蟹价格',title:'查香辣蟹价格',app:'千问',tier:'thorough',success:false,
    answer:'模型第1步等待到任务期限',terminal_reason,finished_at:new Date().toISOString(),evidence_ref:evidence});
  const raw=f.raw(f.mac,`errand:${job_id}`,{kind:'errand_result',...result});
  const first=await f.runtime.submitErrand(raw,f.mac,session);
  const replay=await f.runtime.submitErrand(raw,f.mac,session);
  assert.equal(first.processed_event.processed_event_id,replay.processed_event.processed_event_id);
  const run=await until(()=>[...f.runs.values()][0],value=>!!value);assert.ok(run);
  assert.equal(f.bodies.length,1);
  const input=JSON.parse(f.bodies[0]!.input);
  assert.equal(input.origin,'device_observation');
  assert.equal(principalAttribution(input),null);
  assert.equal(input.content.app_event.title,'查香辣蟹价格');
  assert.equal(input.content.app_event.terminal_reason,terminal_reason);
  assert.deepEqual(input.content.app_event.evidence_ref,evidence);
  assert.equal(input.content.text,undefined,'the failure must not become owner speech');
  assert.equal(f.bodies[0]!.session_id,session);
  run!.status='completed';run!.output='';
});

test('C8.2 errand and proactive finals dedupe outreach; C6.4 queued runs cannot open phone consent',async t=>{
  const f=await fixture(t),outreach:{id:string;text:string}[]=[];
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async(id,text)=>{outreach.push({id,text});return true;}));
  for(const kind of ['errand_result','scheduled_task','desktop_queue_task','build_task']){
    let build_input_ref:string|undefined;
    if(kind==='build_task'){
      const origin=await f.runtime.submit(f.raw(f.mac,'build-origin','整理发票'),f.mac,'build-origin',true);
      build_input_ref=origin.processed_event.processed_event_id;
      const original=await f.admittedRun(f.mac,'build-origin',build_input_ref);original.output='开始';original.status='completed';
    }
    const source=['scheduled_task','build_task'].includes(kind)?await f.authority.authenticate('scheduled'):f.mac;
    const accepted=kind==='scheduled_task'||kind==='build_task'?
      await f.runtime.scheduledTask({principal_id:'owner',device_id:'phone',job_id:`job-${kind}`,occurrence_id:'once',captured_at:new Date().toISOString(),prompt:'整理发票',skills:[],...(build_input_ref?{build_input_ref}:{})}):
      await f.runtime.submit(f.raw(source,`producer-${kind}`,{kind,job_id:'job-one',queue_id:'dq-test',task:'整理发票'}),source,`producer-${kind}`,false);
    const session=accepted.admission.session_id,run=await f.admittedRun(source,session,accepted.processed_event.processed_event_id);
    if(kind==='errand_result')assert.equal(f.bodies.find(body=>body.session_id===run!.session_id)?.turn_budget,'background');
    if(kind==='desktop_queue_task'){
      t.mock.timers.enable({apis:['Date'],now:Date.now()});
      run!.approval={request_id:'queue-consent',question:'不应打开这次确认',expires_at_ms:Date.now()+60000};run!.status='waiting_for_approval';
      await until(()=>f.decisions,rows=>rows.length===1);
      assert.deepEqual(await f.runtime.voiceConfirmations(f.phone),[]);delete run!.approval;run!.status='running';
      t.mock.timers.reset();
    }
    if(kind==='errand_result')await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'open'},args:{reply_mode:'text'}}),value=>(value as {status?:string}).status==='opened');
    run!.output=`完成 ${kind}`;run!.status='completed';
    const id=`her-${accepted.processed_event.processed_event_id}`;
    await until(()=>f.runtime.timeline!.page('owner').items,items=>items.some(item=>item.item_id===id));
    const final=await f.runtime.result(source,session,accepted.processed_event.processed_event_id);
    if(kind==='errand_result')await acknowledge(f.runtime,source,session,accepted.processed_event.processed_event_id,final);
    if(kind!=='errand_result')await until(()=>outreach,rows=>rows.some(row=>row.id===accepted.processed_event.processed_event_id));
    const items=f.runtime.timeline!.page('owner').items.filter(item=>item.item_id===id);
    // The sealed reply is the first writer and classifies itself; outreach's later delivery dedups on the same item id.
    assert.equal(items.length,1);assert.equal(items[0]!.text,run!.output);assert.equal(items[0]!.via,kind==='scheduled_task'?'proactive':kind==='build_task'?'text':'errand');
  }
  const reminder={captured_at:new Date().toISOString(),principal_id:'owner',device_id:'phone',id:'reminder-one',text:'该休息了'};
  await f.runtime.scheduledDelivery(reminder);await f.runtime.scheduledDelivery(reminder);
  assert.equal(f.runtime.timeline!.page('owner').items.filter(item=>item.item_id==='her-reminder-one').length,1);
  assert.deepEqual(f.decisions.map(({confirmation,...decision}:any)=>decision),[{request_id:'queue-consent',choice:'deny'}]);assert.deepEqual(f.errors,[]);
});

for(const phoneOnline of [false,true])test(`reminder reaches latest Mac and shared chat with unworn glasses; phone online=${phoneOnline}`,async t=>{
  const f=await fixture(t),shown:string[]=[],spoken:string[]=[],warnings:string[]=[];
  t.mock.method(console,'warn',(message:string)=>{warnings.push(message);});
  const attach=async(source:RegisteredDevice)=>{
    cleanupScope(t).defer(await f.runtime.watchCare(source,async()=>{shown.push(source.device_id);return 'pending';},async()=>{spoken.push(source.device_id);return true;},
      undefined,undefined,undefined,undefined,source===f.glasses?{session:'reminder',deliver:async()=>{}}:undefined));
  };
  await attach(f.glasses);await f.runtime.wearState(f.glasses,false);
  if(phoneOnline){await attach(f.phone);await f.runtime.ownerInput(f.phone);}
  await attach(f.mac);await f.runtime.ownerInput(f.mac);
  assert.deepEqual(f.runtime.terminals('owner').map(source=>source.device_id),phoneOnline?['mac','phone']:['mac']);
  const reminder={principal_id:'owner',device_id:'mac',id:'reminder-reach',reminder_id:'walk-once',text:'测试提醒：起来走两步',captured_at:new Date().toISOString()};
  await f.runtime.scheduledDelivery(reminder);
  assert.deepEqual(spoken,['mac'],'the most recently used terminal speaks when glasses are unworn');
  assert.deepEqual(shown,[]);
  assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>[item.item_id,item.text,item.via]),[['her-reminder-reach',reminder.text,'proactive']]);
  assert.deepEqual(f.runtime.timeline!.page(f.mac.principal_id).items.map(item=>item.text),[reminder.text]);
  assert.deepEqual(f.runtime.timeline!.page(f.phone.principal_id).items.map(item=>item.text),[reminder.text]);
  await f.runtime.scheduledDelivery(reminder);
  assert.equal(f.runtime.timeline!.page('owner').items.length,1);
  assert.ok(warnings.every(line=>JSON.parse(line).reason==='notification_unavailable'));assert.deepEqual(f.errors,[]);
});

test('online phone retains confirmed reminder delivery with unworn glasses',async t=>{
  const f=await fixture(t),shown:string[]=[];
  cleanupScope(t).defer(await f.runtime.watchCare(f.glasses,async()=>{shown.push('glasses');return true;},undefined,undefined,undefined,undefined,undefined,{session:'reminder',deliver:async()=>{}}));
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>{shown.push('phone');return true;}));await f.runtime.ownerInput(f.phone);
  await f.runtime.scheduledDelivery({principal_id:'owner',device_id:'phone',id:'online-phone',text:'起来走两步',captured_at:new Date().toISOString()});
  assert.deepEqual(shown,['phone']);assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>item.text),['起来走两步']);
});

for(const inCall of [false,true])test(`worn glasses ${inCall?'in a call leave reminders for the Mac':'outside a call speak reminders before the Mac'}`,async t=>{
  const f=await fixture(t),spoken:string[]=[],shown:string[]=[];
  cleanupScope(t).defer(await f.runtime.watchCare(f.mac,async()=>{shown.push('mac');return true;},async()=>{spoken.push('mac');return true;}));
  cleanupScope(t).defer(await f.runtime.watchCare(f.glasses,async()=>{shown.push('glasses');return true;},async()=>{spoken.push('glasses');return true;},undefined,()=>inCall,undefined,undefined,{session:'reminder',inCall:()=>inCall,deliver:async()=>{}}));
  await f.runtime.wearState(f.glasses,true);await f.runtime.ownerInput(f.mac);
  await f.runtime.scheduledDelivery({principal_id:'owner',device_id:'mac',id:'worn-glasses',reminder_id:'walk',text:'起来走两步',captured_at:new Date().toISOString()});
  assert.deepEqual(spoken,inCall?[]:['glasses']);assert.deepEqual(shown,inCall?['mac']:[]);
  assert.deepEqual(f.runtime.timeline!.page(f.mac.principal_id).items.map(item=>item.text),['起来走两步']);
  assert.deepEqual(f.runtime.timeline!.page(f.phone.principal_id).items.map(item=>item.text),['起来走两步']);
});

test('ordinary reminder replay sends one notification and retains its receipt across runtime restart',async t=>{
  const notices:{title:string;body:string}[]=[],f=await fixture(t,notices);
  const value={principal_id:'owner',device_id:'phone',id:'ordinary-reminder-replay',reminder_id:'ordinary-reminder-replay',
    text:'fixture reminder',captured_at:new Date().toISOString()};
  await f.runtime.scheduledDelivery(value);await f.runtime.scheduledDelivery(value);
  const count=f.runtime.timeline!.page('owner').items.filter(item=>item.item_id===`her-${value.id}`).length;
  console.log('REMINDER_REPLAY_OBSERVATION',JSON.stringify({timeline_items:count,notification_calls:notices.length}));
  assert.equal(count,1);assert.equal(notices.length,1);
  assert.equal((await f.storage.list('scheduled-deliveries')).length,1);
  await assert.rejects(f.runtime.scheduledDelivery({...value,text:'conflicting reminder'}),/SCHEDULE_DELIVERY_CONFLICT/);
  await f.runtime.close();
  const admission=new RunAdmission(f.storage,f.native,{max_pending_events:8,max_pending_bytes:65536,max_event_age_ms:100000,
    poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'timeline-test'});
  const output=new OutputAuthority(f.storage,{listRunReceipts:async()=>({sources:[]})});
  const restarted=new PersonalAIOSRuntime({storage:f.storage,archive:f.archive,native:f.native,health:f.health,admission,output,
    devices:[],skill:'controlled',max_read_bytes:8192,notify:async notice=>{notices.push(notice);}});
  try{await restarted.scheduledDelivery(value);assert.equal(notices.length,1);}finally{await restarted.close();}
});

test('parallel ordinary reminder replays share delivery and reject conflicting input',async t=>{
  const entered=Promise.withResolvers<void>(),leave=Promise.withResolvers<void>();let notifications=0;
  const f=await fixture(t,async()=>{notifications++;entered.resolve();await leave.promise;});
  const value={principal_id:'owner',device_id:'phone',id:'parallel-reminder',text:'fixture reminder',captured_at:new Date().toISOString()};
  const first=f.runtime.scheduledDelivery(value);await entered.promise;
  const replay=f.runtime.scheduledDelivery(value);
  const conflict=assert.rejects(f.runtime.scheduledDelivery({...value,text:'conflicting reminder'}),/SCHEDULE_DELIVERY_CONFLICT/);
  leave.resolve();await Promise.all([first,replay,conflict]);
  assert.equal(notifications,1);assert.equal((await f.storage.list('scheduled-deliveries')).length,1);
});

test('failed ordinary reminder notification surfaces the error and remains retryable',async t=>{
  let attempts=0;const f=await fixture(t,async()=>{if(++attempts===1)throw new Error('NOTIFICATION_OFFLINE');});
  const value={principal_id:'owner',device_id:'phone',id:'retry-reminder',text:'fixture reminder',captured_at:new Date().toISOString()};
  await assert.rejects(f.runtime.scheduledDelivery(value),/NOTIFICATION_OFFLINE/);
  assert.deepEqual(await f.storage.list('scheduled-deliveries'),[]);
  await f.runtime.scheduledDelivery(value);await f.runtime.scheduledDelivery(value);
  assert.equal(attempts,2);assert.equal((await f.storage.list('scheduled-deliveries')).length,1);
  assert.equal(f.runtime.timeline!.page('owner').items.filter(item=>item.item_id===`her-${value.id}`).length,1);
});

test('offline reminder survives unavailable live delivery and is visible on the next chat sync',async t=>{
  const f=await fixture(t),reminder={principal_id:'owner',device_id:'mac',id:'offline-reminder',text:'离线提醒',captured_at:new Date().toISOString()};
  await assert.rejects(f.runtime.scheduledDelivery(reminder),/CARE_OUTREACH_UNAVAILABLE/);
  cleanupScope(t).defer(await f.runtime.watchCare(f.mac,async()=>true));
  assert.deepEqual(f.runtime.timeline!.page(f.mac.principal_id).items.map(item=>item.text),[reminder.text]);
  assert.deepEqual(f.runtime.timeline!.page(f.phone.principal_id).items.map(item=>item.text),[reminder.text]);
});

test('full errand snapshot reaches inactive phone and Mac while glasses retain the existing inactive view',async t=>{
  const f=await fixture(t),views=new Map<string,ErrandProgress[][]>();
  for(const source of [f.phone,f.mac,f.glasses]){
    const rows:ErrandProgress[][]=[];views.set(source.device_id,rows);
    cleanupScope(t).defer(await f.runtime.watchCare(source,async()=>true,undefined,undefined,undefined,{deliver:async()=>false,reply:async()=>false,progress:async running=>{rows.push(running);return true;}}));
  }
  const running:ErrandProgress[]=[{job_id:'job-123456abcdef',title:'整理发票',app:'电脑',state:'running',started_at:new Date().toISOString(),step:1,max_steps:4}];
  await f.runtime.ownerInput(f.phone);assert.equal(f.runtime.activeTerminal(f.mac),false);
  await f.runtime.errandProgress('owner',running,error=>assert.fail(String(error)));
  await until(()=>views.get('mac')!.at(-1),rows=>JSON.stringify(rows)===JSON.stringify(running));
  for(const id of ['phone','mac'])assert.deepEqual(views.get(id)!.at(-1),running);assert.deepEqual(views.get('glasses')!.at(-1),[]);
  await f.runtime.ownerInput(f.mac);assert.equal(f.runtime.activeTerminal(f.phone),false);
  await f.runtime.errandProgress('owner',[],error=>assert.fail(String(error)));
  await until(()=>views.get('mac')!.at(-1),rows=>rows?.length===0);
  for(const id of ['phone','mac','glasses'])assert.deepEqual(views.get(id)!.at(-1),[]);
});

test('desktop queue rejects unconfirmed guest gestures and proactive-care runs before any entry is stored',async t=>{
  const f=await fixture(t),session='guest-gesture-session';
  cleanupScope(t).defer(await f.runtime.watchCare(f.glasses,async()=>true,undefined,undefined,undefined,undefined,undefined,{session,deliver:async()=>{}}));
  await f.runtime.wearState(f.glasses,true);await f.runtime.ownerInput(f.glasses);
  await f.runtime.submit(f.raw(f.phone,'owner-question','请给眼镜发一个选项'),f.phone,session,true);
  const owner=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),value=>!!value);
  const card=await until(()=>f.runtime.tool('paios_terminal_question',{context:{run_id:owner!.run_id,session_id:session,tool_call_id:'question'},args:{question:'稍后再做吗？',options:[{id:'yes',label:'稍后再做',lines:[]},{id:'no',label:'取消',lines:[]}]}}),value=>typeof(value as {card_id?:string}).card_id==='string') as {card_id:string};
  await f.runtime.tool('paios_open_reply',{context:{run_id:owner!.run_id,session_id:session,tool_call_id:'silent'},args:{reply_mode:'none'}});owner!.status='completed';
  const guest=await f.runtime.submitGlassesGesture({event_id:'guest-answer',captured_at:new Date().toISOString()},f.glasses,{card_id:card.card_id,kind:'nod'});
  assert.equal(runScope(guest.processed_event),'guest');
  const care=await f.runtime.submit(f.raw(f.phone,'care',{kind:'proactive_care',care_id:'care-1',text:'care suggestion'}),f.phone,'scope-care',false);
  for(const [id,runSession,accepted,source] of [['guest-answer',session,guest,f.glasses],['care','scope-care',care,f.phone]] as const){
    const run=await f.admittedRun(source,runSession,accepted.processed_event.processed_event_id);
    if(id==='care')assert.equal(f.bodies.find(body=>body.session_id===run.session_id)?.turn_budget,'background');
    await until(async()=>{let result:unknown;
      try {result=await f.runtime.tool('paios_desktop_queue',{context:{run_id:run!.run_id,session_id:runSession!,tool_call_id:`queue-${id}`},args:{action:'add',task:'must not be queued'}});}
      catch(error){assert.match(String(error),/DESKTOP_QUEUE_OWNER_REQUIRED/);return true;}
      assert.equal((result as {error_code?:string}).error_code,'RUN_BINDING_PENDING');return false;
    },Boolean);
  }
  assert.deepEqual(f.runtime.timeline!.queue('owner','scope-check',{action:'list'}),{items:[]});assert.deepEqual(f.errors,[]);
});


test('Amendment3 owner scope excludes a real guest reply from the shared timeline',async t=>{
  const f=await fixture(t),session='guest-private-session';
  cleanupScope(t).defer(await f.runtime.watchCare(f.glasses,async()=>true,undefined,undefined,undefined,undefined,undefined,{session,deliver:async()=>{}}));
  await f.runtime.wearState(f.glasses,true);await f.runtime.ownerInput(f.glasses);
  await f.runtime.submit(f.raw(f.phone,'private-question','请给眼镜发一个选项'),f.phone,session,true);
  const owner=await until(()=>[...f.runs.values()].find(run=>run.conversation_session_id===session),Boolean);
  const card=await until(()=>f.runtime.tool('paios_terminal_question',{context:{run_id:owner!.run_id,session_id:session,tool_call_id:'question'},args:{question:'稍后再做吗？',options:[{id:'yes',label:'稍后再做',lines:[]},{id:'no',label:'取消',lines:[]}]}}),value=>typeof(value as {card_id?:string}).card_id==='string') as {card_id:string};
  await f.runtime.tool('paios_open_reply',{context:{run_id:owner!.run_id,session_id:session,tool_call_id:'silent'},args:{reply_mode:'none'}});owner!.status='completed';
  const guest=await f.runtime.submitGlassesGesture({event_id:'private-guest-answer',captured_at:new Date().toISOString()},f.glasses,{card_id:card.card_id,kind:'nod'});
  assert.equal(runScope(guest.processed_event),'guest');
  const run=await f.admittedRun(f.glasses,session,guest.processed_event.processed_event_id);
  await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'open'},args:{reply_mode:'text'}}),value=>(value as {status?:string}).status==='opened');
  run!.output='private guest response';run!.status='completed';
  await until(()=>f.runtime.event(f.glasses,session,guest.processed_event.processed_event_id),value=>value.admission.state==='completed');
  await f.runtime.result(f.glasses,session,guest.processed_event.processed_event_id);
  assert.ok(f.runtime.timeline!.page('owner').items.every(item=>item.text!=='private guest response'&&item.item_id!==`me-${guest.processed_event.event_id}`));
});

test('principal progress is isolated and a blocked recipient cannot block another recipient or close',async t=>{
  const f=await fixture(t),blocked=Promise.withResolvers<void>(),seen=new Map<string,ErrandProgress[][]>();
  for(const source of [f.phone,f.mac,f.foreign]){
    seen.set(source.device_id,[]);
    cleanupScope(t).defer(await f.runtime.watchCare(source,async()=>true,undefined,undefined,undefined,{deliver:async()=>false,reply:async()=>false,progress:async rows=>{
      seen.get(source.device_id)!.push(rows);if(source.device_id==='phone')await blocked.promise;return true;
    }}));
  }
  const job=(id:string):ErrandProgress=>({job_id:id,title:id,app:'desktop',state:'running',started_at:new Date().toISOString(),step:1,max_steps:4});
  await f.runtime.errandProgress('owner',[job('owner-private')],error=>assert.fail(String(error)));
  await until(()=>seen.get('mac')!.at(-1),Boolean);assert.equal(seen.get('foreign')!.length,0);
  for(let n=0;n<400;n++)await f.runtime.errandProgress('owner',[job(`latest-${n}`)],error=>assert.fail(String(error)));
  assert.equal(seen.get('phone')!.length,1);assert.equal(seen.get('mac')!.at(-1)![0]!.job_id,'latest-399');
  await f.runtime.errandProgress('other',[job('foreign-private')],error=>assert.fail(String(error)));
  await until(()=>seen.get('foreign')!.at(-1),Boolean);assert.equal(seen.get('mac')!.at(-1)![0]!.job_id,'latest-399');
  const closed=await Promise.race([f.runtime.close().then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),TEST_HANG_TIMEOUT_MS).unref())]);assert.equal(closed,true);blocked.resolve();
});

test('400 confirmation changes retain one latest snapshot and a stalled confirmation cannot block close',async t=>{
  const f=await fixture(t),blocked=Promise.withResolvers<void>();let delivered=0;
  const stop=await f.runtime.watchVoiceConfirmations(f.mac,async()=>{delivered++;if(delivered===1)await blocked.promise;},error=>assert.fail(String(error)),true);
  await until(()=>delivered,n=>n===1);for(let n=0;n<400;n++)f.runtime.terminalChanged(f.mac);
  assert.equal(delivered,1);blocked.resolve();await until(()=>delivered,n=>n===2);stop();
  const stuck=Promise.withResolvers<void>();let entered=false;
  await f.runtime.watchVoiceConfirmations(f.mac,async()=>{entered=true;await stuck.promise;},error=>assert.fail(String(error)),true);await until(()=>entered,Boolean);
  const closed=await Promise.race([f.runtime.close().then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),TEST_HANG_TIMEOUT_MS).unref())]);assert.equal(closed,true);stuck.resolve();
});

test('owner forget uses the same durable removal authority and Mac cannot forget',async t=>{
  const f=await fixture(t),raw=f.raw(f.phone,'forget-me','owner text'),accepted=await f.runtime.submit(raw,f.phone,'forget-session',true),seq=f.runtime.timeline!.head('owner');
  await assert.rejects(f.runtime.forgetTimeline(f.mac,[accepted.processed_event.processed_event_id]),/TIMELINE_OWNER_REQUIRED/);
  assert.equal(await f.runtime.forgetTimeline(f.phone,[accepted.processed_event.processed_event_id]),1);
  assert.deepEqual(f.runtime.timeline!.page('owner',{after_seq:seq}).removals?.map(row=>row.removed_seqs),[[seq]]);
  assert.deepEqual(f.runtime.timeline!.page('owner').items,[]);
  await f.runtime.submit(raw,f.phone,'forget-session',true);
  const run=await until(()=>[...f.runs.values()].find(run=>run.conversation_session_id==='forget-session'),Boolean);
  await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:'forget-session',tool_call_id:'open'},args:{reply_mode:'text'}}),value=>(value as {status?:string}).status==='opened');
  run!.output='late forgotten final';run!.status='completed';
  await until(()=>f.runtime.event(f.phone,'forget-session',accepted.processed_event.processed_event_id),value=>value.admission.state==='completed');
  await f.runtime.result(f.phone,'forget-session',accepted.processed_event.processed_event_id);
  assert.deepEqual(f.runtime.timeline!.page('owner').items,[]);
});


test('RQ-273 text says are what the owner reads: each one message in order, after refused repeated silence, once on replay',async t=>{
  const f=await fixture(t),session='say-session',accepted=await f.runtime.submit(f.raw(f.mac,'say-task','改 Excel、发微信、开净化器'),f.mac,session,true),d=accepted.processed_event.processed_event_id;
  const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),Boolean);
  const open=(id:string,args:Record<string,unknown>)=>f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:id},args}) as Promise<{status?:string;error_code?:string;next?:string}>;
  await until(()=>open('silent-0',{reply_mode:'none'}),value=>value.status==='silent');
  // 11-08: repeated silence inside one turn was a busy-wait; it is refused with the way out of the turn, and journals nothing.
  for(let i=1;i<12;i++){const again=await open(`silent-${i}`,{reply_mode:'none'});
    assert.equal(again.error_code,'OUTPUT_ALREADY_SILENT');assert.match(again.next!,/结束这一轮/u);}
  assert.equal((await open('silent-0',{reply_mode:'none'})).status,'silent','a retried call replays its own declaration');
  assert.equal((await open('glasses',{reply_mode:'text',say:'眼镜没连上。'})).status,'opened');
  assert.equal((await open('quiet',{reply_mode:'none'})).status,'silent');
  assert.equal((await open('excel',{reply_mode:'text',say:'Excel 做完了，已发微信。'})).status,'opened');
  run!.output='内部收尾';run!.status='completed';
  await until(()=>f.runtime.timeline!.page('owner').items,items=>items.some(item=>item.item_id===`her-${d}:2`));
  const final=await f.runtime.result(f.mac,session,d);
  assert.equal(final.chunks.map(chunk=>chunk.text).join(''),'眼镜没连上。\n\nExcel 做完了，已发微信。','the requesting device reads the same says');
  await acknowledge(f.runtime,f.mac,session,d,final);await f.runtime.result(f.mac,session,d);
  assert.deepEqual(f.runtime.timeline!.page('owner').items.filter(item=>item.kind==='yimi').map(item=>[item.item_id,item.text]),
    [[`her-${d}`,'眼镜没连上。'],[`her-${d}:2`,'Excel 做完了，已发微信。']]);
  assert.deepEqual(f.errors,[]);
});

test('a final sealed before a restart whose timeline write failed is recorded once by recovery, without any client',async t=>{
  const f=await fixture(t),session='crash-seam',accepted=await f.runtime.submit(f.raw(f.phone,'crash-seam','finish this'),f.phone,session,true);
  const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),Boolean);
  await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'open'},args:{reply_mode:'text'}}),value=>(value as {status?:string}).status==='opened');
  const append=f.runtime.timeline!.append.bind(f.runtime.timeline!);
  f.runtime.timeline!.append=item=>{if(item.kind==='yimi')throw Error('injected timeline insertion failure');return append(item);};
  run!.output='durable final';run!.status='completed';
  // The automatic output seals the reply durably, then the timeline write fails: the output obligation stays pending.
  await until(()=>f.errors,errors=>errors.some(error=>/injected timeline/.test(String(error))));
  assert.ok(f.runtime.timeline!.page('owner').items.every(item=>item.kind!=='yimi'));assert.ok((await f.storage.list('output-journal')).length>0);await f.runtime.close();
  const admission=new RunAdmission(f.storage,f.native,{max_pending_events:8,max_pending_bytes:65536,max_event_age_ms:100000,poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'timeline-test'}),errors:unknown[]=[];
  const runtime=new PersonalAIOSRuntime({storage:f.storage,archive:new RawArchive(f.storage,8192),admission,native:f.native,
    output:new OutputAuthority(f.storage,{listRunReceipts:async()=>({sources:[]})}),devices:[{...f.phone,token_sha256:sha256('phone')}],skill:'controlled',max_read_bytes:8192,automatic_output:{onError:error=>errors.push(error)}});
  try{
    await runtime.configureTimeline({directory:join(f.root,'timeline')});await admission.recover();await until(()=>runtime.timeline!.page('owner').items,items=>items.some(item=>item.text==='durable final'));
    await runtime.result((await runtime.authenticate('phone'))!,session,accepted.processed_event.processed_event_id);
    await admission.recover();assert.equal(runtime.timeline!.page('owner').items.filter(item=>item.item_id===`her-${accepted.processed_event.processed_event_id}`).length,1);assert.deepEqual(errors,[]);
  }finally{await runtime.close();}
});

async function acknowledge(runtime:PersonalAIOSRuntime,source:RegisteredDevice,session:string,processed:string,value:Awaited<ReturnType<PersonalAIOSRuntime['result']>>) {
  const chunks=value.chunks,first=chunks[0]!;
  await runtime.acknowledge(source,session,processed,{output_id:first.output_id,reply_id:first.reply_id,reply_epoch:first.reply_epoch,
    target_device_id:first.target_device_id,route_version:first.route_version,highest_contiguous_seq:chunks.length,status:'rendered',observed_at:new Date().toISOString()});
}

// Observation probe for the delivery authority.
test('A5 unattributed and care inputs are absent; owner-terminal finals enter once sealed; care candidates and silent outputs stay absent',async t=>{
  const f=await fixture(t);
  for(const kind of ['device_status','proactive_care','silent']){
    const session=`delivery-${kind}`,accepted=await f.runtime.submit(f.raw(f.phone,session,{kind:kind==='silent'?'device_status':kind,text:'unattributed'}),f.phone,session,false);
    const d=accepted.processed_event;
    assert.equal(f.runtime.timeline!.page('owner').items.some(item=>item.kind==='owner'),false);
    const run=await f.admittedRun(f.phone,session,d.processed_event_id);
    await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'open'},args:{reply_mode:kind==='silent'?'none':'text'}}),value=>['opened','silent'].includes((value as {status:string}).status));
    run!.output=`delivered ${kind}`;run!.status='completed';
    const final=await until(()=>f.runtime.result(f.phone,session,d.processed_event_id),value=>value.result.reply_phase==='sealed');
    // A care run's final is a candidate; only what care actually says reaches the timeline, through outreach.
    const said=kind==='device_status';
    assert.equal(f.runtime.timeline!.page('owner').items.find(item=>item.item_id===`her-${d.processed_event_id}`)?.text,said?run!.output:undefined);
    if(kind!=='silent'){
      await acknowledge(f.runtime,f.phone,session,d.processed_event_id,final);
      assert.equal(f.runtime.timeline!.page('owner').items.filter(item=>item.item_id===`her-${d.processed_event_id}`).length,said?1:0);
    }
  }
  assert.equal(f.runtime.timeline!.page('owner').items.length,1);
});

test('a barge-in after the seal keeps the full sealed text once; a stop before the seal and a failed run record no reply',async t=>{
  const f=await fixture(t);
  const start=async(session:string)=>{
    const accepted=await f.runtime.submit(f.raw(f.phone,session,`问题${session}`),f.phone,session,true),d=accepted.processed_event;
    const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),Boolean);
    await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'open'},args:{reply_mode:'text'}}),value=>(value as {status?:string}).status==='opened');
    return {d,run:run!,epoch:1}; // The run's first open is its first reply epoch.
  };
  const hers=(d:{processed_event_id:string})=>f.runtime.timeline!.page('owner').items.filter(item=>item.item_id===`her-${d.processed_event_id}`);
  // Barge-in after the seal: clients received the whole sealed text, so the history keeps all of it, once.
  const late=await start('barge-late');late.run.output='说完的整段答复';late.run.status='completed';
  await until(()=>f.runtime.result(f.phone,'barge-late',late.d.processed_event_id),value=>value.result.reply_phase==='sealed');
  await f.runtime.cancelPlayback(f.phone,'barge-late',late.d.processed_event_id,late.epoch);
  const interrupted=await f.runtime.result(f.phone,'barge-late',late.d.processed_event_id);
  assert.equal(interrupted.result.reply_phase,'interrupted');assert.deepEqual(interrupted.chunks,[]);
  assert.deepEqual(hers(late.d).map(item=>item.text),['说完的整段答复']);
  // A stop before the seal: no text was sealed or sent, so nothing of hers is recorded.
  const early=await start('barge-early');await f.runtime.cancelPlayback(f.phone,'barge-early',early.d.processed_event_id,early.epoch);
  early.run.output='被打断前没发出的答复';early.run.status='completed';
  const stopped=await until(()=>f.runtime.result(f.phone,'barge-early',early.d.processed_event_id),value=>value.result.reply_phase!=='failed'||value.admission.state==='completed');
  assert.equal(stopped.result.reply_phase,'interrupted');assert.deepEqual(hers(early.d),[]);
  // A failed run has no reply text; the owner's question stays without an answer item.
  const failed=await start('failed-run');failed.run.status='failed';
  const result=await until(()=>f.runtime.result(f.phone,'failed-run',failed.d.processed_event_id),value=>value.admission.state==='failed');
  assert.equal(result.result.reply_phase,'failed');assert.deepEqual(hers(failed.d),[]);
  assert.equal(f.runtime.timeline!.page('owner').items.filter(item=>item.kind==='owner').length,3);assert.deepEqual(f.errors,[]);
});

test('raw deletion removes projected processed IDs through timeline removal and blocks replay',async t=>{
  const f=await fixture(t),accepted=await f.runtime.submit(f.raw(f.phone,'delete-raw','owner request'),f.phone,'delete-raw',true),d=accepted.processed_event;
  const cursor=f.runtime.timeline!.head('owner');assert.equal(f.runtime.timeline!.page('owner').items.length,1);
  await f.archive.delete(d.raw_ref,'owner');
  const page=f.runtime.timeline!.page('owner',{after_seq:cursor});
  assert.equal(f.runtime.timeline!.page('owner').items.length,0);assert.equal(page.removals?.length,1);
  await f.runtime.timeline!.input(d,'delete-raw');assert.equal(f.runtime.timeline!.page('owner').items.length,0);
});

test('deleting a call audio source removes its transcript and prevents replay',async t=>{
  const f=await fixture(t),session='delete-call-source',call=await f.runtime.captureCall(f.phone,session,'source-call'),start=Date.now()-100,end=start+100;
  const audio=await f.archive.archive({schema_version:EVENT_SCHEMA,event_id:'source-audio',device_id:f.phone.device_id,device_type:f.phone.device_type,
    captured_at:new Date(start).toISOString(),source:{channel:f.phone.channel},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',
    time_range:{kind:'interval',timebase_id:'utc_epoch_ms',start_ms:start,end_ms:end},payload:Buffer.alloc(3200)},{...f.phone,submission:'observation'});
  const raw=f.raw(f.phone,'source-call-turn',{kind:'voice_turn',call_id:'source-call',turn:0,user:'保留的话',assistant:'',speaker:'owner',route:'handoff',phase:'handoff',audio_gap:{reason:'unknown'}});
  const accepted=await call.turn(raw);
  const evidence={raw_ref:audio.raw_ref,archive_revision:audio.archive_revision,start_ms:start,end_ms:end};
  await call.turn({...raw,payload:Buffer.from(JSON.stringify({kind:'voice_turn_audio',processed_event_id:accepted.processed_event.processed_event_id,audio:evidence}))});
  const finalRaw=f.raw(f.phone,'source-call-complete',{kind:'voice_turn',call_id:'source-call',turn:0,user:'保留的话',assistant:'已记下',speaker:'owner',
    route:'handoff',phase:'complete',handoff_event_id:'source-call-turn',audio_gap:{reason:'unknown'}});
  await call.turn(finalRaw);
  await until(()=>f.runtime.timeline!.page('owner').items.length,count=>count===2);
  await f.archive.delete(audio.raw_ref,'owner');
  assert.deepEqual(f.runtime.timeline!.page('owner').items,[]);
  await assert.rejects(f.runtime.event(f.phone,session,accepted.processed_event.processed_event_id),/RAW_DELETED/);
  await assert.rejects(call.turn(finalRaw),/RAW_DELETED/);
});

for(const stage of ['link','publication'] as const)test(`deleting call audio while its completion is ${stage==='link'?'unlinked':'being published'} removes both transcripts`,async t=>{
  const f=await fixture(t),call=await f.runtime.captureCall(f.phone,'delete-race','race-call'),start=Date.now()-100,end=start+100;
  const audio=await f.archive.archive({schema_version:EVENT_SCHEMA,event_id:'race-audio',device_id:f.phone.device_id,device_type:f.phone.device_type,
    captured_at:new Date(start).toISOString(),source:{channel:f.phone.channel},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',
    time_range:{kind:'interval',timebase_id:'utc_epoch_ms',start_ms:start,end_ms:end},payload:Buffer.alloc(3200)},{...f.phone,submission:'observation'});
  const turn={kind:'voice_turn',call_id:'race-call',turn:0,user:'要删除的话',assistant:'',speaker:'owner',route:'handoff'};
  const raw=f.raw(f.phone,'race-handoff',{...turn,phase:'handoff'}),early=await call.turn(raw);
  await call.turn({...raw,payload:Buffer.from(JSON.stringify({kind:'voice_turn_audio',processed_event_id:early.processed_event.processed_event_id,
    audio:{raw_ref:audio.raw_ref,archive_revision:audio.archive_revision,start_ms:start,end_ms:end}}))});
  await until(()=>f.runtime.timeline!.page('owner').items.length,count=>count===1);
  const finalRaw=f.raw(f.phone,'race-complete',{...turn,assistant:'已记下',phase:'complete',handoff_event_id:'race-handoff'});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),publish=f.storage.publish.bind(f.storage),read=f.storage.read.bind(f.storage);
  cleanupScope(t).defer(()=>{release.resolve();f.storage.publish=publish;f.storage.read=read;});
  const handoffKey=digest({principal_id:'owner',event_id:'race-handoff'});let armed=true;
  f.storage.read=async(namespace,key)=>{
    if(stage==='link'&&armed&&namespace==='call-handoff-completions'&&key===handoffKey){armed=false;entered.resolve();await release.promise;}
    return read(namespace,key);
  };
  f.storage.publish=async(namespace,key,bytes)=>{
    const saved=await publish(namespace,key,bytes);
    if(stage==='publication'&&namespace==='processed-events'){entered.resolve();await release.promise;}
    return saved;
  };
  const completed=call.turn(finalRaw);const outcome=Promise.allSettled([completed]);
  await entered.promise;
  const deletion=f.archive.delete(audio.raw_ref,'owner');
  if(stage==='link')await deletion;else await new Promise(resolve=>setImmediate(resolve));
  release.resolve();await deletion;
  const [result]=await outcome;
  if(stage==='link')assert.match(String((result as PromiseRejectedResult).reason),/RAW_DELETED/);
  else if(result!.status==='rejected')assert.match(String(result!.reason),/RAW_DELETED/);
  assert.deepEqual(f.runtime.timeline!.page('owner').items,[]);
  assert.deepEqual(await f.storage.list('call-handoff-completions'),[]);
  assert.ok((await f.runtime.workRecords()).get('owner',handoffWorkId('owner','race-handoff'))?.handoff);
  await assert.rejects(call.turn(finalRaw),/RAW_DELETED/);
});


test('raw-delete intent committed before interrupted callback removes timeline text on restart',async t=>{
  const f=await fixture(t),session='delete-crash',accepted=await f.runtime.submit(f.raw(f.phone,session,'remove after crash'),f.phone,session,true),d=accepted.processed_event;
  const cursor=f.runtime.timeline!.head('owner'),publish=f.storage.publishIngressMeta.bind(f.storage);
  f.storage.publishIngressMeta=async(namespace,key,bytes)=>{
    const saved=await publish(namespace,key,bytes);
    if(namespace==='owner-deletions')throw Error('interrupted after deletion intent');
    return saved;
  };
  await assert.rejects(f.archive.delete(d.raw_ref,'owner'),/interrupted after deletion intent/);
  assert.equal((await f.storage.list('owner-deletions')).length,1);
  assert.equal(f.runtime.timeline!.page('owner').items.length,1);
  f.storage.publishIngressMeta=publish;await f.runtime.close();
  const archive=new RawArchive(f.storage,8192),admission=new RunAdmission(f.storage,f.native,{max_pending_events:8,max_pending_bytes:65536,max_event_age_ms:100000,poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'timeline-test'});
  const runtime=new PersonalAIOSRuntime({storage:f.storage,archive,admission,native:f.native,output:new OutputAuthority(f.storage,{listRunReceipts:async()=>({sources:[]})}),
    devices:[{...f.phone,token_sha256:sha256('phone')}],skill:'controlled',max_read_bytes:8192});
  try{
    await runtime.configureTimeline({directory:join(f.root,'timeline')});
    assert.deepEqual(runtime.timeline!.page('owner').items,[]);
    const removed=runtime.timeline!.page('owner',{after_seq:cursor});assert.deepEqual(removed.removals?.map(row=>row.removed_seqs),[[cursor]]);
    await runtime.timeline!.input(d,session);assert.deepEqual(runtime.timeline!.page('owner').items,[]);
    await archive.delete(d.raw_ref,'owner');assert.equal(runtime.timeline!.head('owner'),removed.head_seq);
  }finally{await runtime.close();}
});


test('A6.4 explicit Mac attachments become metadata-only owner chips and replay creates no duplicate',async t=>{
  const f=await fixture(t),attachments=[{grant_id:'grant-invoice',path:'/Users/owner/Downloads/发票.pdf',name:'发票.pdf',kind:'pdf' as const,size:0}];
  const raw={...f.raw(f.mac,'attached-file','整理这个文件'),attachments};
  await f.runtime.submit(raw,f.mac,'attached-session',true);
  await f.runtime.submit(raw,f.mac,'attached-session',true);
  const rows=f.runtime.timeline!.page('owner').items;
  assert.equal(rows.length,1);assert.equal(rows[0]!.kind,'owner');assert.equal(rows[0]!.text,'整理这个文件');
  assert.deepEqual(rows[0]!.attachments,[{name:'发票.pdf',kind:'pdf',size:0}]);
  const serialized=JSON.stringify(rows);assert.ok(!serialized.includes('grant-invoice'));assert.ok(!serialized.includes('/Users/owner'));
});

test('a failed confirmation or progress publication is reported, keeps the terminal, and its latest state is retried',async t=>{
  // A failed confirmations send must not kill that publisher for the connection (later prompts never arrived) and a
  // failed progress send disconnected the terminal. Liveness belongs to the SDK's room events, not to one publication.
  const f=await fixture(t),errors:unknown[]=[],progress:ErrandProgress[][]=[];let confirmations=0,disconnects=0;
  cleanupScope(t).defer(await f.runtime.watchVoiceConfirmations(f.mac,async()=>{if(++confirmations===1)throw new Error('SDK_PUBLISH_FAILED');},error=>errors.push(error),true));
  await until(()=>confirmations,n=>n===2);
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>true,undefined,undefined,undefined,{deliver:async()=>false,reply:async()=>false,progress:async rows=>{
    progress.push(rows);if(progress.length===1)throw new Error('SDK_PUBLISH_FAILED');return true;}},async()=>{disconnects++;}));
  await f.runtime.errandProgress('owner',[{job_id:'job-a',title:'a',app:'desktop',state:'running',started_at:new Date().toISOString(),step:1,max_steps:4}],error=>errors.push(error));
  await until(()=>progress.length,n=>n===2);
  assert.deepEqual(progress.map(rows=>rows.map(row=>row.job_id)),[['job-a'],['job-a']],'the failed snapshot is retried, not dropped');
  assert.equal(disconnects,0);assert.equal(errors.length,2);assert.ok(errors.every(error=>/SDK_PUBLISH_FAILED/.test(String(error))));
});

for(const state of ['same-call','closed','new-call','non-voice'] as const)
test(`voice-origin queue completion stays bound to its original call and reaches attached app: ${state}`,async t=>{
  const notices:{title:string;body:string}[]=[],f=await fixture(t,async notice=>{notices.push(notice);});
  const spoken:{text:string;origin:unknown}[]=[],shown:string[]=[],session='voice-queue-origin';
  let otherDeviceSpeech=0;
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async(_id,text)=>{shown.push(text);return true;},async(text,origin)=>{
    spoken.push({text,origin});
    // The transport alone knows the currently live call. Only its exact original call may accept speech.
    return state==='non-voice'||state==='same-call'&&origin?.call_id==='original-call';
  },undefined,()=>state==='non-voice'));
  cleanupScope(t).defer(await f.runtime.watchCare(f.mac,async()=>true,async()=>{otherDeviceSpeech++;return true;}));
  const accepted=state==='non-voice'?
    await f.runtime.submit(f.raw(f.phone,'queue-origin','整理发票'),f.phone,session,true):
    await f.runtime.submitCallTurn(f.raw(f.phone,'queue-origin',{kind:'voice_turn',call_id:'original-call',turn:0,speaker:'owner',route:'handoff',user:'整理发票',assistant:'我来处理'}),f.phone,session);
  const origin=await until(()=>[...f.runs.values()].find(run=>run.conversation_session_id===session),Boolean);
  await until(()=>f.runtime.tool('paios_desktop_queue',{context:{run_id:origin!.run_id,session_id:session,tool_call_id:'queue'},args:{action:'add',task:'整理发票'}}),value=>!!(value as {queue_id?:string}).queue_id);
  await f.runtime.desktopReady(f.mac);
  const work=await until(()=>[...f.runs.values()].find(run=>run.run_id!==origin!.run_id),Boolean);
  const workSession=work!.conversation_session_id!;
  assert.equal(f.bodies.find(body=>body.session_id===workSession)?.turn_budget,'background');
  await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:work!.run_id,session_id:workSession,tool_call_id:'open'},args:{reply_mode:'text',say:'发票已经整理好了'}}),value=>(value as {status?:string}).status==='opened');
  work!.output='发票已经整理好了';work!.status='completed';
  await until(()=>spoken,rows=>rows.length===1);
  if(state==='closed'||state==='new-call'){
    await until(()=>shown,rows=>rows.length===1);
    assert.deepEqual(shown,['发票已经整理好了']);
  }
  assert.deepEqual(notices,[]);
  assert.equal(otherDeviceSpeech,0);
  const row=f.runtime.timeline!.page('owner').items.find(item=>item.text==='发票已经整理好了');assert.ok(row);
  const result=await f.runtime.result(f.mac,workSession,row.item_id.slice(4));assert.equal(result.result.reply_text,'发票已经整理好了');
  assert.deepEqual(spoken,[{text:'发票已经整理好了',origin:state==='non-voice'?
    {device_id:'phone',identity:'owner',message_id:result.result.processed_event_id}:
    {device_id:'phone',call_id:'original-call',identity:'owner',turn:0,message_id:result.result.processed_event_id}}]);
  assert.notEqual(accepted.processed_event.processed_event_id,result.result.processed_event_id);
  assert.deepEqual(f.errors,[]);
});

test('captured server call archives its turn and close after transport expiry while stale public requests stay denied',async t=>{
  const f=await fixture(t),session='captured-call-session',call_id='captured-call';
  const captured=await f.runtime.captureCall(f.phone,session,call_id);
  assert.ok(Object.isFrozen(captured)&&Object.isFrozen(captured.source));
  const inactive=Object.assign(new Error('SOURCE_BINDING_INACTIVE'),{code:'SOURCE_BINDING_INACTIVE'});
  const revalidation=t.mock.method(f.authority,'revalidate',async()=>{throw inactive;});
  const turn={kind:'voice_turn',call_id,turn:0,user:'controlled captured input',assistant:'controlled spoken answer',route:'front_only',speaker:'owner'};
  const raw=f.raw(f.phone,'captured-turn',turn),closed={reason:'disconnected',final_turn:0,processed_event_ids:[] as string[],opened_at:new Date(Date.now()-1000).toISOString(),closed_at:new Date().toISOString()};
  await assert.rejects(f.runtime.submitCallTurn(raw,f.phone,session),error=>error===inactive);
  await assert.rejects(f.runtime.closeCall(f.phone,session,{...closed,call_id}),error=>error===inactive);
  await assert.rejects(f.runtime.captureCall(f.phone,session,'new-call'),error=>error===inactive);
  const denied=revalidation.mock.callCount();
  assert.equal(captured.locate(),undefined,'a captured location read does not renew transport authorization');
  await assert.rejects(captured.turn(f.raw(f.phone,'foreign-call-turn',{...turn,call_id:'another-call'})),{code:'CALL_TURN_BINDING_DENIED'});
  const saved=await captured.turn(raw);
  assert.equal(saved.admission,null);
  assert.equal(f.mirrors.get(saved.processed_event.processed_event_id)?.session,`native-front-${session}`);
  const archived=await f.archive.readRecord(saved.processed_event.raw_ref,'owner',saved.processed_event.archive_revision,{maxReadBytes:8192});
  assert.equal(archived.kind,'original');
  const sealed=await captured.close({...closed,processed_event_ids:[saved.processed_event.processed_event_id]});
  assert.ok('processed_event' in sealed);
  assert.deepEqual(sealed.processed_event.content.app_event,{kind:'call_closed',...closed,call_id,processed_event_ids:[saved.processed_event.processed_event_id]});
  assert.equal(revalidation.mock.callCount(),denied,'server finalization never revalidates the expired transport');
});

test('N16-16 a placed call is one call on the timeline: owner, live and main-agent lines keyed by call id and turn, typed text stays text, the end carries the duration',async t=>{
  const notices:{title:string;body:string}[]=[],f=await fixture(t,notices),session='n16-call',call_id='n16-call-1',placed={call_mode:'manual',call_intent:'dial'};
  const captured=await f.runtime.captureCall(f.phone,session,call_id);
  const front=await captured.turn(f.raw(f.phone,'n16-turn-0',{kind:'voice_turn',call_id,turn:0,user:'周六天气怎么样？',assistant:'周六晴，最高 24 度。',
    route:'front_only',speaker:'owner',...placed}));
  await f.runtime.submit(f.raw(f.mac,'n16-typed','把面馆的地址发我一下。'),f.mac,'n16-typed-session',true);
  const handoff=await captured.turn(f.raw(f.phone,'n16-turn-1',{kind:'voice_turn',call_id,turn:1,user:'把周六爬山加到日历里',assistant:'',
    route:'handoff',speaker:'owner',...placed}));
  const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),Boolean);
  await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'open'},args:{reply_mode:'voice',say:'加好了：周六 9:00–15:00。'}}),
    value=>(value as {status?:string}).status==='opened');
  run!.output='加好了：周六 9:00–15:00。';run!.status='completed';
  await until(()=>f.runtime.timeline!.page('owner').items,items=>items.some(item=>item.text===run!.output));
  const closed=Date.now(),close={reason:'button',final_turn:1,processed_event_ids:[front.processed_event.processed_event_id,handoff.processed_event.processed_event_id],
    opened_at:new Date(closed-252_000).toISOString(),closed_at:new Date(closed).toISOString()};
  await captured.close(close);
  const items=f.runtime.timeline!.page('owner').items;
  assert.deepEqual(items.map(item=>[item.kind,item.via,item.text,item.source_class,item.call??null]),[
    ['owner','call','周六天气怎么样？','iphone',{id:call_id,turn:0,role:'user'}],
    ['yimi','call','周六晴，最高 24 度。','iphone',{id:call_id,turn:0,role:'assistant'}],
    ['owner','text','把面馆的地址发我一下。','mac',null],
    ['owner','call','把周六爬山加到日历里','iphone',{id:call_id,turn:1,role:'user'}],
    ['yimi','call','加好了：周六 9:00–15:00。','iphone',{id:call_id,turn:1,role:'main_agent'}],
    ['notice','call','通话结束','iphone',{id:call_id,duration_ms:252_000}]]);
  assert.equal(items.at(-1)!.at,new Date(closed).toISOString(),'the end sits at the hangup; at minus duration_ms is when the call opened');
  // A replayed close adds no second end, and the brain's conversation context keeps the spoken answer.
  await captured.close(close);
  assert.equal(f.runtime.timeline!.page('owner').items.length,items.length);
  assert.deepEqual(f.runtime.timeline!.conversation('owner',session).map(line=>`${line.who}:${line.text}`),
    ['主人:周六天气怎么样？','依米:周六晴，最高 24 度。','主人:把周六爬山加到日历里','依米:加好了：周六 9:00–15:00。']);
  assert.deepEqual(notices,[{title:'依米',body:'加好了：周六 9:00–15:00。'}],'no live call was attached: the answer still reached him once');
  assert.deepEqual(f.errors,[]);
});

for(const media of ['voice','video'] as const)test(`a ${media} call retains its producer's media fact on the shared timeline`,async t=>{
  const f=await fixture(t),call_id=`media-${media}`,session=`session-${media}`;
  const captured=await f.runtime.captureCall(f.phone,session,call_id);
  const turn=await captured.turn(f.raw(f.phone,`turn-${media}`,{kind:'voice_turn',call_id,turn:0,user:'hello',assistant:'hello',
    route:'front_only',speaker:'owner',call_mode:'manual',call_intent:'dial',call_media:media}));
  const now=Date.now();
  await captured.close({reason:'button',final_turn:0,processed_event_ids:[turn.processed_event.processed_event_id],
    opened_at:new Date(now-1000).toISOString(),closed_at:new Date(now).toISOString(),call_media:media});
  assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>item.call?.media),[media,media,media]);
});

test('N16-16 a wake-word session stays 随身 with its call identity and no call end; a glasses call is a call; a guest-only call has no end',async t=>{
  const f=await fixture(t),now=Date.now(),opened=new Date(now-30_000).toISOString(),closed_at=new Date(now).toISOString();
  const wake=await f.runtime.captureCall(f.glasses,'n16-wake','ambient-wake-1');
  await wake.turn(f.raw(f.glasses,'n16-wake-turn',{kind:'voice_turn',call_id:'ambient-wake-1',turn:0,user:'依米，明天会下雨吗？',assistant:'明天多云，不下雨。',
    route:'front_only',speaker:'owner',call_mode:'ambient',call_intent:'automatic'}));
  await wake.close({reason:'idle',final_turn:0,processed_event_ids:[],opened_at:opened,closed_at});
  const dial=await f.runtime.captureCall(f.glasses,'n16-dial','glasses-call-1');
  await dial.turn(f.raw(f.glasses,'n16-dial-turn',{kind:'voice_turn',call_id:'glasses-call-1',turn:0,user:'附近还有开着的药店吗？',assistant:'往前 150 米有一家。',
    route:'front_only',speaker:'owner',call_mode:'ambient',call_intent:'dial'}));
  await dial.close({reason:'button',final_turn:0,processed_event_ids:[],opened_at:opened,closed_at});
  const guest=await f.runtime.captureCall(f.phone,'n16-guest','guest-call-1');
  await guest.turn(f.raw(f.phone,'n16-guest-turn',{kind:'voice_turn',call_id:'guest-call-1',turn:0,user:'你好，我是来修空调的',assistant:'',
    route:'front_only',speaker:'unknown',call_mode:'manual',call_intent:'dial'}));
  await guest.close({reason:'button',final_turn:0,processed_event_ids:[],opened_at:opened,closed_at});
  assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>[item.via,item.text,item.source_class,item.call??null]),[
    ['ambient','依米，明天会下雨吗？','glasses',{id:'ambient-wake-1',turn:0,role:'user'}],
    ['ambient','明天多云，不下雨。','glasses',{id:'ambient-wake-1',turn:0,role:'assistant'}],
    ['call','附近还有开着的药店吗？','glasses',{id:'glasses-call-1',turn:0,role:'user'}],
    ['call','往前 150 米有一家。','glasses',{id:'glasses-call-1',turn:0,role:'assistant'}],
    ['call','通话结束','glasses',{id:'glasses-call-1',duration_ms:30_000}]]);
  assert.deepEqual(f.errors,[]);
});

test('call close is archived without starting a brain run or stopping the handed-off task',async t=>{
  const f=await fixture(t),session='close-context';
  const task=await f.runtime.submitCallTurn(f.raw(f.phone,'authorized-work',{kind:'voice_turn',call_id:'call',turn:0,speaker:'owner',route:'handoff',user:'整理发票',assistant:'我来做'}),f.phone,session);
  await until(()=>f.runs.size,size=>size===1);const original=[...f.runs.values()][0]!;
  const historyUnavailable=async()=>{throw new Error('NATIVE_HISTORY_UNAVAILABLE');};
  const sessions=t.mock.method(f.native,'sessions',historyUnavailable),messages=t.mock.method(f.native,'messages',historyUnavailable);
  const closed={call_id:'call',reason:'goodbye',final_turn:0,processed_event_ids:[task.processed_event.processed_event_id],opened_at:new Date(Date.now()-1000).toISOString(),closed_at:new Date().toISOString()};
  const first=await f.runtime.closeCall(f.phone,session,closed),again=await f.runtime.closeCall(f.phone,session,closed);
  assert.ok('processed_event' in first&&'processed_event' in again);
  assert.equal(first.processed_event.processed_event_id,again.processed_event.processed_event_id);
  assert.equal(runScope(first.processed_event),'owner','paired device context scope is distinct from action permission');
  assert.deepEqual(await ownerActionGrant(first.processed_event),[]);
  assert.deepEqual(first.processed_event.content.app_event,{kind:'call_closed',...closed});
  assert.equal(original.status,'running','hangup does not cancel the authorized task');original.status='completed';
  assert.equal(f.runs.size,1);
  await f.runtime.closeCall(f.phone,session,{...closed,call_id:'false',reason:'false_wake',processed_event_ids:[]});
  assert.equal(sessions.mock.callCount(),0);assert.equal(messages.mock.callCount(),0);
  assert.equal(f.runs.size,1);assert.deepEqual(f.errors,[]);
});

for(const failFirst of [false,true])
test(`closed call completion with no displayed text reuses sealed OUT and notifies once; retry=${failFirst}`,async t=>{
  const notices:{title:string;body:string}[]=[];let attempts=0;
  const f=await fixture(t,async notice=>{if(++attempts===1&&failFirst)throw new Error('PUSH_UNAVAILABLE');notices.push(notice);}),session='closed-result';
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>false));
  const {processed_event:d}=await f.runtime.submitCallTurn(f.raw(f.phone,'closed-work',{kind:'voice_turn',call_id:'ended',turn:0,speaker:'owner',route:'handoff',user:'整理发票',assistant:'我来做'}),f.phone,session);
  const run=await until(()=>[...f.runs.values()][0],value=>!!value);assert.ok(run);assert.ok(run);
  await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:session,tool_call_id:'open'},args:{reply_mode:'text',say:'发票整理完成'}}),value=>(value as {status?:string}).status==='opened');
  run.output='发票整理完成';run.status='completed';await until(()=>f.runtime.event(f.phone,session,d.processed_event_id),value=>value.admission.state==='completed');
  const final=await f.runtime.result(f.phone,session,d.processed_event_id);
  await acknowledge(f.runtime,f.phone,session,d.processed_event_id,final);
  await until(()=>attempts,n=>n>=1);
  if(failFirst){await until(()=>f.errors.length,n=>n===1);assert.match(String(f.errors[0]),/PUSH_UNAVAILABLE/);f.errors.length=0;}
  await Promise.all([f.runtime.persistCallResult(f.phone,session,d.processed_event_id),f.runtime.persistCallResult(f.phone,session,d.processed_event_id)]);
  await f.runtime.persistCallResult(f.phone,session,d.processed_event_id);
  assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>item.text),['整理发票','我来做','发票整理完成']);
  assert.deepEqual(notices,[{title:'依米',body:'发票整理完成'}]);assert.equal(attempts,failFirst?2:1);
  assert.equal(f.runs.size,1);assert.deepEqual(f.errors,[]);
});


test('late-night voice, avatar, text and message share earlier owner and Yimi turns from Hermes, then Mac and glasses continue',async t=>{
  const f=await fixture(t);
  const finish=async(source:RegisteredDevice,session:string,raw:RawEvent,reply:string,call=false)=>{
    if(call){
      const context=await f.runtime.callContext(source,session);
      const accepted=await f.runtime.submitCallTurn(raw,source,session);
      assert.equal(accepted.admission,null);return context;
    }
    const accepted=await f.runtime.submit(raw,source,session,true);
    const run=await until(()=>[...f.runs.values()].find(r=>r.conversation_session_id===session),r=>!!r);
    await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'open'},args:{reply_mode:'text'}}),v=>(v as {status?:string}).status==='opened');
    // The main turn reads its timeline with the user turn; run instructions stay the byte-stable skill.
    assert.equal(f.bodies.find(b=>b.session_id===session)!.instructions,'controlled');
    const context=f.runtime.turnContext({run_id:run!.run_id}).context;
    f.histories.get(session)!.push({role:'assistant',content:reply,timestamp:Date.now()/1000});
    run!.output=reply;run!.status='completed';
    await until(()=>f.runtime.event(source,session,accepted.processed_event.processed_event_id),v=>v.admission.state==='completed');
    await f.runtime.result(source,session,accepted.processed_event.processed_event_id);
    return context;
  };
  const voice={kind:'voice_turn',call_id:'late-call',turn:0,user:'今晚要把方案写完',assistant:'这么晚还没睡呀？',interrupted:false,speaker:'owner',route:'front_only'};
  await finish(f.phone,'late-voice',f.raw(f.phone,'late-voice',voice),'',true);
  const avatar=await f.runtime.callContext(f.phone,'late-avatar');
  for(const text of [voice.user,voice.assistant])assert.ok(avatar.includes(text),avatar);
  const avatarTurn={...voice,call_id:'late-avatar',user:'写完这段就睡',assistant:'好，我陪你收个尾。'};
  const avatarInstructions=await finish(f.phone,'late-avatar',f.raw(f.phone,'late-avatar',avatarTurn),'',true);
  assert.ok(avatarInstructions.includes(voice.assistant));
  const typed=await finish(f.phone,'late-text',f.raw(f.phone,'late-text','帮我看这段方案'),'这段可以收尾了。');
  for(const text of [voice.user,voice.assistant,avatarTurn.user,avatarTurn.assistant])assert.ok(typed.includes(text),typed);
  const message=await finish(f.phone,'late-message',f.raw(f.phone,'late-message','我发到微信了'),'收到，继续刚才的方案。');
  for(const text of [voice.assistant,avatarTurn.assistant,'帮我看这段方案','这段可以收尾了。'])assert.ok(message.includes(text),message);
  const mac=await finish(f.mac,'late-mac',f.raw(f.mac,'late-mac','电脑上接着看'),'好，接着看。');
  assert.ok(mac.includes('我发到微信了')&&mac.includes('收到，继续刚才的方案。'));
  f.runtime.timeline!.append({principal_id:'owner',item_id:'cache-only',kind:'yimi',via:'text',text:'UI缓存不是原生会话',at_ms:Date.now()});
  const glasses=await f.runtime.callContext(f.glasses,'late-glasses');
  assert.ok(!glasses.includes('UI缓存不是原生会话'));
  assert.ok(glasses.includes('电脑上接着看')&&glasses.includes('好，接着看。'));
  assert.deepEqual(f.errors,[]);
});


test('explicit senses use fresh phone fixes and timestamped health samples without enabling capture',async t=>{
  const f=await fixture(t),session='senses-session';
  await f.runtime.submit(f.raw(f.phone,'senses-request','看看我的位置和心率'),f.phone,session,true);
  const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),value=>!!value);
  const invoke=(sense:string)=>f.runtime.tool('paios_senses',{context:{run_id:run!.run_id,session_id:session,tool_call_id:`sense-${sense}`},args:{sense}});
  assert.deepEqual(await until(()=>invoke('heart_rate'),value=>(value as {status:string}).status!=='pending'),{status:'unavailable',error_code:'HEART_RATE_SAMPLE_NOT_AVAILABLE'});
  const observed=Date.now()-60000;
  f.health.ingest('owner','phone',{control_id:'heart-page',metric:'heartRate',unit:'count/min',tz:'UTC',sources:['Apple Watch'],
    samples:[{id:'00000000-0000-0000-0000-000000000001',s:observed,e:observed,src:0,v:72}],deleted:[]});
  const heart=await invoke('heart_rate') as {status:string;value:number;observed_at:string;measurement_requested:boolean;source:string};
  assert.equal(heart.status,'known_sample');assert.equal(heart.value,72);assert.equal(heart.observed_at,new Date(observed).toISOString());
  assert.equal(heart.measurement_requested,false);assert.equal(heart.source,'Apple Watch');
  let requests=0;
  const stop=await f.runtime.watchCare(f.phone,async()=>true,undefined,undefined,undefined,undefined,undefined,{session,locate:async()=>{requests++;await f.runtime.locate(f.phone,
    {latitude:25.03,longitude:121.56,accuracy_m:10,datum:'wgs84',observed_at:new Date().toISOString()});}});
  cleanupScope(t).defer(stop);
  const position=await invoke('phone_location') as {status:string;location:{latitude:number}};
  assert.equal(position.status,'observed');assert.equal(position.location.latitude,25.03);assert.equal(requests,1);
  assert.deepEqual(await invoke('glasses_photo'),{status:'unavailable',error_code:'GLASSES_NOT_CONNECTED'});
  await assert.rejects(invoke('arbitrary'),/SENSE_ARGUMENT_INVALID/u);
});


test('effect consent persists exact person and task type and rejects observation authority',async t=>{
  const f=await fixture(t),session='effect-session';
  const ports={admission:f.admission,storage:f.storage,ownerOrigin:(d:any)=>(f.runtime as any).ownerOrigin(d)};
  await f.runtime.submit(f.raw(f.phone,'effect-request','给小李发消息'),f.phone,session,true);
  const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),value=>!!value);
  const context={run_id:run!.run_id,session_id:session,tool_call_id:'effect-one'},call={recipient:'contact:li',task_type:'wechat_message'};
  await until(()=>decideSend(ports,undefined,context,call).catch(()=>undefined),value=>!!value);
  assert.equal((await decideSend(ports,undefined,context,call)).status,'confirmation_required');
  assert.equal((await decideSend(ports,undefined,context,call,true,'',ownerConfirmation(context.run_id))).status,'allowed');
  assert.equal((await decideSend(ports,undefined,{...context,tool_call_id:'effect-two'},call)).status,'allowed');
  assert.equal((await decideSend(ports,undefined,context,{...call,recipient:'contact:wang'})).status,'confirmation_required');
  assert.equal((await decideSend(ports,undefined,context,{...call,task_type:'public_post'})).status,'confirmation_required');
  await assert.rejects(decideSend(ports,undefined,context,{recipient:'',task_type:'wechat_message'}),/EFFECT_CLASSIFICATION_REQUIRED/u);
  await f.runtime.submit(f.raw(f.phone,'no-owner-effect',{kind:'health_update'}),f.phone,'effect-observation',false);
  const other=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id==='effect-observation'),value=>!!value);
  const denied=await until(()=>decideSend(ports,undefined,{run_id:other!.run_id,session_id:'effect-observation',tool_call_id:'observe-send'},call,true).catch(error=>error.code),value=>value!=='RUN_BINDING_REQUIRED');
  assert.equal(denied,'OWNER_REQUEST_REQUIRED');
});


test('an approved effect returns the durable id of the owner card that approved it',async t=>{
  const f=await fixture(t),session='effect-card-session',views:PendingVoiceConfirmation[][]=[];
  const ports={admission:f.admission,storage:f.storage,ownerOrigin:(d:any)=>(f.runtime as any).ownerOrigin(d)};
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>true));await f.runtime.ownerInput(f.phone);
  cleanupScope(t).defer(await f.runtime.watchVoiceConfirmations(f.phone,async rows=>{views.push(rows);},error=>assert.fail(String(error))));
  await f.runtime.submit(f.raw(f.phone,'effect-card-request','把结果发给小李'),f.phone,session,true);
  const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),value=>!!value);
  const context={run_id:run!.run_id,session_id:session,tool_call_id:'send-file'},call={recipient:'wechat:li',task_type:'send_file'};
  await until(()=>decideSend(ports,undefined,context,call).catch(()=>undefined),value=>value?.status==='confirmation_required');
  // The effect gate names its card with this request id; the phone answers that card.
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  run!.approval={request_id:'effect-card-1',question:'请确认：发送内容',expires_at_ms:Date.now()+60000};run!.status='waiting_for_approval';
  const [card]=await until(()=>views.at(-1)??[],rows=>rows.length===1);
  const response=await f.runtime.confirmVoice(f.phone,{confirmation_id:card!.confirmation_id,choice:'approve'});
  assert.deepEqual(response,{approval:{...ownerConfirmation(context.run_id,'effect-card-1'),choice:'approve'}});
  assert.deepEqual(f.decisions.at(-1),{request_id:'effect-card-1',choice:'once',
    confirmation:{confirmation_id:card!.confirmation_id,confirmed_by:'owner',surface:{device_id:'phone',device_type:'phone'}}});
  await assert.rejects(decideSend(ports,undefined,context,call,true,'effect-card-1'),/EFFECT_CONFIRMATION_RECEIPT_REQUIRED/);
  const confirmation=run!.approval_results![0]!.confirmation!;
  const approved=await decideSend(ports,undefined,context,call,true,'effect-card-1',confirmation);
  assert.ok(approved.approval&&'decided_at' in approved.approval);
  assert.deepEqual(approved,{status:'allowed',approval:{...confirmation,choice:'once',decision_status:'resolved',decision:'approved',
    decision_source:'effect_consent_record',confirmation_evidence:{actor_type:'authenticated_owner_principal',
      physical_actor:'unknown',card_rendering:'unknown'},decided_by:'owner',
    decided_at:approved.approval.decided_at,remembered:true,reused:false}});
  assert.ok(Date.parse(approved.approval.decided_at as string)>0);
  const decision=await until(()=>f.storage.read('voice-confirmation-decisions',card!.confirmation_id).catch(()=>undefined),Boolean);
  assert.equal(JSON.parse(Buffer.from(decision!).toString()).choice,'once');
  const reused=await decideSend(ports,undefined,{...context,tool_call_id:'send-again'},{...call,summary:'第二次'});
  assert.deepEqual(reused,{status:'allowed',approval:{...approved.approval,reused:true}});
  const [consentKey]=await f.storage.list(SEND_CONSENTS);
  const legacy=JSON.parse(Buffer.from(await f.storage.read(SEND_CONSENTS,consentKey!)).toString());
  delete legacy.confirmed_by;delete legacy.surface;
  await f.storage.replace(SEND_CONSENTS,consentKey!,Buffer.from(JSON.stringify(legacy)));
  const historical=await decideSend(ports,undefined,context,call);
  assert.deepEqual(historical.approval,{...approved.approval,confirmed_by:'owner',surface:null,reused:true});
  assert.deepEqual(f.errors,[]);
});

test('effect summary is display only across fresh sessions and never persisted in consent',async t=>{
  const f=await fixture(t),call={recipient:'email:li@example.com',task_type:'send_message:email:send',summary:'这是确认界面的短预览'};
  const ports={admission:f.admission,storage:f.storage,ownerOrigin:(d:any)=>(f.runtime as any).ownerOrigin(d)};
  const context=async(session:string)=>{
    await f.runtime.submit(f.raw(f.phone,session,'给小李发邮件'),f.phone,session,true);
    const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),Boolean);
    await until(()=>f.admission.find(run!.run_id,session),Boolean);
    return {run_id:run!.run_id,session_id:session,tool_call_id:'send-email'};
  };
  const first=await context('summary-first');
  const decision=await decideSend(ports,undefined,first,call);
  assert.equal(decision.status,'confirmation_required');
  assert.equal('summary' in (decision.scope??{}),false);
  assert.equal((await decideSend(ports,undefined,first,call,true,'',ownerConfirmation(first.run_id))).status,'allowed');
  const fresh=await context('summary-fresh');
  assert.equal((await decideSend(ports,undefined,fresh,{...call,summary:'换了内容，同人同类不再问'})).status,'allowed');
  const keys=await f.storage.list(SEND_CONSENTS);assert.equal(keys.length,1);
  const stored=JSON.parse(Buffer.from(await f.storage.read(SEND_CONSENTS,keys[0]!)).toString());
  assert.equal('summary' in stored,false);assert.equal(JSON.stringify(stored).includes(call.summary),false);
  assert.equal((await decideSend(ports,undefined,fresh,{...call,recipient:'email:wang@example.com'})).status,'confirmation_required');
  for(const summary of ['字'.repeat(241),42,null])await assert.rejects(decideSend(ports,undefined,fresh,{...call,summary:summary as any}),/EFFECT_CLASSIFICATION_REQUIRED/u);
});

test('effect gate preserves only the existing affirmative ride-card authority',async t=>{
  const f=await fixture(t),ingress=new UnifiedIngress(f.archive);
  const ports={admission:f.admission,storage:f.storage,ownerOrigin:(d:any)=>(f.runtime as any).ownerOrigin(d)};
  for(const answer of ['yes','no']){
    const session=`ride-effect-${answer}`,d=await ingress.accept(f.raw(f.glasses,`ride-card-${answer}`,{kind:'glasses_gesture',intent:'ride',answer}),{...f.glasses,submission:'owner_gesture'});
    await f.admission.admit(d,session,'controlled');
    const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),Boolean);
    const context={run_id:run!.run_id,session_id:session,tool_call_id:'ride-effect'};
    await until(()=>f.admission.find(run!.run_id,session),Boolean);
    assert.equal(f.runtime.paymentSource(run!.run_id).ride_allowed,answer==='yes');
    await assert.rejects(decideSend(ports,undefined,context,{recipient:'contact:li',task_type:'message.text'}),/OWNER_REQUEST_REQUIRED/u);
  }
});


test('call backend replies select text at OUT while ordinary voice replies retain their mode',async t=>{
  const voice={calls:0},f=await fixture(t,[],voice);
  for(const call of [true,false]){
    const session=call?'call-text-output':'ordinary-voice-output';
    const accepted=call?await f.runtime.submitCallTurn(f.raw(f.phone,session,{kind:'voice_turn',call_id:'closed-call',turn:0,
      speaker:'owner',user:'整理发票',assistant:'我来处理',route:'handoff'}),f.phone,session):
      await f.runtime.submit(f.raw(f.phone,session,'整理发票'),f.phone,session,true);
    const run=await until(()=>[...f.runs.values()].find(value=>value.conversation_session_id===session),Boolean);
    await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'voice-open'},
      args:{reply_mode:'voice'}}),value=>(value as {status?:string}).status==='opened');
    const journal=await Promise.all((await f.storage.list('output-journal')).map(async key=>JSON.parse(Buffer.from(await f.storage.read('output-journal',key)).toString())));
    assert.ok(journal.some(entry=>entry.open?.reply_mode===(call?'text':'voice')));
    if(call){
      run!.output='发票整理完成';run!.status='completed';
      await until(()=>f.runtime.event(f.phone,session,accepted.processed_event.processed_event_id),value=>value.admission.state==='completed');
      const result=await f.runtime.result(f.phone,session,accepted.processed_event.processed_event_id);
      assert.equal(result.result.reply_mode,'text');assert.equal(result.result.voice_status,'none');
    }
  }
  assert.equal(voice.calls,0);assert.deepEqual(f.errors,[]);
});


test('a stale missing-delivery read cannot send a second push after the automatic sender releases its flight',async t=>{
  const notices:{title:string;body:string}[]=[],f=await fixture(t,notices),session='stale-notification-read';
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>false));
  const {processed_event:d}=await f.runtime.submitCallTurn(f.raw(f.phone,'stale-result',{kind:'voice_turn',call_id:'ended',turn:0,
    speaker:'owner',route:'handoff',user:'整理发票',assistant:'我来做'}),f.phone,session);
  const run=await until(()=>[...f.runs.values()][0],Boolean);assert.ok(run);
  await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:session,tool_call_id:'open'},args:{reply_mode:'text',say:'发票整理完成'}}),
    value=>(value as {status?:string}).status==='opened');
  const release=Promise.withResolvers<void>(),read=f.output.callResultDelivered.bind(f.output);let hold=true,entered=false,reads=0;
  t.mock.method(f.output,'callResultDelivered',async(...args:Parameters<typeof read>)=>{
    const delivered=await read(...args);reads++;
    if(hold&&!delivered){hold=false;entered=true;await release.promise;}return delivered;
  });
  run.output='发票整理完成';run.status='completed';
  try{
    await until(()=>entered,Boolean);await f.runtime.persistCallResult(f.phone,session,d.processed_event_id);
    assert.equal(notices.length,1);release.resolve();await until(()=>reads,n=>n>=4);
    assert.deepEqual(notices,[{title:'依米',body:'发票整理完成'}]);assert.deepEqual(f.errors,[]);
  }finally{release.resolve();}
});

for(const state of ['offline','original-call','different-call','authoritative-text'] as const)
test(`accepted call result delivery follows original D and OUT after native completion: ${state}`,async t=>{
  const notices:{title:string;body:string}[]=[],voice={calls:0},f=await fixture(t,state==='original-call'?undefined:notices,voice),session=`accepted-${state}`;
  const say='发票整理完成',attempts:unknown[]=[],spoken:string[]=[];let shown=0;
  if(state!=='offline')cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>{shown++;return true;},async(text,origin)=>{
    attempts.push({text,origin});if(state==='authoritative-text')return 'text';if(state!=='original-call')return false;spoken.push(text);return true;
  }));
  const {processed_event:d}=await f.runtime.submitCallTurn(f.raw(f.phone,'accepted-call',{kind:'voice_turn',call_id:'original',turn:3,
    speaker:'owner',...(state==='original-call'?{phase:'handoff'}:{route:'handoff'}),user:'整理发票',assistant:'我来处理'}),f.phone,session);
  const run=await until(()=>[...f.runs.values()][0],Boolean);assert.ok(run);
  if(state!=='original-call')await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:session,tool_call_id:'open'},args:{reply_mode:'voice',say}}),
    value=>(value as {status?:string}).status==='opened');
  run.output=state==='original-call'?say:'发票已归档。';run.status='completed';
  await until(async()=>{const rows=await Promise.all((await f.storage.list('output-journal')).map(async key=>JSON.parse(Buffer.from(await f.storage.read('output-journal',key)).toString())));return rows.filter(row=>row.callDelivery).length;},n=>n===1);
  assert.equal((await f.runtime.result(f.phone,session,d.processed_event_id,{text_replay:'sealed'})).result.say,say);
  await f.runtime.persistCallResult(f.phone,session,d.processed_event_id);await f.runtime.persistCallResult(f.phone,session,d.processed_event_id);
  assert.equal(voice.calls,0);assert.deepEqual(f.errors,[]);
  if(state==='authoritative-text')assert.equal(shown,0,'authoritative text delivery ends the original delivery without another publication');
  assert.deepEqual(spoken,state==='original-call'?[say]:[]);
  assert.deepEqual(notices,state==='offline'?[{title:'依米',body:say}]:[]);
  const replies=f.runtime.timeline!.page('owner').items.filter(item=>item.text===run.output);
  // N16-16: the sealed answer is one line of its call however it was delivered (read out live, or text after the call).
  assert.deepEqual(replies.map(item=>[item.item_id,item.via,item.call]),[[`her-${d.processed_event_id}`,'call',{id:'original',turn:3,role:'main_agent'}]]);
  if(state!=='offline')assert.deepEqual(attempts,[{text:say,origin:{device_id:'phone',call_id:'original',identity:'owner',turn:3,message_id:d.processed_event_id}}]);
  const rows=await Promise.all((await f.storage.list('output-journal')).map(async key=>JSON.parse(Buffer.from(await f.storage.read('output-journal',key)).toString())));
  assert.equal(rows.find(row=>row.callDelivery).callDelivery.via,state==='original-call'?'voice':state==='offline'?'text_notification':'text');
});


for(const scope of ['owner','guest','owner_uncertain','payment-private'] as const)
test(`staging call-result attempts stay isolated from device delivery: ${scope}`,async t=>{
  let attempts=0,shown=0,spoken=0,notified=0;
  const f=await fixture(t,async()=>{notified++;},undefined,async message=>{
    await appendFile(join(f.root,'staging-attempts.jsonl'),JSON.stringify(message)+'\n');attempts++;
  }),session=`staging-${scope}`;
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>{shown++;return true;},async()=>{spoken++;return true;}));
  const accepted=scope==='payment-private'?
    await f.runtime.submit(f.raw(f.phone,'private-reconciliation',{kind:'errand_result',job_id:'job-reconcile',task:'只读核对订单',
      voice_session_id:'original-call',payment_reconciliation:{of_job:'job-original'},answer:'付款核对结果'}),f.phone,session,false):
    await f.runtime.submitCallTurn(f.raw(f.phone,'staging-turn',{kind:'voice_turn',call_id:'original-call',turn:0,
      speaker:scope==='guest'?'speaker:1':scope,route:'handoff',user:'帮我核对',assistant:'我来处理'}),f.phone,session);
  const run=await f.admittedRun(f.phone,session,accepted.processed_event.processed_event_id);
  await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:session,tool_call_id:'open'},args:{reply_mode:'text',say:`核对完成-${scope}`}}),
    value=>(value as {status?:string}).status==='opened');
  run.output=`核对完成-${scope}`;run.status='completed';
  await until(()=>f.storage.list('admission-inputs'),keys=>keys.length===0);
  assert.deepEqual({shown,spoken,notified},{shown:0,spoken:0,notified:0});assert.deepEqual(f.errors,[]);
  const rows=await Promise.all((await f.storage.list('output-journal')).map(async key=>JSON.parse(Buffer.from(await f.storage.read('output-journal',key)).toString())));
  assert.equal(rows.filter(row=>row.callDelivery).length,0,'staged attempts are not actual voice or notification receipts');
  const replies=f.runtime.timeline!.page('owner').items.filter(item=>item.text===run.output);
  if(scope==='owner'){
    assert.equal(attempts,1);assert.equal(replies.length,1);assert.equal(replies[0]!.via,'call');
    assert.deepEqual(replies[0]!.call,{id:'original-call',turn:0,role:'main_agent'});
    const staged=(await readFile(join(f.root,'staging-attempts.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    assert.deepEqual(staged,[{principal_id:'owner',device_id:'phone',id:accepted.processed_event.processed_event_id,text:run.output,suggestion:false}]);
  }else{
    assert.equal(attempts,0);assert.equal(replies.length,0);
    if(scope==='payment-private')assert.equal((await f.runtime.result(f.phone,session,accepted.processed_event.processed_event_id)).result.private,'payment');
  }
});


test('turn work combines live front and admitted call work without reopening a closed call',async t=>{
  const f=await fixture(t),changes:unknown[]=[];
  const stop=await f.runtime.watchTurnWork(f.phone,()=>changes.push(f.runtime.turnWork('owner')));cleanupScope(t).defer(stop);
  f.runtime.callReplyState(f.phone,'call-one',0,true);
  assert.deepEqual(f.runtime.turnWork('owner').foreground_replies,[{call_id:'call-one',turn:0}]);
  f.runtime.callReplyState(f.phone,'call-one',1,true);
  f.runtime.callReplyState(f.phone,'call-one',0,false);
  assert.deepEqual(f.runtime.turnWork('owner').foreground_replies,[{call_id:'call-one',turn:1}],'a late old response cannot clear the current reply');
  f.runtime.callReplyState(f.phone,'call-one',1,false);
  const accepted=await f.runtime.submitCallTurn(f.raw(f.phone,'call-work',{kind:'voice_turn',call_id:'call-one',turn:2,
    user:'整理资料',assistant:'',speaker:'owner',route:'handoff',handoff:{difficulty:'complex',intent:'整理资料',thinking:'enabled'}}),f.phone,'call-session');
  const run=await until(()=>[...f.runs.values()][0],value=>!!value);assert.ok(run);
  f.runtime.callReplyState(f.phone,'call-one',1,false,true);
  assert.deepEqual(f.runtime.turnWork('owner'),{foreground_replies:[],background_work_count:1},'retained admission with no live call source is background, including after restart');
  f.runtime.callReplyState(f.phone,'call-one',2,false,false);
  assert.deepEqual(f.runtime.turnWork('owner').foreground_replies,[{call_id:'call-one',turn:2}]);
  f.runtime.callReplyState(f.phone,'call-one',2,false,true);
  assert.deepEqual(f.runtime.turnWork('owner'),{foreground_replies:[],background_work_count:1});
  f.runtime.callReplyState(f.phone,'call-two',0,true);
  assert.deepEqual(f.runtime.turnWork('owner'),{foreground_replies:[{call_id:'call-two',turn:0}],background_work_count:1});
  run!.turn_exit_reason='delegation_waiting';
  await until(()=>f.runtime.event(f.phone,'call-session',accepted.processed_event.processed_event_id),value=>value.admission.conversation_released===true);
  assert.equal(f.runtime.turnWork('owner').background_work_count,1,'detachment does not double count the closed call');
  await f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:'call-session',tool_call_id:'done'},args:{reply_mode:'none'}});
  run!.status='completed';run!.turn_exit_reason='completed';run!.output='';
  await until(()=>f.runtime.turnWork('owner').background_work_count,value=>value===0);
  assert.deepEqual(f.runtime.turnWork('owner').foreground_replies,[{call_id:'call-two',turn:0}]);
  assert.deepEqual(f.runtime.turnWork('other'),{foreground_replies:[],background_work_count:0});
  assert.ok(changes.length>4);
});


test('call retry rejoins live work and retries a failed turn exactly once per control id with original speech evidence',async t=>{
  const f=await fixture(t),session='retry-call-session',end=Date.now(),start=end-100;
  const audio=await f.archive.archive({...f.raw(f.phone,'retry-audio',''),media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',
    time_range:{kind:'interval',timebase_id:'utc_epoch_ms',start_ms:start,end_ms:end},payload:Buffer.alloc(3200)}, {...f.phone,submission:'observation'});
  const evidence={raw_ref:audio.raw_ref,archive_revision:audio.archive_revision,start_ms:start,end_ms:end};
  const accepted=await f.runtime.submitCallTurn(f.raw(f.phone,'retry-turn',{kind:'voice_turn',call_id:'retry-call',turn:2,
    speaker:'owner',user:'整理资料',assistant:'',route:'handoff',audio:evidence}),f.phone,session),d=accepted.processed_event;
  await until(()=>f.inputs.get(session),Boolean);
  const original=await until(()=>[...f.runs.values()].find(run=>run.conversation_session_id===session),Boolean);
  await until(()=>f.runtime.event(f.phone,session,d.processed_event_id),value=>!!value.admission.run_id);
  const joined=await f.runtime.retryCallTurn(f.phone,session,d.processed_event_id,'still-running','retry-call');
  assert.equal(joined.processed_event.processed_event_id,d.processed_event_id);
  assert.equal(joined.admission?.run_id,original!.run_id);assert.equal(f.runs.size,1);
  await assert.rejects(f.runtime.retryCallTurn(f.phone,session,d.processed_event_id,'wrong-call','foreign-call'),/CALL_RETRY_SCOPE_DENIED/);
  await assert.rejects(f.runtime.retryCallTurn(f.foreign,session,d.processed_event_id,'foreign-principal','retry-call'),/SESSION_SCOPE_DENIED/);
  original!.status='failed';
  await until(()=>f.runtime.event(f.phone,session,d.processed_event_id),value=>value.admission.state==='failed');
  const retry=await f.runtime.retryCallTurn(f.phone,session,d.processed_event_id,'retry-once','retry-call');
  const replay=await f.runtime.retryCallTurn(f.phone,session,d.processed_event_id,'retry-once','retry-call');
  assert.notEqual(retry.processed_event.processed_event_id,d.processed_event_id);
  assert.equal(replay.processed_event.processed_event_id,retry.processed_event.processed_event_id);
  assert.equal(retry.processed_event.captured_at,d.captured_at);
  assert.deepEqual((retry.processed_event.content.app_event as {audio:unknown}).audio,evidence);
  assert.equal((retry.processed_event.content.app_event as {speaker:string}).speaker,'owner');
  assert.equal((retry.processed_event.content.app_event as {retry_of_processed_event_id:string}).retry_of_processed_event_id,d.processed_event_id);
  await until(()=>f.runs.size,count=>count===2);
  const completed=[...f.runs.values()].find(run=>run.run_id!==original!.run_id)!;completed.status='completed';completed.output='整理完成';
  await until(()=>f.runtime.event(f.phone,session,retry.processed_event.processed_event_id),value=>value.admission.state==='completed');
  await assert.rejects(f.runtime.retryCallTurn(f.phone,session,retry.processed_event.processed_event_id,'already-done','retry-call'),/CALL_RETRY_NOT_FAILED/);
  // N16-16: a retry runs the same turn again; the owner's words stay one line of the call.
  assert.deepEqual(f.runtime.timeline!.page('owner').items.filter(item=>item.kind==='owner').map(item=>[item.text,item.via,item.call]),
    [['整理资料','call',{id:'retry-call',turn:2,role:'user'}]]);
});

test('early call handoff admits before audio and completes without duplicate run or owner row',async t=>{
  const f=await fixture(t),session='early-handoff',turn={kind:'voice_turn',call_id:'early-call',turn:0,speaker:'owner',
    user:'帮我整理明天的安排',assistant:'',route:'handoff',handoff:{difficulty:'complex',intent:'整理安排',thinking:'enabled'}};
  const early=await f.runtime.submitCallTurn(f.raw(f.phone,'early-turn:handoff',{...turn,phase:'handoff'}),f.phone,session);
  await until(()=>f.runtime.event(f.phone,session,early.processed_event.processed_event_id),value=>!!value.admission.run_id);
  const end=Date.now(),start=end-200;
  const audio=await f.archive.archive({schema_version:EVENT_SCHEMA,event_id:'early-audio',device_id:f.phone.device_id,device_type:f.phone.device_type,
    captured_at:new Date(start).toISOString(),source:{channel:f.phone.channel},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',
    time_range:{kind:'interval',timebase_id:'utc_epoch_ms',start_ms:start,end_ms:end},payload:Buffer.alloc(6400)},{...f.phone,submission:'observation'});
  const final=await f.runtime.submitCallTurn(f.raw(f.phone,'early-turn',{...turn,phase:'complete',handoff_event_id:'early-turn:handoff',assistant:'我来整理',
    audio:{raw_ref:audio.raw_ref,archive_revision:audio.archive_revision,start_ms:start,end_ms:end}}),f.phone,session);
  assert.equal(final.admission,null);assert.equal(f.runs.size,1);assert.equal(f.mirrors.size,0);
  assert.equal((final.processed_event.content.audio_observations as {evidence_status:string}[])[0]!.evidence_status,'archived_audio');
  assert.match(Buffer.from(await f.archive.read(final.processed_event.raw_ref,'owner',final.processed_event.archive_revision)).toString(),/我来整理/);
  await until(()=>f.runtime.timeline!.page('owner').items.length,n=>n===2);
  assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>item.text),[turn.user,'我来整理']);
  await assert.rejects(f.runtime.submitCallTurn(f.raw(f.phone,'wrong-completion',{...turn,turn:1,phase:'complete',handoff_event_id:'early-turn:handoff'}),f.phone,session),/CALL_HANDOFF_CONFLICT/);
});

test('completed call turns survive restart once, and a late handoff links to the recorded turn',{timeout:2*TEST_HANG_TIMEOUT_MS},async t=>{
  type CallTurn=import('../../../phase0/gateway/src/voice-call-session.ts').CallTurn;
  const f=await fixture(t),session='live-crash',call_id='live-crash-call';
  if(process.env.N17_LIVE_CRASH_CHILD==='1'){
    const capture=await f.runtime.captureCall(f.phone,session,call_id);
    const {createVoiceCallSession}=await import('../../../phase0/gateway/src/voice-call-session.ts');
    const turns:RawEvent[]=[],commits:Promise<void>[]=[];let front!:Parameters<Parameters<typeof createVoiceCallSession>[0]['createFront']>[0],handoff:CallTurn|undefined,samples=0,active=false,forwarded=0,played=0;
    const asset={path:'/fixture',sha256:'0'.repeat(64)};
    const call=createVoiceCallSession({room:()=>({}),greeting:{enabled:false},turns:{config:{enabled:true,model:asset},score:async()=>1},
      openVad:async()=>({write:async pcm=>{const before=samples;samples+=pcm.length;const next=pcm.some(Boolean),changed=next!==active;active=next;
        return changed?[next?{at:samples,start:before}:{at:samples,end:before}]:[];},close:async()=>{}}),
      identifySpeech:async()=>true,
      createFront:callbacks=>({continuous:true,connect:async()=>{front=callbacks;},appendAudio:()=>{forwarded++;},context:async()=>{},respond:async()=>{},close:()=>{}}),
      createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length;},playedSamples:()=>played,interrupt:()=>{},drain:async()=>{},close:async()=>{}}),
      onState:()=>{},onTranscript:()=>{},onError:error=>{throw error;},onTurn:turn=>{
        if(turn.phase==='handoff'){handoff=turn;return;}
        const raw={...f.raw(f.phone,`live-finished-${turn.turn}`,{kind:'voice_turn',...turn}),captured_at:'2026-11-02T00:00:00.000Z'};
        turns.push(raw);const commit=capture.turn(raw).then(()=>{});commits.push(commit);return commit;}});
    await call.open(call_id);
    for(let n=0;n<3;n++){
      for(let frame=0;frame<(n===0?64:20);frame++){call.pushPcm(new Int16Array(512).fill(1000));await new Promise(resolve=>setImmediate(resolve));}
      call.pushPcm(new Int16Array(512));await until(()=>forwarded,count=>count>n);
      await until(()=>front.delegationEnabled,Boolean);
      const id=`answer-${n}`,event=front.onEvent,input={text:`request ${n+1}`,start_ms:500+n*1000,end_ms:1000+n*1000};
      event({type:'response.created',response:{id}});
      event({type:'response.audio_transcript.delta',response_id:id,delta:`answer ${n}`});
      event({type:'response.audio.delta',response_id:id,delta:Buffer.from(new Int16Array(480).fill(1).buffer).toString('base64')});
      await new Promise(resolve=>setTimeout(resolve,5));front.onInputTranscript!(input);event({type:'voice.output_idle',response_id:id});
      await until(()=>commits.length,count=>count>n);await commits[n];
      if(n===0)front.onHandoff!({delegation_id:'crash-late',pending_transcript:input});
    }
    assert.equal(call.active(),call_id);
    process.send!({root:f.root,handoff:await until(()=>handoff,Boolean),turns:turns.map(raw=>({...raw,payload:Buffer.from(raw.payload).toString('base64')}))});await new Promise(()=>{});return;
  }
  const child=spawn(process.execPath,['--test','--test-isolation=none','--test-name-pattern=completed call turns survive restart',import.meta.filename],
    {env:{...process.env,N17_LIVE_CRASH_CHILD:'1'},stdio:['ignore','pipe','pipe','ipc']});
  child.stdout!.resume();child.stderr!.resume();cleanupScope(t).defer(()=>child.kill('SIGKILL'));
  const saved=await new Promise<{root:string;handoff:CallTurn;turns:(Omit<RawEvent,'payload'>&{payload:string})[]}>((resolve,reject)=>{child.once('message',(message:any)=>resolve(message));child.once('error',reject);child.once('exit',()=>reject(Error('crash fixture exited early')));});
  const {root}=saved,turns=saved.turns.map(raw=>({...raw,payload:Buffer.from(raw.payload,'base64')}));
  let runtime:PersonalAIOSRuntime|undefined;
  cleanupScope(t).defer(()=>rm(root,{recursive:true,force:true}));
  cleanupScope(t).defer(()=>runtime?.close());
  cleanupScope(t).defer(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');});
  const exited=new Promise<void>(resolve=>child.once('exit',(_code,signal)=>{assert.equal(signal,'SIGKILL');resolve();}));child.kill('SIGKILL');await exited;
  const storage=new PosixStorage(join(root,'storage'));
  const admission=new RunAdmission(storage,f.native,{max_pending_events:8,max_pending_bytes:65536,max_event_age_ms:100000,poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'timeline-test'});
  runtime=new PersonalAIOSRuntime({storage,archive:new RawArchive(storage,8192),admission,native:f.native,
    output:new OutputAuthority(storage,{listRunReceipts:async()=>({sources:[]})}),devices:[{...f.phone,token_sha256:sha256('phone')}],skill:'controlled',max_read_bytes:8192});
  await runtime.configureTimeline({directory:join(root,'timeline')});
  const source=await runtime.authenticate('phone'),recovered=await runtime.captureCall(source,session,call_id);
  for(const raw of turns)await recovered.turn(raw);
  const event_id=`live-finished-${saved.handoff.turn}`,handoff={kind:'voice_turn',...saved.handoff,
    ...(saved.handoff.completed_before_handoff?{completed_event_id:event_id}:{})};
  await recovered.turn(f.raw(source,`${event_id}:handoff`,handoff));
  await assert.rejects(recovered.turn(f.raw(source,'wrong-late-handoff',{...handoff,user:'another request'})),/CALL_HANDOFF_CONFLICT/);
  assert.deepEqual(runtime.timeline!.page('owner').items.map(item=>item.text),['request 1','answer 0','request 2','answer 1','request 3','answer 2']);
  assert.equal(f.mirrors.size,3);
});

test('call amendments keep owner turns, session ordering, and one delivery per brain message',async t=>{
  for(const path of ['processed','unread','ended','other-call','text-chat','guest'] as const){
    const f=await fixture(t),session=`current-${path}`,turn={kind:'voice_turn',call_id:'ongoing-call',speaker:'owner',assistant:'',route:'handoff',
      phase:'handoff',handoff:{difficulty:'complex',intent:'安排会议',thinking:'disabled'}};
    const amend=path==='processed'||path==='unread'||path==='ended',latest='目标已经补全：明天下午三点和小王开会';
    const answer='已核对会议安排',received:{text:string;progress?:true;behind?:true;call_id?:string}[]=[];
    const queued:{runId:string;text:string;amendmentId:string}[]=[];
    f.native.amendRun=async(runId,text,amendmentId)=>{
      queued.push({runId,text,amendmentId});return path==='ended'?'not_running':'queued';
    };
    const status=f.native.status.bind(f.native);
    f.native.status=async(runId,scope,signal,amendments)=>{
      const run=await status(runId,scope,signal);
      return amendments?{...run,unprocessed_amendment_ids:path==='unread'?[queued[0]!.amendmentId]:[]}:run;
    };
    if(path==='processed'||path==='text-chat')f.interims.add(session);
    if(amend||path==='text-chat')cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>assert.fail('unexpected display delivery'),async(text,origin)=>{
      received.push({text,...(origin?.progress?{progress:true}:{}),...(origin?.behind?{behind:true}:{}),...(origin?.call_id?{call_id:origin.call_id}:{})});
      return !origin?.progress;
    }));
    const first=path==='text-chat'?await f.runtime.submit(f.raw(f.phone,'first','安排一个会议'),f.phone,session,true):
      await f.runtime.submitCallTurn(f.raw(f.phone,'first:handoff',{...turn,turn:0,user:'安排一个会议'}),f.phone,session);
    const old=await f.admittedRun(f.phone,session,first.processed_event.processed_event_id);
    const raw=f.raw(f.phone,'next:handoff',{...turn,turn:1,user:latest,call_id:path==='other-call'?'another-call':turn.call_id,
      speaker:path==='guest'?'speaker:1':turn.speaker});
    const next=await f.runtime.submitCallTurn(raw,f.phone,session);
    assert.equal(queued.length,Number(amend),path);
    if(path!=='guest')assert.equal(f.runs.size,1,path);
    assert.equal(next.admission?.state,path==='processed'||path==='unread'?undefined:'pending',path);
    if(amend){
      const [frame,input]=queued[0]!.text.split('\n');
      assert.equal(frame,'同一通电话里主人又说了下面这一轮，并入你正在办的事：');
      assert.deepEqual(JSON.parse(input!),next.processed_event);
      assert.equal(queued[0]!.runId,old.run_id);
      await until(()=>f.runtime.timeline!.conversation('owner',session),value=>value.some(line=>line.text===latest));
      const opened=await f.runtime.tool('paios_open_reply',{context:{run_id:old.run_id,session_id:session,tool_call_id:'current-open'},args:{reply_mode:'voice',say:answer}}) as {status:string;current_call_context:{text:string}[]};
      assert.equal(opened.status,'opened');assert.ok(opened.current_call_context.some(line=>line.text===latest));
      assert.equal((await f.admission.reconcileAmendment('owner',session,queued[0]!.amendmentId)).status,path==='ended'?'missed':'queued');
      if(path==='processed')await until(()=>received.length,n=>n===1);
    }
    Object.assign(old,{status:'completed',...(amend?{output:answer}:{})});
    if(path==='processed'){
      await until(()=>f.admission.reconcileAmendment('owner',session,queued[0]!.amendmentId),value=>value.status==='processed');
      assert.equal((await f.runtime.submitCallTurn(raw,f.phone,session)).admission,null);
      assert.equal(queued.length,1);assert.equal(f.runs.size,1);
    }else{
      await until(()=>f.admission.readOnly('owner',session,next.processed_event.processed_event_id),Boolean);
      const following=await f.admittedRun(f.phone,session,next.processed_event.processed_event_id);
      assert.notEqual(following.run_id,old.run_id);
      if(amend)assert.equal(JSON.parse(f.bodies[1]!.input).event_id,raw.event_id);
    }
    if(amend){
      if(path!=='processed')assert.equal((await f.admission.reconcileAmendment('owner',session,queued[0]!.amendmentId)).status,'missed');
      await until(()=>f.output.callResultDelivered({principal_id:'owner',run_id:old.run_id,session_id:session,
        tool_call_id:'current-open',d:first.processed_event,target:f.phone}),via=>via==='voice');
      await f.runtime.persistCallResult(f.phone,session,first.processed_event.processed_event_id);
      assert.deepEqual(received,[...(path==='processed'?[{text:'正在核对日程',progress:true,call_id:turn.call_id}]:[]),
        {text:answer,call_id:turn.call_id,...(path==='processed'?{}:{behind:true})}],path);
    }
    await f.runtime.close();
    if(path==='text-chat')assert.deepEqual(received,[]);
    assert.deepEqual(f.errors,[],path);
  }
});

test('call handoff does not wait for timeline input or native history publication',async t=>{
  const f=await fixture(t),session='blocked-call';
  const input=f.runtime.timeline!.input.bind(f.runtime.timeline),messages=f.native.messages.bind(f.native);
  let release!:()=>void;const blocked=new Promise<void>(resolve=>{release=resolve;});
  f.runtime.timeline!.input=async(...args)=>{await blocked;return input(...args);};
  f.native.messages=async(...args)=>{await blocked;return messages(...args);};
  try {
    const accepted=await f.runtime.submitCallTurn(f.raw(f.phone,'unblocked:handoff',{kind:'voice_turn',call_id:'unblocked',turn:0,speaker:'owner',user:'查一下日程',
      assistant:'',route:'handoff',phase:'handoff',handoff:{difficulty:'complex',intent:'日程',thinking:'disabled'}}),f.phone,session);
    await until(()=>f.runtime.event(f.phone,session,accepted.processed_event.processed_event_id),value=>!!value.admission.run_id);
    assert.equal(f.runs.size,1);assert.equal(f.runtime.timeline!.page('owner').items.length,0);
  } finally {release();}
});

for(const early of [false,true])test(`call transcript with an audio archive gap stays durable, visible and admitted once: early=${early}`,async t=>{
  const f=await fixture(t),session='audio-gap',turn={kind:'voice_turn',call_id:'gap-call',turn:1,speaker:'owner',
    user:'每个月存两千元，一年能存多少',assistant:'我来算一下',route:'handoff'},audio_gap={reason:'CALL_TURN_ARCHIVE_REFERENCE_UNAVAILABLE'};
  const summary='算一下一年的存款';
  const handoff=early?await f.runtime.submitCallTurn(f.raw(f.phone,'gap:handoff',{...turn,user:summary,assistant:'',phase:'handoff'}),f.phone,session):undefined;
  if(early)await until(()=>f.runtime.timeline!.page('owner').items.length,n=>n===1);
  const before=f.runtime.timeline!.page('owner'),earlyRow=before.items[0];
  const final=await f.runtime.submitCallTurn(f.raw(f.phone,'gap-final',{...turn,audio_gap,
    ...(early?{phase:'complete',handoff_event_id:'gap:handoff'}:{})}),f.phone,session);
  await until(()=>f.runs.size,n=>n===1);
  const observation=(final.processed_event.content.audio_observations as any[])[0];
  assert.equal(observation.text,turn.user);assert.equal(observation.evidence_status,'transcript_only');assert.deepEqual(observation.audio_gap,audio_gap);
  const original=JSON.parse(Buffer.from(await f.archive.read(final.processed_event.raw_ref,'owner',final.processed_event.archive_revision)).toString());
  assert.deepEqual(original.audio_gap,audio_gap);assert.equal(original.user,turn.user);
  await until(()=>f.runtime.timeline!.page('owner').items.length,n=>n===2);
  assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>item.text),[turn.user,turn.assistant]);
  if(early){
    const updates=f.runtime.timeline!.page('owner',{after_seq:before.head_seq});
    assert.ok(updates.removals?.some(removal=>removal.removed_seqs.includes(earlyRow!.seq)));
    assert.ok(updates.items.some(item=>item.kind==='owner'&&item.text===turn.user));
    const canonical=f.runtime.timeline!.page('owner');
    await f.runtime.timeline!.input(final.processed_event,session);
    await f.runtime.timeline!.input(handoff!.processed_event,session);
    assert.deepEqual(f.runtime.timeline!.page('owner'),canonical,'replay keeps the canonical owner row and never restores the intent');
    const run=[...f.runs.values()][0]!;
    const opened=await f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:session,tool_call_id:'canonical-open'},args:{reply_mode:'text'}}) as {current_call_context:{text:string}[]};
    assert.ok(opened.current_call_context.some(line=>line.text===turn.user));
    assert.ok(!opened.current_call_context.some(line=>line.text===summary));
  }
  assert.equal(f.runs.size,1);assert.equal(final.admission===null,early);assert.deepEqual(f.errors,[]);
});


test('canonical call owner text survives completion before its delayed early timeline projection',async t=>{
  const f=await fixture(t),session='late-asr-projection',summary='查一下明天的安排',canonical='明天下午三点和小王开会';
  const turn={kind:'voice_turn',call_id:'late-asr',turn:0,speaker:'owner',assistant:'',route:'handoff',
    handoff:{difficulty:'complex',intent:summary,thinking:'disabled'}};
  const input=f.runtime.timeline!.input.bind(f.runtime.timeline),gate=Promise.withResolvers<void>();
  f.runtime.timeline!.input=async(...args)=>{
    if((args[0].content.app_event as {phase?:string})?.phase==='handoff')await gate.promise;
    return input(...args);
  };
  try {
    const early=await f.runtime.submitCallTurn(f.raw(f.phone,'late-asr:handoff',{...turn,user:summary,phase:'handoff'}),f.phone,session);
    const final=await f.runtime.submitCallTurn(f.raw(f.phone,'late-asr-final',{...turn,user:canonical,phase:'complete',handoff_event_id:'late-asr:handoff',
      audio_gap:{reason:'CALL_TURN_ARCHIVE_REFERENCE_UNAVAILABLE'}}),f.phone,session);
    assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>item.text),[canonical]);
    gate.resolve();await f.runtime.timeline!.input(early.processed_event,session);
    await f.runtime.timeline!.input(final.processed_event,session);
    assert.deepEqual(f.runtime.timeline!.page('owner').items.map(item=>item.text),[canonical]);
    assert.deepEqual(f.runtime.timeline!.conversation('owner',session).map(line=>line.text),[canonical]);
  } finally {gate.resolve();}
});


test('late canonical text for an older call turn preserves the newer owner goal as latest context',async t=>{
  const f=await fixture(t),session='late-asr-order',now=Date.now(),oldTime=new Date(now-2000).toISOString(),newTime=new Date(now-1000).toISOString();
  f.native.amendRun=async()=> 'queued';
  const turn={kind:'voice_turn',call_id:'ordered-asr',speaker:'owner',assistant:'',route:'handoff',
    handoff:{difficulty:'complex',intent:'核对安排',thinking:'disabled'}};
  await f.runtime.submitCallTurn({...f.raw(f.phone,'ordered-old:handoff',{...turn,turn:0,user:'旧目标摘要',phase:'handoff'}),captured_at:oldTime},f.phone,session);
  await until(()=>f.runtime.timeline!.page('owner').items.length,n=>n===1);
  await f.runtime.submitCallTurn({...f.raw(f.phone,'ordered-new:handoff',{...turn,turn:1,user:'最新目标：明天下午四点开会',phase:'handoff'}),captured_at:newTime},f.phone,session);
  await until(()=>f.runtime.timeline!.page('owner').items.length,n=>n===2);
  await f.runtime.submitCallTurn(f.raw(f.phone,'ordered-old-final',{...turn,turn:0,user:'旧目标的完整原话',phase:'complete',handoff_event_id:'ordered-old:handoff',
    audio_gap:{reason:'CALL_TURN_ARCHIVE_REFERENCE_UNAVAILABLE'}}),f.phone,session);
  const context=f.runtime.timeline!.conversation('owner',session);
  assert.deepEqual(context.map(line=>line.text),['旧目标的完整原话','最新目标：明天下午四点开会']);
  assert.equal(context[0]!.at,Date.parse(oldTime));assert.equal(context[1]!.at,Date.parse(newTime));
  const run=await until(()=>[...f.runs.values()][0],Boolean);
  const opened=await f.runtime.tool('paios_open_reply',{context:{run_id:run!.run_id,session_id:session,tool_call_id:'ordered-open'},args:{reply_mode:'text'}}) as {current_call_context:{text:string}[]};
  assert.equal(opened.current_call_context.at(-1)!.text,'最新目标：明天下午四点开会');
});

test('host repair failure replays once into its real owner session with release_status evidence',async t=>{
  const f=await fixture(t),session='self-repair-owner';
  const origin=await f.runtime.submit(f.raw(f.phone,'repair-original','修好执行器卡住的问题'),f.phone,session,true);
  const ownerRun=await until(()=>[...f.runs.values()][0],Boolean);ownerRun!.status='completed';ownerRun!.output='';
  const request_id='012345abcdef',failure={failure_source:'workshop' as const,job_id:request_id,title:'执行器卡住',
    task:'修好执行器卡住的问题',answer:'suites: regression failed',terminal_reason:'failed' as const,
    evidence_ref:{tool:'skills_hub' as const,action:'release_status' as const,request_id}};
  const value={principal_id:'owner',device_id:'phone',id:`task-failure:${request_id}`,text:'修复测试失败。',captured_at:new Date().toISOString(),
    system_event:{type:'task_failure' as const,request_id,origin_processed_event_id:origin.processed_event.processed_event_id,failure}};
  await f.runtime.scheduledDelivery(value as never);await f.runtime.scheduledDelivery(value as never);
  await until(()=>f.bodies.length,count=>count===2);
  const body=f.bodies[1]!,d=JSON.parse(body.input),app=d.content.app_event;
  const failureD=JSON.parse(body.input),binding=await f.admission.getNativeBinding('owner',session,failureD.processed_event_id);assert.ok(binding);
  assert.equal(binding.scope,'owner');assert.equal(binding.profile,'default');
  assert.equal((await f.admission.getAsync('owner',session,failureD.processed_event_id))?.session_id,session);assert.equal(body.session_id,binding.requested_session_id);assert.match(binding.requested_session_id,/^paios-selfcheck-/u);assert.equal(app.kind,'task_failure');
  assert.equal(app.origin_processed_event_id,origin.processed_event.processed_event_id);
  assert.equal(principalAttribution(d),null,'a host failure never becomes owner speech');
  assert.deepEqual(app.evidence_ref,failure.evidence_ref);assert.equal(app.answer,failure.answer);
  assert.equal(f.runs.size,2,'notice retries admit exactly one main-session failure turn');
  await assert.rejects(f.runtime.scheduledDelivery({...value,system_event:{...value.system_event,failure:{...failure,answer:'different'}}} as never),/SYSTEM_EVENT_CONFLICT/);
  [...f.runs.values()][1]!.status='completed';
});

for(const speaker of ['speaker:guest','owner_uncertain'])test(`host repair notices cannot borrow ${speaker} authority`,async t=>{
  const f=await fixture(t),session=`repair-${speaker}`;
  const origin=await f.runtime.submitCallTurn(f.raw(f.phone,'unverified-repair',{kind:'voice_turn',call_id:'call',turn:0,speaker,user:'修好它'}),f.phone,session);
  const request_id='abcdef012345',failure={failure_source:'workshop',job_id:request_id,title:'修复',task:'修好它',answer:'build failed',terminal_reason:'failed',
    evidence_ref:{tool:'skills_hub',action:'release_status',request_id}};
  await assert.rejects(f.runtime.scheduledDelivery({principal_id:'owner',device_id:'phone',id:`task-failure:${request_id}`,text:'构建失败。',captured_at:new Date().toISOString(),
    system_event:{type:'task_failure',request_id,origin_processed_event_id:origin.processed_event.processed_event_id,failure}} as never),/RELEASE_OWNER_REQUIRED/);
});

for(const choice of ['approve','deny'] as const)test(`protected candidate reaches the existing owner confirmation surface: ${choice}`,async t=>{
  const f=await fixture(t),session=`release-consent-${choice}`,views:PendingVoiceConfirmation[][]=[];
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>true));
  cleanupScope(t).defer(await f.runtime.watchVoiceConfirmations(f.phone,async rows=>{views.push(rows);},error=>{throw error;}));
  const origin=await f.runtime.submit(f.raw(f.phone,'baseline-repair','修好付款门禁的误判'),f.phone,session,true);
  const ownerRun=await until(()=>[...f.runs.values()][0],Boolean);ownerRun!.status='completed';ownerRun!.output='';
  const request_id='fedcba987654',value={principal_id:'owner',device_id:'phone',id:`release-approval-required:${request_id}`,
    text:'这个候选涉及付款门禁，需要确认。',captured_at:new Date().toISOString(),
    system_event:{type:'release_approval_required' as const,request_id,origin_processed_event_id:origin.processed_event.processed_event_id,
      base:'a'.repeat(40),commit:'b'.repeat(40),paths:['integrations/connectors/phone_executor/payment_guard.py']}};
  await f.runtime.scheduledDelivery(value);await f.runtime.scheduledDelivery(value);
  const run=await until(()=>[...f.runs.values()][1],Boolean),body=f.bodies[1]!;
  assert.equal(body.session_id,session);assert.equal(JSON.parse(body.input).content.app_event.kind,'release_approval_required');
  assert.equal(principalAttribution(JSON.parse(body.input)),null);assert.equal(f.runs.size,2);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  run!.approval={request_id:'release-bound-decision',question:'是否允许这次付款门禁修复？',expires_at_ms:Date.now()+60000};
  run!.status='waiting_for_approval';
  const pending=await until(()=>views.at(-1)??[],rows=>rows.length===1);
  await f.runtime.confirmVoice(f.phone,{confirmation_id:pending[0]!.confirmation_id,choice});
  assert.deepEqual(f.decisions.map(({confirmation,...decision}:any)=>decision),[{request_id:'release-bound-decision',choice:choice==='approve'?'once':'deny'}]);
  run!.status='completed';
});

for(const count of [2,7])test(`meeting discovery binds one of ${count} documents and expires on disconnect`,async t=>{
  const f=await fixture(t),session='meeting-discovery',cards:any[]=[],cardDevices:string[]=[],captures:unknown[]=[];
  const disconnects=new Map<string,()=>void>();
  for(const device of [f.phone,f.mac,f.glasses]){const stop=await f.runtime.watchCare(device,async()=>true,undefined,undefined,undefined,undefined,undefined,
    {session,deliver:async card=>{cards.push(card);cardDevices.push(device.device_id);},capture:async policy=>{captures.push(policy);}});disconnects.set(device.device_id,stop);cleanupScope(t).defer(stop);}
  await f.runtime.wearState(f.glasses,true);
  const {readFileSync}=await import('node:fs'),{succeeded,to_mcp_result}=await import('../../../../../capability/sdk/ts/receipt.ts');
  const demo=JSON.parse(readFileSync(new URL('../../../../../capability/packages/meeting-assistant/tests/demo.json',import.meta.url),'utf8'));
  const targets=Array.from({length:count},(_,index)=>({...demo.plan.target,target_device_id:'mac',target_id:`deck:choice-${index+1}`,file_url:`file:///Users/demo/choice-${index+1}.key`,display_name:`Choice ${index+1}`})),target=targets[count>5?6:0]!;
  let discoveries=0,snapshots=0;
  f.runtime.attachMeetingRelay(async(binding,action,args)=>{assert.equal(binding.principal_id,'owner');assert.equal(binding.target_device_id,'mac');
    assert.equal(action,'presentation_snapshot');snapshots++;
    return to_mcp_result(succeeded({content:[{key:'slide_snapshot',text:JSON.stringify({...demo.snapshot,target:args.target,image:null}),provenance:'observed'}]})) as any;
  },async binding=>{assert.deepEqual(binding,{principal_id:'owner'});discoveries++;return targets;});
  const accepted=await f.runtime.submit(f.raw(f.phone,'meeting-owner-request','帮我记录会议并修改这份演示稿'),f.phone,session,true);
  const run=await f.admittedRun(f.phone,session,accepted.processed_event.processed_event_id),context={run_id:run.run_id,session_id:session,tool_call_id:'read'};
  const result=await f.runtime.meetingCall({method:'invoke',tool:'read_deck',args:{context}});
  const grant=async()=>{const rows=await f.storage.list('scope-grants');return rows.length?JSON.parse(Buffer.from(await f.storage.read('scope-grants',rows[0]!)).toString()):undefined;};
  assert.equal((result as any).structuredContent.status.state,'waiting');assert.equal(await grant(),undefined);assert.equal(snapshots,0);
  let card=cards.find(row=>'card_id' in row);assert.ok(card);assert.equal(cardDevices[cards.indexOf(card)],f.phone.device_id);assert.match(card.question,/请选择/);
  await f.runtime.submit(f.raw(f.phone,'ordinary-card-text','就选第1项'),f.phone,session,true);assert.equal(await grant(),undefined);
  for(const [source,value,error] of [[f.foreign,{card_id:card.card_id,kind:'tap',answer:'document-1'},/CARD_REQUIRED/],
    [f.phone,{card_id:card.card_id,kind:'tap',answer:'forged-option'},/GESTURE_INVALID/]] as const)
    await assert.rejects(f.runtime.submitGlassesGesture({event_id:'forged-'+source.device_id,captured_at:new Date().toISOString()},source,value),error);
  if(count>5)for(let page=1;page<=2;page++){
    await f.runtime.submitGlassesGesture({event_id:`document-page-${page}`,captured_at:new Date().toISOString()},f.phone,{card_id:card.card_id,kind:'tap',answer:'next'});
    card=cards.at(-1);assert.ok(card.options.length<=5);assert.equal(await grant(),undefined);
  }
  run.status='completed';await until(()=>f.admission.find(run.run_id),value=>!value);
  await f.runtime.submitGlassesGesture({event_id:'selected-document',captured_at:new Date().toISOString()},f.phone,{card_id:card.card_id,kind:'tap',answer:count>5?'document-7':'document-1'});
  const scheduled=await Promise.all((await f.storage.list('processed-events')).map(async key=>JSON.parse(Buffer.from(await f.storage.read('processed-events',key)).toString())));
  const resumed=scheduled.find(row=>row.content.app_event?.occurrence_id===`selection:${card.card_id}`);assert.ok(resumed);
  assert.equal(resumed.content.app_event.origin_processed_event_id,accepted.processed_event.processed_event_id);
  assert.ok((await ownerActionGrant(resumed,async()=>accepted.processed_event)).length>0);
  const issued=await grant();assert.ok(issued);assert.equal(issued.principal_id,'owner');assert.equal(issued.target_id,target.target_id);assert.equal(issued.target_device_id,'mac');
  const workspace=await f.runtime.meetings.session.workspace('owner',target.target_id);assert.equal(workspace.attachment_grant_id,undefined);
  assert.equal(workspace.origin_processed_event_id,accepted.processed_event.processed_event_id);
  if(count===2){
    disconnects.get('glasses')!();await f.runtime.close();
    const restarted=new PersonalAIOSRuntime({storage:f.storage,archive:f.archive,native:f.native,health:f.health,
      admission:new RunAdmission(f.storage,f.native,{max_pending_events:8,max_pending_bytes:65536,max_event_age_ms:100000,poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'timeline-test'}),
      output:new OutputAuthority(f.storage,{listRunReceipts:async()=>({sources:[]})}),sourceAuthority:f.authority,skill:'controlled',max_read_bytes:8192});
    try{
      const glasses=await restarted.authenticate('glasses');cleanupScope(t).defer(await restarted.watchCare(glasses,async()=>true,undefined,undefined,undefined,undefined,undefined,{session,deliver:async()=>{}}));
      await restarted.wearState(glasses,true);restarted.meetingObservations.evidence('owner','mac');restarted.meetingObservations.evidence('owner','glasses');
      assert.equal((await restarted.scopeGrants.sessions.current('owner',workspace.scope_session_id))?.state,'ended');
      await assert.rejects(restarted.meetingObservations.guard('owner',workspace.scope_session_id),/SESSION_ENDED/);
    }finally{await restarted.close();}
  }else{
    await f.runtime.meetingDesktopDisconnected(f.mac,'DESKTOP_OFFLINE');
    assert.equal((await f.runtime.scopeGrants.sessions.current('owner',workspace.scope_session_id))?.state,'ended');
    f.runtime.meetingObservations.evidence('owner','mac');f.runtime.meetingObservations.evidence('owner','glasses');
    await assert.rejects(f.runtime.meetings.session.call('owner',context,'read_deck',{context,target_id:target.target_id}),/SESSION_ENDED/);
  }
  assert.ok(discoveries>=2);
});

test('a single matching meeting document opens without an extra confirmation',async t=>{
  const f=await fixture(t),session='meeting-single-cancel',cards:any[]=[],captures:unknown[]=[];
  for(const device of [f.phone,f.mac,f.glasses])cleanupScope(t).defer(await f.runtime.watchCare(device,async()=>true,undefined,undefined,undefined,undefined,undefined,
    {session,deliver:async card=>{cards.push(card);},capture:async policy=>{captures.push(policy);}}));
  await f.runtime.wearState(f.glasses,true);
  const {readFileSync}=await import('node:fs'),{succeeded,to_mcp_result}=await import('../../../../../capability/sdk/ts/receipt.ts');
  const demo=JSON.parse(readFileSync(new URL('../../../../../capability/packages/meeting-assistant/tests/demo.json',import.meta.url),'utf8'));
  f.runtime.attachMeetingRelay(async(_binding,action,args)=>{assert.equal(action,'presentation_snapshot');
    return to_mcp_result(succeeded({content:[{key:'slide_snapshot',text:JSON.stringify({...demo.snapshot,target:args.target,image:null}),provenance:'observed'}]})) as any;
  },async()=>[{...demo.plan.target,target_device_id:'mac'}]);
  const accepted=await f.runtime.submit(f.raw(f.phone,'meeting-cancel-request','帮我改这份演示稿'),f.phone,session,true);
  const run=await f.admittedRun(f.phone,session,accepted.processed_event.processed_event_id),context={run_id:run.run_id,session_id:session,tool_call_id:'read'};
  const result=await f.runtime.meetingCall({method:'invoke',tool:'read_deck',args:{context}});
  assert.equal((result as any).structuredContent.status.state,'succeeded');
  assert.equal(cards.some(row=>'card_id' in row),false);
});

test('expired meeting selection card cannot open a scope or issue a grant',async t=>{
  const f=await fixture(t),session='meeting-expired',cards:any[]=[];
  for(const device of [f.phone,f.mac,f.glasses])cleanupScope(t).defer(await f.runtime.watchCare(device,async()=>true,undefined,undefined,undefined,undefined,undefined,{session,deliver:async card=>{cards.push(card);}}));
  await f.runtime.wearState(f.glasses,true);
  const {readFileSync}=await import('node:fs');const demo=JSON.parse(readFileSync(new URL('../../../../../capability/packages/meeting-assistant/tests/demo.json',import.meta.url),'utf8'));
  const target={...demo.plan.target,target_device_id:'mac'};
  f.runtime.attachMeetingRelay(async()=>assert.fail('no snapshot before selection'),async()=>[target,{...target,target_id:'deck:second'}]);
  const accepted=await f.runtime.submit(f.raw(f.phone,'meeting-expiring-request','会议中帮我改稿'),f.phone,session,true);
  const run=await f.admittedRun(f.phone,session,accepted.processed_event.processed_event_id),context={run_id:run.run_id,session_id:session,tool_call_id:'read'};
  await f.runtime.meetingCall({method:'invoke',tool:'read_deck',args:{context}});const card=cards.find(row=>'card_id' in row);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});t.mock.timers.tick(30001);
  await assert.rejects(f.runtime.submitGlassesGesture({event_id:'expired-selection',captured_at:new Date().toISOString()},f.phone,{card_id:card.card_id,kind:'tap',answer:'document-1'}),/CARD_EXPIRED/);
  t.mock.timers.reset();assert.deepEqual(await f.storage.list('scope-grants'),[]);assert.deepEqual(await f.storage.list('meeting-workspaces'),[]);
});

for(const stage of ['discovery','grant'])test(`disconnect during document selection ${stage} cannot mint a grant or leave capture active after phone reconnect`,async t=>{
  const f=await fixture(t),session='meeting-answer-race',cards:any[]=[],captures:unknown[]=[];
  const watch=(device:RegisteredDevice)=>f.runtime.watchCare(device,async()=>true,undefined,undefined,undefined,undefined,undefined,{session,deliver:async card=>{cards.push(card);},capture:async policy=>{captures.push(policy);}});
  const stopPhone=await watch(f.phone);cleanupScope(t).defer(stopPhone);cleanupScope(t).defer(await watch(f.mac));cleanupScope(t).defer(await watch(f.glasses));await f.runtime.wearState(f.glasses,true);
  const {readFileSync}=await import('node:fs'),demo=JSON.parse(readFileSync(new URL('../../../../../capability/packages/meeting-assistant/tests/demo.json',import.meta.url),'utf8'));
  const targets=[{...demo.plan.target,target_device_id:'mac'},{...demo.plan.target,target_device_id:'mac',target_id:'deck:second'}];
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();cleanupScope(t).defer(()=>release.resolve());let discovered=0;
  f.runtime.attachMeetingRelay(async()=>assert.fail('no snapshot before selection'),async()=>{if(++discovered===2&&stage==='discovery'){entered.resolve();await release.promise;}return targets;});
  const accepted=await f.runtime.submit(f.raw(f.phone,'racing-meeting-request','帮我改这次会议的演示稿'),f.phone,session,true);
  const run=await f.admittedRun(f.phone,session,accepted.processed_event.processed_event_id),context={run_id:run.run_id,session_id:session,tool_call_id:'read'};
  if(stage==='grant'){const read=f.storage.read.bind(f.storage);let paused=false;f.storage.read=async(area,key)=>{if(area==='scope-grants'&&!paused){paused=true;entered.resolve();await release.promise;}return read(area,key);};}
  const captureBefore=structuredClone(captures.at(-1));
  await f.runtime.meetingCall({method:'invoke',tool:'read_deck',args:{context}});const card=cards.find(row=>'card_id' in row);
  const answering=f.runtime.submitGlassesGesture({event_id:'racing-answer',captured_at:new Date().toISOString()},f.phone,{card_id:card.card_id,kind:'tap',answer:'document-1'});
  await entered.promise;stopPhone();cleanupScope(t).defer(await watch(f.phone));release.resolve();
  await assert.rejects(answering,/CARD_REQUIRED/);assert.deepEqual(await f.storage.list('scope-grants'),[]);
  assert.deepEqual((await f.storage.list('processed-events')).filter(key=>key.includes('selection')),[]);
  const scopes=await f.storage.list('scope-sessions');
  if(stage==='discovery'){assert.deepEqual(scopes,[]);assert.deepEqual(await f.storage.list('meeting-workspaces'),[]);}
  else {assert.equal(scopes.length,1);const scope=JSON.parse(Buffer.from(await f.storage.read('scope-sessions',scopes[0]!)).toString());assert.equal(scope.state,'ended');}
  assert.deepEqual(captures.at(-1),captureBefore);
});

test('non-call owner native_completion delivers complete final output to timeline without paios_open_reply',async t=>{
  const f=await fixture(t),session='native-completion-default',now=new Date().toISOString();
  const origin=await f.runtime.submit(f.raw(f.mac,'build-tool-req','帮我造一个 CSV 统计工具'),f.mac,session,true);
  const originRun=await f.admittedRun(f.mac,session,origin.processed_event.processed_event_id);
  originRun.output='我去处理，做好后告诉你。';originRun.status='completed';
  await until(()=>f.admission.find(originRun.run_id),value=>!value);
  const scheduled=(await f.authority.authenticate('scheduled'))!;
  const unit='deleg_csv_stats_01',key=digest(['default',session,unit]);
  await f.storage.publish('native-completion-events',key,Buffer.from(canonical({principal_id:'owner',session_id:session,
    origin_processed_event_id:origin.processed_event.processed_event_id,run_id:originRun.run_id,native_session_id:session,
    profile:'default',unit,native_row_id:1,captured_at:now,child_ids:[]})));
  const completion=await f.runtime.submit({...f.raw(scheduled,`native-completion:${key}`,{kind:'capability_result',
    origin_processed_event_id:origin.processed_event.processed_event_id,native_completion:{key,unit}}),
    source:{channel:scheduled.channel}},scheduled,session,false);
  const run=await f.admittedRun(scheduled,session,completion.processed_event.processed_event_id);
  const fullReport='工具已做好：/workshop/tools/csv_stats/csv_stats.py（6/6 自测通过），技能名 csv-stats，样例均值 42.5、中位数 40。';
  run.output=fullReport;run.status='completed';
  const itemId=`her-${completion.processed_event.processed_event_id}`;
  const item=await until(()=>f.runtime.timeline!.page('owner').items.find(row=>row.item_id===itemId),Boolean);
  assert.equal(item!.text,fullReport);
  const sealed=await f.runtime.result(scheduled,session,completion.processed_event.processed_event_id,{text_replay:'sealed'});
  assert.equal(sealed.result.reply_phase,'sealed');assert.equal(sealed.result.reply_mode,'text');
  assert.equal(sealed.result.reply_text,fullReport);assert.equal(sealed.result.say,'');
  assert.equal(sealed.result.warnings.includes('OPEN_REQUIRED'),false);assert.deepEqual(f.errors,[]);
});

for(const kind of ['errand_result','native_completion'] as const)
for(const mode of ['default','none','short-say'] as const)
test(`call-originated owner ${kind} admission default and override: ${mode}`,async t=>{
  const f=await fixture(t),session=`call-bg-${kind}-${mode}`,now=new Date().toISOString();
  const spoken:{text:string;call_id?:string}[]=[];
  cleanupScope(t).defer(await f.runtime.watchCare(f.phone,async()=>true,async(text,origin)=>{
    spoken.push({text,...(origin?.call_id?{call_id:origin.call_id}:{})});return true;
  }));
  const call=await f.runtime.submitCallTurn(f.raw(f.phone,'call-bg-origin',{kind:'voice_turn',call_id:'bg-call',turn:0,
    speaker:'owner',route:'handoff',user:'帮我查并整理数据',assistant:''}),f.phone,session);
  const callRun=await f.admittedRun(f.phone,session,call.processed_event.processed_event_id);
  await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:callRun.run_id,session_id:session,tool_call_id:'origin-none'},args:{reply_mode:'none'}}),
    value=>(value as {status?:string}).status==='silent');
  callRun.status='completed';
  await until(()=>f.admission.find(callRun.run_id),value=>!value);
  await until(()=>f.storage.list('admission-inputs'),keys=>keys.length===0);
  let source=f.phone,dId:string;
  if(kind==='errand_result'){
    const jobId='job-call-bg-01';
    (await f.runtime.workRecords()).bind({principal_id:'owner',job_id:jobId,origin_processed_event_id:call.processed_event.processed_event_id,
      run_id:callRun.run_id,session_id:session});
    const accepted=await f.runtime.submitErrand(f.raw(f.phone,`errand:${jobId}`,{kind:'errand_result',principal_id:'owner',job_id:jobId,
      origin_processed_event_id:call.processed_event.processed_event_id,task:'整理数据',success:true,answer:'已完成',finished_at:now}),f.phone,session);
    dId=accepted.processed_event.processed_event_id;
  }else{
    source=(await f.authority.authenticate('scheduled'))!;
    const unit=`deleg_call_${mode}`,key=digest(['default',session,unit]);
    await f.storage.publish('native-completion-events',key,Buffer.from(canonical({principal_id:'owner',session_id:session,
      origin_processed_event_id:call.processed_event.processed_event_id,run_id:callRun.run_id,native_session_id:session,
      profile:'default',unit,native_row_id:1,captured_at:now,child_ids:[]})));
    const accepted=await f.runtime.submit({...f.raw(source,`native-completion:${key}`,{kind:'capability_result',
      origin_processed_event_id:call.processed_event.processed_event_id,native_completion:{key,unit}}),
      source:{channel:source.channel}},source,session,false);
    dId=accepted.processed_event.processed_event_id;
  }
  const run=await f.admittedRun(source,session,dId);
  if(mode==='none')await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:session,tool_call_id:'bg-none'},args:{reply_mode:'none'}}),
    value=>(value as {status?:string}).status==='silent');
  if(mode==='short-say')await until(()=>f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:session,tool_call_id:'bg-say'},args:{reply_mode:'text',say:'短句'}}),
    value=>(value as {status?:string}).status==='opened');
  const fullReport='完整报告：/workshop/tools/csv_stats/csv_stats.py，均值 42.5。';
  run.output=fullReport;run.status='completed';
  await until(()=>f.storage.list('admission-inputs'),keys=>keys.length===0);
  const itemId=`her-${dId}`;
  if(mode!=='none')await until(()=>spoken.length===1&&f.runtime.timeline!.page('owner').items.some(row=>row.item_id===itemId),Boolean);
  const sealed=await f.runtime.result(source,session,dId,{text_replay:'sealed'});
  const item=f.runtime.timeline!.page('owner').items.find(row=>row.item_id===itemId);
  if(mode==='default'){
    assert.equal(sealed.result.reply_text,fullReport);assert.equal(sealed.result.say,fullReport);
    assert.deepEqual(spoken,[{text:fullReport,call_id:'bg-call'}]);assert.equal(item?.text,fullReport);
  }else if(mode==='none'){
    assert.equal(sealed.result.reply_mode,'none');assert.equal(sealed.result.reply_text,'');assert.equal(sealed.result.say,'');
    assert.deepEqual(spoken,[]);assert.equal(item,undefined);
  }else{
    assert.equal(sealed.result.reply_text,fullReport);assert.equal(sealed.result.say,'短句');
    assert.deepEqual(spoken,[{text:'短句',call_id:'bg-call'}]);assert.equal(item?.text,fullReport);
  }
  assert.deepEqual(f.errors,[]);
});

test('P1-1 & P1-5: timeline parts keep Markdown QR/URLs intact and post-completion subagent_stop triggers observeNativeFailure',async t=>{
  const f=await fixture(t),session='split-and-stop';
  const qr='![付款码](qr:https://pay.example.invalid/qr?order=999&sig=a!b;c)';
  const longReply=`${'说明文字。'.repeat(65)}${qr}。后续确认。`;
  const first=await f.runtime.submit(f.raw(f.phone,'long-qr-turn','给我付款码'),f.phone,session,true);
  const run=await f.admittedRun(f.phone,session,first.processed_event.processed_event_id);
  await f.admission.observeHook({hook:'pre_llm_call',payload:{session_id:session,turn_id:`turn-${run.run_id}`,task_id:'root',
    input_sha256:sha256(f.inputs.get(session)!.input)}});
  await f.admission.observeHook({hook:'subagent_start',payload:{parent_session_id:session,parent_turn_id:`turn-${run.run_id}`,
    parent_subagent_id:'root',child_session_id:'late-child-session',child_subagent_id:'late-child'}});
  await f.runtime.tool('paios_open_reply',{context:{run_id:run.run_id,session_id:session,tool_call_id:'open-qr'},args:{reply_mode:'text'}});
  run.activity_events=[{event:'subagent.start',run_id:run.run_id,timestamp:Date.now()/1000,subagent_id:'late-child',child_session_id:'late-child-session',goal:'child'}];
  run.output=longReply;run.status='completed';
  await until(()=>!f.admission.find(run.run_id),Boolean);
  await until(()=>f.runtime.timeline!.page('owner').items.some(item=>item.text.includes(qr)),Boolean);
  assert.ok(f.runtime.timeline!.page('owner').items.some(item=>item.text.includes(qr)),'timeline split must keep QR Markdown link whole');
  // P1-5: parent run already retired from in-memory entries; subagent_stop with child_status='failed' must still invoke observeNativeFailure via origin.
  const observed:Record<string,unknown>[]=[];
  const orig=f.runtime.observeNativeFailure.bind(f.runtime);
  t.mock.method(f.runtime,'observeNativeFailure',async(entry:Parameters<typeof orig>[0],payload:Parameters<typeof orig>[1])=>{observed.push({run_id:entry.record.run_id,payload});return orig(entry,payload);});
  await f.runtime.capabilityHook({hook:'subagent_stop',payload:{parent_session_id:session,parent_turn_id:`turn-${run.run_id}`,
    parent_subagent_id:'root',child_session_id:'late-child-session',child_subagent_id:'late-child',child_status:'failed',duration_ms:5}});
  assert.equal(observed.length,1);assert.equal(observed[0]!.run_id,run.run_id);
});
