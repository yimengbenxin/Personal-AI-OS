import {scope} from './support/harness.ts';
import test from 'node:test';
import {waitForCondition as until} from './native-run-stream-fixture.ts';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive,FOLD_UNREAD_MS} from '../src/archive.ts';
import {SEGMENT_DIRECTORY,SEGMENT_TARGET_BYTES,TIER_NAMESPACES} from '../src/l5-layout.ts';
import {EVENT_SCHEMA,digest,sha256,type RawEvent,type TrustedContext} from '../src/contracts.ts';
import {countNames,growthFromCounters,measureStorageBudget,defaultStorageBudget} from '../src/storage-budget.ts';
import {generate,SEVEN,countTree} from '../tools/l5-production-sample.ts';
import {webdav} from './stream-materialized-fixture.ts';
import {restoreSessionLayout} from '../tools/restore-session-layout.ts';
import {consolidateSessions} from '../tools/consolidate-sessions.ts';

const at='2026-10-01T00:00:00.000Z',hour=3600000;
const trusted:TrustedContext={principal_id:'owner',device_id:'glasses',device_type:'glasses',consent_ref:'fixture',channel:'livekit',submission:'observation'};
const bytes=(text:string)=>Buffer.from(text);
async function root(t:test.TestContext,prefix='l5-layout-'){const path=await fs.mkdtemp(join(tmpdir(),prefix));scope(t).defer(()=>fs.rm(path,{recursive:true,force:true}));return path;}
async function files(path:string,namespace:string){try{return (await fs.readdir(join(path,namespace))).filter(name=>!name.startsWith('.'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}}
function archiveOf(storage:PosixStorage,now=()=>at){return new RawArchive(storage,320000,now);}
async function append(archive:RawArchive,id:string,seq:number,received=at){
  const raw:RawEvent={schema_version:EVENT_SCHEMA,event_id:id,device_id:'glasses',device_type:'glasses',captured_at:at,source:{channel:'livekit'},
    media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',payload:Buffer.alloc(3200,(id.charCodeAt(0)+seq)%251)};
  return archive.streams.append(raw,trusted,received,{track_id:'mic',stream_epoch:'epoch',seq,modality:'audio',format:'pcm_s16le:16000:1',
    source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'epoch',start_ms:seq*100,end_ms:(seq+1)*100}});
}

test('records layout: one home per name, first writer wins, aliases share bytes, no per-record files',async t=>{
  const path=await root(t),storage=new PosixStorage(path,{layout:'records'});scope(t).defer(()=>storage.close());await storage.recoverPending();
  const a=bytes('{"v":1}'),b=bytes('{"v":2}'),ka=sha256(a),slot=digest(['slot',1]);
  assert.deepEqual(await storage.publish('media-views',ka,a),a);
  assert.deepEqual(await storage.publish('media-views',ka,b),a,'first writer wins');
  assert.deepEqual(await storage.publishAliased('stream-revisions',ka,slot,a),a);
  assert.deepEqual(await storage.publishAliased('stream-revisions',sha256(b),slot,b),a,'an existing slot keeps its winner');
  await storage.publishMany('audio-consumer-attempts',[{key:sha256(b),bytes:b}]);
  for(let n=0;n<5;n++)assert.deepEqual((await storage.stageAlias('audio-consumer-attempts',sha256(b),digest(['frame',n]))).winner,b);
  await storage.flushNamespace('audio-consumer-attempts');
  const originals=Array.from({length:12},(_,n)=>Buffer.alloc(3200,n));
  await storage.publishMany('objects',originals.map(o=>({key:sha256(o),bytes:o})));
  assert.deepEqual(await storage.publish('objects',sha256(originals[0]!),originals[0]!),originals[0]);
  let range=Buffer.alloc(0);for await(const block of storage.readObjectRange(sha256(originals[7]!),17,100))range=Buffer.concat([range,block]);
  assert.deepEqual(range,originals[7]!.subarray(17,117));
  assert.equal((await storage.listHot('audio-consumer-attempts')).length,6);assert.equal((await storage.list('objects')).length,12);
  const entries=[];for await(const entry of storage.hotEntries('objects'))entries.push(entry);
  assert.equal(entries.length,12);assert.ok(entries.every(e=>e.size===3200&&e.modified>0));
  assert.equal(await storage.hotSize('stream-revisions',slot),a.length);assert.equal(await storage.objectSize('objects',sha256(originals[1]!)),3200);
  for(const namespace of [...TIER_NAMESPACES,'raw-ingress'])assert.deepEqual(await files(path,namespace),[],`${namespace} holds no per-record files`);
  assert.equal((await files(path,SEGMENT_DIRECTORY)).length,1,'twelve originals share one segment');
  for(const namespace of ['objects','media-views','stream-revisions','audio-consumer-attempts'])
    assert.equal((await fs.stat(join(path,namespace))).isDirectory(),true,'namespace discovery keeps its stable directory contract');
  await storage.removeOriginals([{namespace:'stream-revisions',key:ka}]);
  assert.deepEqual(await storage.read('stream-revisions',slot),a,'a remaining name keeps the shared bytes, like a hard link');
  await storage.close();
  const reader=new PosixStorage(path,{read_only:true});scope(t).defer(()=>reader.close());
  assert.deepEqual(await reader.read('stream-revisions',slot),a);assert.deepEqual(await reader.read('objects',sha256(originals[11]!)),originals[11]);
});

test('atomic replacement changes one row name and preserves its other aliases',async t=>{
  const path=await root(t),storage=new PosixStorage(path,{layout:'records'});scope(t).defer(()=>storage.close());
  const a=Buffer.from('old'),b=Buffer.from('new'),key=sha256(a),alias=digest('alias');
  await storage.publishAliased('manifests',key,alias,a);await storage.replace('manifests',key,b);
  assert.deepEqual(await storage.read('manifests',key),b);assert.deepEqual(await storage.read('manifests',alias),a);
  await storage.replace('objects',sha256(a),a);await storage.replace('objects',sha256(a),b);
  assert.deepEqual(await storage.read('objects',sha256(a)),b);
  assert.deepEqual(await files(path,'manifests'),[]);assert.deepEqual(await files(path,'objects'),[]);
});

test('legacy conversion and loose-only rollback refuse records data before changing it',async t=>{
  const path=await root(t),storage=new PosixStorage(path,{layout:'records'});scope(t).defer(()=>storage.close());
  const value=Buffer.from('original');await storage.publish('objects',sha256(value),value);
  await assert.rejects(restoreSessionLayout(path),/RECORDS_LAYOUT_DOWNGRADE_UNSUPPORTED/);
  await assert.rejects(consolidateSessions(path),/RECORDS_LAYOUT_LEGACY_CONVERTER_UNSUPPORTED/);
  assert.deepEqual(await storage.read('objects',sha256(value)),value);
});

test('same production-shaped input: the seven directories hold over 99% fewer names and every logical record survives',async t=>{
  const base=await root(t,'l5-sample-'),results:Record<string,Awaited<ReturnType<typeof generate>>>={};
  for(const layout of ['files','records'] as const)
    results[layout]=await generate({data:join(base,layout),layout,sessions:2,chunks:120,batch:5,singleEvery:3,frameV1Every:2,at});
  const before=results.files!,after=results.records!;
  assert.equal(before.chunks,after.chunks);
  assert.ok(before.names.seven>=8*before.chunks*0.9,`files layout writes about eight names per chunk (${before.names.seven})`);
  assert.ok(after.names.seven<=before.names.seven*0.01,`seven directories: ${before.names.seven} -> ${after.names.seven}`);
  assert.equal(after.logical_rows_total,before.names.record_layout_namespaces,'every per-record file became exactly one row');
  for(const namespace of SEVEN.filter(ns=>ns!=='objects'))assert.equal(after.logical_rows[namespace],before.names.seven_by_namespace[namespace],namespace);
  const files=new PosixStorage(join(base,'files','archive'),{read_only:true}),records=new PosixStorage(join(base,'records','archive'),{read_only:true});
  scope(t).defer(async()=>{await files.close();await records.close();});
  // Originals are content-addressed: identical input gives identical keys and bytes. Metadata carries receipt times, so its
  // names are compared by count above and read back here through each layout's own reader.
  const originals=await files.listHot('objects');assert.deepEqual(await records.listHot('objects'),originals);
  for(const key of originals)assert.deepEqual(await records.read('objects',key),await files.read('objects',key));
  for(const namespace of SEVEN)for(const storage of [files,records])for(const key of await storage.listHot(namespace))
    assert.equal(sha256(await storage.read(namespace,key)).length,64);
});

test('power loss: uncommitted segment tails and unregistered segment files are dropped at startup; committed originals continue',async t=>{
  const path=await root(t);let storage=new PosixStorage(path,{layout:'records'});await storage.recoverPending();
  const first=Array.from({length:4},(_,n)=>Buffer.alloc(3200,n+1));await storage.publishMany('objects',first.map(o=>({key:sha256(o),bytes:o})));await storage.close();
  const [segment]=await files(path,SEGMENT_DIRECTORY),file=join(path,SEGMENT_DIRECTORY,segment!);
  // A crash between the segment write and its row commit leaves bytes past the committed size; a crash before a rename leaves a pending file.
  await fs.appendFile(file,Buffer.alloc(5000,0xee));await fs.writeFile(join(path,SEGMENT_DIRECTORY,'.pending-crashed'),'partial');
  await fs.writeFile(join(path,SEGMENT_DIRECTORY,'999999999999.l5seg'),'never registered');
  storage=new PosixStorage(path,{layout:'records'});scope(t).defer(()=>storage.close());await storage.recoverPending();
  assert.equal((await fs.stat(file)).size,4*3200,'the uncommitted tail is truncated to the committed size');
  assert.deepEqual(await files(path,SEGMENT_DIRECTORY),[segment]);
  for(const o of first)assert.deepEqual(await storage.read('objects',sha256(o)),o);
  const next=Buffer.alloc(3200,9);await storage.publish('objects',sha256(next),next);
  assert.deepEqual(await storage.read('objects',sha256(next)),next);assert.equal((await fs.stat(file)).size,5*3200,'appends resume at the committed end');
});

test('core records survive startup before the optional counters table has been created',async t=>{
  const path=await root(t),original=bytes('acknowledged before statistics'),metadata=bytes('retained metadata');
  let storage=new PosixStorage(path,{layout:'records'});
  await storage.publish('objects',sha256(original),original);await storage.publish('media-views',sha256(metadata),metadata);await storage.close();
  const {DatabaseSync}=await import('node:sqlite'),db=new DatabaseSync(join(path,'session-records.sqlite'));
  try{db.exec('DROP TABLE l5_counters');}finally{db.close();}
  storage=new PosixStorage(path,{layout:'records'});scope(t).defer(()=>storage.close());await storage.recoverPending();
  assert.deepEqual(await storage.read('objects',sha256(original)),original);
  assert.deepEqual(await storage.read('media-views',sha256(metadata)),metadata);
  const since=new Date().toISOString().slice(0,13);assert.deepEqual(await storage.storageCounters(since),[]);
  const reader=new PosixStorage(path,{read_only:true});
  try{assert.deepEqual(await reader.storageCounters(since),[]);}finally{await reader.close();}
  const next=bytes('statistics begin after the reader opens');await storage.publish('media-views',sha256(next),next);await storage.flushStats();
  const counts=await storage.storageCounters(new Date().toISOString().slice(0,13));
  assert.equal(counts.filter(r=>r.namespace==='media-views').reduce((n,r)=>n+r.counts.created_records,0),1);
});

test('a batch crossing the segment target is split at original boundaries',async t=>{
  const path=await root(t),storage=new PosixStorage(path,{layout:'records'});scope(t).defer(()=>storage.close());
  const originals=Array.from({length:3},(_,n)=>Buffer.alloc(SEGMENT_TARGET_BYTES/2,n+1));
  await storage.publishMany('objects',originals.map(bytes=>({key:sha256(bytes),bytes})));
  const segments=await files(path,SEGMENT_DIRECTORY);assert.equal(segments.length,2);
  for(const segment of segments)assert.ok((await fs.stat(join(path,SEGMENT_DIRECTORY,segment))).size<=SEGMENT_TARGET_BYTES);
  for(const bytes of originals)assert.deepEqual(await storage.read('objects',sha256(bytes)),bytes);
});

test('a writer killed mid-stream restarts: every acknowledged chunk reads back and the lane continues',async t=>{
  const path=await root(t),script=join(path,'writer.ts'),here=fileURLToPath(new URL('.',import.meta.url));
  await fs.writeFile(script,`import {PosixStorage} from ${JSON.stringify(join(here,'../src/storage.ts'))};
import {RawArchive} from ${JSON.stringify(join(here,'../src/archive.ts'))};
const storage=new PosixStorage(${JSON.stringify(join(path,'hot'))},{layout:'records'});await storage.recoverPending();
const archive=new RawArchive(storage,320000,()=>'${at}');
for(let seq=0;;seq++){const raw={schema_version:'paios.event.v1',event_id:'lane',device_id:'glasses',device_type:'glasses',captured_at:'${at}',source:{channel:'livekit'},
  media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',payload:Buffer.alloc(3200,seq%251)};
  await archive.streams.append(raw,${JSON.stringify(trusted)},'${at}',{track_id:'mic',stream_epoch:'epoch',seq,modality:'audio',format:'pcm_s16le:16000:1',
    source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'epoch',start_ms:seq*100,end_ms:(seq+1)*100}});
  process.stdout.write(seq+'\\n');}
`);
  const child=spawn(process.execPath,[script],{stdio:['ignore','pipe','inherit']});let acked=-1,buffer='';
  await new Promise<void>((resolve,reject)=>{child.stdout.on('data',data=>{buffer+=data;const lines=buffer.split('\n');buffer=lines.pop()!;
    for(const line of lines)acked=Number(line);if(acked>=40&&!child.killed)child.kill('SIGKILL');});
    child.once('exit',()=>resolve());child.once('error',reject);});
  const storage=new PosixStorage(join(path,'hot'),{layout:'records'});await storage.recoverPending();
  const archive=archiveOf(storage);scope(t).defer(async()=>{await archive.close();await storage.close();});
  const ref=`l5:${digest({event_id:'lane',principal_id:'owner',device_id:'glasses'})}`,before=(await archive.streams.head(ref))!;
  assert.ok(before.revision>=acked+1,`all ${acked+1} acknowledged chunks are committed (found ${before.revision})`);
  const seq=before.revision,raw:RawEvent={schema_version:EVENT_SCHEMA,event_id:'lane',device_id:'glasses',device_type:'glasses',captured_at:at,
    source:{channel:'livekit'},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',payload:Buffer.alloc(3200,seq%251)};
  await archive.streams.append(raw,trusted,at,{track_id:'mic',stream_epoch:'epoch',seq,modality:'audio',format:'pcm_s16le:16000:1',
    source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'epoch',start_ms:seq*100,end_ms:(seq+1)*100}});
  const head=(await archive.streams.head(ref))!;assert.equal(head.revision,seq+1,'the lane continues after the restart');
  for(const chunk of head.chunks)assert.deepEqual(await archive.streams.verifiedPcm(chunk),Buffer.alloc(3200,chunk.seq%251));
});

test('records writers initialize a fresh root before checking its explicit reserve',async t=>{
  const base=await root(t);
  for(const namespace of ['objects','media-views']){
    const storage=new PosixStorage(join(base,namespace),{layout:'records',min_free_bytes:1,min_free_inodes:1});scope(t).defer(()=>storage.close());
    const value=Buffer.from(namespace);await storage.publish(namespace,sha256(value),value);assert.deepEqual(await storage.read(namespace,sha256(value)),value);
  }
});

test('a normal read is durable before its result is acknowledged, including immediate SIGKILL',async t=>{
  const path=await root(t),storage=new PosixStorage(path,{layout:'records'}),archive=archiveOf(storage),saved=await append(archive,'read-crash',0);
  await archive.close();await storage.close();const since=Date.now(),script=join(path,'reader.ts'),here=fileURLToPath(new URL('.',import.meta.url));
  await fs.writeFile(script,`import {PosixStorage} from ${JSON.stringify(join(here,'../src/storage.ts'))};
import {RawArchive} from ${JSON.stringify(join(here,'../src/archive.ts'))};
const storage=new PosixStorage(${JSON.stringify(path)},{layout:'records'}),archive=new RawArchive(storage,320000);
await archive.readRecord(${JSON.stringify(saved.event.raw_ref)},'owner',${JSON.stringify(saved.event.archive_revision)});
process.stdout.write('READ_ACK\\n');setInterval(()=>{},1000);
`);
  const child=spawn(process.execPath,[script],{stdio:['ignore','pipe','inherit']});let acknowledged=false;
  await new Promise<void>((resolve,reject)=>{child.stdout.once('data',()=>{acknowledged=true;child.kill('SIGKILL');});child.once('exit',()=>resolve());child.once('error',reject);});
  assert.equal(acknowledged,true);const reader=new PosixStorage(path,{read_only:true});scope(t).defer(()=>reader.close());
  assert.ok(await reader.lastSessionRead(saved.event.raw_ref)>=since,'the unread clock must survive a crash immediately after a successful user read');
});

test('reader-first: a lane begun by the files writer continues under the records writer and back; folded and cold references keep resolving',async t=>{
  const path=await root(t),dav=await webdav(t,path),hot=join(path,'hot');
  let storage=new PosixStorage(hot,{cold:dav.config,layout:'files'}),archive=archiveOf(storage);
  const done=await append(archive,'done',0);await append(archive,'done',1);await archive.finalizeSession(done.event.raw_ref);
  const coldRecords=[{namespace:'media-views',key:sha256('cold view'),bytes:bytes('cold view')}];
  await storage.publish('media-views',coldRecords[0]!.key,coldRecords[0]!.bytes);await storage.moveCold(coldRecords);await storage.removeOriginals(coldRecords);
  const early=await append(archive,'lane',0);await append(archive,'lane',1);await archive.close();await storage.close();
  storage=new PosixStorage(hot,{cold:dav.config,layout:'records'});archive=archiveOf(storage);await storage.recoverPending();
  await append(archive,'lane',2);const late=await append(archive,'lane',3);
  assert.equal((await archive.readRecord(early.event.raw_ref,'owner',early.event.archive_revision)).kind,'stream','a pinned files-era revision');
  assert.deepEqual(Buffer.from((await archive.readExactChunk(done.event,done.chunk,3200)).bytes),Buffer.alloc(3200,'d'.charCodeAt(0)%251));
  assert.deepEqual(await storage.read('media-views',coldRecords[0]!.key),coldRecords[0]!.bytes);
  await archive.close();await storage.close();
  storage=new PosixStorage(hot,{cold:dav.config,layout:'files'});archive=archiveOf(storage);scope(t).defer(async()=>{await archive.close();await storage.close();});
  await append(archive,'lane',4);
  const head=(await archive.streams.head(late.event.raw_ref))!;assert.equal(head.revision,5);
  for(const chunk of head.chunks)assert.deepEqual(await archive.streams.verifiedPcm(chunk),Buffer.alloc(3200,('l'.charCodeAt(0)+chunk.seq)%251));
  const names=new Set<string>();for(const namespace of ['stream-revisions','objects'])for(const key of await storage.listHot(namespace)){
    assert.ok(!names.has(`${namespace}/${key}`),'one home per name');names.add(`${namespace}/${key}`);}
});

test('archive snapshot copies sealed segments and restores rows and originals',async t=>{
  const path=await root(t),hot=join(path,'hot'),storage=new PosixStorage(hot,{layout:'records'}),archive=archiveOf(storage);
  scope(t).defer(async()=>{await archive.close();await storage.close();});
  const receipts=[];for(let seq=0;seq<6;seq++)receipts.push(await append(archive,'snap',seq));
  const receipt=await archive.snapshot();
  const [segment]=await files(hot,SEGMENT_DIRECTORY);
  assert.notEqual((await fs.stat(join(receipt.root,SEGMENT_DIRECTORY,segment!))).ino,(await fs.stat(join(hot,SEGMENT_DIRECTORY,segment!))).ino,'independent snapshot inode');
  await append(archive,'snap',6);
  assert.equal((await files(hot,SEGMENT_DIRECTORY)).length,2,'the snapshot sealed the open segment');
  const restored=join(path,'restored');await fs.cp(receipt.root,restored,{recursive:true});
  const back=new PosixStorage(restored,{layout:'records'}),reader=archiveOf(back);scope(t).defer(async()=>{await reader.close();await back.close();});
  await back.recoverPending();await reader.restoreSnapshot(archive);
  for(const r of receipts)assert.deepEqual(Buffer.from((await reader.readExactChunk(r.event,r.chunk,3200)).bytes),Buffer.alloc(3200,('s'.charCodeAt(0)+r.chunk.seq)%251));
  assert.equal((await reader.streams.head(receipts[0]!.event.raw_ref))!.revision,6);
});

test('owner deletion zeroes segment bytes; eviction and folds leave them until the whole segment is dead',async t=>{
  const path=await root(t),storage=new PosixStorage(path,{layout:'records'});scope(t).defer(()=>storage.close());await storage.recoverPending();
  const a=Buffer.alloc(3200,0x61),b=Buffer.alloc(3200,0x62);await storage.publishMany('objects',[{key:sha256(a),bytes:a},{key:sha256(b),bytes:b}]);
  const [segment]=await files(path,SEGMENT_DIRECTORY),file=join(path,SEGMENT_DIRECTORY,segment!);
  await storage.removeOriginals([{namespace:'objects',key:sha256(a)}]);
  const content=await fs.readFile(file);assert.ok(content.subarray(0,3200).every(x=>x===0),'deleted bytes are erased');assert.deepEqual(content.subarray(3200),b);
  await assert.rejects(storage.read('objects',sha256(a)),{code:'ENOENT'});
  await storage.sealSegments();await storage.removeOriginals([{namespace:'objects',key:sha256(b)}],{erase:false});
  assert.deepEqual(await files(path,SEGMENT_DIRECTORY),[],'a dead sealed segment is unlinked');
});

for(const cancel of [false,true])test(`a pinned segment finishes erasure when its reader ${cancel?'cancels':'completes'}`,async t=>{
  const path=await root(t),storage=new PosixStorage(path,{layout:'records'});scope(t).defer(()=>storage.close());
  const a=Buffer.alloc(128*1024,0x61),b=Buffer.alloc(3200,0x62);await storage.publishMany('objects',[{key:sha256(a),bytes:a},{key:sha256(b),bytes:b}]);
  const [segment]=await files(path,SEGMENT_DIRECTORY),file=join(path,SEGMENT_DIRECTORY,segment!);
  const reader=storage.readObjectRange(sha256(a),0,a.length),first=await reader.next();assert.deepEqual(first.value,a.subarray(0,65536));
  await storage.removeOriginals([{namespace:'objects',key:sha256(a)}]);assert.deepEqual((await fs.readFile(file)).subarray(0,a.length),a,'active reads keep their original bytes');
  if(cancel)await reader.return(undefined);else{const rest=[];for await(const block of reader)rest.push(block);assert.deepEqual(Buffer.concat(rest),a.subarray(65536));}
  assert.ok((await fs.readFile(file)).subarray(0,a.length).every(byte=>byte===0),'the final pin release must settle the durable erasure');
  assert.deepEqual(await storage.read('objects',sha256(b)),b);
});

for(const erase of [false,true])test(`a failed deletion WAL sync leaves segment bytes intact until recovery (erase=${erase})`,async t=>{
  const path=await root(t),storage=new PosixStorage(path,{layout:'records'}),a=Buffer.alloc(3200,0x61),b=Buffer.alloc(3200,0x62);
  await storage.publishMany('objects',[{key:sha256(a),bytes:a},{key:sha256(b),bytes:b}]);await storage.sealSegments();
  const [segment]=await files(path,SEGMENT_DIRECTORY),file=join(path,SEGMENT_DIRECTORY,segment!);
  const open=fs.open.bind(fs),fault=t.mock.method(fs,'open',async(...args:Parameters<typeof fs.open>)=>{
    const handle=await open(...args);if(String(args[0]).endsWith('session-records.sqlite-wal'))handle.sync=async()=>{throw new Error('WAL_SYNC_FAILED');};return handle;
  });
  const selection=erase?[{namespace:'objects',key:sha256(a)}]:[a,b].map(value=>({namespace:'objects',key:sha256(value)}));
  await assert.rejects(storage.removeOriginals(selection,{erase}),/WAL_SYNC_FAILED/);
  assert.deepEqual(await fs.readFile(file),Buffer.concat([a,b]),'no erasure or unlink before the WAL sync succeeds');
  fault.mock.restore();await storage.close();
  const restarted=new PosixStorage(path,{layout:'records'});scope(t).defer(()=>restarted.close());await restarted.recoverPending();
  if(erase){const remaining=await fs.readFile(file);assert.ok(remaining.subarray(0,3200).every(byte=>byte===0));assert.deepEqual(await restarted.read('objects',sha256(b)),b);}
  else assert.deepEqual(await files(path,SEGMENT_DIRECTORY),[],'recovery reclaims the now durable dead segment');
});

test('write counters record per-class creations and removals in both layouts and persist',async t=>{
  const path=await root(t),hour0=new Date().toISOString().slice(0,13);
  let storage=new PosixStorage(path,{layout:'files'});const v=bytes('{"x":1}');
  await storage.publishAliased('stream-revisions',sha256(v),digest(['slot',0]),v);await storage.publish('objects',sha256('o'),bytes('o'));
  await storage.removeOriginals([{namespace:'objects',key:sha256('o')}]);
  await storage.trackSessionRecords(`l5:${sha256('session')}`,[{namespace:'objects',key:sha256('o')}]);await storage.close();
  storage=new PosixStorage(path,{layout:'records'});scope(t).defer(()=>storage.close());
  await storage.publishAliased('stream-revisions',sha256('{"y":2}'),digest(['slot',1]),bytes('{"y":2}'));await storage.publish('objects',sha256('p'),bytes('p'));
  await storage.flushStats();
  const rows=await storage.storageCounters(hour0),find=(ns:string,layout:string)=>rows.filter(r=>r.namespace===ns&&r.layout===layout).map(r=>r.counts);
  assert.deepEqual(find('stream-revisions','files'),[{created_records:2,created_names:2,created_inodes:1,created_bytes:v.length,removed_records:0,removed_names:0,freed_inodes:0}]);
  assert.deepEqual(find('objects','files'),[{created_records:1,created_names:1,created_inodes:1,created_bytes:1,removed_records:1,removed_names:1,freed_inodes:1}]);
  assert.deepEqual(find('stream-revisions','records'),[{created_records:2,created_names:0,created_inodes:0,created_bytes:7,removed_records:0,removed_names:0,freed_inodes:0}]);
  assert.deepEqual(find(SEGMENT_DIRECTORY,'records'),[{created_records:0,created_names:1,created_inodes:1,created_bytes:0,removed_records:0,removed_names:0,freed_inodes:0}]);
  const growth=growthFromCounters(rows.map(r=>({hour:r.hour,counts:r.counts})),Date.parse(`${hour0}:00:00Z`)+25*hour);
  assert.ok(growth&&growth.net_inodes_per_day>0&&growth.window_hours===25);
});

test('24 h unread: folding and eviction wait 24 h after the last normal-use read; verification reads do not count',async t=>{
  const path=await root(t),dav=await webdav(t,path),hot=join(path,'hot'),storage=new PosixStorage(hot,{layout:'records',cold:dav.config}),archive=archiveOf(storage);
  scope(t).defer(async()=>{await archive.close();await storage.close();});
  const ended=await append(archive,'ended',0);await archive.endSession(ended.event.raw_ref);const now=Date.now();
  await archive.maintenance(1,now+FOLD_UNREAD_MS-hour);assert.equal(await storage.readFinal(ended.event.raw_ref),null,'ended 23 h ago');
  const old=await append(archive,'old',0);await archive.endSession(old.event.raw_ref);
  const endedAt=new Date(now-30*hour);await fs.utimes(join(hot,'session-ends',old.event.raw_ref.slice(3)),endedAt,endedAt);
  // Proof-only (verification) reads and storage-level reads leave the clock alone; a payload read is normal use.
  await archive.readRecord(old.event.raw_ref,'owner',old.event.archive_revision,{proof_only:true});
  await archive.readRecord(old.event.raw_ref,'owner',old.event.archive_revision,{read_purpose:'system'});
  await archive.readExactChunk(old.event,old.chunk,3200,{read_purpose:'system'});
  await archive.streams.verifiedPcm(old.chunk);assert.equal(await storage.lastSessionRead(old.event.raw_ref),0);
  await archive.readRecord(old.event.raw_ref,'owner',old.event.archive_revision);
  const read=await storage.lastSessionRead(old.event.raw_ref);assert.ok(read>=now);
  await archive.maintenance(1,read+hour);assert.equal(await storage.readFinal(old.event.raw_ref),null,'ended 30 h ago but read just now');
  await until(async()=>{await archive.maintenance(1,read+FOLD_UNREAD_MS+hour);return !!await storage.readFinal(old.event.raw_ref)&&!!await storage.readFinal(ended.event.raw_ref);});
  assert.ok(await storage.readFinal(old.event.raw_ref),'folded 24 h after the read');assert.ok(await storage.readFinal(ended.event.raw_ref));
  // Eviction keeps a read session's audio hot for hot_days after the read; the verified cold copy then serves it.
  // An unsealed session stays hot while its latest append or normal read is recent.
  const kept=await append(archive,'kept',0);await archive.endSession(kept.event.raw_ref);await archive.finalizeSession(kept.event.raw_ref);
  const audio=(await storage.readFinal(kept.event.raw_ref))!.object_hash;
  await archive.readExactChunk(kept.event,kept.chunk,3200);
  const keptRead=await storage.lastSessionRead({namespace:'objects',key:audio});assert.ok(keptRead>=now,'the folded audio maps to its session read clock');
  await archive.moveCold(1,keptRead+12*hour);assert.ok(await storage.readHot('objects',audio));
  await until(async()=>{await archive.moveCold(1,keptRead+25*hour);return !(await storage.listHot('objects')).includes(audio);});
  assert.deepEqual(Buffer.from((await archive.readExactChunk(kept.event,kept.chunk,3200)).bytes),Buffer.alloc(3200,'k'.charCodeAt(0)%251));
  await storage.flushStats();await storage.close();
  const reopened=new PosixStorage(hot,{read_only:true});scope(t).defer(()=>reopened.close());
  assert.ok(await reopened.lastSessionRead(old.event.raw_ref)>=read,'read clocks persist');
});

test('normal reads protect finite originals and a folded session\'s retained overflow objects',async t=>{
  const path=await root(t),storage=new PosixStorage(path,{layout:'records'}),archive=archiveOf(storage);scope(t).defer(async()=>{await archive.close();await storage.close();});
  const raw:RawEvent={schema_version:EVENT_SCHEMA,event_id:'finite',device_id:'glasses',device_type:'glasses',captured_at:at,source:{channel:'livekit'},
    media_type:'file',mime:'application/octet-stream',representation:'uploaded_original',payload:Buffer.from('finite original')};
  const event=await archive.archive(raw,trusted);await archive.readRecord(event.raw_ref,'owner',event.archive_revision);
  assert.ok(await storage.lastSessionRead({namespace:'objects',key:event.payload_sha256})>0,'a finite original has no stream inflight ledger');
  assert.ok(await storage.lastSessionRead({namespace:'manifests',key:event.raw_ref.slice(3)})>0);
  const ref=`l5:${sha256('overflow-session')}`,original=Buffer.from('retained'),aggregate=Buffer.from('aggregate');
  await storage.publishMany('objects',[{key:sha256(original),bytes:original},{key:sha256(aggregate),bytes:aggregate}]);
  await storage.publishFinal({schema:'paios.session.final.v1',raw_ref:ref,object_hash:sha256(aggregate),bytes:aggregate.length,records:[],objects:[],
    retained_objects:[{key:sha256(original),format:'pcm_s16le:16000:1'}],ended_by:'capture_stopped'});
  await storage.completeFinal(ref);await storage.noteSessionRead(ref);
  assert.ok(await storage.lastSessionRead({namespace:'objects',key:sha256(original)})>0,'overflow stays associated with the session after cleanup');
});

test('storage budget: statfs inodes, a bounded name count and counter growth decide the verdict',async t=>{
  const path=await root(t);for(let n=0;n<30;n++)await fs.writeFile(join(path,`f${n}`),'x');
  assert.deepEqual((await countNames(path,10)).complete,false);assert.equal((await countNames(path,100)).counted,30);
  const policy=defaultStorageBudget(path,1);policy.filesystems[0]!.max_names=40;policy.filesystems[0]!.red_free_inodes=1;policy.filesystems[0]!.yellow_used_ratio=1;
  const green=await measureStorageBudget(policy);assert.equal(green.filesystems[0]!.names?.counted,30);assert.equal(green.verdict,'green');
  policy.filesystems[0]!.max_names=35;const yellow=await measureStorageBudget(policy);
  assert.equal(yellow.verdict,'yellow','30 of 35 names is past the 80% warning');assert.deepEqual(yellow.filesystems[0]!.reasons,['FILE_NAMES_NEAR_BUDGET']);
  policy.filesystems[0]!.max_names=20;const red=await measureStorageBudget(policy);
  assert.equal(red.verdict,'red');assert.ok(red.filesystems[0]!.reasons.includes('FILE_NAMES_OVER_BUDGET'));
  policy.filesystems[0]!.max_names=1000;const free=green.filesystems[0]!.inodes.free;
  const soon=await measureStorageBudget(policy,{growth:{'storage-root':{net_inodes_per_day:free/3,net_names_per_day:0,window_hours:48,basis:'fixture'}}});
  assert.equal(soon.verdict,'red');assert.ok(soon.filesystems[0]!.reasons.includes('INODE_FLOOR_WITHIN_RED_DAYS'));
  const planned=await measureStorageBudget(policy,{planned:{'storage-root':{inodes:green.filesystems[0]!.inodes.total,bytes:0}}});
  assert.ok(planned.filesystems[0]!.reasons.includes('INODE_FLOOR_CROSSED'),'a planned peak that eats every free inode crosses the floor');
  await assert.rejects(measureStorageBudget(policy,{planned:{'misspelled-disk':{inodes:free}}}),/INVALID_STORAGE_BUDGET_PLANNED_PEAK/);
  await assert.rejects(measureStorageBudget(policy,{planned:{'storage-root':{inodes:Number.MAX_SAFE_INTEGER+1}}}),/INVALID_STORAGE_BUDGET_PLANNED_PEAK/);
  const tool=fileURLToPath(new URL('../tools/storage-budget.ts',import.meta.url)),policyFile=join(path,'policy.json');
  await fs.writeFile(policyFile,JSON.stringify({...policy,filesystems:[{...policy.filesystems[0],max_names:5}]}));
  const exit=await new Promise<number>(resolve=>spawn(process.execPath,[tool,'--policy',policyFile],{stdio:'ignore'}).once('exit',code=>resolve(code!)));
  assert.equal(exit,20,'the release-gate CLI exits 20 on red');
});

test('storage budget counts directory entries on their own filesystem, including hard links and symlinks',async t=>{
  const path=await root(t),local=join(path,'local'),other=join(path,'other');
  await fs.mkdir(local);await fs.mkdir(other);await fs.writeFile(join(path,'direct'),'x');
  await fs.writeFile(join(local,'item'),'x');await fs.link(join(local,'item'),join(local,'alias'));
  await fs.symlink('local/item',join(path,'link'));await fs.writeFile(join(other,'foreign-a'),'x');await fs.writeFile(join(other,'foreign-b'),'x');
  const stat=fs.stat.bind(fs);t.mock.method(fs,'stat',async(location:Parameters<typeof fs.stat>[0])=>{
    const result=await stat(location);return String(location)===other?Object.assign(result,{dev:result.dev+1}):result;
  });
  const policy=defaultStorageBudget(path,1);policy.filesystems[0]!.max_names=100;
  const report=await measureStorageBudget(policy);
  assert.equal(report.filesystems[0]!.names?.counted,6);
  assert.ok(report.filesystems[0]!.reasons.includes('FILESYSTEM_BUDGET_MISSING'));
  policy.filesystems[0]!.names_root=other;
  await assert.rejects(measureStorageBudget(policy),/STORAGE_BUDGET_PATHS_SPAN_DEVICES/);
  policy.filesystems[0]!.names_root=path;
  policy.filesystems.push({...defaultStorageBudget(other,1).filesystems[0]!,label:'other'});
  const both=await measureStorageBudget(policy);
  assert.deepEqual(both.filesystems.map(disk=>disk.names?.counted),[6,2]);
  assert.ok(!both.filesystems[0]!.reasons.includes('FILESYSTEM_BUDGET_MISSING'));
});

test('the storage resource clock writes the budget report for the release gate',async t=>{
  const path=await root(t),storage=new PosixStorage(path,{layout:'records',min_free_inodes:1});scope(t).defer(()=>storage.close());
  await storage.publish('media-views',sha256('v'),bytes('v'));await storage.monitorReserve();
  const report=JSON.parse(await fs.readFile(join(path,'storage-budget.json'),'utf8'));
  assert.equal(report.schema,'paios.storage-budget.v1');assert.equal(report.filesystems[0].label,'storage-root');
  assert.equal(report.filesystems[0].names.limit,300000);assert.equal(report.filesystems[0].growth,null,'no growth estimate before 24 h of counters');
  const tree=await countTree(path);assert.ok(tree.names<=4);
});

test('a separate record segment disk has its own budget and reserve',async t=>{
  const path=await root(t),segment=join(path,'segments-disk');await fs.mkdir(segment);
  const storage=new PosixStorage(path,{layout:'records',segment_root:segment,min_free_inodes:1});scope(t).defer(()=>storage.close());
  const stat=fs.stat.bind(fs),statfs=fs.statfs.bind(fs);let full=true;
  t.mock.method(fs,'stat',async(location:Parameters<typeof fs.stat>[0])=>{
    const value=await stat(location);return String(location).startsWith(segment)?Object.assign(value,{dev:value.dev+1}):value;
  });
  t.mock.method(fs,'statfs',async(location:Parameters<typeof fs.statfs>[0])=>{
    const value=await statfs(location);return full&&String(location).startsWith(segment)?Object.assign(value,{bavail:0}):value;
  });
  const content=bytes('separate-volume');
  await assert.rejects(storage.publish('objects',sha256(content),content),/L5_DISK_RESERVE_EXHAUSTED/);
  await assert.rejects(storage.replace('objects',sha256(content),content),/L5_DISK_RESERVE_EXHAUSTED/);
  await assert.rejects(storage.publishObjectStream((async function*(){yield content;})()),/L5_DISK_RESERVE_EXHAUSTED/);
  full=false;await storage.publish('objects',sha256(content),content);await storage.monitorReserve();
  const report=JSON.parse(await fs.readFile(join(path,'storage-budget.json'),'utf8'));
  assert.deepEqual(report.filesystems.map((disk:{label:string})=>disk.label),['storage-root','segment-root']);
  assert.ok(report.filesystems.every((disk:{reasons:string[]})=>!disk.reasons.includes('FILESYSTEM_BUDGET_MISSING')));
});
