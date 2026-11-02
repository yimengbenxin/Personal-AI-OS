import assert from 'node:assert/strict';
import test from 'node:test';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {RawArchive} from '../src/archive.ts';
import {EVENT_SCHEMA,digest,sha256,type RawEvent,type TrustedContext} from '../src/contracts.ts';
import {PosixStorage} from '../src/storage.ts';
import {StreamArchive,type TrackChunk} from '../src/stream-archive.ts';

const at='2026-10-01T00:00:00.000Z';
const trusted:TrustedContext={principal_id:'owner',device_id:'glasses',device_type:'glasses',consent_ref:'fixture',channel:'livekit',submission:'observation'};
const budget={max_chunk_bytes:4096,max_total_bytes:65536,max_chunks:64,max_revisions:64,max_seq:100};
const raw=(payload:Uint8Array,event_id='delete-proof'):RawEvent=>({schema_version:EVENT_SCHEMA,event_id,device_id:'glasses',device_type:'glasses',
  captured_at:at,source:{channel:'livekit'},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',payload});
const chunk=(seq:number):TrackChunk=>({track_id:'mic',stream_epoch:'epoch',seq,modality:'audio',format:'pcm_s16le:1000:1',
  source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'epoch',start_ms:seq*100,end_ms:(seq+1)*100}});

async function fixture(t:test.TestContext,layout:'files'|'records'){
  const root=await fs.mkdtemp(join(tmpdir(),'l5-delete-proof-'));
  const storage=new PosixStorage(root,{layout}),archive=new RawArchive(storage,4096,()=>at,budget);
  archive.setAlert(async()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  return {storage,archive};
}

for(const layout of ['files','records'] as const){
  test(`owner deletion retries a staged stream proof after append wins (${layout})`,{timeout:15000},async t=>{
    const {storage,archive}=await fixture(t,layout),oldPayloads=[31,32,33].map(fill=>Buffer.alloc(200,fill)),newPayload=Buffer.alloc(200,42);
    const initial=[];
    for(let seq=0;seq<oldPayloads.length;seq++)initial.push(await archive.streams.append(raw(oldPayloads[seq]!),trusted,at,chunk(seq)));
    const rawRef=initial[0]!.event.raw_ref,revisionKeys=[1,2,3].map(revision=>digest([rawRef,revision]));
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const read=storage.read.bind(storage),revisionReads=new Map(revisionKeys.map(key=>[key,0]));let proofCalls=0;
    const proofPrefixReads:number[][]=[];
    storage.read=async(namespace:string,key:string)=>{
      if(namespace==='stream-revisions'&&revisionReads.has(key))revisionReads.set(key,revisionReads.get(key)!+1);
      return read(namespace,key);
    };
    const deletionProof=archive.streams.deletionProof.bind(archive.streams);
    t.mock.method(archive.streams,'deletionProof',async(...args:Parameters<StreamArchive['deletionProof']>)=>{
      const proof=await deletionProof(...args);
      proofCalls++;proofPrefixReads.push(revisionKeys.map(key=>revisionReads.get(key)!));
      if(proofCalls===1){entered.resolve();await release.promise;}
      return proof;
    });

    const deleting=archive.delete(rawRef,'owner');
    try{
      await entered.promise;
      const appended=await archive.streams.append(raw(newPayload),trusted,at,chunk(3));
      assert.equal(appended.event.raw_ref,rawRef);
      const readsAfterAppend=revisionKeys.map(key=>revisionReads.get(key)!);
      release.resolve();
      await deleting;

      assert.ok(proofCalls>=2,'deletion must retry after the append wins before its fence');
      assert.deepEqual(proofPrefixReads[0],[2,1,1]);
      const retryReads=proofPrefixReads[1];assert.ok(retryReads,'retry proof must report its prefix reads');
      assert.deepEqual(retryReads.map((count,index)=>count-readsAfterAppend[index]!),[1,0,1],
        'retry may probe revision 1 and recheck the staged boundary, but must not rescan the verified prefix');
      const [key]=await storage.list('owner-deletions');
      assert.equal(key,rawRef.slice(3));
      const intent=JSON.parse(Buffer.from(await storage.read('owner-deletions',key!)).toString()) as {raw_ref:string;objects:string[]};
      assert.equal(intent.raw_ref,rawRef);
      for(const payload of oldPayloads)assert.ok(intent.objects.includes(sha256(payload)),'durable intent owns every staged prefix payload');
      assert.ok(intent.objects.includes(sha256(newPayload)),'durable intent includes the append that won the race');
      assert.deepEqual(await storage.list('objects'),[],'cleanup removes both payload objects');
    }finally{
      release.resolve();
      await deleting.catch(()=>{});
    }
  });

  test(`owner deletion validates the full v2 prefix and leaves no tombstone on corruption (${layout})`,async t=>{
    const {storage,archive}=await fixture(t,layout);
    const receipts=[];
    for(let seq=0;seq<3;seq++)receipts.push(await archive.streams.append(raw(Buffer.alloc(200,seq+1)),trusted,at,chunk(seq)));
    const rawRef=receipts[0]!.event.raw_ref;
    await assert.rejects(archive.delete(rawRef,'other-owner'),/RAW_ACCESS_DENIED/);
    assert.deepEqual(await storage.list('owner-deletions'),[],'authorization failure must not publish a tombstone');

    const middleRevision=await storage.read('stream-revisions',digest([rawRef,2]));
    assert.ok(middleRevision.byteLength>0);
    await storage.replace('stream-revisions',digest([rawRef,2]),Buffer.from('{"schema":"broken"}'));
    await assert.rejects(archive.delete(rawRef,'owner'),/STREAM_REVISION_INTEGRITY/);
    assert.deepEqual(await storage.list('owner-deletions'),[],'an invalid middle delta must not authorize deletion');
  });
}
