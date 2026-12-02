import {waitForCondition as until} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive,FOLD_UNREAD_MS} from '../src/archive.ts';
import {EVENT_SCHEMA,type RawEvent,type TrustedContext} from '../src/contracts.ts';

const at='2026-10-01T00:00:00.000Z',hour=3600000;
const trusted:TrustedContext={principal_id:'owner',device_id:'glasses',device_type:'glasses',consent_ref:'fixture',channel:'livekit',submission:'observation'};

for(const layout of ['files','records'] as const)for(const pause of ['selected','prepared'] as const)
test(`a successful normal read cancels an uncommitted ${layout} fold after ${pause}`,async t=>{
  const path=await fs.mkdtemp(join(tmpdir(),'l5-fold-read-')),storage=new PosixStorage(path,{layout}),archive=new RawArchive(storage,320000,()=>at);
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
  const raw:RawEvent={schema_version:EVENT_SCHEMA,event_id:'ended',device_id:'glasses',device_type:'glasses',captured_at:at,
    source:{channel:'livekit'},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',payload:Buffer.alloc(3200,1)};
  const first=await archive.streams.append(raw,trusted,at,{track_id:'mic',stream_epoch:'epoch',seq:0,modality:'audio',format:'pcm_s16le:16000:1',
    source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'epoch',start_ms:0,end_ms:100}});
  await archive.streams.append({...raw,payload:Buffer.alloc(3200,2)},trusted,at,{track_id:'mic',stream_epoch:'epoch',seq:1,modality:'audio',format:'pcm_s16le:16000:1',
    source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'epoch',start_ms:100,end_ms:200}});
  await archive.endSession(first.event.raw_ref);
  const now=Date.now(),old=new Date(now-30*hour);
  await fs.utimes(join(path,'session-ends',first.event.raw_ref.slice(3)),old,old);
  const reached=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();let paused=false;
  const stop=async()=>{if(!paused){paused=true;reached.resolve();await resume.promise;}};
  if(pause==='selected'){
    const count=storage.sessionRecordCount.bind(storage);
    t.mock.method(storage,'sessionRecordCount',async(ref:string)=>{const result=await count(ref);await stop();return result;});
  }else{
    const publish=storage.publishObjectStream.bind(storage);
    t.mock.method(storage,'publishObjectStream',async(...args:Parameters<typeof publish>)=>{const result=await publish(...args);await stop();return result;});
  }
  const maintenance=archive.maintenance(1,now);await reached.promise;
  try{
    assert.deepEqual(Buffer.from((await archive.readExactChunk(first.event,first.chunk,3200)).bytes),raw.payload);
    assert.ok(await storage.lastSessionRead(first.event.raw_ref)>=now,'the successful read is durable before maintenance resumes');
  }finally{resume.resolve();}
  await maintenance;
  assert.equal(await storage.readFinal(first.event.raw_ref),null,'a read after discovery cancels final publication');
  const read=await storage.lastSessionRead(first.event.raw_ref);
  await archive.maintenance(1,read+FOLD_UNREAD_MS-hour);
  assert.equal(await storage.readFinal(first.event.raw_ref),null,'the new unread deadline lasts 24 hours');
  await until(async()=>{await archive.maintenance(1,read+FOLD_UNREAD_MS+1);return !!await storage.readFinal(first.event.raw_ref);});
  assert.ok(await storage.readFinal(first.event.raw_ref),'folding resumes after the new unread deadline');
  assert.deepEqual(Buffer.from((await archive.readExactChunk(first.event,first.chunk,3200,{read_purpose:'system'})).bytes),raw.payload);
});
