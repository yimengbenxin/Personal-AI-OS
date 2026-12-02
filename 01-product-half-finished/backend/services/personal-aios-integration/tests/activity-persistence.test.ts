import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdtemp,readFile,readdir,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ActivityJournalReplay,ActivityProjection,type ActivityItem,type ActivitySaved} from '../src/activity.ts';
import {ActivityJournal,type ActivityJournalEvent} from '../src/activity-journal.ts';
import {ActivityHistory,readActivityCards} from '../src/activity-history.ts';
import {ReceiptLedger,type ReceiptRecord} from '../src/capability/ledger.ts';
import {ActivityReferences,PENDING_RESULTS_ENDED} from '../src/activity-references.ts';
import {VoiceConfirmations} from '../src/voiceprint/confirmation.ts';
import type {RunAdmission} from '../src/admission.ts';
import type {ProcessedEvent} from '../src/contracts.ts';
import {receipt} from '../../../../../capability/sdk/ts/receipt.ts';
import {canonical,digest} from '../src/contracts.ts';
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
