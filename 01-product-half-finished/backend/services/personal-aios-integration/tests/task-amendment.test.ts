import {scope,TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RunAdmission} from '../src/admission.ts';
import {nativeRunStreamFixture,waitForCondition as until} from './native-run-stream-fixture.ts';
import {HermesClient,NATIVE_RUN_SHAPE_SHA256,type NativeRun} from '../src/hermes-client.ts';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {UnifiedIngress} from '../src/ingress.ts';
import {EVENT_SCHEMA,canonical,digest,sha256} from '../src/contracts.ts';

const NATIVE_REQUEST_TIMEOUT_MS=10000;

async function fixture(t:test.TestContext){
  const root=await mkdtemp(join(tmpdir(),'paios-amend-')),storage=new PosixStorage(root);
  let creates=0,steers=0;
  const runs=new Map<string,NativeRun>(),inputs=new Map<string,string>();
  const stream=nativeRunStreamFixture(runId=>runs.get(runId)!);
  const client=new HermesClient('http://127.0.0.1:1','fixture-token-abcdefghijklmnop',NATIVE_REQUEST_TIMEOUT_MS,1048576,undefined,async(url,init)=>{
    const path=new URL(String(url)).pathname,body=init?.body?JSON.parse(String(init.body)):undefined;
    if(path==='/v1/runs'){
      const run={schema:'hermes.run.v2' as const,shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:'/fixture',
        run_id:`run-${++creates}`,session_id:body.session_id,conversation_session_id:body.session_id,status:'running'};
      runs.set(run.run_id,run);inputs.set(run.run_id,body.input);return Response.json(run,{status:202});
    }
    if(path.endsWith('/events'))return stream.response(new URL(String(url)),init?.signal);
    const run=runs.get(path.split('/')[3]!);assert.ok(run);
    if(path.endsWith('/steer')){steers++;throw new Error('BROADCAST_STEER_FORBIDDEN');}
    return Response.json(run);
  });
  const makeAdmission=()=>new RunAdmission(storage,client,{max_pending_events:4,max_pending_bytes:100000,max_event_age_ms:10000,
    poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'test'});
  const admission=makeAdmission();
  const ingress=new UnifiedIngress(new RawArchive(storage,10000,()=> '2026-10-01T00:00:00.000Z'));
  const event=(id:string,text=id,principal='owner')=>ingress.accept({schema_version:EVENT_SCHEMA,event_id:id,device_id:'mac',device_type:'mac',
    captured_at:'2026-10-01T00:00:00.000Z',source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
    representation:'uploaded_original',payload:Buffer.from(text)}, {principal_id:principal,device_id:'mac',device_type:'mac',
    consent_ref:'consent',channel:'text',submission:'explicit_text'});
  const bind=async(runId:string)=>{
    const parent={session_id:runs.get(runId)!.session_id!,task_id:`parent-${runId}`,turn_id:`turn-${runId}`};
    await admission.observeHook({hook:'pre_llm_call',payload:{...parent,input_sha256:sha256(inputs.get(runId)!)}});
    for(const child of ['child-1','child-2'])await admission.observeHook({hook:'subagent_start',payload:{
      parent_session_id:parent.session_id,parent_turn_id:parent.turn_id,parent_subagent_id:parent.task_id,
      child_session_id:`session-${child}`,child_subagent_id:child}});
  };
  scope(t).defer(()=>rm(root,{recursive:true,force:true}));scope(t).defer(async()=>{await admission.close();});
  return {admission,makeAdmission,storage,event,bind,runs,update:(runId:string,patch:Partial<NativeRun>)=>{Object.assign(runs.get(runId)!,patch);stream.update(runId);},counts:()=>({creates,steers})};
}

test('a slow cancelled-task report does not block another owner turn',{timeout:2*TEST_HANG_TIMEOUT_MS},async t=>{
  const f=await fixture(t),original=await f.event('original'),queued=await f.event('queued'),foreground=await f.event('foreground');
  await f.admission.admit(original,'task-session','skill');await until(()=>!!f.admission.find('run-1'));
  await f.admission.admit(queued,'task-session','skill');
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();scope(t).defer(()=>release.resolve());
  f.admission.setTerminalOwner(async(entry,_native,_undelivered,gate)=>({delivered:gate.then(()=>{
    if(entry.d.processed_event_id===queued.processed_event_id){entered.resolve();return release.promise;}
  })}));
  const cancel=f.admission.cancel('owner','task-session',queued.processed_event_id);await entered.promise;
  const next=f.admission.admit(foreground,'owner-session','skill').then(()=>until(()=>f.runs.has('run-2')));
  let timer:ReturnType<typeof setTimeout>|undefined;
  const progressed=await Promise.race([next.then(()=>true),new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),TEST_HANG_TIMEOUT_MS);})]);
  clearTimeout(timer);release.resolve();await Promise.all([cancel,next]);
  assert.equal(progressed,true,'report delivery must not hold the admission lock');
});

test('detached task retains an amendment without broadcasting it to its children',async t=>{
  const f=await fixture(t),original=await f.event('original'),followup=await f.event('followup','  追加：保留原图\n');
  await f.storage.publish('processed-events',digest({principal_id:'owner',processed_event_id:original.processed_event_id}),Buffer.from(canonical(original)));
  await f.admission.admit(original,'conversation','skill');await until(()=>!!f.admission.find('run-1'));await f.bind('run-1');
  const queued=await f.admission.admit(followup,'conversation','skill');
  assert.equal(queued.state,'pending');assert.equal(queued.run_id,undefined);
  assert.equal(f.counts().creates,1);
  f.update('run-1',{turn_exit_reason:'delegation_waiting'});
  await until(()=>!!f.admission.find('run-2'));
  assert.equal(f.runs.get('run-1')!.status,'running','delegate remains active while next foreground starts');
  const targets=await f.admission.taskTargets('owner');assert.equal(targets.length,2);
  const receipts=await Promise.all([f.admission.amend(followup,'conversation','run-1',followup.content.text!,'child-1'),
    f.admission.amend(followup,'conversation','run-1',followup.content.text!,'child-1')]);
  assert.equal(receipts[0]!.amendment_id,receipts[1]!.amendment_id);
  assert.equal(receipts[0]!.status,'pending');assert.equal(receipts[1]!.status,'unknown');
  const missed=await f.admission.amend(followup,'conversation','run-1',followup.content.text!,'child-2');
  await f.admission.observeHook({hook:'subagent_stop',payload:{parent_session_id:f.runs.get('run-1')!.session_id,
    parent_turn_id:'turn-run-1',parent_subagent_id:'parent-run-1',child_session_id:'session-child-2',child_subagent_id:'child-2',child_status:'completed'}});
  assert.equal((await f.admission.reconcileAmendment('owner','conversation',missed.amendment_id)).status,'missed');
  const tree=(await f.admission.taskTargets('owner')).find(task=>task.run_id==='run-1')!;
  assert.equal(tree.children.find(child=>child.child_id==='child-2')?.status,'completed');
  assert.equal(tree.children.find(child=>child.child_id==='child-1')?.status,'unknown');
  await f.admission.observeHook({hook:'subagent_stop',payload:{parent_session_id:f.runs.get('run-1')!.session_id,
    parent_turn_id:'turn-run-1',parent_subagent_id:'parent-run-1',child_session_id:'session-child-1',child_subagent_id:'child-1',child_status:'completed'}});
  const live=(await f.admission.taskTargets('owner','run-1'))[0]!;
  f.update('run-1',{status:'completed'});await until(()=>!f.admission.find('run-1'));
  const before=(await f.admission.taskTargets('owner','run-1'))[0]!;
  assert.notEqual(live.tree_version,before.tree_version);
  const restored=f.makeAdmission();scope(t).defer(()=>restored.close());
  const finished=(await restored.taskTargets('owner','run-1'))[0]!;
  assert.deepEqual([finished.tree_version,finished.children],[before.tree_version,before.children]);
  assert.deepEqual(finished.children.map(child=>child.status),['completed','completed']);
  assert.equal(finished.tree_status,'unknown');
  assert.deepEqual(await restored.taskTargets('other','run-1'),[]);
  assert.deepEqual(f.counts(),{creates:2,steers:0});
});

test('reconciliation retains the exact intent and never replays an uncertain steer',async t=>{
  const f=await fixture(t),original=await f.event('original'),followup=await f.event('followup','新增尺寸 90mm');
  await f.storage.publish('processed-events',digest({principal_id:'owner',processed_event_id:followup.processed_event_id}),Buffer.from(canonical(followup)));
  await f.admission.admit(original,'conversation','skill');await until(()=>!!f.admission.find('run-1'));await f.bind('run-1');
  assert.equal((await f.admission.amend(followup,'conversation','run-1',followup.content.text!,'child-1')).status,'pending');
  const pending=await f.admission.pendingAmendments('owner');assert.equal(pending.length,1);
  assert.equal(pending[0]!.text,followup.content.text);
  await assert.rejects(f.admission.amend(followup,'conversation','run-1','changed bytes','child-1'),/IMMUTABLE_CONFLICT/);
  assert.equal((await f.admission.reconcileAmendment('owner','conversation',pending[0]!.amendment_id)).status,'unknown');
  assert.equal((await f.admission.pendingAmendments('owner')).length,1);
  assert.deepEqual(f.counts(),{creates:1,steers:0});
  assert.equal((await f.admission.amend(followup,'other-conversation','run-1',followup.content.text!,'child-1')).status,'unknown');
  await assert.rejects(f.admission.amend(followup,'conversation','missing-run',followup.content.text!,'child-1'),/TARGET_NOT_RUNNING/);
  await f.admission.close();const restored=f.makeAdmission();scope(t).defer(()=>restored.close());await restored.recover();
  assert.equal((await restored.reconcileAmendment('owner','conversation',pending[0]!.amendment_id)).status,'unknown');
  assert.equal((await restored.amend(followup,'conversation','run-1',followup.content.text!,'child-1')).amendment_id,pending[0]!.amendment_id);
  assert.deepEqual(f.counts(),{creates:1,steers:0});
});

test('a cancelled parent with unresponsive children never confirms that the tree stopped',async t=>{
  const f=await fixture(t),original=await f.event('stop-tree');
  await f.admission.admit(original,'conversation','skill');await until(()=>!!f.admission.find('run-1'));await f.bind('run-1');
  assert.equal((await f.admission.cancel('owner','conversation',original.processed_event_id)).status,'cancel_requested');
  f.update('run-1',{status:'cancelled'});await until(()=>!f.admission.find('run-1'));
  assert.equal((await f.admission.cancel('owner','conversation',original.processed_event_id)).status,'unknown');
  await f.admission.close();const restored=f.makeAdmission();scope(t).defer(()=>restored.close());await restored.recover();
  assert.equal((await restored.cancel('owner','conversation',original.processed_event_id)).status,'unknown');
});

test('recovery retains detached poll and current turn barrier; original completion cannot release a newer turn',async t=>{
  const f=await fixture(t),first=await f.event('first'),second=await f.event('second'),third=await f.event('third');
  await f.admission.admit(first,'conversation','skill');await until(()=>!!f.admission.find('run-1'));
  f.update('run-1',{turn_exit_reason:'delegation_waiting'});
  await until(()=>f.admission.find('run-1')?.record.conversation_released===true);
  await f.admission.admit(second,'conversation','skill');await until(()=>!!f.admission.find('run-2'));
  await f.admission.admit(third,'conversation','skill');await f.admission.close();
  const restored=f.makeAdmission();scope(t).defer(()=>restored.close());await restored.recover();
  assert.equal(restored.find('run-1')?.record.conversation_released,true);assert.ok(restored.find('run-2'));
  f.update('run-1',{status:'completed'});await until(()=>!restored.find('run-1'));
  assert.equal(f.counts().creates,2,'old task completion cannot drop the current run barrier');
  f.update('run-2',{status:'completed'});await until(()=>!!restored.find('run-3'));
  assert.equal(f.counts().creates,3);
});

test('owner discovers and amends own task across sessions, including pending receipt recovery after reconnect',async t=>{
  const f=await fixture(t),original=await f.event('cron-origin'),followup=await f.event('call-followup','又补一句：尺寸改为90mm'),stranger=await f.event('stranger','伪造追加','other');
  await f.storage.publish('processed-events',digest({principal_id:'owner',processed_event_id:followup.processed_event_id}),Buffer.from(canonical(followup)));
  await f.admission.admit(original,'cron-session-A','skill');await until(()=>!!f.admission.find('run-1'));await f.bind('run-1');
  assert.equal((await f.admission.taskTargets('owner'))[0]!.session_id,'cron-session-A');
  assert.deepEqual(await f.admission.taskTargets('other'),[]);
  await assert.rejects(f.admission.amend({...followup,user_identity:'unknown'},'call-session-B','run-1',followup.content.text!,'child-1'),/AMENDMENT_OWNER_REQUIRED/);
  await assert.rejects(f.admission.amend(stranger,'foreign-session','run-1',stranger.content.text!,'child-1'),/TARGET_NOT_RUNNING/);
  assert.equal((await f.admission.amend(followup,'call-session-B','run-1',followup.content.text!,'child-1')).status,'pending');
  const pending=await f.admission.pendingAmendments('owner');assert.equal(pending[0]!.session_id,'call-session-B');
  assert.deepEqual(await f.admission.pendingAmendments('other'),[]);
  await assert.rejects(f.admission.reconcileAmendment('other','session-C',pending[0]!.amendment_id),/NOT_FOUND/);
  const received=await f.admission.reconcileAmendment('owner','new-session-C',pending[0]!.amendment_id);
  assert.equal(received.run_id,'run-1');assert.equal(received.status,'unknown');
  assert.deepEqual(f.counts(),{creates:1,steers:0});assert.equal((await f.admission.pendingAmendments('owner')).length,1);
});
