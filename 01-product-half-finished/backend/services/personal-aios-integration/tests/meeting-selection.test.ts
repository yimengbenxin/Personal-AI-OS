import {scope} from './support/harness.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {scopeFixture} from './scope-grant-fixture.ts';
import {meetingFixture} from './meeting-fixture.ts';
import {MeetingObservations} from '../src/meeting/observations.ts';
import {MeetingRuntime} from '../src/meeting/runtime.ts';
import {CameraCapturePolicies} from '../src/visual/store.ts';
import {meetingCapture} from '../src/visual/capture-purpose.ts';
import {canonical,digest} from '../src/contracts.ts';
import {GLASSES_CAPABILITIES,type RegisteredDevice} from '../src/source-authority.ts';

test('capture purpose binds the owner, glasses and capture time to the actual meeting scope',async t=>{
  const f=await scopeFixture(t),meeting=new MeetingObservations(f.storage,f.authority,f.now);
  for(const device of ['mac:demo','glasses:demo'])meeting.evidence('owner',device);
  const started=f.now();await meeting.open({...f.input,glasses_device_id:'glasses:demo'});
  const capture=(principal:string,device:string,at:number)=>meetingCapture(meeting,principal,device,new Date(at).toISOString());
  assert.equal((await capture('owner','glasses:demo',started))?.id,f.input.id);
  assert.equal(await capture('foreign','glasses:demo',started),undefined);
  assert.equal(await capture('owner','mac:demo',started),undefined);
  assert.equal(await capture('owner','glasses:demo',started-1),undefined);
  f.advance(10);await meeting.endDevice('owner','glasses:demo','explicit');
  assert.equal((await capture('owner','glasses:demo',started+9))?.id,f.input.id);
  assert.equal(await capture('owner','glasses:demo',f.now()),undefined);
});

test('two concurrent Mac selections leave exactly one durable active meeting',async t=>{
  const f=await scopeFixture(t),meeting=new MeetingObservations(f.storage,f.authority,f.now);
  for(const device of ['mac:a','mac:b','glasses:demo'])meeting.evidence('owner',device);
  const paused=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),replace=f.storage.replace.bind(f.storage);
  t.mock.method(f.storage,'replace',async(space:string,key:string,bytes:Uint8Array)=>{
    if(space==='meeting-sources'&&JSON.parse(Buffer.from(bytes).toString()).id==='scope:a'){paused.resolve();await release.promise;}
    return replace(space,key,bytes);
  });
  const select=(id:string,device:string)=>meeting.open({...f.input,id,target_id:`deck:${device}`,target_device_id:device,glasses_device_id:'glasses:demo'});
  const a=select('scope:a','mac:a');await paused.promise;const b=select('scope:b','mac:b');await setImmediate();release.resolve();
  await Promise.all([a,b]);
  assert.equal((await f.authority.store.session('owner','scope:a'))?.state,'ended');
  assert.equal((await f.authority.store.session('owner','scope:b'))?.state,'active');
});

test('a failed source publication cannot leave an untracked active scope for the next selection',async t=>{
  const f=await scopeFixture(t),meeting=new MeetingObservations(f.storage,f.authority,f.now),replace=f.storage.replace.bind(f.storage);
  for(const device of ['mac:demo','glasses:demo'])meeting.evidence('owner',device);
  t.mock.method(f.storage,'replace',async(space:string,key:string,bytes:Uint8Array)=>{
    if(space==='meeting-sources'&&JSON.parse(Buffer.from(bytes).toString()).id==='scope:a')throw Error('fixture source write failure');
    return replace(space,key,bytes);
  });
  await assert.rejects(meeting.open({...f.input,id:'scope:a',glasses_device_id:'glasses:demo'}),/fixture source write failure/);
  await meeting.open({...f.input,id:'scope:b',glasses_device_id:'glasses:demo'});
  assert.notEqual((await f.authority.store.session('owner','scope:a'))?.state,'active');
  assert.equal((await f.authority.store.session('owner','scope:b'))?.state,'active');
});

test('restart reconciles preexisting multiple active sources with a deterministic latest winner',async t=>{
  const f=await scopeFixture(t);
  await f.authority.sessions.open({...f.input,id:'meeting:orphan'});
  for(const id of ['scope:a','scope:b']){
    await f.authority.sessions.open({...f.input,id});
    await f.storage.replace('meeting-sources',digest(['owner',id]),Buffer.from(canonical({id,principal_id:'owner',target_id:f.input.target_id,
      target_device_id:'mac:demo',glasses_device_id:'glasses:demo',started_at:new Date(f.now()).toISOString()})));f.advance(1);
  }
  const meeting=new MeetingObservations(f.storage,f.authority,f.now);
  for(const device of ['mac:demo','glasses:demo'])meeting.evidence('owner',device);
  await meeting.sweep();
  assert.equal((await f.authority.store.session('owner','scope:a'))?.state,'ended');
  assert.equal((await f.authority.store.session('owner','scope:b'))?.state,'active');
  assert.equal((await f.authority.store.session('owner','meeting:orphan'))?.state,'ended');
  await assert.rejects(meeting.guard('owner','scope:a'),/SESSION_ENDED/);await meeting.guard('owner','scope:b');
});

test('meeting reads accept the platform execution identity and reject unknown context fields',async t=>{
  const f=await meetingFixture(t),runtime=new MeetingRuntime({storage:f.storage,scopes:f.authority,observations:f.observations,
    capturePolicies:new CameraCapturePolicies(f.storage,f.now),archive:{} as any,connected:async()=>[],ownerFile:async()=>{throw Error('unused');},
    authorize:async()=> 'owner',capture:async()=>{},vision:f.ports.vision,discuss:async()=>{},processed:async()=>{throw Error('unused');},cancel:async()=>{}});
  runtime.attach(f.ports.invoke);scope(t).defer(async()=>{await runtime.session.close();await f.service.close();});
  const context={...f.context,principal_id:'owner',profile:'default',child_id:'child',task_id:'task',tool_name:'read_deck',
    lineage:['child'],source_lineage:[{processed_event_id:'processed:request',raw_ref:'l5:request'}],hook_call:{id:'hook'},native_call:{id:'call'}};
  const call={method:'invoke',tool:'read_deck',args:{target_id:f.target.target_id,context}};
  const result=await runtime.call(call);
  assert.ok('structuredContent' in result);
  assert.equal(result.structuredContent.status.state,'succeeded');
  assert.ok(result.structuredContent.content.some(row=>row.key==='snapshot_ref'));
  await assert.rejects(runtime.call({...call,args:{...call.args,context:{...context,unknown_field:true}}}),/MEETING_INPUT_INVALID/);
});

test('the real selection path fences workspace, target and capture publication with the principal switch',async t=>{
  const f=await meetingFixture(t),policies=new CameraCapturePolicies(f.storage,f.now);
  const source=(id:string,type:'mac'|'glasses'):RegisteredDevice=>({principal_id:'owner',device_id:id,device_type:type,channel:'fixture',consent_ref:'fixture',route_version:'fixture',output_modes:['text'],
    ...(type==='glasses'?{capabilities:GLASSES_CAPABILITIES}:{})});
  const devices=[source('mac:a','mac'),source('mac:b','mac'),source('glasses:demo','glasses')];
  const runtime=new MeetingRuntime({storage:f.storage,scopes:f.authority,observations:f.observations,capturePolicies:policies,archive:{} as any,
    connected:async()=>devices,ownerFile:async(_source,input)=>({content:{attachments:[{kind:'presentation',grant_id:input.attachment_grant_id,path:fileURLToPath(input.target.file_url)}]}} as any),
    authorize:async()=> 'owner',capture:async()=>{},vision:f.ports.vision,discuss:async()=>{},processed:async()=>{throw Error('unused');},cancel:async()=>{}});
  scope(t).defer(()=>runtime.session.close());
  const paused=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),current=f.authority.sessions.current.bind(f.authority.sessions);
  const a={...f.workspace,target:{...f.target,target_id:'deck:a',target_device_id:'mac:a'},origin_processed_event_id:'processed:a'},
    b={...f.workspace,target:{...f.target,target_id:'deck:b',target_device_id:'mac:b'},origin_processed_event_id:'processed:b'};
  for(const device of devices)f.observations.evidence('owner',device.device_id);
  const aId=`meeting:${digest(['owner',a.target.target_id,a.origin_processed_event_id])}`;let hold=true;
  t.mock.method(f.authority.sessions,'current',async(principal:string,id:string,serial=true)=>{
    const session=await current(principal,id,serial);
    if(id===aId&&hold){hold=false;paused.resolve();await release.promise;}return session;
  });
  const selection=(workspace:typeof a)=>{const {target,shared_window_id,origin_processed_event_id,session_id,attachment_grant_id}=workspace;
    return {target,shared_window_id,origin_processed_event_id,session_id,attachment_grant_id};};
  const first=runtime.selected(devices[0]!,selection(a));await paused.promise;
  // Release A after B either completes (old unfenced code) or queues on the existing principal fence.
  const boundary=Promise.withResolvers<void>(),serial=f.authority.store.serial.bind(f.authority.store);
  t.mock.method(f.authority.store,'serial',<T>(key:string,work:()=>Promise<T>)=>{
    const result=serial(key,work);if(key==='meeting-selection:owner')boundary.resolve();return result;
  });
  const second=runtime.selected(devices[1]!,selection(b));second.then(boundary.resolve,boundary.reject);
  await boundary.promise;release.resolve();await Promise.all([first,second]);
  const winner=await runtime.session.workspace('owner','deck:b');
  policies.releaseLease(devices[2]!,winner.scope_session_id);
  assert.equal((await policies.policyForConnect(devices[2]!)).interval_ms,30000,'only the winning scope may own capture');
  assert.equal((await f.authority.store.session('owner',aId))?.state,'ended');
});
