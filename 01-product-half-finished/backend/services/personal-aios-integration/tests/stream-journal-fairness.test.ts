import assert from 'node:assert/strict';
import test from 'node:test';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EVENT_SCHEMA,digest,sha256,type RawEvent,type TrustedContext} from '../src/contracts.ts';
import {RawArchive} from '../src/archive.ts';
import {PosixStorage} from '../src/storage.ts';
import {StreamArchive,type TrackChunk} from '../src/stream-archive.ts';

const at='2026-10-01T00:00:00.000Z';
const trusted:TrustedContext={principal_id:'owner',device_id:'glasses',device_type:'glasses',consent_ref:'fixture',channel:'livekit',submission:'observation'};
const budget={max_chunk_bytes:200,max_total_bytes:1000000,max_chunks:4096,max_revisions:4096,max_seq:4096};
const raw=(event='history',value=1):RawEvent=>({schema_version:EVENT_SCHEMA,event_id:event,device_id:'glasses',device_type:'glasses',captured_at:at,
  source:{channel:'livekit'},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',payload:Buffer.alloc(200,value)});
const chunk=(seq:number):TrackChunk=>({track_id:'mic',stream_epoch:'epoch',seq,modality:'audio',format:'pcm_s16le:1000:1',
  source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'epoch',start_ms:seq*100,end_ms:(seq+1)*100}});
async function fixture(t:test.TestContext,count:number){
  const root=await fs.mkdtemp(join(tmpdir(),'stream-journal-fairness-')),storage=new PosixStorage(root,{layout:'records',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const writer=new StreamArchive(storage,budget);let saved:Awaited<ReturnType<StreamArchive['append']>>|undefined;
  for(let start=0;start<count;start+=64){const inputs=Array.from({length:Math.min(64,count-start)},(_,n)=>({event:raw(),trusted,received_at:at,chunk:chunk(start+n)}));
    saved=(await writer.appendBatch(inputs,{max_chunks:64,max_bytes:12800})).at(-1);}
  assert.ok(saved);return {storage,saved,reader:new StreamArchive(storage,budget)};
}
function deadline<T>(work:Promise<T>,message:string){let timer:ReturnType<typeof setTimeout>;
  return Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error(message)),2000);})]).finally(()=>clearTimeout(timer));}

test('cold records-layout journal replay yields before finishing its verified prefix',async t=>{
  const {storage,saved,reader}=await fixture(t,3000),read=storage.read.bind(storage),first=digest([saved.event.raw_ref,1]);
  let firstReads=0,reads=0,observed:number|undefined,scheduled:Promise<void>|undefined;
  t.mock.method(storage,'read',async(namespace:string,key:string)=>{const result=await read(namespace,key);
    if(namespace==='stream-revisions'){reads++;if(key===first&&++firstReads===2)scheduled=new Promise(resolve=>setImmediate(()=>{observed=reads;resolve();}));}
    return result;});
  const result=await reader.readRecord(saved.event.raw_ref,'owner',saved.event.archive_revision,{proof_only:true}),finishedAt=reads;
  await scheduled;
  assert.equal(result.manifest.revision,3000);assert.equal(result.total_bytes,600000);
  assert.ok(observed!==undefined&&observed<finishedAt,`event loop ran after ${observed} of ${finishedAt} journal reads`);
  assert.ok(observed<=132,`first yield exceeded 64 verified revisions: ${observed} reads`);
  t.diagnostic(`event loop ran after ${observed} of ${finishedAt} journal reads`);
});

test('another session appends while a cold prefix replay is paused',async t=>{
  const {storage,saved,reader}=await fixture(t,256),read=storage.read.bind(storage),first=digest([saved.event.raw_ref,1]);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let firstReads=0;
  t.mock.method(storage,'read',async(namespace:string,key:string)=>{
    if(namespace==='stream-revisions'&&key===first&&++firstReads===2){entered.resolve();await release.promise;}return read(namespace,key);});
  const replay=reader.readRecord(saved.event.raw_ref,'owner',saved.event.archive_revision,{proof_only:true});
  await entered.promise;const append=reader.append(raw('live'),trusted,at,chunk(0));
  try{const live=await deadline(append,'unrelated append blocked behind history replay');assert.notEqual(live.event.raw_ref,saved.event.raw_ref);}
  finally{release.resolve();await Promise.allSettled([replay,append]);}
  assert.equal((await replay).manifest.revision,256);
});

test('same-session work retains order and failures do not poison later appends',async t=>{
  const {storage,saved,reader}=await fixture(t,128),read=storage.read.bind(storage),first=digest([saved.event.raw_ref,1]);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let firstReads=0,completed=false;
  t.mock.method(storage,'read',async(namespace:string,key:string)=>{
    if(namespace==='stream-revisions'&&key===first&&++firstReads===2){entered.resolve();await release.promise;}return read(namespace,key);});
  const replay=reader.readRecord(saved.event.raw_ref,'owner',saved.event.archive_revision,{proof_only:true});await entered.promise;
  const next=reader.append(raw(),trusted,at,chunk(128)).then(result=>{completed=true;return result;});
  await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(completed,false);release.resolve();
  assert.equal((await replay).manifest.revision,128);await next;
  const failed=reader.append(raw('history',2),trusted,at,chunk(128));
  const later=reader.append(raw(),trusted,at,chunk(129));
  await assert.rejects(failed,/CHUNK_IDENTITY_CONFLICT/);await later;
  const head=await reader.head(saved.event.raw_ref);assert.equal(head!.revision,130);assert.deepEqual(head!.chunks.slice(-2).map(c=>c.seq),[128,129]);
});

test('journal admission budget remains global across independent sessions',async t=>{
  const {storage}=await fixture(t,1),reader=new StreamArchive(storage,{...budget,max_chunks:2}),read=storage.read.bind(storage);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let active=0;
  t.mock.method(storage,'read',async(namespace:string,key:string)=>{
    if(namespace==='stream-revisions'&&++active===2)entered.resolve();
    if(namespace==='stream-revisions')await release.promise;
    return read(namespace,key);
  });
  const first=reader.append(raw('a'),trusted,at,chunk(0)),second=reader.append(raw('b'),trusted,at,chunk(0));
  await entered.promise;
  try{await assert.rejects(reader.append(raw('c'),trusted,at,chunk(0)),/STREAM_APPEND_CONTENTION/);}
  finally{release.resolve();await Promise.allSettled([first,second]);}
  await Promise.all([first,second]);await reader.append(raw('c'),trusted,at,chunk(0));
});

test('same-session durable ingress is recoverable while a cold read delays its published receipt',async t=>{
  const {storage,saved}=await fixture(t,128),archive=new RawArchive(storage,1000000,()=>at,budget),read=storage.read.bind(storage);
  t.after(()=>archive.close());
  const first=digest([saved.event.raw_ref,1]),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let firstReads=0,published=false;
  t.mock.method(storage,'read',async(namespace:string,key:string)=>{
    if(namespace==='stream-revisions'&&key===first&&++firstReads===2){entered.resolve();await release.promise;}
    return read(namespace,key);
  });
  const replay=archive.readRecord(saved.event.raw_ref,'owner',saved.event.archive_revision);
  await entered.promise;
  let publication:Promise<Awaited<ReturnType<StreamArchive['append']>>>|undefined;
  try{
    const admitted=await deadline(archive.admitStream(raw(),trusted,chunk(128)),'durable admission waited for same-session replay');
    publication=archive.waitPublished<Awaited<ReturnType<StreamArchive['append']>>>(admitted).then(result=>{published=true;return result;});
    const recovery=new PosixStorage(storage.root,{read_only:true});
    try{
      const bytes=await recovery.read('raw-ingress',admitted.key),input=JSON.parse(Buffer.from(bytes).toString());
      assert.equal(sha256(bytes),admitted.key);assert.equal(input.schema,'paios.raw-ingress.v1');
      assert.equal(input.record.chunk.seq,128);assert.equal(input.record.raw.event_id,'history');
      assert.deepEqual(Buffer.from(await recovery.read('objects',input.object_hash)),Buffer.from(raw().payload));
    }finally{await recovery.close();}
    await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(published,false);
  }finally{release.resolve();await Promise.allSettled([replay,...(publication?[publication]:[])]);}
  const original=await replay;assert.equal(original.kind,'stream');if(original.kind==='stream')assert.equal(original.manifest.revision,128);
  assert.ok(publication);const next=await publication;
  const complete=await archive.readRecord(next.event.raw_ref,'owner',next.event.archive_revision);
  assert.equal(complete.kind,'stream');if(complete.kind==='stream')assert.deepEqual(complete.manifest.chunks.map(c=>c.seq),Array.from({length:129},(_,n)=>n));
  assert.deepEqual(await storage.list('raw-ingress'),[]);
});
