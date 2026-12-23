import {scope as cleanupScope} from './support/harness.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {PosixStorage} from '../src/storage.ts';
import {Timeline} from '../src/timeline.ts';
import {AmbientJournal} from '../src/ambient/journal.ts';
import {CareAuthority} from '../src/care/authority.ts';
import {ActivityJournal} from '../src/activity-journal.ts';
import {WorkRecords,amendmentWorkId,amendmentQueuedReceiptKey} from '../src/activity-journal-entry.ts';
import {runWorkId,writeHandoffCompletion} from '../src/work-record.ts';
import {digest,sha256} from '../src/contracts.ts';
import {resetIntegrationConversation} from '../src/conversation-reset.ts';
import {CONVERSATION_RESET_CUTOFF} from '../src/archive-conversation-reset.ts';
import {RawArchive} from '../src/archive.ts';
import {OutputAuthority} from '../src/output.ts';
import {PersonalAIOSRuntime,RunAdmission} from './native-source-fixture.ts';
const cutoff=Date.parse(CONVERSATION_RESET_CUTOFF),raw=`l5:${'a'.repeat(64)}`;
const never=async()=>{throw new Error('NO_EXTERNAL_CALLS');};

test('empty integration preview accepts absent central storage without creating it',async t=>{
  const owner=await fs.mkdtemp(join(tmpdir(),'empty-reset-'));cleanupScope(t).defer(()=>fs.rm(owner,{recursive:true,force:true}));
  const root=join(owner,'central-storage'),storage=new PosixStorage(root,{read_only:true});cleanupScope(t).defer(()=>storage.close());
  const report=await resetIntegrationConversation({storage_root:root,storage,removed_raw_refs:[],selected_records:[]});
  assert.ok(report.categories.every(c=>c.delete_count===0&&c.keep_count===0));
  assert.deepEqual(await fs.readdir(owner),[]);
});

test('offline cutoff preserves protected stores and boundary; real timeline/journal/care readers and repeat are clean',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'integration-reset-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
  const storage=new PosixStorage(root);cleanupScope(t).defer(()=>storage.close());
  let created=cutoff-1;const timeline=new Timeline({directory:join(root,'timeline'),now:()=>created},storage,never,{readOnly:async()=>undefined});
  for(const [item_id,at_ms,via] of [['old',cutoff-1,'text'],['boundary',cutoff,'text'],['errand',cutoff-1,'errand']] as const){created=at_ms;
    timeline.append({principal_id:'owner',item_id,at_ms,kind:'owner',via,text:item_id});}
  created=cutoff;timeline.append({principal_id:'owner',item_id:'created-later',at_ms:cutoff-5,kind:'owner',via:'text',text:'created-later'});
  created=cutoff-1;timeline.append({principal_id:'owner',item_id:'source-later',at_ms:cutoff-5,source_at_ms:cutoff,kind:'owner',via:'text',text:'source-later'});
  await timeline.close();
  const journal=AmbientJournal.open(join(root,'ambient-journal'));
  const source={principal_id:'owner',device_id:'mac',processed_event_id:'d:old',raw_ref:raw,archive_revision:'b'.repeat(64),segment_id:'segment'};
  const utterance=(segment_index:number,end_ms:number,text:string)=>({segment_index,start_ms:end_ms-1,end_ms,speaker:'owner',score:0.9,text,lang:null,wake:null,wake_cut_ms:null});
  const old=utterance(0,cutoff-1,'old-search-token'),boundary=utterance(1,cutoff,'boundary-search-token');
  const newRaw=`l5:${'9'.repeat(64)}`,newSource={...source,processed_event_id:'d:new',raw_ref:newRaw};
  journal.append(source,[old]);journal.append(newSource,[utterance(0,cutoff-10,'new-server-old-clock'),boundary]);journal.close();
  CareAuthority.open(join(root,'care'),()=>cutoff).close();
  const careDb=new DatabaseSync(join(root,'care','care.sqlite'));
  careDb.prepare('INSERT INTO timeline VALUES(?,?,?)').run('owner',cutoff-1,'主人：old-private-words');
  careDb.prepare('INSERT INTO timeline VALUES(?,?,?)').run('owner',cutoff-1,'手表检测到摔倒');
  careDb.prepare('INSERT INTO timeline VALUES(?,?,?)').run('owner',cutoff,'主人：boundary-words');careDb.close();
  const put=async(namespace:string,key:string,value:unknown)=>storage.publish(namespace,key,Buffer.from(JSON.stringify(value)));
  const d={principal_id:'owner',processed_event_id:'d:old',raw_ref:raw,media_type:'text',captured_at:new Date(cutoff-2).toISOString(),received_at:new Date(cutoff-1).toISOString(),content:{text:'old'}};
  await put('processed-events',digest({principal_id:'owner',processed_event_id:d.processed_event_id}),d);
  await put('processed-events',digest('protected-approval'),{...d,raw_ref:`l5:${'c'.repeat(64)}`,media_type:'app_event',content:{app_event:{kind:'owner_confirmation'}}});
  const protectedBytes=Buffer.from('protected-original');for(const name of ['voiceprints','payment-initiating','terminal-cards','effect-consents','session-owners'])await storage.publish(name,digest('protected'),protectedBytes);
  const options={storage_root:root,storage,removed_raw_refs:[raw],known_raw_refs:[newRaw],selected_records:[]};
  const before=await fs.readFile(join(root,'timeline','timeline.sqlite'));
  const namesBefore=(await fs.readdir(root,{recursive:true})).sort();
  const preview=await resetIntegrationConversation(options);assert.equal(preview.categories.find(c=>c.name==='formal-timeline')?.delete_count,1);
  assert.deepEqual(await fs.readFile(join(root,'timeline','timeline.sqlite')),before);
  assert.deepEqual((await fs.readdir(root,{recursive:true})).sort(),namesBefore);
  await resetIntegrationConversation({...options,apply:true});
  const reopened=new Timeline({directory:join(root,'timeline'),now:()=>cutoff},storage,never,{readOnly:async()=>undefined});
  assert.deepEqual(reopened.page('owner').items.map(r=>r.item_id),['boundary','errand','created-later','source-later']);
  assert.ok(reopened.page('owner',{after_seq:1}).removals?.length);await reopened.close();
  const afterJournal=AmbientJournal.open(join(root,'ambient-journal'));
  assert.deepEqual(afterJournal.search({principal_id:'owner',limit:10}).entries.map(r=>r.text),['boundary-search-token','new-server-old-clock']);
  assert.equal(afterJournal.search({principal_id:'owner',text:'old-search-token',limit:10}).entries.length,0);
  afterJournal.append(source,[old]);assert.equal(afterJournal.entriesOf('owner','d:old').length,0);afterJournal.close();
  const care=CareAuthority.open(join(root,'care'),()=>cutoff);
  const recent=care.recent('owner').join('\n');assert.doesNotMatch(recent,/old-private-words/u);assert.match(recent,/手表检测到摔倒/u);assert.match(recent,/boundary-words/u);care.close();
  for(const name of ['voiceprints','payment-initiating','terminal-cards','effect-consents','session-owners'])assert.deepEqual(Buffer.from(await storage.read(name,digest('protected'))),protectedBytes);
  assert.equal((await storage.list('processed-events')).length,1);
  const repeated=await resetIntegrationConversation({...options,apply:true});assert.equal(repeated.categories.reduce((n,c)=>n+c.delete_count,0),0);
  const empty=await resetIntegrationConversation(options);assert.equal(empty.categories.reduce((n,c)=>n+c.delete_count,0),0);
});

test('source closure removes restart inputs and unfinished output, keeps shared TTS and later sources',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'reset-closure-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
  const storage=new PosixStorage(root);cleanupScope(t).defer(()=>storage.close());
  const put=async(namespace:string,key:string,value:unknown)=>storage.publish(namespace,key,Buffer.from(JSON.stringify(value)));
  const d={principal_id:'owner',processed_event_id:'d:old',raw_ref:raw,media_type:'text',captured_at:new Date(cutoff+100000).toISOString(),received_at:new Date(cutoff-1).toISOString(),content:{text:'old-clock-skew'}};
  const dKey=digest({principal_id:d.principal_id,processed_event_id:d.processed_event_id}),aKey=digest({principal_id:d.principal_id,session_id:'session',processed_event_id:d.processed_event_id});
  await put('processed-events',dKey,d);await put('processed-event-sources',dKey,{raw_ref:raw});await put('d-session-bindings',dKey,{session_id:'session'});
  await put('admissions',aKey,{principal_id:'owner',processed_event_id:d.processed_event_id});await put('admission-inputs',aKey,{d,skill:'fixture'});
  await put('run-bindings',aKey,{run_id:'run-old'});await put('run-terminals',aKey,{native:{output:'old private output'}});
  const attempt=digest({admission:aKey,attempt_seq:2});await put('run-attempts',attempt,{});await put('run-attempt-results',attempt,{});
  const shared='c'.repeat(64),unique='d'.repeat(64),scope=digest({principal_id:'owner',run_id:'run-old'});
  await put('output-journal',digest({scope,seq:0}),{binding:'old-binding',chunks:[{text:'unfinished-private'}],voice:{audio_ref:`audio:${unique}`}});
  await put('output-journal',digest({scope,seq:1}),{binding:'old-binding',voice:{audio_ref:`audio:${shared}`}});
  await put('output-journal',digest('new-output'),{binding:'kept-binding',voice:{audio_ref:`audio:${shared}`}});
  await storage.publish('derived-audio',shared,Buffer.from('shared pcm'));await storage.publish('derived-audio',unique,Buffer.from('old pcm'));
  const laterRaw=`l5:${'e'.repeat(64)}`;await put('processed-events',digest('later-d'),{...d,processed_event_id:'d:later',raw_ref:laterRaw,received_at:CONVERSATION_RESET_CUTOFF});
  const fact=digest('fact');await put('audio-consumer-spans',fact,{capture_span:'not-a-raw-ref',consumer:'media'});
  const options={storage_root:root,storage,removed_raw_refs:[raw],selected_records:[{namespace:'audio-consumer-spans',key:fact}]};
  const plan=await resetIntegrationConversation({...options,apply:true});assert.equal(plan.removed_processed_events.length,1);
  for(const namespace of ['admissions','admission-inputs','run-bindings','run-terminals','run-attempts','run-attempt-results','processed-event-sources','d-session-bindings','audio-consumer-spans'])assert.deepEqual(await storage.list(namespace),[]);
  assert.equal((await storage.list('output-journal')).length,1);assert.deepEqual(await storage.list('derived-audio'),[shared]);
  assert.equal((await storage.list('processed-events')).length,1);
  assert.equal((await resetIntegrationConversation(options)).categories.reduce((sum,c)=>sum+c.delete_count,0),0);
});

test('unknown SQLite schema fails before deleting conversational rows',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'reset-schema-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
  CareAuthority.open(join(root,'care')).close();const db=new DatabaseSync(join(root,'care','care.sqlite'));
  db.exec("INSERT INTO timeline VALUES('owner',1,'主人：keep on failure');UPDATE meta SET value='future' WHERE key='schema'");db.close();
  assert.throws(()=>CareAuthority.resetConversation(join(root,'care'),cutoff,true),/RESET_DATABASE_SCHEMA_UNSUPPORTED/u);
  const read=new DatabaseSync(join(root,'care','care.sqlite'),{readOnly:true});assert.equal(read.prepare('SELECT COUNT(*) AS n FROM timeline').get()?.n,1);read.close();
});

test('unknown old ambient sources block the full reset before filesystem deletion',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'reset-unresolved-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
  const storage=new PosixStorage(root);cleanupScope(t).defer(()=>storage.close());const journal=AmbientJournal.open(join(root,'ambient-journal'));
  journal.append({principal_id:'owner',device_id:'mac',processed_event_id:'d:unknown',raw_ref:raw,archive_revision:'b'.repeat(64),segment_id:'segment'},[{segment_index:0,start_ms:cutoff-2,end_ms:cutoff-1,speaker:'owner',score:null,text:'unknown-source',lang:null,wake:null,wake_cut_ms:null}]);journal.close();
  const options={storage_root:root,storage,removed_raw_refs:[],known_raw_refs:[],selected_records:[]};
  const before=await fs.readFile(join(root,'ambient-journal','journal.sqlite')),preview=await resetIntegrationConversation(options);
  assert.deepEqual(preview.blockers,['ambient_source_unresolved']);assert.equal(preview.categories.find(c=>c.name==='ambient-journal')?.unresolved_sources,1);
  await assert.rejects(resetIntegrationConversation({...options,apply:true}),/RESET_INTEGRATION_SOURCE_UNRESOLVED/u);
  assert.deepEqual(await fs.readFile(join(root,'ambient-journal','journal.sqlite')),before);
});

test('a selected raw source with boundary ambient evidence blocks before any deletion',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'reset-ambient-crossing-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
  const storage=new PosixStorage(root);cleanupScope(t).defer(()=>storage.close());const journal=AmbientJournal.open(join(root,'ambient-journal'));
  journal.append({principal_id:'owner',device_id:'mac',processed_event_id:'d:crossing',raw_ref:raw,archive_revision:'b'.repeat(64),segment_id:'segment'},[cutoff-1,cutoff].map((end_ms,segment_index)=>({segment_index,start_ms:end_ms-1,end_ms,speaker:'owner',score:null,text:'preserve-crossing',lang:null,wake:null,wake_cut_ms:null})));journal.close();
  const options={storage_root:root,storage,removed_raw_refs:[raw],known_raw_refs:[raw],selected_records:[]};
  const before=await fs.readFile(join(root,'ambient-journal','journal.sqlite')),preview=await resetIntegrationConversation(options);
  assert.deepEqual(preview.blockers,['ambient_source_crosses_cutoff']);assert.equal(preview.categories.find(c=>c.name==='ambient-journal')?.crossing_sources,1);
  await assert.rejects(resetIntegrationConversation({...options,apply:true}),/RESET_INTEGRATION_SOURCE_UNRESOLVED/u);
  assert.deepEqual(await fs.readFile(join(root,'ambient-journal','journal.sqlite')),before);
});

test('fresh planning resumes every interrupted deletion prefix without orphan output or retry records',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'reset-interrupt-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
  const storage=new PosixStorage(root);cleanupScope(t).defer(()=>storage.close());
  const put=async(namespace:string,key:string,value:unknown)=>storage.publish(namespace,key,Buffer.from(JSON.stringify(value)));
  const d={principal_id:'owner',processed_event_id:'d:old',raw_ref:raw,media_type:'text',captured_at:new Date(cutoff-1).toISOString(),received_at:new Date(cutoff-1).toISOString(),content:{text:'old'}};
  const dKey=digest({principal_id:'owner',processed_event_id:'d:old'}),aKey=digest('admission'),scope=digest({principal_id:'owner',run_id:'old-run'}),audio='f'.repeat(64);
  await put('processed-events',dKey,d);await put('processed-event-sources',dKey,{raw_ref:raw});await put('d-session-bindings',dKey,{session_id:'session'});
  await put('admission-inputs',aKey,{d});await put('admissions',aKey,{principal_id:'owner',processed_event_id:'d:old'});await put('run-bindings',aKey,{run_id:'old-run'});
  for(let seq=0;seq<3;seq++)await put('output-journal',digest({scope,seq}),{binding:'same',chunks:[{text:'old'}],...(seq===2?{voice:{audio_ref:`audio:${audio}`}}:{})});
  await storage.publish('derived-audio',audio,Buffer.from('old-wave'));
  for(let count=1;count<4;count++){const key=count===1?aKey:digest({admission:aKey,attempt_seq:count});await put('run-attempts',key,{});await put('run-attempt-results',key,{});}
  const options={storage_root:root,storage,removed_raw_refs:[raw],selected_records:[]};
  const remove=storage.removeOriginals.bind(storage);storage.removeOriginals=async records=>{if(records.length){await remove([records[0]!]);throw Error('INTERRUPTED');}};
  let interruptions=0;
  for(;;){const plan=await resetIntegrationConversation(options);if(!plan.categories.some(c=>c.delete_count))break;
    assert.ok(interruptions++<30);await assert.rejects(resetIntegrationConversation({...options,apply:true}),/INTERRUPTED/u);}
  storage.removeOriginals=remove;assert.ok(interruptions>10);
  for(const namespace of ['processed-events','processed-event-sources','d-session-bindings','admissions','admission-inputs','run-bindings','output-journal','derived-audio','run-attempts','run-attempt-results'])assert.deepEqual(await storage.list(namespace),[],namespace);
  assert.equal((await resetIntegrationConversation({...options,apply:true})).categories.reduce((n,c)=>n+c.delete_count,0),0);
});

test('a later D referring to an old selected raw source is byte-preserved and blocks apply before mutations',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'reset-later-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
  const storage=new PosixStorage(root);cleanupScope(t).defer(()=>storage.close());
  const key=digest('later-d'),bytes=Buffer.from(JSON.stringify({principal_id:'owner',processed_event_id:'d:later',raw_ref:raw,media_type:'text',captured_at:new Date(cutoff-1).toISOString(),received_at:CONVERSATION_RESET_CUTOFF,content:{text:'keep later'}}));
  await storage.publish('processed-events',key,bytes);
  const options={storage_root:root,storage,removed_raw_refs:[raw],selected_records:[{namespace:'processed-events',key}]};
  const preview=await resetIntegrationConversation(options);assert.deepEqual(preview.blocked_raw_refs,[raw]);assert.equal(preview.categories.find(c=>c.name==='processed-events')?.delete_count,0);
  await assert.rejects(resetIntegrationConversation({...options,apply:true}),/RESET_D_SOURCE_CROSSES_CUTOFF/u);
  assert.deepEqual(Buffer.from(await storage.read('processed-events',key)),bytes);
});

test('kept new and protected D sourced-speech dependencies block old raw removal',async t=>{
  for(const protectedEvent of [false,true]){
    const root=await fs.mkdtemp(join(tmpdir(),'reset-sourced-evidence-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
    const storage=new PosixStorage(root);cleanupScope(t).defer(()=>storage.close());
    const old={principal_id:'owner',processed_event_id:'d:old',raw_ref:raw,media_type:'text',captured_at:new Date(cutoff-1).toISOString(),received_at:new Date(cutoff-1).toISOString(),content:{text:'old'}};
    const kept={...old,processed_event_id:'d:kept',raw_ref:`l5:${'e'.repeat(64)}`,received_at:protectedEvent?old.received_at:CONVERSATION_RESET_CUTOFF,
      media_type:protectedEvent?'app_event':'text',content:{app_event:{kind:'owner_confirmation'},text:'retained '.repeat(100000),audio_observations:[{observation_kind:'sourced_speech',text:'retained evidence',evidence:{raw_ref:raw}}]}};
    const oldKey=digest('old-source'),keptKey=digest('kept-source'),oldBytes=Buffer.from(JSON.stringify(old)),keptBytes=Buffer.from(JSON.stringify(kept));
    await storage.publish('processed-events',oldKey,oldBytes);await storage.publish('processed-events',keptKey,keptBytes);
    const options={storage_root:root,storage,removed_raw_refs:[raw],selected_records:[]},preview=await resetIntegrationConversation(options);
    assert.deepEqual(preview.blocked_raw_refs,[raw]);assert.ok(preview.blockers.includes('derivative_source_crosses_cutoff'));
    const counts=preview.categories.find(c=>c.name==='processed-events')!;assert.equal(counts.delete_bytes,oldBytes.length);assert.equal(counts.keep_bytes,keptBytes.length);
    await assert.rejects(resetIntegrationConversation({...options,apply:true}),/RESET_D_SOURCE_CROSSES_CUTOFF/u);
    assert.deepEqual(Buffer.from(await storage.read('processed-events',oldKey)),oldBytes);assert.deepEqual(Buffer.from(await storage.read('processed-events',keptKey)),keptBytes);
  }
});

test('a retained call with a supplemental audio source blocks removal of that source',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'reset-call-source-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
  const storage=new PosixStorage(root);cleanupScope(t).defer(()=>storage.close());
  const d={principal_id:'owner',processed_event_id:'d:call',raw_ref:`l5:${'e'.repeat(64)}`,media_type:'app_event',
    captured_at:CONVERSATION_RESET_CUTOFF,received_at:CONVERSATION_RESET_CUTOFF,content:{app_event:{kind:'voice_turn'}}};
  const key=digest({principal_id:d.principal_id,processed_event_id:d.processed_event_id});
  await storage.publish('processed-events',key,Buffer.from(JSON.stringify(d)));
  await storage.publish('processed-event-sources',key,Buffer.from(JSON.stringify({call_turn:true,raw_ref:raw,archive_revision:'a'.repeat(64),start_ms:1,end_ms:2})));
  const options={storage_root:root,storage,removed_raw_refs:[raw],selected_records:[{namespace:'processed-event-sources',key}]};
  const preview=await resetIntegrationConversation(options);assert.deepEqual(preview.blocked_raw_refs,[raw]);
  assert.equal(preview.categories.find(category=>category.name==='processed-event-sources')?.keep_count,1);
  await assert.rejects(resetIntegrationConversation({...options,apply:true}),/RESET_D_SOURCE_CROSSES_CUTOFF/);
});

test('a retained completed call protects audio attached to its earlier handoff',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'reset-linked-call-source-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
  const storage=new PosixStorage(root);cleanupScope(t).defer(()=>storage.close());
  const early={principal_id:'owner',processed_event_id:'d:early',event_id:'early',raw_ref:`l5:${'b'.repeat(64)}`,media_type:'app_event',
    captured_at:new Date(cutoff-1).toISOString(),received_at:new Date(cutoff-1).toISOString(),content:{app_event:{kind:'voice_turn',phase:'handoff'}}};
  const final={...early,processed_event_id:'d:final',event_id:'final',raw_ref:`l5:${'c'.repeat(64)}`,received_at:CONVERSATION_RESET_CUTOFF,
    content:{app_event:{kind:'voice_turn',phase:'complete',handoff_event_id:early.event_id}}};
  const key=(d:typeof early)=>digest({principal_id:d.principal_id,processed_event_id:d.processed_event_id});
  for(const d of [early,final])await storage.publish('processed-events',key(d),Buffer.from(JSON.stringify(d)));
  await storage.publish('processed-event-sources',key(early),Buffer.from(JSON.stringify({call_turn:true,raw_ref:raw,archive_revision:'a'.repeat(64),start_ms:1,end_ms:2})));
  await storage.publish('call-handoff-completions',digest({principal_id:'owner',event_id:early.event_id}),
    Buffer.from(JSON.stringify({processed_event_id:final.processed_event_id,handoff_processed_event_id:early.processed_event_id})));
  const options={storage_root:root,storage,removed_raw_refs:[raw,early.raw_ref],selected_records:[{namespace:'processed-event-sources',key:key(early)}]};
  const preview=await resetIntegrationConversation(options);assert.deepEqual(new Set(preview.blocked_raw_refs),new Set([raw,early.raw_ref]));
  await assert.rejects(resetIntegrationConversation({...options,apply:true}),/RESET_D_SOURCE_CROSSES_CUTOFF/);
});

test('a retained completed call protects earlier handoff audio when completion lives only in work_records (and falls back to legacy)',async t=>{
  for(const mode of ['work-records-only','legacy-fallback-with-db'] as const){
    const root=await fs.mkdtemp(join(tmpdir(),`reset-linked-${mode}-`));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
    const storage=new PosixStorage(root);cleanupScope(t).defer(()=>storage.close());
    const early={principal_id:'owner',processed_event_id:'d:early',event_id:'early',raw_ref:`l5:${'b'.repeat(64)}`,media_type:'app_event',
      captured_at:new Date(cutoff-1).toISOString(),received_at:new Date(cutoff-1).toISOString(),content:{app_event:{kind:'voice_turn',phase:'handoff'}}};
    const final={...early,processed_event_id:'d:final',event_id:'final',raw_ref:`l5:${'c'.repeat(64)}`,received_at:CONVERSATION_RESET_CUTOFF,
      content:{app_event:{kind:'voice_turn',phase:'complete',handoff_event_id:early.event_id}}};
    const key=(d:typeof early)=>digest({principal_id:d.principal_id,processed_event_id:d.processed_event_id});
    for(const d of [early,final])await storage.publish('processed-events',key(d),Buffer.from(JSON.stringify(d)));
    await storage.publish('processed-event-sources',key(early),Buffer.from(JSON.stringify({call_turn:true,raw_ref:raw,archive_revision:'a'.repeat(64),start_ms:1,end_ms:2})));
    const journalDir=join(root,'activity-journal');
    let journal:ActivityJournal|undefined=new ActivityJournal({directory:journalDir,storage,now:()=>cutoff});
    cleanupScope(t).defer(()=>journal?.close());
    if(mode==='work-records-only'){
      await writeHandoffCompletion(storage,'owner',early.event_id,early.processed_event_id,
        {processed_event_id:final.processed_event_id,handoff_processed_event_id:early.processed_event_id},journal.work);
      assert.deepEqual(await storage.list('call-handoff-completions'),[]);
    }else{
      await writeHandoffCompletion(storage,'owner','newer-handoff','d:newer-early',
        {processed_event_id:'d:newer-final',handoff_processed_event_id:'d:newer-early'},journal.work);
      await storage.publish('call-handoff-completions',digest({principal_id:'owner',event_id:early.event_id}),
        Buffer.from(JSON.stringify({processed_event_id:final.processed_event_id,handoff_processed_event_id:early.processed_event_id})));
    }
    const snapshotFiles=async()=>Object.fromEntries(await Promise.all((await fs.readdir(journalDir)).sort().map(async name=>[name,await fs.readFile(join(journalDir,name))])));
    const before=await snapshotFiles();
    const options={storage_root:root,storage,removed_raw_refs:[raw,early.raw_ref],selected_records:[{namespace:'processed-event-sources',key:key(early)}]};
    const preview=await resetIntegrationConversation(options);
    assert.deepEqual(new Set(preview.blocked_raw_refs),new Set([raw,early.raw_ref]));
    assert.deepEqual(await snapshotFiles(),before);
    journal.close();journal=undefined;
    const beforeApply=await snapshotFiles();
    await assert.rejects(resetIntegrationConversation({...options,apply:true}),/RESET_D_SOURCE_CROSSES_CUTOFF/);
    assert.deepEqual(await snapshotFiles(),beforeApply);
    if(mode==='legacy-fallback-with-db'){
      const opened=WorkRecords.openReadOnly(journalDir)!;
      try{assert.equal(opened.work.handoff('owner',early.event_id),undefined);}finally{opened.close();}
    }
  }
});

test('missing D returns a public 404 instead of a storage exception after reset',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'reset-read-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
  const storage=new PosixStorage(root),archive=new RawArchive(storage,8192),native={create:never,status:never,cancel:never};
  const admission=new RunAdmission(storage,native,{max_pending_events:8,max_pending_bytes:65536,max_event_age_ms:10000,poll_interval_ms:10,native_idempotency_retention_ms:86400000,policy_version:'fixture'});
  const device={principal_id:'owner',device_id:'mac',device_type:'mac' as const,channel:'http',consent_ref:'fixture',token_sha256:sha256('fixture-device-token'),route_version:'fixture-route',output_modes:['text']};
  const runtime=new PersonalAIOSRuntime({storage,archive,admission,native,output:new OutputAuthority(storage),devices:[device],skill:'fixture',max_read_bytes:8192});
  cleanupScope(t).defer(async()=>{await runtime.close();await storage.close();});
  await assert.rejects(runtime.event(await runtime.authenticate('fixture-device-token'),'session','d:removed'),(error:unknown)=>!!error&&typeof error==='object'&&'code' in error&&error.code==='D_NOT_FOUND'&&'status' in error&&error.status===404);
});

test('offline reset previews without mutating activity-journal and deletes only matched conversational work records',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'reset-work-records-'));cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));
  const storage=new PosixStorage(root);cleanupScope(t).defer(()=>storage.close());
  const put=async(namespace:string,key:string,value:unknown)=>storage.publish(namespace,key,Buffer.from(JSON.stringify(value)));
  const dOld={principal_id:'owner',processed_event_id:'d:old',raw_ref:raw,media_type:'text',captured_at:new Date(cutoff-2).toISOString(),received_at:new Date(cutoff-1).toISOString(),content:{text:'old'}};
  const dKey=digest({principal_id:'owner',processed_event_id:'d:old'}),aKey=digest({principal_id:'owner',session_id:'s-old',processed_event_id:'d:old'});
  await put('processed-events',dKey,dOld);
  await put('admissions',aKey,{principal_id:'owner',processed_event_id:'d:old'});
  const scope=digest({principal_id:'owner',run_id:'run-old'});
  await put('output-journal',digest({scope,seq:0}),{operation:'open'});
  await put('processed-events',digest('d-later'),{...dOld,processed_event_id:'d:later',raw_ref:`l5:${'e'.repeat(64)}`,received_at:CONVERSATION_RESET_CUTOFF});
  const journalDir=join(root,'activity-journal');
  let journal:ActivityJournal|undefined=new ActivityJournal({directory:journalDir,storage,now:()=>cutoff});
  cleanupScope(t).defer(()=>journal?.close());
  const w=journal.work;
  w.put({principal_id:'owner',job_id:'req:old',kind:'request',origin_processed_event_id:'d:old',session_id:'s-old'});
  w.put({principal_id:'owner',job_id:'amend:old-origin',kind:'amendment',origin_processed_event_id:'d:old',session_id:'s-old'});
  w.put({principal_id:'owner',job_id:runWorkId(aKey),kind:'run',run_id:'run-old',session_id:'s-old',
    native_binding:{profile:'default',scope:'owner',requested_session_id:'s-old',instructions:'fixed',grant_toolsets:[]}});
  w.put({principal_id:'owner',job_id:'amend:old-run',kind:'amendment',run_id:'run-old',session_id:'s-old'});
  w.put({principal_id:'other',job_id:'req:other-origin',kind:'request',origin_processed_event_id:'d:old'});
  w.put({principal_id:'other',job_id:'run:other-run',kind:'run',run_id:'run-old'});
  w.put({principal_id:'owner',job_id:'req:later',kind:'request',origin_processed_event_id:'d:later',session_id:'s-new'});
  w.put({principal_id:'owner',job_id:'run:later',kind:'run',run_id:'run-later',session_id:'s-new'});
  w.put({principal_id:'owner',job_id:'amend:later',kind:'amendment',origin_processed_event_id:'d:later',run_id:'run-later'});
  w.put({principal_id:'owner',job_id:'session:old',kind:'session',session_id:'s-old',origin_processed_event_id:'d:old',run_id:'run-old'});
  const phone=w.bind({principal_id:'owner',job_id:'job-old',origin_processed_event_id:'d:old',run_id:'run-old',native_child_id:'child-old'});
  w.bind({principal_id:'owner',job_id:'camera:old',origin_processed_event_id:'d:old',run_id:'run-old'});

  // Preview reads uncheckpointed WAL via read-only snapshot with zero byte changes to sqlite/wal.
  const snapshotFiles=async()=>Object.fromEntries(await Promise.all((await fs.readdir(journalDir)).sort().map(async name=>[name,await fs.readFile(join(journalDir,name))])));
  const before=await snapshotFiles();
  assert.ok('activity-journal.sqlite-wal' in before);
  const options={storage_root:root,storage,removed_raw_refs:[raw],selected_records:[]};
  const preview=await resetIntegrationConversation(options);
  assert.deepEqual(await storage.list('run-bindings'),[]);
  assert.equal(preview.categories.find(c=>c.name==='output-journal')?.delete_count,1);
  const previewCat=preview.categories.find(c=>c.name==='work-records');
  assert.equal(previewCat?.delete_count,4);assert.equal(previewCat?.keep_count,9);
  assert.ok(previewCat!.delete_bytes>0&&previewCat!.keep_bytes>0);
  assert.deepEqual(await snapshotFiles(),before);
  journal.close();journal=undefined;

  const applied=await resetIntegrationConversation({...options,apply:true});
  assert.deepEqual(await storage.list('output-journal'),[]);
  const appliedCat=applied.categories.find(c=>c.name==='work-records');
  assert.equal(appliedCat?.delete_count,4);assert.equal(appliedCat?.keep_count,9);
  journal=new ActivityJournal({directory:journalDir,storage,now:()=>cutoff});
  assert.deepEqual(journal.work.list('owner').map(r=>r.job_id),['amend:later','camera:old','job-old','req:later','run:later','session:old',phone.parent_work_id!].sort());
  assert.deepEqual(journal.work.list('other').map(r=>r.job_id),['req:other-origin','run:other-run']);
  journal.close();journal=undefined;

  const repeated=await resetIntegrationConversation({...options,apply:true});
  assert.equal(repeated.categories.find(c=>c.name==='work-records')?.delete_count,0);
  assert.equal(repeated.categories.find(c=>c.name==='work-records')?.keep_count,9);
  const directRepeat=WorkRecords.resetConversation(journalDir,new Map([['k',{principal_id:'owner',processed_event_id:'d:old'}]]),new Map([['run-old','owner']]),true);
  assert.equal(directRepeat?.delete_count,0);assert.equal(directRepeat?.keep_count,9);

  await t.test('amendments follow their own cutoff and keep historical main outcomes without the old terminal',async()=>{
    const run_id='old-target',principal_id='owner',target_session_id='s',target_processed_event_id='d:target';
    const target=digest({principal_id,session_id:target_session_id,processed_event_id:target_processed_event_id});
    const old=digest('old'),later=digest('later'),missed=digest('missed');
    await put('processed-events',digest('target'),{...dOld,processed_event_id:target_processed_event_id});
    await put('processed-events',digest('before'),dOld);
    await put('admissions',target,{principal_id,processed_event_id:target_processed_event_id});
    await put('run-bindings',target,{run_id});
    const native={run_id,status:'completed',unprocessed_amendment_ids:[missed]};
    await put('run-terminals',target,{native,run_id,status:'completed'});
    for(const amendment_id of [old,later,missed]){
      const processed_event_id=amendment_id===old?'d:old':amendment_id===later?'d:later':'d:missed';
      const receipt={amendment_id,run_id,processed_event_id,target:'main',seq:1};
      await put('run-amendment-intents',amendment_id,{...receipt,principal_id,session_id:'s',target_session_id,target_processed_event_id,text:'more'});
      await put('run-amendment-receipts',amendmentQueuedReceiptKey(amendment_id),{...receipt,status:'queued'});
      if(amendment_id===old)await put('run-amendment-receipts',old,{...receipt,status:'processed'});
    }
    const seeded=new ActivityJournal({directory:journalDir,storage});
    try{
      seeded.work.put({kind:'run',principal_id,job_id:runWorkId(target),run_id,terminal_status:'completed',terminal_native:native});
      await seeded.work.importAmendments(storage);
      assert.ok(seeded.work.get(principal_id,amendmentWorkId(old)));
    }finally{seeded.close();}
    const legacy=digest('legacy');
    await put('run-amendment-intents',legacy,{run_id,principal_id});
    await put('run-amendment-receipts',amendmentQueuedReceiptKey(legacy),{status:'queued'});
    await resetIntegrationConversation({...options,apply:true});
    assert.deepEqual((await storage.list('run-amendment-intents')).sort(),[later,missed].sort());
    assert.deepEqual((await storage.list('run-amendment-receipts')).sort(),[later,missed].map(amendmentQueuedReceiptKey).sort());
    assert.deepEqual(await storage.list('run-terminals'),[]);
    const ro=WorkRecords.openReadOnly(journalDir)!;
    const admission=new RunAdmission(storage,{create:never,status:never,cancel:never},{max_pending_events:8,max_pending_bytes:65536,
      max_event_age_ms:10000,poll_interval_ms:10,native_idempotency_retention_ms:86400000,policy_version:'fixture'});
    admission.setWorkRecords(async()=>ro.work);
    try{
      assert.equal(ro.work.get(principal_id,runWorkId(target)),undefined);
      assert.equal(ro.work.get(principal_id,amendmentWorkId(old)),undefined);
      for(const [key,status] of [[later,'processed'],[missed,'missed']] as const){
        assert.equal(ro.work.get(principal_id,amendmentWorkId(key))?.amendment_receipt?.status,status);
        assert.equal((await admission.reconcileAmendment(principal_id,'s',key)).status,status);
      }
    }finally{await admission.close();ro.close();}
  });

  // Absent DB returns undefined without creating directory; unknown schema and pre-work_records v1 DB behave safely.
  const absentDir=join(root,'absent-journal');
  assert.equal(WorkRecords.resetConversation(absentDir,new Map(),new Map(),false),undefined);
  await assert.rejects(fs.stat(absentDir),{code:'ENOENT'});
  const legacyDir=join(root,'legacy-v1-journal');await fs.mkdir(legacyDir,{mode:0o700});
  const legacyDb=new DatabaseSync(join(legacyDir,'activity-journal.sqlite'));
  legacyDb.exec("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);INSERT INTO meta VALUES('schema','paios.activity-journal.v1');");legacyDb.close();
  assert.deepEqual(WorkRecords.resetConversation(legacyDir,new Map(),new Map(),false),{name:'work-records',delete_count:0,keep_count:0,delete_bytes:0,keep_bytes:0});
  const badDb=new DatabaseSync(join(journalDir,'activity-journal.sqlite'));
  badDb.exec("UPDATE meta SET value='paios.activity-journal.v99' WHERE key='schema'");badDb.close();
  assert.throws(()=>WorkRecords.resetConversation(journalDir,new Map([['k',{principal_id:'owner',processed_event_id:'d:later'}]]),new Map(),true),/RESET_DATABASE_SCHEMA_UNSUPPORTED/u);
});
