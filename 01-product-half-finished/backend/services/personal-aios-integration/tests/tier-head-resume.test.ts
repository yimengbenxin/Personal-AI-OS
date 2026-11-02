import test from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EVENT_SCHEMA,digest} from '../src/contracts.ts';
import type {RawEvent,TrustedContext} from '../src/contracts.ts';
import {PosixStorage} from '../src/storage.ts';
import {StreamArchive,streamManifestRevision} from '../src/stream-archive.ts';
import type {StreamManifest,TrackChunk} from '../src/stream-archive.ts';
const at='2026-10-01T00:00:00.000Z',deferred=new Error('tick deadline');
const trusted:TrustedContext={principal_id:'owner',device_id:'glasses',device_type:'glasses',consent_ref:'consent',channel:'livekit',submission:'observation'};
const budget={max_chunk_bytes:4096,max_total_bytes:65536,max_chunks:64,max_revisions:64,max_seq:100};
const raw=(event_id='resume'):RawEvent=>({schema_version:EVENT_SCHEMA,event_id,device_id:'glasses',device_type:'glasses',captured_at:at,
  source:{channel:'livekit'},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',payload:Buffer.alloc(200)});
const chunk=(seq:number):TrackChunk=>({track_id:'mic',stream_epoch:'epoch',seq,modality:'audio',format:'pcm_s16le:1000:1',
  source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'epoch',start_ms:seq*100,end_ms:(seq+1)*100}});
async function fixture(t:test.TestContext,legacy=false){
  const root=await fs.mkdtemp(join(tmpdir(),'paios-head-resume-')),storage=new PosixStorage(root,{layout:'files'}),writer=new StreamArchive(storage,budget);
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  let rawRef='';const manifests:StreamManifest[]=[];
  for(let seq=0;seq<8;seq++){
    rawRef=(await writer.append(raw(),trusted,at,chunk(seq))).event.raw_ref;
    manifests.push((await writer.head(rawRef))!);
  }
  if(legacy){let prior:StreamManifest|null=null;
    for(const m of manifests){const next:StreamManifest={schema:'paios.stream.v1',raw_ref:rawRef,revision:m.revision,parent:prior?digest(prior):null,event:m.event,chunks:m.chunks,extents:m.extents};
      await storage.replace('stream-revisions',digest([rawRef,m.revision]),Buffer.from(JSON.stringify(next)));prior=next;}
  }
  const archive=new StreamArchive(storage,budget),seen:number[]=[],read=storage.read.bind(storage);
  const aliases=new Map(Array.from({length:64},(_,n)=>[digest([rawRef,n+1]),n+1]));
  storage.read=async(n,k)=>{const revision=n==='stream-revisions'?aliases.get(k):undefined;if(revision)seen.push(revision);return read(n,k);};
  return {storage,archive,rawRef,seen};
}
const checkpoint=(limit=5)=>{let count=0;return async()=>{if(++count>limit)throw deferred;};};
for(const legacy of [false,true])test(`resumable ${legacy?'v1':'v2'} head advances across deadlines and observes concurrent append`,async t=>{
  const {storage,archive,rawRef,seen}=await fixture(t,legacy);
  let last=0,result:StreamManifest|null=null,appended=false;
  for(let tick=0;tick<12&&!result;tick++){
    let steps=0;
    try{result=await archive.head(rawRef,{resume:true,checkpoint:async()=>{
      if(++steps>5){
        if(!appended){const proofReads=[...seen];await new StreamArchive(storage,budget).append(raw(),trusted,at,chunk(8));seen.splice(0,seen.length,...proofReads);appended=true;}
        throw deferred;
      }
    }});}catch(error){assert.equal(error,deferred);const reached=Math.max(...seen);assert.ok(reached>last,`proof stalled at ${last}`);last=reached;}
    seen.length=0;
  }
  assert.ok(result);assert.equal(result.revision,9);
  const expected=await new StreamArchive(storage,budget).head(rawRef);
  assert.deepEqual(result,expected);assert.equal(streamManifestRevision(result),streamManifestRevision(expected!));
  seen.length=0;await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  assert.ok(seen.includes(1),'successful completion discards temporary proof');
  const restarted=new StreamArchive(storage,budget);seen.length=0;
  await assert.rejects(restarted.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  assert.ok(seen.includes(1),'a process restart has no persistent preparation cursor');
});
test('ordinary checkpoint heads keep their fresh-read semantics; explicit invalidation restarts preparation',async t=>{
  const {archive,rawRef,seen}=await fixture(t);
  for(let attempt=0;attempt<2;attempt++){
    seen.length=0;await assert.rejects(archive.head(rawRef,{checkpoint:checkpoint(2)}),error=>error===deferred);
    assert.equal(Math.max(...seen),2);
  }
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  archive.invalidateHead(rawRef);seen.length=0;
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  assert.ok(seen.includes(1));assert.equal(Math.max(...seen),2);
});
test('deletion and corrupt boundary invalidate partial preparation',async t=>{
  const {storage,archive,rawRef,seen}=await fixture(t);
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  await storage.publish('owner-deletions',rawRef.slice(3),Buffer.from(JSON.stringify({raw_ref:rawRef})));
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),/RAW_DELETED/);
  await fs.unlink(join(storage.root,'owner-deletions',rawRef.slice(3)));
  seen.length=0;await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  assert.ok((seen as readonly number[]).includes(1));
  const key=digest([rawRef,2]),original=await storage.read('stream-revisions',key);
  await storage.replace('stream-revisions',key,Buffer.from('{"schema":"broken"}'));
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:async()=>{}}),/STREAM_REVISION_INTEGRITY/);
  await storage.replace('stream-revisions',key,original);seen.length=0;
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  assert.ok(seen.includes(1));
});
test('explicit invalidation during a suspended checkpoint cannot publish its prepared head',async t=>{
  const {archive,rawRef}=await fixture(t),entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const reading=archive.head(rawRef,{resume:true,checkpoint:async()=>{entered.resolve();await resume.promise;}});
  await entered.promise;archive.invalidateHead(rawRef);resume.resolve();
  await assert.rejects(reading,/STREAM_HEAD_INVALIDATED/);
  assert.equal((await archive.head(rawRef))!.revision,8);
});
test('a recreated revision chain restarts proof and bounded partial lanes evict the oldest',async t=>{
  const {storage,archive,rawRef,seen}=await fixture(t);
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  for(let n=0;n<4;n++){
    const ref=(await new StreamArchive(storage,budget).append(raw(`other-${n}`),trusted,at,chunk(0))).event.raw_ref;
    let steps=0;await assert.rejects(archive.head(ref,{resume:true,checkpoint:async()=>{if(++steps>3)throw deferred;}}),error=>error===deferred);
  }
  seen.length=0;await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  assert.ok(seen.includes(1),'oldest retained lane is evicted at the fixed bound');
  const records=(await storage.list('stream-revisions')).map(key=>({namespace:'stream-revisions',key}));
  await storage.removeOriginals(records);
  const replacement=new StreamArchive(storage,budget),event={...raw(),payload:Buffer.alloc(200,9)};
  const receipt=await replacement.append(event,trusted,at,chunk(0));
  assert.equal(receipt.event.raw_ref,rawRef);
  const result=await archive.head(rawRef,{resume:true,checkpoint:async()=>{}});
  assert.equal(result!.revision,1);assert.equal(streamManifestRevision(result!),receipt.event.archive_revision);
});
test('an expired checkpoint starts no boundary read; a failed boundary read discards preparation',async t=>{
  const {storage,archive,rawRef,seen}=await fixture(t);
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  seen.length=0;
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint(1)}),error=>error===deferred);
  assert.equal(seen.length,0);
  const read=storage.read.bind(storage),offline=new Error('boundary offline');
  storage.read=async(n,k)=>{if(n==='stream-revisions')throw offline;return read(n,k);};
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:async()=>{}}),error=>error===offline);
  storage.read=read;seen.length=0;
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  assert.ok(seen.includes(1));
});
test('a fresh Node process starts proof preparation from the first revision',async t=>{
  const {storage,archive,rawRef}=await fixture(t);
  await assert.rejects(archive.head(rawRef,{resume:true,checkpoint:checkpoint()}),error=>error===deferred);
  const code=`import {PosixStorage} from ${JSON.stringify(new URL('../src/storage.ts',import.meta.url).href)};
import {StreamArchive} from ${JSON.stringify(new URL('../src/stream-archive.ts',import.meta.url).href)};
const storage=new PosixStorage(${JSON.stringify(storage.root)},{layout:'files'}),reads=[];
const read=storage.read.bind(storage);storage.read=async(n,k)=>{if(n==='stream-revisions')reads.push(k);return read(n,k);};
let checks=0;try{await new StreamArchive(storage,${JSON.stringify(budget)}).head(${JSON.stringify(rawRef)},{resume:true,checkpoint:async()=>{if(++checks>5)throw Error('deadline');}});}catch(error){if(error.message!=='deadline')throw error;}
await storage.close();process.stdout.write(JSON.stringify(reads));`;
  const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',code],{timeout:10000});
  assert.ok(JSON.parse(stdout).includes(digest([rawRef,1])));
});
