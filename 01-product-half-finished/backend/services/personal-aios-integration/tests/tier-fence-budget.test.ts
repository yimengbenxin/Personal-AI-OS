import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RawArchive} from '../src/archive.ts';
import {PosixStorage} from '../src/storage.ts';
import {sha256} from '../src/contracts.ts';
import {webdav} from './stream-materialized-fixture.ts';

for(const phase of ['upload','eviction'] as const)test(`${phase} recheck does not wait past its deadline for a capture writer`,{timeout:10000},async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-fence-budget-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{layout:'records',cold:dav.config,min_free_bytes:1,min_free_inodes:1});
  const archive=new RawArchive(storage,1024*1024);archive.setSessionFolding(false);archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('bounded capture fence'),key=sha256(bytes);await storage.publish('objects',key,bytes);
  if(phase==='eviction')await storage.moveCold([{namespace:'objects',key,bytes}]);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let writing:Promise<void>|undefined,held=false;
  const read=storage.readHotMany.bind(storage);
  t.mock.method(storage,'readHotMany',async(...args:Parameters<PosixStorage['readHotMany']>)=>{
    const result=await read(...args);
    if(!held&&args[0].some(record=>record.namespace==='objects'&&record.key===key)){
      held=true;writing=storage.withOriginalWrite(async()=>{entered.resolve();await release.promise;});await entered.promise;
    }
    return result;
  });
  const now=Date.now()+49*3600000,tick=archive.maintenance(1,now,{budget_ms:1500});
  try{
    await Promise.race([entered.promise,new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('fixture did not reach the fence')),3000))]);
    const stopped=await Promise.race([tick.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),2500))]);
    assert.equal(stopped,true,'maintenance returns while the capture writer still holds the fence');
    assert.equal(await storage.cold!.contains('objects',key),phase==='eviction');
    assert.deepEqual(await storage.readHot('objects',key),bytes);
  }finally{release.resolve();await writing;await tick;}
  for(let count=0;count<3;count++)await archive.maintenance(1,now,{budget_ms:5000});
  assert.deepEqual(await storage.cold!.read('objects',key),bytes);
  await assert.rejects(storage.readHot('objects',key),{code:'ENOENT'});
});
