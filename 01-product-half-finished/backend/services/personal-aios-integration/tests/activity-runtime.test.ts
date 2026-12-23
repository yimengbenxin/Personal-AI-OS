import {scope} from './support/harness.ts';
import {waitForCondition as until,waitForCondition as settled} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {existsSync,readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {createPersonalAIOSAssembly} from '../src/assembly.ts';
import {PersonalAIOSRuntime} from '../src/runtime.ts';
import {createPersonalAIOSServer} from '../src/server.ts';
import {RunAdmission,nativeRunInput,type AdmissionEntry} from '../src/admission.ts';
import {AdmissionHooks} from '../src/admission-hooks.ts';
import {HermesClient,NATIVE_RUN_SHAPE_SHA256,type ChildExporter} from '../src/hermes-client.ts';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {OutputAuthority} from '../src/output.ts';
import {ContractError,EVENT_SCHEMA,canonical,digest,sha256,runScope,ownerActionGrant} from '../src/contracts.ts';
import {ActivityProjection,type ActivitySaved,type ActivityUpdate} from '../src/activity.ts';
import {readActivityCards} from '../src/activity-history.ts';
import {ActivityJournal} from '../src/activity-journal.ts';
import {ReceiptLedger} from '../src/capability/ledger.ts';
import type {ErrandResult} from '../src/runtime.ts';
import {policy} from './sealed-replay-check.ts';
import {sourceClient} from './native-source-fixture.ts';
import {StaticFixtureDeviceAuthority} from '../src/source-authority.ts';
import {receipt,to_mcp_result} from '../../../../../capability/sdk/ts/receipt.ts';
import {createErrandSpool} from '../../../phase0/gateway/src/errand-spool.ts';

const legacyPacket=(packet:ActivityUpdate)=>{const {ledger_seq:_,...legacy}=packet;return legacy;};

test('watchdog sees a durable run while child lineage is still being recorded',async t=>{
  let entered=false;const release=Promise.withResolvers<void>(),rootRun=AdmissionHooks.prototype.rootRun;
  t.mock.method(AdmissionHooks.prototype,'rootRun',function(this:AdmissionHooks,...args:Parameters<typeof rootRun>){
    entered=true;return release.promise.then(()=>rootRun.apply(this,args));
  });
  const f=await fixture(t),{runtime,admission,source}=await f.make();
  try{
    const accepted=await runtime.submit(f.raw('watchdog-binding'),source,'session',true);
    await until(()=>entered);
    assert.equal((await admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.run_id,'run-1');
    const snapshot=await runtime.watchdogSnapshot();
    assert.equal(snapshot.admission?.runs.find(run=>run.run_id==='run-1')?.native?.status,'running');
  }finally{release.resolve();}
});

async function admittedChild(t:test.TestContext,name:string,archiveBudget=65536){
  const f=await fixture(t),first=await f.make(false,archiveBudget),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await first.runtime.submit(f.raw(name),first.source,'session',true);
  await until(()=>f.streams.has('run-1'));
  const key=digest({principal_id:'owner',session_id:'session',processed_event_id:accepted.processed_event.processed_event_id});
  const entry=(await first.admission.hookEntry(key))!,input=await nativeRunInput(entry.d,f.storage);
  await first.admission.observeHook({hook:'pre_llm_call',payload:{session_id:'session',turn_id:'turn',task_id:'root',input_sha256:sha256(input.input)}});
  await first.admission.observeHook({hook:'subagent_start',payload:{parent_session_id:'session',parent_turn_id:'turn',
    parent_subagent_id:'',child_session_id:'child-session',child_subagent_id:'child'}});
  f.send('run-1',{event:'subagent.start',subagent_id:'child',child_session_id:'child-session',goal:'fixture child'});
  await until(async()=>(await first.admission.pendingChildren()).some(child=>child.child_id==='child'&&child.started_at!==undefined));
  return {f,first,entry,accepted,stop,packets};
}

test('runtime close waits for in-flight child worker recovery',async t=>{
  const {f,first,stop}=await admittedChild(t,'close-worker-recovery');stop();await first.runtime.close();
  const next=await f.make(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const rootRun=AdmissionHooks.prototype.rootRun;
  t.mock.method(AdmissionHooks.prototype,'rootRun',function(this:AdmissionHooks,...args:Parameters<typeof rootRun>){
    entered.resolve();return release.promise.then(()=>rootRun.apply(this,args));
  });
  const recovery=next.runtime.initializeActivities();
  try{
    await entered.promise;const closing=next.runtime.close();
    const early=await Promise.race([closing.then(()=>true),new Promise<false>(resolve=>setTimeout(()=>resolve(false),250))]);
    release.resolve();await Promise.all([recovery,closing]);assert.equal(early,false);
  }finally{release.resolve();}
});

test('a child that ends after its root is archived once after restart by an independent exporter',async t=>{
  const {f,first,entry,accepted,stop}=await admittedChild(t,'child-archive-restart');
  let current=first,available=false,calls=0,inFlight=0,maxInFlight=0;
  const release=Promise.withResolvers<void>();
  const fake:ChildExporter={
    async exportChild(grant){
      calls++;inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);
      try{
        if(available)await release.promise;
        assert.deepEqual(await current.runtime.capabilityToolContext({child_export:grant}),{session_id:'child-session',child_id:'child'});
        return available?{state:'ok',started_at:'2026-11-23T00:00:00.000Z',messages:[{segment:'child-session',message:{id:1,role:'assistant',content:'finished'}}],attachments:[],next:null}:
          {state:'native_unavailable'};
      }finally{inFlight--;}
    },
    async observeChild(){return {state:'ok',active:false,session:'present'};}
  };
  t.mock.method(f.native,'exportChild',fake.exportChild);
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
  await first.admission.observeNativeChildren(entry,[{event:'subagent.complete',run_id:'run-1',timestamp:Date.now()/1000,
    subagent_id:'child',status:'completed'}]);
  await until(()=>calls>0);stop();await first.runtime.close();
  available=true;current=await f.make();await current.runtime.reconcileDelegations();
  try{await until(()=>inFlight>0);await Promise.all([current.runtime.reconcileDelegations(),current.runtime.reconcileDelegations()]);}
  finally{release.resolve();}
  await until(async()=>(await current.admission.childRelations('owner',[entry.d.raw_ref])).some(child=>child.archive?.status==='archived'));
  const child=(await current.admission.childRelations('owner',[entry.d.raw_ref]))[0]!,original=await current.archive.locate(child.raw_ref,'owner');
  assert.equal(JSON.parse(Buffer.from(await current.archive.read(child.raw_ref,'owner',original.archive_revision)).toString()).messages[0].message.content,'finished');
  await current.runtime.reconcileDelegations();await new Promise<void>(resolve=>setImmediate(resolve));await current.runtime.close();
  assert.equal(maxInFlight,1);
  assert.deepEqual(new Set(await f.storage.list('manifests')),new Set([entry.d.raw_ref.slice(3),child.raw_ref.slice(3)]));
  const receipts=(await new ReceiptLedger(f.storage).records({principal_id:'owner',run_id:'run-1'})).filter(row=>row.tool==='agent_run_archive');
  assert.equal(receipts.length,1);assert.equal(receipts[0]!.receipt.content.find(item=>item.key==='raw_ref')?.text,child.raw_ref);
});

test('an oversized child produces one durable incomplete receipt without retrying on restart',async t=>{
  const {f,first,entry,accepted,stop}=await admittedChild(t,'child-archive-budget');let calls=0;
  t.mock.method(f.native,'exportChild',async()=>{calls++;return {state:'too_large'};});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
  await first.admission.observeNativeChildren(entry,[{event:'subagent.complete',run_id:'run-1',timestamp:Date.now()/1000,
    subagent_id:'child',status:'completed'}]);
  await until(async()=>(await first.admission.childRelations('owner',[entry.d.raw_ref])).some(child=>child.archive?.status==='too_large'));
  assert.deepEqual(await first.admission.pendingChildren(),[]);
  assert.equal((await f.storage.list('archive-alerts')).length,1);
  stop();await first.runtime.close();const next=await f.make();await next.runtime.reconcileDelegations();
  assert.deepEqual(await next.admission.pendingChildren(),[]);await next.runtime.close();
  assert.equal(calls,1);assert.equal((await f.storage.list('archive-alerts')).length,1);
  const receipts=(await new ReceiptLedger(f.storage).records({principal_id:'owner',run_id:'run-1'})).filter(row=>row.tool==='agent_run_archive');
  assert.equal(receipts.length,1);assert.equal(receipts[0]!.receipt.status.reason_code,'CHILD_ARCHIVE_TOO_LARGE');
});

test('a child tool result over 64 KiB but under the archive budget archives cleanly and settles the card succeeded',async t=>{
  const {f,first,entry,accepted,stop,packets}=await admittedChild(t,'child-archive-over-64k',512*1024);
  const d1=accepted.processed_event.processed_event_id;
  await until(()=>packets.at(-1)?.processed_event_id===d1&&packets.at(-1)?.card.state==='running');
  const largePayload='a'.repeat(85*1024);let seenBudget=0;
  t.mock.method(f.native,'exportChild',async(_grant:string,_cursor:unknown,budget:number)=>{
    seenBudget=budget;
    const page={state:'ok' as const,started_at:'2026-11-23T00:00:00.000Z',messages:[{segment:'child-session',message:{id:1,role:'tool',content:largePayload}}],attachments:[],next:null};
    return Buffer.byteLength(JSON.stringify(page))>budget?{state:'too_large' as const}:page;
  });
  f.send('run-1',{event:'subagent.complete',subagent_id:'child',status:'completed'});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',d1))?.state==='completed');
  await first.admission.observeNativeChildren(entry,[{event:'subagent.complete',run_id:'run-1',timestamp:Date.now()/1000,
    subagent_id:'child',status:'completed'}]);
  await until(async()=>(await first.admission.childRelations('owner',[entry.d.raw_ref])).some(child=>child.archive?.status==='archived'));
  await first.admission.drainEvents('run-1');await first.runtime.reconcileActivities();
  await until(()=>packets.at(-1)?.card.state==='succeeded');
  assert.equal(seenBudget,512*1024);
  const child=(await first.admission.childRelations('owner',[entry.d.raw_ref]))[0]!,original=await first.archive.locate(child.raw_ref,'owner');
  assert.equal(JSON.parse(Buffer.from(await first.archive.read(child.raw_ref,'owner',original.archive_revision)).toString()).messages[0].message.content,largePayload);
  assert.equal((await f.storage.list('archive-alerts')).length,0);
  const ledger=await first.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:'run-1'});
  assert.equal(ledger.filter(row=>row.tool==='agent_run_archive').length,1);
  assert.deepEqual(first.runtime.capabilityGateway.ownerRecords(ledger),[]);
  assert.equal(packets.at(-1)?.card.items[0]?.state,'succeeded');
  assert.deepEqual(f.errors,[]);
  stop();
});

test('an oversized child archive emits an archive alert without turning a succeeded card partial',async t=>{
  const {f,first,entry,accepted,stop,packets}=await admittedChild(t,'child-archive-too-large-card');
  const d1=accepted.processed_event.processed_event_id;
  await until(()=>packets.at(-1)?.processed_event_id===d1&&packets.at(-1)?.card.state==='running');
  await first.runtime.capabilityGateway.ledger.admit({principal_id:'owner',run_id:'run-1'},
    {task_id:'child',tool_call_id:'list-1',tool_name:'mcp__desktop__list_directory',args:{path:'/Granted'},child_id:'child'},
    receipt('succeeded',{unknowns:[{about:'truncated',why:'结果已截断，仅返回了部分列表或内容'}]}));
  t.mock.method(f.native,'exportChild',async()=>({state:'too_large' as const}));
  f.send('run-1',{event:'subagent.complete',subagent_id:'child',status:'completed'});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',d1))?.state==='completed');
  await first.admission.observeNativeChildren(entry,[{event:'subagent.complete',run_id:'run-1',timestamp:Date.now()/1000,
    subagent_id:'child',status:'completed'}]);
  await until(async()=>(await first.admission.childRelations('owner',[entry.d.raw_ref])).some(child=>child.archive?.status==='too_large'));
  assert.deepEqual(await first.admission.pendingChildren(),[]);
  await first.admission.drainEvents('run-1');await first.runtime.reconcileActivities();
  await until(()=>packets.at(-1)?.card.state==='succeeded');
  assert.equal((await f.storage.list('archive-alerts')).length,1);
  assert.equal(first.runtime.capabilityGateway.isOwnerWorkTool('agent_run_archive'),false);
  const ledger=await first.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:'run-1'});
  const archiveRow=ledger.find(row=>row.tool==='agent_run_archive');
  assert.equal(archiveRow?.receipt.status.state,'partial');
  assert.equal(archiveRow?.receipt.status.reason_code,'CHILD_ARCHIVE_TOO_LARGE');
  assert.deepEqual(first.runtime.capabilityGateway.ownerRecords(ledger).map(row=>row.tool),['mcp__desktop__list_directory']);
  assert.equal(packets.at(-1)?.card.items[0]?.state,'succeeded');
  assert.ok(packets.every(packet=>packet.card.state!=='partial'));
  stop();await first.runtime.close();
  const restarted=await f.make(),replayed:ActivityUpdate[]=[];
  await restarted.runtime.reconcileActivities();
  await restarted.runtime.replayActivity(restarted.source,async packet=>{replayed.push(packet);});
  assert.deepEqual(replayed.map(packet=>[packet.processed_event_id,packet.card.state]),[[d1,'succeeded']]);
  assert.deepEqual(f.errors,[]);
});

test('forgetting an admitted root removes child and grandchild originals',async t=>{
  const {f,first,entry,accepted,stop}=await admittedChild(t,'child-forget');
  await first.admission.observeHook({hook:'pre_llm_call',payload:{session_id:'child-session',turn_id:'child-turn',task_id:'child',input_sha256:sha256('goal')}});
  await first.admission.observeHook({hook:'subagent_start',payload:{parent_session_id:'child-session',parent_turn_id:'child-turn',
    parent_subagent_id:'child',child_session_id:'grandchild-session',child_subagent_id:'grandchild'}});
  f.send('run-1',{event:'subagent.start',subagent_id:'grandchild',parent_id:'child',child_session_id:'grandchild-session',goal:'nested'});
  await until(async()=>(await first.admission.pendingChildren()).some(child=>child.child_id==='grandchild'&&child.started_at!==undefined));
  t.mock.method(f.native,'exportChild',async()=>({state:'ok',started_at:'2026-11-23T00:00:00.000Z',messages:[],attachments:[],next:null}));
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
  await first.admission.observeNativeChildren(entry,['child','grandchild'].map(subagent_id=>({event:'subagent.complete',run_id:'run-1',
    timestamp:Date.now()/1000,subagent_id,status:'completed'})));
  await until(async()=>(await first.admission.childRelations('owner',[entry.d.raw_ref])).filter(child=>child.archive?.status==='archived').length===2);
  const children=await first.admission.childRelations('owner',[entry.d.raw_ref]);
  await first.archive.deleteMany([entry.d.raw_ref],'owner');
  for(const child of children)await assert.rejects(first.archive.locate(child.raw_ref,'owner'),/RAW_DELETED/);
  stop();
});

test('a terminal child without SSE started_at archives into L5 with the kernel session start time',async t=>{
  const f=await fixture(t),first=await f.make(),accepted=await first.runtime.submit(f.raw('child-no-sse-start'),first.source,'session',true);
  await until(()=>f.streams.has('run-1'));
  const key=digest({principal_id:'owner',session_id:'session',processed_event_id:accepted.processed_event.processed_event_id});
  const entry=(await first.admission.hookEntry(key))!,input=await nativeRunInput(entry.d,f.storage);
  const kernelStartedAt='2023-11-14T22:13:20.123Z';
  t.mock.method(f.native,'exportChild',async()=>({state:'ok' as const,started_at:kernelStartedAt,
    messages:[{segment:'child-session',message:{id:1,role:'assistant',content:'from-kernel'}}],attachments:[],next:null}));
  await first.admission.observeHook({hook:'pre_llm_call',payload:{session_id:'session',turn_id:'turn',task_id:'root',input_sha256:sha256(input.input)}});
  await first.admission.observeHook({hook:'subagent_start',payload:{parent_session_id:'session',parent_turn_id:'turn',
    parent_subagent_id:'',child_session_id:'child-session',child_subagent_id:'child'}});
  await first.admission.observeHook({hook:'subagent_stop',payload:{parent_session_id:'session',parent_turn_id:'turn',
    child_session_id:'child-session',child_subagent_id:'child',child_status:'completed'}});
  await first.runtime.reconcileDelegations();
  await until(async()=>(await first.admission.childRelations('owner',[entry.d.raw_ref])).some(child=>child.archive?.status==='archived'));
  const child=(await first.admission.childRelations('owner',[entry.d.raw_ref]))[0]!,original=await first.archive.locate(child.raw_ref,'owner');
  assert.equal(child.started_at,undefined);
  assert.equal(original.captured_at,kernelStartedAt);
  assert.equal(JSON.parse(Buffer.from(await first.archive.read(child.raw_ref,'owner',original.archive_revision)).toString()).started_at,kernelStartedAt);
  assert.deepEqual(await first.admission.pendingChildren(),[]);
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
});

test('missing archive requires terminal parent, records failed receipt and drops pending; transient states stay pending',async t=>{
  const {f,first,entry,accepted,stop}=await admittedChild(t,'child-archive-end-states');
  let state:'active'|'native_unavailable'|'missing'='active',calls=0;
  t.mock.method(f.native,'exportChild',async()=>{calls++;return {state};});
  await first.admission.observeHook({hook:'subagent_stop',payload:{parent_session_id:'session',parent_turn_id:'turn',
    child_session_id:'child-session',child_subagent_id:'child',child_status:'completed'}});
  for(const transient of ['active','native_unavailable','missing'] as const){
    state=transient;const before=calls;
    await first.runtime.reconcileDelegations();
    await until(()=>calls>before);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.deepEqual((await first.admission.pendingChildren()).map(child=>child.child_id),['child']);
    assert.equal((await new ReceiptLedger(f.storage).records({principal_id:'owner',run_id:'run-1'})).filter(row=>row.tool==='agent_run_archive').length,0);
  }
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
  await until(async()=>(await first.admission.pendingChildren()).some(child=>child.child_id==='child'&&child.parent_terminal));
  await first.runtime.reconcileDelegations();
  await until(async()=>(await first.admission.childRelations('owner',[entry.d.raw_ref])).some(child=>child.archive?.status==='source_missing'));
  assert.deepEqual(await first.admission.pendingChildren(),[]);
  const receipts=(await new ReceiptLedger(f.storage).records({principal_id:'owner',run_id:'run-1'})).filter(row=>row.tool==='agent_run_archive');
  assert.equal(receipts.length,1);
  assert.equal(receipts[0]!.receipt.status.state,'failed');
  assert.equal(receipts[0]!.receipt.status.reason_code,'CHILD_ARCHIVE_SOURCE_MISSING');
  assert.ok(receipts[0]!.receipt.unknowns.length>=1);
  stop();await first.runtime.close();
  const next=await f.make();await next.runtime.reconcileDelegations();
  assert.deepEqual(await next.admission.pendingChildren(),[]);await next.runtime.close();
});

test('attachment_unavailable records failed receipt and drops child from pending across restart',async t=>{
  const {f,first,entry,accepted,stop}=await admittedChild(t,'child-archive-attachment-unavailable');
  let calls=0;
  t.mock.method(f.native,'exportChild',async()=>{calls++;return {state:'attachment_unavailable' as const};});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
  await first.admission.observeNativeChildren(entry,[{event:'subagent.complete',run_id:'run-1',timestamp:Date.now()/1000,
    subagent_id:'child',status:'completed'}]);
  await until(async()=>(await first.admission.childRelations('owner',[entry.d.raw_ref])).some(child=>child.archive?.status==='attachment_unavailable'));
  assert.deepEqual(await first.admission.pendingChildren(),[]);
  const receipts=(await new ReceiptLedger(f.storage).records({principal_id:'owner',run_id:'run-1'})).filter(row=>row.tool==='agent_run_archive');
  assert.equal(receipts.length,1);
  assert.equal(receipts[0]!.receipt.status.state,'failed');
  assert.equal(receipts[0]!.receipt.status.reason_code,'CHILD_ARCHIVE_ATTACHMENT_UNAVAILABLE');
  assert.ok(receipts[0]!.receipt.unknowns.length>=1);
  stop();await first.runtime.close();
  const next=await f.make();await next.runtime.reconcileDelegations();
  assert.equal(calls,1);assert.deepEqual(await next.admission.pendingChildren(),[]);await next.runtime.close();
});

test('watchdog requires ended parent, no active or queued child, and missing session before declaring missing',async t=>{
  const {f,first,accepted,stop}=await admittedChild(t,'child-watchdog');
  await first.admission.observeHook({hook:'subagent_start',payload:{parent_session_id:'session',parent_turn_id:'turn',
    parent_subagent_id:'',child_session_id:'queued-session',child_subagent_id:'queued'}});
  let active=false,session:'present'|'missing'='missing';
  t.mock.method(f.native,'observeChild',async()=>({state:'ok',active,session}));
  const state=async()=>(await first.runtime.watchdogSnapshot()).admission?.children?.find(child=>child.child_id==='child')?.state;
  assert.equal(await state(),'unknown');
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
  await until(async()=>(await first.admission.pendingChildren()).some(child=>child.child_id==='child'&&child.parent_terminal));
  active=true;assert.equal(await state(),'active');
  active=false;session='present';assert.equal(await state(),'unknown');
  session='missing';assert.equal(await state(),'missing');
  assert.equal((await first.runtime.watchdogSnapshot()).admission?.children?.find(child=>child.child_id==='queued')?.state,'unknown');
  stop();await first.runtime.close();const next=await f.make();await next.admission.recover();
  assert.equal((await next.runtime.watchdogSnapshot()).admission?.children?.find(child=>child.child_id==='child')?.state,'missing');
});

test('old cards and new work progress while historical references are unavailable',async t=>{
  const f=await fixture(t),past=Date.now()-26*60*60_000;
  for(let n=0;n<4;n++){
    const processed=`old-reference-${n}`,projection=new ActivityProjection('owner','session',processed,()=>{},()=>past,undefined,{passive:true});
    projection.event({event:'subagent.start',run_id:'old',timestamp:past/1000,subagent_id:'child',goal:'处理事情'});
    projection.event({event:'subagent.complete',run_id:'old',timestamp:past/1000,subagent_id:'child',status:'completed'});
    projection.settle('completed',past);const saved=projection.snapshot()!;
    saved.packet.card.state=n%2?'waiting':'running';delete saved.packet.card.completed_at;
    await f.storage.replace('activity-cards',digest(['owner','session',processed]),Buffer.from(canonical({...saved,principal:'owner'})));
  }
  const {runtime,source}=await f.make(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),packets:ActivityUpdate[]=[],logs:unknown[][]=[];
  await runtime.initializeActivities();
  const list=f.storage.list.bind(f.storage);
  t.mock.method(f.storage,'list',async(...args:Parameters<typeof list>)=>{
    if(args[0]==='run-bindings'){entered.resolve();await release.promise;}return list(...args);
  });
  t.mock.method(console,'info',(...args:unknown[])=>logs.push(args));
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  await entered.promise;
  const reconciliation=runtime.reconcileActivities();
  try {
    const accepted=await runtime.submit(f.raw('new-while-recovering'),source,'session',true);
    await until(()=>f.streams.has('run-1'));f.send('run-1',{event:'subagent.start',subagent_id:'child',goal:'处理事情'});
    f.send('run-1',{event:'subagent.complete',subagent_id:'child',status:'completed'});f.send('run-1',{event:'run.completed'});
    await until(()=>packets.filter(packet=>packet.processed_event_id.startsWith('old-reference-')&&packet.card.state==='succeeded').length===4&&
      packets.some(packet=>packet.processed_event_id===accepted.processed_event.processed_event_id&&packet.card.state==='succeeded'));
    assert.ok(logs.some(args=>args[0]==='{"event":"ACTIVITY_REFERENCE_RECOVERY_STARTED"}'));
  } finally {release.resolve();await reconciliation;stop();}
  await until(()=>logs.some(args=>args[0]==='{"event":"ACTIVITY_REFERENCE_RECOVERY_COMPLETED"}'));
  assert.deepEqual(f.errors,[]);
});

test('activity snapshot storage never delays terminal watcher attachment',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),logs:unknown[][]=[];
  t.mock.method(console,'info',(...args:unknown[])=>logs.push(args));
  const list=f.storage.list.bind(f.storage);let attached=false;
  t.mock.method(f.storage,'list',async(...args:Parameters<typeof list>)=>{if(args[0]==='activity-cards'){entered.resolve();await release.promise;}return list(...args);});
  const opening=runtime.watchActivity(source,async()=>{},error=>f.errors.push(error)).then(stop=>{attached=true;return stop;});
  try {await entered.promise;await new Promise(resolve=>setImmediate(resolve));assert.equal(attached,true);
    assert.ok(logs.some(args=>args[0]==='{"event":"ACTIVITY_JOURNAL_RECOVERY_STARTED"}'));
    assert.ok(!logs.some(args=>args[0]==='{"event":"ACTIVITY_JOURNAL_RECOVERY_COMPLETED"}'));}
  finally {release.resolve();}
  const stop=await opening;await until(()=>logs.some(args=>args[0]==='{"event":"ACTIVITY_JOURNAL_RECOVERY_COMPLETED"}'));stop();assert.deepEqual(f.errors,[]);
});

test('recovery reports which stage is waiting, and a waiting stage skips only its own next tick',async t=>{
  const f=await fixture(t),release=Promise.withResolvers<void>(),logs:string[]=[];
  t.mock.method(f.native,'ready',async()=>true);
  t.mock.method(console,'info',(...args:unknown[])=>logs.push(args.map(String).join(' ')));
  const a=createPersonalAIOSAssembly({storage:f.storage,native:f.native,sourceAuthority:f.sourceAuthority,admission:policy,skill:'fixed',
    max_event_bytes:65536,max_read_bytes:65536,http:{internal_token:'fixture-internal-key-abcdefghijklmnop',max_request_bytes:65536,request_timeout_ms:1000}});
  // Startup card recovery and a delegation sweep both still running must not hold admission and confirmation recovery.
  t.mock.method(a.runtime,'reconcileActivities',()=>release.promise);t.mock.method(a.runtime,'reconcileDelegations',()=>release.promise);
  f.instances.push(a);
  await new Promise<void>(resolve=>a.server.listen(0,'127.0.0.1',resolve));t.mock.timers.enable({apis:['setTimeout']});
  const line=(stage:string,status:string)=>JSON.stringify({event:'ACTIVITY_RECOVERY_STAGE',stage,status});
  try {
    await settled(()=>logs.includes(line('cards','started'))&&logs.includes(line('admission','completed')));
    await settled(()=>{t.mock.timers.tick(60000);return logs.filter(row=>row===line('admission','completed')).length===2;});
    assert.ok(logs.includes('ACTIVITY_RECOVERY_SKIPPED cards_in_progress')&&logs.includes('ACTIVITY_RECOVERY_SKIPPED delegations_in_progress'));
    assert.ok(!logs.includes(line('cards','completed')));
  } finally {t.mock.timers.reset();release.resolve();}
  await until(()=>logs.includes(line('cards','completed')));
});

test('blocked activity persistence serializes every source fact; the ledger delivers each card at its newest revision in order',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),packets:ActivityUpdate[]=[],entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const append=ActivityJournal.prototype.appendActivity;let writes=0,inFlight=0,maximum=0;
  t.mock.method(ActivityJournal.prototype,'appendActivity',async function(this:ActivityJournal,input:Parameters<typeof append>[0]){
    writes++;inFlight++;maximum=Math.max(maximum,inFlight);
    try{if(writes===1){entered.resolve();await release.promise;}return await append.call(this,input);}finally{inFlight--;}
  });
  const stop=await runtime.watchActivityLedger(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  await runtime.submit(f.raw('blocked-save'),source,'session',true);await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'tool.started'});await entered.promise;t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  try {for(let n=1;n<=6;n++){
    f.send('run-1',{event:'tool.started',public_intent:`正在处理第 ${n} 项`});await new Promise(resolve=>setImmediate(resolve));
    t.mock.timers.tick(500);await new Promise(resolve=>setImmediate(resolve));
  }}finally {t.mock.timers.reset();release.resolve();}
  await until(()=>packets.at(-1)?.card.summary==='正在处理第 6 项');assert.equal(maximum,1,'ledger writes remain serialized');
  // Only the newest revision of a card is retained: intermediate summaries may be skipped, never reordered.
  const shown=packets.filter(packet=>packet.card.summary.startsWith('正在处理第 ')).map(packet=>packet.card.summary);
  assert.deepEqual(shown,[...new Set(shown)].sort());
  assert.ok(writes>=7);assert.ok(packets.every((packet,n)=>n===0||packet.ledger_seq!>packets[n-1]!.ledger_seq!));
  assert.ok(packets.length>=1);stop();assert.deepEqual(f.errors,[]);
});

test('activity shows owner approval while excluding pipeline receipts from the outcome',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  try {
    await runtime.submit(f.raw('pipeline-outcome'),source,'session',true);await until(()=>f.streams.has('run-1'));
    f.send('run-1',{event:'tool.started'});await until(()=>packets.length>0);
    const ledger=runtime.capabilityGateway.ledger,binding={principal_id:'owner',run_id:'run-1'};
    const approval={task_id:'approval',tool_call_id:'approval',tool_name:'confirmation',args:{},owner_facts:false as const};
    await ledger.admit(binding,{...approval,phase:'waiting'},receipt('waiting',{next:{waiting_on:'owner'}}));
    await runtime.reconcileActivities();await until(()=>packets.at(-1)?.card.state==='waiting');
    assert.equal(packets.at(-1)!.card.summary,'等你确认。');
    await ledger.admit(binding,{...approval,phase:'result'},receipt('cancelled'));
    await runtime.reconcileActivities();await until(()=>packets.at(-1)?.card.state==='running');
    await ledger.admit(binding,{task_id:'pipeline',tool_call_id:'open',tool_name:'paios_open_reply',args:{},owner_facts:false},receipt('succeeded'));
    await ledger.admit(binding,{task_id:'work',tool_call_id:'send',tool_name:'opaque',args:{}},receipt('failed'));
    await runtime.reconcileActivities();
    await until(()=>['partial','failed'].includes(packets.at(-1)?.card.state??''));
    assert.equal(packets.at(-1)!.card.state,'failed');
    assert.doesNotMatch(JSON.stringify(packets.at(-1)!.card),/paios_open_reply|confirmation/u);
  } finally {stop();}
  assert.deepEqual(f.errors,[]);
});

for(const state of ['succeeded','unknown'] as const)test(`a completed child displays its ${state} confirmation result`,async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  try {
    const accepted=await runtime.submit(f.raw(`result-${state}`),source,'session',true);
    await until(()=>f.streams.has('run-1'));
    f.send('run-1',{event:'subagent.start',subagent_id:'child',goal:'处理事情'});
    await until(()=>packets.at(-1)?.card.items.length===1);
    const ledger=runtime.capabilityGateway.ledger,binding={principal_id:'owner',run_id:'run-1'};
    const call={task_id:'child',tool_call_id:'call',tool_name:'opaque',args:{}};
    await ledger.admit(binding,{...call,phase:'result'},receipt(state));
    f.send('run-1',{event:'subagent.complete',subagent_id:'child',status:'completed',exit_reason:'completed'});
    f.send('run-1',{event:'run.completed'});
    await until(async()=>(await admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
    await runtime.reconcileActivities();
    const replay:ActivityUpdate[]=[];await runtime.replayActivity(source,async packet=>{replay.push(packet);});
    assert.equal(replay.at(-1)?.card.state,state);
    assert.equal(replay.at(-1)?.card.items[0]?.state,state);
  }finally {stop();}
  assert.deepEqual(f.errors,[]);
});

test('a decided confirmation ends its waiting activity after restart',async t=>{
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await first.runtime.submit(f.raw('decided-confirmation'),first.source,'session',true);
  await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'subagent.start',subagent_id:'child',goal:'处理事情'});
  await until(()=>packets.at(-1)?.card.items.length===1);
  const binding={principal_id:'owner',run_id:'run-1'},call={task_id:'child',tool_call_id:'call',tool_name:'opaque',args:{}};
  await first.runtime.capabilityGateway.ledger.admit(binding,{...call,phase:'waiting'},receipt('waiting',{next:{waiting_on:'owner'}}));
  await first.runtime.reconcileActivities();await until(()=>packets.at(-1)?.card.state==='waiting');
  f.send('run-1',{event:'subagent.complete',subagent_id:'child',status:'completed',exit_reason:'completed'});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
  await first.runtime.reconcileActivities();assert.equal(packets.at(-1)?.card.state,'waiting');
  stop();await first.runtime.exportLegacyActivities();await first.runtime.close();
  const key=digest(['owner','session',accepted.processed_event.processed_event_id]);
  const saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  saved.items=structuredClone(saved.packet.card.items); // Previously the displayed waiting state was persisted as the child state.
  await f.seedLegacyActivity(key,saved);
  const next=await f.make();
  await next.runtime.capabilityGateway.ledger.admit(binding,{...call,phase:'result'},receipt('succeeded'));
  await next.runtime.reconcileActivities();
  const replay:ActivityUpdate[]=[];await next.runtime.replayActivity(next.source,async packet=>{replay.push(packet);});
  assert.equal(replay.at(-1)?.card.state,'succeeded');
  assert.notEqual(replay.at(-1)?.card.summary,'等你确认。');
  assert.deepEqual(f.errors,[]);
});

test('a settled card left waiting on plain tool results ends unknown on the next recovery',async t=>{
  const f=await fixture(t),first=await f.make();
  const accepted=await first.runtime.submit(f.raw('pending-results'),first.source,'session',true),processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'subagent.start',subagent_id:'child',goal:'处理事情'});
  const ledger=first.runtime.capabilityGateway.ledger,binding={principal_id:'owner',run_id:'run-1'};
  await ledger.admit(binding,{task_id:'child',tool_call_id:'login',tool_name:'opaque',args:{}},receipt('waiting',{next:{waiting_on:'owner'}}));
  await ledger.admit(binding,{task_id:'child',tool_call_id:'order',tool_name:'opaque',args:{}},receipt('accepted',{next:{waiting_on:'external'}}));
  f.send('run-1',{event:'subagent.complete',subagent_id:'child',status:'completed',exit_reason:'completed'});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',processed))?.state==='completed');
  await first.runtime.reconcileActivities();await first.runtime.close();
  // Production cards were settled before this rule: drop its event to restore that journal.
  const db=new DatabaseSync(join(f.storage.root,'activity-journal','activity-journal.sqlite'));
  assert.equal(db.prepare("DELETE FROM events WHERE json_extract(event,'$.payload.args[2]')='pending_results_ended'").run().changes,1);db.close();
  const next=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await next.runtime.watchActivityLedger(next.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  try {
    await until(()=>packets.at(-1)?.card.state==='waiting');const seen=packets.at(-1)!.ledger_seq!;
    await next.runtime.reconcileActivities();
    await until(()=>packets.at(-1)!.ledger_seq!>seen);
    assert.equal(packets.at(-1)!.card.state,'unknown');assert.ok(packets.at(-1)!.card.completed_at);
  }finally {stop();}
  assert.deepEqual(f.errors,[]);
});

test('a plain waiting receipt with a package needs_confirmation code ends unknown once its run settles',async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  try {
    const accepted=await runtime.submit(f.raw('package-needs-confirmation'),source,'session',true);
    const processed=accepted.processed_event.processed_event_id;
    await until(()=>f.streams.has('run-1'));
    f.send('run-1',{event:'subagent.start',subagent_id:'child',goal:'拍照'});
    await until(()=>packets.at(-1)?.card.items.length===1);
    await runtime.capabilityGateway.ledger.admit({principal_id:'owner',run_id:'run-1'},
      {task_id:'child',tool_call_id:'camera',tool_name:'opaque',args:{}},
      receipt('waiting',{next:{waiting_on:'owner',needs_confirmation:'CAMERA_APP_INACTIVE'}}));
    await runtime.reconcileActivities();
    await until(()=>packets.at(-1)?.card.state==='waiting');
    assert.equal(packets.at(-1)!.card.summary,'等你确认。');
    assert.equal(packets.at(-1)!.card.completed_at,undefined);
    f.send('run-1',{event:'subagent.complete',subagent_id:'child',status:'completed',exit_reason:'completed'});
    f.send('run-1',{event:'run.completed'});
    await until(async()=>(await admission.readOnly('owner','session',processed))?.state==='completed');
    await runtime.reconcileActivities();
    await until(()=>packets.at(-1)?.card.state==='unknown');
    assert.ok(packets.at(-1)!.card.completed_at);
  }finally {stop();}
  assert.deepEqual(f.errors,[]);
});

test('an answered confirmation stops showing waiting while its action is still running',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  try {
    const accepted=await runtime.submit(f.raw('answer-before-result'),source,'session',true);await until(()=>f.streams.has('run-1'));
    f.send('run-1',{event:'subagent.start',subagent_id:'child',goal:'处理事情'});
    await until(()=>packets.at(-1)?.card.items.length===1);
    const id='a'.repeat(64),binding={principal_id:'owner',run_id:'run-1'};
    await runtime.capabilityGateway.ledger.admit(binding,{task_id:'child',tool_call_id:'call',tool_name:'opaque',args:{},phase:'waiting'},
      receipt('waiting',{next:{waiting_on:'owner',needs_confirmation:id}}));
    await runtime.reconcileActivities();await until(()=>packets.at(-1)?.card.state==='waiting');
    await f.seedDecision(id,accepted.processed_event.processed_event_id);
    await runtime.reconcileActivities();
    await until(()=>packets.at(-1)?.card.state==='running');
    assert.notEqual(packets.at(-1)?.card.summary,'等你确认。');
  }finally {stop();}
  assert.deepEqual(f.errors,[]);
});

test('a package prompt identifier in needs_confirmation keeps the card waiting and restart recovery completes',async t=>{
  // 11-09 RQ-309: ts-location waits on the owner with its own prompt identifier, which the receipt contract allows.
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[],logs:unknown[][]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  try {
    await first.runtime.submit(f.raw('package-prompt'),first.source,'session',true);await until(()=>f.streams.has('run-1'));
    f.send('run-1',{event:'subagent.start',subagent_id:'child',goal:'看位置'});
    await until(()=>packets.at(-1)?.card.items.length===1);
    await first.runtime.capabilityGateway.ledger.admit({principal_id:'owner',run_id:'run-1'},{task_id:'child',tool_call_id:'call',tool_name:'opaque',args:{},phase:'waiting'},
      receipt('waiting',{next:{waiting_on:'owner',needs_confirmation:'location_permission'}}));
    await first.runtime.reconcileActivities();await until(()=>packets.at(-1)?.card.state==='waiting');
  }finally {stop();}
  await first.runtime.close();
  t.mock.method(console,'info',(...args:unknown[])=>logs.push(args));
  const next=await f.make(),stopNext=await next.runtime.watchActivity(next.source,async()=>{},error=>f.errors.push(error));
  try {await until(()=>logs.some(args=>args[0]==='{"event":"ACTIVITY_REFERENCE_RECOVERY_COMPLETED"}'));}finally {stopNext();}
  assert.deepEqual(f.errors,[]);
});

test('restart reconciles a previously saved partial card with the completed child',async t=>{
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await first.runtime.submit(f.raw('old-partial'),first.source,'session',true);await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'subagent.start',subagent_id:'child',goal:'查看磁盘'});
  f.send('run-1',{event:'subagent.complete',subagent_id:'child',status:'completed',exit_reason:'completed'});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
  await first.runtime.reconcileActivities();stop();await first.runtime.exportLegacyActivities();await first.runtime.close();
  const key=digest(['owner','session',accepted.processed_event.processed_event_id]);
  const saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  for(const item of [saved.items[0],saved.packet.card.items[0]]){item.state='partial';item.failure_reason='子任务已结束，完成情况待核对';}
  saved.packet.card.state='partial';saved.packet.card.failure_reason='子任务已结束，完成情况待核对';
  await f.seedLegacyActivity(key,saved);
  const next=await f.make(),replay:ActivityUpdate[]=[];
  await next.runtime.reconcileActivities();await next.runtime.replayActivity(next.source,async packet=>{replay.push(packet);});
  assert.equal(replay.at(-1)?.card.state,'succeeded');assert.equal(replay.at(-1)?.card.failure_reason,undefined);
  assert.deepEqual(f.errors,[]);
});

for(const shape of ['decided-empty','decided-empty-no-admission','decided-work','decided-restart','completed-child','completed-child-bound','succeeded-receipt','unknown-receipt'] as const)
  test(`old ${shape} activity is reconciled after restart`,async t=>{
    const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
    const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
    const accepted=await first.runtime.submit(f.raw(`old-${shape}`),first.source,'session',true);
    const processed=accepted.processed_event.processed_event_id,key=digest(['owner','session',processed]);
    await until(()=>f.streams.has('run-1'));
    if(shape.startsWith('decided-'))f.send('run-1',{event:'tool.started'});
    else {
      f.send('run-1',{event:'subagent.start',subagent_id:'child',goal:'处理事情'});
      f.send('run-1',{event:'subagent.complete',subagent_id:'child',status:'completed'});
    }
    f.send('run-1',{event:'run.completed'});
    await until(async()=>(await first.admission.readOnly('owner','session',processed))?.state==='completed');
    await first.runtime.reconcileActivities();await first.runtime.exportLegacyActivities();
    await until(async()=>{try{return JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString()).final==='completed';}catch{return false;}});
    stop();await first.runtime.close();
    const saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
    if(shape.startsWith('decided-')||shape.startsWith('completed-child')){
      saved.packet.card.state=shape.startsWith('completed-child')||shape==='decided-empty-no-admission'?'waiting':'running';delete saved.packet.card.completed_at;
      if(shape==='decided-restart'){delete saved.final;delete saved.final_at_ms;}
    }else {
      saved.items[0].state='unknown';saved.packet.card.items[0].state='unknown';saved.packet.card.state='unknown';
      const run=f.runs.get('run-1')!;
      run.activity_events=(run.activity_events as Record<string,unknown>[]).filter(event=>event.event==='subagent.start');
    }
    await f.seedLegacyActivity(key,saved);
    if(shape==='completed-child-bound'){
      const admissionKey=digest({principal_id:'owner',session_id:'session',processed_event_id:processed});
      const raw=JSON.parse(Buffer.from(await f.storage.read('admissions',admissionKey)).toString());
      assert.equal(raw.state,'pending');assert.equal(raw.run_id,undefined);
      assert.ok(await f.storage.read('run-bindings',admissionKey));
    }
    const ledger=first.runtime.capabilityGateway.ledger,binding={principal_id:'owner',run_id:'run-1'};
    const call={task_id:shape.startsWith('decided-')?'approval':'child',tool_call_id:'call',tool_name:'opaque',args:{}};
    if(shape.startsWith('decided-')){
      const id='a'.repeat(64);
      await ledger.admit(binding,{...call,phase:'waiting'}, {...receipt('waiting',{next:{waiting_on:'owner',needs_confirmation:id}}),
        ...(shape==='decided-work'||shape==='decided-restart'?{work_items:[{id:'work',label:'处理事情',state:'waiting',effect_refs:[]}]}:{})});
      await f.seedDecision(id,processed);
    }else if(!shape.startsWith('completed-child'))await ledger.admit(binding,{...call,phase:'result'},receipt(shape==='succeeded-receipt'?'succeeded':'unknown'));
    t.mock.timers.enable({apis:['Date'],now:Date.now()+11*60_000});
    try {
      const next=await f.make(),replayed:ActivityUpdate[]=[],live:ActivityUpdate[]=[];
      if(shape==='completed-child-bound')assert.equal((await next.admission.readOnly('owner','session',processed))?.state,'completed');
      if(shape==='completed-child'||shape==='decided-empty-no-admission'){
        const read=next.admission.readOnly.bind(next.admission);
        t.mock.method(next.admission,'readOnly',(principal:string,session:string,id:string)=>id===processed?Promise.resolve(undefined):read(principal,session,id));
      }
      if(shape==='completed-child-bound')t.mock.method(next.admission,'getNativeBinding',async()=>undefined);
      const detach=await next.runtime.watchActivity(next.source,async packet=>{live.push(packet);},error=>f.errors.push(error));
      await next.runtime.reconcileActivities();await next.runtime.replayActivity(next.source,async packet=>{replayed.push(packet);});
      await next.runtime.exportLegacyActivities();
      const repaired=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString()).packet.card;
      assert.equal(repaired.state,shape==='decided-empty-no-admission'?'succeeded':shape.startsWith('decided-')||shape==='unknown-receipt'?'unknown':'succeeded');
      assert.ok(repaired.completed_at);assert.ok(Date.parse(repaired.completed_at)<=Date.now()-10*60_000);
      if(shape.startsWith('decided-')||shape.startsWith('completed-child')){
        await until(()=>live.at(-1)?.card.state===repaired.state);
        assert.equal(replayed.at(-1)?.card.state,repaired.state);
        assert.equal(replayed.at(-1)?.card.completed_at,repaired.completed_at);
      }else assert.deepEqual(replayed,[]);
      await new Promise(resolve=>setImmediate(resolve));const published=live.length;
      await next.runtime.reconcileActivities();await new Promise(resolve=>setImmediate(resolve));
      assert.equal(live.length,published);
      t.mock.timers.setTime(Date.now()+11*60_000);replayed.length=0;
      await next.runtime.replayActivity(next.source,async packet=>{replayed.push(packet);});assert.deepEqual(replayed,[]);
      detach();assert.deepEqual(f.errors,[]);
    }finally {t.mock.timers.reset();}
  });

test('restart keeps an unanswered confirmation waiting when its admission is missing',async t=>{
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await first.runtime.submit(f.raw('pending-no-admission'),first.source,'session',true);
  const processed=accepted.processed_event.processed_event_id,key=digest(['owner','session',processed]);
  await until(()=>f.streams.has('run-1'));f.send('run-1',{event:'tool.started'});f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',processed))?.state==='completed');
  await first.runtime.reconcileActivities();stop();await first.runtime.exportLegacyActivities();await first.runtime.close();
  const saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  saved.packet.card.state='waiting';delete saved.packet.card.completed_at;
  await f.seedLegacyActivity(key,saved);
  const id='b'.repeat(64),now=Date.now();
  await f.storage.publish('voice-confirmations',id,Buffer.from(canonical({schema:'paios.voice-confirmation.v1',confirmation_id:id,
    principal_id:'owner',session_id:'session',processed_event_id:processed,source_device_id:'phone',created_at_ms:now,
    expires_at_ms:now+3600000,kind:'capability_call',capability_call:{consent:{effect:'send'}}})));
  const next=await f.make(),read=next.admission.readOnly.bind(next.admission);
  await next.runtime.wireCapabilities({enabled:[],gateway:[]});
  t.mock.method(next.admission,'readOnly',(principal:string,session:string,event:string)=>event===processed?Promise.resolve(undefined):read(principal,session,event));
  await next.runtime.reconcileActivities();const replay:ActivityUpdate[]=[];
  await next.runtime.replayActivity(next.source,async packet=>{replay.push(packet);});
  assert.equal(replay.at(-1)?.card.state,'waiting');assert.equal(replay.at(-1)?.card.completed_at,undefined);
  assert.deepEqual(f.errors,[]);
});

for(const kind of ['confirmed','succeeded','unknown'] as const)
test(`a previously repaired ${kind} reaches devices only when a correction was missed`,async t=>{
  const f=await fixture(t),first=await f.make(),initial:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{initial.push(packet);},error=>f.errors.push(error));
  const accepted=await first.runtime.submit(f.raw('previously-repaired-confirmation'),first.source,'session',true);
  const processed=accepted.processed_event.processed_event_id,key=digest(['owner','session',processed]);
  await until(()=>f.streams.has('run-1'));f.send('run-1',{event:'tool.started'});await until(()=>initial.length>0);
  if(kind==='confirmed'){
    const id='a'.repeat(64),binding={principal_id:'owner',run_id:'run-1'};
    await first.runtime.capabilityGateway.ledger.admit(binding,{task_id:'approval',tool_call_id:'call',tool_name:'opaque',args:{},phase:'waiting'},
      receipt('waiting',{next:{waiting_on:'owner',needs_confirmation:id}}));
    await f.seedDecision(id,processed);
  }
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',processed))?.state==='completed');
  await first.runtime.reconcileActivities();stop();await first.runtime.exportLegacyActivities();await first.runtime.close();
  const saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString()),ended=Date.now()-2*60*60_000;
  saved.final='completed';saved.final_at_ms=ended;saved.items=[];
  const state=kind==='succeeded'?'succeeded':'unknown';
  Object.assign(saved.packet.card,{state,completed_at:new Date(ended).toISOString(),
    observed_at:new Date(ended+11*60_000).toISOString(),items:[]});
  delete saved.replay_at_ms;await f.seedLegacyActivity(key,saved);
  const next=await f.make(),live:ActivityUpdate[]=[];
  if(kind==='unknown'){
    await next.runtime.replayActivity(next.source,async packet=>{live.push(packet);});assert.deepEqual(live,[]);return;
  }
  const detach=await next.runtime.watchActivity(next.source,async packet=>{live.push(packet);},error=>f.errors.push(error));
  await until(()=>live.some(packet=>packet.card.state===state));
  assert.equal(live.at(-1)?.card.completed_at,new Date(ended).toISOString());detach();await next.runtime.close();
  const restarted=await f.make(),replayed:ActivityUpdate[]=[];
  await restarted.runtime.replayActivity(restarted.source,async packet=>{replayed.push(packet);});
  assert.equal(replayed.at(-1)?.card.state,state);
  t.mock.timers.enable({apis:['Date'],now:Date.now()+11*60_000});
  try {replayed.length=0;await restarted.runtime.replayActivity(restarted.source,async packet=>{replayed.push(packet);});assert.deepEqual(replayed,[]);}
  finally {t.mock.timers.reset();}
  assert.deepEqual(f.errors,[]);
});

async function fixture(t:test.TestContext,includeForeignPrincipal=false){
  const root=await mkdtemp(join(tmpdir(),'paios-activity-')),storage=new PosixStorage(root);
  const runs=new Map<string,Record<string,unknown>>(),streams=new Map<string,ReadableStreamDefaultController<Uint8Array>>();
  const sequences=new Map<string,number>();
  const children=new Map<string,{id:string;ended_at:number|null;end_reason:string|null}>();
  const streamGets:string[]=[],errors:unknown[]=[],instances:(PersonalAIOSRuntime|ReturnType<typeof createPersonalAIOSAssembly>)[]=[],archives:RawArchive[]=[];
  const native=new HermesClient('http://127.0.0.1:1','fixture-token-abcdefghijklmnop',1000000,1048576,undefined,async(input,init)=>{
    const path=new URL(String(input)).pathname;
    if(path.startsWith('/v1/paios/sessions/')&&path.endsWith('/state'))return Response.json({session:children.get(decodeURIComponent(path.split('/')[4]!))});
    if(path==='/api/sessions'||path.startsWith('/api/sessions/'))return Response.json({data:[]});
    if(path==='/v1/runs'){
      const body=JSON.parse(String(init?.body)),run={schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,
        profile_home:'/fixture',run_id:`run-${runs.size+1}`,session_id:body.session_id,conversation_session_id:body.session_id,
        status:'running'};runs.set(run.run_id,run);return Response.json(run,{status:202});
    }
    const runId=path.split('/')[3]!,run=runs.get(runId);assert.ok(run);
    if(path.endsWith('/events')){
      streamGets.push(runId);return new Response(new ReadableStream<Uint8Array>({start(controller){
        streams.set(runId,controller);controller.enqueue(new TextEncoder().encode(`data: ${canonical({event:'run.snapshot',run_id:runId,timestamp:Date.now()/1000,seq:sequences.get(runId)??0,run,activity_events:[]})}\n\n`));init?.signal?.addEventListener('abort',()=>{if(streams.delete(runId))controller.close();},{once:true});
      },cancel(){streams.delete(runId);}}),{headers:{'content-type':'text/event-stream'}});
    }
    return Response.json(run);
  });
  const device={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'formal',consent_ref:'consent',
    route_version:'r1',output_modes:['text'],token_sha256:sha256('fixture')};
  const sourceAuthority=Object.assign(new StaticFixtureDeviceAuthority([device,{...device,channel:'background_scheduled',token_sha256:sha256('scheduled-fixture')},
    ...(includeForeignPrincipal?[{...device,principal_id:'foreign',device_id:'foreign-phone',token_sha256:sha256('foreign-fixture')}]:[])]),
    {scheduled:async()=>sourceAuthority.authenticate('scheduled-fixture')});
  const make=async(automatic=false,archiveBudget=65536)=>{
    const archive=new RawArchive(storage,archiveBudget),admission=new RunAdmission(storage,native,policy),runtime=new PersonalAIOSRuntime({storage,admission,native,
      archive,output:new OutputAuthority(storage),sourceAuthority,skill:'fixed',max_read_bytes:65536,
      ...(automatic?{automatic_output:{onError:(error:unknown)=>errors.push(error)}}:{})});
    instances.push(runtime);archives.push(archive);return {runtime,admission,archive,source:await runtime.authenticate('fixture')};
  };
  scope(t).defer(()=>rm(root,{recursive:true,force:true}));scope(t).defer(async()=>{await Promise.all(instances.map(runtime=>runtime.close()));await Promise.all(archives.map(archive=>archive.close()));await storage.close();});
  const raw=(id:string,voice=false)=>({schema_version:EVENT_SCHEMA,event_id:id,device_id:device.device_id,device_type:device.device_type,
    captured_at:new Date().toISOString(),source:{channel:device.channel},media_type:voice?'app_event' as const:'text' as const,
    mime:voice?'application/json':'text/plain;charset=utf-8',representation:'uploaded_original' as const,
    payload:Buffer.from(voice?canonical({kind:'voice_turn',call_id:'call-test',turn:1,speaker:'owner',user:'帮我检查资料',assistant:'',phase:'handoff'}):'帮我检查资料')});
  const send=(runId:string,event:Record<string,unknown>)=>{
    const run=runs.get(runId)!;
    if(String(event.event).startsWith('subagent.'))((run.activity_events??=[]) as Record<string,unknown>[]).push({run_id:runId,timestamp:Date.now()/1000,...event});
    if(event.event==='run.completed'){run.status='completed';run.updated_at=Number(event.timestamp??Date.now()/1000);}
    const seq=(sequences.get(runId)??0)+1;sequences.set(runId,seq);
    streams.get(runId)!.enqueue(new TextEncoder().encode(`data: ${canonical({run_id:runId,timestamp:Date.now()/1000,seq,tool_call_id:'tool-fixture',...event,
      ...(event.event==='run.completed'?{event:'run.updated',run}: {})})}\n\n`));
  };
  // These fixtures model an installation before the journal existed, after the first runtime has closed.
  const seedLegacyActivity=async(key:string,saved:unknown)=>{
    await storage.replace('activity-cards',key,Buffer.from(canonical(saved)));
    await rm(join(root,'activity-journal'),{recursive:true,force:true});
  };
  const seedDecision=async(id:string,processed:string)=>{
    const now=Date.now();
    await storage.publish('voice-confirmations',id,Buffer.from(canonical({schema:'paios.voice-confirmation.v1',confirmation_id:id,
      principal_id:'owner',session_id:'session',processed_event_id:processed,source_device_id:'phone',native_run_id:'run-1',
      created_at_ms:now,expires_at_ms:now+3600000})));
    await storage.publish('voice-confirmation-decisions',id,Buffer.from(canonical({schema:'paios.voice-confirmation-decision.v1',
      confirmation_id:id,device_id:'phone',choice:'once',confirmed_at:new Date(now).toISOString()})));
  };
  return {storage,native,device,sourceAuthority,runs,streams,streamGets,errors,children,instances,make,raw,send,seedLegacyActivity,seedDecision};
}

for(const path of ['replay','delivery'] as const)test(`a failed local activity load recovers through ${path}`,async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),list=f.storage.list.bind(f.storage);let loads=0;
  t.mock.method(f.storage,'list',async(...args:Parameters<typeof list>)=>{
    if(args[0]==='activity-cards'&&++loads===1)throw Error('ACTIVITY_READ_FAILED');return list(...args);
  });
  const load=()=>path==='replay'?runtime.replayActivity(source,async()=>{}):runtime.initializeActivities();
  await assert.rejects(load(),/ACTIVITY_READ_FAILED/);
  await load();await runtime.replayActivity(source,async()=>{});
  assert.equal(loads,2);
});

for(const path of ['stream','snapshot','blocked'] as const)test(`activity observer ${path} cannot block the terminal receipt or the next owner message`,async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(true),release=Promise.withResolvers<void>();
  const first=await runtime.submit(f.raw('observer-first'),source,'session',true),processed=first.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));
  await runtime.tool('paios_open_reply',{context:{run_id:'run-1',session_id:'session',tool_call_id:'open'},args:{reply_mode:'text'}});
  const internal=(runtime as unknown as {activityLifecycle:{activityFor:(entry:unknown)=>Promise<never>}}).activityLifecycle;let observations=0;
  t.mock.method(internal,'activityFor',async()=>{observations++;if(path==='blocked')await release.promise;throw Error('ACTIVITY_OBSERVER_FAILED');});
  await runtime.submit(f.raw('observer-next'),source,'session',true);
  f.runs.get('run-1')!.output='已完成核验';
  if(path==='snapshot'){
    f.runs.get('run-1')!.activity_events=[];f.runs.get('run-1')!.status='completed';
    f.streams.get('run-1')!.close();f.streams.delete('run-1');
  }else {f.send('run-1',{event:'tool.started'});f.send('run-1',{event:'run.completed'});}
  try {
    await until(async()=>(await admission.readOnly('owner','session',processed))?.state==='completed'&&f.streams.has('run-2'));
    await until(async()=>!(await f.storage.list('admission-inputs')).includes(digest({principal_id:'owner',session_id:'session',processed_event_id:processed})));
    assert.ok((await f.storage.list('output-journal')).length>0,'finalizeTerminal sealed the reply');
    assert.ok(observations>0);
  }finally {release.resolve();}
  await until(()=>f.errors.some(error=>String(error).includes('ACTIVITY_OBSERVER_FAILED')));
});

test('the activity owner retries failed observation from the native journal after the run has released its queue',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(true),list=f.storage.list.bind(f.storage);let failing=true;
  t.mock.method(f.storage,'list',async(...args:Parameters<typeof list>)=>{
    if(args[0]==='activity-cards'&&failing)throw Error('ACTIVITY_READ_FAILED');return list(...args);
  });
  await runtime.submit(f.raw('recover-observer'),source,'session',true);await until(()=>f.streams.has('run-1'));
  await runtime.tool('paios_open_reply',{context:{run_id:'run-1',session_id:'session',tool_call_id:'open'},args:{reply_mode:'text'}});
  await runtime.submit(f.raw('after-observer'),source,'session',true);
  f.send('run-1',{event:'subagent.start',subagent_id:'child',goal:'核验资料'});
  f.send('run-1',{event:'subagent.complete',subagent_id:'child',status:'failed'});
  f.runs.get('run-1')!.output='核验未完成';f.send('run-1',{event:'run.completed'});
  await until(()=>f.streams.has('run-2')&&f.errors.some(error=>String(error).includes('ACTIVITY_READ_FAILED')));
  failing=false;await runtime.reconcileActivities();const packets:ActivityUpdate[]=[];
  await runtime.replayActivity(source,async packet=>{packets.push(packet);});
  assert.equal(packets.length,1);assert.equal(packets[0]!.card.state,'failed');assert.equal(packets[0]!.card.items[0]!.state,'failed');
});

for(const voice of [false,true])test(`owner ${voice?'voice':'text'} admission owns one SSE stream, activity survives reconnect and runtime restart`,async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make();const packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=voice?await runtime.submitCallTurn(f.raw('owner-input',true),source,'session'):
    await runtime.submit(f.raw('owner-input'),source,'session',true);
  const processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));assert.deepEqual(f.streamGets,['run-1']);
  f.send('run-1',{event:'message.interim',text:'正在检查资料'});f.send('run-1',{event:'tool.started',name:'private_tool',public_intent:'正在检查资料'});
  await until(()=>packets.length>0);
  assert.equal(packets.at(-1)!.processed_event_id,processed);assert.equal(packets.at(-1)!.card.summary,'正在检查资料');
  assert.deepEqual(f.streamGets,['run-1'],'activity shares the admission SSE');
  stop();const reconnect:ActivityUpdate[]=[];
  const disconnect=await runtime.watchActivity(source,async packet=>{reconnect.push(packet);},error=>f.errors.push(error));
  await until(()=>reconnect.length>0);assert.deepEqual(reconnect.at(-1),packets.at(-1));
  f.send('run-1',{event:'tool.completed'});f.send('run-1',{event:'run.completed'});f.runs.get('run-1')!.status='completed';
  await until(()=>reconnect.at(-1)?.card.state==='succeeded');disconnect();
  const terminal=reconnect.at(-1)!;assert.equal((await admission.readOnly('owner','session',processed))?.state,'completed');
  await runtime.exportLegacyActivities();assert.equal((await f.storage.list('activity-cards')).length,1);await runtime.close();
  const restarted=await f.make(),replayed:ActivityUpdate[]=[];
  const close=await restarted.runtime.watchActivity(restarted.source,async packet=>{replayed.push(packet);},error=>f.errors.push(error));
  await until(()=>replayed.length>0);assert.deepEqual(replayed,[terminal]);assert.deepEqual(f.streamGets,['run-1']);
  close();assert.deepEqual(f.errors,[]);
});

test('phone stop attempts persist on the work record and restart checks status without another cancel',async t=>{
  const f=await fixture(t),first=await f.make(),calls:string[]=[];let jobId='';
  t.mock.method(f.native,'cancel',async(runId:string)=>{const run=f.runs.get(runId)!;run.status='cancelled';return {...run};});
  t.mock.method(f.native,'capability',async(operation:string,body:any)=>{
    if(operation==='package-list')return {tools:[],managed_packages:[]};
    if(operation==='finalize')return {released:true};
    assert.equal(operation,'execute');calls.push(body.tool_name);
    return to_mcp_result(body.tool_name.endsWith('__phone_cancel')?
      receipt('running',{job:{id:jobId,revision:1},status:{reason_code:'stopping'}}):
      receipt('cancelled',{job:{id:jobId,revision:2},status:{reason_code:'cancelled_by_user',ended_at:new Date().toISOString()}}));
  });
  await first.runtime.wireCapabilities({enabled:['phone'],gateway:['phone']});
  const accepted=await first.runtime.submit(f.raw('stop-phone'),first.source,'session',true);
  await until(()=>f.streams.has('run-1'));
  const job=await first.runtime.phoneTaskContext({run_id:'run-1',session_id:'session',tool_call_id:'stop-phone'},null);jobId=job.job_id;
  await first.runtime.capabilityGateway.ledger.observe({principal_id:'owner',run_id:'run-1'},`admitted-job:${jobId}`,true);
  await first.runtime.cancelRun(first.source,'session',accepted.processed_event.processed_event_id);
  assert.deepEqual(calls,['mcp__phone__phone_cancel']);
  const attempted=(await first.runtime.workRecords()).get('owner',jobId)!.stop_attempted_at;
  assert.ok(attempted);assert.equal(new Date(attempted).toISOString(),attempted);
  assert.deepEqual(await f.storage.list('run-phone-stop-attempts'),[]);
  await first.runtime.close();
  const next=await f.make();await next.runtime.wireCapabilities({enabled:['phone'],gateway:['phone']});await next.admission.recover();
  assert.equal((await next.runtime.workRecords()).get('owner',jobId)!.stop_attempted_at,attempted);
  await next.runtime.cancelRun(next.source,'session',accepted.processed_event.processed_event_id);
  assert.deepEqual(calls,['mcp__phone__phone_cancel','mcp__phone__phone_status']);
  assert.equal((await next.runtime.workRecords()).get('owner',jobId)!.stop_attempted_at,attempted);
});

test('phone task origin binds only its owner input; real errand completion owns activity beyond run final',async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await runtime.submit(f.raw('phone-request'),source,'session',true),processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));f.send('run-1',{event:'tool.started'});await until(()=>packets.length>0);
  const binding=await runtime.phoneTaskContext({run_id:'run-1',session_id:'session',tool_call_id:'phone-call'});
  assert.equal(binding.origin_processed_event_id,processed);
  assert.deepEqual((await runtime.workRecords()).get('owner',binding.job_id),{...binding,kind:'phone'});
  assert.deepEqual(await f.storage.list('errand-origins'),[]);
  const job={job_id:binding.job_id,title:'打开云手机',app:'phone',state:'running' as const,started_at:new Date().toISOString(),step:1,max_steps:10};
  const jobs=[job];for(let n=1;n<9;n++){
    const extra=await runtime.phoneTaskContext({run_id:'run-1',session_id:'session',tool_call_id:`phone-call-${n}`});
    jobs.push({...job,job_id:extra.job_id,title:`处理第 ${n+1} 件事`});
  }
  const refreshGate=Promise.withResolvers<void>();let refreshed=0;
  runtime.setErrandRefresh(async()=>{
    refreshed++;await refreshGate.promise;await runtime.errandProgress('owner',[{...job,job_id:'unbound-job',title:'不可显示的无来源任务'},...jobs],error=>f.errors.push(error));
  });
  f.send('run-1',{event:'tool.completed'});f.send('run-1',{event:'run.completed'});f.runs.get('run-1')!.status='completed';
  try {
    await until(async()=>(await admission.readOnly('owner','session',processed))?.state==='completed');
    await until(()=>refreshed>=2);
    assert.ok(packets.every(packet=>packet.card.state==='running'),'state and event observers both await pending errands');
  }finally {refreshGate.resolve();}
  await until(()=>packets.at(-1)?.card.counts.total===9);assert.equal(packets.at(-1)!.card.state,'running');
  assert.equal(packets.at(-1)!.card.items.length,8);assert.equal(packets.at(-1)!.card.omitted_items,1);
  assert.ok(refreshed>0);assert.ok(packets.every(packet=>packet.card.state==='running'),'terminal sweep loads pending errand before card settlement');
  assert.equal(packets.at(-1)!.card.items[0]!.summary,'打开云手机');
  for(const pending of jobs)await runtime.deliverErrand({principal_id:'owner',job_id:pending.job_id,task:'private raw task',answer:'private raw result',
    success:true,finished_at:new Date().toISOString(),terminal_reason:'completed',capability_receipt:receipt('succeeded',{status:{ended_at:new Date().toISOString()}})},error=>f.errors.push(error));
  await until(()=>packets.at(-1)?.card.state==='succeeded');assert.equal(packets.at(-1)!.card.counts.succeeded,9);
  assert.ok(!canonical(packets).includes('private raw'));stop();assert.deepEqual(f.errors,[]);
});

test('terminal activity reconciles while errand publication is pending',async t=>{
  const f=await fixture(t);t.mock.method(console,'error',(error:unknown)=>f.errors.push(error));
  const {runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[],states:string[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  scope(t).defer(stop);
  const accepted=await runtime.submitCallTurn(f.raw('pending-call-progress',true),source,'session'),processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));f.send('run-1',{event:'tool.started'});await until(()=>packets.length>0);
  const binding=await runtime.phoneTaskContext({run_id:'run-1',session_id:'session',tool_call_id:'phone-pending'});
  const dir=await mkdtemp(join(tmpdir(),'call-errand-publication-'));scope(t).defer(()=>rm(dir,{recursive:true,force:true}));
  let pending=false;
  const unavailable=Error('ERRAND_PUBLICATION_UNAVAILABLE');
  const spool=createErrandSpool(dir,error=>f.errors.push(error),{progress:async(principal,jobs)=>{
    if(pending)throw unavailable;await runtime.errandProgress(principal,jobs,error=>f.errors.push(error));
  }});scope(t).defer(()=>spool.close());runtime.setErrandRefresh(spool.refresh);
  const marker=join(dir,`${binding.job_id}.running.json`);
  await writeFile(marker,canonical({...binding,title:'检查资料',app:'phone',state:'running',started_at:new Date().toISOString(),step:1,max_steps:2}));
  await spool.refresh();
  await runtime.deliverErrand({...binding,task:'检查资料',answer:'已核验',success:true,finished_at:new Date().toISOString(),capability_receipt:receipt('succeeded',{status:{ended_at:new Date().toISOString()}})},error=>f.errors.push(error));
  await rm(marker);pending=true;await assert.rejects(spool.refresh(),/ERRAND_PROGRESS_PUBLICATION_PENDING/);
  const unsubscribe=await runtime.subscribeResult(source,'session',processed,async()=>{},error=>f.errors.push(error),{
    on_admission:async value=>{states.push(value.admission.state);}});scope(t).defer(unsubscribe);
  const internal=(runtime as unknown as {activityLifecycle:{activityFor:(entry:AdmissionEntry)=>Promise<unknown>}}).activityLifecycle;
  const activityFor=internal.activityFor.bind(internal),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  scope(t).defer(()=>release.resolve());
  t.mock.method(internal,'activityFor',async(entry:AdmissionEntry)=>{
    if(entry.record.run_id==='run-1'&&entry.record.state==='running'){entered.resolve();await release.promise;}
    return activityFor(entry);
  });
  // Hold the ordered event observer while terminal state is delivered.
  f.send('run-1',{event:'tool.progress',progress:1,total:2});await entered.promise;
  f.send('run-1',{event:'run.completed'});
  try {
    await until(()=>f.errors.some(error=>String(error).includes('ERRAND_PROGRESS_PUBLICATION_PENDING')));
    await until(()=>states.includes('completed'));
    assert.ok(packets.every(packet=>packet.card.state==='running'));
    const replayed:ActivityUpdate[]=[];
    await assert.rejects(runtime.replayActivity(source,async packet=>{replayed.push(packet);}),/ERRAND_PROGRESS_PUBLICATION_PENDING/);
    assert.equal(replayed.find(packet=>packet.processed_event_id===processed)?.card.state,'running');
    const reconnect:ActivityUpdate[]=[],reconnectErrors:unknown[]=[];
    const disconnect=await runtime.watchActivity(source,async packet=>{reconnect.push(packet);},error=>reconnectErrors.push(error));scope(t).defer(disconnect);
    await until(()=>reconnectErrors.length>0&&reconnect.some(packet=>packet.processed_event_id===processed));
    assert.ok(reconnectErrors.every(error=>String(error).includes('ERRAND_PROGRESS_PUBLICATION_PENDING')));
    release.resolve();await admission.drainEvents('run-1');
    pending=false;await runtime.reconcileActivities();
    await until(()=>packets.some(packet=>packet.processed_event_id===processed&&packet.card.state==='succeeded'));
    assert.ok(f.errors.every(error=>error===unavailable||String(error).includes('ERRAND_PROGRESS_PUBLICATION_PENDING')));
  }finally {release.resolve();}
});

test('replay within the watcher coalescing window returns the latest durable revision',async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  await runtime.submit(f.raw('coalesced'),source,'session',true);await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'tool.started'});await until(()=>packets.length===1);const saved=packets[0]!;
  t.mock.timers.enable({apis:['setTimeout']});
  f.send('run-1',{event:'tool.started',public_intent:'正在整理最新结果'});f.streams.get('run-1')!.close();
  // Replay follows persistence; watcher scheduling does not determine the durable version.
  await admission.drainEvents('run-1');
  const replayed:ActivityUpdate[]=[];await runtime.replayActivity(source,async packet=>{replayed.push(packet);});
  assert.equal(replayed.length,1);assert.equal(replayed[0]!.card.summary,'正在整理最新结果');
  assert.ok(replayed[0]!.card.revision>saved.card.revision);
  t.mock.timers.tick(500);t.mock.timers.reset();await until(()=>packets.at(-1)?.card.summary==='正在整理最新结果');
  assert.ok(packets.every((packet,n)=>n===0||packet.card.revision>packets[n-1]!.card.revision));
  assert.equal(packets.at(-1)!.card.summary,'正在整理最新结果');assert.ok(packets.at(-1)!.card.revision>saved.card.revision);stop();
});

test('cards that ended over ten minutes ago are neither replayed nor reloaded; a run without tools keeps nothing',async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  await runtime.submit(f.raw('with-tool'),source,'session',true);await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'tool.started'});f.send('run-1',{event:'run.completed'});f.runs.get('run-1')!.status='completed';
  await until(()=>packets.at(-1)?.card.state==='succeeded');
  const plain=await runtime.submit(f.raw('no-tool'),source,'session',true);await until(()=>f.streams.has('run-2'));
  f.send('run-2',{event:'run.completed'});f.runs.get('run-2')!.status='completed';
  await until(async()=>(await admission.readOnly('owner','session',plain.processed_event.processed_event_id))?.state==='completed');
  await admission.drainEvents('run-2');
  assert.ok(packets.every(packet=>packet.processed_event_id!==plain.processed_event.processed_event_id),'a run without tools creates no client card');
  const recent:ActivityUpdate[]=[];await runtime.replayActivity(source,async packet=>{recent.push(packet);});
  assert.deepEqual(recent,[packets.at(-1)]);stop();
  t.mock.timers.enable({apis:['Date'],now:Date.now()+11*60_000});
  const late:ActivityUpdate[]=[];await runtime.replayActivity(source,async packet=>{late.push(packet);});assert.deepEqual(late,[]);
  await runtime.close();const next=await f.make(),reloaded:ActivityUpdate[]=[];
  await next.runtime.replayActivity(next.source,async packet=>{reloaded.push(packet);});assert.deepEqual(reloaded,[]);
  t.mock.timers.reset();assert.deepEqual(f.errors,[]);
});

test('restart reconciles a running card with the already durable admission terminal',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  await runtime.submit(f.raw('terminal-checkpoint'),source,'session',true);await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'tool.started'});await until(()=>packets.length>0);
  await runtime.exportLegacyActivities();
  const key=(await f.storage.list('activity-cards'))[0]!,checkpoint=await f.storage.read('activity-cards',key),revision=packets[0]!.card.revision;
  f.send('run-1',{event:'run.completed'});f.runs.get('run-1')!.status='completed';
  await until(()=>packets.at(-1)?.card.state==='succeeded');stop();await runtime.close();
  const completedAt=packets.at(-1)!.card.completed_at;
  // Crash checkpoint: the admission is terminal, but its durable card is still running.
  await f.storage.replace('activity-cards',key,checkpoint);
  const next=await f.make(),replayed:ActivityUpdate[]=[];
  const detach=await next.runtime.watchActivity(next.source,async packet=>{replayed.push(packet);},error=>f.errors.push(error));
  await until(()=>replayed.at(-1)?.card.state==='succeeded');assert.ok(replayed.at(-1)!.card.revision>revision);
  assert.equal(replayed.at(-1)!.card.completed_at,completedAt);
  assert.deepEqual(f.streamGets,['run-1']);detach();assert.deepEqual(f.errors,[]);
});

test('a completed action keeps its authoritative receipt when activity reference persistence fails',async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),logged:unknown[][]=[];
  t.mock.method(console,'error',(...args:unknown[])=>{logged.push(args);});
  await runtime.wireCapabilities({enabled:['phone'],gateway:['phone']});
  const accepted=await runtime.submit(f.raw('completed-action-receipt'),source,'session',true);
  await until(()=>f.streams.has('run-1'));
  const job=await runtime.phoneTaskContext({run_id:'run-1',session_id:'session',tool_call_id:'completed-call'});
  await admission.observeHook({hook:'pre_llm_call',payload:{session_id:'session',task_id:'task',turn_id:'turn',
    input_sha256:sha256((await nativeRunInput(accepted.processed_event,f.storage)).input)}});
  const append=t.mock.method(ActivityJournal.prototype,'appendReference',async()=>{throw new ContractError('SYNTHETIC_ACTIVITY_REFERENCE_FAILURE',503);});
  const completed=receipt('succeeded',{job:{id:job.job_id,revision:1}});
  const result=await runtime.capabilityCall('receipt',{tool_name:'mcp__phone__phone_status',args:{job_id:job.job_id},
    task_id:'task',tool_call_id:'completed-call',turn_id:'turn',api_request_id:'completed-action-attempt',session_id:'session',
    duration_ms:1,status:'success',error_type:null,error_message:null,result:{structuredContent:completed}});
  assert.deepEqual(result,{model_view:null});
  const rows=await runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:'run-1'});
  assert.equal(rows.find(row=>row.tool_call_id==='completed-call')!.receipt.status.state,'succeeded');
  await until(()=>logged.some(row=>row.includes('SYNTHETIC_ACTIVITY_REFERENCE_FAILURE')));
  append.mock.restore();await runtime.reconcileActivities();
  assert.equal((await runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:'run-1'})).length,rows.length);
  assert.deepEqual(f.errors,[]);
});

test('shutdown retains an in-flight receipt reference for activity replay',async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  await runtime.submit(f.raw('receipt-before-shutdown'),source,'session',true);await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'tool.started'});await until(()=>packets.length>0);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),read=admission.readOnly.bind(admission);
  t.mock.method(admission,'readOnly',async(...args:Parameters<typeof read>)=>{entered.resolve();await release.promise;return read(...args);});
  await runtime.capabilityGateway.ledger.admit({principal_id:'owner',run_id:'run-1'},
    {task_id:'child',tool_call_id:'call',tool_name:'opaque',args:{},phase:'result'},receipt('succeeded'));
  await entered.promise;stop();const closing=runtime.close();
  await new Promise(resolve=>setImmediate(resolve));release.resolve();await closing;
  const journal=new ActivityJournal({directory:join(f.storage.root,'activity-journal'),storage:f.storage});
  try {await journal.initialize();assert.ok(journal.events('owner').some(event=>event.kind==='receipt_ref'));}finally {journal.close();}
  assert.deepEqual(f.errors,[]);
});

test('a failed activity save is reported and the next terminal snapshot resumes durable publication',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),packets:ActivityUpdate[]=[],logged:unknown[][]=[];
  t.mock.method(console,'error',(...args:unknown[])=>{logged.push(args);});
  const append=ActivityJournal.prototype.appendActivity;let fail=true;
  t.mock.method(ActivityJournal.prototype,'appendActivity',async function(this:ActivityJournal,input:Parameters<typeof append>[0]){
    if(input.payload.action==='event'&&(input.payload.args[0] as {event:string}).event==='tool.started'&&fail){
      fail=false;throw new Error('SYNTHETIC_ACTIVITY_SAVE_FAILURE');}
    return append.call(this,input);
  });
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  await runtime.submit(f.raw('save-failure'),source,'session',true);await until(()=>f.streams.has('run-1'));
  const started={event:'tool.started',run_id:'run-1',timestamp:Date.now()/1000,tool_call_id:'tool-fixture'};
  ((f.runs.get('run-1')!.activity_events??=[]) as Record<string,unknown>[]).push(started);
  f.send('run-1',started);await until(()=>logged.length>0);
  assert.equal(packets.length,0);assert.deepEqual(await f.storage.list('activity-cards'),[]);
  assert.match(logged[0]!.map(String).join(' '),/SYNTHETIC_ACTIVITY_SAVE_FAILURE/);
  f.send('run-1',{event:'tool.completed'});f.send('run-1',{event:'run.completed'});f.runs.get('run-1')!.status='completed';
  await until(()=>packets.at(-1)?.card.state==='succeeded');await runtime.exportLegacyActivities();assert.equal((await f.storage.list('activity-cards')).length,1);
  const replayed:ActivityUpdate[]=[];await runtime.replayActivity(source,async packet=>{replayed.push(packet);});
  assert.deepEqual(replayed,[packets.at(-1)]);assert.equal(logged.length,1);stop();assert.deepEqual(f.errors,[]);
});

test('delegated heartbeat persists and replays without poisoning activity publication',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),packets:ActivityUpdate[]=[],logged:unknown[][]=[];
  t.mock.method(console,'error',(...args:unknown[])=>{logged.push(args);});
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  await runtime.submit(f.raw('delegated-heartbeat'),source,'session',true);await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'tool.started'});await until(()=>packets.length>0);
  const at=Date.now();
  f.send('run-1',{event:'subagent.start',timestamp:at/1000,subagent_id:'child-test',goal:'检查测试资料'});
  f.send('run-1',{event:'subagent.progress',timestamp:(at+1)/1000,subagent_id:'child-test',tool_call_id:'child-tool',progress:1,total:4});
  f.send('run-1',{event:'subagent.progress',timestamp:(at+2)/1000,subagent_id:'child-test',tool_count:1});
  try {
    await until(()=>logged.length>0||packets.at(-1)?.card.last_progress_at===new Date(at+2).toISOString());
    const replayed:ActivityUpdate[]=[];await runtime.replayActivity(source,async packet=>{replayed.push(packet);});
    assert.equal(replayed[0]!.card.items.length,1);
    assert.equal(Object.hasOwn(replayed[0]!.card.items[0]!,'progress'),false);
    await runtime.exportLegacyActivities();
    const key=(await f.storage.list('activity-cards'))[0]!;
    const saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
    assert.deepEqual(saved.packet,legacyPacket(replayed[0]!));assert.deepEqual(saved.items,saved.packet.card.items);
    assert.deepEqual(logged,[]);assert.deepEqual(f.errors,[]);
  }finally {
    f.send('run-1',{event:'subagent.complete',subagent_id:'child-test',status:'completed',exit_reason:'completed',outcome:'succeeded',outcome_reason:''});
    f.send('run-1',{event:'run.completed'});
    await until(()=>packets.at(-1)?.card.state==='succeeded');stop();
  }
  await runtime.close();const next=await f.make(),replayed:ActivityUpdate[]=[];
  await next.runtime.replayActivity(next.source,async packet=>{replayed.push(packet);});assert.deepEqual(replayed,[packets.at(-1)]);
});

for(const kind of ['errand_result','errand_delivery_failed'] as const)test(`failed task → ${kind} self-check persists, publishes and replays`,async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[],logged:unknown[][]=[];
  t.mock.method(console,'error',(...args:unknown[])=>{logged.push(args);});
  let stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await runtime.submit(f.raw('failed-task'),source,'session',true),origin=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));f.send('run-1',{event:'tool.started'});await until(()=>packets.length>0);
  const binding=await runtime.phoneTaskContext({run_id:'run-1',session_id:'session',tool_call_id:'failed-phone-call'});
  await runtime.errandProgress('owner',[{job_id:binding.job_id,title:'查询测试资料',app:'fixture',state:'running',
    started_at:new Date().toISOString(),step:1,max_steps:4}],error=>f.errors.push(error));
  f.send('run-1',{event:'tool.completed'});f.send('run-1',{event:'run.completed'});
  await until(async()=>(await admission.readOnly('owner','session',origin))?.state==='completed');
  const failure:ErrandResult={principal_id:'owner',job_id:binding.job_id,origin_processed_event_id:origin,
    title:'查询测试资料',task:'查询测试资料',app:'fixture',tier:'fast',success:false,answer:'synthetic timeout',
    finished_at:new Date().toISOString(),terminal_reason:'timed_out',retryable:false,
    evidence_ref:{tool:'phone_status',job_id:binding.job_id},capability_receipt:receipt('failed',{status:{reason_code:'failed',ended_at:new Date().toISOString()}})};
  // The receipt has a title but no progress timestamp, exactly like the terminal executor wire shape.
  await runtime.deliverErrand(failure,error=>f.errors.push(error));
  await until(()=>packets.at(-1)?.card.state==='failed');const original=packets.at(-1)!;
  const raw=f.raw(`failure-${kind}`),app=kind==='errand_result'?{kind,...failure}:{kind,principal_id:'owner',
    job_id:binding.job_id,origin_processed_event_id:origin,title:failure.title!,task:failure.task,
    terminal_reason:'failed',evidence_ref:failure.evidence_ref!,status:'failed',error_code:'ERRAND_REPORT_NOT_DELIVERED'};
  const check=await runtime.submitErrand({...raw,media_type:'app_event',mime:'application/json',payload:Buffer.from(canonical(app))},source,'session');
  const processed=check.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-2'));
  f.send('run-2',{event:'tool.started',public_intent:''});f.send('run-2',{event:'tool.completed'});
  const progressAt=Date.now()+1;
  f.send('run-2',{event:'subagent.start',timestamp:(progressAt-1)/1000,subagent_id:'self-check',goal:'自检：查询测试资料'});
  f.send('run-2',{event:'subagent.progress',timestamp:progressAt/1000,subagent_id:'self-check',tool_count:5});
  try {
    await until(()=>packets.some(packet=>packet.processed_event_id===processed&&packet.card.last_progress_at===new Date(progressAt).toISOString()));
    let saved:ActivitySaved|undefined;
    await until(async()=>{
      await runtime.exportLegacyActivities();
      const current=JSON.parse(Buffer.from(await f.storage.read('activity-cards',digest(['owner','session',processed]))).toString()) as ActivitySaved;
      saved=current;return current.packet.card.last_progress_at===new Date(progressAt).toISOString()&&
        packets.findLast(packet=>packet.processed_event_id===processed)?.card.revision===current.packet.card.revision;
    });
    assert.ok(saved);
    const running=packets.findLast(packet=>packet.processed_event_id===processed)!;
    assert.equal(running.card.items[0]!.summary,'自检：查询测试资料');
    assert.equal(Object.hasOwn(running.card.items[0]!,'progress'),false);
    assert.deepEqual(JSON.parse(canonical(saved)).packet,legacyPacket(running));assert.deepEqual(saved.items,running.card.items);
    stop();const reconnect:ActivityUpdate[]=[];
    stop=await runtime.watchActivity(source,async packet=>{reconnect.push(packet);},error=>f.errors.push(error));
    await until(()=>reconnect.some(packet=>packet.processed_event_id===processed));
    assert.deepEqual(reconnect.find(packet=>packet.processed_event_id===processed),running);
    f.send('run-2',{event:'subagent.complete',subagent_id:'self-check',status:'completed',exit_reason:'completed',
      outcome:'partial',outcome_reason:'故障原因已查明，原任务尚未完成'});f.send('run-2',{event:'run.completed'});
    await until(()=>reconnect.some(packet=>packet.processed_event_id===processed&&packet.card.state==='partial'));
    const terminal=reconnect.findLast(packet=>packet.processed_event_id===processed)!;
    assert.equal(terminal.card.counts.partial,1);assert.equal(terminal.card.failure_reason,'故障原因已查明，原任务尚未完成');
    stop();await runtime.close();const next=await f.make(),replayed:ActivityUpdate[]=[];
    await next.runtime.replayActivity(next.source,async packet=>{replayed.push(packet);});
    assert.deepEqual(replayed.find(packet=>packet.processed_event_id===processed),terminal);
    assert.deepEqual(replayed.find(packet=>packet.processed_event_id===origin),original);
    assert.equal(replayed.length,2);assert.deepEqual(logged,[]);assert.deepEqual(f.errors,[]);
  }finally {stop();}
});

test('an errand observation without a verified owner origin cannot publish an activity card',async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const raw=f.raw('unbound-result');
  await runtime.submitErrand({...raw,media_type:'app_event',mime:'application/json',payload:Buffer.from(canonical({
    kind:'errand_result',principal_id:'owner',job_id:'unbound-job',title:'测试资料',task:'测试资料',success:false,
    answer:'synthetic timeout',finished_at:new Date().toISOString(),terminal_reason:'timed_out'}))},source,'session');
  await until(()=>f.streams.has('run-1'));
  const entry=admission.find('run-1')!;
  assert.equal(runScope(entry.d),'owner');assert.deepEqual(await ownerActionGrant(entry.d),[]);
  const confirmation='a'.repeat(64);await f.seedDecision(confirmation,entry.record.processed_event_id);
  await runtime.capabilityGateway.ledger.admit({principal_id:'owner',run_id:'run-1'},
    {task_id:'unbound',tool_call_id:'unbound-receipt',tool_name:'opaque',args:{}},
    {...receipt('waiting',{next:{waiting_on:'owner',needs_confirmation:confirmation}}),
      work_items:[{id:'unbound-work',label:'检查资料',state:'waiting',effect_refs:[]}]});
  f.send('run-1',{event:'tool.started'});f.send('run-1',{event:'subagent.start',subagent_id:'unbound',goal:'自检：测试资料'});
  f.send('run-1',{event:'run.completed'});await admission.drainEvents('run-1');
  await runtime.replayActivity(source,async packet=>{packets.push(packet);});
  assert.equal(packets.length,0);assert.deepEqual(await f.storage.list('activity-cards'),[]);assert.deepEqual(f.errors,[]);
  await runtime.close();const next=await f.make();
  await next.runtime.replayActivity(next.source,async packet=>{packets.push(packet);});await next.runtime.reconcileActivities();
  await next.runtime.replayActivity(next.source,async packet=>{packets.push(packet);});
  assert.deepEqual(packets,[]);assert.deepEqual(await f.storage.list('activity-cards'),[]);
  assert.equal((await next.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:'run-1'})).length,1);
});

test('a fast errand result is projected without exposing raw task or answer text',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  await runtime.submit(f.raw('fast-errand'),source,'session',true);await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'tool.started'});await until(()=>packets.length>0);
  const binding=await runtime.phoneTaskContext({run_id:'run-1',session_id:'session',tool_call_id:'fast-phone'});
  await runtime.deliverErrand({...binding,task:'原始任务参数不可显示',answer:'原始结果不可显示',success:true,finished_at:new Date().toISOString(),capability_receipt:receipt('succeeded',{status:{ended_at:new Date().toISOString()}})},error=>f.errors.push(error));
  f.send('run-1',{event:'run.completed'});f.runs.get('run-1')!.status='completed';
  await until(()=>packets.at(-1)?.card.state==='succeeded');
  assert.equal(packets.at(-1)!.card.items[0]!.summary,'正在处理这件事');
  assert.ok(!JSON.stringify(packets).includes('不可显示'));stop();assert.deepEqual(f.errors,[]);
});

test('authoritative final status before buffered SSE still settles the late-created activity card',async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await runtime.submit(f.raw('fast-final'),source,'session',true),processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const internal=(runtime as unknown as {activityLifecycle:{activityFor:(entry:AdmissionEntry)=>Promise<unknown>}}).activityLifecycle;
  const activityFor=internal.activityFor.bind(internal);let blocked=false;
  t.mock.method(internal,'activityFor',async(entry:AdmissionEntry)=>{
    if(!blocked&&entry.record.state!=='completed'){blocked=true;entered.resolve();await release.promise;}
    return activityFor(entry);
  });
  f.runs.get('run-1')!.status='completed';
  assert.notEqual((await admission.readOnly('owner','session',processed))?.state,'completed');
  assert.equal(packets.length,0);
  f.send('run-1',{event:'message.interim',text:'正在核验资料'});f.send('run-1',{event:'tool.started',public_intent:'正在核验资料'});
  f.send('run-1',{event:'tool.completed'});f.send('run-1',{event:'run.completed'});
  try {
    await entered.promise;
    await until(async()=>(await admission.readOnly('owner','session',processed))?.state==='completed');
    await runtime.reconcileActivities();
    assert.equal(packets.length,0,'terminal reconciliation completed before the buffered tool observer');
  }finally {release.resolve();}
  await until(()=>packets.at(-1)?.card.state==='succeeded');
  assert.equal(packets.at(-1)!.card.summary,'正在核验资料');stop();assert.deepEqual(f.errors,[]);
});

test('duplicate events are ignored and a sequence gap recovers from the same native snapshot',async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await runtime.submit(f.raw('sequence-recovery'),source,'session',true),processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'tool.started',public_intent:'正在检查资料'});await until(()=>packets.length>0);
  const revision=packets.at(-1)!.card.revision;
  f.send('run-1',{event:'tool.started',seq:1,public_intent:'重复事件不可覆盖'});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(packets.at(-1)!.card.revision,revision);
  const run=f.runs.get('run-1')!;run.seq=5;run.activity_events=[
    {event:'tool.started',run_id:'run-1',seq:1,timestamp:Date.now()/1000,tool_call_id:'tool-fixture',public_intent:'正在检查资料'},
    {event:'tool.progress',run_id:'run-1',seq:5,timestamp:Date.now()/1000,tool_call_id:'tool-fixture',progress:3,total:4}];
  f.send('run-1',{event:'tool.progress',seq:5,progress:3,total:4});
  await until(()=>packets.at(-1)?.card.progress?.value===3);
  assert.deepEqual(packets.at(-1)!.card.progress,{version:1,value:3,total:4});
  assert.equal(admission.get('owner','session',processed)?.state,'running');
  assert.equal(f.runs.size,1);assert.ok(!JSON.stringify(packets).includes('重复事件不可覆盖'));stop();
});

test('activity reconciliation waits for its durable terminal snapshot before resolving',async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await runtime.submit(f.raw('reconcile-durable'),source,'session',true);
  await until(()=>f.streams.has('run-1'));
  f.children.set('child-session',{id:'child-session',ended_at:null,end_reason:null});
  f.send('run-1',{event:'subagent.start',subagent_id:'child',child_session_id:'child-session',goal:'fixture child'});
  await until(()=>packets.at(-1)?.card.items.some(item=>item.state==='running')===true);
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
  (f.runs.get('run-1')!.activity_events as Record<string,unknown>[]).push({event:'subagent.complete',run_id:'run-1',
    subagent_id:'child',status:'failed',timestamp:Date.now()/1000});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),append=ActivityJournal.prototype.appendActivity;
  t.mock.method(ActivityJournal.prototype,'appendActivity',async function(this:ActivityJournal,input:Parameters<typeof append>[0]){
    entered.resolve();await release.promise;return append.call(this,input);
  });
  let finished=false;
  const reconciliation=runtime.reconcileActivities().then(()=>{finished=true;});
  try {
    await entered.promise;await new Promise(resolve=>setImmediate(resolve));
    assert.equal(finished,false,'maintenance must not report completion before its snapshot is durable');
  }finally{release.resolve();await reconciliation;}
  await runtime.exportLegacyActivities();
  const key=(await f.storage.list('activity-cards'))[0]!;
  const saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  assert.equal(saved.items[0].state,'failed');stop();assert.deepEqual(f.errors,[]);
});

test('an unreachable executor records an unknown outcome and recovers without ending the task',async t=>{
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivityLedger(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await first.runtime.submit(f.raw('executor-unreachable'),first.source,'session',true);
  await until(()=>f.streams.has('run-1'));
  f.children.set('child-session',{id:'child-session',ended_at:null,end_reason:null});
  f.send('run-1',{event:'subagent.start',subagent_id:'child',child_session_id:'child-session',goal:'检查资料'});
  await until(()=>packets.at(-1)?.card.items[0]?.state==='running');
  const before=(await first.admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state;
  const status=f.native.status.bind(f.native);let reachable=false;
  t.mock.method(f.native,'status',async(...args:Parameters<typeof status>)=>{if(!reachable)throw Error('executor unreachable');return status(...args);});
  const session=f.native.session.bind(f.native);let childReachable=false;
  t.mock.method(f.native,'session',async(...args:Parameters<typeof session>)=>{if(!childReachable)throw Error('child unreachable');return session(...args);});
  t.mock.method(console,'error',()=>{});
  await first.runtime.reconcileActivities();
  await until(()=>packets.at(-1)?.card.state==='unknown');
  assert.equal(packets.at(-1)?.card.completed_at,undefined);
  assert.equal((await first.admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state,before);
  const cursor=packets.at(-1)!.ledger_seq!;await first.runtime.reconcileActivities();
  assert.equal(packets.at(-1)!.ledger_seq,cursor,'the same outage does not create another fact');
  stop();await first.runtime.close();
  const next=await f.make(),replayed:ActivityUpdate[]=[];
  const disconnect=await next.runtime.watchActivityLedger(next.source,async packet=>{replayed.push(packet);},error=>f.errors.push(error));
  scope(t).defer(disconnect);await until(()=>replayed.some(packet=>packet.ledger_seq===cursor));
  assert.equal(replayed.find(packet=>packet.ledger_seq===cursor)?.card.state,'unknown');
  reachable=true;await next.runtime.reconcileActivities();
  assert.equal(replayed.at(-1)?.card.state,'unknown','the child remains unreadable');
  childReachable=true;await next.runtime.reconcileActivities();
  await until(()=>replayed.at(-1)?.card.state==='running');
  assert.equal(replayed.at(-1)?.card.completed_at,undefined);
  childReachable=false;await next.runtime.reconcileActivities();
  await until(()=>replayed.at(-1)?.card.state==='unknown');
  childReachable=true;await next.runtime.reconcileActivities();
  await until(()=>replayed.at(-1)?.card.state==='running');
});

test('an unreadable child is reconciled when its terminal evidence becomes available',async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await runtime.submit(f.raw('child-unavailable'),source,'session',true);
  await until(()=>f.streams.has('run-1'));
  f.children.set('child-session',{id:'child-session',ended_at:null,end_reason:null});
  f.send('run-1',{event:'subagent.start',subagent_id:'child',child_session_id:'child-session',goal:'检查资料'});
  await until(()=>packets.at(-1)?.card.items[0]?.state==='running');
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await admission.readOnly('owner','session',accepted.processed_event.processed_event_id))?.state==='completed');
  let readable=false;const status=f.native.status.bind(f.native);
  t.mock.method(f.native,'status',async(...args:Parameters<typeof status>)=>{
    if(!readable)throw new ContractError('HERMES_HTTP_403',403);return status(...args);
  });
  t.mock.method(console,'error',()=>{});
  await runtime.reconcileActivities();await until(()=>packets.at(-1)?.card.items[0]?.state==='unknown');
  const key=digest(['owner','session',accepted.processed_event.processed_event_id]);
  await runtime.exportLegacyActivities();
  const checkpoint=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  checkpoint.packet.card.completed_at=new Date(Date.now()-11*60_000).toISOString();
  stop();await runtime.close();await f.seedLegacyActivity(key,checkpoint);
  const next=await f.make(),replayed:ActivityUpdate[]=[];
  readable=true;await next.runtime.reconcileActivities();await next.runtime.replayActivity(next.source,async packet=>{replayed.push(packet);});
  assert.equal(replayed.at(-1)?.card.items[0]?.state,'running');
  (f.runs.get('run-1')!.activity_events as Record<string,unknown>[]).push({event:'subagent.complete',run_id:'run-1',
    subagent_id:'child',status:'failed',timestamp:Date.now()/1000});
  await next.runtime.reconcileActivities();replayed.length=0;await next.runtime.replayActivity(next.source,async packet=>{replayed.push(packet);});
  assert.equal(replayed.at(-1)?.card.items[0]?.state,'failed');assert.deepEqual(f.errors,[]);
});

test('a replay gap survives runtime restart until the native snapshot supplies the missing child',async t=>{
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  await first.runtime.submit(f.raw('truncated-replay'),first.source,'session',true);await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'tool.started'});await until(()=>packets.length>0);
  const stream=f.streams.get('run-1')!,at=Date.now()/1000,run=f.runs.get('run-1')!;
  stream.enqueue(new TextEncoder().encode(`data: ${canonical({event:'replay.truncated',run_id:'run-1',timestamp:at,
    requested_seq:-1,oldest_retained_seq:10})}\n\n`));
  run.status='completed';run.updated_at=at;
  stream.enqueue(new TextEncoder().encode(`data: ${canonical({event:'run.updated',run_id:'run-1',timestamp:at,seq:10,run})}\n\n`));
  await until(()=>packets.at(-1)?.card.state==='unknown');stop();await first.runtime.close();
  const next=await f.make(),replayed:ActivityUpdate[]=[];
  await next.runtime.replayActivity(next.source,async packet=>{replayed.push(packet);});
  assert.equal(replayed.at(-1)?.card.state,'unknown');
  run.activity_events=[{event:'subagent.start',run_id:'run-1',timestamp:at,subagent_id:'child',goal:'检查资料'},
    {event:'subagent.complete',run_id:'run-1',timestamp:at,subagent_id:'child',status:'completed',exit_reason:'completed',
      outcome:'succeeded',outcome_reason:''}];
  await next.runtime.reconcileActivities();replayed.length=0;
  await next.runtime.replayActivity(next.source,async packet=>{replayed.push(packet);});
  assert.equal(replayed.at(-1)?.card.state,'succeeded');assert.equal(replayed.at(-1)?.card.items[0]?.state,'succeeded');
  assert.deepEqual(f.errors,[]);
});

const stale=JSON.parse(readFileSync(new URL('./fixtures/activity-stale-events.json',import.meta.url),'utf8')) as
  {events:Record<string,unknown>[];ended_at:number};

for(const status of ['interrupted','timeout'])for(const order of ['stop-first','end-first'])test(`${status} child evidence: ${order}`,async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await runtime.submit(f.raw('interrupt-evidence'),source,'session',true);await until(()=>f.streams.has('run-1'));
  await admission.observeHook({hook:'pre_llm_call',payload:{session_id:'session',task_id:'session',turn_id:'root-turn',
    input_sha256:sha256((await nativeRunInput(accepted.processed_event,f.storage)).input)}});
  await admission.observeHook({hook:'subagent_start',payload:{parent_session_id:'session',parent_turn_id:'root-turn',
    child_session_id:'child-session',child_subagent_id:'child'}});
  await admission.observeHook({hook:'pre_llm_call',payload:{session_id:'child-session',task_id:'child',turn_id:'child-turn',input_sha256:sha256('fixture goal')}});
  f.send('run-1',{event:'subagent.start',subagent_id:'child',child_session_id:'child-session',goal:'检查资料'});
  await until(()=>packets.at(-1)?.card.items[0]?.state==='running');
  const ended={hook:'on_session_end',payload:{session_id:'child-session',task_id:'child',turn_id:'child-turn',
    completed:false,failed:false,interrupted:true}};
  if(order==='end-first')await runtime.capabilityHook(ended);
  await admission.observeHook({hook:'subagent_stop',payload:{parent_session_id:'session',parent_turn_id:'root-turn',
    child_session_id:'child-session',child_subagent_id:'child',child_status:status,duration_ms:1}});
  (f.runs.get('run-1')!.activity_events as Record<string,unknown>[]).push({event:'subagent.complete',run_id:'run-1',
    subagent_id:'child',child_session_id:'child-session',status,timestamp:Date.now()/1000});
  await runtime.activityStopped({run_id:'run-1',child_session_id:'child-session',status,duration_ms:1});
  await until(()=>packets.at(-1)?.card.items[0]?.state!=='running');
  assert.equal(packets.at(-1)?.card.items[0]?.state,order==='end-first'&&status==='interrupted'?'cancelled':'unknown');
  if(order==='stop-first')await runtime.capabilityHook(ended);
  if(status==='interrupted')await until(()=>packets.at(-1)?.card.items[0]?.state==='cancelled');
  else assert.equal(packets.at(-1)?.card.items[0]?.state,'unknown');
  if(status==='timeout'&&order==='stop-first'){
    const journal=new ActivityJournal({directory:join(f.storage.root,'activity-journal'),storage:f.storage});
    await journal.initialize();
    const facts=journal.events('owner').filter(event=>event.kind==='activity');
    assert.ok(facts.some(event=>event.payload.source==='native_event'));
    assert.ok(facts.some(event=>event.payload.source==='stop_callback'));
    journal.close();
  }
  stop();assert.deepEqual(f.errors,[]);
});

test('release order: refused Hermes cannot poison card load or owner dispatch; maintenance later settles the old child',async t=>{
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const old=await first.runtime.submit(f.raw('old-delegation'),first.source,'session',true);await until(()=>f.streams.has('run-1'));
  f.children.set('delegate-session',{id:'delegate-session',ended_at:null,end_reason:null});
  for(const event of stale.events)f.send('run-1',event);
  await until(async()=>(await first.admission.readOnly('owner','session',old.processed_event.processed_event_id))?.state==='completed'&&
    (await f.storage.list('admission-inputs')).length===0);
  await until(()=>packets.at(-1)?.card.items.length===2&&packets.at(-1)?.card.items[1]?.state==='failed');
  stop();await first.runtime.exportLegacyActivities();await first.runtime.close();
  const key=(await f.storage.list('activity-cards'))[0]!,checkpoint=await f.storage.read('activity-cards',key);
  await f.seedLegacyActivity(key,JSON.parse(Buffer.from(checkpoint).toString()));
  const port=createServer();await new Promise<void>(resolve=>port.listen(0,'127.0.0.1',resolve));
  const address=port.address() as {port:number};await new Promise<void>(resolve=>port.close(()=>resolve()));
  const unavailable=()=>fetch(`http://127.0.0.1:${address.port}/health/detailed`,{signal:AbortSignal.timeout(1000)});
  const status=f.native.status.bind(f.native),errors:unknown[][]=[],info:unknown[][]=[],ticks:(()=>void)[]=[],realTimeout=globalThis.setTimeout;
  let ready=false,refuse=true,probes=0,queries=0,refused=0;
  t.mock.method(console,'error',(...args:unknown[])=>errors.push(args));
  t.mock.method(console,'info',(...args:unknown[])=>info.push(args));
  t.mock.method(f.native,'ready',async()=>{probes++;if(ready)return true;try{await unavailable();}catch(error){assert.equal((error as Error&{cause:{code:string}}).cause.code,'ECONNREFUSED');refused++;}return false;});
  t.mock.method(f.native,'status',async(...args:Parameters<typeof status>)=>{
    if(args[0]==='run-1'){queries++;if(refuse){await unavailable();throw Error('unreachable');}}return status(...args);
  });
  t.mock.method(globalThis,'setTimeout',((fn:(...values:unknown[])=>void,ms:number,...args:unknown[])=>{
    if(ms>59000&&ms<=60000){ticks.push(()=>fn(...args));const timer=realTimeout(()=>{},ms);timer.unref();scope(t).defer(()=>clearTimeout(timer));return timer;}
    return realTimeout(fn,ms,...args);
  }) as typeof setTimeout);
  const a=createPersonalAIOSAssembly({storage:f.storage,native:f.native,sourceAuthority:f.sourceAuthority,admission:policy,skill:'fixed',
    max_event_bytes:65536,max_read_bytes:65536,session_folding:false,archive_tiering:{hot_days:2},
    http:{internal_token:'fixture-internal-key-abcdefghijklmnop',max_request_bytes:65536,request_timeout_ms:1000}});
  // This assembly shares the fixture's storage. Join its server and maintenance
  // in the fixture's existing owner fence, before storage.close() and rm().
  f.instances.push(a);await new Promise<void>(resolve=>a.server.listen(0,'127.0.0.1',resolve));
  const central=a.server.address() as {port:number};assert.equal((await fetch(`http://127.0.0.1:${central.port}/health`)).status,200);
  const journalPath=join(f.storage.root,'activity-journal','activity-journal.sqlite');
  await until(()=>{
    if(!existsSync(journalPath))return false;
    const db=new DatabaseSync(journalPath,{readOnly:true});
    try{return !!db.prepare("SELECT 1 FROM events WHERE kind='legacy_import'").get();}finally{db.close();}
  });
  const source=await a.runtime.authenticate('fixture'),replayed:ActivityUpdate[]=[];
  await a.runtime.replayActivity(source,async packet=>{replayed.push(packet);});
  await until(()=>ticks.length>0&&refused===1);assert.equal(queries,0,'the one-time local load never queries Hermes');
  assert.ok(info.some(args=>args[0]==='ACTIVITY_RECOVERY_SKIPPED'&&args[1]==='native_not_ready'));
  assert.equal(replayed[0]?.card.state,'running');assert.deepEqual(await f.storage.read('activity-cards',key),checkpoint);
  const reconcile=a.runtime.reconcileActivities.bind(a.runtime);let reconciles=0;
  t.mock.method(a.runtime,'reconcileActivities',async()=>{try{await reconcile();}finally{reconciles++;}});
  const tick=async()=>{const before=reconciles;await until(()=>ticks.length>0);ticks.shift()!();
    await until(()=>ticks.length>0&&reconciles>before);await new Promise(resolve=>setImmediate(resolve));};
  const owner=await a.runtime.submit(f.raw('after-cold-start'),source,'session',true);
  let ownerRun='';ready=true;await tick();await until(async()=>{
    ownerRun=(await a.runtime.event(source,'session',owner.processed_event.processed_event_id)).admission.run_id??'';
    return f.streams.has(ownerRun)&&errors.some(error=>error[0]==='ACTIVITY_RECONCILE_FAILED');
  });
  await a.runtime.tool('paios_open_reply',{context:{run_id:ownerRun,session_id:'session',tool_call_id:'open'},args:{reply_mode:'text'}});
  const next=await a.runtime.submit(f.raw('after-owner-terminal'),source,'session',true);
  f.runs.get(ownerRun)!.output='已完成核验';f.send(ownerRun,{event:'tool.started'});f.send(ownerRun,{event:'run.completed'});
  await until(async()=>{
    const run=(await a.runtime.event(source,'session',next.processed_event.processed_event_id)).admission.run_id;
    return !!run&&f.streams.has(run);
  });
  const admissionKey=digest({principal_id:'owner',session_id:'session',processed_event_id:owner.processed_event.processed_event_id});
  await until(async()=>!(await f.storage.list('admission-inputs')).includes(admissionKey));
  assert.ok((await f.storage.list('output-journal')).length>0,'the automatic terminal owner sealed the reply');
  await a.runtime.exportLegacyActivities();
  const unavailableCard=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  assert.equal(unavailableCard.packet.card.state,'unknown');
  assert.equal(unavailableCard.items[0].state,'running','an unreachable executor does not end a live child');
  refuse=false;await tick();await until(()=>queries>=2);
  await a.runtime.exportLegacyActivities();
  let saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  assert.equal(saved.items[0].state,'running','a genuinely live child is not guessed terminal');
  f.children.get('delegate-session')!.ended_at=stale.ended_at;await tick();
  await until(async()=>{await a.runtime.exportLegacyActivities();return JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString()).packet.card.state==='unknown';});
  saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  assert.deepEqual(saved.items.map((item:{state:string})=>item.state),['unknown','failed']);
  assert.equal(saved.items[0].completed_at,new Date(stale.ended_at*1000).toISOString());assert.ok(probes>=4);
});
for(const mode of ['stop','stop-no-session','stop-compressed','restore','live-child','native-terminal','correct-unknown'] as const)test(`81c8 shape: ${mode}`,async t=>{
  const restore=mode==='restore'||mode==='live-child'||mode==='native-terminal'||mode==='correct-unknown';
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await runtime.submit(f.raw('stale-delegate'),source,'session',true),processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));
  await admission.observeHook({hook:'pre_llm_call',payload:{session_id:'session',task_id:'session',turn_id:'root-turn',
    input_sha256:sha256((await nativeRunInput(accepted.processed_event,f.storage)).input)}});
  await admission.observeHook({hook:'subagent_start',payload:{parent_session_id:'session',parent_turn_id:'root-turn',
    child_session_id:'delegate-session',child_subagent_id:'delegate'}});
  await admission.observeHook({hook:'pre_llm_call',payload:{session_id:'delegate-session',task_id:'delegate',turn_id:'child-turn',input_sha256:sha256('fixture goal')}});
  f.children.set('delegate-session',{id:'delegate-session',ended_at:null,end_reason:null});
  for(const event of stale.events)f.send('run-1',event);
  await until(async()=>(await admission.readOnly('owner','session',processed))?.state==='completed');
  await until(()=>packets.at(-1)?.card.items.length===2&&packets.at(-1)?.card.items[1]?.state==='failed');
  assert.deepEqual(packets.at(-1)!.card.items.map(item=>item.state),['running','failed']);
  await runtime.exportLegacyActivities();
  const key=(await f.storage.list('activity-cards'))[0]!,checkpoint=await f.storage.read('activity-cards',key);
  f.children.set('delegate-session',{id:'delegate-session',ended_at:mode==='live-child'?null:stale.ended_at,end_reason:mode==='live-child'?null:'agent_close'});
  if(mode==='stop-no-session')f.children.delete('delegate-session');
  if(mode==='stop-compressed'){
    f.children.get('delegate-session')!.id='delegate-tip';
    await admission.observeHook({hook:'pre_api_request',payload:{session_id:'delegate-tip',task_id:'delegate',turn_id:'child-turn',input_sha256:sha256('fixture goal')}});
  }
  if(mode==='native-terminal'){(f.runs.get('run-1')!.activity_events as Record<string,unknown>[]).push({
    event:'subagent.complete',run_id:'run-1',subagent_id:'delegate',timestamp:stale.ended_at,status:'completed',outcome:'succeeded',outcome_reason:''});
    f.children.delete('delegate-session');
  }
  if(restore){
    stop();await runtime.close();await f.storage.replace('activity-cards',key,checkpoint);
    // Startup must repair and persist even a card older than the replay window.
    const restarted=await f.make();await restarted.runtime.reconcileActivities();await restarted.runtime.replayActivity(restarted.source,async()=>{});
    await restarted.runtime.exportLegacyActivities();
    const saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
    if(mode==='live-child'){
      assert.equal(saved.packet.card.state,'running');assert.equal(saved.items[0].state,'running');
      assert.equal(saved.items[0].completed_at,undefined);assert.deepEqual(f.errors,[]);return;
    }
    assert.equal(saved.packet.card.state,mode==='native-terminal'?'partial':'unknown');
    assert.equal(saved.items[0].state,mode==='native-terminal'?'succeeded':'unknown');
    assert.equal(saved.items[1].state,'failed');assert.equal(saved.items[0].completed_at,new Date(stale.ended_at*1000).toISOString());
    assert.equal(saved.items[0].elapsed_ms,126165);
    if(mode==='correct-unknown'){
      await restarted.runtime.activityStopped({run_id:'run-1',child_session_id:'delegate-session',status:'failed',duration_ms:126165});
      await restarted.runtime.replayActivity(restarted.source,async()=>{});
      await restarted.runtime.exportLegacyActivities();
      const corrected=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
      assert.equal(corrected.items[0].state,'failed');assert.equal(corrected.packet.card.state,'failed');
      assert.equal(corrected.items[0].elapsed_ms,126165);
    }
  }else{
    const internal='fixture-internal-activity-secret',server=createPersonalAIOSServer(runtime,{internal_token:internal,max_request_bytes:65536,request_timeout_ms:10000});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address() as {port:number},url=`http://127.0.0.1:${address.port}/internal/hermes/gateway/lifecycle`;
    const post=(token:string,child=mode==='stop-compressed'?'delegate-tip':'delegate-session')=>fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      body:JSON.stringify({hook:'subagent_stop',payload:{parent_session_id:'session',parent_turn_id:'root-turn',
        child_session_id:child,child_status:'failed',duration_ms:126165}})});
    try {
      assert.equal((await post('wrong')).status,401);
      f.children.set('20261025_094926_fixture',{id:'20261025_094926_fixture',ended_at:stale.ended_at,end_reason:'agent_close'});
      if(mode!=='stop-no-session')assert.equal((await post(internal,'unbound-child')).status,403);
      assert.equal((await post(internal)).status,200);
      await until(()=>packets.at(-1)?.card.state==='failed');
      assert.deepEqual(packets.at(-1)!.card.items.map(item=>item.state),['failed','failed']);
    }finally{await server.closeAndDrain();stop();}
  }
  assert.deepEqual(f.errors,[]);
});

for(const restore of [false,true])test(`receipt-backed 81c8 shape: ${restore?'reload':'executor terminal event'} refreshes stale running receipt and child state`,async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  await runtime.wireCapabilities({enabled:['phone'],gateway:['phone']});
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await runtime.submit(f.raw('receipt-stale'),source,'session',true),processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));
  f.children.set('delegate-session',{id:'delegate-session',ended_at:null,end_reason:null});
  f.send('run-1',stale.events[0]!);await until(()=>packets.length>0);
  const origin=await runtime.phoneTaskContext({run_id:'run-1',session_id:'session',tool_call_id:'phone-fixture'});
  await admission.observeHook({hook:'pre_llm_call',payload:{session_id:'session',task_id:'delegate',turn_id:'turn',
    input_sha256:sha256((await nativeRunInput(accepted.processed_event,f.storage)).input)}});
  await runtime.capabilityCall('receipt',{tool_name:'mcp__phone__phone_status',args:{job_id:origin.job_id},
    task_id:'delegate',tool_call_id:'phone-fixture',turn_id:'turn',api_request_id:'opaque-receipt-attempt',session_id:'session',
    duration_ms:1,status:'success',error_type:null,error_message:null,
    result:{structuredContent:receipt('running',{job:{id:origin.job_id,revision:1}})}});
  for(const event of stale.events.slice(1,-1))f.send('run-1',event);
  // The completion really arrived. The old running receipt overwrites the item's state.
  f.send('run-1',{event:'subagent.complete',subagent_id:'delegate',status:'failed',timestamp:stale.ended_at});
  f.send('run-1',stale.events.at(-1)!);
  await until(async()=>(await admission.readOnly('owner','session',processed))?.state==='completed');
  await until(()=>packets.at(-1)?.card.summary==='还在办。'&&packets.at(-1)?.card.items.length===2);
  assert.equal(packets.at(-1)!.card.state,'running');assert.equal(packets.at(-1)!.card.items[0]!.state,'running');
  await runtime.exportLegacyActivities();
  const key=(await f.storage.list('activity-cards'))[0]!,checkpoint=await f.storage.read('activity-cards',key);
  const terminal=receipt('unknown',{job:{id:origin.job_id,revision:2},unknowns:[{about:'执行结果',why:'fixture end without verified effect'}]});
  await runtime.deliverErrand({...origin,task:'fixture',answer:'fixture',success:true,finished_at:new Date(stale.ended_at*1000).toISOString(),
    capability_receipt:terminal},error=>f.errors.push(error));
  let currentRuntime=runtime;
  if(restore){
    stop();await runtime.close();await f.storage.replace('activity-cards',key,checkpoint);
    const restarted=await f.make();currentRuntime=restarted.runtime;await restarted.runtime.reconcileActivities();await restarted.runtime.replayActivity(restarted.source,async()=>{});
  }else {await runtime.reconcileActivities();await until(()=>packets.at(-1)?.card.state==='unknown');}
  await currentRuntime.exportLegacyActivities();
  const saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  assert.equal(saved.packet.card.state,'unknown');assert.equal(saved.items[0].state,'failed');
  assert.ok(saved.items.every((item:{state:string})=>item.state!=='running'));
  stop();assert.deepEqual(f.errors,[]);
});

const orphan=JSON.parse(readFileSync(new URL('./fixtures/activity-orphan-81c8.json',import.meta.url),'utf8')) as
  {events:Record<string,unknown>[];polled_revision:number;job_revision:number};
const agedOut=(t:test.TestContext,native:HermesClient,run:string)=>{
  // Hermes keeps a settled run's status only for a while; afterwards it answers 404 for that run.
  const status=native.status.bind(native);
  t.mock.method(native,'status',async(...args:Parameters<typeof status>)=>{if(args[0]===run)throw new ContractError('HERMES_HTTP_404',404);return status(...args);});
};
for(const mode of ['restart','upgrade','unreadable'] as const)test(`orphaned 81c8 card after ${mode}: another run's polled job and an aged-out native run no longer hold it running`,async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  await runtime.wireCapabilities({enabled:['phone'],gateway:['phone']});
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  // An earlier request of the same session started the phone job: run-1 is the job's own run.
  const first=await runtime.submit(f.raw('job-owner'),source,'session',true);await until(()=>f.streams.has('run-1'));
  const job=await runtime.phoneTaskContext({run_id:'run-1',session_id:'session',tool_call_id:'phone-task'});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await admission.readOnly('owner','session',first.processed_event.processed_event_id))?.state==='completed');
  // The card's delegate only polls that job, last seeing it running, and completes; then its own run completes.
  const accepted=await runtime.submit(f.raw('stale-delegate'),source,'session',true),processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-2'));
  const [start,complete,...rest]=orphan.events,end=orphan.events.at(-1)!;
  f.send('run-2',start!);await until(()=>packets.some(packet=>packet.processed_event_id===processed));
  await admission.observeHook({hook:'pre_llm_call',payload:{session_id:'session',task_id:'delegate',turn_id:'turn',
    input_sha256:sha256((await nativeRunInput(accepted.processed_event,f.storage)).input)}});
  await runtime.capabilityCall('receipt',{tool_name:'mcp__phone__phone_status',args:{job_id:job.job_id},
    task_id:'delegate',tool_call_id:'poll',turn_id:'turn',api_request_id:'opaque-poll',session_id:'session',
    duration_ms:1,status:'success',error_type:null,error_message:null,
    result:{structuredContent:receipt('running',{job:{id:job.job_id,revision:orphan.polled_revision}})}});
  for(const event of [complete,...rest])f.send('run-2',event!);
  await until(async()=>(await admission.readOnly('owner','session',processed))?.state==='completed');
  await until(()=>packets.at(-1)?.processed_event_id===processed&&packets.at(-1)?.card.items.length===2&&packets.at(-1)?.card.summary==='还在办。');
  // The card N13 left had applied the failed self-check and the run's final live: wait for both, so no mode starts from a half-applied stream.
  await until(async()=>{await runtime.exportLegacyActivities();const live=JSON.parse(Buffer.from(await f.storage.read('activity-cards',digest(['owner','session',processed]))).toString());
    return live.final==='completed'&&live.items.some((item:{state:string})=>item.state==='failed');});
  const key=digest(['owner','session',processed]),checkpoint=await f.storage.read('activity-cards',key);
  assert.equal(JSON.parse(Buffer.from(checkpoint).toString()).packet.card.state,'running');
  // The job ends in its own run; nothing writes that revision into the card's run. This is the card N13 left running.
  await runtime.deliverErrand({...job,task:'fixture',answer:'fixture',success:true,finished_at:new Date().toISOString(),
    capability_receipt:receipt('unknown',{job:{id:job.job_id,revision:orphan.job_revision},unknowns:[{about:'执行结果',why:'fixture timeout'}]})},
    error=>f.errors.push(error));
  await f.storage.publish('errand-origins',digest({principal_id:'owner',job_id:job.job_id}),Buffer.from(canonical(job)));
  stop();await runtime.close();await f.seedLegacyActivity(key,JSON.parse(Buffer.from(checkpoint).toString()));
  const logged:unknown[][]=[];t.mock.method(console,'error',(...args:unknown[])=>{logged.push(args);});
  if(mode==='upgrade')agedOut(t,f.native,'run-2');
  if(mode==='unreadable'){
    // L08: Hermes answers for the settled run in a shape we cannot use; the durable terminal settles the card.
    const status=f.native.status.bind(f.native);
    t.mock.method(f.native,'status',async(...args:Parameters<typeof status>)=>{if(args[0]==='run-2')throw new ContractError('HERMES_NATIVE_RUN_VERSION_OR_SCOPE_INVALID',502);return status(...args);});
  }
  const next=await f.make();
  await next.runtime.reconcileActivities();await next.runtime.replayActivity(next.source,async()=>{});
  await next.runtime.exportLegacyActivities();
  const saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  assert.equal(saved.packet.card.state,'unknown');assert.equal(saved.packet.card.summary,'结果还不清楚。');
  assert.deepEqual(saved.packet.card.items.map((item:{state:string})=>item.state),['unknown','failed']);
  // Settled at the run's own end, from its native events or its durable terminal, never at the reload time.
  assert.equal(saved.packet.card.completed_at,new Date((end.timestamp as number)*1000).toISOString());
  assert.equal(saved.items[0].completed_at,new Date((complete!.timestamp as number)*1000).toISOString());
  assert.equal(saved.packet.card.elapsed_ms,Date.parse(saved.packet.card.completed_at)-Date.parse(saved.packet.card.started_at));
  // The card's own ledger keeps the poll exactly as admitted.
  const polled=(await next.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:'run-2'})).find(row=>row.tool_call_id==='poll');
  assert.equal(polled?.receipt.status.state,'running');
  assert.equal(logged.filter(args=>args[0]==='ACTIVITY_RECONCILE_FAILED').length,0,'durable terminal facts settle the card without replaying an unreadable native run');assert.deepEqual(f.errors,[]);
});

for(const mode of ['stop','child-ended'] as const)test(`a delegate still running when Hermes ages out its settled run settles from the durable terminal snapshot (${mode})`,async t=>{
  const f=await fixture(t),{runtime,admission,source}=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await runtime.submit(f.raw('background-delegate'),source,'session',true),processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));
  f.children.set('delegate-session',{id:'delegate-session',ended_at:null,end_reason:null});
  for(const event of stale.events)f.send('run-1',event);
  await until(async()=>(await admission.readOnly('owner','session',processed))?.state==='completed');
  await until(()=>packets.at(-1)?.card.items.length===2&&packets.at(-1)?.card.items[1]?.state==='failed');
  assert.deepEqual(packets.at(-1)!.card.items.map(item=>item.state),['running','failed']);
  agedOut(t,f.native,'run-1');
  if(mode==='stop')await runtime.activityStopped({run_id:'run-1',child_session_id:'delegate-session',status:'failed',duration_ms:126165});
  else {Object.assign(f.children.get('delegate-session')!,{ended_at:stale.ended_at,end_reason:'agent_close'});await runtime.reconcileActivities();}
  await until(()=>packets.at(-1)?.card.state===(mode==='stop'?'failed':'unknown'));
  assert.deepEqual(packets.at(-1)!.card.items.map(item=>item.state),[mode==='stop'?'failed':'unknown','failed']);
  stop();assert.deepEqual(f.errors,[]);
});

test('a long settled run reconciles its child from durable evidence after restart',async t=>{
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await first.runtime.submit(f.raw('large-settled-run'),first.source,'session',true),processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));
  f.children.set('delegate-session',{id:'delegate-session',ended_at:null,end_reason:null});
  const offset=Date.now()/1000-100-stale.ended_at,childEnded=stale.ended_at+offset+80;
  for(const event of stale.events)f.send('run-1',{...event,timestamp:Number(event.timestamp)+offset});
  await until(async()=>(await first.admission.readOnly('owner','session',processed))?.state==='completed');
  await until(()=>packets.at(-1)?.card.items.length===2&&packets.at(-1)?.card.items[0]?.state==='running');
  stop();await first.runtime.close();
  Object.assign(f.children.get('delegate-session')!,{ended_at:childEnded,end_reason:'agent_close'});
  f.runs.get('run-1')!.output='x'.repeat(2*1024*1024);
  const errors:unknown[][]=[];t.mock.method(console,'error',(...args:unknown[])=>errors.push(args));
  const next=await f.make(),replayed:ActivityUpdate[]=[];
  await next.runtime.reconcileActivities();await next.runtime.replayActivity(next.source,async packet=>{replayed.push(packet);});
  assert.equal(replayed.at(-1)?.card.items[0]?.state,'unknown');
  assert.equal(replayed.at(-1)?.card.items[0]?.completed_at,new Date(childEnded*1000).toISOString());
  assert.equal(errors.filter(args=>args[0]==='ACTIVITY_RECONCILE_FAILED').length,0);
});

test('HUD replay boundary uses one durable publication revision across cards, independent of wall-clock ticks',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),packets:ActivityUpdate[]=[];
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));scope(t).defer(stop);
  await runtime.submit(f.raw('publication-first'),source,'first-session',true);await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'tool.started'});await until(()=>packets.length===1);
  f.send('run-1',{event:'tool.started',public_intent:'检查下一项'});await until(()=>packets.length===2);
  await runtime.submit(f.raw('publication-second'),source,'second-session',true);await until(()=>f.streams.has('run-2'));
  f.send('run-2',{event:'tool.started'});await until(()=>packets.length===3);
  assert.ok(packets[1]!.card.revision>packets[0]!.card.revision);
  assert.ok(packets[2]!.card.revision>packets[1]!.card.revision,'a fresh card must advance the same publication boundary');
  const replayed:ActivityUpdate[]=[];await runtime.replayActivity(source,async packet=>{replayed.push(packet);});
  assert.deepEqual(replayed.map(packet=>packet.card.revision),[packets[1]!.card.revision,packets[2]!.card.revision]);
  assert.deepEqual(f.errors,[]);
});

test('HUD publication revision survives restart even when its last card is outside the replay window',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),packets:ActivityUpdate[]=[];
  const now=Date.now();t.mock.timers.enable({apis:['Date'],now});
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  await runtime.submit(f.raw('retired-publication'),source,'old-session',true);await until(()=>f.streams.has('run-1'));
  f.send('run-1',{event:'tool.started'});f.send('run-1',{event:'run.completed'});
  await until(()=>packets.at(-1)?.card.state==='succeeded');stop();await runtime.exportLegacyActivities();await runtime.close();
  const key=(await f.storage.list('activity-cards'))[0]!,saved=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  saved.packet.card.revision=now+10000;
  saved.packet.card.started_at=new Date(now-3600_000).toISOString();saved.packet.card.completed_at=new Date(now-660_000).toISOString();
  saved.packet.card.observed_at=saved.packet.card.last_progress_at=saved.packet.card.completed_at;
  saved.packet.card.elapsed_ms=2940_000;saved.final_at_ms=now-660_000;
  await f.seedLegacyActivity(key,saved);
  const restarted=await f.make(),fresh:ActivityUpdate[]=[];
  const disconnect=await restarted.runtime.watchActivity(restarted.source,async packet=>{fresh.push(packet);},error=>f.errors.push(error));scope(t).defer(disconnect);
  await restarted.runtime.submit(f.raw('after-publication-restart'),restarted.source,'new-session',true);await until(()=>f.streams.has('run-2'));
  f.send('run-2',{event:'tool.started'});await until(()=>fresh.length===1);
  assert.ok(fresh[0]!.card.revision>saved.packet.card.revision);
  assert.deepEqual(f.errors,[]);
});

test('HUD subscriber coalescing delivers the latest cards in publication order after a blocked send',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),packets:ActivityUpdate[]=[],entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);if(packets.length===1){entered.resolve();await release.promise;}},error=>f.errors.push(error));scope(t).defer(stop);
  try{
    for(let n=1;n<=3;n++){
      await runtime.submit(f.raw(`publication-${n}`),source,`publication-session-${n}`,true);await until(()=>f.streams.has(`run-${n}`));
      f.send(`run-${n}`,{event:'tool.started',public_intent:`检查第 ${n} 项`});if(n===1)await entered.promise;
    }
    f.send('run-2',{event:'tool.started',public_intent:'检查下一步'});
    await until(async()=>{const saved:ActivityUpdate[]=[];await runtime.replayActivity(source,async packet=>{saved.push(packet);});return saved.some(packet=>packet.card.summary==='检查下一步');});
  }finally{release.resolve();}
  await until(()=>packets.length===3);
  const revisions=packets.map(packet=>packet.card.revision);
  assert.deepEqual(revisions,[...revisions].sort((a,b)=>a-b));assert.equal(new Set(revisions).size,3);
  assert.deepEqual(f.errors,[]);
});


test('public legacy export round trips an activity through migration and another restart',async t=>{
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  const accepted=await first.runtime.submit(f.raw('legacy-export-round-trip'),first.source,'session',true);
  await until(()=>f.streams.has('run-1'));f.send('run-1',{event:'tool.started',public_intent:'核验导出结果'});
  f.send('run-1',{event:'run.completed'});await until(()=>packets.at(-1)?.card.state==='succeeded');
  const before:ActivityUpdate[]=[];await first.runtime.replayActivity(first.source,async packet=>{before.push(packet);});
  assert.deepEqual(await first.runtime.exportLegacyActivities(),{cards:1});
  const key=digest(['owner','session',accepted.processed_event.processed_event_id]);
  const exported=JSON.parse(Buffer.from(await f.storage.read('activity-cards',key)).toString());
  assert.deepEqual(exported.packet,legacyPacket(before[0]!));stop();await first.runtime.close();
  await f.seedLegacyActivity(key,exported);
  const migrated=await f.make(),after:ActivityUpdate[]=[];await migrated.runtime.replayActivity(migrated.source,async packet=>{after.push(packet);});
  assert.equal(after.length,1);
  const {revision:_beforeRevision,...beforeCard}=before[0]!.card,{revision:_afterRevision,...afterCard}=after[0]!.card;
  assert.deepEqual(afterCard,beforeCard);assert.ok(after[0]!.card.revision>before[0]!.card.revision);
  assert.equal(after[0]!.session_id,before[0]!.session_id);assert.equal(after[0]!.processed_event_id,before[0]!.processed_event_id);
  await migrated.runtime.close();const restarted=await f.make(),again:ActivityUpdate[]=[];
  await restarted.runtime.replayActivity(restarted.source,async packet=>{again.push(packet);});assert.deepEqual(again,after);
  assert.deepEqual(f.errors,[]);
});


test('activity ledger reconnect after runtime restart replays each changed card at its newest revision and isolates principals',async t=>{
  const f=await fixture(t,true),first=await f.make(),received:ActivityUpdate[]=[];
  const disconnect=await first.runtime.watchActivityLedger(first.source,async packet=>{received.push(packet);},error=>f.errors.push(error));
  const accepted=await first.runtime.submit(f.raw('ledger-before-disconnect'),first.source,'session',true);
  const processed=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));f.send('run-1',{event:'tool.started',public_intent:'检查断线补发'});
  await until(()=>received.some(packet=>packet.card.summary==='检查断线补发'));
  disconnect();const cursor=received.at(-1)!.ledger_seq!;assert.ok(Number.isSafeInteger(cursor));
  const alreadyReceived=structuredClone(received);
  for(let value=1;value<=3;value++)f.send('run-1',{event:'tool.progress',progress:value,total:3});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',processed))?.state==='completed');
  await first.admission.drainEvents('run-1');
  const foreignSource=await first.runtime.authenticate('foreign-fixture');
  const foreign=await first.runtime.submit({...f.raw('foreign-ledger'),device_id:'foreign-phone'},foreignSource,'foreign-session',true);
  await until(()=>f.streams.has('run-2'));f.send('run-2',{event:'tool.started',public_intent:'其他主体的任务'});
  f.send('run-2',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',processed))?.state==='completed'&&
    (await first.admission.readOnly('foreign','foreign-session',foreign.processed_event.processed_event_id))?.state==='completed');
  await first.admission.drainEvents('run-1');await first.admission.drainEvents('run-2');
  const expected:ActivityUpdate[]=[],foreignExpected:ActivityUpdate[]=[],ownerHead:ActivityUpdate[]=[],foreignHead:ActivityUpdate[]=[];
  await first.runtime.replayActivity(first.source,async packet=>{ownerHead.push(packet);});
  await first.runtime.replayActivity(foreignSource,async packet=>{foreignHead.push(packet);});
  assert.equal(ownerHead.length,1);assert.equal(foreignHead.length,1);
  const stopExpected=await first.runtime.watchActivityLedger(first.source,async packet=>{expected.push(packet);},error=>f.errors.push(error),undefined,cursor);
  await until(()=>expected.at(-1)?.ledger_seq===ownerHead.at(-1)?.card.revision);stopExpected();
  const stopForeignExpected=await first.runtime.watchActivityLedger(foreignSource,async packet=>{foreignExpected.push(packet);},error=>f.errors.push(error),undefined,0);
  await until(()=>foreignExpected.at(-1)?.ledger_seq===foreignHead.at(-1)?.card.revision);stopForeignExpected();
  assert.deepEqual(received,alreadyReceived,'disconnected devices receive no later callbacks');
  assert.ok(foreignExpected.length>0);assert.deepEqual(expected.at(-1)!.card,ownerHead.at(-1)!.card);
  assert.ok(expected.every(packet=>packet.processed_event_id===processed&&packet.ledger_seq!>cursor));
  await first.runtime.close();
  const restarted=await f.make(),reconnected:ActivityUpdate[]=[],foreignReconnected:ActivityUpdate[]=[];
  const stop=await restarted.runtime.watchActivityLedger(restarted.source,async packet=>{reconnected.push(packet);},error=>f.errors.push(error),undefined,cursor);
  scope(t).defer(stop);await until(()=>reconnected.length>=expected.length);
  assert.deepEqual(reconnected,expected,'restart preserves the missed newest revision, without repeating the received cursor');
  assert.ok(reconnected.every((packet,n)=>n===0||packet.ledger_seq!>reconnected[n-1]!.ledger_seq!));
  const foreignAgain=await restarted.runtime.authenticate('foreign-fixture');
  const stopForeign=await restarted.runtime.watchActivityLedger(foreignAgain,async packet=>{foreignReconnected.push(packet);},error=>f.errors.push(error),undefined,0);
  scope(t).defer(stopForeign);await until(()=>foreignReconnected.length>=foreignExpected.length);
  assert.deepEqual(foreignReconnected,foreignExpected);
  assert.ok(foreignReconnected.every(packet=>packet.processed_event_id===foreign.processed_event.processed_event_id));
  assert.deepEqual(reconnected,expected,'another principal reconnect cannot publish into this device stream');
  assert.deepEqual(f.errors,[]);
});

for(const [outcome,expected] of [['completed','succeeded'],['failed','failed'],['timeout','unknown']] as const)
test(`background delegation opens on subagent.start, settles ${expected} without delegate_task poisoning, and skips reply-only R2 cards`,async t=>{
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  scope(t).defer(()=>stop());
  const accepted=await first.runtime.submit(f.raw(`bg-delegate-${outcome}`),first.source,'session',true);
  const d1=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));
  await first.admission.observeHook({hook:'pre_llm_call',payload:{session_id:'session',turn_id:'turn-1',task_id:'root',
    input_sha256:sha256((await nativeRunInput(accepted.processed_event,f.storage)).input)}});
  await first.admission.observeHook({hook:'subagent_start',payload:{parent_session_id:'session',parent_turn_id:'turn-1',
    parent_subagent_id:'root',child_session_id:'child-session',child_subagent_id:'child'}});
  f.children.set('child-session',{id:'child-session',ended_at:null,end_reason:null});
  f.send('run-1',{event:'tool.started',tool:'delegate_task',tool_call_id:'del-call'});
  await first.runtime.capabilityCall('receipt',{tool_name:'delegate_task',args:{goal:'检查 Mac 磁盘',mode:'background'},
    task_id:'root',tool_call_id:'del-call',turn_id:'turn-1',api_request_id:'req-1',session_id:'session',
    duration_ms:1,status:'success',error_type:null,error_message:null,result:'{"status":"dispatched"}'});
  await until(async()=>{
    const dbPath=join(f.storage.root,'activity-journal','activity-journal.sqlite');
    if(!existsSync(dbPath))return false;
    const db=new DatabaseSync(dbPath,{readOnly:true});
    try{return !!db.prepare("SELECT 1 FROM events WHERE kind='activity' AND json_extract(event,'$.payload.args[0].tool')='delegate_task'").get();}finally{db.close();}
  });
  await first.runtime.reconcileActivities();
  assert.equal(packets.length,0,'non-owner-work delegate_task alone must not open a card');
  const r1Ledger=await first.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:'run-1'});
  assert.equal(r1Ledger.find(row=>row.tool==='delegate_task')?.owner_facts,false);
  f.send('run-1',{event:'subagent.start',subagent_id:'child',child_session_id:'child-session',goal:'检查 Mac 磁盘'});
  await until(()=>packets.at(-1)?.processed_event_id===d1&&packets.at(-1)?.card.state==='running');
  f.send('run-1',{event:'tool.completed',tool:'delegate_task',tool_call_id:'del-call'});
  f.send('run-1',{event:'tool.started',tool:'mcp__platform_ts__paios_open_reply',tool_call_id:'open-1'});
  f.send('run-1',{event:'tool.completed',tool:'mcp__platform_ts__paios_open_reply',tool_call_id:'open-1'});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',d1))?.state==='completed');
  await first.admission.drainEvents('run-1');
  assert.equal(packets.at(-1)?.card.state,'running');
  await first.admission.observeHook({hook:'pre_llm_call',payload:{session_id:'child-session',turn_id:'child-turn-1',task_id:'child'}});
  await first.runtime.capabilityCall('receipt',{tool_name:'skill_view',args:{name:'mac-ops'},
    task_id:'child',tool_call_id:'child-skill-view',turn_id:'child-turn-1',api_request_id:'req-child-1',session_id:'child-session',
    duration_ms:1,status:'success',error_type:null,error_message:null,result:'{"content":"mac-ops skill"}'});
  await first.runtime.capabilityCall('receipt',{tool_name:'execute_code',args:{code:'print(1/0)'},
    task_id:'child',tool_call_id:'child-exec-fail',turn_id:'child-turn-1',api_request_id:'req-child-2',session_id:'child-session',
    duration_ms:1,status:'failed',error_type:'ZeroDivisionError',error_message:'division by zero',result:''});
  await first.runtime.capabilityCall('receipt',{tool_name:'execute_code',args:{code:'print(5133)'},
    task_id:'child',tool_call_id:'child-exec-ok',turn_id:'child-turn-1',api_request_id:'req-child-3',session_id:'child-session',
    duration_ms:1,status:'success',error_type:null,error_message:null,result:'{"stdout":"5133"}'});
  await first.runtime.capabilityCall('receipt',{tool_name:'terminal',args:{command:'df -h'},
    task_id:'child',tool_call_id:'child-term',turn_id:'child-turn-1',api_request_id:'req-child-4',session_id:'child-session',
    duration_ms:1,status:'success',error_type:null,error_message:null,result:'{"stdout":"15G"}'});
  await first.runtime.reconcileActivities();
  const afterChildNative=await first.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:'run-1'});
  const childStubs=afterChildNative.filter(row=>row.task_id==='child');
  assert.deepEqual(childStubs.map(row=>row.tool),['skill_view','execute_code','execute_code','terminal']);
  assert.ok(childStubs.every(row=>row.child_id==='child'&&row.owner_facts===false&&row.receipt.status.reason_code==='CAPABILITY_NATIVE_UNVERIFIED'));
  assert.deepEqual(first.runtime.capabilityGateway.ownerRecords(afterChildNative),[]);
  assert.ok(packets.every(packet=>packet.card.state==='running'),'child native stubs must not turn running card to unknown or partial');
  assert.equal(packets.at(-1)?.card.items[0]?.state,'running');
  await first.runtime.activityStopped({run_id:'run-1',child_session_id:'child-session',status:outcome,duration_ms:1500});
  await until(()=>packets.at(-1)?.card.state===expected);
  assert.equal(packets.at(-1)!.card.items[0]!.state,expected);
  if(outcome!=='completed'){assert.deepEqual(f.errors,[]);return;}
  await first.runtime.capabilityGateway.ledger.admit({principal_id:'owner',run_id:'run-1'},
    {task_id:'child',tool_call_id:'child-archive',tool_name:'agent_run_archive',args:{},source:'agent-run:archive',child_id:'child'},
    receipt('succeeded',{content:[{key:'raw_ref',text:'raw:child',provenance:'observed'}]}));
  await first.runtime.reconcileActivities();
  assert.equal(packets.at(-1)?.card.state,'succeeded');
  assert.equal(packets.at(-1)!.card.items[0]!.state,'succeeded');
  assert.ok(packets.every(packet=>packet.card.state!=='unknown'&&packet.card.state!=='partial'));

  const scheduled=await first.runtime.authenticate('scheduled-fixture');
  const submitWake=async(unit:string)=>{
    const key=digest(['default','session',unit]);
    await f.storage.publish('native-completion-events',key,Buffer.from(canonical({principal_id:'owner',session_id:'session',
      origin_processed_event_id:d1,run_id:'run-1',native_session_id:'session',profile:'default',unit,native_row_id:1,
      captured_at:new Date().toISOString(),child_ids:['child']})));
    return first.runtime.submit({schema_version:EVENT_SCHEMA,event_id:`native-completion:${key}`,captured_at:new Date().toISOString(),
      device_id:scheduled.device_id,device_type:scheduled.device_type,source:{channel:scheduled.channel},media_type:'app_event',
      mime:'application/json',representation:'uploaded_original',payload:Buffer.from(canonical({kind:'capability_result',
        origin_processed_event_id:d1,native_completion:{key,unit}}))},scheduled,'session',false);
  };
  const wake1=await submitWake('deleg_11223344'),d2=wake1.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-2'));
  await first.admission.observeHook({hook:'pre_llm_call',payload:{session_id:'session',turn_id:'turn-2',task_id:'root-2',
    input_sha256:sha256((await nativeRunInput(wake1.processed_event,f.storage)).input)}});
  const r2Start={event:'tool.started',run_id:'run-2',timestamp:Date.now()/1000,tool:'mcp__platform_ts__paios_open_reply',tool_call_id:'open-2'};
  ((f.runs.get('run-2')!.activity_events??=[]) as Record<string,unknown>[]).push(r2Start);
  f.send('run-2',r2Start);
  await first.runtime.capabilityCall('receipt',{tool_name:'mcp__platform_ts__paios_open_reply',args:{reply_mode:'text'},
    task_id:'root-2',tool_call_id:'open-2',turn_id:'turn-2',api_request_id:'req-2',session_id:'session',
    duration_ms:1,status:'success',error_type:null,error_message:null,result:{status:'opened',error_code:null}});
  f.send('run-2',{event:'tool.completed',tool:'mcp__platform_ts__paios_open_reply',tool_call_id:'open-2'});
  f.send('run-2',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',d2))?.state==='completed');
  await first.admission.drainEvents('run-2');await first.runtime.reconcileActivities();
  const r2Ledger=await first.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:'run-2'});
  assert.ok(r2Ledger.some(row=>row.tool==='delegate_task')&&r2Ledger.some(row=>row.tool==='mcp__platform_ts__paios_open_reply'));
  assert.ok(packets.every(packet=>packet.processed_event_id===d1),'reply-only R2 must not publish a second card');
  const beforeRestart:ActivityUpdate[]=[];await first.runtime.replayActivity(first.source,async packet=>{beforeRestart.push(packet);});
  assert.deepEqual(beforeRestart.map(packet=>[packet.processed_event_id,packet.card.state]),[[d1,'succeeded']]);
  const storedBefore=await readActivityCards(f.storage.root);
  assert.deepEqual(Object.keys(storedBefore),[digest(['owner','session',d1])]);
  assert.equal(storedBefore[digest(['owner','session',d1])]!.state,'succeeded');

  stop();await first.runtime.close();
  const restarted=await f.make(),afterRestart:ActivityUpdate[]=[];
  await restarted.runtime.reconcileActivities();
  await restarted.runtime.replayActivity(restarted.source,async packet=>{afterRestart.push(packet);});
  assert.deepEqual(afterRestart.map(packet=>[packet.processed_event_id,packet.card.state]),[[d1,'succeeded']]);

  // An R2 that also runs an owner-work tool opens its own card as today.
  const scheduled2=await restarted.runtime.authenticate('scheduled-fixture');
  const key3=digest(['default','session','deleg_55667788']);
  await f.storage.publish('native-completion-events',key3,Buffer.from(canonical({principal_id:'owner',session_id:'session',
    origin_processed_event_id:d1,run_id:'run-1',native_session_id:'session',profile:'default',unit:'deleg_55667788',native_row_id:2,
    captured_at:new Date().toISOString(),child_ids:['child']})));
  const wake2=await restarted.runtime.submit({schema_version:EVENT_SCHEMA,event_id:`native-completion:${key3}`,captured_at:new Date().toISOString(),
    device_id:scheduled2.device_id,device_type:scheduled2.device_type,source:{channel:scheduled2.channel},media_type:'app_event',
    mime:'application/json',representation:'uploaded_original',payload:Buffer.from(canonical({kind:'capability_result',
      origin_processed_event_id:d1,native_completion:{key:key3,unit:'deleg_55667788'}}))},scheduled2,'session',false);
  const d3=wake2.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-3'));
  f.send('run-3',{event:'tool.started',tool:'mcp__platform_ts__paios_open_reply',tool_call_id:'open-3'});
  f.send('run-3',{event:'tool.started',tool:'cronjob_manage',tool_call_id:'cron-3'});
  f.send('run-3',{event:'tool.completed',tool:'cronjob_manage',tool_call_id:'cron-3'});
  f.send('run-3',{event:'run.completed'});
  await until(async()=>(await restarted.admission.readOnly('owner','session',d3))?.state==='completed');
  await restarted.admission.drainEvents('run-3');
  const withWork:ActivityUpdate[]=[];await restarted.runtime.replayActivity(restarted.source,async packet=>{withWork.push(packet);});
  assert.deepEqual(withWork.map(packet=>[packet.processed_event_id,packet.card.state]),[[d1,'succeeded'],[d3,'succeeded']]);
  assert.deepEqual(f.errors,[]);
});

test('runtime-registered package tool with owner_facts: false opens no card and stays out of ownerRecords',async t=>{
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  scope(t).defer(()=>stop());
  const tool='mcp__yimi_shared__custom_pkg__silent_step';
  first.runtime.capabilityGateway.tools.set(tool,{package:'custom-pkg',server:'custom_pkg',name:'silent_step',
    scopes:['owner'],effect:'workspace',owner_facts:false,retry:'forbidden',principal_id:'owner',transport_name:tool});
  const accepted=await first.runtime.submit(f.raw('dynamic-non-owner-work'),first.source,'session',true);
  const d1=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));
  await first.admission.observeHook({hook:'pre_llm_call',payload:{session_id:'session',turn_id:'turn-1',task_id:'root',
    input_sha256:sha256((await nativeRunInput(accepted.processed_event,f.storage)).input)}});
  const started={event:'tool.started',run_id:'run-1',timestamp:Date.now()/1000,tool,tool_call_id:'dyn-1'};
  ((f.runs.get('run-1')!.activity_events??=[]) as Record<string,unknown>[]).push(started);
  f.send('run-1',started);
  await first.runtime.capabilityCall('receipt',{tool_name:tool,args:{},task_id:'root',tool_call_id:'dyn-1',turn_id:'turn-1',
    api_request_id:'req-1',session_id:'session',duration_ms:1,status:'success',error_type:null,error_message:null,
    result:{structuredContent:receipt('succeeded')}});
  f.send('run-1',{event:'tool.completed',tool,tool_call_id:'dyn-1'});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',d1))?.state==='completed');
  await first.admission.drainEvents('run-1');await first.runtime.reconcileActivities();
  assert.equal(packets.length,0,'runtime-registered owner_facts:false tool must not open a card');
  const replayed:ActivityUpdate[]=[];await first.runtime.replayActivity(first.source,async packet=>{replayed.push(packet);});
  assert.deepEqual(replayed,[]);
  assert.deepEqual(await readActivityCards(f.storage.root),{});
  const ledger=await first.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:'run-1'});
  assert.equal(ledger.length,1);
  assert.equal(ledger[0]!.tool,tool);
  assert.equal(ledger[0]!.owner_facts,false);
  assert.deepEqual(first.runtime.capabilityGateway.ownerRecords(ledger),[]);
  assert.deepEqual(f.errors,[]);
});

for(const tool of ['cronjob_manage','paios_schedule'] as const)
test(`direct ${tool}(action="create") opens a card and settles succeeded without native stub poisoning`,async t=>{
  const f=await fixture(t),first=await f.make(),packets:ActivityUpdate[]=[];
  const stop=await first.runtime.watchActivity(first.source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  scope(t).defer(()=>stop());
  const accepted=await first.runtime.submit(f.raw(`direct-${tool}`),first.source,'session',true);
  const d1=accepted.processed_event.processed_event_id;
  await until(()=>f.streams.has('run-1'));
  await first.admission.observeHook({hook:'pre_llm_call',payload:{session_id:'session',turn_id:'turn-1',task_id:'root',
    input_sha256:sha256((await nativeRunInput(accepted.processed_event,f.storage)).input)}});
  f.send('run-1',{event:'tool.started',tool,tool_call_id:'sched-1'});
  await until(()=>packets.at(-1)?.processed_event_id===d1&&packets.at(-1)?.card.state==='running');
  if(tool==='cronjob_manage'){
    await first.runtime.capabilityCall('receipt',{tool_name:'cronjob_manage',args:{action:'create',name:'test-reminder'},
      task_id:'root',tool_call_id:'sched-1',turn_id:'turn-1',api_request_id:'req-1',session_id:'session',
      duration_ms:1,status:'success',error_type:null,error_message:null,result:'{"ok":true}'});
    const ledger=await first.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:'run-1'});
    assert.equal(ledger.length,1);
    assert.equal(ledger[0]!.owner_facts,false);
    assert.equal(ledger[0]!.receipt.effects[0]?.kind,'owner_data');
    assert.deepEqual(first.runtime.capabilityGateway.ownerRecords(ledger),[]);
  }
  f.send('run-1',{event:'tool.completed',tool,tool_call_id:'sched-1'});
  f.send('run-1',{event:'run.completed'});
  await until(async()=>(await first.admission.readOnly('owner','session',d1))?.state==='completed');
  await first.admission.drainEvents('run-1');await first.runtime.reconcileActivities();
  assert.equal(packets.at(-1)?.card.state,'succeeded');
  assert.ok(packets.every(packet=>packet.card.state!=='unknown'&&packet.card.state!=='partial'));
  const replayed:ActivityUpdate[]=[];await first.runtime.replayActivity(first.source,async packet=>{replayed.push(packet);});
  assert.deepEqual(replayed.map(packet=>[packet.processed_event_id,packet.card.state]),[[d1,'succeeded']]);
  const stored=await readActivityCards(f.storage.root);
  assert.equal(stored[digest(['owner','session',d1])]?.state,'succeeded');
  assert.deepEqual(f.errors,[]);
});

test('audit P0-1: delegate offer sweep withdraws confirmed PAIRED_DEVICE_REVOKED offer and unblocks queued offers while retaining transient failures',async t=>{
  const f=await fixture(t,true),{runtime,admission,source}=await f.make(),foreign=await runtime.authenticate('foreign-fixture');
  const logged:unknown[][]=[];t.mock.method(console,'error',(...args:unknown[])=>{logged.push(args);});
  const a1=await runtime.submit({...f.raw('revoked-owner'),device_id:'foreign-phone'},foreign,'foreign-session',true);
  const a2=await runtime.submit(f.raw('healthy-owner'),source,'owner-session',true);
  await until(()=>f.streams.has('run-1')&&f.streams.has('run-2'));
  const e1=admission.find('run-1')!,e2=admission.find('run-2')!;
  await admission.observeHook({hook:'pre_llm_call',payload:{session_id:'foreign-session',turn_id:'turn-f',task_id:'root',
    input_sha256:sha256((await nativeRunInput(a1.processed_event,f.storage)).input)}});
  await admission.observeHook({hook:'pre_llm_call',payload:{session_id:'owner-session',turn_id:'turn-o',task_id:'root',
    input_sha256:sha256((await nativeRunInput(a2.processed_event,f.storage)).input)}});
  const nowNs=()=>process.hrtime.bigint().toString();
  const activeCall={session_id:'owner-session',turn_id:'turn-o',task_id:'root',tool_call_id:'slot-holder',args:{goal:'active'},delegate_pool:{capacity:1,active:[] as string[],observed_at_ns:nowNs()}};
  assert.equal((await admission.admitNativeDelegate(e2,activeCall,1,'default')).action,'allow');
  const cRevoked={session_id:'foreign-session',turn_id:'turn-f',task_id:'root',tool_call_id:'q-revoked',args:{goal:'revoked'},delegate_pool:{capacity:1,active:[] as string[],observed_at_ns:nowNs()}};
  const qRevoked=await admission.admitNativeDelegate(e1,cRevoked,1,'default');assert.equal(qRevoked.action,'queue');
  await admission.observeNativeSpawn({...cRevoked,status:'blocked',result:JSON.stringify({error:JSON.stringify({status:'queued',...qRevoked})})},e1.native_binding,true);
  const cHealthy={session_id:'owner-session',turn_id:'turn-o',task_id:'root',tool_call_id:'q-healthy',args:{goal:'healthy'},delegate_pool:{capacity:1,active:[] as string[],observed_at_ns:nowNs()}};
  const qHealthy=await admission.admitNativeDelegate(e2,cHealthy,1,'default');assert.equal(qHealthy.action,'queue');
  await admission.observeNativeSpawn({...cHealthy,status:'blocked',result:JSON.stringify({error:JSON.stringify({status:'queued',...qHealthy})})},e2.native_binding,true);
  await admission.observeNativeSpawn({...activeCall,status:'blocked',result:{}},e2.native_binding);
  f.send('run-1',{event:'run.completed'});f.send('run-2',{event:'run.completed'});
  await until(async()=>(await admission.readOnly('foreign','foreign-session',a1.processed_event.processed_event_id))?.state==='completed'&&
    (await admission.readOnly('owner','owner-session',a2.processed_event.processed_event_id))?.state==='completed');
  let transientOnce=true;
  f.sourceAuthority.scheduled=async(principal?:string)=>{
    if(principal==='foreign')throw Object.assign(new Error('PAIRED_DEVICE_REVOKED'),{code:'PAIRED_DEVICE_REVOKED',status:403});
    if(transientOnce){transientOnce=false;throw new ContractError('SCHEDULE_OWNER_REQUIRED',403);}
    return f.sourceAuthority.authenticate('scheduled-fixture');
  };
  // First sweep withdraws revoked head offer and promotes healthy offer, retaining healthy on transient failure.
  await runtime.reconcileDelegations();
  assert.equal(f.runs.size,2);
  assert.ok(logged.some(args=>args[0]==='DELEGATE_OFFER_RECONCILE_FAILED'&&args[1]==='SCHEDULE_OWNER_REQUIRED'));
  const poolAfterFirst=JSON.parse(Buffer.from(await f.storage.read('delegate-pool',digest('native-delegate-pool'))).toString());
  assert.deepEqual(poolAfterFirst.queue.map((row:{queue_id:string})=>row.queue_id),[qHealthy.queue_id]);
  // Next sweep delivers the retained healthy offer cleanly.
  await runtime.reconcileDelegations();
  await until(()=>f.runs.size===3);
  assert.equal(f.runs.get('run-3')!.session_id,'owner-session');
});

test('audit P1-4: fast terminal state waits for failing live activity write before replaying snapshot and preserves missed on replay failure',async t=>{
  const f=await fixture(t),{runtime,source}=await f.make(),packets:ActivityUpdate[]=[],logged:unknown[][]=[];
  t.mock.method(console,'error',(...args:unknown[])=>{logged.push(args);});
  const append=ActivityJournal.prototype.appendActivity,entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let failLive=true,failSnapshotOnce=true;
  t.mock.method(ActivityJournal.prototype,'appendActivity',async function(this:ActivityJournal,input:Parameters<typeof append>[0]){
    if(input.payload.action==='event'&&(input.payload.args[0] as {event:string}).event==='tool.started'){
      if(input.payload.source==='native_event'&&failLive){failLive=false;entered.resolve();await release.promise;throw new Error('SYNTHETIC_LIVE_RACE_FAIL');}
      if(input.payload.source==='native_snapshot'&&failSnapshotOnce){failSnapshotOnce=false;throw new Error('SYNTHETIC_SNAPSHOT_RETRY');}
    }
    return append.call(this,input);
  });
  const stop=await runtime.watchActivity(source,async packet=>{packets.push(packet);},error=>f.errors.push(error));
  scope(t).defer(stop);
  await runtime.submit(f.raw('race-terminal-snapshot'),source,'session',true);await until(()=>f.streams.has('run-1'));
  const started={event:'tool.started',run_id:'run-1',timestamp:Date.now()/1000,tool_call_id:'race-tool'};
  ((f.runs.get('run-1')!.activity_events??=[]) as Record<string,unknown>[]).push(started);
  f.send('run-1',started);await entered.promise;
  // Terminal arrives BEFORE the live tool.started write rejects.
  f.send('run-1',{event:'run.completed'});
  release.resolve();
  await until(()=>logged.some(args=>/SYNTHETIC_SNAPSHOT_RETRY/.test(String(args.join(' ')))));
  assert.equal(packets.length,0,'failed snapshot replay must not prematurely settle card');
  // Re-invoke terminal settlement or reconcile now that snapshot write succeeds; missed was not lost.
  await runtime.reconcileActivities();
  await until(()=>packets.at(-1)?.card.state==='succeeded');
  assert.deepEqual(f.errors,[]);
});
