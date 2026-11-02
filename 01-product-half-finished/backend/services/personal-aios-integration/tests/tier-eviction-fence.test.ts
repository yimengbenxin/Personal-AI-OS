import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {RawArchive} from '../src/archive.ts';
import {PosixStorage} from '../src/storage.ts';
import {sha256} from '../src/contracts.ts';
import {webdav} from './stream-materialized-fixture.ts';

for(const layout of ['files','records'] as const)test(`cold eviction reads the hot original outside the capture fence (${layout})`,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-eviction-fence-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout}),archive=new RawArchive(storage,65536),bytes=Buffer.alloc(19200,7),key=sha256(bytes);
  archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  await storage.publish('objects',key,bytes);await storage.moveCold([{namespace:'objects',key,bytes}]);
  const old=new Date(Date.now()-49*3600000);
  if(layout==='files')await fs.utimes(join(storage.root,'objects',key),old,old);
  else{const db=new DatabaseSync(join(storage.root,'session-records.sqlite'));db.prepare('UPDATE l5_blobs SET modified=?').run(old.getTime());db.close();}
  const fence=storage.withOriginalWrite.bind(storage),read=storage.readHotMany.bind(storage);let locked=false;
  t.mock.method(storage,'withOriginalWrite',async <T,>(work:()=>Promise<T>)=>fence(async()=>{locked=true;try{return await work();}finally{locked=false;}}));
  t.mock.method(storage,'readHotMany',async(records:Parameters<PosixStorage['readHotMany']>[0])=>{assert.equal(locked,false,'hot original read held the capture fence');return read(records);});
  await archive.maintenance(1,Date.now());
  await assert.rejects(storage.readHot('objects',key),{code:'ENOENT'});
  assert.deepEqual(await storage.read('objects',key),bytes);
});

for(const layout of ['files','records'] as const)test(`a hot original changed after pre-read is not evicted (${layout})`,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-eviction-race-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout}),archive=new RawArchive(storage,65536),bytes=Buffer.alloc(19200,8),key=sha256(bytes);
  archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  await storage.publish('objects',key,bytes);await storage.moveCold([{namespace:'objects',key,bytes}]);
  const old=Date.now()-49*3600000;
  const setTime=async(time:number)=>{if(layout==='files')await fs.utimes(join(storage.root,'objects',key),new Date(time),new Date(time));
    else{const db=new DatabaseSync(join(storage.root,'session-records.sqlite'));db.prepare('UPDATE l5_blobs SET modified=?').run(time);db.close();}};
  await setTime(old);
  let armed=false,changed=false;const read=storage.readHotMany.bind(storage),fence=storage.withOriginalWrite.bind(storage);
  t.mock.method(storage,'readHotMany',async(records:Parameters<PosixStorage['readHotMany']>[0])=>{const result=await read(records);if(records.some(r=>r.namespace==='objects'&&r.key===key))armed=true;return result;});
  t.mock.method(storage,'withOriginalWrite',async <T,>(work:()=>Promise<T>)=>{if(armed&&!changed){armed=false;changed=true;await setTime(Date.now());}return fence(work);});
  await archive.maintenance(1,Date.now());
  assert.equal(changed,true);
  assert.deepEqual(await storage.readHot('objects',key),bytes);
});

test('a call starting while eviction waits for the write fence leaves the original hot',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-busy-fence-')),dav=await webdav(t,root),bytes=Buffer.alloc(19200,9),key=sha256(bytes);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'}),archive=new RawArchive(storage,65536);
  archive.setAlert(async()=>{});archive.setSessionFolding(false);t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  await storage.publish('objects',key,bytes);await storage.moveCold([{namespace:'objects',key,bytes}]);
  let busy=false,armed=false,startedCall=false;const read=storage.readHotMany.bind(storage),fence=storage.withOriginalWrite.bind(storage);
  t.mock.method(storage,'readHotMany',async(records:Parameters<PosixStorage['readHotMany']>[0])=>{const values=await read(records);if(records.some(r=>r.namespace==='objects'&&r.key===key))armed=true;return values;});
  t.mock.method(storage,'withOriginalWrite',async <T,>(work:()=>Promise<T>)=>fence(async()=>{if(armed&&!startedCall){armed=false;startedCall=true;busy=true;}return work();}));
  await archive.maintenance(1,Date.now()+49*3600000,{busy:()=>busy});assert.equal(busy,true);
  assert.deepEqual(await storage.readHot('objects',key),bytes);
  busy=false;await archive.maintenance(1,Date.now()+49*3600000,{busy:()=>busy});
  await assert.rejects(storage.readHot('objects',key),{code:'ENOENT'});
  assert.deepEqual(await storage.read('objects',key),bytes);
});
