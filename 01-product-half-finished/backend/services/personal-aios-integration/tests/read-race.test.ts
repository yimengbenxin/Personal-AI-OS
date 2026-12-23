import {test} from 'node:test';
import {TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import {waitForCondition as until} from './native-run-stream-fixture.ts';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {RawArchive} from '../src/archive.ts';
import {PosixStorage} from '../src/storage.ts';
import {webdav} from './stream-materialized-fixture.ts';

for(const layout of ['files','records'] as const)test(`a normal stream read keeps its original and aliases hot (${layout})`,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-read-race-')),dav=await webdav(t,root),storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout}),archive=new RawArchive(storage,100000);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),payload=Buffer.alloc(19200,7),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const chunk={track_id:'mic',stream_epoch:'epoch',seq:0,modality:'audio' as const,format:'pcm_s16le:16000:1',source_range:{kind:'interval' as const,timebase_id:'samples',stream_epoch:'epoch',start_ms:0,end_ms:600}};
  const raw={schema_version:'paios.event.v1' as const,event_id:'race',device_id:'phone',device_type:'phone' as const,captured_at:at,source:{channel:'upload' as const},media_type:'audio' as const,mime:'audio/pcm',representation:'received_decoded_sample' as const,payload};
  const saved=await archive.streams.append(raw,trusted,at,chunk);await archive.finalizeSession(saved.event.raw_ref);
  const aliases=(await storage.sessionRecords(saved.event.raw_ref)).filter(r=>r.namespace==='stream-revisions');
  assert.ok(aliases.length>=2);
  const records=[{namespace:'objects',key:saved.chunk.object_hash,bytes:payload},...await Promise.all(aliases.map(async r=>({...r,bytes:await storage.readHot(r.namespace,r.key)})))];
  await storage.moveCold(records);
  const old=new Date(Date.now()-2*86400000);
  if(layout==='files')for(const record of records)await fs.utimes(join(storage.root,record.namespace,record.key),old,old);
  else{const db=new DatabaseSync(join(storage.root,'session-records.sqlite'));db.prepare('UPDATE l5_blobs SET modified=?').run(old.getTime());db.close();}
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),read=archive.streams.readExactChunk.bind(archive.streams);
  t.mock.method(archive.streams,'readExactChunk',async (...args:Parameters<typeof read>)=>{const value=await read(...args);entered.resolve();await release.promise;return value;});
  const pending=archive.readExactChunk(saved.event,chunk,19200);await entered.promise;
  try{await archive.maintenance(1,Date.now());for(const record of records)assert.deepEqual(Buffer.from(await storage.readHot(record.namespace,record.key)),Buffer.from(record.bytes));}
  finally{release.resolve();await pending;}
  assert.ok((await storage.lastSessionRead(saved.event.raw_ref))>0);
  await archive.maintenance(1,Date.now());
  for(const record of records){assert.deepEqual(Buffer.from(await storage.readHot(record.namespace,record.key)),Buffer.from(record.bytes));assert.ok(await storage.lastSessionRead(record)>0);}
});

test('a first bounded-original read protects its shared object without pausing unrelated eviction',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-original-read-race-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config}),archive=new RawArchive(storage,100000);
  archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),payload=Buffer.alloc(19200,9),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const raw={schema_version:'paios.event.v1' as const,event_id:'finite-a',device_id:'phone',device_type:'phone' as const,captured_at:at,source:{channel:'upload' as const},media_type:'file' as const,mime:'application/octet-stream',representation:'uploaded_original' as const,payload};
  const event=await archive.archive(raw,trusted),alias=await archive.archive({...raw,event_id:'finite-b'},trusted);
  assert.equal(alias.payload_sha256,event.payload_sha256);
  const unrelated=Buffer.alloc(19200,10),{sha256}=await import('../src/contracts.ts');
  await storage.publish('objects',sha256(unrelated),unrelated);
  const records=[{namespace:'objects',key:event.payload_sha256,bytes:payload},{namespace:'objects',key:sha256(unrelated),bytes:unrelated},
    {namespace:'manifests',key:event.raw_ref.slice(3),bytes:await storage.readHot('manifests',event.raw_ref.slice(3))}];
  await storage.moveCold(records);
  const old=new Date(Date.now()-2*86400000);for(const r of records)await fs.utimes(join(storage.root,r.namespace,r.key),old,old);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),read=storage.read.bind(storage);
  t.mock.method(storage,'read',async (namespace:string,key:string)=>{
    const value=await read(namespace,key);
    if(namespace==='manifests'&&key===event.raw_ref.slice(3)){entered.resolve();await release.promise;}
    return value;
  });
  const pending=archive.readRecord(event.raw_ref,'owner',event.archive_revision);await entered.promise;
  try{
    await archive.maintenance(1,Date.now());
    assert.deepEqual(Buffer.from(await storage.readHot('objects',event.payload_sha256)),payload);
    assert.deepEqual(Buffer.from(await storage.readHot('manifests',event.raw_ref.slice(3))),Buffer.from(records[2]!.bytes));
    await assert.rejects(storage.readHot('objects',sha256(unrelated)),{code:'ENOENT'});
  }finally{release.resolve();await pending;}
  await archive.maintenance(1,Date.now());
  assert.deepEqual(Buffer.from(await storage.readHot('objects',event.payload_sha256)),payload);
  assert.ok(await storage.lastSessionRead(event.raw_ref)>0);
});

test('an unrelated read does not rescan a bounded original pinned by another read',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-bounded-read-wait-')),dav=await webdav(t,root),
    storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'}),archive=new RawArchive(storage,100000);
  archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),payload=Buffer.alloc(3400,9),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const raw={schema_version:'paios.event.v1' as const,event_id:'finite-wait',device_id:'phone',device_type:'phone' as const,captured_at:at,
    source:{channel:'upload' as const},media_type:'file' as const,mime:'application/octet-stream',representation:'uploaded_original' as const,payload};
  const event=await archive.archive(raw,trusted),key=event.payload_sha256;await storage.moveCold([{namespace:'objects',key,bytes:payload}]);
  const db=new DatabaseSync(join(storage.root,'session-records.sqlite'));db.prepare('UPDATE l5_blobs SET modified=?').run(Date.now()-49*3600000);db.close();
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),read=storage.withSessionRead(event.raw_ref,async()=>{
    await storage.read('objects',key);entered.resolve();await release.promise;throw new Error('read failed');}).catch(error=>error);
  await entered.promise;try{
    await archive.maintenance(1,Date.now(),{budget_ms:30000});
    let selected=0;const page=storage.tierWorkPage.bind(storage);
    t.mock.method(storage,'tierWorkPage',async(...args:Parameters<PosixStorage['tierWorkPage']>)=>{
      const value=await page(...args);selected+=value.entries.filter(item=>item.namespace==='objects'&&item.key===key).length;return value;
    });
    await storage.withSessionRead(`l5:${'f'.repeat(64)}`,async()=>{});await archive.maintenance(1,Date.now(),{budget_ms:30000});
    assert.equal(selected,0,'the other session must not wake the pinned original');
  }finally{release.resolve();assert.equal((await read).message,'read failed');}
  await until(async()=>{await archive.maintenance(1,Date.now(),{budget_ms:30000});return !(await storage.listHot('objects')).includes(key);});
});

test('a failed normal read releases its registration without extending the read clock',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-failed-read-race-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config}),archive=new RawArchive(storage,100000);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),payload=Buffer.alloc(19200,7),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const chunk={track_id:'mic',stream_epoch:'epoch',seq:0,modality:'audio' as const,format:'pcm_s16le:16000:1',source_range:{kind:'interval' as const,timebase_id:'samples',stream_epoch:'epoch',start_ms:0,end_ms:600}};
  const raw={schema_version:'paios.event.v1' as const,event_id:'failed',device_id:'phone',device_type:'phone' as const,captured_at:at,source:{channel:'upload' as const},media_type:'audio' as const,mime:'audio/pcm',representation:'received_decoded_sample' as const,payload};
  const saved=await archive.streams.append(raw,trusted,at,chunk);await archive.finalizeSession(saved.event.raw_ref);
  await storage.moveCold([{namespace:'objects',key:saved.chunk.object_hash,bytes:payload}]);
  const old=new Date(Date.now()-2*86400000);await fs.utimes(join(storage.root,'objects',saved.chunk.object_hash),old,old);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),read=archive.streams.readExactChunk.bind(archive.streams);
  t.mock.method(archive.streams,'readExactChunk',async (...args:Parameters<typeof read>)=>{await read(...args);entered.resolve();await release.promise;throw new Error('read failed');});
  const pending=archive.readExactChunk(saved.event,chunk,19200);const failed=assert.rejects(pending,/read failed/);await entered.promise;
  try{await archive.maintenance(1,Date.now());assert.deepEqual(Buffer.from(await storage.readHot('objects',saved.chunk.object_hash)),payload);}
  finally{release.resolve();await failed;}
  assert.equal(await storage.lastSessionRead(saved.event.raw_ref),0);
  await until(async()=>{await archive.maintenance(1,Date.now());return !(await storage.listHot('objects')).includes(saved.chunk.object_hash);});
});

test('an unknown-clock original gets the same read protection and durable unread clock',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-quarantine-read-race-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config}),archive=new RawArchive(storage,100000);
  archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const payload=Buffer.alloc(19200,11),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const raw={schema_version:'paios.event.v1' as const,event_id:'unknown',device_id:'phone',device_type:'phone' as const,captured_at:null,capture_clock_status:'unknown' as const,
    source:{channel:'upload' as const},media_type:'visual' as const,mime:'image/jpeg',representation:'received_decoded_sample' as const,payload};
  const chunk={track_id:'camera',stream_epoch:'epoch',seq:0,modality:'visual' as const,format:'jpeg',source_range:{kind:'instant' as const,timebase_id:'device',stream_epoch:'epoch',at_ms:1}};
  const saved=await archive.archiveUnknownClock(raw,trusted,chunk,{fixture:true}),key=saved.quarantine_ref.slice(14);
  const records=[{namespace:'objects',key:saved.payload_sha256,bytes:payload},{namespace:'quarantine-manifests',key,bytes:await storage.readHot('quarantine-manifests',key)}];
  await storage.moveCold(records);const old=new Date(Date.now()-2*86400000);
  for(const record of records)await fs.utimes(join(storage.root,record.namespace,record.key),old,old);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),read=storage.read.bind(storage);
  t.mock.method(storage,'read',async(namespace:string,k:string)=>{const result=await read(namespace,k);
    if(namespace==='quarantine-manifests'&&k===key){entered.resolve();await release.promise;}return result;});
  const pending=archive.readUnknownClock(saved.quarantine_ref,'owner',saved.archive_revision);await entered.promise;
  try{await archive.maintenance(1,Date.now());for(const record of records)assert.deepEqual(Buffer.from(await storage.readHot(record.namespace,record.key)),Buffer.from(record.bytes));}
  finally{release.resolve();await pending;}
  assert.ok(await storage.lastSessionRead(saved.quarantine_ref)>0);
  await archive.maintenance(1,Date.now());assert.deepEqual(Buffer.from(await storage.readHot('objects',saved.payload_sha256)),payload);
  await archive.delete(saved.quarantine_ref,'owner');
  assert.equal(await storage.lastSessionRead(saved.quarantine_ref),0,'owner deletion also removes the read clock');
});

test('the read clock protects old journal aliases that predate their owner ledger',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-preledger-read-race-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config}),archive=new RawArchive(storage,100000);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const raw={schema_version:'paios.event.v1' as const,event_id:'preledger',device_id:'phone',device_type:'phone' as const,captured_at:at,source:{channel:'upload' as const},media_type:'audio' as const,mime:'audio/pcm',representation:'received_decoded_sample' as const,payload:Buffer.alloc(19200,3)};
  const chunk=(seq:number)=>({track_id:'mic',stream_epoch:'epoch',seq,modality:'audio' as const,format:'pcm_s16le:16000:1',source_range:{kind:'interval' as const,timebase_id:'samples',stream_epoch:'epoch',start_ms:seq*600,end_ms:(seq+1)*600}});
  const first=await archive.streams.append(raw,trusted,at,chunk(0));
  await archive.streams.append({...raw,payload:Buffer.alloc(19200,4)},trusted,at,chunk(1));
  await archive.finalizeSession(first.event.raw_ref);
  const aliases=(await storage.sessionRecords(first.event.raw_ref)).filter(r=>r.namespace==='stream-revisions');
  assert.ok(aliases.length>=4);
  const db=new DatabaseSync(join(storage.root,'session-records.sqlite'));db.prepare("DELETE FROM inflight WHERE namespace='stream-revisions'").run();db.close();
  const records=await Promise.all(aliases.map(async r=>({...r,bytes:await storage.readHot(r.namespace,r.key)})));
  await storage.moveCold(records);const old=new Date(Date.now()-2*86400000);
  for(const record of records)await fs.utimes(join(storage.root,record.namespace,record.key),old,old);
  await archive.readExactChunk(first.event,chunk(0),19200);
  await archive.maintenance(1,Date.now());
  for(const record of records)assert.deepEqual(Buffer.from(await storage.readHot(record.namespace,record.key)),Buffer.from(record.bytes));
  await archive.maintenance(1,Date.now()+25*3600000);
  for(const record of records)await assert.rejects(storage.readHot(record.namespace,record.key),{code:'ENOENT'});
});

test('requesting a stream through the bounded-original API fails without renewing the read clock',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-read-api-failure-')),storage=new PosixStorage(join(root,'hot')),archive=new RawArchive(storage,100000);
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),payload=Buffer.alloc(19200,5),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const raw={schema_version:'paios.event.v1' as const,event_id:'wrong-api',device_id:'phone',device_type:'phone' as const,captured_at:at,
    source:{channel:'upload' as const},media_type:'audio' as const,mime:'audio/pcm',representation:'received_decoded_sample' as const,payload};
  const chunk={track_id:'mic',stream_epoch:'epoch',seq:0,modality:'audio' as const,format:'pcm_s16le:16000:1',source_range:{kind:'interval' as const,timebase_id:'samples',stream_epoch:'epoch',start_ms:0,end_ms:600}};
  const saved=await archive.streams.append(raw,trusted,at,chunk);
  await assert.rejects(archive.read(saved.event.raw_ref,'owner',saved.event.archive_revision),/STREAM_REQUIRES_RECORD_READ/);
  assert.equal(await storage.lastSessionRead(saved.event.raw_ref),0);
});

test('a normal archive read starts hot metadata and object I/O while the capture fence is held',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-read-fence-race-')),storage=new PosixStorage(join(root,'hot')),archive=new RawArchive(storage,100000);
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),payload=Buffer.alloc(19200,17),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const raw={schema_version:'paios.event.v1' as const,event_id:'read-fence',device_id:'phone',device_type:'phone' as const,captured_at:at,
    source:{channel:'upload' as const},media_type:'file' as const,mime:'application/octet-stream',representation:'uploaded_original' as const,payload};
  const event=await archive.archive(raw,trusted),fenceEntered=Promise.withResolvers<void>(),releaseFence=Promise.withResolvers<void>();
  const fence=storage.withOriginalWrite(async()=>{fenceEntered.resolve();await releaseFence.promise;});
  await fenceEntered.promise;
  const manifestIO=Promise.withResolvers<void>(),objectIO=Promise.withResolvers<void>(),readHot=storage.readHot.bind(storage);
  t.mock.method(storage,'readHot',async(namespace:string,key:string)=>{
    if(namespace==='manifests'&&key===event.raw_ref.slice(3))manifestIO.resolve();
    if(namespace==='objects'&&key===event.payload_sha256)objectIO.resolve();
    return readHot(namespace,key);
  });
  const pending=archive.read(event.raw_ref,'owner',event.archive_revision);
  const startsBefore=(started:Promise<void>)=>Promise.race([started.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),TEST_HANG_TIMEOUT_MS).unref())]);
  let manifestStarted=false,objectStarted=false;
  try{manifestStarted=await startsBefore(manifestIO.promise);if(manifestStarted)objectStarted=await startsBefore(objectIO.promise);}
  finally{releaseFence.resolve();await fence;}
  assert.deepEqual(Buffer.from(await pending),payload);
  assert.equal(manifestStarted,true,'manifest hot I/O must start before the capture fence is released');
  assert.equal(objectStarted,true,'object hot I/O must start before the capture fence is released');
  assert.ok((await storage.lastSessionRead(event.raw_ref))>0,'a successful normal read commits its read clock');
});

test('an object pinned after eviction ownership check stays hot until the normal read completes',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-read-eviction-barrier-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config}),archive=new RawArchive(storage,100000);
  archive.setAlert(async()=>{});archive.setSessionFolding(false);t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),payload=Buffer.alloc(19200,19),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const raw={schema_version:'paios.event.v1' as const,event_id:'read-eviction-barrier',device_id:'phone',device_type:'phone' as const,captured_at:at,
    source:{channel:'upload' as const},media_type:'file' as const,mime:'application/octet-stream',representation:'uploaded_original' as const,payload};
  const event=await archive.archive(raw,trusted),manifestKey=event.raw_ref.slice(3);
  const records=[{namespace:'objects',key:event.payload_sha256,bytes:payload},
    {namespace:'manifests',key:manifestKey,bytes:await storage.readHot('manifests',manifestKey)}];
  await storage.moveCold(records);
  const old=new Date(Date.now()-2*86400000);for(const record of records)await fs.utimes(join(storage.root,record.namespace,record.key),old,old);
  const ownershipChecked=Promise.withResolvers<void>(),resumeEviction=Promise.withResolvers<void>(),objectRead=Promise.withResolvers<void>(),resumeRead=Promise.withResolvers<void>();
  const hasActiveRead=storage.hasActiveRead.bind(storage),readHot=storage.readHot.bind(storage);let pausedOwnership=false,pausedRead=false;
  t.mock.method(storage,'hasActiveRead',async(...args:Parameters<PosixStorage['hasActiveRead']>)=>{
    const active=await hasActiveRead(...args),record=args[0];
    if(!pausedOwnership&&record.namespace==='objects'&&record.key===event.payload_sha256){
      pausedOwnership=true;assert.equal(active,false,'fixture must pause after the ownership check observed no active read');
      ownershipChecked.resolve();await resumeEviction.promise;
    }
    return active;
  });
  t.mock.method(storage,'readHot',async(namespace:string,key:string)=>{
    const value=await readHot(namespace,key);
    if(!pausedRead&&namespace==='objects'&&key===event.payload_sha256){pausedRead=true;objectRead.resolve();await resumeRead.promise;}
    return value;
  });
  const eviction=archive.maintenance(1,Date.now());
  await ownershipChecked.promise;
  const pendingRead=archive.read(event.raw_ref,'owner',event.archive_revision),readStarted=await Promise.race([
    objectRead.promise.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),TEST_HANG_TIMEOUT_MS).unref())]);
  resumeEviction.resolve();
  let value:Uint8Array;
  try{await eviction;assert.deepEqual(Buffer.from(await storage.readHot('objects',event.payload_sha256)),payload);}
  finally{resumeRead.resolve();}
  value=await pendingRead;
  assert.deepEqual(Buffer.from(value),payload);
  assert.equal(readStarted,true,'normal read must pin the object before the stale ownership check resumes');
  assert.ok((await storage.lastSessionRead(event.raw_ref))>0,'successful read must commit its session clock');
  assert.ok((await storage.lastSessionRead({namespace:'objects',key:event.payload_sha256}))>0,'successful read must commit its object clock');
});

test('eviction waits for the selected record while an unrelated read reaches hot storage',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-read-retirement-barrier-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config}),archive=new RawArchive(storage,100000);
  archive.setAlert(async()=>{});archive.setSessionFolding(false);t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const makeRaw=(event_id:string,fill:number)=>({schema_version:'paios.event.v1' as const,event_id,device_id:'phone',device_type:'phone' as const,captured_at:at,
    source:{channel:'upload' as const},media_type:'file' as const,mime:'application/octet-stream',representation:'uploaded_original' as const,payload:Buffer.alloc(19200,fill)});
  const target=await archive.archive(makeRaw('retired-target',23),trusted),unrelated=await archive.archive(makeRaw('unrelated-read',24),trusted);
  const targetKey=target.payload_sha256,targetManifest=target.raw_ref.slice(3),records=[
    {namespace:'objects',key:targetKey,bytes:Buffer.alloc(19200,23)},
    {namespace:'manifests',key:targetManifest,bytes:await storage.readHot('manifests',targetManifest)}];
  await storage.moveCold(records);
  const old=new Date(Date.now()-2*86400000);await fs.utimes(join(storage.root,'objects',targetKey),old,old);
  const removalSelected=Promise.withResolvers<void>(),releaseRemoval=Promise.withResolvers<void>(),targetRequest=Promise.withResolvers<void>(),unrelatedHot=Promise.withResolvers<void>();
  const removeOriginals=storage.removeOriginals.bind(storage),read=storage.read.bind(storage),readHot=storage.readHot.bind(storage);
  let targetHotEntered=false;
  t.mock.method(storage,'removeOriginals',async(...args:Parameters<PosixStorage['removeOriginals']>)=>{
    if(args[0].some(record=>record.namespace==='objects'&&record.key===targetKey)){removalSelected.resolve();await releaseRemoval.promise;}
    return removeOriginals(...args);
  });
  t.mock.method(storage,'read',async(namespace:string,key:string)=>{
    if(namespace==='objects'&&key===targetKey)targetRequest.resolve();
    return read(namespace,key);
  });
  let targetHotMiss=false;
  t.mock.method(storage,'readHot',async(namespace:string,key:string)=>{
    if(namespace==='objects'&&key===targetKey)targetHotEntered=true;
    try{const value=await readHot(namespace,key);
      if(namespace==='objects'&&key===unrelated.payload_sha256)unrelatedHot.resolve();
      return value;
    }catch(error){if(namespace==='objects'&&key===targetKey&&(error as NodeJS.ErrnoException).code==='ENOENT')targetHotMiss=true;throw error;}
  });
  const eviction=archive.maintenance(1,Date.now());await removalSelected.promise;
  const targetRead=archive.read(target.raw_ref,'owner',target.archive_revision);
  const targetReached=await Promise.race([targetRequest.promise.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),TEST_HANG_TIMEOUT_MS).unref())]);
  await Promise.resolve();const targetHotDuringRemoval=targetHotEntered;
  const unrelatedRead=archive.read(unrelated.raw_ref,'owner',unrelated.archive_revision);
  const unrelatedStarted=await Promise.race([unrelatedHot.promise.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),TEST_HANG_TIMEOUT_MS).unref())]);
  releaseRemoval.resolve();await eviction;
  const [targetBytes,unrelatedBytes]=await Promise.all([targetRead,unrelatedRead]);
  assert.equal(targetReached,true,'the selected read reaches the exact object pin');
  assert.equal(targetHotDuringRemoval,false,'the selected record read waits before hot I/O');
  assert.equal(unrelatedStarted,true,'an unrelated record read proceeds during removal');
  assert.equal(targetHotMiss,true,'the waiting read observes removal and falls back to its cold copy');
  assert.deepEqual(Buffer.from(targetBytes),Buffer.alloc(19200,23));
  assert.deepEqual(Buffer.from(unrelatedBytes),Buffer.alloc(19200,24));
});

test('a failed eviction releases a selected read barrier',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-read-retirement-failure-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config}),archive=new RawArchive(storage,100000);
  archive.setAlert(async()=>{});archive.setSessionFolding(false);t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),payload=Buffer.alloc(19200,25),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const raw={schema_version:'paios.event.v1' as const,event_id:'retirement-failure',device_id:'phone',device_type:'phone' as const,captured_at:at,
    source:{channel:'upload' as const},media_type:'file' as const,mime:'application/octet-stream',representation:'uploaded_original' as const,payload};
  const event=await archive.archive(raw,trusted),key=event.payload_sha256,manifestKey=event.raw_ref.slice(3),records=[
    {namespace:'objects',key,bytes:payload},{namespace:'manifests',key:manifestKey,bytes:await storage.readHot('manifests',manifestKey)}];
  await storage.moveCold(records);const old=new Date(Date.now()-2*86400000);await fs.utimes(join(storage.root,'objects',key),old,old);
  const removalSelected=Promise.withResolvers<void>(),releaseRemoval=Promise.withResolvers<void>(),targetRequest=Promise.withResolvers<void>(),objectHot=Promise.withResolvers<void>();
  const removeOriginals=storage.removeOriginals.bind(storage),read=storage.read.bind(storage),readHot=storage.readHot.bind(storage);
  let targetHotEntered=false;
  t.mock.method(storage,'removeOriginals',async(...args:Parameters<PosixStorage['removeOriginals']>)=>{
    if(args[0].some(record=>record.namespace==='objects'&&record.key===key)){removalSelected.resolve();await releaseRemoval.promise;throw new Error('synthetic removeOriginals failure');}
    return removeOriginals(...args);
  });
  t.mock.method(storage,'read',async(namespace:string,recordKey:string)=>{
    if(namespace==='objects'&&recordKey===key)targetRequest.resolve();
    return read(namespace,recordKey);
  });
  t.mock.method(storage,'readHot',async(namespace:string,recordKey:string)=>{
    if(namespace==='objects'&&recordKey===key){targetHotEntered=true;objectHot.resolve();}
    return readHot(namespace,recordKey);
  });
  const eviction=archive.maintenance(1,Date.now());await removalSelected.promise;
  const pendingRead=archive.read(event.raw_ref,'owner',event.archive_revision);
  const reached=await Promise.race([targetRequest.promise.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),TEST_HANG_TIMEOUT_MS).unref())]);
  await Promise.resolve();const hotBeforeRelease=targetHotEntered;
  releaseRemoval.resolve();
  const evictionResult=await Promise.allSettled([eviction]),hotAfterRelease=await Promise.race([
    objectHot.promise.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),TEST_HANG_TIMEOUT_MS).unref())]),readResult=await Promise.race([
    pendingRead.then(bytes=>({done:true as const,bytes})),new Promise<{done:false}>(resolve=>setTimeout(()=>resolve({done:false}),TEST_HANG_TIMEOUT_MS).unref())]);
  assert.equal(reached,true,'normal read reaches the selected object pin');
  assert.equal(hotBeforeRelease,false,'selected record is gated until removal settles');
  assert.equal(hotAfterRelease,true,'the read resumes after the removal failure releases the barrier');
  assert.equal(evictionResult[0]!.status,'rejected','the injected storage failure must propagate');
  if(evictionResult[0]!.status==='rejected')assert.match(String(evictionResult[0]!.reason),/synthetic removeOriginals failure/u);
  assert.equal(readResult.done,true,'failed removal must release the waiting read');
  if(readResult.done)assert.deepEqual(Buffer.from(readResult.bytes),payload);
});

test('a read finishing after owner deletion rejects without recreating its read clock',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-delete-read-clock-race-')),storage=new PosixStorage(join(root,'hot')),archive=new RawArchive(storage,100000);
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),payload=Buffer.alloc(19200,27),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const raw={schema_version:'paios.event.v1' as const,event_id:'delete-read-clock',device_id:'phone',device_type:'phone' as const,captured_at:at,
    source:{channel:'upload' as const},media_type:'file' as const,mime:'application/octet-stream',representation:'uploaded_original' as const,payload};
  const event=await archive.archive(raw,trusted),objectRead=Promise.withResolvers<void>(),releaseRead=Promise.withResolvers<void>(),readHot=storage.readHot.bind(storage);let held=false;
  t.mock.method(storage,'readHot',async(namespace:string,key:string)=>{
    const value=await readHot(namespace,key);
    if(!held&&namespace==='objects'&&key===event.payload_sha256){held=true;objectRead.resolve();await releaseRead.promise;}
    return value;
  });
  const pendingRead=archive.read(event.raw_ref,'owner',event.archive_revision);await objectRead.promise;
  await archive.delete(event.raw_ref,'owner');
  assert.equal(await storage.lastSessionRead(event.raw_ref),0,'delete removes any read clock committed before completion');
  releaseRead.resolve();
  const outcome=await pendingRead.then(()=>({rejected:false,reason:''}),error=>({rejected:true,reason:String(error)}));
  const clock=await storage.lastSessionRead(event.raw_ref);
  assert.deepEqual({rejected:outcome.rejected,rawDeleted:/RAW_DELETED/u.test(outcome.reason),clock},
    {rejected:true,rawDeleted:true,clock:0},'a read finishing after deletion must reject without recreating its clock');
});

for(const visible of [false,true])test(`a failed owner deletion ${visible?'after':'before'} intent publication treats a concurrent read correctly`,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-failed-delete-read-')),storage=new PosixStorage(join(root,'hot')),archive=new RawArchive(storage,100000);
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const at=new Date().toISOString(),payload=Buffer.alloc(19200,28),trusted={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'upload' as const,consent_ref:'fixture',submission:'observation' as const};
  const raw={schema_version:'paios.event.v1' as const,event_id:'failed-delete-read',device_id:'phone',device_type:'phone' as const,captured_at:at,
    source:{channel:'upload' as const},media_type:'file' as const,mime:'application/octet-stream',representation:'uploaded_original' as const,payload};
  const event=await archive.archive(raw,trusted),objectRead=Promise.withResolvers<void>(),releaseRead=Promise.withResolvers<void>(),readHot=storage.readHot.bind(storage);let held=false;
  t.mock.method(storage,'readHot',async(namespace:string,key:string)=>{
    const value=await readHot(namespace,key);
    if(!held&&namespace==='objects'&&key===event.payload_sha256){held=true;objectRead.resolve();await releaseRead.promise;}
    return value;
  });
  const publish=storage.publishIngressMeta.bind(storage);
  t.mock.method(storage,'publishIngressMeta',async(namespace:string,key:string,bytes:Uint8Array,onVisible?:()=>void)=>{
    if(namespace==='owner-deletions'){
      if(visible)await publish(namespace,key,bytes,onVisible);
      throw new Error('synthetic tombstone failure');
    }
    return publish(namespace,key,bytes,onVisible);
  });
  const pendingRead=archive.read(event.raw_ref,'owner',event.archive_revision);await objectRead.promise;
  await assert.rejects(archive.delete(event.raw_ref,'owner'),/synthetic tombstone failure/);
  releaseRead.resolve();
  if(visible){await assert.rejects(pendingRead,/RAW_DELETED/);assert.equal(await storage.lastSessionRead(event.raw_ref),0);}
  else{assert.deepEqual(Buffer.from(await pendingRead),payload,'the intact original must remain readable');
    assert.ok(await storage.lastSessionRead(event.raw_ref)>0,'a successful read must establish its unread clock');}
});
