import test from 'node:test';
import {TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {PosixStorage} from '../src/storage.ts';
import {canonical,sha256} from '../src/contracts.ts';

for(const source of ['legacy file','interrupted intent'] as const)test(`${source} stops waiting for the original write fence at the tick deadline`,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-input-lock-')),directory=join(root,'raw-ingress');
  const bytes=Buffer.from(canonical({schema:'paios.raw-ingress.v1',object_hash:sha256('body'),bytes:4,
    record:{kind:'original',raw:{event_id:'pending'},trusted:{principal_id:'owner'},received_at:'2026-10-01T00:00:00.000Z'}}));
  const key=sha256(bytes);await fs.mkdir(directory,{recursive:true});
  const storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1,onAlert:()=>{}});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  if(source==='legacy file')await fs.writeFile(join(directory,key),bytes);
  else{
    const link=fs.link.bind(fs),mock=t.mock.method(fs,'link',async(sourcePath:Parameters<typeof fs.link>[0],target:Parameters<typeof fs.link>[1])=>{
      if(String(target).endsWith(`/raw-ingress/${key}`))throw new Error('fixture link failure');return link(sourcePath,target);
    });
    await assert.rejects(storage.publish('raw-ingress',key,bytes),/fixture link failure/);mock.mock.restore();
  }
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const writing=storage.withOriginalWrite(async()=>{entered.resolve();await release.promise;});await entered.promise;
  const queued=Promise.withResolvers<void>(),write=storage.withOriginalWrite.bind(storage);
  t.mock.method(storage,'withOriginalWrite',<T>(work:()=>Promise<T>)=>{const result=write(work) as Promise<T>;queued.resolve();return result;});
  const observed=Promise.withResolvers<void>();
  if(source==='legacy file'){
    const disk=storage as any,read=disk.readHotFile.bind(storage);
    t.mock.method(disk,'readHotFile',async(namespace:string,name:string)=>{
      const value=await read(namespace,name);if(namespace==='raw-ingress'&&name===key)observed.resolve();return value;
    });
  }else{
    const lstat=fs.lstat.bind(fs);
    t.mock.method(fs,'lstat',async(...args:Parameters<typeof fs.lstat>)=>{
      try{return await lstat(...args);}catch(error){
        if(String(args[0]).endsWith(`/raw-ingress/${key}`)&&(error as NodeJS.ErrnoException).code==='ENOENT')observed.resolve();throw error;
      }
    });
  }
  let deadline=Infinity;
  const gate=Object.assign(()=>{if(performance.now()>=deadline)throw new Error('fixture deadline');},{deadline});
  const tick=storage.withTierGate(gate,()=>storage.advanceTierIngress(64)).then(()=>null,error=>error.message as string);
  let timed:unknown;
  try{await Promise.race([Promise.all([observed.promise,queued.promise]),tick.then(result=>{throw new Error(`input stopped before queuing: ${result}`);})]);
    deadline=performance.now();gate.deadline=deadline;timed=await Promise.race([tick,new Promise(resolve=>setTimeout(()=>resolve('still waiting'),TEST_HANG_TIMEOUT_MS).unref())]);}
  finally{release.resolve();await writing;await tick;}
  assert.equal(timed,'fixture deadline','maintenance must return while the original writer is still active');
  assert.equal(await storage.tierPendingInput('key',key),source==='interrupted intent',
    'no expired callback may later index or retire the input');
  while(!await storage.advanceTierIngress(64)){}
  assert.equal(await storage.tierPendingInput('key',key),source==='legacy file');
});

test('input indexing gets a FIFO turn while capture writes keep the fence continuously occupied',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-input-fair-')),directory=join(root,'raw-ingress');
  const bytes=Buffer.from(canonical({schema:'paios.raw-ingress.v1',object_hash:sha256('body'),bytes:4,
    record:{kind:'original',raw:{event_id:'pending'},trusted:{principal_id:'owner'},received_at:'2026-10-01T00:00:00.000Z'}}));
  const key=sha256(bytes);await fs.mkdir(directory,{recursive:true});await fs.writeFile(join(directory,key),bytes);
  const storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1,onAlert:()=>{}});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  await storage.tierPendingInput('key',key);
  let keep=true,rounds=0,tail:Promise<void>;const entered=Promise.withResolvers<void>();
  const writer=async()=>{rounds++;if(keep)tail=storage.withOriginalWrite(writer);entered.resolve();await new Promise(resolve=>setTimeout(resolve,10));};
  tail=storage.withOriginalWrite(writer);await entered.promise;
  const deadline=performance.now()+400,gate=Object.assign(()=>{if(performance.now()>=deadline)throw new Error('fixture deadline');},{deadline});
  let done=false,error:unknown;
  try{done=await storage.withTierGate(gate,()=>storage.advanceTierIngress(64));}catch(cause){error=cause;}
  finally{keep=false;await tail!;}
  assert.equal(error,undefined,'a continuously occupied producer queue must not starve maintenance');
  assert.equal(done,true);assert.ok(rounds>2);
  assert.equal(await storage.tierPendingInput('key',key),true);
});
