import {waitForCondition as until} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {RawArchive} from '../src/archive.ts';
import {PosixStorage} from '../src/storage.ts';
import {canonical,sha256} from '../src/contracts.ts';
import {webdav} from './stream-materialized-fixture.ts';

test('ingress admitted after discovery cannot acknowledge an unprocessed tier page',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-ingress-race-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'records'}),archive=new RawArchive(storage,1024*1024);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('synthetic original'),key=sha256(bytes);await storage.publish('objects',key,bytes);
  const input={schema:'paios.raw-ingress.v1',object_hash:key,bytes:bytes.length,record:{kind:'original',
    raw:{schema_version:'paios.event.v1',event_id:'new-input',device_id:'phone',device_type:'phone',captured_at:new Date().toISOString(),
      source:{channel:'upload'},media_type:'file',mime:'application/octet-stream',representation:'uploaded_original'},
    trusted:{principal_id:'owner',device_id:'phone',device_type:'phone',channel:'upload',consent_ref:'fixture',submission:'observation'},
    received_at:new Date().toISOString()}};
  const encoded=Buffer.from(canonical(input)),inputKey=sha256(encoded);
  let armed=false,admitted=false,busy=false;
  const read=storage.readHotMany.bind(storage),fence=storage.withOriginalWrite.bind(storage);
  t.mock.method(storage,'readHotMany',async(...args:Parameters<PosixStorage['readHotMany']>)=>{
    const result=await read(...args);if(args[0].some(record=>record.namespace==='objects'&&record.key===key))armed=true;return result;
  });
  t.mock.method(storage,'withOriginalWrite',async <T,>(work:()=>Promise<T>)=>{
    if(armed&&!admitted){admitted=true;await storage.publish('raw-ingress',inputKey,encoded);busy=true;}return fence(work);
  });
  await until(async()=>{await archive.maintenance(1,Date.now()+49*3600000,{busy:()=>busy});return admitted;});
  assert.equal(admitted,true);assert.equal(await storage.cold!.contains('objects',key),false);
  const page=await storage.tierWorkPage('objects','records',64,Date.now()+49*3600000,86400000);
  assert.ok(page.entries.some(record=>record.key===key),'unprocessed records must remain on the durable pending page');
  busy=false;
  await archive.maintenance(1,Date.now()+49*3600000,{budget_ms:5000});
  assert.equal(await storage.cold!.contains('objects',key),false,'the new pending input protects the original');
  assert.deepEqual(await storage.read('objects',key),bytes);
  await storage.removeIngress(inputKey);
  await until(async()=>{await archive.maintenance(1,Date.now()+49*3600000);return storage.cold!.contains('objects',key);});
  assert.equal(await storage.cold!.contains('objects',key),true);
  assert.deepEqual(await storage.cold!.read('objects',key),bytes);
});

test('records input release needs one WAL sync and stays removed after restart',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-input-sync-'));
  const storage=new PosixStorage(root,{layout:'records',min_free_bytes:1,min_free_inodes:1,onAlert:()=>{}});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  await storage.prepareCapture();
  const input=Buffer.from(canonical({schema:'paios.raw-ingress.v1',object_hash:sha256('body'),bytes:4,
    record:{kind:'original',raw:{event_id:'record-input'},trusted:{principal_id:'owner'},received_at:'2026-10-01T00:00:00.000Z'}}));
  const key=sha256(input);await storage.publish('raw-ingress',key,input);
  assert.equal(await storage.tierPendingInput('key',key),true);
  const open=fs.open.bind(fs);let walSyncs=0;
  const mock=t.mock.method(fs,'open',async(...args:Parameters<typeof fs.open>)=>{
    const handle=await open(...args);
    if(String(args[0]).endsWith('/session-records.sqlite-wal')){
      const sync=handle.sync.bind(handle);t.mock.method(handle,'sync',async()=>{walSyncs++;return sync();});
    }
    return handle;
  });
  await storage.removeIngress(key);mock.mock.restore();
  assert.equal(walSyncs,1,'an absent files-layout index must not cause another WAL sync');
  await storage.close();
  const reopened=new PosixStorage(root,{layout:'records',min_free_bytes:1,min_free_inodes:1,onAlert:()=>{}});
  try{assert.equal(await reopened.tierPendingInput('key',key),false);assert.deepEqual(await reopened.listHot('raw-ingress'),[]);}
  finally{await reopened.close();}
});
