import {scope,TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import {waitForCondition as until} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {RawArchive} from '../src/archive.ts';
import {PosixStorage} from '../src/storage.ts';
import {canonical,digest,sha256,type RawEvent,type TrustedContext} from '../src/contracts.ts';
import {performance} from 'node:perf_hooks';
import type {TrackChunk} from '../src/stream-archive.ts';
import {webdav} from './stream-materialized-fixture.ts';

const hour=3600000,now=Date.now(),old=new Date(now-49*hour).toISOString();
const trusted:TrustedContext={principal_id:'owner',device_id:'phone',device_type:'phone',channel:'upload',consent_ref:'fixture',submission:'observation'};
const input=(value:number,id='idle'):RawEvent=>({schema_version:'paios.event.v1',event_id:id,device_id:'phone',device_type:'phone',captured_at:old,
  source:{channel:'upload'},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',payload:Buffer.alloc(19200,value)});
const chunk=(seq:number):TrackChunk=>({track_id:'mic',stream_epoch:'epoch',seq,modality:'audio',format:'pcm_s16le:16000:1',
  source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'epoch',start_ms:seq*600,end_ms:(seq+1)*600}});
async function fixture(t:test.TestContext){
  const root=await fs.mkdtemp(join(tmpdir(),'tier-idle-session-'));scope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));const dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'}),archive=new RawArchive(storage,100000);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  scope(t).defer(async()=>{await archive.close();await storage.close();});
  const saved=await archive.streams.append(input(1),trusted,old,chunk(0));
  const db=new DatabaseSync(join(storage.root,'session-records.sqlite'));db.prepare('UPDATE l5_blobs SET modified=?').run(Date.parse(old));db.close();
  return {root,dav,storage,archive,saved};
}

for(const folding of [false,true])test(`an idle unsealed stream tiers and later appends without an end fact (folding=${folding})`,async t=>{
  const {storage,archive,saved}=await fixture(t);
  archive.setSessionFolding(folding);
  await until(async()=>{await archive.maintenance(1,now);return await storage.cold!.contains('objects',saved.chunk.object_hash)&&!(await storage.listHot('objects')).includes(saved.chunk.object_hash);});
  await assert.rejects(storage.readHot('session-ends',saved.event.raw_ref.slice(3)),{code:'ENOENT'});
  assert.ok(await storage.cold!.contains('objects',saved.chunk.object_hash));
  await assert.rejects(storage.readHot('objects',saved.chunk.object_hash),{code:'ENOENT'});
  assert.equal(await storage.readFinal(saved.event.raw_ref),null);
  const next=await archive.streams.append(input(2),trusted,new Date(now).toISOString(),chunk(1));
  assert.equal(next.event.raw_ref,saved.event.raw_ref);
  assert.deepEqual(Buffer.from(await storage.readHot('objects',next.chunk.object_hash)),Buffer.from(input(2).payload));
  assert.deepEqual(Buffer.from((await archive.readExactChunk(saved.event,chunk(0),19200)).bytes),Buffer.from(input(1).payload));
});

test('a recent normal read prevents an otherwise idle unsealed stream from tiering',async t=>{
  const {storage,archive,saved}=await fixture(t);
  await archive.readExactChunk(saved.event,chunk(0),19200);
  await archive.maintenance(1,Date.now());
  assert.equal(await storage.cold!.contains('objects',saved.chunk.object_hash),false);
  assert.deepEqual(Buffer.from(await storage.readHot('objects',saved.chunk.object_hash)),Buffer.from(input(1).payload));
});

test('a newly committed producer append remains hot even when its admitted input is old',async t=>{
  const {storage,archive,saved}=await fixture(t);
  await archive.streams.append(input(2),trusted,old,chunk(1));
  await archive.maintenance(1,Date.now());
  assert.equal(await storage.cold!.contains('objects',saved.chunk.object_hash),false);
  assert.deepEqual(Buffer.from(await storage.readHot('objects',saved.chunk.object_hash)),Buffer.from(input(1).payload));
});

test('owner proof disk reads do not hold the capture write fence',async t=>{
  const {storage,archive}=await fixture(t),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const fence=storage.withTierOriginalWrite.bind(storage),read=storage.readHot.bind(storage);let inside=false,blocked=false;
  t.mock.method(storage,'withTierOriginalWrite',async <T,>(work:()=>Promise<T>)=>fence(async()=>{
    inside=true;try{return await work();}finally{inside=false;}
  }));
  t.mock.method(storage,'readHot',async(namespace:string,key:string)=>{
    if(inside&&!blocked&&(namespace==='session-ends'||namespace==='stream-revisions')){
      blocked=true;entered.resolve();await release.promise;
    }
    return read(namespace,key);
  });
  const tick=archive.maintenance(1,now,{budget_ms:5000});
  let capture:ReturnType<typeof archive.streams.append>|undefined,progressed=true;
  try{
    const inFence=await Promise.race([entered.promise.then(()=>true),tick.then(()=>false)]);
    if(inFence){capture=archive.streams.append(input(9,'concurrent-proof'),trusted,new Date().toISOString(),chunk(0));
      progressed=await Promise.race([capture.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),TEST_HANG_TIMEOUT_MS).unref())]);}
  }finally{release.resolve();await tick;await capture;}
  assert.equal(progressed,true,'a slow owner-proof read must not stop another session capture');
  assert.equal(blocked,false,'prepare owner proofs outside the original-write fence');
});

test('a stalled owner proof permits another capture and a normal read',async t=>{
  const {storage,archive,saved}=await fixture(t),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const read=storage.readHot.bind(storage);let blocked=false;
  t.mock.method(storage,'readHot',async(namespace:string,key:string)=>{
    if(namespace==='session-ends'&&key===saved.event.raw_ref.slice(3)&&!blocked){blocked=true;entered.resolve();await release.promise;}
    return read(namespace,key);
  });
  const tick=archive.maintenance(1,now,{budget_ms:10000});let capture:ReturnType<typeof archive.streams.append>|undefined;
  let normal:ReturnType<typeof archive.readExactChunk>|undefined,progressed=false;
  try{await entered.promise;capture=archive.streams.append(input(9,'concurrent-proof-io'),trusted,new Date().toISOString(),chunk(0));
    normal=archive.readExactChunk(saved.event,chunk(0),19200);
    progressed=await Promise.race([Promise.all([capture,normal]).then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),TEST_HANG_TIMEOUT_MS).unref())]);
  }finally{release.resolve();await tick;await capture;await normal;}
  assert.equal(progressed,true,'slow proof I/O must not block capture or the normal read');
  assert.deepEqual(Buffer.from(await storage.readHot('objects',saved.chunk.object_hash)),Buffer.from(input(1).payload));
});

test('pending producer input protects the whole idle unsealed owner until drained',async t=>{
  const {storage,archive,saved}=await fixture(t),{payload,...raw}=input(2);
  const pending={schema:'paios.raw-ingress.v1',record:{kind:'stream',raw,trusted,chunk:chunk(1),received_at:old},object_hash:sha256(payload),bytes:payload.length};
  const bytes=Buffer.from(canonical(pending)),key=sha256(bytes);
  await storage.publish('raw-ingress',key,bytes);
  await archive.maintenance(1,now);
  assert.equal(await storage.cold!.contains('objects',saved.chunk.object_hash),false);
  await storage.removeIngress(key);
  await until(async()=>{await archive.maintenance(1,now);return storage.cold!.contains('objects',saved.chunk.object_hash);});
  assert.ok(await storage.cold!.contains('objects',saved.chunk.object_hash));
});

test('unrelated ongoing input publications do not restart discovery forever',async t=>{
  const {storage,archive,saved}=await fixture(t),{payload,...raw}=input(6,'other-pending');
  const pending={schema:'paios.raw-ingress.v1',record:{kind:'stream',raw,trusted,chunk:chunk(0),received_at:old},object_hash:sha256(payload),bytes:payload.length};
  const bytes=Buffer.from(canonical(pending)),key=sha256(bytes);await storage.publish('objects',pending.object_hash,payload);await storage.publish('raw-ingress',key,bytes);
  const hotKeys=storage.hotKeys.bind(storage);let repeats=0;
  const addInput=async()=>{repeats++;const fresh=Buffer.from(canonical({...pending,record:{...pending.record,raw:{...raw,event_id:`other-pending-${repeats}`}}}));
    await storage.publish('raw-ingress',sha256(fresh),fresh);};
  t.mock.method(storage,'hotKeys',async function*(namespace:string,max?:number){
    let injected=false;
    for await(const name of hotKeys(namespace,max)){
      yield name;
      if(namespace==='raw-ingress'&&!injected){injected=true;await addInput();}
    }
  } as typeof storage.hotKeys);
  const advance=storage.advanceTierIngress.bind(storage),page=storage.tierWorkPage.bind(storage);
  t.mock.method(storage,'advanceTierIngress',async(...args:Parameters<PosixStorage['advanceTierIngress']>)=>{
    const ready=await advance(...args);if(ready&&repeats===0)await addInput();return ready;
  });
  t.mock.method(storage,'tierWorkPage',async(...args:Parameters<PosixStorage['tierWorkPage']>)=>{
    if(repeats<4)await addInput();return page(...args);
  });
  await until(async()=>{await archive.maintenance(1,now,{budget_ms:1200});return storage.cold!.contains('objects',saved.chunk.object_hash);});
  assert.ok(repeats>=4,'the fixture must keep publishing while the tick advances');
  assert.ok(await storage.cold!.contains('objects',saved.chunk.object_hash),'unrelated source churn must not stop all eligible work');
});

test('an unrelated session read does not rescan another active session\'s blocked originals',async t=>{
  const {root,storage,archive,saved}=await fixture(t),keys=new Set<string>(),records=[];
  for(let n=0;n<130;n++){const bytes=Buffer.alloc(3400);bytes.writeUInt32BE(n);const key=sha256(bytes);
    keys.add(key);await storage.publish('objects',key,bytes);records.push({namespace:'objects',key});}
  await storage.trackSessionRecords(saved.event.raw_ref,records);
  const db=new DatabaseSync(join(root,'hot','session-records.sqlite'));db.prepare('UPDATE l5_blobs SET modified=?').run(Date.parse(old));db.close();
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const read=storage.withSessionRead(saved.event.raw_ref,async()=>{entered.resolve();await release.promise;throw new Error('read failed');})
    .then(()=>null,error=>error);await entered.promise;
  try{
    await archive.maintenance(1,now,{budget_ms:30000});
    let selected=0;const page=storage.tierWorkPage.bind(storage);
    t.mock.method(storage,'tierWorkPage',async(...args:Parameters<PosixStorage['tierWorkPage']>)=>{
      const value=await page(...args);selected+=value.entries.filter(item=>item.namespace==='objects'&&keys.has(item.key)).length;return value;
    });
    await storage.withSessionRead(`l5:${sha256('another session')}`,async()=>{});
    await archive.maintenance(1,now,{budget_ms:30000});
    assert.equal(selected,0,'an unrelated read must not reactivate another owner\'s blocked objects');
  }finally{release.resolve();assert.equal((await read)?.message,'read failed');}
  await until(async()=>{await archive.maintenance(1,now,{budget_ms:30000});return (await Promise.all([...keys].map(key=>storage.cold!.contains('objects',key)))).every(Boolean);});
  for(const key of keys)assert.ok(await storage.cold!.contains('objects',key),'owner release must still wake every blocked object');
});

test('an unrelated session read does not rescan another owner\'s pending originals',async t=>{
  const {root,storage,archive,saved}=await fixture(t),keys=new Set<string>(),records=[];
  for(let n=0;n<130;n++){const bytes=Buffer.alloc(3400);bytes.writeUInt32BE(n);const key=sha256(bytes);
    keys.add(key);await storage.publish('objects',key,bytes);records.push({namespace:'objects',key});}
  await storage.trackSessionRecords(saved.event.raw_ref,records);
  const {payload,...raw}=input(2),pending={schema:'paios.raw-ingress.v1',
    record:{kind:'stream',raw,trusted,chunk:chunk(1),received_at:old},object_hash:sha256(payload),bytes:payload.length};
  const bytes=Buffer.from(canonical(pending)),pendingKey=sha256(bytes);await storage.publish('raw-ingress',pendingKey,bytes);
  const db=new DatabaseSync(join(root,'hot','session-records.sqlite'));db.prepare('UPDATE l5_blobs SET modified=?').run(Date.parse(old));db.close();
  await archive.maintenance(1,now,{budget_ms:30000});
  let selected=0;const page=storage.tierWorkPage.bind(storage);
  t.mock.method(storage,'tierWorkPage',async(...args:Parameters<PosixStorage['tierWorkPage']>)=>{
    const value=await page(...args);selected+=value.entries.filter(item=>item.namespace==='objects'&&keys.has(item.key)).length;return value;
  });
  await storage.withSessionRead(`l5:${sha256('another session')}`,async()=>{});
  await archive.maintenance(1,now,{budget_ms:30000});
  assert.equal(selected,0,'an unrelated read must not reactivate another owner\'s pending objects');
  await storage.removeIngress(pendingKey);await until(async()=>{await archive.maintenance(1,now,{budget_ms:30000});return (await Promise.all([...keys].map(key=>storage.cold!.contains('objects',key)))).every(Boolean);});
  for(const key of keys)assert.ok(await storage.cold!.contains('objects',key),'draining the pending input must resume every blocked object');
});

test('an unrelated read does not rescan an owner with no producer head',async t=>{
  const {root,storage,archive}=await fixture(t),rawRef=`l5:${sha256('not-yet-headed')}`,keys=new Set<string>(),records=[];
  for(let n=0;n<32;n++){const bytes=Buffer.alloc(3400);bytes.writeUInt32BE(n);const key=sha256(bytes);
    keys.add(key);await storage.publish('objects',key,bytes);records.push({namespace:'objects',key});}
  await storage.trackSessionRecords(rawRef,records);
  const db=new DatabaseSync(join(root,'hot','session-records.sqlite'));db.prepare('UPDATE l5_blobs SET modified=?').run(Date.parse(old));db.close();
  await archive.maintenance(1,now,{budget_ms:30000});
  let selected=0;const page=storage.tierWorkPage.bind(storage);
  t.mock.method(storage,'tierWorkPage',async(...args:Parameters<PosixStorage['tierWorkPage']>)=>{
    const value=await page(...args);selected+=value.entries.filter(item=>item.namespace==='objects'&&keys.has(item.key)).length;return value;
  });
  await storage.withSessionRead(`l5:${sha256('another session')}`,async()=>{});
  await archive.maintenance(1,now,{budget_ms:30000});
  assert.equal(selected,0,'an unrelated read must not reactivate a headless owner');
  await archive.streams.append(input(5,'different-producer'),trusted,old,chunk(0));
  await archive.maintenance(1,now,{budget_ms:30000});
  assert.equal(selected,0,'an unrelated producer must not reactivate a headless owner');
  await storage.publish('session-ends',rawRef.slice(3),Buffer.from(canonical({schema:'paios.session.end.v1',raw_ref:rawRef,pending:[]})));
  await until(async()=>{await archive.maintenance(1,now,{budget_ms:30000});return (await Promise.all([...keys].map(key=>storage.cold!.contains('objects',key)))).every(Boolean);});
  for(const key of keys)assert.ok(await storage.cold!.contains('objects',key),'the actual end fact must resume every blocked object');
});

test('a headless owner resumes after a real append and a process restart',async t=>{
  const f=await fixture(t),event=input(8,'headless-restart'),rawRef=`l5:${digest({event_id:event.event_id,principal_id:trusted.principal_id,device_id:event.device_id})}`,
    records=[],keys:string[]=[];
  for(let n=0;n<8;n++){const value=Buffer.alloc(3400);value.writeUInt32BE(n);const key=sha256(value);
    keys.push(key);records.push({namespace:'objects',key});await f.storage.publish('objects',key,value);}
  await f.storage.trackSessionRecords(rawRef,records);
  const db=new DatabaseSync(join(f.root,'hot','session-records.sqlite'));db.prepare('UPDATE l5_blobs SET modified=?').run(Date.parse(old));db.close();
  await f.archive.maintenance(1,now,{budget_ms:30000});
  for(const key of keys)assert.equal(await f.storage.cold!.contains('objects',key),false);
  await f.archive.close();await f.storage.close();
  const storage=new PosixStorage(join(f.root,'hot'),{cold:f.dav.config,layout:'records'}),archive=new RawArchive(storage,100000);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});scope(t).defer(async()=>{await archive.close();await storage.close();});
  await archive.maintenance(1,now,{budget_ms:30000});
  const appended=await archive.streams.append(event,trusted,old,chunk(0));assert.equal(appended.event.raw_ref,rawRef);
  await until(async()=>{await archive.maintenance(1,now+25*hour,{budget_ms:30000});return (await Promise.all(keys.map(key=>storage.cold!.contains('objects',key)))).every(Boolean);});
  for(const key of keys)assert.ok(await storage.cold!.contains('objects',key),'the real head must wake the pre-restart wait');
});

test('an end fact published while a headless owner is being checked cannot lose its wakeup',async t=>{
  const {root,storage,archive}=await fixture(t),rawRef=`l5:${sha256('head-race')}`,value=Buffer.alloc(3400,77),key=sha256(value);
  await storage.publish('objects',key,value);await storage.trackSessionRecords(rawRef,[{namespace:'objects',key}]);
  const db=new DatabaseSync(join(root,'hot','session-records.sqlite'));db.prepare('UPDATE l5_blobs SET modified=?').run(Date.parse(old));db.close();
  const head=archive.streams.head.bind(archive.streams);let raced=false;
  t.mock.method(archive.streams,'head',async(...args:Parameters<typeof head>)=>{
    const result=await head(...args);if(args[0]===rawRef&&!result&&!raced){raced=true;
      await storage.publish('session-ends',rawRef.slice(3),Buffer.from(canonical({schema:'paios.session.end.v1',raw_ref:rawRef,pending:[]})));}
    return result;
  });
  await until(async()=>{await archive.maintenance(1,now,{budget_ms:30000});return raced&&await storage.cold!.contains('objects',key);});
  assert.equal(raced,true);assert.ok(await storage.cold!.contains('objects',key),'an end during the proof must trigger a fresh check');
});

test('a session end written through replace wakes a headless owner',async t=>{
  const {root,storage,archive}=await fixture(t),rawRef=`l5:${sha256('end-replace')}`,value=Buffer.alloc(3400,71),key=sha256(value);
  await storage.publish('objects',key,value);await storage.trackSessionRecords(rawRef,[{namespace:'objects',key}]);
  const db=new DatabaseSync(join(root,'hot','session-records.sqlite'));db.prepare('UPDATE l5_blobs SET modified=?').run(Date.parse(old));db.close();
  await archive.maintenance(1,now,{budget_ms:30000});assert.equal(await storage.cold!.contains('objects',key),false);
  const end=Buffer.from(canonical({schema:'paios.session.end.v1',raw_ref:rawRef,pending:[]})),endKey=rawRef.slice(3);
  await storage.replace('session-ends',endKey,end);
  await until(async()=>{await archive.maintenance(1,now,{budget_ms:30000});return storage.cold!.contains('objects',key);});
  assert.ok(await storage.cold!.contains('objects',key),'the actual end must wake the owner');
});

test('a read released while its wait is being committed cannot lose the wakeup',async t=>{
  const {storage,archive,saved}=await fixture(t),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const read=storage.withSessionRead(saved.event.raw_ref,async()=>{entered.resolve();await release.promise;throw new Error('read failed');})
    .then(()=>null,error=>error);await entered.promise;
  const commit=storage.commitTierWorkPage.bind(storage);let raced=false;
  t.mock.method(storage,'commitTierWorkPage',async(...args:Parameters<PosixStorage['commitTierWorkPage']>)=>{
    if(!raced&&args[1].some(outcome=>outcome.kind==='read'&&outcome.item.key===saved.chunk.object_hash)){
      raced=true;release.resolve();assert.equal((await read)?.message,'read failed');
    }
    return commit(...args);
  });
  try{await until(async()=>{await archive.maintenance(1,now,{budget_ms:30000});return raced;});assert.equal(raced,true);
    assert.ok(await storage.cold!.contains('objects',saved.chunk.object_hash),'release before commit must still resume the object');
  }finally{release.resolve();await read;}
});

test('all reads of the same owner must release before its wait resumes',async t=>{
  const {storage,archive,saved}=await fixture(t),entered=[Promise.withResolvers<void>(),Promise.withResolvers<void>()],
    release=[Promise.withResolvers<void>(),Promise.withResolvers<void>()];
  const reads=entered.map((signal,index)=>storage.withSessionRead(saved.event.raw_ref,async()=>{
    signal.resolve();await release[index]!.promise;throw new Error('read failed');}).catch(error=>error));
  await Promise.all(entered.map(signal=>signal.promise));
  try{await archive.maintenance(1,now,{budget_ms:30000});
    let selected=0;const page=storage.tierWorkPage.bind(storage);
    t.mock.method(storage,'tierWorkPage',async(...args:Parameters<PosixStorage['tierWorkPage']>)=>{
      const value=await page(...args);selected+=value.entries.filter(item=>item.namespace==='objects'&&item.key===saved.chunk.object_hash).length;return value;
    });
    release[0]!.resolve();await reads[0];await archive.maintenance(1,now,{budget_ms:30000});
    assert.equal(selected,0,'one remaining read must keep the wait parked');
    release[1]!.resolve();await reads[1];await until(async()=>{await archive.maintenance(1,now,{budget_ms:30000});return storage.cold!.contains('objects',saved.chunk.object_hash);});
    assert.ok(await storage.cold!.contains('objects',saved.chunk.object_hash));
  }finally{for(const signal of release)signal.resolve();await Promise.all(reads);}
});

test('a same-session append racing with cold eviction keeps the old shared original hot',async t=>{
  const {storage,archive,saved}=await fixture(t),oldBytes=Buffer.from(input(1).payload);
  await storage.moveCold([{namespace:'objects',key:saved.chunk.object_hash,bytes:oldBytes}]);
  let armed=false,appended=false;const locations=storage.cold!.locations.bind(storage.cold),fence=storage.withOriginalWrite.bind(storage);
  t.mock.method(storage.cold!,'locations',async (...args:Parameters<typeof locations>)=>{const value=await locations(...args);if(args[1]&&value.length)armed=true;return value;});
  t.mock.method(storage,'withOriginalWrite',async <T,>(work:()=>Promise<T>)=>{
    if(armed&&!appended){armed=false;appended=true;await archive.streams.append(input(2),trusted,new Date(now).toISOString(),chunk(1));}
    return fence(work);
  });
  await until(async()=>{await archive.maintenance(1,now);return appended;});
  assert.equal(appended,true);
  assert.deepEqual(Buffer.from(await storage.readHot('objects',saved.chunk.object_hash)),oldBytes);
});

test('a same-session append after upload proof keeps the candidate hot',async t=>{
  const {storage,archive,saved}=await fixture(t),read=storage.readHot.bind(storage),fence=storage.withTierOriginalWrite.bind(storage);
  let proofs=0,appended=false;
  t.mock.method(storage,'readHot',async(namespace:string,key:string)=>{
    if(namespace==='session-ends'&&key===saved.event.raw_ref.slice(3))proofs++;return read(namespace,key);
  });
  t.mock.method(storage,'withTierOriginalWrite',async <T,>(work:()=>Promise<T>)=>{
    if(proofs>=2&&!appended){appended=true;await archive.streams.append(input(2),trusted,new Date().toISOString(),chunk(1));}
    return fence(work);
  });
  await until(async()=>{await archive.maintenance(1,now,{budget_ms:30000});return appended;});
  assert.equal(appended,true);assert.equal(await storage.cold!.contains('objects',saved.chunk.object_hash),false);
  assert.deepEqual(Buffer.from(await storage.readHot('objects',saved.chunk.object_hash)),Buffer.from(input(1).payload));
});

test('a new shared owner after the prepared proof keeps the original hot',async t=>{
  const {storage,archive,saved}=await fixture(t),oldBytes=Buffer.from(input(1).payload),newRef=`l5:${sha256('new-shared-owner')}`;
  await storage.moveCold([{namespace:'objects',key:saved.chunk.object_hash,bytes:oldBytes}]);
  const locations=storage.cold!.locations.bind(storage.cold),fence=storage.withTierOriginalWrite.bind(storage);let armed=false,added=false;
  t.mock.method(storage.cold!,'locations',async(...args:Parameters<typeof locations>)=>{const result=await locations(...args);if(args[1]&&result.length)armed=true;return result;});
  t.mock.method(storage,'withTierOriginalWrite',async <T,>(work:()=>Promise<T>)=>{
    if(armed&&!added){added=true;await storage.trackSessionRecords(newRef,[{namespace:'objects',key:saved.chunk.object_hash}]);}
    return fence(work);
  });
  await until(async()=>{await archive.maintenance(1,now,{budget_ms:30000});return added;});
  assert.equal(added,true);assert.deepEqual(Buffer.from(await storage.readHot('objects',saved.chunk.object_hash)),oldBytes);
});

test('pending input discovery does not hold the capture write fence',async t=>{
  const {storage,archive}=await fixture(t),fence=storage.withOriginalWrite.bind(storage),keys=storage.hotKeys.bind(storage);let locked=false;
  t.mock.method(storage,'withOriginalWrite',async <T,>(work:()=>Promise<T>)=>fence(async()=>{locked=true;try{return await work();}finally{locked=false;}}));
  t.mock.method(storage,'hotKeys',async function*(namespace:string,max?:number){
    if(namespace==='raw-ingress')assert.equal(locked,false,'pending discovery held the capture write fence');
    yield* keys(namespace,max);
  } as typeof storage.hotKeys);
  await archive.maintenance(1,now);
});

test('an input admitted after discovery invalidates the eviction snapshot',async t=>{
  const {storage,archive,saved}=await fixture(t),oldBytes=Buffer.from(input(1).payload),{payload,...raw}=input(2);
  await storage.moveCold([{namespace:'objects',key:saved.chunk.object_hash,bytes:oldBytes}]);
  const pending={schema:'paios.raw-ingress.v1',record:{kind:'stream',raw,trusted,chunk:chunk(1),received_at:old},object_hash:sha256(payload),bytes:payload.length};
  const bytes=Buffer.from(canonical(pending)),locations=storage.cold!.locations.bind(storage.cold),fence=storage.withOriginalWrite.bind(storage);
  let armed=false,admitted=false,selected=0,pages=0,locationReads=0,fences=0;const scopes=new Map<string,number>(),page=storage.tierWorkPage.bind(storage);
  t.mock.method(storage,'tierWorkPage',async(...args:Parameters<PosixStorage['tierWorkPage']>)=>{
    pages++;const value=await page(...args),label=`${value.namespace}:${value.layout}:${value.entries.map(item=>`${item.ready_kind}${item.wait_token===value.wakeToken?'=':'!'}`).join(',')}:${value.more}`;
    scopes.set(label,(scopes.get(label)??0)+1);selected+=value.entries.filter(item=>item.namespace==='objects'&&item.key===saved.chunk.object_hash).length;return value;
  });
  t.mock.method(storage.cold!,'locations',async (...args:Parameters<typeof locations>)=>{const value=await locations(...args);if(args[1]){locationReads++;if(value.length)armed=true;}return value;});
  t.mock.method(storage,'withOriginalWrite',async <T,>(work:()=>Promise<T>)=>{
    fences++;
    if(armed&&!admitted){armed=false;admitted=true;await storage.publish('raw-ingress',sha256(bytes),bytes);}
    return fence(work);
  });
  await until(async()=>{selected=pages=locationReads=fences=0;scopes.clear();await archive.maintenance(1,now,{budget_ms:2000});return admitted;});
  assert.equal(admitted,true);
  assert.ok(selected<=2,`pending input must not reselect the same object throughout a tick: ${selected}`);
  assert.ok(pages<80&&locationReads<8&&fences<12,`input race repeatedly retried work: pages=${pages}, locationReads=${locationReads}, fences=${fences}, scopes=${JSON.stringify([...scopes])}`);
  assert.deepEqual(Buffer.from(await storage.readHot('objects',saved.chunk.object_hash)),oldBytes);
});

test('resuming an idle session does not hold the capture fence while its old journal is read from cold',async t=>{
  const f=await fixture(t);await until(async()=>{await f.archive.maintenance(1,now);return (await f.storage.cold!.locations()).some(row=>row.namespace==='stream-revisions')&&(await f.storage.listHot('stream-revisions')).length===0;});await f.archive.close();await f.storage.close();
  const storage=new PosixStorage(join(f.root,'hot'),{cold:f.dav.config,layout:'records'}),archive=new RawArchive(storage,100000);
  archive.setSessionFolding(false);scope(t).defer(async()=>{await archive.close();await storage.close();});
  let entered=false,release!:()=>void;const wait=new Promise<void>(resolve=>release=resolve);
  const read=storage.cold!.read.bind(storage.cold);t.mock.method(storage.cold!,'read',async(namespace:string,key:string)=>{
    if(namespace==='stream-revisions'){entered=true;await wait;}return read(namespace,key);
  });
  const append=archive.streams.append(input(2),trusted,new Date(now).toISOString(),chunk(1));
  await until(()=>entered);let gotFence=false;const other=storage.withOriginalWrite(async()=>{gotFence=true;});
  try{await until(()=>gotFence);}finally{release();await append;await other;}
});

test('an unsealed session proof advances across tick deadlines before it tiers',{timeout:2*TEST_HANG_TIMEOUT_MS},async t=>{
  const {storage,archive,saved}=await fixture(t);
  for(let seq=1;seq<5;seq++)await archive.streams.append(input(seq+1),trusted,old,chunk(seq));
  const aliases=new Map(Array.from({length:5},(_,i)=>[digest([saved.event.raw_ref,i+1]),i+1]));
  const seen:number[]=[],read=storage.read.bind(storage);let clock=0;
  t.mock.method(performance,'now',()=>clock);
  t.mock.method(storage,'read',async(namespace:string,key:string)=>{const value=await read(namespace,key);if(namespace==='stream-revisions'){
    const revision=aliases.get(key);if(revision)seen.push(revision);clock+=8;
  }return value;});
  let complete=false;await until(async()=>{
    await archive.maintenance(1,now+49*hour,{budget_ms:48});
    return complete=await storage.cold!.contains('objects',saved.chunk.object_hash);
  });
  assert.equal(complete,true,'a long proof must eventually complete and publish a cold copy');
  assert.ok(seen.includes(5),'the latest producer append must be proven');
  assert.ok(seen.filter(n=>n===1).length<seen.length/2,'each deadline must not restart proof from the first revision');
});

test('a completed idle proof is reused when its tick ends before upload',{timeout:2*TEST_HANG_TIMEOUT_MS},async t=>{
  const {storage,archive,saved}=await fixture(t);let clock=0,proofs=0;
  t.mock.method(performance,'now',()=>clock);const head=archive.streams.head.bind(archive.streams);
  t.mock.method(archive.streams,'head',async(...args:Parameters<typeof head>)=>{const result=await head(...args);
    if(args[1]?.resume&&result){proofs++;clock+=40;}return result;});
  let complete=false;await until(async()=>{
    await archive.maintenance(1,now+49*hour,{budget_ms:30});
    return complete=await storage.cold!.contains('objects',saved.chunk.object_hash);
  });
  assert.equal(complete,true,'the completed proof must carry over to the upload tick');
  assert.equal(proofs,1,'the unchanged producer head must not be reproven after each deadline');
  const next=await archive.streams.append(input(2),trusted,new Date(now).toISOString(),chunk(1));
  assert.deepEqual(await storage.readHot('objects',next.chunk.object_hash),Buffer.from(input(2).payload));
  complete=false;await until(async()=>{
    await archive.maintenance(1,now+49*hour,{budget_ms:30});
    return complete=await storage.cold!.contains('objects',next.chunk.object_hash);
  });
  assert.equal(complete,true,'a later idle append must invalidate the old head and eventually tier');
  assert.equal(proofs,2);
});
