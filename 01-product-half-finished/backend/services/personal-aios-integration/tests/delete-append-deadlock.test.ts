import assert from 'node:assert/strict';
import test from 'node:test';
import {TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import {spawn} from 'node:child_process';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {RawArchive} from '../src/archive.ts';
import {EVENT_SCHEMA,digest} from '../src/contracts.ts';
import type {RawEvent,TrustedContext} from '../src/contracts.ts';
import {PosixStorage} from '../src/storage.ts';
import {StreamArchive} from '../src/stream-archive.ts';
import type {TrackChunk} from '../src/stream-archive.ts';

const at='2026-10-01T00:00:00.000Z';
const trusted:TrustedContext={principal_id:'owner',device_id:'glasses',device_type:'glasses',
  consent_ref:'consent',channel:'livekit',submission:'observation'};
const budget={max_chunk_bytes:4096,max_total_bytes:65536,max_chunks:64,max_revisions:64,max_seq:100};
const raw=(fill:number):RawEvent=>({schema_version:EVENT_SCHEMA,event_id:'stream',device_id:'glasses',device_type:'glasses',
  captured_at:at,source:{channel:'livekit'},media_type:'livekit_tracks',mime:'audio/pcm',representation:'received_decoded_sample',
  payload:Buffer.alloc(200,fill)});
const chunk=(seq:number):TrackChunk=>({track_id:'mic',stream_epoch:'e1',seq,modality:'audio',format:'pcm_s16le:1000:1',
  source_range:{kind:'interval',timebase_id:'audio_pts',stream_epoch:'e1',start_ms:seq*100,end_ms:(seq+1)*100}});

async function scenario(mode:'single'|'batch'){
  const root=process.env.PAIOS_DELETE_APPEND_ROOT!;
  const storage=new PosixStorage(root);
  const seed=new StreamArchive(storage,budget);
  const first=await seed.append(raw(31),trusted,at,chunk(0));
  // A new RawArchive shares the durable source but has no cached journal. Its append and
  // delete paths use the same StreamArchive journal queue, as they do in production.
  const archive=new RawArchive(storage,4096,()=>at,budget);
  const revisionKey=digest([first.event.raw_ref,1]);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const read=storage.read.bind(storage);let paused=false;
  storage.read=async(namespace,key)=>{
    if(!paused&&namespace==='stream-revisions'&&key===revisionKey){paused=true;entered.resolve();await release.promise;}
    return read(namespace,key);
  };

  try{
    const frames=[{raw:raw(41),chunk:chunk(1)},{raw:raw(42),chunk:chunk(2)}];
    const admitted=mode==='single'
      ? await archive.admitStream(frames[0]!.raw,trusted,frames[0]!.chunk)
      : await archive.admitStreamBatch(frames,trusted,{max_chunks:2,max_bytes:400});
    await entered.promise;
    process.stdout.write('append entered journalWork and paused at revision read\n');

    // Let the current delete path schedule its work, then release append without waiting
    // for deletion to acquire the original-write fence. A fixed path may authorize from
    // the journal first and must remain free to take that ordering.
    const deleting=archive.delete(first.event.raw_ref,'owner');
    await new Promise<void>(resolve=>setImmediate(resolve));
    release.resolve();
    process.stdout.write('delete started; append gate released\n');

    const [deleteResult,commitResult]=await Promise.allSettled([deleting,admitted.commit]);
    assert.equal(deleteResult.status,'fulfilled',`delete failed: ${String(deleteResult.status==='rejected'&&deleteResult.reason)}`);
    if(commitResult.status==='rejected')
      assert.match(String(commitResult.reason?.message??commitResult.reason),/RAW_INGRESS_CANCELLED|RAW_DELETED/);
    assert.deepEqual(await storage.list('raw-ingress'),[]);
    assert.deepEqual(await storage.list('objects'),[],'deletion removes the seed and any append that won the race');
    assert.ok((await storage.list('owner-deletions')).includes(first.event.raw_ref.slice(3)));
    await assert.rejects(archive.locate(first.event.raw_ref,'owner'),/RAW_DELETED/);
    await assert.rejects(archive.admitStream(raw(51),trusted,chunk(3)),/RAW_DELETED/);
    process.stdout.write(`delete and ${mode} admission settled\n`);
  }finally{
    release.resolve();
    await archive.close();
    await storage.close();
  }
}

const childMode=process.env.PAIOS_DELETE_APPEND_SCENARIO;
if(childMode==='single'||childMode==='batch')await scenario(childMode);
else for(const mode of ['single','batch'] as const)test(`owner deletion does not deadlock a v2 ${mode} append`,{timeout:2*TEST_HANG_TIMEOUT_MS},async()=>{
  const root=await fs.mkdtemp(join(tmpdir(),'paios-delete-append-'));
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url)],{
    env:{...process.env,PAIOS_DELETE_APPEND_SCENARIO:mode,PAIOS_DELETE_APPEND_ROOT:root},stdio:['ignore','pipe','pipe']});
  let output='',timedOut=false;
  child.stdout.on('data',bytes=>output+=String(bytes));child.stderr.on('data',bytes=>output+=String(bytes));
  const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},TEST_HANG_TIMEOUT_MS);
  try{
    const result=await new Promise<{code:number|null;signal:NodeJS.Signals|null}>((resolve,reject)=>{
      child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));
    });
    if(timedOut)throw new Error(`${mode} child hung and was killed after ${TEST_HANG_TIMEOUT_MS}ms: ${output}`);
    assert.equal(result.code,0,`${mode} child exited ${result.code} (${result.signal}): ${output}`);
  }finally{
    clearTimeout(timer);
    await fs.rm(root,{recursive:true,force:true});
  }
});
