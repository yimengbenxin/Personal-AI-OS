import {scope} from './support/harness.ts';
import {waitForCondition as until} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PersonalAIOSRuntime,RunAdmission,NATIVE_RUN_SHAPE_SHA256} from './native-source-fixture.ts';
import {nativeExecutionBinding} from '../src/owner-authority.ts';
import {RawArchive} from '../src/archive.ts';
import {OutputAuthority} from '../src/output.ts';
import {PosixStorage} from '../src/storage.ts';
import {UnifiedIngress} from '../src/ingress.ts';
import {canonical,digest,EVENT_SCHEMA,sha256,type ProcessedEvent} from '../src/contracts.ts';
import {policy,readonlyRuntime} from './sealed-replay-check.ts';

const device={principal_id:'owner',device_id:'mac',device_type:'mac' as const,channel:'text',consent_ref:'fixture',
  route_version:'fixture',output_modes:['text'],token_sha256:sha256('fixture-token')};
async function legacy(t:test.TestContext){
  const root=await mkdtemp(join(tmpdir(),'paios-legacy-output-')),storage=new PosixStorage(root);
  const native={create:async()=>({run_id:'legacy-run',session_id:'session',conversation_session_id:'session',status:'running'}),
    status:async()=>({run_id:'legacy-run',session_id:'session',conversation_session_id:'session',status:'running'}),
    cancel:async()=>assert.fail('must not cancel')};
  const admission=new RunAdmission(storage,native,policy),output=new OutputAuthority(storage);
  const first=new PersonalAIOSRuntime({storage,native,admission,output,archive:new RawArchive(storage,8192),devices:[device],skill:'fixed',max_read_bytes:8192});
  const source=await first.authenticate('fixture-token'),{processed_event:d}=await first.submit({schema_version:EVENT_SCHEMA,event_id:'old-input',
    device_id:'mac',device_type:'mac',captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',
    mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('synthetic old input')},source,'session',true);
  const key=digest({principal_id:'owner',session_id:'session',processed_event_id:d.processed_event_id});
  await until(async()=>!!(await admission.readOnly('owner','session',d.processed_event_id))?.run_id);
  await first.close();
  const completed={schema:'hermes.run.v2' as const,shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:'/fixture',
    run_id:'legacy-run',session_id:'session',conversation_session_id:'session',status:'completed',output:'synthetic durable old answer'};
  await storage.publish('run-terminals',key,Buffer.from(canonical({status:'completed',run_id:completed.run_id,native:completed})));
  const ctx={principal_id:'owner',run_id:completed.run_id,session_id:'session',tool_call_id:'final-buffer',d,
    target:{device_id:'mac',device_type:'mac' as const,route_version:'fixture',output_modes:['text']}};
  const runtimes=[first];
  scope(t).defer(()=>rm(root,{recursive:true,force:true}));scope(t).defer(async()=>{for(const runtime of runtimes)await runtime.close();await storage.close();});
  return {root,storage,d,key,completed,ctx,output,runtimes};
}

test('legacy sealed OUT replays after execution binding cleanup without native reads or writes',async t=>{
  const f=await legacy(t);
  await f.output.openAdmittedPrompt(f.ctx);await f.output.seal(f.ctx,f.completed);await f.storage.removePending(f.key);
  const fresh=readonlyRuntime(f.root,[device]);f.runtimes.push(fresh.runtime);
  const result=await fresh.runtime.result(await fresh.runtime.authenticate('fixture-token'),'session',f.d.processed_event_id,{text_replay:'sealed'});
  assert.equal(result.result.reply_text,f.completed.output);assert.equal(result.result.reply_phase,'sealed');
  assert.deepEqual(fresh.calls,{native:0,writes:0,receipts:0,tts:0});
});

test('retained legacy terminal snapshot completes delivery after restart without replaying execution',async t=>{
  const f=await legacy(t);let calls=0;const errors:unknown[]=[];
  const forbidden=async()=>{calls++;throw Error('NATIVE_FORBIDDEN');},native={create:forbidden,status:forbidden,cancel:forbidden};
  const admission=new RunAdmission(f.storage,native,policy),output=new OutputAuthority(f.storage);
  const runtime=new PersonalAIOSRuntime({storage:f.storage,native,admission,output,archive:new RawArchive(f.storage,8192),
    devices:[device],skill:'fixed',max_read_bytes:8192,automatic_output:{onError:error=>errors.push(error)}});
  f.runtimes.push(runtime);await admission.recover();
  await until(async()=>!(await f.storage.list('admission-inputs')).includes(f.key));
  const sealed=await output.readSealedText(f.ctx);assert.equal(sealed.result.reply_text,f.completed.output);
  assert.equal(calls,0);assert.deepEqual(errors,[]);
});

// The three glasses replies N16 retried every 30 s for 13 days: a completed wake request, a voice origin
// on a device that is not connected, and the owner's other terminals up but unable to take it.
async function glasses(t:test.TestContext,aged:boolean,say:boolean){
  const root=await mkdtemp(join(tmpdir(),'paios-glasses-output-')),storage=new PosixStorage(root),session='session',skill='fixed',run='wake-run';
  scope(t).defer(()=>rm(root,{recursive:true,force:true}));scope(t).defer(async()=>{await storage.close();});
  const text=await new UnifiedIngress(new RawArchive(storage,8192)).accept({schema_version:EVENT_SCHEMA,event_id:'wake-skeleton',device_id:'mac',device_type:'mac',
    captured_at:'2026-10-18T14:16:00.000Z',source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('skeleton')},
    {principal_id:'owner',device_id:'mac',device_type:'mac',consent_ref:'fixture',channel:'text',submission:'explicit_text'});
  const wake:ProcessedEvent={...text,device_id:'glasses',device_type:'glasses',origin:'device_observation',user_identity:'unknown',media_type:'app_event',
    processing:{...text.processing,path_id:'direct_app'},source:{channel:'fixture'},
    content:{wake_request:{kind:'ambient_wake',text:'现在几点',heard_at:text.captured_at,voice_session_id:'glasses-wake-1',voice_turn:0}}};
  const key=digest({principal_id:'owner',session_id:session,processed_event_id:wake.processed_event_id}),route=digest({principal_id:'owner',processed_event_id:wake.processed_event_id});
  const target={device_id:'glasses',device_type:'glasses' as const,route_version:'fixture',output_modes:['voice']},at=Date.now()-(aged?3600_000:0);
  const write=(namespace:string,name:string,value:unknown)=>storage.publish(namespace,name,Buffer.from(canonical(value)));
  const binding=nativeExecutionBinding(wake,session,key,skill,[]),profile_home=binding.profile==='default'?'/fixture':`/fixture/profiles/${binding.profile}`;
  const completed={schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home,run_id:run,session_id:binding.requested_session_id,
    conversation_session_id:binding.requested_session_id,status:'completed',output:'synthetic old reply'};
  await write('processed-events',route,wake);await write('d-session-bindings',route,{session_id:session});
  await write('output-targets',route,{schema_version:'paios.output-target.v1',principal_id:'owner',processed_event_id:wake.processed_event_id,event_id:wake.event_id,
    d_sha256:digest(wake),raw_ref:wake.raw_ref,source:wake.source,target});
  await write('admission-inputs',key,{d:wake,skill,native_binding:{...binding,profile_home}});
  await write('admissions',key,{principal_id:'owner',session_id:session,processed_event_id:wake.processed_event_id,payload_sha256:digest({d:wake,session_id:session,skill_sha256:digest(skill)}),
    arrival_seq:1,state:'pending',idempotency_key:`paios:${key}`,created_at_ms:at,deadline_ms:at+policy.max_event_age_ms,policy_version:policy.policy_version});
  await write('run-bindings',key,{run_id:run,session_id:session,native_binding:{...binding,profile_home},run_order:1});await write('run-terminals',key,{status:'completed',run_id:run,native:completed});
  const output=new OutputAuthority(storage);
  const ctx={principal_id:'owner',run_id:run,session_id:session,tool_call_id:'final-buffer',d:wake,target,delivery:'text_notification' as const};
  await output.openAdmittedPrompt(ctx);
  if(say)await output.open(ctx,{reply_mode:'voice',say:'synthetic old reply'});
  return {root,storage,key,output};
}
for(const state of ['retry','expired','silent'] as const)
test(`a recovered glasses reply ${state==='retry'?'with say is retried inside the replay window':state==='expired'?'is dropped with a timeline notice after the window':'without say ends silently'}`,async t=>{
  const f=await glasses(t,state==='expired',state!=='silent'),errors:unknown[]=[],forbidden=async()=>{throw Error('NATIVE_FORBIDDEN');},native={create:forbidden,status:forbidden,cancel:forbidden};
  const admission=new RunAdmission(f.storage,native,policy);
  const runtime=new PersonalAIOSRuntime({storage:f.storage,native,admission,output:f.output,archive:new RawArchive(f.storage,8192),
    devices:[{...device,capabilities:['display','chat_ui'] as const}],skill:'fixed',max_read_bytes:8192,automatic_output:{onError:error=>errors.push(error)}});
  scope(t).defer(()=>runtime.close());await runtime.configureTimeline({directory:join(f.root,'timeline')});
  // The phone and Mac are up but cannot take a reply that belongs to the glasses' voice session.
  let shown=0;scope(t).defer(await runtime.watchCare(await runtime.authenticate('fixture-token'),async()=>{shown++;return false;}));
  await admission.recover();
  if(state==='expired'){
    await until(async()=>!(await f.storage.list('admission-inputs')).includes(f.key));
    const notices=runtime.timeline!.page('owner').items.filter(item=>item.kind==='notice');
    assert.equal(notices.length,1);assert.match(notices[0]!.text,/没能送达/);
    assert.deepEqual([shown,errors],[0,[]],'a reply past the window is no longer offered anywhere');
  }else if(state==='silent'){
    await until(async()=>!(await f.storage.list('admission-inputs')).includes(f.key));
    assert.deepEqual([shown,errors],[0,[]]);assert.deepEqual(runtime.timeline!.page('owner').items.filter(item=>item.kind==='notice'),[]);
  }else{
    await until(async()=>errors.length>0);
    assert.match(String(errors[0]),/CARE_OUTREACH_UNAVAILABLE/);assert.ok(shown>0);
    assert.ok((await f.storage.list('admission-inputs')).includes(f.key),'the obligation is kept while the window is open');
    assert.deepEqual(runtime.timeline!.page('owner').items.filter(item=>item.kind==='notice'),[]);
  }
});
