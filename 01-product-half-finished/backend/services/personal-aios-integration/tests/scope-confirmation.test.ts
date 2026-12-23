import {scope} from './support/harness.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scopeFixture} from './scope-grant-fixture.ts';
import {ActivityJournal} from '../src/activity-journal.ts';
import {ScopeGrants} from '../src/capability/consent/scope-decision.ts';
import {PosixStorage} from '../src/storage.ts';
import {canonical,digest} from '../src/contracts.ts';
import {WorkRecords,runWorkId} from '../src/work-record.ts';
import {CapabilityConfirmations} from '../src/capability/consent/confirmation.ts';
import type {FrozenCall} from '../src/capability/consent/call.ts';
import {VoiceConfirmations,type ConfirmationNotifications,type ConfirmationDecisionReference} from '../src/voiceprint/confirmation.ts';
import {decideSend} from '../src/capability/send-consent.ts';
import {SEND_CONSENTS} from '../src/capability/send-identity.ts';
import {decideConsent} from '../src/capability/consent/decision.ts';
import {succeeded} from '../../../../../capability/sdk/ts/receipt.ts';

async function deferred(t:test.TestContext,prepared=false,notifications:ConfirmationNotifications={}) {
  const f=await scopeFixture(t),cards=new VoiceConfirmations(f.storage,{ttl_ms:60000,now:f.now,...notifications});
  const started=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();let executed=0;
  const frozen:FrozenCall={tool_name:'mcp__messaging__send',task_id:'demo-task',args:{target_id:'deck:demo',text:'fixture'},
    idempotency_key:'key:demo',admission:f.bound,consent:{...f.call,effect:'send'},check_with:'send_status'};
  if(prepared)frozen.preparation={input:{},resource:{snapshot:'synthetic'}};
  const ports={executionSlot:(call:FrozenCall)=>JSON.stringify([call.admission.d.principal_id,'fixture-profile',call.consent.context.run_id,call.consent.context.child_id??null,call.consent.context.tool_call_id]),executionInput:(call:FrozenCall)=>JSON.stringify(call.preparation?.input??call.args),result:async()=>undefined,gates:(call:FrozenCall,approved:boolean)=>({...f.gates,
    send:(context:any,sendCall:any,approval?:any,reqId?:string)=>decideSend(f.effectPorts,approved?call.admission:undefined,context,sendCall,approved,approval?.request_id??reqId??'',approval?.confirmation)}),
    execute:async()=>{executed++;started.resolve();await resume.promise;return succeeded();},
    finalize:async()=>{},receipt:async()=>{},followUp:async()=>{},error:()=>{}};
  const service=new CapabilityConfirmations(f.storage,cards,ports);
  scope(t).defer(async()=>{resume.resolve();await service.close();cards.close();});
  await service.decide(frozen);const card=cards.list('owner')[0]!;
  return {...f,service,cards,card,frozen,started,resume,executed:()=>executed};
}

test('first-send approval records consent and dispatches the frozen call once',async t=>{
  const references:ConfirmationDecisionReference[]=[],errors:unknown[]=[];
  const f=await deferred(t,false,{onDecision:reference=>{references.push(reference);throw Error('projection unavailable');},
    onNotificationError:error=>{errors.push(error);}});
  assert.equal(f.executed(),0);assert.equal((await f.storage.list(SEND_CONSENTS)).length,0);
  assert.deepEqual(await f.cards.decisionReferences(),[]);
  await f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve');
  await f.started.promise;assert.equal((await f.storage.list(SEND_CONSENTS)).length,1);
  assert.equal(f.executed(),1);
  assert.equal((await decideConsent(f.gates,f.frozen.consent)).action,'allow');
  f.resume.resolve();await f.service.settle(f.card);
  await f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve');
  await f.service.settle(f.card);assert.equal(f.executed(),1);
  assert.deepEqual(references,[{principal_id:'owner',confirmation_id:f.card.confirmation_id,session_id:f.card.session_id,
    processed_event_id:f.card.processed_event_id,run_id:f.card.native_run_id}]);
  assert.equal(errors.length,1);
  const restored=new VoiceConfirmations(f.storage);
  scope(t).defer(()=>restored.close());
  assert.deepEqual(await restored.decisionReferences(),references);
});

test('expired prepared confirmations retain budget until their terminal result is saved',async t=>{
  const f=await deferred(t,true),budget={scope:f.frozen.tool_name,limit:1};
  await assert.rejects(f.service.preparing('new-preparation',async()=>{},budget),/CAPABILITY_PREPARATION_LIMIT/);
  f.advance(3600001);
  await assert.rejects(f.service.preparing('new-preparation',async()=>{},budget),/CAPABILITY_PREPARATION_LIMIT/);
  await f.service.recover();
  assert.equal((await f.service.settle(f.card)).status.state,'cancelled');
  await f.service.preparing('new-preparation',async()=>{},budget);
  assert.equal(f.executed(),0);
});

test('cancel and late approve do not create a send grant or dispatch',async t=>{
  const f=await deferred(t);await f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'deny');
  assert.equal((await f.service.settle(f.card)).status.state,'cancelled');
  await assert.rejects(f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve'),/ALREADY_DECIDED/);
  assert.equal(f.executed(),0);assert.equal((await f.storage.list(SEND_CONSENTS)).length,0);
});

test('approval dispatches without repeating the scope check',async t=>{
  const f=await deferred(t);await f.authority.sessions.end('owner',f.input.id,'privacy_pause');
  await f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve');
  await f.started.promise;f.resume.resolve();
  assert.equal((await f.service.settle(f.card)).status.state,'succeeded');assert.equal(f.executed(),1);
});

test('send consent storage failure cannot dispatch',async t=>{
  const f=await deferred(t),publish=f.storage.publish.bind(f.storage);
  t.mock.method(f.storage,'publish',async(namespace:string,key:string,bytes:Uint8Array)=>{
    if(namespace===SEND_CONSENTS)throw Error('fixture disk unavailable');return publish(namespace,key,bytes);
  });
  await f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve');
  assert.equal((await f.service.settle(f.card)).status.state,'cancelled');
  assert.equal((await f.storage.list(SEND_CONSENTS)).length,0);assert.equal(f.executed(),0);
});

test('an attempted send stays unknown after scope ends and must be checked',async t=>{
  const f=await deferred(t),{decision}=await f.cards.decide(f.card.confirmation_id,
    {principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve');
  assert.equal((await decideConsent(f.gates,f.frozen.consent,{request_id:f.card.approval_request_id!,confirmation:decision.confirmation!})).action,'allow');
  await f.storage.publish('capability-call-executions',f.card.confirmation_id,Buffer.from('{"token":"interrupted"}'));
  await f.authority.sessions.end('owner',f.input.id);
  const result=await f.service.settle(f.card);assert.equal(result.status.state,'unknown');
  assert.equal(result.values.find(row=>row.key==='idempotency_key')?.value,f.frozen.idempotency_key);
  assert.equal(result.next.check_with,'send_status');assert.equal(result.next.retry,'after_check');assert.equal(f.executed(),0);
});

test('ScopeStore converges scope bindings onto canonical run:<key>, never creates fake rows, enforces 409, and respects readOnly',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'scope-work-wave5-'));scope(t).defer(()=>rm(dir,{recursive:true,force:true}));
  const storage=new PosixStorage(dir),journalDir=join(dir,'activity-journal');
  const journal=new ActivityJournal({directory:journalDir,storage});
  scope(t).defer(async()=>{journal.close();await storage.close();});
  let time=Date.parse('2026-10-26T00:00:00Z');
  const grants=new ScopeGrants(storage,async()=>'owner',()=>time,async()=>journal.work);
  const sessionInput={id:'scope:w5',principal_id:'owner',target_id:'deck:w5',target_device_id:'mac:w5',allowed_operation_kinds:['document.text.update']};
  await grants.sessions.open(sessionInput);

  // 1. Standalone run without canonical run:<key> writes legacy dir and creates ZERO fake rows in work_records.
  await grants.sessions.bindRun({run_id:'orphan-run',session_id:'orphan-sess'},'owner',sessionInput.id);
  assert.equal(journal.work.listByKindAll('run').length,0,'must not fabricate scope-run:* rows');
  assert.equal((await grants.store.binding({run_id:'orphan-run',session_id:'orphan-sess'}))?.scope_session_id,'scope:w5');
  assert.equal(journal.work.listByKindAll('run').length,0);

  // 2. Canonical run:<key> receives scope_session_id + scope_binding on bind, keeps legacy dual-write, and serves reads without legacy file.
  const k1=digest({principal_id:'owner',session_id:'sess-1',processed_event_id:'d:1'});
  journal.work.put({principal_id:'owner',job_id:runWorkId(k1),kind:'run',origin_processed_event_id:'d:1',session_id:'sess-1',run_id:'run-1'});
  const saved=await grants.sessions.bindRun({run_id:'run-1',session_id:'sess-1'},'owner',sessionInput.id);
  const legacyKey=digest(['run-1','sess-1']);
  assert.ok((await storage.list('scope-run-bindings')).includes(legacyKey));
  assert.equal(journal.work.listByKindAll('run').length,1);
  assert.equal(journal.work.get('owner',runWorkId(k1))?.scope_session_id,'scope:w5');
  assert.deepEqual(journal.work.get('owner',runWorkId(k1))?.scope_binding,saved);
  await rm(join(dir,'scope-run-bindings',legacyKey));
  assert.deepEqual(await grants.store.binding({run_id:'run-1',session_id:'sess-1'}),saved);
  await assert.rejects(grants.store.bind({...saved,scope_session_id:'scope:other'}),{code:'SCOPE_RUN_BINDING_CONFLICT',status:409});

  // 3. Cold legacy scope-run-bindings backfills onto canonical run:<key> when writable, and skips backfill when readOnly.
  const k2=digest({principal_id:'owner',session_id:'sess-2',processed_event_id:'d:2'});
  journal.work.put({principal_id:'owner',job_id:runWorkId(k2),kind:'run',origin_processed_event_id:'d:2',session_id:'sess-2',run_id:'run-2'});
  const legacy2={principal_id:'owner',run_id:'run-2',session_id:'sess-2',scope_session_id:'scope:w5',target_id:'deck:w5',target_device_id:'mac:w5'};
  await storage.publish('scope-run-bindings',digest(['run-2','sess-2']),Buffer.from(canonical(legacy2)));
  const ro=WorkRecords.openReadOnly(journalDir)!;
  try{
    const roGrants=new ScopeGrants(storage,async()=>'owner',()=>time,async()=>ro.work);
    assert.deepEqual(await roGrants.store.binding({run_id:'run-2',session_id:'sess-2'}),legacy2);
    assert.equal(journal.work.get('owner',runWorkId(k2))?.scope_binding,undefined,'readOnly must skip backfill');
  }finally{ro.close();}
  assert.deepEqual(await grants.store.binding({run_id:'run-2',session_id:'sess-2'}),legacy2);
  assert.deepEqual(journal.work.get('owner',runWorkId(k2))?.scope_binding,legacy2);
  assert.equal(journal.work.listByKindAll('run').length,2);
});
