import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {DatabaseSync} from 'node:sqlite';
import {RawArchive} from '../src/archive.ts';
import {sha256,type RawEvent,type TrustedContext} from '../src/contracts.ts';
import {PosixStorage} from '../src/storage.ts';
import {webdav} from './stream-materialized-fixture.ts';

test('a large original resumes bounded uploads and verification across archive restart',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-multipart-integration-')),dav=await webdav(t,root),bytes=randomBytes(1024*1024);
  let storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'}),archive=new RawArchive(storage,2*1024*1024);
  const configure=()=>{archive.setSessionFolding(false);archive.setAlert(async()=>{});};configure();t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const event=await archive.archive({schema_version:'paios.event.v1',event_id:'large-original',device_id:'phone',device_type:'phone',
    captured_at:new Date().toISOString(),source:{channel:'upload'},media_type:'file',mime:'application/octet-stream',representation:'uploaded_original',payload:bytes},
    {principal_id:'owner',device_id:'phone',device_type:'phone',channel:'upload',consent_ref:'fixture',submission:'observation'});
  const now=Date.now()+49*3600000,policy={max_upload_kbps:8000,budget_ms:1000};let complete=false,evicted=false;
  for(let tick=0;tick<30&&!evicted;tick++){
    const started=performance.now();await archive.maintenance(1,now,policy);
    assert.ok(performance.now()-started<1600,'a tick must not wait for the entire original');
    complete=await storage.cold!.contains('objects',event.payload_sha256);
    try{await storage.readHot('objects',event.payload_sha256);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')evicted=true;else throw error;}
    if(tick===1){assert.equal(complete,false,'no partial location may be published');await archive.close();await storage.close();
      storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'});archive=new RawArchive(storage,2*1024*1024);configure();}
  }
  assert.equal(complete,true);assert.equal(evicted,true,'the final verified object must leave the hot tier');
  assert.deepEqual(Buffer.from(await storage.cold!.read('objects',event.payload_sha256)),bytes);
});

test('finished multipart verification survives a call and restart until the hot copy is evicted',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-proof-ack-')),dav=await webdav(t,root),bytes=randomBytes(1024*1024);
  let storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'}),archive=new RawArchive(storage,2*1024*1024),busy=false,verified=false;
  const configure=()=>{archive.setSessionFolding(false);archive.setAlert(async()=>{});};configure();t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const event=await archive.archive({schema_version:'paios.event.v1',event_id:'proof-ack',device_id:'phone',device_type:'phone',
    captured_at:new Date().toISOString(),source:{channel:'upload'},media_type:'file',mime:'application/octet-stream',representation:'uploaded_original',payload:bytes},
    {principal_id:'owner',device_id:'phone',device_type:'phone',channel:'upload',consent_ref:'fixture',submission:'observation'});
  const original=storage.cold!.advanceMultipartVerification.bind(storage.cold);
  t.mock.method(storage.cold!,'advanceMultipartVerification',async(...args:Parameters<typeof original>)=>{const result=await original(...args);
    if(result?.complete&&!verified){verified=true;busy=true;}return result;});
  const now=Date.now()+49*3600000,policy={max_upload_kbps:8000,budget_ms:1000,busy:()=>busy};
  for(let tick=0;tick<30&&!verified;tick++)await archive.maintenance(1,now,policy);
  assert.equal(verified,true);assert.deepEqual(await storage.readHot('objects',event.payload_sha256),bytes);
  await archive.close();await storage.close();storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'});
  archive=new RawArchive(storage,2*1024*1024);configure();busy=false;
  let completeOnResume=false;const resumed=storage.cold!.advanceMultipartVerification.bind(storage.cold);
  t.mock.method(storage.cold!,'advanceMultipartVerification',async(...args:Parameters<typeof resumed>)=>{const result=await resumed(...args);completeOnResume=result?.complete??false;return result;});
  await archive.maintenance(1,now,policy);assert.equal(completeOnResume,true,'completed proof must survive restart');
  await assert.rejects(storage.readHot('objects',event.payload_sha256),{code:'ENOENT'});
  assert.deepEqual(await storage.cold!.read('objects',event.payload_sha256),bytes);
});

test('a multipart original resumes verified parts after restart even when the next tick allows a larger pack',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-multipart-grow-')),dav=await webdav(t,root),bytes=randomBytes(1024*1024);
  let storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'}),archive=new RawArchive(storage,2*1024*1024);
  const configure=()=>{archive.setSessionFolding(false);archive.setAlert(async()=>{});};configure();t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const event=await archive.archive({schema_version:'paios.event.v1',event_id:'resume-larger-budget',device_id:'phone',device_type:'phone',
    captured_at:new Date().toISOString(),source:{channel:'upload'},media_type:'file',mime:'application/octet-stream',representation:'uploaded_original',payload:bytes},
    {principal_id:'owner',device_id:'phone',device_type:'phone',channel:'upload',consent_ref:'fixture',submission:'observation'});
  const parts=()=>{const db=new DatabaseSync(join(storage.root,'cold.sqlite'),{readOnly:true});try{
    return db.prepare('SELECT pack FROM cold_parts WHERE namespace=? AND key=? ORDER BY ordinal').all('objects',event.payload_sha256).map(row=>String(row.pack));
  }finally{db.close();}};
  const now=Date.now()+49*3600000;let prior:string[]=[];
  for(let tick=0;tick<8&&!prior.length;tick++){await archive.maintenance(1,now,{max_upload_kbps:8000,budget_ms:1000});prior=parts();}
  assert.ok(prior.length>0);assert.equal(await storage.cold!.contains('objects',event.payload_sha256),false);
  await archive.close();await storage.close();storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'});
  archive=new RawArchive(storage,2*1024*1024);configure();
  const ordinary:string[]=[],move=storage.moveCold.bind(storage);
  t.mock.method(storage,'moveCold',async(...args:Parameters<PosixStorage['moveCold']>)=>{ordinary.push(...args[0].map(record=>record.key));return move(...args);});
  for(let tick=0;tick<12&&!await storage.cold!.contains('objects',event.payload_sha256);tick++)
    await archive.maintenance(1,now,{max_upload_kbps:8000,budget_ms:5000});
  assert.equal(await storage.cold!.contains('objects',event.payload_sha256),true);
  assert.deepEqual(parts().slice(0,prior.length),prior,'verified parts must survive the restart and larger budget');
  assert.ok(!ordinary.includes(event.payload_sha256),'a pending multipart original must not restart as an ordinary pack');
  assert.deepEqual(await storage.cold!.read('objects',event.payload_sha256),bytes);
});

test('records-layout multipart resumes after folding rediscovers its original with a format hint',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-multipart-format-')),dav=await webdav(t,root),frame=randomBytes(1024*1024);
  const at='2026-10-01T00:00:00.000Z',trusted:TrustedContext={principal_id:'owner',device_id:'glasses',device_type:'glasses',
    channel:'livekit',consent_ref:'fixture',submission:'observation'};
  const budget={max_chunk_bytes:2*1024*1024,max_total_bytes:4*1024*1024,max_chunks:10,max_revisions:10,max_seq:10};
  let storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'}),archive=new RawArchive(storage,2*1024*1024,()=>at,budget);
  archive.setSessionFolding(false);t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const raw=(payload:Buffer,mime:string):RawEvent=>({schema_version:'paios.event.v1',event_id:'format-transition',device_id:'glasses',device_type:'glasses',
    captured_at:at,source:{channel:'livekit'},media_type:'livekit_tracks',mime,representation:'received_decoded_sample',payload});
  await archive.streams.append(raw(Buffer.alloc(3200),'audio/pcm'),trusted,at,{track_id:'mic',stream_epoch:'audio',seq:0,modality:'audio',format:'pcm_s16le:16000:1',
    source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'audio',start_ms:0,end_ms:100}});
  const saved=await archive.streams.append(raw(frame,'image/png'),trusted,at,{track_id:'camera',stream_epoch:'video',seq:0,modality:'visual',format:'png',
    source_range:{kind:'instant',timebase_id:'camera',stream_epoch:'video',at_ms:50}});
  const key=sha256(frame),parts=()=>{const db=new DatabaseSync(join(storage.root,'cold.sqlite'),{readOnly:true});try{
    const job=db.prepare('SELECT plan FROM cold_jobs WHERE namespace=? AND key=?').get('objects',key);
    return {plan:job?JSON.parse(String(job.plan)):undefined,packs:db.prepare('SELECT pack FROM cold_parts WHERE namespace=? AND key=? ORDER BY ordinal').all('objects',key).map(row=>String(row.pack))};
  }finally{db.close();}};
  const now=Date.now()+49*3600000,policy={max_upload_kbps:8000,budget_ms:1000};let prior:string[]=[];
  for(let tick=0;tick<12&&!prior.length;tick++){await archive.maintenance(1,now,policy);const state=parts();prior=state.packs;if(prior.length)assert.equal(state.plan.format,undefined);}
  assert.ok(prior.length>0);assert.equal(await storage.cold!.contains('objects',key),false);
  await archive.close();await storage.close();storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'});
  archive=new RawArchive(storage,2*1024*1024,()=>at,budget);archive.setSessionFolding(true);
  const final=await archive.finalizeSession(saved.event.raw_ref);assert.ok(final?.retained_objects?.some(object=>object.key===key&&object.format==='png'));
  // Exercise the final-to-retained-object path even if the durable scheduler frontier was left at objects.
  const walkStart=storage.tierWalkStart.bind(storage);let firstWalk=true;
  t.mock.method(storage,'tierWalkStart',()=>firstWalk?(firstWalk=false,Promise.resolve(0)):walkStart());
  const hints:(string|undefined)[]=[],advance=storage.cold!.advanceMultipart.bind(storage.cold);
  t.mock.method(storage.cold!,'advanceMultipart',async(...args:Parameters<typeof advance>)=>{if(args[0].namespace==='objects'&&args[0].key===key)hints.push(args[0].format);return advance(...args);});
  for(let tick=0;tick<24&&!await storage.cold!.contains('objects',key);tick++)await archive.moveCold(1,now,policy);
  assert.ok(hints.includes('png'),'the existing job must be rediscovered through the final');
  assert.equal(await storage.cold!.contains('objects',key),true);assert.deepEqual(parts().packs.slice(0,prior.length),prior);
  assert.deepEqual(await storage.cold!.read('objects',key),frame);
});
