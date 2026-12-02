import {waitForCondition as until} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {RawArchive} from '../src/archive.ts';
import {PosixStorage} from '../src/storage.ts';
import {sha256} from '../src/contracts.ts';
import {webdav} from './stream-materialized-fixture.ts';

test('unchanged over-limit originals are not rechecked on an unrelated read',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-oversized-wake-')),dav=await webdav(t,root),hot=join(root,'hot');
  const storage=new PosixStorage(hot,{cold:dav.config,layout:'records'}),archive=new RawArchive(storage,1024*1024);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const bytes=Buffer.alloc(64*1024*1024+1,11),key=sha256(bytes),now=Date.now()+49*3600000;
  await storage.publish('objects',key,bytes);
  await until(async()=>{await archive.maintenance(1,now,{budget_ms:10000});return archive.packingSnapshot().tiering.backlog.oversized_records===1;});
  assert.equal(archive.packingSnapshot().tiering.backlog.oversized_records,1);
  assert.equal(await storage.hotSize('objects',key),bytes.length);assert.equal(await storage.cold!.contains('objects',key),false);
  let selected=0;const page=storage.tierWorkPage.bind(storage);
  t.mock.method(storage,'tierWorkPage',async(...args:Parameters<PosixStorage['tierWorkPage']>)=>{
    const result=await page(...args);selected+=result.entries.filter(item=>item.namespace==='objects'&&item.key===key).length;return result;
  });
  await storage.withSessionRead(`l5:${sha256('other session')}`,async()=>{});
  await archive.maintenance(1,now+1000,{budget_ms:10000});
  assert.equal(selected,0,'unrelated reads cannot change the size of an immutable original');
  await storage.publish('objects',key,bytes);
  assert.ok((await storage.tierWorkPage('objects','records',64,now+2000)).entries.some(item=>item.key===key),'a real source touch requeues it');
});
