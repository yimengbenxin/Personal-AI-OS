import {TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sha256} from '../src/contracts.ts';
import {RawArchive} from '../src/archive.ts';
import {PosixStorage} from '../src/storage.ts';
import {webdav} from './stream-materialized-fixture.ts';
import {waitForCondition as until} from './native-run-stream-fixture.ts';

test('legacy directory discovery yields between slow entries and resumes the same open iterator',{timeout:2 * TEST_HANG_TIMEOUT_MS},async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-discovery-budget-')),dav=await webdav(t,root),hot=join(root,'hot');
  let directory=join(hot,'objects');await fs.mkdir(directory,{recursive:true});directory=await fs.realpath(directory);
  for(let n=0;n<20;n++){const bytes=Buffer.from(`legacy-object-${n}`);await fs.writeFile(join(directory,sha256(bytes)),bytes);}
  const storage=new PosixStorage(hot,{cold:dav.config,layout:'files'}),archive=new RawArchive(storage,100000);
  archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const initial=await storage.tierWorkPage('objects','files',1,Date.now());
  await storage.commitTierWorkPage(initial,[],{namespace:'objects',layout:'files'});
  const lstat=fs.lstat.bind(fs);let visited=0,clock=0;t.mock.method(performance,'now',()=>clock);
  t.mock.method(fs,'lstat',async(...args:Parameters<typeof fs.lstat>)=>{
    if(String(args[0]).startsWith(`${directory}/`)){visited++;clock+=50;}
    return lstat(...args);
  });
  const started=performance.now(),deadline=started+400,gate=()=>{if(performance.now()>=deadline)throw new Error('test deadline');};
  await assert.rejects(storage.withTierGate(gate,()=>storage.tierWorkPage('objects','files',64,Date.now())),/test deadline/);
  assert.ok(visited>0&&visited<20,`one tick visited ${visited} names`);
  await until(async()=>{
    if(storage.tierDiscoveryComplete('objects'))return true;
    const deadline=performance.now()+400,check=()=>{if(performance.now()>=deadline)throw new Error('test deadline');};
    await storage.withTierGate(check,()=>storage.tierWorkPage('objects','files',64,Date.now())).catch(error=>{
      if(error.message!=='test deadline')throw error;});
    return storage.tierDiscoveryComplete('objects');
  });
  assert.equal(storage.tierDiscoveryComplete('objects'),true,'later ticks continue the iterator');
  assert.deepEqual((await storage.listHot('objects')).length,20);
});

test('a maintenance deadline resumes discovery on the next tick',{timeout:2 * TEST_HANG_TIMEOUT_MS},async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-discovery-tick-')),dav=await webdav(t,root),hot=join(root,'hot');
  let directory=join(hot,'objects');await fs.mkdir(directory,{recursive:true});directory=await fs.realpath(directory);
  for(let n=0;n<20;n++){const bytes=Buffer.from(`tick-legacy-${n}`);await fs.writeFile(join(directory,sha256(bytes)),bytes);}
  const storage=new PosixStorage(hot,{cold:dav.config,layout:'files'}),archive=new RawArchive(storage,100000);
  archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const initial=await storage.tierWorkPage('objects','files',1,Date.now());
  await storage.commitTierWorkPage(initial,[],{namespace:'objects',layout:'files'});
  const lstat=fs.lstat.bind(fs);let visited=0,clock=0;t.mock.method(performance,'now',()=>clock);
  t.mock.method(fs,'lstat',async(...args:Parameters<typeof fs.lstat>)=>{
    if(String(args[0]).startsWith(`${directory}/`)){visited++;clock+=50;}
    return lstat(...args);
  });
  await archive.moveCold(1,Date.now(),{budget_ms:600});
  assert.ok(visited>0&&visited<20,`one tick visited ${visited} names`);
  const first=visited;await archive.moveCold(1,Date.now(),{budget_ms:600});
  assert.ok(visited>first,'the next tick resumes rather than consuming a closed scan');
  await until(async()=>{if(storage.tierDiscoveryComplete('objects'))return true;await archive.moveCold(1,Date.now(),{budget_ms:600});return storage.tierDiscoveryComplete('objects');});
  assert.equal(storage.tierDiscoveryComplete('objects'),true);
  assert.equal((await storage.listHot('objects')).length,20);
});
