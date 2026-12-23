import {TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import {waitForCondition as eventually} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {decodeNativeRun,nativeConversationSession,sourceClient,type NativeRun} from './native-source-fixture.ts';
import {RunAdmission} from './native-source-fixture.ts';
import {PersonalAIOSRuntime} from './native-source-fixture.ts';
import {OutputAuthority,type OutputContext} from '../src/output.ts';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {EVENT_SCHEMA,sha256} from '../src/contracts.ts';
import {policy} from './sealed-replay-check.ts';

const nativeProof=decodeNativeRun(JSON.parse(await readFile(new URL('./fixtures/native-final-response/native-session-lineage-versioned.json',import.meta.url),'utf8')));
const nativeProfileHome=nativeProof.profile_home;
assert.ok(nativeProfileHome,'captured native proof includes its source profile home');
const scope=nativeConversationSession(nativeProof);
const device={principal_id:'owner',device_id:'mac',device_type:'mac' as const,channel:'text',consent_ref:'fixture',
  route_version:'fixture',output_modes:['text'],token_sha256:sha256('fixture-token')};
const invalidFields=[{}, {conversation_session_id:''}, {conversation_session_id:23}, {session_id:undefined},
  {session_id:''}, {session_id:23}];
async function setup(t:test.TestContext,initial:NativeRun,automatic=false) {
  const path=await mkdtemp(join(tmpdir(),'paios-lineage-consumer-'));
  const storage=new PosixStorage(path),statusRelease=Promise.withResolvers<void>();let creates=0;
  const native={create:async(body:{session_id:string})=>{assert.equal(body.session_id,scope);creates++;return structuredClone(initial);},
    status:async()=>{await statusRelease.promise;return structuredClone(nativeProof);},
    cancel:async()=>({...structuredClone(nativeProof),status:'cancelled'})};
  const nativeHermes=sourceClient(native,nativeProfileHome);
  assert.equal(nativeHermes.routeTarget().profile_home,nativeProfileHome);
  const admission=new RunAdmission(storage,nativeHermes,policy);let owner:Parameters<RunAdmission['setTerminalOwner']>[0]|undefined;
  const original=admission.setTerminalOwner.bind(admission);
  admission.setTerminalOwner=callback=>{owner=callback;original(callback);};
  let runtime:PersonalAIOSRuntime;const errors:unknown[]=[];
  const out=new OutputAuthority(storage,{listRunReceipts:context=>runtime.runReceipts(context)});
  runtime=new PersonalAIOSRuntime({storage,archive:new RawArchive(storage,8192),admission,native:nativeHermes,output:out,
    devices:[device],skill:'source fixture',max_read_bytes:8192,
    // The captured native profile is evidence, not a writable platform test directory.
    core_profile:{enabled:true,profile_home:join(path,'profile')},
    ...(automatic?{automatic_output:{onError:(error:unknown)=>errors.push(error)}}:{})});
  t.after(async()=>{statusRelease.resolve();await runtime.close();await rm(path,{recursive:true,force:true});});
  const trusted=await runtime.authenticate('fixture-token');
  const event={schema_version:EVENT_SCHEMA,event_id:'one-logical-d',device_id:'mac',device_type:'mac' as const,
    captured_at:'2026-10-02T00:00:00.000Z',source:{channel:'text'},media_type:'text' as const,
    mime:'text/plain;charset=utf-8',representation:'uploaded_original' as const,payload:Buffer.from('same original D')};
  const submitted=await runtime.submit(event,trusted,scope,true);
  const ctx:OutputContext={principal_id:'owner',run_id:nativeProof.run_id,session_id:scope,tool_call_id:'open',d:submitted.processed_event,
    target:{device_id:'mac',device_type:'mac',route_version:'fixture',output_modes:['text']}};
  return {runtime,admission,out,submitted,ctx,trusted,event,statusRelease,errors,owner:()=>owner!,creates:()=>creates};
}
function damaged(fields:Record<string,unknown>):NativeRun {
  const value={...structuredClone(nativeProof),...fields};
  // JSON native responses omit undefined fields; model the missing-field case as absent on the wire.
  for(const [key,field] of Object.entries(fields))if(field===undefined)Reflect.deleteProperty(value,key);
  if(!Object.keys(fields).length)delete value.conversation_session_id;
  return value as NativeRun;
}
function assertIdentityError(error:unknown,invalidPrimitive:boolean) {
  const message=error instanceof Error?error.message:String(error);
  if(invalidPrimitive)assert.equal(message,'HERMES_NATIVE_RUN_VERSION_OR_SCOPE_INVALID');
  else assert.match(message,/NATIVE_(?:CONVERSATION_SCOPE_(?:UNAVAILABLE|MISMATCH)|TRANSCRIPT_IDENTITY_UNAVAILABLE)/);
  return true;
}

test('real native GET proof reaches existing Admission and OUT with one unchanged D/run',{timeout:2 * TEST_HANG_TIMEOUT_MS},async t=>{
  assert.notEqual(nativeProof.session_id,scope);
  const f=await setup(t,nativeProof,true);
  await eventually(()=>!!f.admission.find(nativeProof.run_id,scope));
  assert.deepEqual(await f.runtime.tool('paios_open_reply',{context:{run_id:nativeProof.run_id,
    session_id:nativeProof.session_id!,tool_call_id:'foreign-active'},args:{reply_mode:'text'}}),
    {status:'pending',error_code:'RUN_BINDING_PENDING'});
  const opened=await f.runtime.tool('paios_open_reply',{context:{run_id:nativeProof.run_id,session_id:scope,tool_call_id:'open'},
    args:{reply_mode:'text'}});
  assert.ok(opened);const delivered=Promise.withResolvers<Awaited<ReturnType<PersonalAIOSRuntime['result']>>>();
  await f.runtime.subscribeResult(f.trusted,scope,f.submitted.processed_event.processed_event_id,
    async value=>delivered.resolve(value),error=>delivered.reject(error));
  f.statusRelease.resolve();const result=await delivered.promise;
  assert.equal(result.admission.run_id,nativeProof.run_id);assert.equal(result.admission.session_id,scope);
  assert.equal(result.result.receipt_status,'unknown');
  assert.deepEqual(result.result.l2_updates,[]);
  const replay=await f.runtime.submit(f.event,f.trusted,scope,true);
  assert.deepEqual(replay.processed_event,f.submitted.processed_event);assert.equal(f.creates(),1);assert.equal(f.errors.length,0);
});

test('raw native identities require their own conversation and transcript fields',()=>{
  for(const fields of invalidFields){const bad=damaged(fields);
    assert.throws(()=>nativeConversationSession(bad),/NATIVE_(CONVERSATION_SCOPE|TRANSCRIPT_IDENTITY)_UNAVAILABLE/);
    // Raw wire type errors fail at the original decoder; absent/empty identities keep the native availability error.
    if(typeof bad.conversation_session_id==='number'||typeof bad.session_id==='number')
      assert.throws(()=>decodeNativeRun(bad,nativeProfileHome,nativeProof.run_id),error=>assertIdentityError(error,true));
  }
});

test('the platform binds creates without native session fields and reconciles contradictory or malformed claims',async t=>{
  for(const fields of [{},{session_id:undefined},{session_id:''}]){const f=await setup(t,damaged(fields));
    await eventually(()=>!!f.admission.find(nativeProof.run_id,scope));
    assert.equal(f.admission.find(nativeProof.run_id,scope)!.native_binding.requested_session_id,scope);
    assert.equal(f.creates(),1);
  }
  for(const fields of [{conversation_session_id:''},{conversation_session_id:23},{session_id:23}]){const f=await setup(t,damaged(fields));
    await eventually(()=>f.admission.get('owner',scope,f.submitted.processed_event.processed_event_id)?.state==='reconcile_required');
    assert.equal(f.admission.find(nativeProof.run_id,scope),undefined);assert.equal(f.creates(),1);
  }
});

test('terminal owner notifies and removes existing subscribers when native identity parsing fails',async t=>{
  for(const fields of [{conversation_session_id:''},{conversation_session_id:23},{session_id:23}]){const f=await setup(t,nativeProof,true);
    await eventually(()=>!!f.admission.find(nativeProof.run_id,scope));
    const malformed=damaged(fields),invalidPrimitive=typeof malformed.conversation_session_id==='number'||typeof malformed.session_id==='number';
    let notifications=0;const notified=Promise.withResolvers<void>();
    await f.runtime.subscribeResult(f.trusted,scope,f.submitted.processed_event.processed_event_id,
      async()=>assert.fail('invalid native identity cannot deliver a result'),error=>{
        assertIdentityError(error,invalidPrimitive);
        notifications++;notified.resolve();});
    const entry=f.admission.find(nativeProof.run_id,scope)!;
    await assert.rejects(f.owner()(entry,malformed,false,Promise.resolve()),error=>assertIdentityError(error,invalidPrimitive));await notified.promise;
    await assert.rejects(f.owner()(entry,damaged(fields),false,Promise.resolve()),error=>assertIdentityError(error,invalidPrimitive));assert.equal(notifications,1);assert.equal(f.errors.length,2);
  }
});
