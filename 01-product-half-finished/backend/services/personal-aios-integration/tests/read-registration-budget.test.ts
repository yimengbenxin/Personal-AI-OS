import {test} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {PosixStorage} from '../src/storage.ts';
import {canonical,EVENT_SCHEMA,sha256} from '../src/contracts.ts';

async function fixture(t:test.TestContext,count=4097,prepare?:(storage:PosixStorage)=>void){
  const root=await fs.mkdtemp(join(tmpdir(),'l5-read-registration-'));
  const storage=new PosixStorage(root,{layout:'records'}),records:{key:string;bytes:Buffer}[]=[];
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  for(let n=0;n<count;n++){const bytes=Buffer.from(`record-${n}`);records.push({key:sha256(bytes),bytes});}
  for(let n=0;n<records.length;n+=64)await storage.publishMany('objects',records.slice(n,n+64));
  prepare?.(storage);
  const ref=`l5:${sha256(Buffer.from('registration-fixture'))}`;
  const loaded=Promise.withResolvers<void>();
  const read=storage.withSessionRead(ref,async()=>{
    for(const record of records)assert.deepEqual(Buffer.from(await storage.read('objects',record.key)),record.bytes);
    loaded.resolve();return 'read-complete';
  });
  await loaded.promise;
  return {storage,records,ref,read};
}

test('a 3000-revision read reuses durable producer ownership and registers unowned aliases',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-read-owned-revisions-'));
  const storage=new PosixStorage(root,{layout:'records'}),ref=`l5:${sha256('owned-revisions')}`;
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const records=Array.from({length:6001},(_,n)=>{
    const bytes=Buffer.from(`journal-alias-${n}`);return {namespace:'stream-revisions',key:sha256(bytes),bytes};
  });
  for(let n=0;n<records.length;n+=64)await storage.publishMany('stream-revisions',records.slice(n,n+64));
  await storage.trackSessionRecords(ref,records.slice(0,6000));
  const fence=storage.withOriginalWrite.bind(storage);let fences=0;
  t.mock.method(storage,'withOriginalWrite',async(work:()=>Promise<unknown>)=>{fences++;return fence(work);});
  await storage.withSessionRead(ref,async()=>{
    for(const record of records)assert.deepEqual(Buffer.from(await storage.read(record.namespace,record.key)),record.bytes);
  });
  assert.equal(fences,1,'already-owned revisions must not queue extra capture fences before the read clock');
  const at=await storage.lastSessionRead(ref);assert.ok(at>0);
  const db=new DatabaseSync(join(root,'session-records.sqlite'),{readOnly:true});
  try{assert.equal(Number(db.prepare("SELECT count(*) AS n FROM read_owners WHERE session=? AND namespace='stream-revisions'").get(ref.slice(3))!.n),1,
    'only the alias without a producer owner needs an additional durable owner');}
  finally{db.close();}
  await storage.close();
  const reopened=new PosixStorage(root,{layout:'records'});
  try{for(const record of [records[0]!,records[5999]!,records[6000]!])assert.equal(await reopened.lastSessionRead(record),at);}
  finally{await reopened.close();}
});

test('fold cleanup retains a shared revision owner while a large read is being registered',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-read-shared-fold-'));
  const storage=new PosixStorage(root,{layout:'records'}),first=`l5:${sha256('shared-first')}`,second=`l5:${sha256('shared-second')}`;
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const records=Array.from({length:2049},(_,n)=>{
    const bytes=Buffer.from(`shared-revision-${n}`);return {namespace:'stream-revisions',key:sha256(bytes),bytes};
  });
  for(let n=0;n<records.length;n+=64)await storage.publishMany('stream-revisions',records.slice(n,n+64));
  await storage.trackSessionRecords(second,records);
  const final=(raw_ref:string)=>({schema:'paios.session.final.v1' as const,raw_ref,object_hash:sha256(''),bytes:0,
    records:records.map(record=>({...record,bytes:record.bytes.toString('base64')})),objects:[],ended_by:'fixture'});
  await storage.publishFinal(final(first));await storage.publishFinal(final(second));
  const staged=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const sessions=(storage as unknown as {sessions:{unregisteredReadOwners:(ref:string,records:{namespace:string;key:string}[])=>Promise<{namespace:string;key:string}[]>}}).sessions;
  const unregistered=sessions.unregisteredReadOwners.bind(sessions);
  t.mock.method(sessions,'unregisteredReadOwners',async(ref:string,refs:{namespace:string;key:string}[])=>{
    const pending=await unregistered(ref,refs);staged.resolve();await resume.promise;return pending;
  });
  const reading=storage.withSessionRead(second,async()=>{for(const record of records)await storage.read(record.namespace,record.key);});
  await staged.promise;
  try{const db=new DatabaseSync(join(root,'session-records.sqlite'),{readOnly:true});
    try{assert.equal(Number(db.prepare('SELECT count(*) AS n FROM read_owners WHERE namespace=? AND key=? AND session=?')
      .get('stream-revisions',records[0]!.key,second.slice(3))!.n),0,'the read reused the producer edge');}
    finally{db.close();}
    assert.equal(await storage.lastSessionRead(second),0,'the read clock is not committed yet');
    await storage.withOriginalWrite(()=>storage.completeFinal(second));
  }finally{resume.resolve();}
  await reading;
  const at=await storage.lastSessionRead(second);assert.ok(at>0);
  assert.equal(await storage.lastSessionRead(records[0]!),at,'fold cleanup must keep the second reader associated with a shared route');
  await storage.close();
  const reopened=new PosixStorage(root,{layout:'records'});
  try{assert.equal(await reopened.lastSessionRead(records[0]!),at);}
  finally{await reopened.close();}
});

test('a failed owner lookup releases the read lease without advancing its clock',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-read-owner-lookup-'));
  const storage=new PosixStorage(root,{layout:'records'}),ref=`l5:${sha256('failed-owner-lookup')}`,bytes=Buffer.from('readable original'),key=sha256(bytes);
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  await storage.publish('objects',key,bytes);
  const sessions=(storage as unknown as {sessions:{unregisteredReadOwners:()=>Promise<never>}}).sessions;
  t.mock.method(sessions,'unregisteredReadOwners',async()=>{throw new Error('synthetic owner lookup failure');});
  await assert.rejects(storage.withSessionRead(ref,()=>storage.read('objects',key)),/synthetic owner lookup failure/);
  assert.ok(!storage.activeReadRefs().includes(ref));assert.equal(await storage.lastSessionRead(ref),0);
  assert.deepEqual(Buffer.from(await storage.readHot('objects',key)),bytes);
});

test('owner deletion during the unlocked owner lookup revokes the read before its clock',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'l5-read-owner-delete-'));
  const storage=new PosixStorage(root,{layout:'records'}),ref=`l5:${sha256('owner-delete-lookup')}`,bytes=Buffer.from('source'),key=sha256(bytes);
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  await storage.publish('objects',key,bytes);
  const sessions=(storage as unknown as {sessions:{unregisteredReadOwners:(ref:string,records:{namespace:string;key:string}[])=>Promise<{namespace:string;key:string}[]>}}).sessions;
  const lookup=sessions.unregisteredReadOwners.bind(sessions),entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  t.mock.method(sessions,'unregisteredReadOwners',async(ref:string,records:{namespace:string;key:string}[])=>{
    const result=await lookup(ref,records);entered.resolve();await resume.promise;return result;
  });
  const reading=storage.withSessionRead(ref,()=>storage.read('objects',key)),rejected=assert.rejects(reading,/RAW_DELETED/);
  await entered.promise;
  try{await storage.withOriginalWrite(async()=>{storage.revokeSessionReads(ref);await storage.removeSessions([ref]);});}
  finally{resume.resolve();}
  await rejected;assert.equal(await storage.lastSessionRead(ref),0);assert.ok(!storage.activeReadRefs().includes(ref));
});

test('a 6000-record read finishes within three durable registration windows',async t=>{
  const blocked=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const {storage,ref,read}=await fixture(t,6000,storage=>{
    const sessions=(storage as unknown as {sessions:{registerReadOwners:(ref:string,records:{namespace:string;key:string}[])=>Promise<void>}}).sessions;
    const register=sessions.registerReadOwners.bind(sessions);let windows=0;
    t.mock.method(sessions,'registerReadOwners',async(ref:string,records:{namespace:string;key:string}[])=>{if(++windows===4){blocked.resolve();await release.promise;}return register(ref,records);});
  });
  let completed=false;
  try{completed=await Promise.race([read.then(()=>true),blocked.promise.then(()=>false)]);}
  finally{release.resolve();await read;}
  assert.equal(completed,true,'a long read must not wait through a fourth registration commit');
  const db=new DatabaseSync(join(storage.root,'session-records.sqlite'),{readOnly:true});
  try{assert.equal(Number(db.prepare('SELECT count(*) AS n FROM read_owners WHERE session=?').get(ref.slice(3))!.n),6000);}
  finally{db.close();}
  assert.ok(await storage.lastSessionRead(ref)>0);
});

test('a long successful read lets capture publish before all ownership is registered',async t=>{
  const {storage,records,ref,read}=await fixture(t);let readDone=false,doneWhenCaptureStarted:boolean|undefined;
  void read.then(()=>{readDone=true;},()=>{readDone=true;});
  const payload=Buffer.from('capture-payload'),capturedAt='2026-10-01T00:00:00.000Z';
  const metadata=Buffer.from(canonical({schema:'paios.raw-ingress.v1',object_hash:sha256(payload),bytes:payload.length,
    record:{kind:'original',raw:{schema_version:EVENT_SCHEMA,event_id:'capture',device_id:'glasses',device_type:'glasses',captured_at:capturedAt,
      source:{channel:'livekit'},media_type:'file',mime:'application/octet-stream',representation:'received_decoded_sample'},
      trusted:{principal_id:'owner',device_id:'glasses',device_type:'glasses',consent_ref:'consent',channel:'livekit',submission:'observation'},received_at:capturedAt}}));
  await new Promise<void>((resolve,reject)=>setImmediate(()=>{
    storage.publishIngress(sha256(metadata),metadata,sha256(payload),payload,async()=>{doneWhenCaptureStarted=readDone;})
      .then(resolve,reject);
  }));
  assert.equal(doneWhenCaptureStarted,false,'capture must not wait for the whole read-owner registration');
  assert.equal(await read,'read-complete');
  const at=await storage.lastSessionRead(ref);assert.ok(at>0);
  for(const record of [records[0]!,records.at(-1)!])assert.equal(await storage.lastSessionRead({namespace:'objects',key:record.key}),at);
});

test('owner deletion between registration batches revokes the read without recreating its clock',async t=>{
  const {storage,ref,read}=await fixture(t);let staged=0;
  const outcome=read.then(()=>({error:null}),error=>({error}));
  await new Promise<void>((resolve,reject)=>setImmediate(()=>{
    storage.withOriginalWrite(async()=>{
      const db=new DatabaseSync(join(storage.root,'session-records.sqlite'));
      try{staged=Number(db.prepare('SELECT count(*) AS n FROM read_owners WHERE session=?').get(ref.slice(3))!.n);}
      finally{db.close();}
      storage.revokeSessionReads(ref);await storage.removeSessions([ref]);
    }).then(resolve,reject);
  }));
  const result=await outcome;assert.ok(staged>0,'fixture must delete after a registration batch');
  assert.match(String(result.error),/RAW_DELETED/);assert.equal(await storage.lastSessionRead(ref),0);
  const db=new DatabaseSync(join(storage.root,'session-records.sqlite'));
  try{assert.equal(Number(db.prepare('SELECT count(*) AS n FROM read_owners WHERE session=?').get(ref.slice(3))!.n),0);}
  finally{db.close();}
});

test('a later registration failure releases the lease without advancing the durable read clock',async t=>{
  const {storage,records,ref,read}=await fixture(t),outcome=read.then(()=>({error:null}),error=>({error}));
  await new Promise<void>((resolve,reject)=>setImmediate(()=>{
    storage.withOriginalWrite(async()=>{
      const db=new DatabaseSync(join(storage.root,'session-records.sqlite'));
      try{db.exec(`CREATE TRIGGER fail_later_read_owner BEFORE INSERT ON read_owners
        WHEN NEW.key='${records.at(-1)!.key}' BEGIN SELECT RAISE(ABORT,'synthetic registration failure'); END`);}
      finally{db.close();}
    }).then(resolve,reject);
  }));
  assert.match(String((await outcome).error),/synthetic registration failure/);
  assert.equal(await storage.lastSessionRead(ref),0);assert.ok(!storage.activeReadRefs().includes(ref));
  const reopened=new PosixStorage(storage.root,{layout:'records'});
  try{assert.equal(await reopened.lastSessionRead(ref),0);
    assert.deepEqual(Buffer.from(await reopened.readHot('objects',records.at(-1)!.key)),records.at(-1)!.bytes);}
  finally{await reopened.close();}
});
