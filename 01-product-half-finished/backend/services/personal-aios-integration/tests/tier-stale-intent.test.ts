import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {sha256} from '../src/contracts.ts';
import {RawArchive} from '../src/archive.ts';
import {PosixStorage} from '../src/storage.ts';
import {webdav} from './stream-materialized-fixture.ts';
import {waitForCondition} from './native-run-stream-fixture.ts';

// Budgeted maintenance can yield; subsequent ticks keep the same logical time.
async function maintainUntil(archive:RawArchive,now:number,condition:()=>boolean|Promise<boolean>){
  await waitForCondition(async()=>{
    await archive.maintenance(1,now,{budget_ms:5000});
    return condition();
  });
}

for(const concurrentlyRepublished of [false,true])test(`restart reconciles an absent file intent${concurrentlyRepublished?' without losing a concurrent publisher':''}`,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-stale-intent-')),dav=await webdav(t,root),hot=join(root,'hot');
  let storage=new PosixStorage(hot,{cold:dav.config,layout:'files'}),archive:RawArchive|undefined;
  t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive?.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('synthetic publication'),key=sha256(bytes),link=fs.link.bind(fs);
  const failing=t.mock.method(fs,'link',async(source:Parameters<typeof fs.link>[0],target:Parameters<typeof fs.link>[1])=>{
    if(String(target).endsWith(`/objects/${key}`))throw Object.assign(new Error('injected link interruption'),{code:'EIO'});
    return link(source,target);
  });
  await assert.rejects(storage.publish('objects',key,bytes),{code:'EIO'});failing.mock.restore();await storage.close();
  storage=new PosixStorage(hot,{cold:dav.config,layout:'files'});archive=new RawArchive(storage,100000);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let publishing:Promise<Uint8Array>|undefined;
  if(concurrentlyRepublished){t.mock.method(fs,'link',async(source:Parameters<typeof fs.link>[0],target:Parameters<typeof fs.link>[1])=>{
    if(String(target).endsWith(`/objects/${key}`)){entered.resolve();await release.promise;}return link(source,target);});
    publishing=storage.publish('objects',key,bytes);await entered.promise;}
  try{
    await maintainUntil(archive,Date.now(),()=>archive!.packingSnapshot().tiering.backlog.complete!==concurrentlyRepublished);
    if(concurrentlyRepublished){assert.equal(archive.packingSnapshot().tiering.backlog.complete,false);release.resolve();await publishing;
      await maintainUntil(archive,Date.now()+1000,()=>storage.cold!.contains('objects',key));
      assert.deepEqual(await storage.cold!.read('objects',key),bytes);
    }else{
      assert.equal(archive.packingSnapshot().tiering.backlog.complete,true,'a dead process cannot leave a permanent unknown catalog entry');
      assert.deepEqual((await storage.tierWorkPage('objects','files',64,Date.now()+1000)).entries,[]);
    }
  }finally{release.resolve();if(publishing)await publishing;}
});

test('a failed link after making the name visible survives restart and is tiered intact',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-visible-intent-')),dav=await webdav(t,root),hot=join(root,'hot');
  let storage=new PosixStorage(hot,{cold:dav.config,layout:'files'}),archive:RawArchive|undefined;
  t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive?.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('visible after interrupted publication'),key=sha256(bytes),link=fs.link.bind(fs);
  const failing=t.mock.method(fs,'link',async(source:Parameters<typeof fs.link>[0],target:Parameters<typeof fs.link>[1])=>{
    const result=await link(source,target);
    if(String(target).endsWith(`/objects/${key}`))throw Object.assign(new Error('interrupted after link'),{code:'EIO'});
    return result;
  });
  await assert.rejects(storage.publish('objects',key,bytes),{code:'EIO'});failing.mock.restore();await storage.close();
  storage=new PosixStorage(hot,{cold:dav.config,layout:'files'});archive=new RawArchive(storage,100000);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});
  await maintainUntil(archive,Date.now(),async()=>archive!.packingSnapshot().tiering.backlog.complete&&await storage.cold!.contains('objects',key));
  assert.deepEqual(await storage.cold!.read('objects',key),bytes);
  assert.equal(archive.packingSnapshot().tiering.backlog.complete,true);
});

test('a missing file intent beside a records winner is rechecked immediately after restart',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-mixed-intent-')),dav=await webdav(t,root),hot=join(root,'hot');
  let storage=new PosixStorage(hot,{cold:dav.config,layout:'records'}),archive:RawArchive|undefined;
  t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive?.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('a records-layout winner'),key=sha256(bytes),now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  await storage.publish('manifests',key,bytes);await storage.close();
  storage=new PosixStorage(hot,{cold:dav.config,layout:'files'});
  await storage.publishMany('manifests',[{key,bytes}]);
  archive=new RawArchive(storage,100000);archive.setAlert(async()=>{});
  t.mock.timers.tick(1000);
  await maintainUntil(archive,Date.now(),()=>archive!.packingSnapshot().tiering.backlog.complete);
  assert.equal(archive.packingSnapshot().tiering.backlog.complete,true);
  await archive.close();await storage.close();
  storage=new PosixStorage(hot,{cold:dav.config,layout:'files'});archive=new RawArchive(storage,100000);archive.setAlert(async()=>{});
  t.mock.timers.tick(1000);
  await maintainUntil(archive,Date.now(),()=>archive!.packingSnapshot().tiering.backlog.complete);
  assert.equal(archive.packingSnapshot().tiering.backlog.complete,true,'restart must revisit absent files without waiting a day');
  assert.deepEqual(await storage.read('manifests',key),bytes);
});

test('an absent intent is not rechecked for unrelated reads, but a later publication is tiered',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-absent-unrelated-')),dav=await webdav(t,root),hot=join(root,'hot');
  const storage=new PosixStorage(hot,{cold:dav.config,layout:'files'}),archive=new RawArchive(storage,100000);
  archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('failed then republished'),key=sha256(bytes),link=fs.link.bind(fs);
  const fail=t.mock.method(fs,'link',async(source:Parameters<typeof fs.link>[0],target:Parameters<typeof fs.link>[1])=>{
    if(String(target).endsWith(`/objects/${key}`))throw Object.assign(new Error('interrupted'),{code:'EIO'});return link(source,target);
  });
  await assert.rejects(storage.publish('objects',key,bytes),{code:'EIO'});fail.mock.restore();
  await maintainUntil(archive,Date.now(),()=>archive.packingSnapshot().tiering.backlog.complete);
  let checks=0;const refresh=storage.refreshTierFile.bind(storage);
  t.mock.method(storage,'refreshTierFile',async(namespace:string,name:string)=>{if(namespace==='objects'&&name===key)checks++;return refresh(namespace,name);});
  await storage.withSessionRead(`l5:${sha256('unrelated session')}`,async()=>{});
  await maintainUntil(archive,Date.now()+1000,()=>archive.packingSnapshot().tiering.backlog.complete);
  assert.equal(checks,0,'a different session cannot make an absent file appear');
  await storage.publish('objects',key,bytes);
  await maintainUntil(archive,Date.now()+2000,()=>storage.cold!.contains('objects',key));
  assert.deepEqual(await storage.cold!.read('objects',key),bytes);
});
