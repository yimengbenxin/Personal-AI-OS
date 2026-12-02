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

for(const layout of ['files','records'] as const)test(`${layout}: completed work does not recount retained originals`,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-no-recount-')),dav=await webdav(t,root),hot=join(root,'hot');
  let storage=new PosixStorage(hot,{cold:dav.config,layout}),archive=new RawArchive(storage,8*1024*1024);
  const start=()=>{archive.setSessionFolding(false);archive.setAlert(async()=>{});};start();
  t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const records:{key:string;bytes:Buffer}[]=[];
  for(let i=0;i<130;i++){
    const bytes=Buffer.alloc(3400);bytes.write(`synthetic original ${i}`);const key=sha256(bytes);
    await storage.publish('objects',key,bytes);records.push({key,bytes});
  }
  await until(async()=>{await archive.maintenance(1,Date.now(),{budget_ms:30000});return (await Promise.all(records.map(record=>storage.cold!.contains('objects',record.key)))).every(Boolean);});
  for(const record of records)assert.ok(await storage.cold!.contains('objects',record.key));
  let examined:string[]=[];
  const observe=()=>{const page=storage.tierWorkPage.bind(storage);
    t.mock.method(storage,'tierWorkPage',async(...args:Parameters<PosixStorage['tierWorkPage']>)=>{
      const result=await page(...args);if(args[0]==='objects')examined.push(...result.entries.map(entry=>entry.key));return result;
    });};
  observe();await archive.maintenance(1,Date.now(),{budget_ms:30000});
  assert.deepEqual(examined,[],'a completed sweep must not enumerate the unchanged hot originals again');
  await archive.close();await storage.close();
  storage=new PosixStorage(hot,{cold:dav.config,layout});archive=new RawArchive(storage,8*1024*1024);start();observe();examined=[];
  let number=0,bytes:Buffer,key:string;
  const lowest=records.map(record=>record.key).sort()[0]!;
  do{bytes=Buffer.from(`new original behind the prior cursor ${number++}`);key=sha256(bytes);}while(key>=lowest);
  await storage.publish('objects',key,bytes);
  await until(async()=>{await archive.maintenance(1,Date.now(),{budget_ms:30000});return storage.cold!.contains('objects',key);});
  assert.deepEqual(examined,[key],'new keys behind the prior frontier are discovered after restart');
  assert.deepEqual(await storage.cold!.read('objects',key),bytes);
});
