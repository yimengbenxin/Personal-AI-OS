import assert from 'node:assert/strict';
import test from 'node:test';
import {TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import {spawn} from 'node:child_process';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {RawArchive} from '../src/archive.ts';
import {digest,EVENT_SCHEMA,type RawEvent,type TrustedContext} from '../src/contracts.ts';
import {PosixStorage} from '../src/storage.ts';
import type {TrackChunk} from '../src/stream-archive.ts';
import {webdav} from './stream-materialized-fixture.ts';

const at='2026-10-01T00:00:00.000Z';
const budget={max_chunk_bytes:3200,max_total_bytes:100000,max_chunks:64,max_revisions:64,max_seq:100};
const trusted:TrustedContext={principal_id:'owner',device_id:'glasses',device_type:'glasses',consent_ref:'fixture',channel:'livekit',submission:'observation'};
const raw=(value:number,event_id:string):RawEvent=>({schema_version:EVENT_SCHEMA,event_id,device_id:'glasses',device_type:'glasses',
  captured_at:at,source:{channel:'livekit'},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',payload:Buffer.alloc(3200,value)});
const chunk=(seq:number):TrackChunk=>({track_id:'mic',stream_epoch:'epoch',seq,modality:'audio',format:'pcm_s16le:16000:1',
  source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'epoch',start_ms:seq*100,end_ms:(seq+1)*100}});

async function scenario(){
  const root=process.env.PAIOS_FINALIZE_APPEND_ROOT!;
  const cleanups:(()=>unknown|Promise<unknown>)[]=[];
  const fixtureContext={after:(fn:()=>unknown|Promise<unknown>)=>cleanups.push(fn)} as unknown as test.TestContext;
  const remote=await webdav(fixtureContext,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:remote.config});
  const archive=new RawArchive(storage,100000,()=>at,budget);
  const target=await archive.streams.append(raw(1,'ended-source'),trusted,at,chunk(0));
  const targetRef=target.event.raw_ref,targetKey=targetRef.slice(3),targetFirst=digest([targetRef,1]);
  const pendingRaw=raw(2,'ended-source'),pendingAppendEntered=Promise.withResolvers<void>(),releasePendingAppend=Promise.withResolvers<void>();
  const originalStreamAppend=archive.streams.append.bind(archive.streams);let pendingAppendPaused=false;let originalEnd:Uint8Array;
  archive.streams.append=async(...args:Parameters<typeof archive.streams.append>)=>{
    if(!pendingAppendPaused&&args[0].event_id==='ended-source'&&args[3].seq===1){pendingAppendPaused=true;pendingAppendEntered.resolve();await releasePendingAppend.promise;}
    return originalStreamAppend(...args);
  };
  try{
    // The real durable admission publishes ingress first. Hold its commit while finalization records
    // the revision-1 end intent and its permitted pending fingerprint.
    const admitted=await archive.admitStream(pendingRaw,trusted,chunk(1));
    await pendingAppendEntered.promise;
    assert.equal((await storage.list('raw-ingress')).length,1);
    assert.equal(await archive.finalizeSession(targetRef,'source_closed'),null);
    originalEnd=await storage.read('session-ends',targetKey);
    const end=JSON.parse(Buffer.from(originalEnd).toString());
    assert.equal(end.revision,target.event.archive_revision);assert.equal(end.pending.length,1);
    releasePendingAppend.resolve();assert.equal((await admitted.commit).chunk.seq,1);
    assert.deepEqual(await storage.list('raw-ingress'),[]);
    assert.equal((await archive.streams.head(targetRef))?.revision,2);
  }finally{
    releasePendingAppend.resolve();archive.streams.append=originalStreamAppend;
  }

  const publishEntered=Promise.withResolvers<void>(),releasePublish=Promise.withResolvers<void>(),publishReturned=Promise.withResolvers<void>();
  const appendReadEntered=Promise.withResolvers<void>(),releaseAppendRead=Promise.withResolvers<void>();
  const proofStarted=Promise.withResolvers<void>(),proofFirstRevisionRead=Promise.withResolvers<void>();
  let holdPublish=true,publishHasReturned=false,appendReadPaused=false,proofCompleted=false;
  const originalPublish=storage.publish.bind(storage);
  storage.publish=async(namespace,key,bytes)=>{
    if(holdPublish&&namespace==='session-ends'&&key===targetKey){holdPublish=false;publishEntered.resolve();await releasePublish.promise;}
    const saved=await originalPublish(namespace,key,bytes);
    if(namespace==='session-ends'&&key===targetKey){publishHasReturned=true;publishReturned.resolve();}
    return saved;
  };
  const parallelRaw=raw(3,'parallel-source'),parallelRef=`l5:${digest({event_id:parallelRaw.event_id,principal_id:trusted.principal_id,device_id:parallelRaw.device_id})}`;
  const parallelFirst=digest([parallelRef,1]),originalRead=storage.read.bind(storage);
  storage.read=async(namespace,key)=>{
    if(namespace==='stream-revisions'&&key===parallelFirst&&!appendReadPaused){appendReadPaused=true;appendReadEntered.resolve();await releaseAppendRead.promise;}
    if(publishHasReturned&&namespace==='stream-revisions'&&key===targetFirst)proofFirstRevisionRead.resolve();
    return originalRead(namespace,key);
  };
  const originalReadRecord=archive.streams.readRecord.bind(archive.streams);
  archive.streams.readRecord=async(...args:Parameters<typeof archive.streams.readRecord>)=>{
    if(args[0]===targetRef&&args[2]===target.event.archive_revision)proofStarted.resolve();
    const result=await originalReadRecord(...args);
    if(args[0]===targetRef&&args[2]===target.event.archive_revision)proofCompleted=true;
    return result;
  };

  try{
    const finalizing=archive.finalizeSession(targetRef,'source_closed');
    await publishEntered.promise;
    process.stdout.write('finalize holds the capture fence at session-end publication\n');
    const appending=archive.streams.append(parallelRaw,trusted,at,chunk(0));
    await appendReadEntered.promise;
    process.stdout.write('unrelated append holds journalWork at its first-revision read\n');
    releasePublish.resolve();await publishReturned.promise;
    // A fixed implementation has already completed this proof before entering the fence.
    // On the old path, let readRecord enqueue behind the gated append before releasing it.
    if(!proofCompleted){
      await proofStarted.promise;await proofFirstRevisionRead.promise;
      await new Promise<void>(resolve=>setImmediate(resolve));
    }else await new Promise<void>(resolve=>setImmediate(resolve));
    releaseAppendRead.resolve();

    const [final,parallel]=await Promise.all([finalizing,appending]);
    assert.ok(final);assert.equal(final.raw_ref,targetRef);assert.equal(final.bytes,6400);
    assert.deepEqual(Buffer.from(await storage.read('objects',final.object_hash)),Buffer.concat([Buffer.alloc(3200,1),Buffer.alloc(3200,2)]));
    assert.deepEqual(await storage.read('session-ends',targetKey),originalEnd!);
    assert.equal(parallel.chunk.seq,0);assert.equal((await archive.streams.head(parallel.event.raw_ref))?.revision,1);
    process.stdout.write('finalization and unrelated append settled\n');
  }finally{
    releasePublish.resolve();releaseAppendRead.resolve();
    await archive.close();await storage.close();
    for(const cleanup of cleanups.reverse())await cleanup();
  }
}

if(process.env.PAIOS_FINALIZE_APPEND_ROOT)await scenario();
else test('session finalization does not invert the capture fence and stream journal order',{timeout:2*TEST_HANG_TIMEOUT_MS},async()=>{
  const root=await fs.mkdtemp(join(tmpdir(),'paios-finalize-append-'));
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url)],{
    env:{...process.env,PAIOS_FINALIZE_APPEND_ROOT:root},stdio:['ignore','pipe','pipe']});
  let output='',timedOut=false;
  child.stdout.on('data',bytes=>output+=String(bytes));child.stderr.on('data',bytes=>output+=String(bytes));
  const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},TEST_HANG_TIMEOUT_MS);
  try{
    const result=await new Promise<{code:number|null;signal:NodeJS.Signals|null}>((resolve,reject)=>{
      child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));
    });
    if(timedOut)throw new Error(`finalize/append child hung and was killed after ${TEST_HANG_TIMEOUT_MS}ms: ${output}`);
    assert.equal(result.code,0,`child exited ${result.code} (${result.signal}): ${output}`);
  }finally{
    clearTimeout(timer);await fs.rm(root,{recursive:true,force:true});
  }
});
