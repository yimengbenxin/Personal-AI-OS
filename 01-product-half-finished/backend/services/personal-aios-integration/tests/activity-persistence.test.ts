import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {chmod,copyFile,symlink,writeFile,mkdir,mkdtemp,readFile,readdir,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ActivityJournalReplay,ActivityProjection,type ActivityItem,type ActivitySaved} from '../src/activity.ts';
import {ActivityJournal,type ActivityJournalEvent} from '../src/activity-journal.ts';
import {ActivityHistory,readActivityCards} from '../src/activity-history.ts';
import {ReceiptLedger,type ReceiptRecord} from '../src/capability/ledger.ts';
import {ActivityReferences,PENDING_RESULTS_ENDED} from '../src/activity-references.ts';
import {VoiceConfirmations} from '../src/voiceprint/confirmation.ts';
import {RunAdmission} from '../src/admission.ts';
import {AdmissionHooks,type ChildRoot} from '../src/admission-hooks.ts';
import {OutputTargetAuthority} from '../src/routing.ts';
import {callAudioSource} from '../src/archive.ts';
import {CONVERSATION_RESET_CUTOFF} from '../src/archive-conversation-reset.ts';
import {resetIntegrationConversation} from '../src/conversation-reset.ts';
import {WorkRecords,readRunBinding,readRunTerminal,WORK_RUN_RECORDS_SCHEMA_VERSION} from '../src/activity-journal-entry.ts';
import {handoffWorkId,readHandoffCompletion,readSessionOwner,requestWorkId,runWorkId,sessionWorkId,workerWorkId,writeHandoffCompletion,writeSessionOwner} from '../src/work-record.ts';
import {ScopeStore} from '../src/capability/consent/scope-store.ts';
import {meetingRuns} from '../src/meeting/history.ts';
import type {ProcessedEvent} from '../src/contracts.ts';
import {receipt} from '../../../../../capability/sdk/ts/receipt.ts';
import {EVENT_SCHEMA,canonical,digest,sha256} from '../src/contracts.ts';
import {HermesClient,NATIVE_RUN_SHAPE_SHA256,type NativeRunEvent} from '../src/hermes-client.ts';
import {PosixStorage} from '../src/storage.ts';
import {openOwnerDatabase} from '../src/owner-db.ts';

const events=JSON.parse(readFileSync(new URL('./fixtures/activity-persistence-events.json',import.meta.url),'utf8')) as
  {staged:NativeRunEvent[];native:NativeRunEvent[]};
const base=Date.parse('2026-10-19T16:28:00.000Z');
const start:NativeRunEvent={event:'tool.started',run_id:'run-test',timestamp:base/1000,tool_call_id:'tool-test'};
function projection(t:test.TestContext,saved?:ActivitySaved){
  const value=new ActivityProjection('owner','session-test','processed-test',()=>{},()=>base+120000,saved);
  t.after(()=>value.close());return value;
}
/** A whole journal at once, through the replay the history feeds one event at a time; each card state on the way. */
function projectActivityJournal(events:readonly ActivityJournalEvent[],facts:ReadonlyMap<number,readonly ReceiptRecord[]>){
  const updates:{seq:number;packet:ActivitySaved['packet']}[]=[];
  if(!events.length)return {updates};
  const replay=new ActivityJournalReplay(events);
  for(const event of events){replay.apply(event,facts.get(event.seq));
    if(replay.saved?.packet.ledger_seq===event.seq)updates.push({seq:event.seq,packet:structuredClone(replay.saved.packet)});}
  return {...(replay.saved?{saved:replay.saved}:{}),updates};
}
async function factsOf(references:ActivityReferences,events:readonly ActivityJournalEvent[]){
  const step=references.facts(),facts=new Map<number,readonly ReceiptRecord[]>();
  for(const event of events){const value=await step(event);if(value)facts.set(event.seq,value);}
  return facts;
}
function roundTrip(value:ActivityProjection){
  const saved=value.snapshot()!;assert.ok(saved);
  const decoded=JSON.parse(canonical(saved)) as ActivitySaved;
  assert.deepEqual(decoded,saved);return decoded;
}

test('activity journal migrates old cards once and resumes a principal-scoped sequence after restart',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-journal-'));
  const storage=new PosixStorage(directory),old=projection(t);old.event(start);old.settle('completed');
  const saved=roundTrip(old),legacy={...saved,principal:'owner'};
  await storage.replace('activity-cards',digest('legacy'),Buffer.from(canonical(legacy)));
  let journal=new ActivityJournal({directory,storage,now:()=>base+120000});
  t.after(async()=>{journal.close();await rm(directory,{recursive:true,force:true});});
  await journal.initialize();
  const imported=journal.events('owner');
  assert.equal(imported.length,1);
  assert.ok(imported[0]!.seq>saved.packet.card.revision);
  const identity={event_id:'receipt:owner:one',principal:'owner',card_id:saved.packet.card.id,occurred_at:new Date(base).toISOString()};
  const reference={...identity,kind:'receipt_ref' as const,ref:{run_id:'run-test',receipt_id:'receipt-one'}};
  const first=await journal.appendReference(reference);
  assert.equal((await journal.appendReference(reference)).seq,first.seq);
  await assert.rejects(journal.appendReference({...reference,ref:{...reference.ref,receipt_id:'different'}}),{code:'ACTIVITY_JOURNAL_EVENT_CONFLICT'});
  await journal.appendReference({...reference,event_id:'receipt:other:one',principal:'other'});
  journal.close();journal=new ActivityJournal({directory,storage,now:()=>base+120000});
  await journal.initialize();
  assert.deepEqual(journal.events('owner',imported[0]!.seq).map(event=>event.seq),[first.seq]);
  assert.equal(journal.events('owner').filter(event=>event.kind==='legacy_import').length,1);
  assert.equal(journal.events('other').length,1);
});

test('a rollback without export preserves cards changed or created after the initial import',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-live-rollback-')),storage=new PosixStorage(directory);
  const key=digest(['owner','session-test','processed-test']),old=projection(t);
  old.event(start);
  await storage.replace('activity-cards',key,Buffer.from(canonical({...old.snapshot(),principal:'owner'})));
  const make=()=>new ActivityHistory(storage,()=>async()=>undefined,()=>{});
  let history=make();
  t.after(async()=>{await history.close();await rm(directory,{recursive:true,force:true});});
  await history.initialize();await history.close();
  const db=new DatabaseSync(join(directory,'activity-journal','activity-journal.sqlite'));
  db.prepare("DELETE FROM meta WHERE key='legacy_seen'").run();db.close();

  old.settle('completed',base+130000);
  await storage.replace('activity-cards',key,Buffer.from(canonical({...old.snapshot(),principal:'owner'})));
  const added=new ActivityProjection('other','other-session','other-processed',()=>{},()=>base+140000);
  added.event(start);added.settle('failed',base+140000);
  await storage.replace('activity-cards',digest(['other','other-session','other-processed']),
    Buffer.from(canonical({...added.snapshot(),principal:'other'})));added.close();

  history=make();await history.initialize();
  assert.equal(history.view('owner','session-test','processed-test').card?.state,'succeeded');
  assert.equal(history.view('other','other-session','other-processed').card?.state,'failed');
  const revisions=[history.view('owner','session-test','processed-test').card!.revision,
    history.view('other','other-session','other-processed').card!.revision];
  await history.close();history=make();await history.initialize();
  assert.deepEqual([history.view('owner','session-test','processed-test').card!.revision,
    history.view('other','other-session','other-processed').card!.revision],revisions);
});

test('rollback export imports changed and new legacy cards once on the next upgrade',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-rollback-')),storage=new PosixStorage(directory);
  const make=()=>new ActivityHistory(storage,()=>async()=>undefined,()=>{});
  let history=make();
  t.after(async()=>{await history.close();await rm(directory,{recursive:true,force:true});});
  const view=history.view('owner','session-test','processed-test');
  await history.mutate(view,'native_event','event',[start],base+120000);
  assert.deepEqual(await history.exportLegacy(),{cards:1});await history.close();
  const key=digest(['owner','session-test','processed-test']);
  const exported=JSON.parse(Buffer.from(await storage.read('activity-cards',key)).toString());
  const old=new ActivityProjection('owner','session-test','processed-test',()=>{},()=>base+130000,exported);
  old.settle('completed',base+130000);
  await storage.replace('activity-cards',key,Buffer.from(canonical({...old.snapshot(),principal:'owner'})));old.close();
  const newOld=new ActivityProjection('other','other-session','other-processed',()=>{},()=>base+140000);
  newOld.event(start);newOld.settle('failed',base+140000);
  await storage.replace('activity-cards',digest(['other','other-session','other-processed']),
    Buffer.from(canonical({...newOld.snapshot(),principal:'other'})));newOld.close();
  history=make();await history.initialize();
  assert.equal(history.view('owner','session-test','processed-test').card?.state,'succeeded');
  assert.equal(history.view('other','other-session','other-processed').card?.state,'failed');
  const ownerRevision=history.view('owner','session-test','processed-test').card!.revision;
  const otherRevision=history.view('other','other-session','other-processed').card!.revision;
  assert.deepEqual(await history.exportLegacy(),{cards:2});await history.close();
  history=make();await history.initialize();
  assert.equal(history.view('owner','session-test','processed-test').card!.revision,ownerRevision);
  assert.equal(history.view('other','other-session','other-processed').card!.revision,otherRevision);
});

test('an interrupted rollback export is not imported as an old-version change',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-rollback-failed-')),storage=new PosixStorage(directory);
  const make=()=>new ActivityHistory(storage,()=>async()=>undefined,()=>{});
  let history=make();
  t.after(async()=>{await history.close();await rm(directory,{recursive:true,force:true});});
  const first=history.view('owner','session-test','processed-test'),second=history.view('other','session','processed');
  await history.mutate(first,'native_event','event',[start],base+120000);await history.mutate(second,'native_event','event',[start],base+120000);
  await history.exportLegacy();
  await history.mutate(first,'admission','settle',['completed',base+130000],base+130000);
  const revision=first.card!.revision,replace=storage.replace.bind(storage);let count=0;
  t.mock.method(storage,'replace',async(...args:Parameters<typeof replace>)=>{
    if(args[0]==='activity-cards'&&++count===2)throw new Error('EXPORT_INTERRUPTED');return replace(...args);
  });
  await assert.rejects(history.exportLegacy(),/EXPORT_INTERRUPTED/);await history.close();
  history=make();await history.initialize();
  assert.equal(history.view('owner','session-test','processed-test').card!.revision,revision);
  assert.equal(history.view('owner','session-test','processed-test').card!.state,'succeeded');
});
async function feed(value:ActivityProjection,activity:NativeRunEvent[],snapshot:boolean){
  const frames=snapshot?[{event:'run.snapshot',run_id:'run-test',timestamp:(base+120000)/1000,activity_events:activity,
    run:{schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:'/fixture',run_id:'run-test',status:'running'}}]:activity;
  const client=new HermesClient('http://127.0.0.1:1','synthetic-test-auth-value',10000,65536,undefined,async()=>
    new Response(frames.map(event=>`data: ${JSON.stringify(event)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}}));
  await client.events('run-test',event=>{value.event(event);roundTrip(value);});
}

test('cross-run receipt corrections keep poll identity and apply only after their reference sequence',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-via-')),storage=new PosixStorage(directory);
  const ledger=new ReceiptLedger(storage),journal=new ActivityJournal({directory,storage,now:()=>base});
  t.after(async()=>{journal.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  const binding={principal_id:'owner',run_id:'poll-run'},executor={principal_id:'owner',run_id:'executor-run'};
  const admit=(run:typeof binding,call:string,state:'running'|'unknown'|'succeeded',revision:number)=>ledger.admit(run,
    {task_id:run===binding?'delegate':'executor-task',tool_call_id:call,tool_name:'opaque',args:{}},
    receipt(state,{job:{id:'job-test',revision}}));
  const poll=await admit(binding,'poll','running',1),unknown=await admit(executor,'uncertain','unknown',2),
    success=await admit(executor,'corrected','succeeded',3);
  const identity={principal:'owner',card_id:`a:${digest(['owner','session-test','processed-test'])}`,
    session_id:'session-test',processed_event_id:'processed-test'};
  const events:ActivityJournalEvent[]=[];
  for(const [row,run] of [[poll,binding],[unknown,executor],[success,executor]] as const)
    events.push(await journal.appendReference({...identity,event_id:`reference:${row.id}`,kind:'receipt_ref',
      ref:{run_id:run.run_id,receipt_id:row.id,...(run===executor?{via_run_id:binding.run_id,via_receipt_id:poll.id}:{})}}));
  // facts() uses only these two ports; the authorities already contain the later result before replay begins.
  const references=new ActivityReferences({ledger,ownerRecords:(rows:ReceiptRecord[])=>rows} as ConstructorParameters<typeof ActivityReferences>[0]);
  const facts=await factsOf(references,events);
  assert.deepEqual(events.map(event=>facts.get(event.seq)!.map(row=>row.receipt.status.state)),[['running'],['unknown'],['succeeded']]);
  for(const event of events){
    const row=facts.get(event.seq)![0]!;
    assert.equal(row.id,poll.id);assert.equal(row.task_id,'delegate');assert.equal(row.tool_call_id,'poll');
  }
  assert.deepEqual(await factsOf(references,events.slice(0,2)),new Map([...facts].slice(0,2)));
  assert.deepEqual(await factsOf(references,journal.events('owner')),facts);
});

test('an identity decision before run admission survives binding and restart as one confirmation reference',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-pre-admission-')),storage=new PosixStorage(directory),ledger=new ReceiptLedger(storage);
  let binding:{run_id:string}|undefined;
  const admission={readOnly:async()=>binding,hookEntry:async()=>undefined,find:()=>binding} as unknown as RunAdmission;
  const instances:{history:ActivityHistory;confirmations:VoiceConfirmations}[]=[];
  t.after(async()=>{for(const item of instances){item.confirmations.close();await item.history.close();}
    await storage.close();await rm(directory,{recursive:true,force:true});});
  const make=()=>{
    let references:ActivityReferences;
    const notified=Promise.withResolvers<void>();
    const confirmations=new VoiceConfirmations(storage,{now:()=>base,onDecision:async reference=>{
      await references.confirmationChanged(reference);notified.resolve();},onNotificationError:notified.reject});
    const history=new ActivityHistory(storage,()=>references.facts(),()=>{});
    references=new ActivityReferences({history,storage,ledger,confirmations,admission,ownerRecords:rows=>rows,eligible:async()=>true,
      errandRun:async()=>{throw Error('this fixture has no errand');}});
    instances.push({history,confirmations});return {history,confirmations,references,notified:notified.promise};
  };
  const first=make(),identity={principal_id:'owner',processed_event_id:'processed-test',device_id:'phone'} as ProcessedEvent;
  const card=await first.confirmations.open(identity,'session-test');
  const {decision}=await first.confirmations.decide(card.confirmation_id,{principal_id:'owner',device_id:'phone'});
  await first.notified;
  assert.equal(first.history.has('owner','session-test','processed-test'),false);
  binding={run_id:'admitted-run'};
  await ledger.admit({principal_id:'owner',...binding},{task_id:'approval',tool_call_id:'call',tool_name:'opaque',args:{},phase:'waiting'},
    {...receipt('waiting',{next:{waiting_on:'owner',needs_confirmation:card.confirmation_id}}),
      work_items:[{id:'document',label:'检查资料',state:'waiting',effect_refs:[]}]});
  await first.references.recover();
  const view=first.history.view('owner','session-test','processed-test'),confirmation=view.events.find(event=>event.kind==='confirmation_ref');
  assert.equal(view.card!.state,'running');
  assert.equal(view.events.filter(event=>event.kind==='confirmation_ref').length,1);
  if(confirmation?.kind!=='confirmation_ref')assert.fail('expected confirmation reference');
  assert.deepEqual(confirmation.ref,{confirmation_id:card.confirmation_id});assert.equal(confirmation.occurred_at,decision.confirmed_at);
  const before=structuredClone(view.events),saved=view.snapshot();await first.history.close();first.confirmations.close();instances.shift();
  const restarted=make();await restarted.history.initialize();await restarted.references.recover();
  const restored=restarted.history.view('owner','session-test','processed-test');
  assert.deepEqual(restored.events,before);assert.deepEqual(restored.snapshot(),saved);
  await restarted.references.confirmationChanged({...identity,session_id:'session-test',confirmation_id:card.confirmation_id,run_id:binding.run_id});
  assert.deepEqual(restored.events,before);
});

test('restart recovery of many cards equals their step-by-step projection and rebuilds none of them',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-many-')),storage=new PosixStorage(directory),ledger=new ReceiptLedger(storage);
  const admission={readOnly:async(_principal:string,_session:string,processed:string)=>({run_id:processed.replace('processed','run')}),
    hookEntry:async()=>undefined,find:()=>({})} as unknown as RunAdmission;
  const histories:ActivityHistory[]=[];
  t.after(async()=>{for(const history of histories)await history.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  const make=()=>{
    let references:ActivityReferences,published=0;
    const history=new ActivityHistory(storage,()=>references.facts(),()=>{published++;});histories.push(history);
    references=new ActivityReferences({history,storage,ledger,admission,eligible:async()=>true,
      confirmations:{decisionReferences:async()=>[]} as unknown as VoiceConfirmations,
      ownerRecords:rows=>rows.filter(row=>row.owner_facts!==false),errandRun:async()=>{throw Error('this fixture has no errand');}});
    return {history,references,published:()=>published};
  };
  const live=make();
  for(let card=0;card<40;card++){
    const run=`run-${card}`,view=live.history.view('owner',`session-${card}`,`processed-${card}`);
    for(let n=0;n<12;n++){
      const state=n%4===3?'failed' as const:n%4===2?'running' as const:'succeeded' as const;
      // The first row is referenced before its card exists; every tenth run never gets a card. Neither reference has an update of its own.
      if(n===1&&card%10)await live.history.mutate(view,'native_event','event',[{...start,run_id:run}],base);
      await ledger.admit({principal_id:'owner',run_id:run},{task_id:`task-${n}`,tool_call_id:`call-${n}`,tool_name:'opaque',args:{},
        ...(n<3?{owner_facts:false as const}:{})},{...receipt(state),work_items:[{id:`item-${n}`,label:`第 ${n} 项`,state,effect_refs:[]}]});
      await live.references.refresh(view,run);
    }
  }
  const cards=(history:ActivityHistory)=>new Map([...history.views].map(([key,view])=>[key,view.snapshot()]));
  const saved=cards(live.history);await live.history.close();histories.shift();
  const restarted=make();await restarted.history.initialize();await restarted.references.recover();
  assert.deepEqual(cards(restarted.history),saved);assert.equal(restarted.published(),0);
});

test('a settled card holds no facts in memory; a late receipt replays it from the journal to exactly the full-replay card',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-inert-')),storage=new PosixStorage(directory),ledger=new ReceiptLedger(storage);
  const admission={readOnly:async()=>({run_id:'run-late'}),hookEntry:async()=>undefined,find:()=>undefined} as unknown as RunAdmission;
  const histories:ActivityHistory[]=[];
  t.after(async()=>{for(const history of histories)await history.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  const make=()=>{
    let references:ActivityReferences;
    const history=new ActivityHistory(storage,()=>references.facts(),()=>{});histories.push(history);
    references=new ActivityReferences({history,storage,ledger,admission,eligible:async()=>true,
      confirmations:{decisionReferences:async()=>[]} as unknown as VoiceConfirmations,
      ownerRecords:rows=>rows,errandRun:async()=>{throw Error('this fixture has no errand');}});
    return {history,references};
  };
  const run={principal_id:'owner',run_id:'run-late'},live=make(),view=live.history.view('owner','session-late','processed-late');
  const row=(call:string,state:'succeeded'|'failed')=>ledger.admit(run,{task_id:'task',tool_call_id:call,tool_name:'opaque',args:{}},
    {...receipt(state),work_items:[{id:call,label:call,state,effect_refs:[]}]});
  await live.history.mutate(view,'native_event','event',[{...start,run_id:run.run_id}],base);
  await live.history.mutate(view,'native_event','event',[{...start,event:'tool.completed',run_id:run.run_id}],base+1000);
  await row('first','succeeded');await live.references.refresh(view,run.run_id);
  await live.history.mutate(view,'admission','settle',['completed',base+2000],base+2000);
  assert.equal(view.inert,true);assert.deepEqual(view.events,[]);assert.equal(view.replay,undefined);
  const settled=view.snapshot()!;
  // RQ-302: the card keeps only its snapshot, yet a result that arrives after settlement still reaches it.
  await row('late','failed');await live.references.refresh(view,run.run_id);
  const late=view.snapshot()!;assert.notDeepEqual(late.packet.card,settled.packet.card);assert.equal(view.inert,true);
  await live.references.refresh(view,run.run_id);assert.deepEqual(view.snapshot(),late,'a known fact does not change the card again');
  await live.history.close();histories.shift();
  // Persisted data: a journal written before the per-card index existed opens, gains the index and replays to the same card.
  const file=join(directory,'activity-journal','activity-journal.sqlite');
  let db=new DatabaseSync(file);db.exec('DROP INDEX activity_card_sequence');db.close();
  const replayed=make();await replayed.history.initialize();
  assert.deepEqual(replayed.history.view('owner','session-late','processed-late').snapshot(),late);
  await replayed.history.close();histories.shift();
  db=new DatabaseSync(file);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='activity_card_sequence'").get());db.close();
  // The previous version opens the file with its own schema statements and reads every event.
  const previous=openOwnerDatabase(join(directory,'activity-journal'),'activity-journal.sqlite',`
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
INSERT OR IGNORE INTO meta VALUES('sequence','0');
CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY,event_id TEXT NOT NULL UNIQUE,principal TEXT NOT NULL,
  card_id TEXT NOT NULL,kind TEXT NOT NULL,event TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS activity_principal_sequence ON events(principal,seq);
`,'paios.activity-journal.v1','ACTIVITY_JOURNAL');
  assert.equal((previous.prepare('SELECT count(*) n FROM events').get() as {n:number}).n,
    (previous.prepare("SELECT count(*) n FROM events WHERE card_id=?").get(view.id) as {n:number}).n);previous.close();
});

test('one receipt refreshes only the cards that read its run: its own card and the card polling a job it executes',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-related-')),storage=new PosixStorage(directory),ledger=new ReceiptLedger(storage);
  const reads:string[]=[];
  const admission={readOnly:async(_principal:string,_session:string,processed:string)=>{reads.push(processed);
    return {run_id:processed.replace('processed','run')};},hookEntry:async()=>undefined,find:()=>undefined} as unknown as RunAdmission;
  let references:ActivityReferences;
  const history=new ActivityHistory(storage,()=>references.facts(),()=>{});
  t.after(async()=>{await history.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  references=new ActivityReferences({history,storage,ledger,admission,eligible:async()=>true,
    confirmations:{decisionReferences:async()=>[]} as unknown as VoiceConfirmations,ownerRecords:rows=>rows,
    errandRun:async()=>({principal_id:'owner',run_id:'run-executor'})});
  for(let card=0;card<6;card++){
    const run={principal_id:'owner',run_id:`run-${card}`},view=history.view('owner',`session-${card}`,`processed-${card}`);
    await history.mutate(view,'native_event','event',[{...start,run_id:run.run_id}],base);
    await ledger.admit(run,{task_id:'task',tool_call_id:'call',tool_name:'opaque',args:{}},
      card===0?receipt('running',{job:{id:'job-polled',revision:1}}):receipt('succeeded'));
    await references.refresh(view,run.run_id);
  }
  // 11-10: each of 831 receipts re-read the run ledgers of all 289 cards.
  reads.length=0;await references.receiptChanged({principal_id:'owner',run_id:'run-3',receipt_id:'receipt-3'});
  assert.deepEqual(reads,['processed-3']);
  reads.length=0;await references.receiptChanged({principal_id:'owner',run_id:'run-executor',receipt_id:'receipt-executor'});
  assert.deepEqual(reads,['processed-0']);
});

test('after a restart a settled polling card still reads its job source: a late source receipt gives the full-replay card',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-inert-source-')),storage=new PosixStorage(directory),ledger=new ReceiptLedger(storage);
  const poll={principal_id:'owner',run_id:'run-poll'},executor={principal_id:'owner',run_id:'run-executor'};
  let reads=0;
  const admission={readOnly:async()=>{reads++;return poll;},hookEntry:async()=>undefined,find:()=>undefined} as unknown as RunAdmission;
  const histories:ActivityHistory[]=[];
  t.after(async()=>{for(const history of histories)await history.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  const make=()=>{
    let references:ActivityReferences;
    const history=new ActivityHistory(storage,()=>references.facts(),()=>{});histories.push(history);
    references=new ActivityReferences({history,storage,ledger,admission,eligible:async()=>true,
      confirmations:{decisionReferences:async()=>[]} as unknown as VoiceConfirmations,ownerRecords:rows=>rows,errandRun:async()=>executor});
    return {history,references,view:history.view('owner','session-poll','processed-poll')};
  };
  const step=(revision:number,state:'running'|'succeeded'|'failed')=>ledger.admit(executor,
    {task_id:'executor',tool_call_id:`step-${revision}`,tool_name:'opaque',args:{}},receipt(state,{job:{id:'job-polled',revision}}));
  const live=make();
  await live.history.mutate(live.view,'native_event','event',[{...start,run_id:poll.run_id}],base);
  await live.history.mutate(live.view,'native_event','event',[{...start,event:'tool.completed',run_id:poll.run_id}],base+1000);
  await ledger.admit(poll,{task_id:'delegate',tool_call_id:'poll',tool_name:'opaque',args:{}},receipt('running',{job:{id:'job-polled',revision:1}}));
  await step(2,'succeeded');await live.references.refresh(live.view,poll.run_id);
  await live.history.mutate(live.view,'admission','settle',['completed',base+2000],base+2000);
  assert.equal(live.view.inert,true);const settled=live.view.snapshot()!;
  await live.history.close();histories.shift();
  // RQ-302: startup replays the card straight to inert; recovery still registers the run it polls, as before the restart.
  const restarted=make();await restarted.history.initialize();reads=0;await restarted.references.recover();
  assert.equal(reads,0);assert.equal(restarted.view.inert,true);assert.deepEqual(restarted.view.snapshot(),settled);
  await step(3,'failed');await restarted.references.receiptChanged({...executor,receipt_id:'step-3'});
  const late=restarted.view.snapshot()!;assert.notDeepEqual(late.packet.card,settled.packet.card);assert.equal(restarted.view.inert,true);
  // PLAN-0022: the runner's reader, beside this live history on its storage, sees each card as the history holds it and writes nothing.
  const running=restarted.history.view('owner','session-poll','processed-running'),done=restarted.history.view('owner','session-poll','processed-done');
  await restarted.history.mutate(running,'native_event','event',[{...start,run_id:'run-running'}],base+3000);
  await restarted.history.mutate(running,'native_event','event',[{event:'subagent.start',run_id:'run-running',subagent_id:'private-child',goal:'child',timestamp:(base+3000)/1000}],base+3000);
  await restarted.history.mutate(done,'native_event','event',[{...start,run_id:'run-done'}],base+3000);
  await restarted.history.mutate(done,'native_event','event',[{event:'subagent.start',run_id:'run-done',subagent_id:'done-child',goal:'child',timestamp:(base+3000)/1000}],base+3000);
  await restarted.history.mutate(done,'native_event','event',[{event:'subagent.complete',run_id:'run-done',subagent_id:'done-child',status:'completed',timestamp:(base+4000)/1000}],base+4000);
  await restarted.history.mutate(done,'admission','settle',['completed',base+4000],base+4000);
  const files=async()=>{const bytes:Record<string,Buffer>={};
    for(const name of await readdir(directory,{recursive:true}))if((await stat(join(directory,name))).isFile())bytes[name]=await readFile(join(directory,name));
    return bytes;};
  const before=await files(),held=Object.fromEntries([...restarted.history.views.values()].map(view=>[view.id.slice(2),
    {state:view.card!.state,started_at:view.card!.started_at,observed_at:view.card!.observed_at,incomplete:view.hasIncompleteSource,
      subagents:view.snapshot()!.items.filter(item=>item.kind==='subagent').map(({id,state})=>({id,state}))}]));
  assert.ok(Object.keys(held).length===3&&running.card!.state==='running'&&done.isSettled&&restarted.view.isSettled);
  assert.deepEqual(await readActivityCards(directory),held);
  assert.match(held[running.id.slice(2)]!.subagents[0]!.id,/^i:[a-f0-9]{64}$/);
  assert.equal(held[running.id.slice(2)]!.subagents[0]!.state,'running');
  assert.equal(held[done.id.slice(2)]!.subagents[0]!.state,'succeeded');
  const key=restarted.view.id.slice(2);assert.deepEqual(await readActivityCards(directory,key),{[key]:held[key]});
  assert.deepEqual(await files(),before);
  await restarted.history.close();histories.shift();
  const replayed=make();await replayed.history.initialize();assert.deepEqual(replayed.view.snapshot(),late);
});

test('a card with thousands of poll corrections projects each new event alone and replays without starving the loop',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-long-')),storage=new PosixStorage(directory),ledger=new ReceiptLedger(storage);
  const histories:ActivityHistory[]=[];
  t.after(async()=>{for(const history of histories)await history.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  const make=()=>{
    const references=new ActivityReferences({ledger,ownerRecords:(rows:ReceiptRecord[])=>rows} as ConstructorParameters<typeof ActivityReferences>[0]);
    const history=new ActivityHistory(storage,()=>references.facts(),()=>{});histories.push(history);return history;
  };
  // 11-08 production shape: one executor job polled 80 times; each newer executor revision is referenced through every earlier poll.
  const poll={principal_id:'owner',run_id:'poll-run'},executor={principal_id:'owner',run_id:'executor-run'};
  const identity={principal:'owner',card_id:`a:${digest(['owner','session-test','processed-test'])}`,session_id:'session-test',processed_event_id:'processed-test'};
  const live=make(),view=live.view('owner','session-test','processed-test'),polls:ReceiptRecord[]=[];
  const reference=(run:typeof poll,row:ReceiptRecord,via?:ReceiptRecord)=>live.reference(view,{...identity,
    event_id:`receipt:${digest([run.run_id,row.id,via?.id??null])}`,kind:'receipt_ref',
    ref:{run_id:run.run_id,receipt_id:row.id,...(via?{via_run_id:poll.run_id,via_receipt_id:via.id}:{})}});
  await live.mutate(view,'native_event','event',[{...start,run_id:poll.run_id}],base);
  for(let n=0;n<80;n++){
    const caller=await ledger.admit(poll,{task_id:'delegate',tool_call_id:`poll-${n}`,tool_name:'opaque',args:{}},
      receipt('running',{job:{id:'job-test',revision:n}}));
    polls.push(caller);await reference(poll,caller);
    const row=await ledger.admit(executor,{task_id:'executor',tool_call_id:`step-${n}`,tool_name:'opaque',args:{}},
      receipt(n===79?'succeeded':'running',{job:{id:'job-test',revision:n+1}}));
    for(const via of polls)await reference(executor,row,via);
  }
  assert.equal(view.events.length,3321);assert.equal(view.card!.state,'succeeded');
  const saved=view.snapshot();await live.close();histories.shift();
  const restarted=make();let yielded=false,peak=process.memoryUsage().heapUsed;
  setImmediate(()=>{yielded=true;});
  const ticker=setInterval(()=>{peak=Math.max(peak,process.memoryUsage().heapUsed);},5);
  try {await restarted.initialize();} finally {clearInterval(ticker);}
  const restored=restarted.view('owner','session-test','processed-test');
  assert.deepEqual(restored.snapshot(),saved);
  assert.ok(yielded,'replay gives the event loop a turn');
  assert.ok(peak<512*2**20,`heap peaked at ${Math.round(peak/2**20)} MiB`);
});

test('a burst of receipt notifications sweeps an owner at most twice and still creates the card of a run without one',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-burst-')),storage=new PosixStorage(directory);
  let sweeps=0;
  const admission={find:(run:string)=>({record:{principal_id:'owner',session_id:`session-${run}`,processed_event_id:`processed-${run}`}}),
    readOnly:async()=>{sweeps++;return undefined;}} as unknown as RunAdmission;
  let references:ActivityReferences;
  const history=new ActivityHistory(storage,()=>references.facts(),()=>{});
  t.after(async()=>{await history.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  references=new ActivityReferences({history,storage,admission,eligible:async()=>true} as unknown as ConstructorParameters<typeof ActivityReferences>[0]);
  // 11-09: a continuation carried 374 receipts at once; each ran its own sweep of every card and the gateway ran out of heap.
  await Promise.all(Array.from({length:374},(_,n)=>references.receiptChanged({principal_id:'owner',run_id:n%2?'run-b':'run-a',receipt_id:`receipt-${n}`})));
  assert.equal(history.views.size,2);assert.ok(sweeps<=3,`${sweeps} card reads`);
});

test('referencing only the newest source row per job projects the same cards as every poll-by-revision reference',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-newest-')),storage=new PosixStorage(directory),ledger=new ReceiptLedger(storage);
  const oldDirectory=await mkdtemp(join(tmpdir(),'paios-activity-newest-old-')),oldStorage=new PosixStorage(oldDirectory);
  const histories:ActivityHistory[]=[];
  t.after(async()=>{for(const item of histories)await item.close();await storage.close();await oldStorage.close();
    await rm(directory,{recursive:true,force:true});await rm(oldDirectory,{recursive:true,force:true});});
  const ports={ledger,ownerRecords:(rows:ReceiptRecord[])=>rows,storage,confirmations:{},admission:{},eligible:async()=>true,
    errandRun:async()=>executor} as unknown as ConstructorParameters<typeof ActivityReferences>[0];
  const make=(target:PosixStorage)=>{
    let references:ActivityReferences;
    const history=new ActivityHistory(target,()=>references.facts(),()=>{});histories.push(history);
    references=new ActivityReferences({...ports,history,storage:target});
    return {references,history,view:history.view('owner','session-test','processed-test')};
  };
  // 11-09 production shape: three jobs of one executor run, each polled many times by the same card (22,089 references from 357 polls).
  const poll={principal_id:'owner',run_id:'poll-run'},executor={principal_id:'owner',run_id:'executor-run'};
  const jobs=['job-a','job-b','job-c'],polls:ReceiptRecord[]=[],steps:ReceiptRecord[]=[],count=30;
  for(let n=0;n<count;n++)for(const job of jobs){
    polls.push(await ledger.admit(poll,{task_id:'delegate',tool_call_id:`poll-${job}-${n}`,tool_name:'opaque',args:{}},receipt('running',{job:{id:job,revision:n}})));
    steps.push(await ledger.admit(executor,{task_id:'executor',tool_call_id:`step-${job}-${n}`,tool_name:'opaque',args:{}},
      receipt(n===count-1?'succeeded':'running',{job:{id:job,revision:n+1}})));
  }
  const legacy=make(oldStorage),current=make(storage);
  const identity={principal:'owner',card_id:legacy.view.id,session_id:'session-test',processed_event_id:'processed-test'};
  for(const {history,view} of [legacy,current])await history.mutate(view,'native_event','event',[{...start,run_id:poll.run_id}],base);
  const reference=(row:ReceiptRecord,run:typeof poll,via?:ReceiptRecord)=>legacy.history.reference(legacy.view,{...identity,
    event_id:`receipt:${digest([run.run_id,row.id,via?.id??null])}`,kind:'receipt_ref',occurred_at:new Date(row.observed_at_ms!).toISOString(),
    ref:{run_id:run.run_id,receipt_id:row.id,...(via?{via_run_id:poll.run_id,via_receipt_id:via.id}:{})}});
  for(const row of polls)await reference(row,poll);
  for(const caller of polls)for(const row of steps)
    if(row.receipt.job!.id===caller.receipt.job!.id&&row.receipt.job!.revision>caller.receipt.job!.revision)await reference(row,executor,caller);
  await current.references.refresh(current.view,poll.run_id);
  assert.equal(current.view.events.length,polls.length+jobs.length+1);assert.ok(legacy.view.events.length>current.view.events.length*10);
  assert.equal(current.view.card!.state,'succeeded');
  // The journal position (revision, ledger_seq) is the only thing that counts events; everything the owner sees is equal.
  const shown=(view:typeof legacy.view)=>JSON.parse(JSON.stringify(view.snapshot(),(key,value)=>key==='revision'||key==='ledger_seq'?undefined:value));
  assert.deepEqual(shown(current.view),shown(legacy.view));
});

test('a legacy receipt without an observation time keeps one durable import observation after restart',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-old-receipt-')),storage=new PosixStorage(directory);
  const record:ReceiptRecord={id:'old-record',task_id:'task',tool_call_id:'call',tool:'opaque',invocation:'opaque',fingerprint:'opaque',
    receipt:{...receipt('running'),work_items:[{id:'document',label:'检查资料',state:'running',effect_refs:[]}]}};
  assert.equal(record.observed_at_ms,undefined);
  let journal=new ActivityJournal({directory,storage,now:()=>base+120000});
  t.after(async()=>{journal.close();await rm(directory,{recursive:true,force:true});});
  const input={event_id:'old-receipt-ref',principal:'owner',card_id:`a:${digest(['owner','session-test','processed-test'])}`,
    session_id:'session-test',processed_event_id:'processed-test',kind:'receipt_ref' as const,ref:{run_id:'run-test',receipt_id:record.id}};
  const first=await journal.appendReference(input);
  assert.equal(Object.hasOwn(first,'occurred_at'),false);assert.equal(first.recorded_at,new Date(base+120000).toISOString());
  const before=projectActivityJournal([first],new Map([[first.seq,[record]]]));
  assert.equal(before.saved!.packet.card.observed_at,first.recorded_at);
  journal.close();journal=new ActivityJournal({directory,storage,now:()=>base+240000});await journal.initialize();
  assert.deepEqual(await journal.appendReference(input),first);
  const reloaded=journal.events('owner');assert.equal(reloaded.length,1);
  assert.deepEqual(projectActivityJournal(reloaded,new Map([[first.seq,[record]]])),before);
});

for(const snapshot of [false,true]){
  test(`staged native lifecycle shapes persist through ${snapshot?'snapshot recovery':'live SSE'}`,async t=>{
    const value=projection(t);await feed(value,events.staged,snapshot);
    value.settle('completed');roundTrip(value);
  });
  test(`native delegated progress persists through ${snapshot?'snapshot recovery':'live SSE'}`,async t=>{
    const value=projection(t);await feed(value,events.native.slice(0,-1),snapshot);
    const saved=roundTrip(value);
    assert.equal(Object.hasOwn(saved.items[0]!,'progress'),false);
    assert.equal(Object.hasOwn(saved.packet.card.items[0]!,'progress'),false);
    assert.equal(Object.hasOwn(saved.packet.card,'progress'),false);
    const restored=projection(t,saved);assert.deepEqual(roundTrip(restored),saved);
    await feed(restored,events.native.slice(-1),false);restored.settle('completed');roundTrip(restored);
  });
}

for(const [index,progress] of events.native.filter(event=>event.event==='subagent.progress').entries()){
  const label=progress.total===undefined?progress.progress===undefined?'heartbeat':'without total':`total ${progress.total}`;
  test(`delegated progress ${index+1} (${label}) preserves JSON after numeric progress`,async t=>{
    const value=projection(t);
    await feed(value,[events.native[0]!,events.native[1]!,progress],false);
    const saved=roundTrip(value);
    if(progress.total&&progress.progress!==undefined)assert.deepEqual(saved.items[0]!.progress,{version:1,value:progress.progress,total:progress.total});
    else assert.equal(Object.hasOwn(saved.items[0]!,'progress'),false);
  });
}

for(const kind of ['subagent','errand'] as const)for(const status of ['completed','failed','interrupted']){
  test(`${kind} snapshot round trip preserves running and ${status} settlement`,t=>{
    let value=projection(t);value.event(start);
    if(kind==='subagent')value.event(events.native[0]!);
    else value.errand({job_id:'job-test',title:'检查测试资料',app:'phone',state:'running',
      started_at:new Date(base).toISOString(),step:1,max_steps:4});
    const saved=roundTrip(value);assert.equal(saved.items[0]!.kind,kind);
    value=projection(t,saved);value.settle(status);
    if(kind==='subagent'){
      assert.equal(roundTrip(value).packet.card.state,'running');
      value.event({...events.native.at(-1)!,status,...(status==='completed'?{exit_reason:'completed',outcome:'succeeded',outcome_reason:''}:{})});
      if(status==='interrupted'){
        assert.equal(roundTrip(value).packet.card.state,'unknown');
        value=projection(t,roundTrip(value));
        value.confirmChildStopped('child-test');
      }
    }
    const expected=status==='completed'?'succeeded':status==='failed'?'failed':'cancelled';
    if(kind==='errand')value.errand({principal_id:'owner',job_id:'job-test',task:'synthetic',success:status==='completed',
      answer:'synthetic',finished_at:new Date(base+120000).toISOString(),terminal_reason:status==='interrupted'?'cancelled_by_user':'completed',
      capability_receipt:receipt(expected,{status:{ended_at:new Date(base+120000).toISOString()}})});
    assert.equal(roundTrip(value).packet.card.state,expected);
  });
}

test('persisted task wire kind round trips with absent and present optional fields',t=>{
  // Task is a persisted wire kind; the native event producer currently creates subagents and errands.
  const value=projection(t);value.event(start);
  for(const state of ['running','succeeded','failed','partial','cancelled'] as const){
    const saved=roundTrip(value),item:ActivityItem={id:'i:task-test',kind:'task',state,summary:'检查测试资料',
      started_at:new Date(base).toISOString(),elapsed_ms:0,...(state==='running'?{}:{completed_at:new Date(base+1000).toISOString()}),
      ...(state==='failed'?{failure_reason:'这件事未办成'}:state==='partial'?{failure_reason:'有一步没成功'}:{})};
    saved.items=[item];saved.packet.card.items=[item];
    saved.packet.card.state=state;saved.packet.card.counts={total:1,running:0,succeeded:0,failed:0,cancelled:0};saved.packet.card.counts[state]=1;
    if(item.completed_at)saved.packet.card.completed_at=item.completed_at;
    if(item.failure_reason)saved.packet.card.failure_reason=item.failure_reason;
    assert.deepEqual(roundTrip(projection(t,saved)),saved);
  }
});

for(const state of ['succeeded','failed','partial','cancelled'] as const)test(`titled ${state} errand receipt is JSON before any progress`,t=>{
  const value=projection(t);value.event(start);
  const finished_at=new Date(base+1000).toISOString();
  value.errand({principal_id:'owner',job_id:'job-test',origin_processed_event_id:'processed-test',title:'检查测试资料',
    task:'检查测试资料',app:'fixture',tier:'fast',success:state==='succeeded',answer:'synthetic receipt',finished_at,
    terminal_reason:state==='cancelled'?'cancelled_by_user':state==='succeeded'?'completed':'timed_out',retryable:false,
    evidence_ref:{tool:'phone_status',job_id:'job-test'},capability_receipt:receipt(state,{status:{ended_at:finished_at}}),...(state==='partial'?{partial_findings:{
      verified:['synthetic finding'],not_verified:['synthetic gap'],last_screen_text:'synthetic screen',truncated:false}}:{})});
  value.settle('completed');const saved=roundTrip(value),item=saved.items[0]!;
  assert.equal(item.state,state);assert.equal(item.started_at,finished_at);assert.equal(item.completed_at,finished_at);
  assert.equal(item.elapsed_ms,0);assert.equal(saved.packet.card.state,state);
  assert.equal(Object.hasOwn(item,'step_summary'),false);assert.equal(Object.hasOwn(item,'progress'),false);
  assert.equal(canonical(saved).includes('synthetic finding'),false);
});

test('direct tool progress and a card without items omit unavailable optional fields',async t=>{
  const value=projection(t);value.event(start);
  for(const fields of [{progress:1,total:4},{progress:2},{progress:0,total:0}]){
    await feed(value,[{...start,event:'tool.progress',...fields}],false);
  }
  value.event({...start,event:'tool.completed'});value.settle('failed');roundTrip(value);
});

test('a total without a value is rejected on SSE and cannot create an undefined snapshot value',async t=>{
  const value=projection(t);value.event(start);
  const event={...start,event:'tool.progress',total:4};
  await assert.rejects(feed(value,[event],false),{code:'HERMES_TOOL_PROGRESS_INVALID'});
  value.event(event);const saved=roundTrip(value);
  assert.equal(Object.hasOwn(saved.packet.card,'progress'),false);
});

test('overflowing JSON numbers never reach an activity snapshot from live or recovery frames',async t=>{
  for(const snapshot of [false,true])for(const field of ['timestamp','progress','total'])for(const number of ['1e400','-1e400']){
    const value=projection(t);value.event(start);const before=roundTrip(value);
    const event={...start,event:'subagent.progress',subagent_id:'child-test',progress:1,total:4,[field]:'overflow'};
    const frame=snapshot?{event:'run.snapshot',run_id:'run-test',timestamp:base/1000,activity_events:[event],
      run:{schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:'/fixture',run_id:'run-test',status:'running'}}:event;
    const client=new HermesClient('http://127.0.0.1:1','synthetic-test-auth-value',10000,65536,undefined,async()=>
      new Response(`data: ${JSON.stringify(frame).replace('"overflow"',number)}\n\n`,{headers:{'content-type':'text/event-stream'}}));
    await assert.rejects(client.events('run-test',event=>value.event(event)),{
      code:field==='timestamp'?'HERMES_PROGRESS_BINDING_INVALID':'HERMES_TOOL_PROGRESS_INVALID'});
    assert.deepEqual(roundTrip(value),before);
  }
});


const journalCard=`a:${digest(['owner','session-test','processed-test'])}`;
const mutation=(seq:number,action:string,args:unknown[]):ActivityJournalEvent=>({kind:'activity',seq,event_id:`fact-${seq}`,
  principal:'owner',card_id:journalCard,occurred_at:new Date(base+seq*1000).toISOString(),recorded_at:new Date(base+seq*1000).toISOString(),
  payload:{session_id:'session-test',processed_event_id:'processed-test',source:'native_event',action:action as never,args,at_ms:base+seq*1000}});
const reference=(seq:number,kind:'receipt_ref'|'confirmation_ref'):Extract<ActivityJournalEvent,{kind:'receipt_ref'|'confirmation_ref'}>=>({kind,seq,event_id:`ref-${seq}`,
  principal:'owner',card_id:journalCard,occurred_at:new Date(base+seq*1000).toISOString(),recorded_at:new Date(base+seq*1000).toISOString(),
  ref:{run_id:'run-test',...(kind==='receipt_ref'?{receipt_id:'record'}:{confirmation_id:'confirmation'})}});

test('journal projection replays historical states deterministically without publishing or scheduling timers',t=>{
  const nested:NativeRunEvent[]=[start,{...start,event:'subagent.start',subagent_id:'child',goal:'核验资料'},
    {...start,event:'subagent.complete',subagent_id:'child',status:'completed'}];
  const journal=[mutation(1,'event',[{...start,event:'run.snapshot',activity_events:nested}]),mutation(2,'settle',['completed']),
    reference(3,'confirmation_ref'),reference(4,'receipt_ref')];
  const record=(state:'waiting'|'succeeded'):ReceiptRecord=>({id:'record',task_id:'child',tool_call_id:'call',tool:'opaque',
    invocation:'opaque',fingerprint:'opaque',observed_at_ms:base+3000,
    receipt:receipt(state,state==='waiting'?{next:{waiting_on:'owner',retry:'forbidden'}}:{})});
  const facts=new Map([[3,[record('waiting')]],[4,[record('succeeded')]]]);
  const before=structuredClone({journal,facts});
  const timer=t.mock.method(globalThis,'setTimeout',()=>{assert.fail('pure projection scheduled a timer');});
  const clock=t.mock.method(Date,'now',()=>{assert.fail('pure projection read the wall clock');});
  try{
    const passive=new ActivityProjection('owner','session-test','processed-test',()=>assert.fail('passive projection published'),()=>base,undefined,{passive:true});
    passive.event(start);passive.event({...start,event:'tool.progress',progress:1,total:2});passive.settle('completed');passive.close();
    const first=projectActivityJournal(journal,facts),second=projectActivityJournal(journal,facts);
    assert.deepEqual(first,second);assert.deepEqual({journal,facts},before);
    assert.deepEqual(first.updates.map(update=>update.packet.card.state),['running','succeeded','waiting','succeeded']);
    assert.deepEqual(first.updates.map(update=>[update.seq,update.packet.card.revision,update.packet.ledger_seq]),[[1,1,1],[2,2,2],[3,3,3],[4,4,4]]);
    assert.equal(first.saved!.packet.card.observed_at,new Date(base+4000).toISOString());
    assert.equal(first.saved!.packet.card.items.length,1);
    assert.equal(first.updates.length,4,'nested native snapshot events do not create extra journal updates');
    assert.throws(()=>projectActivityJournal(journal,new Map()),/ACTIVITY_JOURNAL_REFERENCE_FACTS_REQUIRED/);
  }finally{timer.mock.restore();clock.mock.restore();}
});

test('journal projection restores a legacy card then applies the original mutation semantics',()=>{
  const seed=projectActivityJournal([mutation(1,'event',[start])],new Map()).saved!;
  const imported:ActivityJournalEvent={kind:'legacy_import',seq:20,event_id:'legacy',principal:'owner',card_id:journalCard,
    occurred_at:new Date(base+1000).toISOString(),recorded_at:new Date(base+1000).toISOString(),saved:seed};
  const result=projectActivityJournal([imported,mutation(21,'settle',['completed',base+21000])],new Map());
  assert.equal(result.updates[0]!.packet.card.state,'running');assert.equal(result.saved!.packet.card.state,'succeeded');
  assert.equal(result.saved!.packet.card.completed_at,new Date(base+21000).toISOString());
  assert.equal(seed.packet.card.state,'running');assert.equal(result.saved!.packet.card.revision,21);
  assert.throws(()=>projectActivityJournal([mutation(2,'event',[start]),mutation(1,'settle',['completed'])],new Map()),/ACTIVITY_JOURNAL_PROJECTION_ORDER_INVALID/);
});


test('an imported card settled before the pending-results marker ends unknown at the marked settlement',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-ended-')),storage=new PosixStorage(directory),ledger=new ReceiptLedger(storage);
  t.after(async()=>{await storage.close();await rm(directory,{recursive:true,force:true});});
  const row=await ledger.admit({principal_id:'owner',run_id:'run-test'},{task_id:'child',tool_call_id:'call',tool_name:'opaque',args:{}},
    receipt('waiting',{next:{waiting_on:'owner',retry:'forbidden'}}));
  const child=[mutation(1,'event',[{...start,event:'subagent.start',subagent_id:'child',goal:'核验资料'}]),
    mutation(2,'event',[{...start,event:'subagent.complete',subagent_id:'child',status:'completed'}])];
  const seed={...projectActivityJournal(child,new Map()).saved!,final:'completed'};
  // Production shape: imported, referenced and settled before r17, then settled again with the marker.
  const journal:ActivityJournalEvent[]=[{kind:'legacy_import',seq:10,event_id:'legacy-ended',principal:'owner',card_id:journalCard,
    occurred_at:new Date(base).toISOString(),recorded_at:new Date(base).toISOString(),saved:seed},
    {...reference(11,'receipt_ref'),ref:{run_id:'run-test',receipt_id:row.id}},mutation(12,'settle',['completed',base]),
    mutation(13,'settle',['completed',base,PENDING_RESULTS_ENDED])];
  const references=new ActivityReferences({ledger,ownerRecords:(rows:ReceiptRecord[])=>rows} as ConstructorParameters<typeof ActivityReferences>[0]);
  const result=projectActivityJournal(journal,await factsOf(references,journal));
  assert.deepEqual(result.updates.map(update=>update.packet.card.state),['running','waiting','waiting','unknown']);
  assert.ok(result.saved!.packet.card.completed_at);
});

test('journal projection preserves imported replay windows and dates late settlement from its recorded fact',()=>{
  const seed=projectActivityJournal([mutation(1,'event',[start])],new Map()).saved!;
  const recorded=base+2*60*60_000;
  const imported:ActivityJournalEvent={kind:'legacy_import',seq:10,event_id:'legacy-window',principal:'owner',card_id:journalCard,
    occurred_at:new Date(base+1000).toISOString(),recorded_at:new Date(recorded).toISOString(),saved:seed};
  const settlement={...mutation(11,'settle',['completed',base+2000]),recorded_at:new Date(recorded).toISOString()};
  const result=projectActivityJournal([imported,settlement],new Map());
  assert.equal(result.saved!.replay_at_ms,recorded);assert.equal(result.saved!.packet.card.completed_at,new Date(base+2000).toISOString());
  assert.deepEqual(projectActivityJournal([imported,settlement],new Map()),result,'rebuilding cannot extend the original replay deadline');
  const restart:ActivityJournalEvent={...imported,seq:20,event_id:'restart-window',recorded_at:new Date(recorded+60*60_000).toISOString(),saved:result.saved!};
  const restored=projectActivityJournal([restart],new Map()).saved!;
  assert.equal(restored.replay_at_ms,recorded,'import does not replace the durable window with restart time');
  const later={...mutation(21,'settle',['completed',base+2000]),recorded_at:new Date(recorded+60*60_000).toISOString()};
  assert.equal(projectActivityJournal([restart,later],new Map()).saved!.replay_at_ms,recorded,'an already terminal card does not renew its window');
  const recent={...mutation(11,'settle',['completed',base+2000]),recorded_at:new Date(base+3000).toISOString()};
  assert.equal(projectActivityJournal([imported,recent],new Map()).saved!.replay_at_ms,undefined,'recent completion uses its own timestamp');
});


test('the first receipt reference creates a card using its bound session and processed identity',()=>{
  const first:ActivityJournalEvent={...reference(1,'receipt_ref'),session_id:'session-test',processed_event_id:'processed-test'};
  const record:ReceiptRecord={id:'record',task_id:'task',tool_call_id:'call',tool:'opaque',invocation:'opaque',fingerprint:'opaque',
    receipt:{...receipt('running'),work_items:[{id:'document',label:'检查资料',state:'running',effect_refs:[]}]}};
  const facts=new Map([[1,[record]]]);
  const projected=projectActivityJournal([first],facts);
  assert.equal(projected.saved!.packet.session_id,'session-test');assert.equal(projected.saved!.packet.processed_event_id,'processed-test');
  assert.equal(projected.saved!.packet.card.id,journalCard);assert.equal(projected.saved!.packet.card.state,'running');
  assert.equal(projected.saved!.packet.card.items.length,1);assert.equal(projected.saved!.packet.card.revision,1);
  assert.equal(projected.saved!.packet.ledger_seq,1);assert.equal(projected.updates.length,1);
  assert.deepEqual(projectActivityJournal([first],facts),projected);
  const next:ActivityJournalEvent={...reference(2,'confirmation_ref'),session_id:'other-session',processed_event_id:'processed-test'};
  assert.throws(()=>projectActivityJournal([first,next],facts),/ACTIVITY_JOURNAL_IDENTITY_INVALID/);
});


test('a known confirmation is reprojected at settlement without recording a second confirmation reference',()=>{
  const journal=[mutation(1,'event',[start]),reference(2,'receipt_ref'),reference(3,'confirmation_ref'),mutation(4,'settle',['completed'])];
  const record=(state:'waiting'|'running'|'unknown'):ReceiptRecord=>({id:'record',task_id:'task',tool_call_id:'call',tool:'opaque',
    invocation:'opaque',fingerprint:'opaque',receipt:receipt(state,state==='waiting'?{next:{waiting_on:'owner',retry:'forbidden'}}:{})});
  const facts=new Map([[2,[record('waiting')]],[3,[record('running')]],[4,[record('unknown')]]]);
  const result=projectActivityJournal(journal,facts);
  assert.deepEqual(result.updates.map(update=>update.packet.card.state),['running','waiting','running','unknown']);
  assert.equal(result.saved!.final,'completed');assert.equal(result.saved!.packet.card.completed_at,new Date(base+4000).toISOString());
  assert.equal(result.saved!.packet.card.revision,4);assert.equal(result.saved!.packet.ledger_seq,4);
  assert.equal(journal.filter(event=>event.kind==='confirmation_ref').length,1);
  assert.deepEqual(projectActivityJournal(journal,facts),result);
});

test('work records support extended kinds, O(1) indexed lookups, session conflict, and v1 rollback compatibility',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-work-records-')),storage=new PosixStorage(directory);
  let journal=new ActivityJournal({directory,storage,now:()=>base});
  t.after(async()=>{journal.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  const w=journal.work;
  w.put({principal_id:'owner',job_id:'session:s1',kind:'session',session_id:'s1'});
  w.put({principal_id:'owner',job_id:'session:s1-dup',kind:'session',session_id:'s1'});
  w.put({principal_id:'other',job_id:'session:s2',kind:'session',session_id:'s2'});
  w.put({principal_id:'owner',job_id:'req:b',kind:'request',origin_processed_event_id:'pe-1',session_id:'s1',event_id:'ev-b',raw_ref:'l5:'+'a'.repeat(64),
    output_target:{device_id:'mac-1',device_type:'mac',route_version:'v1',output_modes:['text']},
    handoff:{event_id:'ev-a',final_processed_event_id:'pe-1',different_input:true}});
  w.put({principal_id:'owner',job_id:'req:a',kind:'request',origin_processed_event_id:'pe-1',session_id:'s1',event_id:'ev-a'});
  w.put({principal_id:'owner',job_id:'run:1',kind:'run',origin_processed_event_id:'pe-1',run_id:'r1',session_id:'s1',parent_work_id:'req:a',
    admission_id:'adm-1',state:'running',native_session_id:'ns-1',scope_session_id:'s1',cancel_requested_at_ms:base+500,terminal_status:'completed'});
  w.put({principal_id:'owner',job_id:'amend:2',kind:'amendment',origin_processed_event_id:'pe-1',run_id:'r1',session_id:'s1',parent_work_id:'run:1',amendment_id:'am-2',target:'child',seq:2});
  w.put({principal_id:'owner',job_id:'amend:1',kind:'amendment',origin_processed_event_id:'pe-1',run_id:'r1',session_id:'s1',parent_work_id:'run:1',amendment_id:'am-1',target:'main',seq:1});
  w.put({principal_id:'other',job_id:'req:other',kind:'request',origin_processed_event_id:'pe-1',run_id:'r1',session_id:'s1',parent_work_id:'run:1'});
  const phone=w.bind({principal_id:'owner',job_id:'job-1',origin_processed_event_id:'pe-1',run_id:'r1',session_id:'s1',native_child_id:'child-1'});
  w.bind({principal_id:'owner',job_id:'camera:1',origin_processed_event_id:'pe-1',run_id:'r1',session_id:'s1'});

  assert.deepEqual(w.listByKind('owner','request').map(r=>r.job_id),['req:a','req:b']);
  assert.equal(w.listByKind('owner','request')[1]!.output_target?.device_id,'mac-1');
  assert.equal(w.listByKind('owner','request')[1]!.handoff?.different_input,true);
  assert.equal(w.listByKind('owner','run')[0]!.admission_id,'adm-1');
  assert.equal(w.listByKind('owner','run')[0]!.cancel_requested_at_ms,base+500);
  assert.deepEqual(w.listByKind('owner','amendment').map(r=>[r.job_id,r.target,r.seq]),[['amend:1','main',1],['amend:2','child',2]]);
  assert.deepEqual(w.findByOrigin('owner','pe-1','request').map(r=>r.job_id),['req:a','req:b']);
  assert.deepEqual(w.findByOrigin('owner','pe-1').map(r=>r.job_id),['amend:1','amend:2','camera:1','job-1','req:a','req:b','run:1',phone.parent_work_id!].sort());
  assert.deepEqual(w.findByRun('owner','r1','amendment').map(r=>r.job_id),['amend:1','amend:2']);
  assert.deepEqual(w.findByRun('owner','r1').map(r=>r.job_id),['amend:1','amend:2','camera:1','job-1','run:1',phone.parent_work_id!].sort());
  assert.deepEqual(w.findBySession('owner','s1','session').map(r=>r.job_id),['session:s1','session:s1-dup']);
  assert.deepEqual(w.findBySession('owner','s1','request').map(r=>r.job_id),['req:a','req:b']);
  assert.deepEqual(w.findByParent('owner','run:1').map(r=>r.job_id),['amend:1','amend:2']);
  assert.deepEqual(w.findByParent('owner','run:1','amendment').map(r=>r.job_id),['amend:1','amend:2']);
  assert.deepEqual(w.findByOrigin('owner','missing'),[]);
  assert.deepEqual(w.findByRun('owner',''),[]);
  assert.equal(w.sessionOwner('s1'),'owner');
  assert.equal(w.sessionOwner('s2'),'other');
  assert.equal(w.sessionOwner('missing'),undefined);
  assert.equal(w.sessionOwner(''),undefined);
  // Existing phone/worker callers stay unaffected by extended kinds.
  assert.deepEqual(w.principals('job-1'),['owner']);
  w.bindWorkers('owner','r1',[{child_id:'child-1',state:'live',child_session_id:'cs-1'}]);
  assert.equal(w.get('owner',phone.parent_work_id!)?.child_session_id,'cs-1');
  assert.equal(w.get('owner','run:1')?.child_session_id,undefined);
  assert.throws(()=>w.put({principal_id:'owner',job_id:'run:1',kind:'run',run_id:'r-other'}),{code:'WORK_RECORD_ORIGIN_CONFLICT',status:409});
  // Cross-principal session ownership conflicts with 409.
  w.put({principal_id:'other',job_id:'session:s1-conflict',kind:'session',session_id:'s1'});
  assert.throws(()=>w.sessionOwner('s1'),{code:'SESSION_OWNER_CONFLICT',status:409});

  const file=join(directory,'activity-journal.sqlite');
  const checkPlans=(db:DatabaseSync)=>{
    for(const [index,sql] of [
      ['work_record_kind',"SELECT record FROM work_records WHERE principal=? AND json_extract(record,'$.kind')=? ORDER BY +work_id"],
      ['work_record_child_stop',"SELECT record FROM work_records WHERE json_extract(record,'$.kind')='worker' AND json_extract(record,'$.child_stop_intent.stop_id')=?"],
      ['work_record_amendment_pending',"SELECT record FROM work_records WHERE work_id>'' AND json_extract(record,'$.kind')='amendment' AND json_extract(record,'$.amendment_intent') IS NOT NULL AND json_extract(record,'$.amendment_disposed') IS NULL"],
      ['work_record_run',"SELECT record FROM work_records WHERE principal=? AND json_extract(record,'$.run_id')=? AND +json_extract(record,'$.kind')=? ORDER BY +work_id"],
      ['work_record_origin',"SELECT record FROM work_records WHERE principal=? AND json_extract(record,'$.origin_processed_event_id')=? AND +json_extract(record,'$.kind')=? ORDER BY +work_id"],
      ['work_record_run',"SELECT record FROM work_records WHERE principal=? AND json_extract(record,'$.run_id')=? ORDER BY +work_id"],
      ['work_record_session',"SELECT record FROM work_records WHERE principal=? AND json_extract(record,'$.session_id')=? ORDER BY +work_id"],
      ['work_record_parent',"SELECT record FROM work_records WHERE principal=? AND json_extract(record,'$.parent_work_id')=? ORDER BY +work_id"],
      ['work_record_session_owner',"SELECT DISTINCT principal FROM work_records WHERE json_extract(record,'$.kind')='session' AND json_extract(record,'$.session_id')=?"],
      ['work_record_run_global',"SELECT record FROM work_records WHERE json_extract(record,'$.kind')='run' AND json_extract(record,'$.run_id')=?"],
      ['work_record_scope',"SELECT record FROM work_records WHERE principal=? AND json_extract(record,'$.scope_session_id')=? ORDER BY +work_id"],
      ['work_record_hook_profile',"SELECT record FROM work_records WHERE json_extract(record,'$.hook_profile')=? ORDER BY principal,work_id"],
      ['work_record_hook_profile',"SELECT record FROM work_records WHERE json_extract(record,'$.hook_profile')=? AND json_extract(record,'$.kind')=? ORDER BY principal,work_id"],
    ] as const){
      const plan=(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as {detail:string}[]).map(r=>r.detail).join(' | ');
      assert.match(plan,new RegExp(`USING INDEX ${index}\\b`,'u'),`${index}: ${plan}`);
      assert.doesNotMatch(plan,/\bSCAN work_records\b|sqlite_autoindex_work_records_1/u,`${index}: ${plan}`);
    }
  };
  journal.close();
  let db=new DatabaseSync(file);
  assert.equal((db.prepare("SELECT value FROM meta WHERE key='schema'").get() as {value:string}).value,'paios.activity-journal.v1');
  checkPlans(db);
  // Pre-existing DB without the secondary indexes gains them on reopen; previous release DDL still opens and writes cleanly.
  for(const name of ['work_record_kind','work_record_child_stop','work_record_amendment_pending','work_record_origin','work_record_run','work_record_session','work_record_parent','work_record_session_owner','work_record_run_global','work_record_scope','work_record_hook_profile'])
    db.exec(`DROP INDEX ${name}`);
  db.close();
  journal=new ActivityJournal({directory,storage,now:()=>base});
  assert.deepEqual(journal.work.listByKind('owner','request').map(r=>r.job_id),['req:a','req:b']);
  journal.close();
  db=new DatabaseSync(file,{readOnly:true});checkPlans(db);db.close();
  const previous=openOwnerDatabase(directory,'activity-journal.sqlite',`
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS work_records(principal TEXT NOT NULL,work_id TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(principal,work_id));
CREATE INDEX IF NOT EXISTS work_record_identity ON work_records(work_id);`,'paios.activity-journal.v1','ACTIVITY_JOURNAL');
  previous.prepare('INSERT INTO work_records VALUES(?,?,?)').run('owner','job-prev',canonical({principal_id:'owner',job_id:'job-prev',kind:'phone',origin_processed_event_id:'pe-prev'}));
  previous.close();
  journal=new ActivityJournal({directory,storage,now:()=>base});
  assert.deepEqual(journal.work.findByOrigin('owner','pe-prev','phone').map(r=>r.job_id),['job-prev']);
});

test('Step B work_records ownership: stop writing legacy dirs, read-through legacy backfill, conflicts, read-only handoff lookup, and reset',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-work-wave4-')),storage=new PosixStorage(directory);
  const journalDir=join(directory,'activity-journal');
  let journal:ActivityJournal|undefined=new ActivityJournal({directory:journalDir,storage,now:()=>base});
  t.after(async()=>{journal?.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  const w=journal.work;

  // 1. session-owners: stop-write with WorkRecords, conflict 403, work===undefined legacy write & read-through backfill.
  await writeSessionOwner(storage,'owner','sess-a',w);
  assert.deepEqual(await storage.list('session-owners'),[]);
  assert.equal(w.sessionOwner('sess-a'),'owner');
  assert.equal(await readSessionOwner(storage,'sess-a',w),'owner');
  await assert.rejects(writeSessionOwner(storage,'other','sess-a',w),{code:'SESSION_SCOPE_DENIED',status:403});
  const sessLegacyKey=digest({session_id:'sess-legacy'});
  await writeSessionOwner(storage,'owner','sess-legacy');
  assert.deepEqual(JSON.parse(Buffer.from(await storage.read('session-owners',sessLegacyKey)).toString()),{principal_id:'owner'});
  assert.equal(w.sessionOwner('sess-legacy'),undefined);
  await assert.rejects(writeSessionOwner(storage,'other','sess-legacy',w),{code:'SESSION_SCOPE_DENIED',status:403});
  assert.equal(await readSessionOwner(storage,'sess-legacy',w),'owner');
  await rm(join(directory,'session-owners',sessLegacyKey));
  assert.equal(await readSessionOwner(storage,'sess-legacy',w),'owner');
  await assert.rejects(writeSessionOwner(storage,'other','sess-legacy',w),{code:'SESSION_SCOPE_DENIED',status:403});

  // 2. d-session-bindings via RunAdmission: stop-write with WorkRecords, D_SESSION_CONFLICT 409, legacy backfill, importOrigins.
  const never=async()=>{throw Error('NO_NATIVE');};
  const admission=new RunAdmission(storage,{create:never,status:never,cancel:never} as unknown as ConstructorParameters<typeof RunAdmission>[1],{max_pending_events:4,max_pending_bytes:65536,
    max_event_age_ms:10000,poll_interval_ms:1000,native_idempotency_retention_ms:60000,policy_version:'wave4'});
  admission.setWorkRecords(async()=>w);
  const cutoff=Date.parse(CONVERSATION_RESET_CUTOFF);
  const makeD=(id:string,rawHex:string,receivedAt:string):ProcessedEvent=>({schema_version:'paios.processed_event.v1',
    processed_event_id:id,event_id:`ev-${id}`,principal_id:'owner',device_id:'mac',device_type:'mac',
    source:{channel:'text'},origin:'explicit_user_prompt',media_type:'text',raw_ref:`l5:${rawHex}`,archive_revision:'0'.repeat(64),
    captured_at:new Date(cutoff-2000).toISOString(),received_at:receivedAt,revision:1,
    time_range:{kind:'instant',timebase_id:'utc_epoch_ms',at_ms:cutoff-2000},content:{text:id},speakers:[],consent_ref:'c',trust_level:'trusted'} as unknown as ProcessedEvent);
  const d1=makeD('d:req-1','a'.repeat(64),new Date(cutoff-1000).toISOString());
  const d2=makeD('d:req-2','c'.repeat(64),CONVERSATION_RESET_CUTOFF);
  await admission.bindSession(d1,'sess-a');
  const d1Key=digest({principal_id:'owner',processed_event_id:d1.processed_event_id});
  assert.deepEqual(await storage.list('d-session-bindings'),[]);
  assert.equal(await admission.assignedSession('owner',d1.processed_event_id),'sess-a');
  await assert.rejects(admission.bindSession(d1,'sess-other'),{code:'D_SESSION_CONFLICT',status:409});
  const d2Key=digest({principal_id:'owner',processed_event_id:d2.processed_event_id});
  await storage.publish('d-session-bindings',d2Key,Buffer.from(canonical({session_id:'sess-legacy'})));
  assert.equal(w.get('owner',requestWorkId('owner',d2.processed_event_id)),undefined);
  await assert.rejects(admission.bindSession(d2,'sess-other'),{code:'D_SESSION_CONFLICT',status:409});
  assert.equal(await admission.assignedSession('owner',d2.processed_event_id),'sess-legacy');
  await rm(join(directory,'d-session-bindings',d2Key));
  assert.equal(await admission.assignedSession('owner',d2.processed_event_id),'sess-legacy');
  await assert.rejects(admission.bindSession(d2,'sess-other'),{code:'D_SESSION_CONFLICT',status:409});
  // importOrigins resolves session_id from local work_records request row without legacy d-session-bindings files.
  await storage.publish('errand-origins',digest({principal_id:'owner',job_id:'job-from-req'}),
    Buffer.from(canonical({principal_id:'owner',job_id:'job-from-req',origin_processed_event_id:d1.processed_event_id})));
  await w.importOrigins(storage);
  assert.equal(w.get('owner','job-from-req')?.session_id,'sess-a');

  // 3. call-handoff-completions: stop-write with WorkRecords, callAudioSource + openReadOnly, CALL_HANDOFF_CONFLICT 409, legacy backfill.
  await writeHandoffCompletion(storage,'owner','ev-h1','d:early-1',{processed_event_id:'d:final-1',handoff_processed_event_id:'d:early-1'},w);
  assert.deepEqual(await storage.list('call-handoff-completions'),[]);
  assert.deepEqual(await readHandoffCompletion(storage,'owner','ev-h1',w),{processed_event_id:'d:final-1',handoff_processed_event_id:'d:early-1'});
  await assert.rejects(writeHandoffCompletion(storage,'owner','ev-h1','d:early-1',
    {processed_event_id:'d:final-conflict',handoff_processed_event_id:'d:early-1'},w),{code:'CALL_HANDOFF_CONFLICT',status:409});
  await assert.rejects(writeHandoffCompletion(storage,'owner','ev-h1','d:early-other',
    {processed_event_id:'d:final-1',handoff_processed_event_id:'d:early-other'},w),{code:'CALL_HANDOFF_CONFLICT',status:409});
  assert.equal(WorkRecords.openReadOnly(join(directory,'absent-journal')),undefined);
  await assert.rejects(stat(join(directory,'absent-journal')),{code:'ENOENT'});
  const ro=WorkRecords.openReadOnly(journalDir)!;
  try{
    assert.equal(ro.work.readOnly,true);
    assert.deepEqual(ro.work.handoff('owner','ev-h1'),{processed_event_id:'d:final-1',handoff_processed_event_id:'d:early-1'});
    assert.equal(ro.work.handoff('owner','ev-missing'),undefined);
    assert.equal(ro.work.requestSession('owner',d1.processed_event_id),'sess-a');
    assert.equal(ro.work.requestSession('owner','d:missing'),undefined);
  }finally{ro.close();}
  await storage.publish('processed-event-sources',digest({principal_id:'owner',processed_event_id:'d:early-1'}),
    Buffer.from(canonical({call_turn:true,raw_ref:`l5:${'d'.repeat(64)}`,archive_revision:'1'.repeat(64),start_ms:10,end_ms:20})));
  const finalTurn={...makeD('d:final-1','e'.repeat(64),new Date(cutoff-500).toISOString()),media_type:'app_event',
    content:{app_event:{kind:'voice_turn',phase:'complete',handoff_event_id:'ev-h1'}}} as unknown as ProcessedEvent;
  const audio=await callAudioSource(storage,finalTurn,(p,e)=>readHandoffCompletion(storage,p,e,w));
  assert.equal(audio?.processed_event_id,'d:early-1');assert.equal(audio?.audio.raw_ref,`l5:${'d'.repeat(64)}`);
  const hLegacyKey=digest({principal_id:'owner',event_id:'ev-h-legacy'});
  await writeHandoffCompletion(storage,'owner','ev-h-legacy','d:final-legacy',{processed_event_id:'d:final-legacy',different_input:true});
  assert.deepEqual(JSON.parse(Buffer.from(await storage.read('call-handoff-completions',hLegacyKey)).toString()),
    {processed_event_id:'d:final-legacy',different_input:true});
  await assert.rejects(writeHandoffCompletion(storage,'owner','ev-h-legacy','d:final-other',
    {processed_event_id:'d:final-other',different_input:true},w),{code:'CALL_HANDOFF_CONFLICT',status:409});
  assert.deepEqual(await readHandoffCompletion(storage,'owner','ev-h-legacy',w),{processed_event_id:'d:final-legacy',different_input:true});
  await rm(join(directory,'call-handoff-completions',hLegacyKey));
  assert.deepEqual(await readHandoffCompletion(storage,'owner','ev-h-legacy',w),{processed_event_id:'d:final-legacy',different_input:true});

  // 4. conversation-reset clears matched request & handoff rows while preserving session ownership rows.
  const earlyD={...makeD('d:early-1','b'.repeat(64),new Date(cutoff-1000).toISOString()),event_id:'ev-h1'};
  await storage.publish('processed-events',d1Key,Buffer.from(canonical(d1)));
  await storage.publish('processed-events',digest({principal_id:'owner',processed_event_id:'d:early-1'}),Buffer.from(canonical(earlyD)));
  await storage.publish('processed-events',d2Key,Buffer.from(canonical(d2)));
  journal.close();journal=undefined;
  await resetIntegrationConversation({storage_root:directory,storage,removed_raw_refs:[d1.raw_ref,earlyD.raw_ref],selected_records:[],apply:true});
  journal=new ActivityJournal({directory:journalDir,storage,now:()=>base});
  assert.equal(journal.work.get('owner',requestWorkId('owner',d1.processed_event_id)),undefined);
  assert.equal(journal.work.get('owner',handoffWorkId('owner','ev-h1')),undefined);
  assert.equal(journal.work.sessionOwner('sess-a'),'owner');
  assert.equal(journal.work.get('owner',sessionWorkId('sess-a'))?.session_id,'sess-a');
  assert.equal(journal.work.sessionOwner('sess-legacy'),'owner');
  assert.equal(journal.work.get('owner',requestWorkId('owner',d2.processed_event_id))?.session_id,'sess-legacy');
});

test('WorkRecords.openReadOnly reads uncheckpointed WAL without mutating root, guards writes, and skips all 4 read-through backfills',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-work-ro-')),storage=new PosixStorage(directory);
  const journalDir=join(directory,'activity-journal');
  let journal:ActivityJournal|undefined=new ActivityJournal({directory:journalDir,storage,now:()=>base});
  t.after(async()=>{journal?.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  const w=journal.work;
  const never=async()=>{throw Error('NO_NATIVE');};
  const dWalId='d:wal-1';
  const dLegacy:ProcessedEvent={schema_version:EVENT_SCHEMA,archive_status:'durable',processed_event_id:'d:legacy-ro',
    event_id:'ev-legacy-ro',principal_id:'owner',device_id:'mac',device_type:'mac',source:{channel:'text'},
    origin:'explicit_user_prompt',user_identity:'owner',intent_class:'explicit_request',reply_hint:'respond',
    media_type:'text',mime:'text/plain;charset=utf-8',representation:'uploaded_original',raw_ref:`l5:${'b'.repeat(64)}`,
    archive_revision:'0'.repeat(64),captured_at:new Date(base).toISOString(),received_at:new Date(base).toISOString(),
    revision:1,time_range:{kind:'instant',timebase_id:'utc_unix_ms',at_ms:base},
    segment_id:null,segment_basis:null,continuation_hint:'not_applicable',continuation:null,
    processing:{path_id:'direct_text',archive_revision:'0'.repeat(64),adapter:'text',version:'1'},
    content:{text:'legacy-ro'},speakers:[],consent_ref:'c'} as unknown as ProcessedEvent;

  // Uncheckpointed WAL writes (live journal stays open).
  await writeSessionOwner(storage,'owner','sess-wal',w);
  await writeHandoffCompletion(storage,'owner','ev-wal','d:wal-early',{processed_event_id:'d:wal-final',handoff_processed_event_id:'d:wal-early'},w);
  w.put({principal_id:'owner',job_id:requestWorkId('owner',dWalId),kind:'request',origin_processed_event_id:dWalId,session_id:'sess-wal'});

  // Legacy-only records for all 4 attribution dirs (absent from work_records).
  await writeSessionOwner(storage,'owner','sess-ro-legacy');
  await writeHandoffCompletion(storage,'owner','ev-ro-legacy','d:ro-final',{processed_event_id:'d:ro-final',different_input:true});
  await storage.publish('d-session-bindings',digest({principal_id:'owner',processed_event_id:dLegacy.processed_event_id}),Buffer.from(canonical({session_id:'sess-ro-legacy'})));
  const legacyTarget={schema_version:'paios.output-target.v1',principal_id:'owner',processed_event_id:dLegacy.processed_event_id,event_id:dLegacy.event_id,
    d_sha256:digest(dLegacy),raw_ref:dLegacy.raw_ref,source:dLegacy.source,target:{device_id:'mac',device_type:'mac',route_version:'v1',output_modes:['text']}};
  await storage.publish('output-targets',digest({principal_id:'owner',processed_event_id:dLegacy.processed_event_id}),Buffer.from(canonical(legacyTarget)));

  const snapshotDir=async(dir:string)=>Object.fromEntries(await Promise.all((await readdir(dir)).sort().map(async name=>{
    const p=join(dir,name),info=await stat(p);return [name,{bytes:await readFile(p),mtime:info.mtimeMs}];
  })));
  const before=await snapshotDir(journalDir);
  assert.ok('activity-journal.sqlite-wal' in before);

  // openReadOnly reads uncheckpointed WAL, enforces WORK_RECORDS_READ_ONLY, and skips all 4 backfills.
  const opened=WorkRecords.openReadOnly(journalDir)!;
  try{
    assert.equal(opened.work.readOnly,true);
    assert.equal(opened.work.sessionOwner('sess-wal'),'owner');
    assert.deepEqual(opened.work.handoff('owner','ev-wal'),{processed_event_id:'d:wal-final',handoff_processed_event_id:'d:wal-early'});
    assert.equal(opened.work.requestSession('owner',dWalId),'sess-wal');
    assert.throws(()=>opened.work.put({principal_id:'owner',job_id:'req:blocked',kind:'request'}),{code:'WORK_RECORDS_READ_ONLY',status:503});
    await assert.rejects(opened.work.importOrigins(storage),{code:'WORK_RECORDS_READ_ONLY',status:503});
    assert.equal(await readSessionOwner(storage,'sess-ro-legacy',opened.work),'owner');
    assert.deepEqual(await readHandoffCompletion(storage,'owner','ev-ro-legacy',opened.work),{processed_event_id:'d:ro-final',different_input:true});
    const roAdmission=new RunAdmission(storage,{create:never,status:never,cancel:never} as unknown as ConstructorParameters<typeof RunAdmission>[1],{max_pending_events:4,max_pending_bytes:65536,
      max_event_age_ms:10000,poll_interval_ms:1000,native_idempotency_retention_ms:60000,policy_version:'ro'});
    roAdmission.setWorkRecords(async()=>opened.work);
    assert.equal(await roAdmission.assignedSession('owner',dLegacy.processed_event_id),'sess-ro-legacy');
    const roRoutes=new OutputTargetAuthority(storage,async()=>opened.work);
    assert.equal((await roRoutes.find(dLegacy))?.target.route_version,'v1');
  }finally{opened.close();}

  // Read-only ActivityHistory exposes optionalWorkRecords without DDL or mutations and refuses writable workRecords().
  const roStorage=new PosixStorage(directory,{read_only:true});
  const roHistory=new ActivityHistory(roStorage,()=>async()=>undefined,()=>{});
  try{
    const roWork=await roHistory.optionalWorkRecords();
    assert.equal(roWork?.readOnly,true);
    assert.equal(roWork?.requestSession('owner',dWalId),'sess-wal');
    assert.equal(await roHistory.optionalWorkRecords(),roWork);
    await assert.rejects(roHistory.workRecords(),{code:'ACTIVITY_JOURNAL_STORAGE_REQUIRED',status:503});
  }finally{await roHistory.close();await roStorage.close();}
  assert.deepEqual(await snapshotDir(journalDir),before);

  // Missing DB, missing work_records table, and invalid schema errors.
  const absentDir=join(directory,'absent');
  assert.equal(WorkRecords.openReadOnly(absentDir),undefined);
  await assert.rejects(stat(absentDir),{code:'ENOENT'});
  const noTableDir=join(directory,'no-work-table');await mkdir(noTableDir,{mode:0o700});
  const noTableDb=new DatabaseSync(join(noTableDir,'activity-journal.sqlite'));
  noTableDb.exec("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);INSERT INTO meta VALUES('schema','paios.activity-journal.v1');");
  noTableDb.close();
  assert.equal(WorkRecords.openReadOnly(noTableDir),undefined);
  const badSchemaDir=join(directory,'bad-schema');await mkdir(badSchemaDir,{mode:0o700});
  const badDb=new DatabaseSync(join(badSchemaDir,'activity-journal.sqlite'));
  badDb.exec("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);INSERT INTO meta VALUES('schema','paios.activity-journal.v99');");
  badDb.close();
  assert.throws(()=>WorkRecords.openReadOnly(badSchemaDir),{code:'ACTIVITY_JOURNAL_SCHEMA_UNSUPPORTED',status:503});
  assert.throws(()=>WorkRecords.openReadOnly(badSchemaDir,'RESET_DATABASE_SCHEMA_UNSUPPORTED'),{code:'RESET_DATABASE_SCHEMA_UNSUPPORTED',status:400});
});

test('Wave 5 Step A: WorkRecords run/scope queries, importOrigins, ActivityReferences.recover, and read-only zero-backfill',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-work-wave5-')),storage=new PosixStorage(directory);
  const journalDir=join(directory,'activity-journal');
  const journal=new ActivityJournal({directory:journalDir,storage,now:()=>base});
  t.after(async()=>{journal.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  const w=journal.work,never=async()=>{throw Error('NO_NATIVE');};
  const d1:ProcessedEvent={schema_version:EVENT_SCHEMA,archive_status:'durable',processed_event_id:'d:w5-1',event_id:'ev-w5-1',
    principal_id:'owner',device_id:'mac',device_type:'mac',source:{channel:'text'},origin:'explicit_user_prompt',user_identity:'owner',
    intent_class:'explicit_request',reply_hint:'respond',media_type:'text',mime:'text/plain;charset=utf-8',representation:'uploaded_original',
    raw_ref:`l5:${'1'.repeat(64)}`,archive_revision:'0'.repeat(64),captured_at:new Date(base).toISOString(),received_at:new Date(base).toISOString(),
    revision:1,time_range:{kind:'instant',timebase_id:'utc_unix_ms',at_ms:base},segment_id:null,segment_basis:null,
    continuation_hint:'not_applicable',continuation:null,processing:{path_id:'direct_text',archive_revision:'0'.repeat(64),adapter:'text',version:'1'},
    content:{text:'wave5'},speakers:[],consent_ref:'c'} as unknown as ProcessedEvent;
  const k1=digest({principal_id:'owner',session_id:'s-w5',processed_event_id:d1.processed_event_id});
  const k2=digest({principal_id:'owner',session_id:'s-w5-2',processed_event_id:'d:w5-2'});
  const nativeBinding={profile:'default' as const,scope:'owner' as const,requested_session_id:'s-w5',instructions:'fixed',grant_toolsets:[]};
  const scopeBinding={principal_id:'owner',run_id:'run-w5-1',session_id:'s-w5',scope_session_id:'scope:w5',target_id:'deck:w5',target_device_id:'mac:w5'};
  w.put({principal_id:'owner',job_id:runWorkId(k1),kind:'run',origin_processed_event_id:d1.processed_event_id,session_id:'s-w5',
    payload_sha256:'a'.repeat(64),arrival_seq:1,state:'accepted',idempotency_key:`paios:${k1}`,created_at_ms:base,deadline_ms:base+10000,
    policy_version:'w5',run_id:'run-w5-1',native_binding:nativeBinding,scope_session_id:'scope:w5',scope_binding:scopeBinding});
  w.put({principal_id:'owner',job_id:runWorkId(k2),kind:'run',origin_processed_event_id:'d:w5-2',session_id:'s-w5-2',
    payload_sha256:'b'.repeat(64),arrival_seq:2,state:'accepted',idempotency_key:`paios:${k2}`,created_at_ms:base,deadline_ms:base+10000,
    policy_version:'w5',run_id:'run-w5-shared',native_binding:{...nativeBinding,requested_session_id:'s-w5-2'}});
  const k3=digest({principal_id:'owner',session_id:'s-w5-3',processed_event_id:'d:w5-3'});
  w.put({principal_id:'owner',job_id:runWorkId(k3),kind:'run',origin_processed_event_id:'d:w5-3',session_id:'s-w5-3',
    payload_sha256:'c'.repeat(64),arrival_seq:3,state:'accepted',idempotency_key:`paios:${k3}`,created_at_ms:base,deadline_ms:base+10000,
    policy_version:'w5',run_id:'run-w5-shared',native_binding:{...nativeBinding,requested_session_id:'s-w5-3'}});

  assert.equal(w.getByWorkId(runWorkId(k1))?.run_id,'run-w5-1');
  assert.equal(w.getByWorkId('run:missing'),undefined);
  assert.equal(w.findRunByRunId('run-w5-1')?.job_id,runWorkId(k1));
  assert.equal(w.findRunByRunId('run-w5-1','wrong-session'),undefined);
  assert.equal(w.findRunByRunId('run-w5-shared'),undefined);
  assert.equal(w.findRunByRunId('run-w5-shared','s-w5-2')?.job_id,runWorkId(k2));
  assert.deepEqual(w.listByKindAll('run').map(r=>r.job_id),[runWorkId(k1),runWorkId(k2),runWorkId(k3)].sort());
  assert.deepEqual(w.findByScope('owner','scope:w5').map(r=>r.job_id),[runWorkId(k1)]);
  assert.deepEqual(w.findByScope('other','scope:w5'),[]);

  // importOrigins resolves run_id from canonical kind:'run' without legacy run-bindings files.
  w.put({principal_id:'owner',job_id:requestWorkId('owner',d1.processed_event_id),kind:'request',origin_processed_event_id:d1.processed_event_id,session_id:'s-w5'});
  await storage.publish('errand-origins',digest({principal_id:'owner',job_id:'job-w5'}),
    Buffer.from(canonical({principal_id:'owner',job_id:'job-w5',origin_processed_event_id:d1.processed_event_id})));
  await w.importOrigins(storage);
  assert.equal(w.get('owner','job-w5')?.run_id,'run-w5-1');

  // ActivityReferences.recover() discovers runs from work_records when legacy run-bindings is empty.
  await storage.publish('processed-events',digest({principal_id:'owner',processed_event_id:d1.processed_event_id}),Buffer.from(canonical(d1)));
  const ledger=new ReceiptLedger(storage),confirmations=new VoiceConfirmations(storage,{now:()=>base});
  t.after(()=>confirmations.close());
  await ledger.admit({principal_id:'owner',run_id:'run-w5-1'},{task_id:'t1',tool_call_id:'c1',tool_name:'opaque',args:{}},
    {...receipt('succeeded'),work_items:[{id:'i1',label:'完成',state:'succeeded',effect_refs:[]}]});
  const admission=new RunAdmission(storage,{create:never,status:never,cancel:never} as unknown as ConstructorParameters<typeof RunAdmission>[1],
    {max_pending_events:4,max_pending_bytes:65536,max_event_age_ms:10000,poll_interval_ms:1000,native_idempotency_retention_ms:60000,policy_version:'w5'});
  admission.setWorkRecords(async()=>w);
  let refs!:ActivityReferences;
  const history=new ActivityHistory(storage,()=>refs.facts(),()=>{});
  t.after(()=>history.close());
  refs=new ActivityReferences({history,storage,ledger,confirmations,admission,ownerRecords:rows=>rows,eligible:async()=>true,
    errandRun:async()=>{throw Error('no errand');}});
  assert.deepEqual(await storage.list('run-bindings'),[]);
  await refs.recover();
  assert.equal(history.has('owner','s-w5',d1.processed_event_id),true);

  // Read-only WorkRecords reads legacy-only 6 dirs without any backfill or file mutation.
  const kLegacy=digest({principal_id:'owner',session_id:'s-ro',processed_event_id:'d:ro-run'});
  await storage.publish('admissions',kLegacy,Buffer.from(canonical({principal_id:'owner',session_id:'s-ro',processed_event_id:'d:ro-run',
    payload_sha256:'d'.repeat(64),arrival_seq:9,state:'pending',idempotency_key:`paios:${kLegacy}`,created_at_ms:base,deadline_ms:base+10000,policy_version:'w5'})));
  await storage.publish('run-bindings',kLegacy,Buffer.from(canonical({run_id:'run-ro',session_id:'s-ro',native_binding:{...nativeBinding,requested_session_id:'s-ro'},run_order:9})));
  await storage.publish('run-terminals',kLegacy,Buffer.from(canonical({status:'completed',run_id:'run-ro',seal_order:10})));
  await storage.publish('run-cancel-intents',kLegacy,Buffer.from(canonical({at_ms:base+1})));
  await storage.publish('run-conversation-releases',kLegacy,Buffer.from(canonical({run_id:'run-ro'})));
  const legacyScope={principal_id:'owner',run_id:'run-ro',session_id:'s-ro',scope_session_id:'scope:ro',target_id:'deck:ro',target_device_id:'mac:ro'};
  await storage.publish('scope-run-bindings',digest(['run-ro','s-ro']),Buffer.from(canonical(legacyScope)));
  const snap=async()=>Object.fromEntries(await Promise.all((await readdir(journalDir)).sort().map(async name=>{
    const p=join(journalDir,name),info=await stat(p);return [name,{bytes:await readFile(p),mtime:info.mtimeMs}];
  })));
  w.update('owner',runWorkId(k1),{terminal_status:'completed',cancel_requested_at_ms:base,conversation_released:true,
    terminal_native:{run_id:'run-w5-1',status:'completed',output:'private'}});
  await storage.publish('run-bindings',k1,Buffer.from('{"run_id":"stale"}'));
  await storage.publish('run-terminals',k1,Buffer.from('{"status":"failed"}'));
  const identity=['owner','s-w5',d1.processed_event_id] as const;
  const before=await snap();
  const opened=WorkRecords.openReadOnlyForStorage(directory)!;
  try{
    assert.equal(readRunBinding(directory,...identity,opened.work)?.run_id,'run-w5-1');
    assert.equal(readRunTerminal(directory,...identity,opened.work)?.status,'completed');
    assert.equal(opened.work.runTerminal(...identity,true)?.native?.output,'private');
    assert.equal(readRunBinding(directory,'owner','s-ro','d:ro-run',opened.work)?.run_order,9);
    assert.equal(readRunTerminal(directory,'owner','s-ro','d:ro-run',opened.work)?.seal_order,10);
    const roAdmission=new RunAdmission(storage,{create:never,status:never,cancel:never} as unknown as ConstructorParameters<typeof RunAdmission>[1],
      {max_pending_events:4,max_pending_bytes:65536,max_event_age_ms:10000,poll_interval_ms:1000,native_idempotency_retention_ms:60000,policy_version:'w5'});
    roAdmission.setWorkRecords(async()=>opened.work);
    const rec=await roAdmission.readOnly('owner','s-ro','d:ro-run');
    assert.equal(rec?.state,'completed');assert.equal(rec?.run_id,'run-ro');assert.equal(rec?.cancel_requested_at_ms,base+1);assert.equal(rec?.conversation_released,true);
    const roScopes=new ScopeStore(storage,async()=>opened.work);
    assert.deepEqual(await roScopes.binding({run_id:'run-ro',session_id:'s-ro'}),legacyScope);
    assert.deepEqual(await meetingRuns(storage,'owner','scope:ro',async()=>opened.work),[legacyScope]);
    assert.equal(opened.work.getByWorkId(runWorkId(kLegacy)),undefined);
  }finally{opened.close();}
  assert.deepEqual(await snap(),before);
  assert.equal(w.getByWorkId(runWorkId(kLegacy)),undefined);
  // An unusable temp root proves the normal reader does not need a copy.
  const entry=new URL('../src/activity-journal-entry.ts',import.meta.url);
  execFileSync(process.execPath,['--input-type=module','-e',`import {WorkRecords} from '${entry}';
    if(!WorkRecords.readRunSnapshot(process.argv[1]).ok)process.exit(1);`,directory],{env:{...process.env,TMPDIR:join(journalDir,'activity-journal.sqlite')}});
  const all=WorkRecords.readRunSnapshot(directory);
  assert.ok(all.ok);
  for(const values of Object.values(all.records))assert.ok(values[kLegacy]&&values[k1]);
  assert.equal(all.records['run-bindings'][k1]?.run_id,'run-w5-1');
  assert.deepEqual(all.records['run-terminals'][k1],{status:'completed',run_id:'run-w5-1'});
  assert.deepEqual(all.records['run-cancel-intents'][k1],{at_ms:base});
  assert.deepEqual(all.records['run-conversation-releases'][k1],{run_id:'run-w5-1'});

  const root=join(directory,'offline'),dir=join(root,'activity-journal'),file='activity-journal.sqlite';
  await mkdir(join(root,'run-bindings'),{recursive:true});
  await writeFile(join(root,'run-bindings',kLegacy),'{"run_id":"legacy"}');
  const legacy=WorkRecords.readRunSnapshot(root);
  assert.ok(legacy.ok);assert.equal(legacy.records['run-bindings'][kLegacy]?.run_id,'legacy');
  await mkdir(dir);
  for(const suffix of ['','-wal'])await copyFile(join(journalDir,file+suffix),join(dir,file+suffix));
  await chmod(dir,0o555);
  try{
    const point=WorkRecords.readRunSnapshot(root,{key:k1});
    assert.ok(point.ok);
    assert.deepEqual(Object.keys(point.records['run-bindings']),[k1]);
    assert.equal(point.records['run-terminals'][k1]?.status,'completed');
    assert.deepEqual((await readdir(dir)).sort(),[file,file+'-wal']);
  }finally{await chmod(dir,0o700);}
  await symlink(join(root,'run-bindings',kLegacy),join(directory,'run-bindings',digest('other')));
  assert.ok(WorkRecords.readRunSnapshot(directory,{key:k1}).ok);
  const corrupt=join(directory,'corrupt');
  await mkdir(join(corrupt,'activity-journal'),{recursive:true});
  await writeFile(join(corrupt,'activity-journal',file),'corrupt');
  for(const bad of [directory,corrupt]){
    const result=WorkRecords.readRunSnapshot(bad);
    assert.equal(result.schema_version,WORK_RUN_RECORDS_SCHEMA_VERSION);
    assert.ok(!result.ok);
    assert.deepEqual(Object.keys(result.error).sort(),['cause','code','field','next_action']);
  }
});

test('Wave 6 Step A: workerWorkId unification, 11-kind dual-write/work_records-first read, cold backfill, readOnly zero-write, non-fabrication, and profile conflict',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-work-wave6-')),storage=new PosixStorage(directory);
  const journalDir=join(directory,'activity-journal');
  const journal=new ActivityJournal({directory:journalDir,storage,now:()=>base});
  t.after(async()=>{journal.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  const w=journal.work;
  const clearHooks=async()=>{for(const key of await storage.list('admission-hooks'))await rm(join(directory,'admission-hooks',key));};
  const rootBinding=(pe:string,sess='sess-1',rawHex='a'):ChildRoot=>({principal_id:'owner',root_raw_ref:`l5:${rawHex.repeat(64)}`,
    root_session_id:sess,root_native_session_id:sess,processed_event_id:pe,native_profile:'default'});
  const preLlm=(session:string,turn:string,task:string,input:string)=>({hook:'pre_llm_call',payload:{session_id:session,turn_id:turn,task_id:task,input_sha256:sha256(input)}});
  const subStart=(pSess:string,pTurn:string,pSub:string,cSess:string,cSub:string)=>({hook:'subagent_start',payload:{
    parent_session_id:pSess,parent_turn_id:pTurn,parent_subagent_id:pSub,child_session_id:cSess,child_subagent_id:cSub}});

  // 1. Dual-order workerWorkId unification (subagent_start -> bind, and bind -> subagent_start) + bindWorkers compatibility.
  const owner=digest({principal_id:'owner',session_id:'sess-1',processed_event_id:'d:w6-1'});
  const root=rootBinding('d:w6-1');
  const hooks=new AdmissionHooks(storage,'prof-1',async()=>w);
  await hooks.reserve(owner,'sess-1','input-1',root);
  await hooks.rootRun(owner,'run-w6-1');
  await hooks.event(preLlm('sess-1','turn-1','root','input-1'));
  // Order A: subagent_start first, then WorkRecords.bind + bindWorkers.
  await hooks.event(subStart('sess-1','turn-1','','cs-a','child-a'));
  const phoneA=w.bind({principal_id:'owner',job_id:'job-a',origin_processed_event_id:'d:w6-1',run_id:'run-w6-1',session_id:'sess-1',native_child_id:'child-a'});
  const widA=workerWorkId('owner','d:w6-1','child-a');
  assert.equal(phoneA.parent_work_id,widA);
  // Order B: WorkRecords.bind + report_ref first, then subagent_start + nativeChildren enrichment.
  const widB=workerWorkId('owner','d:w6-1','child-b');
  w.bind({principal_id:'owner',job_id:'job-b',origin_processed_event_id:'d:w6-1',run_id:'run-w6-1',session_id:'sess-1',native_child_id:'child-b'});
  w.update('owner',widB,{report_ref:{processed_event_id:'d:w6-1',session_id:'sess-1',run_id:'run-w6-1',reply_epoch:2}});
  await hooks.event(subStart('sess-1','turn-1','','cs-b','child-b'));
  await hooks.nativeChildren(owner,[{event:'subagent.start',subagent_id:'child-b',child_session_id:'cs-b',timestamp:1700000000}]);
  // Nested grandchild under child-a, plus child-c (completion_end) and child-d (interrupt_end).
  await hooks.event(preLlm('cs-a','turn-a','child-a','goal-a'));
  await hooks.event(subStart('cs-a','turn-a','child-a','cs-grand','child-grand'));
  await hooks.event(subStart('sess-1','turn-1','','cs-c','child-c'));
  await hooks.event(subStart('sess-1','turn-1','','cs-d','child-d'));
  await hooks.event(preLlm('cs-d','turn-d','child-d','goal-d'));
  // Exercise all remaining folded kinds: stop_intent, completion, stop, native_completion, completion_end, interrupt_end, child_archive, root_terminal.
  await hooks.recordStop({session_id:'sess-1',turn_id:'turn-1',task_id:'root'},'child-a');
  await hooks.event({hook:'subagent_stop',payload:{parent_session_id:'sess-1',parent_turn_id:'turn-1',child_session_id:'cs-a',child_subagent_id:'child-a',child_status:'completed',duration_ms:10}});
  await hooks.nativeChildren(owner,[{event:'subagent.complete',subagent_id:'child-b',status:'completed',timestamp:1700000005}]);
  await hooks.completionEnded(owner,['child-c'],'comp-ref-1');
  await hooks.event({hook:'subagent_stop',payload:{parent_session_id:'sess-1',parent_turn_id:'turn-1',child_session_id:'cs-d',child_subagent_id:'child-d',child_status:'interrupted',duration_ms:5}});
  await hooks.event({hook:'on_session_end',payload:{session_id:'cs-d',turn_id:'turn-d',task_id:'child-d',completed:false,failed:false,interrupted:true}});
  await hooks.rootEnded(owner,'completed');
  const relA=(await hooks.childRelations('owner',[root.root_raw_ref])).find(r=>r.child_id==='child-a')!;
  const relB=(await hooks.childRelations('owner',[root.root_raw_ref])).find(r=>r.child_id==='child-b')!;
  await hooks.recordChildArchive(relA,{status:'archived',raw_ref:relA.raw_ref,archive_revision:'rev-1',payload_sha256:'sha-1'});
  await hooks.recordChildArchive(relB,{status:'too_large'});
  w.bindWorkers('owner','run-w6-1',await hooks.workers(owner));

  // Verify single canonical rows, orthogonal fields, and indexed queries.
  const runRow=w.get('owner',runWorkId(owner))!;
  assert.equal(runRow.hook_profile,'prof-1');assert.deepEqual(runRow.child_root,root);
  assert.equal(runRow.hook_root_run_id,'run-w6-1');assert.equal(runRow.hook_root_terminal,'completed');
  assert.equal(runRow.run_id,undefined,'hook_root_run_id never populates Wave 5 run_id');
  assert.equal(runRow.terminal_status,undefined,'hook_root_terminal never populates Wave 5 terminal_status');
  const rowA=w.get('owner',widA)!,rowB=w.get('owner',widB)!;
  assert.equal(rowA.native_child_id,undefined);assert.equal(rowA.session_id,'sess-1');assert.equal(rowA.child_session_id,'cs-a');
  assert.equal(rowA.run_id,'run-w6-1');assert.equal(rowA.child_archive?.status,'archived');assert.equal(rowA.worker_state,'terminal');
  assert.equal(rowB.native_child_id,undefined);assert.equal(rowB.run_id,'run-w6-1');assert.equal(rowB.report_ref?.reply_epoch,2);
  assert.equal(rowB.started_at,'2023-11-14T22:13:20.000Z');assert.equal(rowB.ended_at,'2023-11-14T22:13:25.000Z');
  assert.equal(rowB.child_archive?.status,'too_large');
  assert.equal(w.listByKind('owner','worker').length,5,'zero duplicate worker rows across both bind orders');
  assert.equal(w.listByHookProfile('prof-1','run').length,1);
  assert.equal(w.listByHookProfile('prof-1','worker').length,5);
  assert.equal(w.listByHookProfile('prof-1').length,6);

  // Wave 6 Step B: all 11 folded kinds (including enriched child) write zero POSIX admission-hooks files when ownerContext exists.
  const prof1DiskRows=(await Promise.all((await storage.list('admission-hooks')).map(async k=>JSON.parse(Buffer.from(await storage.read('admission-hooks',k)).toString()) as {profile:string;kind:string}))).filter(r=>r.profile==='prof-1');
  assert.ok(prof1DiskRows.length>0,'protocol records such as reservation/turn/alias remain in admission-hooks');
  const foldedKinds=new Set(['root','root_run','root_terminal','child','child_archive','stop_intent','stop','completion','native_completion','completion_end','interrupt_end']);
  assert.deepEqual(prof1DiskRows.filter(r=>foldedKinds.has(r.kind)),[]);

  // Snapshot pre-deletion query results, then delete protocol admission-hooks files and restart.
  const beforeRelations=(await hooks.childRelations('owner',[root.root_raw_ref])).sort((a,b)=>a.child_id.localeCompare(b.child_id));
  const beforePending=(await hooks.pendingChildren()).map(r=>r.child_id).sort();
  const beforeWorkers=(await hooks.workers(owner)).sort((a,b)=>a.child_id.localeCompare(b.child_id));
  assert.equal(await hooks.liveChildren(owner),true);
  assert.equal(await hooks.childStopState(owner,'child-d'),'terminal');
  assert.equal(await hooks.stopRequested(owner,'cs-grand','child-grand'),true);
  await clearHooks();
  const restarted=new AdmissionHooks(storage,'prof-1',async()=>w);
  assert.deepEqual((await restarted.childRelations('owner',[root.root_raw_ref])).sort((a,b)=>a.child_id.localeCompare(b.child_id)),beforeRelations);
  assert.deepEqual((await restarted.pendingChildren()).map(r=>r.child_id).sort(),beforePending);
  assert.deepEqual((await restarted.workers(owner)).sort((a,b)=>a.child_id.localeCompare(b.child_id)),beforeWorkers);
  assert.equal(await restarted.liveChildren(owner),true);
  assert.equal(await restarted.stopRequested(owner,'cs-grand','child-grand'),true);
  assert.equal(await restarted.childStopState(owner,'child-d'),'terminal');
  assert.equal(await restarted.childOwner('child-b'),owner);

  // 2. Cross-profile conflict on live writes throws CAPABILITY_HOOK_BINDING_CONFLICT (409).
  const conflictHooks=new AdmissionHooks(storage,'prof-2',async()=>w);
  await assert.rejects(conflictHooks.bindChildRoot(owner,root),{code:'CAPABILITY_HOOK_BINDING_CONFLICT',status:409});
  await assert.rejects(conflictHooks.rootRun(owner,'run-other'),{code:'CAPABILITY_HOOK_BINDING_CONFLICT',status:409});
  await assert.rejects(conflictHooks.nativeChildren(owner,[{event:'subagent.start',subagent_id:'child-a',child_session_id:'cs-2'}]),
    {code:'CAPABILITY_HOOK_BINDING_CONFLICT',status:409});
  // Legacy-only conflicting profile fails backfill with 409.
  await new AdmissionHooks(storage,'prof-legacy-conflict').bindChildRoot(owner,root);
  await assert.rejects(new AdmissionHooks(storage,'prof-legacy-conflict',async()=>w).pendingChildren(),
    {code:'CAPABILITY_HOOK_BINDING_CONFLICT',status:409});

  // 3. Cold legacy backfill + WorkRecords.openReadOnly zero-write byte immutability.
  const coldOwner=digest({principal_id:'owner',session_id:'sess-cold',processed_event_id:'d:w6-cold'});
  const coldRoot=rootBinding('d:w6-cold','sess-cold','b');
  const legacyOnly=new AdmissionHooks(storage,'cold-prof');
  await legacyOnly.reserve(coldOwner,'sess-cold','cold-input',coldRoot);
  await legacyOnly.rootRun(coldOwner,'run-cold');
  await legacyOnly.event(preLlm('sess-cold','t-cold','root','cold-input'));
  await legacyOnly.event(subStart('sess-cold','t-cold','','cs-cold','child-cold'));
  await legacyOnly.recordStop({session_id:'sess-cold',turn_id:'t-cold',task_id:'root'},'child-cold');
  await legacyOnly.nativeChildren(coldOwner,[{event:'subagent.complete',subagent_id:'child-cold',status:'completed',timestamp:1700000010}]);
  await legacyOnly.rootEnded(coldOwner,'completed');
  const coldRel=(await legacyOnly.childRelations('owner',[coldRoot.root_raw_ref]))[0]!;
  await legacyOnly.recordChildArchive(coldRel,{status:'source_missing'});
  assert.deepEqual(w.listByHookProfile('cold-prof'),[]);
  const snap=async()=>Object.fromEntries(await Promise.all((await readdir(journalDir)).sort().map(async name=>{
    const p=join(journalDir,name),info=await stat(p);return [name,{bytes:await readFile(p),mtime:info.mtimeMs}];
  })));
  const beforeRo=await snap();
  const opened=WorkRecords.openReadOnly(journalDir)!;
  try{
    const roHooks=new AdmissionHooks(storage,'cold-prof',async()=>opened.work);
    assert.equal((await roHooks.childRelations('owner',[coldRoot.root_raw_ref]))[0]?.archive?.status,'source_missing');
    assert.equal(await roHooks.stopRequested(coldOwner,'cs-cold','child-cold'),true);
    assert.deepEqual(await roHooks.pendingChildren(),[]);
  }finally{opened.close();}
  assert.deepEqual(await snap(),beforeRo,'readOnly performs zero writes during load');
  assert.deepEqual(w.listByHookProfile('cold-prof'),[]);
  // Writable load lazily backfills cold legacy rows; clearing legacy disk still restores identically.
  const backfilled=new AdmissionHooks(storage,'cold-prof',async()=>w);
  assert.equal((await backfilled.childRelations('owner',[coldRoot.root_raw_ref]))[0]?.root_run_id,'run-cold');
  assert.equal(w.listByHookProfile('cold-prof').length,2);
  await clearHooks();
  const coldAfterDelete=new AdmissionHooks(storage,'cold-prof',async()=>w);
  assert.equal((await coldAfterDelete.childRelations('owner',[coldRoot.root_raw_ref]))[0]?.archive?.status,'source_missing');
  assert.equal(await coldAfterDelete.stopRequested(coldOwner,'cs-cold','child-cold'),true);
  assert.equal(await coldAfterDelete.childOwner('child-cold'),coldOwner);

  // 4. Standalone hooks without root/run:<owner> do not fabricate rows; late bindChildRoot flushes all folded rows.
  const orphanHooks=new AdmissionHooks(storage,'orphan-prof',async()=>w);
  await orphanHooks.reserve('orphan-owner','s-orphan','in-orphan');
  await orphanHooks.rootRun('orphan-owner','run-orphan');
  await orphanHooks.event(preLlm('s-orphan','t-orphan','root','in-orphan'));
  await orphanHooks.event(subStart('s-orphan','t-orphan','','cs-orphan','child-orphan'));
  assert.deepEqual(w.listByHookProfile('orphan-prof'),[]);
  assert.equal(w.getByWorkId(runWorkId('orphan-owner')),undefined);
  const orphanRoot=rootBinding('d:w6-orphan','s-orphan','c');
  await orphanHooks.bindChildRoot('orphan-owner',orphanRoot);
  assert.equal(w.get('owner',runWorkId('orphan-owner'))?.hook_root_run_id,'run-orphan');
  assert.equal(w.get('owner',workerWorkId('owner','d:w6-orphan','child-orphan'))?.child_session_id,'cs-orphan');
});

test('P0-2: a failed ActivityHistory write rejects only its caller without deadlocking subsequent writes or poisoning drain/page/close',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-activity-hol-')),storage=new PosixStorage(directory);
  let failOnce=true;
  const history=new ActivityHistory(storage,()=>async()=>{if(failOnce){failOnce=false;throw new Error('TRANSIENT_FACT_FAILURE');}return undefined;},()=>{});
  t.after(async()=>{await history.close();await rm(directory,{recursive:true,force:true});});
  const first=history.view('owner','s1','p1'),second=history.view('owner','s2','p2');
  const p1=history.mutate(first,'native_event','event',[start],base);
  const p2=history.mutate(second,'native_event','event',[start],base+1000);
  await assert.rejects(p1,/TRANSIENT_FACT_FAILURE/);
  await p2;
  assert.equal(second.card?.state,'running');
  await history.drain();
  const page=await history.page('owner',0);
  assert.ok(page.updates.some(u=>u.packet.processed_event_id==='p2'));
  await history.close();
});

test('PLAN-0207: run-key, profile-home, summary covering indexes and bindWorkers avoid full work_records scans',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-plan0207-')),storage=new PosixStorage(directory);
  const journal=new ActivityJournal({directory,storage,now:()=>base});
  t.after(async()=>{journal.close();await storage.close();await rm(directory,{recursive:true,force:true});});
  const w=journal.work;
  const bigOutput='x'.repeat(32768);
  for(let i=0;i<25;i++){
    const key=`k${i}`,runId=`run-${i}`;
    w.put({principal_id:'owner',job_id:runWorkId(key),kind:'run',origin_processed_event_id:`pe-${i}`,session_id:`s-${i}`,
      payload_sha256:`sha-${i}`,run_id:runId,terminal_status:'completed',
      ...(i===2?{cancel_requested_at_ms:base+100}:{}),
      native_binding:{profile:i%2===0?'default':'yimi-guest',profile_home:i%2===0?'/opt/data':'/opt/data/profiles/guest',
        requested_session_id:`s-${i}`,scope:'owner',instructions:'skill',grant_toolsets:[]},
      terminal_native:{run_id:runId,status:'completed',session_id:`s-${i}`,output:bigOutput}});
  }
  const phone=w.bind({principal_id:'owner',job_id:'job-p1',origin_processed_event_id:'pe-1',run_id:'run-1',session_id:'s-1',native_child_id:'child-1'});
  assert.deepEqual(w.listRunKeys('admissions').length,25);
  assert.deepEqual(w.listRunKeys('run-bindings').length,25);
  assert.deepEqual(w.listRunKeys('run-cancel-intents'),['k2']);
  assert.deepEqual(w.listRunBindingHomes().sort(),['/opt/data','/opt/data/profiles/guest']);
  const summaries=w.listRunBindingSummaries();
  assert.equal(summaries.length,25);
  assert.ok(summaries.some(s=>s.key==='k1'&&s.run_id==='run-1'&&s.session_id==='s-1'&&s.processed_event_id==='pe-1'));
  // bindWorkers must use indexed lookups, never full principal list() scans.
  let listCalls=0;
  t.mock.method(w,'list',()=>{listCalls++;throw new Error('UNEXPECTED_FULL_LIST');});
  w.bindWorkers('owner','run-1',[{child_id:'child-1',state:'live',child_session_id:'cs-1'}]);
  assert.equal(listCalls,0);
  assert.equal(w.get('owner',phone.parent_work_id!)?.child_session_id,'cs-1');
  // All 3 partial covering indexes must serve all 5 hot queries from index B-trees without reading base-table rows or calling json_extract.
  const db=new DatabaseSync(join(directory,'activity-journal.sqlite'),{readOnly:true});
  t.after(()=>db.close());
  for(const [index,sql] of [
    ['work_record_run_admission',"SELECT work_id FROM work_records WHERE json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.payload_sha256') IS NOT NULL"],
    ['work_record_run_summary',"SELECT work_id FROM work_records WHERE json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.run_id') IS NOT NULL AND json_extract(record, '$.native_binding') IS NOT NULL"],
    ['work_record_run_summary',"SELECT work_id, principal, json_extract(record, '$.session_id') AS session_id, json_extract(record, '$.origin_processed_event_id') AS processed_event_id, json_extract(record, '$.run_id') AS run_id FROM work_records WHERE json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.run_id') IS NOT NULL AND json_extract(record, '$.native_binding') IS NOT NULL"],
    ['work_record_run_cancel',"SELECT work_id FROM work_records WHERE json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.cancel_requested_at_ms') IS NOT NULL"],
    ['work_record_run_summary',"SELECT DISTINCT COALESCE(json_extract(record, '$.native_binding.profile_home'), 'default') AS home FROM work_records WHERE json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.run_id') IS NOT NULL AND json_extract(record, '$.native_binding') IS NOT NULL"],
  ] as const){
    const plan=(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as {detail:string}[]).map(r=>r.detail).join(' | ');
    assert.match(plan,new RegExp(`USING (?:COVERING )?INDEX ${index}\\b`,'u'),`${index}: ${plan}`);
    assert.doesNotMatch(plan,/sqlite_autoindex_work_records_1/u,`${index}: ${plan}`);
    const ops=db.prepare(`EXPLAIN ${sql}`).all() as {opcode:string;p1:number}[];
    const tableCols=ops.filter(r=>r.opcode==='Column'&&r.p1===0);
    const funcs=ops.filter(r=>r.opcode==='Function');
    assert.equal(tableCols.length,0,`${index}: query must not read base-table cursor 0: ${JSON.stringify(ops)}`);
    assert.equal(funcs.length,0,`${index}: query must not evaluate json_extract at runtime: ${JSON.stringify(ops)}`);
  }
});

test('PLAN-0211: work_record_payloads splits cold terminal_native with zero-JOIN hot reads, legacy readOnly/bare-DB safety, and reset parity',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'paios-plan0211-')),storage=new PosixStorage(directory);
  let journal:ActivityJournal|undefined=new ActivityJournal({directory,storage,now:()=>base});
  t.after(async()=>{journal?.close();await storage.close();});
  const big1='a'.repeat(32768),big2='b'.repeat(32768);
  journal.work.put({principal_id:'owner',job_id:runWorkId('k1'),kind:'run',origin_processed_event_id:'pe-1',session_id:'s-1',
    payload_sha256:'sha-1',run_id:'run-1',terminal_status:'completed',
    terminal_native:{run_id:'run-1',status:'completed',session_id:'s-1',output:big1}});
  journal.work.put({principal_id:'owner',job_id:runWorkId('k2'),kind:'run',origin_processed_event_id:'pe-2',session_id:'s-2',
    payload_sha256:'sha-2',run_id:'run-2',terminal_status:'completed',
    terminal_native:{run_id:'run-2',status:'completed',session_id:'s-2',output:big2}});

  // 1. Hot row stays < 1024B without terminal_native, cold payload lives in work_record_payloads, and hot queries do zero JOINs.
  assert.equal(journal.work.get('owner',runWorkId('k1'))?.terminal_native,undefined);
  assert.equal(journal.work.getByWorkId(runWorkId('k1'))?.terminal_native,undefined);
  assert.equal(journal.work.terminalNative('owner',runWorkId('k1'))?.output,big1);
  const checkDb=new DatabaseSync(join(directory,'activity-journal.sqlite'),{readOnly:true});
  try{
    const hotRow=checkDb.prepare('SELECT LENGTH(record) AS len,record FROM work_records WHERE principal=? AND work_id=?').get('owner',runWorkId('k1')) as {len:number;record:string};
    assert.ok(hotRow.len<1024,`hot work_records row must stay <1024B, got ${hotRow.len}`);
    assert.equal(hotRow.record.includes('terminal_native'),false);
    const coldRow=checkDb.prepare("SELECT payload FROM work_record_payloads WHERE principal=? AND work_id=? AND payload_kind='terminal_native'").get('owner',runWorkId('k1')) as {payload:string}|undefined;
    assert.equal((JSON.parse(coldRow!.payload) as {output:string}).output,big1);
    for(const sql of [
      'SELECT record FROM work_records WHERE principal=? AND work_id=?',
      'SELECT record FROM work_records WHERE work_id=? ORDER BY principal',
    ]){
      const plan=(checkDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as {detail:string}[]).map(r=>r.detail).join(' | ');
      assert.equal(plan.includes('work_record_payloads'),false,`hot query must never touch work_record_payloads: ${plan}`);
    }
  }finally{checkDb.close();}

  // 2. Post-terminal partial hot put() preserves cold payload and keeps hot row < 1024B.
  journal.work.put({principal_id:'owner',job_id:runWorkId('k1'),kind:'run',hook_root_terminal:'completed'});
  assert.equal(journal.work.get('owner',runWorkId('k1'))?.hook_root_terminal,'completed');
  assert.equal(journal.work.get('owner',runWorkId('k1'))?.terminal_native,undefined);
  assert.equal(journal.work.terminalNative('owner',runWorkId('k1'))?.output,big1);

  // 3. Bare DatabaseSync without work_record_payloads preserves inline terminal_native without error or data loss.
  const bareDb=new DatabaseSync(':memory:');
  t.after(()=>bareDb.close());
  bareDb.exec('CREATE TABLE work_records(principal TEXT NOT NULL,work_id TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(principal,work_id));');
  const bareWork=new WorkRecords(bareDb,false);
  bareWork.put({principal_id:'owner',job_id:runWorkId('bare'),kind:'run',terminal_status:'completed',
    terminal_native:{run_id:'run-bare',status:'completed',session_id:'s-bare',output:'bare-inline'}});
  assert.equal(bareWork.get('owner',runWorkId('bare'))?.terminal_native?.output,'bare-inline');
  assert.equal(bareWork.terminalNative('owner',runWorkId('bare'))?.output,'bare-inline');

  // 4. Pre-PLAN-0211 legacy SQLite DB (no work_record_payloads table, inline terminal_native): readOnly byte-immutability + lazy compaction.
  const legacyDir=await mkdtemp(join(tmpdir(),'paios-plan0211-legacy-')),legacyStorage=new PosixStorage(legacyDir);
  t.after(async()=>await legacyStorage.close());
  const legacySqlite=join(legacyDir,'activity-journal.sqlite');
  const seedDb=new DatabaseSync(legacySqlite);
  seedDb.exec(`
    CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT INTO meta VALUES('schema','paios.activity-journal.v1');
    INSERT INTO meta VALUES('sequence','0');
    CREATE TABLE events(seq INTEGER PRIMARY KEY,event_id TEXT NOT NULL UNIQUE,principal TEXT NOT NULL,card_id TEXT NOT NULL,kind TEXT NOT NULL,event TEXT NOT NULL);
    CREATE TABLE work_records(principal TEXT NOT NULL,work_id TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(principal,work_id));
  `);
  seedDb.prepare('INSERT INTO work_records(principal,work_id,record) VALUES(?,?,?)').run('owner',runWorkId('leg'),JSON.stringify({
    principal_id:'owner',job_id:runWorkId('leg'),kind:'run',origin_processed_event_id:'pe-leg',session_id:'s-leg',
    run_id:'run-leg',terminal_status:'completed',terminal_native:{run_id:'run-leg',status:'completed',session_id:'s-leg',output:big1},
  }));
  seedDb.close();
  const fsMod=await import('node:fs');
  const beforeBytes=fsMod.readFileSync(legacySqlite);
  const beforeFiles=fsMod.readdirSync(legacyDir).sort();
  const roSnap=WorkRecords.openReadOnly(legacyDir)!;
  assert.ok(roSnap);
  assert.equal(roSnap.work.terminalNative('owner',runWorkId('leg'))?.output,big1);
  roSnap.close();
  const roJournal=new ActivityJournal({directory:legacyDir,storage:legacyStorage,read_only:true});
  assert.equal(roJournal.work.terminalNative('owner',runWorkId('leg'))?.output,big1);
  roJournal.close();
  assert.equal(Buffer.compare(fsMod.readFileSync(legacySqlite),beforeBytes),0,'readOnly opens must not mutate legacy sqlite bytes');
  assert.deepEqual(fsMod.readdirSync(legacyDir).sort(),beforeFiles,'readOnly opens must not create WAL/SHM files in legacy dir');

  const upgraded=new ActivityJournal({directory:legacyDir,storage:legacyStorage,now:()=>base});
  try{
    assert.equal(upgraded.work.terminalNative('owner',runWorkId('leg'))?.output,big1);
    upgraded.work.put({principal_id:'owner',job_id:runWorkId('leg'),kind:'run',hook_root_terminal:'completed'});
    assert.equal(upgraded.work.get('owner',runWorkId('leg'))?.terminal_native,undefined);
    assert.equal(upgraded.work.terminalNative('owner',runWorkId('leg'))?.output,big1);
    const migDb=new DatabaseSync(legacySqlite,{readOnly:true});
    try{
      const migRow=migDb.prepare('SELECT LENGTH(record) AS len FROM work_records WHERE principal=? AND work_id=?').get('owner',runWorkId('leg')) as {len:number};
      assert.ok(migRow.len<1024,`lazy migration must compact hot row <1024B, got ${migRow.len}`);
    }finally{migDb.close();}
  }finally{upgraded.close();}

  // 5. resetConversation apply=false vs apply=true exact ResetCategory parity & work_record_payloads cascade deletion.
  journal.close();journal=undefined;
  const removed=new Map([['pe-1',{principal_id:'owner',processed_event_id:'pe-1'}]]);
  const runIds=new Map([['run-1','owner']]);
  const preview=WorkRecords.resetConversation(directory,removed,runIds,false);
  const applied=WorkRecords.resetConversation(directory,removed,runIds,true);
  assert.deepEqual(applied,preview);
  assert.equal(preview?.delete_count,1);
  assert.equal(preview?.keep_count,1);
  assert.ok((preview?.delete_bytes??0)>32768,`delete_bytes must include cold payload bytes, got ${preview?.delete_bytes}`);
  const postResetDb=new DatabaseSync(join(directory,'activity-journal.sqlite'),{readOnly:true});
  try{
    assert.equal((postResetDb.prepare('SELECT COUNT(*) AS c FROM work_records WHERE work_id=?').get(runWorkId('k1')) as {c:number}).c,0);
    assert.equal((postResetDb.prepare('SELECT COUNT(*) AS c FROM work_record_payloads WHERE work_id=?').get(runWorkId('k1')) as {c:number}).c,0);
    assert.equal((postResetDb.prepare('SELECT COUNT(*) AS c FROM work_record_payloads WHERE work_id=?').get(runWorkId('k2')) as {c:number}).c,1);
  }finally{postResetDb.close();}
});
