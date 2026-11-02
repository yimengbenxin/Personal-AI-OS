import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {PosixStorage} from '../src/storage.ts';

test('expired maintenance ticks retain at most one cancelled FIFO request',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-input-cancel-'));
  const storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1,onAlert:()=>{}});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const writer=storage.withOriginalWrite(async()=>{entered.resolve();await release.promise;});await entered.promise;
  let queued=0,ran=0;const fence=storage.withOriginalWrite.bind(storage);
  t.mock.method(storage,'withOriginalWrite',async <T,>(work:()=>Promise<T>)=>{queued++;return fence(work);});
  try{
    for(let tick=0;tick<5;tick++){
      const deadline=performance.now()+35,gate=Object.assign(()=>{if(performance.now()>=deadline)throw new Error('fixture deadline');},{deadline});
      await assert.rejects(storage.withTierGate(gate,()=>storage.withTierOriginalWrite(async()=>{ran++;})),/fixture deadline/);
    }
    assert.equal(queued,1,'later ticks wait for the cancelled request instead of appending more');
  }finally{release.resolve();await writer;}
  await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(ran,0,'expired work never mutates after the writer releases');
  const deadline=performance.now()+500,gate=Object.assign(()=>{if(performance.now()>=deadline)throw new Error('fixture deadline');},{deadline});
  await storage.withTierGate(gate,()=>storage.withTierOriginalWrite(async()=>{ran++;}));assert.equal(ran,1);
});

test('concurrent ticks do not overwrite the single FIFO request slot',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-input-concurrent-fence-'));
  const storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1,onAlert:()=>{}});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const writer=storage.withOriginalWrite(async()=>{entered.resolve();await release.promise;});await entered.promise;
  let active=0,peak=0;const fence=storage.withOriginalWrite.bind(storage);
  t.mock.method(storage,'withOriginalWrite',async <T,>(work:()=>Promise<T>)=>{
    active++;peak=Math.max(peak,active);try{return await fence(work);}finally{active--;}
  });
  const oldDeadline=performance.now()+35,oldGate=Object.assign(()=>{if(performance.now()>=oldDeadline)throw new Error('fixture deadline');},{deadline:oldDeadline});
  await assert.rejects(storage.withTierGate(oldGate,()=>storage.withTierOriginalWrite(async()=>{})),/fixture deadline/);
  const deadline=performance.now()+2000,gate=Object.assign(()=>{if(performance.now()>=deadline)throw new Error('fixture deadline');},{deadline});
  const waiting=Array.from({length:5},()=>storage.withTierGate(gate,()=>storage.withTierOriginalWrite(async()=>{
    await new Promise(resolve=>setTimeout(resolve,30));
  })));
  release.resolve();await writer;await Promise.all(waiting);
  assert.equal(peak,1,'concurrent maintenance must serialize its one FIFO request slot');
});
