import {waitForCondition as until} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {sha256} from '../src/contracts.ts';
import {webdav} from './stream-materialized-fixture.ts';

test('a cold-copied legacy final file is verified and evicted after restart',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-final-file-restart-')),dav=await webdav(t,root),hot=join(root,'hot');
  let storage=new PosixStorage(hot,{layout:'files',cold:dav.config,min_free_bytes:1,min_free_inodes:1});
  let archive=new RawArchive(storage,1024*1024);archive.setSessionFolding(false);archive.setAlert(async()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const key=sha256('legacy-session'),bytes=Buffer.from(JSON.stringify({schema:'paios.session.final.v1',raw_ref:`l5:${key}`,
    object_hash:sha256('original'),bytes:8,records:[],objects:[],ended_by:'fixture'}));
  await storage.publish('session-finals',key,bytes);await storage.moveCold([{namespace:'session-finals',key,bytes}]);
  await archive.close();await storage.close();
  storage=new PosixStorage(hot,{layout:'files',cold:dav.config,min_free_bytes:1,min_free_inodes:1});
  archive=new RawArchive(storage,1024*1024);archive.setSessionFolding(false);archive.setAlert(async()=>{});
  await until(async()=>{await archive.maintenance(1,Date.now()+49*3600000);return !(await storage.listHot('session-finals')).includes(key);});
  await assert.rejects(storage.hotSize('session-finals',key),{code:'ENOENT'});
  assert.deepEqual(await storage.cold!.read('session-finals',key),bytes);
});

for(const layout of ['files','records'] as const)test(`${layout} tiering defers a too-short upload budget and resumes`,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-short-budget-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{layout,cold:dav.config,min_free_bytes:1,min_free_inodes:1});
  const archive=new RawArchive(storage,1024*1024);archive.setSessionFolding(false);archive.setAlert(async()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('budgeted original'),key=sha256(bytes);await storage.publish('objects',key,bytes);
  const first=await archive.moveCold(1,Date.now(),{budget_ms:500,max_upload_kbps:2000});
  assert.deepEqual(first,{segments:0,hot_bytes:0,cold_bytes:0});
  assert.deepEqual(Buffer.from(await storage.readHot('objects',key)),bytes);
  assert.equal(await storage.cold!.contains('objects',key),false);
  await until(async()=>{await archive.moveCold(1,Date.now(),{max_upload_kbps:2000});return storage.cold!.contains('objects',key);});
  assert.equal(await storage.cold!.contains('objects',key),true);
  assert.deepEqual(Buffer.from(await storage.read('objects',key)),bytes);
});

for(const layout of ['files','records'] as const)test(`${layout} tier pages survive verified upload, partial tick and restart`,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'cursor-integration-')),dav=await webdav(t,root),hot=join(root,'hot');
  let storage!:PosixStorage,archive!:RawArchive;
  const open=()=>{storage=new PosixStorage(hot,{layout,cold:dav.config,min_free_bytes:1,min_free_inodes:1});
    archive=new RawArchive(storage,1024*1024);archive.setSessionFolding(false);archive.setAlert(async()=>{});};
  open();t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const names:string[]=[];for(let n=0;n<130;n++){const bytes=Buffer.from(`original ${n}`),key=sha256(bytes);names.push(key);await storage.publish('objects',key,bytes);}
  names.sort();const page=await storage.tierWorkPage('objects',layout,64,Date.now(),2*86400000);assert.equal(page.entries.length,64);
  let busy=false;const move=storage.moveCold.bind(storage);
  const mock=t.mock.method(storage,'moveCold',async(...args:Parameters<PosixStorage['moveCold']>)=>{const receipt=await move(...args);busy=true;return receipt;});
  await until(async()=>{await archive.moveCold(2,Date.now(),{busy:()=>busy});return busy;});mock.mock.restore();
  const verified=await storage.cold!.locations();assert.equal(verified.length,64);
  await archive.close();await storage.close();open();
  const resumed=await storage.tierWorkPage('objects',layout,64,Date.now(),2*86400000);
  assert.deepEqual(resumed.entries,page.entries,'a page interrupted after upload remains durable until acknowledged');
  const fresh=Buffer.from('insert behind cursor'),freshKey=sha256(fresh);
  // The fixture key must fall behind the first committed page for the next-sweep regression.
  let n=0,insert=fresh,key=freshKey;while(key>=names[63]!){insert=Buffer.from(`behind ${++n}`);key=sha256(insert);}
  await storage.publish('objects',key,insert);
  // Realtime starts during a pending page. No acknowledgement may discard the remainder.
  let reads=0;const read=storage.readHotMany.bind(storage);
  const partial=t.mock.method(storage,'readHotMany',async(...args:Parameters<PosixStorage['readHotMany']>)=>{const bytes=await read(...args);reads++;busy=true;return bytes;});
  busy=false;await until(async()=>{await archive.moveCold(2,Date.now(),{busy:()=>busy});return busy;});partial.mock.restore();assert.equal(reads,1);
  const pending=await storage.tierWorkPage('objects',layout,64,Date.now(),2*86400000);
  await archive.close();await storage.close();open();
  assert.deepEqual((await storage.tierWorkPage('objects',layout,64,Date.now(),2*86400000)).entries,pending.entries);
  const offered:string[]=[],nextMove=storage.moveCold.bind(storage);
  t.mock.method(storage,'moveCold',async(...args:Parameters<PosixStorage['moveCold']>)=>{offered.push(...args[0].map(record=>record.key));return nextMove(...args);});
  await until(async()=>{await archive.moveCold(2,Date.now());return (await storage.cold!.locations()).length===131;});
  assert.ok(verified.every(record=>!offered.includes(record.key)),'verified uploads are not repeated after restart');
  assert.ok(await storage.cold!.contains('objects',key),'new key behind cursor is copied on next sweep');
  for(const name of names)assert.ok(await storage.cold!.contains('objects',name));
  assert.equal((await storage.cold!.locations()).length,131);
});
test('file publication intent survives acknowledgement before its name exists',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'cursor-intent-')),storage=new PosixStorage(root,{min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('publication after scan'),key=sha256(bytes),link=fs.link.bind(fs);let checked=false;
  t.mock.method(fs,'link',async(source:Parameters<typeof fs.link>[0],target:Parameters<typeof fs.link>[1])=>{
    if(String(target).endsWith(`/objects/${key}`)){
      const page=await storage.tierWorkPage('objects','files',64,Date.now()+1000);assert.deepEqual(page.entries.map(e=>e.key),[key]);
      await assert.rejects(storage.readHot('objects',key),{code:'ENOENT'});
      await storage.commitTierWorkPage(page,page.entries.map(item=>({item,readyAt:0,kind:'wake'})));checked=true;
    }
    return link(source,target);
  });
  await storage.publish('objects',key,bytes);assert.ok(checked);
  assert.deepEqual((await storage.tierWorkPage('objects','files',64,Date.now()+1000)).entries.map(e=>e.key),[key]);
});
test('completed legacy file discovery stays complete across restart while new publications remain visible',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'cursor-complete-'));let storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const legacy=Buffer.from('uncatalogued legacy'),oldKey=sha256(legacy);
  await fs.mkdir(join(root,'objects'),{recursive:true});await fs.writeFile(join(root,'objects',oldKey),legacy);
  const first=await storage.tierWorkPage('objects','files',64,Date.now()+1000);assert.deepEqual(first.entries.map(r=>r.key),[oldKey]);
  assert.equal(storage.tierDiscoveryComplete('objects'),true);await storage.commitTierWorkPage(first,first.entries.map(item=>({item,readyAt:null})));
  await storage.close();storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  const objects=await fs.realpath(join(root,'objects')),open=fs.opendir.bind(fs);t.mock.method(fs,'opendir',async(...args:Parameters<typeof fs.opendir>)=>{
    assert.notEqual(String(args[0]),objects,'completed directory must not be recounted after restart');
    return open(...args);
  });
  const bytes=Buffer.from('later publication'),key=sha256(bytes);await storage.publish('objects',key,bytes);
  const seen=new Set<string>();for(let i=0;i<4;i++){const page=await storage.tierWorkPage('objects','files',64,Date.now()+1000);
    for(const entry of page.entries)seen.add(entry.key);await storage.commitTierWorkPage(page,page.entries.map(item=>({item,readyAt:null})));}
  assert.deepEqual(seen,new Set([key]));assert.equal(storage.tierDiscoveryComplete('objects'),true);
});
test('legacy bootstrap and authoritative session finals preserve originals and retained formats',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'cursor-legacy-final-')),dav=await webdav(t,root),hot=join(root,'hot');
  let storage=new PosixStorage(hot,{cold:dav.config,layout:'records',min_free_bytes:1,min_free_inodes:1});
  const legacy=Buffer.from('pre-catalog original'),key=sha256(legacy);
  await fs.mkdir(join(hot,'objects'),{recursive:true});await fs.writeFile(join(hot,'objects',key),legacy);
  const retained=Buffer.from('retained original'),retainedKey=sha256(retained);await storage.publish('objects',retainedKey,retained);
  const rawRef=`l5:${sha256('final session')}`;
  await storage.publishFinal({schema:'paios.session.final.v1',raw_ref:rawRef,object_hash:key,bytes:legacy.length,records:[],objects:[],
    retained_objects:[{key:retainedKey,format:'jpeg'}],ended_by:'fixture'});
  await storage.close();storage=new PosixStorage(hot,{cold:dav.config,layout:'records',min_free_bytes:1,min_free_inodes:1});
  const archive=new RawArchive(storage,1024*1024);archive.setSessionFolding(false);archive.setAlert(async()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const offered:Parameters<PosixStorage['moveCold']>[0]=[],move=storage.moveCold.bind(storage);
  t.mock.method(storage,'moveCold',async(...args:Parameters<PosixStorage['moveCold']>)=>{offered.push(...args[0]);return move(...args);});
  await until(async()=>{await archive.moveCold(2,Date.now());return await storage.cold!.contains('objects',key)&&await storage.cold!.contains('objects',retainedKey)&&await storage.cold!.contains('session-finals',rawRef.slice(3));});
  for(const name of [key,retainedKey])assert.ok(await storage.cold!.contains('objects',name));
  assert.ok(await storage.cold!.contains('session-finals',rawRef.slice(3)));
  assert.equal(offered.find(record=>record.namespace==='objects'&&record.key===retainedKey)?.format,'jpeg');
  assert.deepEqual(await storage.read('objects',key),legacy);
});
test('a page spanning packs replays after restart without uploading its verified prefix',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'cursor-pack-page-')),dav=await webdav(t,root),hot=join(root,'hot');
  let storage=new PosixStorage(hot,{layout:'records',cold:dav.config,min_free_bytes:1,min_free_inodes:1}),archive=new RawArchive(storage,1024*1024);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  for(let n=1;n<=3;n++){const bytes=Buffer.alloc(1280*1024,n);await storage.publish('objects',sha256(bytes),bytes);}
  const page=await storage.tierWorkPage('objects','records',64,Date.now(),2*86400000);let busy=false;const move=storage.moveCold.bind(storage);
  const first=t.mock.method(storage,'moveCold',async(...args:Parameters<PosixStorage['moveCold']>)=>{const receipt=await move(...args);busy=true;return receipt;});
  await until(async()=>{await archive.moveCold(2,Date.now(),{busy:()=>busy});return busy;});first.mock.restore();
  const verified=await storage.cold!.locations();assert.equal(verified.length,1);
  await archive.close();await storage.close();
  storage=new PosixStorage(hot,{layout:'records',cold:dav.config,min_free_bytes:1,min_free_inodes:1});archive=new RawArchive(storage,1024*1024);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});
  assert.deepEqual((await storage.tierWorkPage('objects','records',64,Date.now(),2*86400000)).entries,page.entries,'whole unfinished page remains pending');
  const offered:string[]=[],resume=storage.moveCold.bind(storage);
  t.mock.method(storage,'moveCold',async(...args:Parameters<PosixStorage['moveCold']>)=>{offered.push(...args[0].map(r=>r.key));return resume(...args);});
  await until(async()=>{await archive.moveCold(2,Date.now());return (await storage.cold!.locations()).length===3;});
  assert.equal((await storage.cold!.locations()).length,3);assert.equal(offered.length,2);
  assert.ok(!offered.includes(verified[0]!.key),'verified prefix is resolved from cold authority, never uploaded again');
});

for(const layout of ['files','records'] as const)test(`${layout} restart resumes the pending namespace without recounting completed finals`,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-scope-restart-')),dav=await webdav(t,root),hot=join(root,'hot');
  let storage!:PosixStorage,archive!:RawArchive,busy=false,finalRows=0,reached=false,stop=true;
  const open=()=>{
    storage=new PosixStorage(hot,{layout,cold:dav.config,min_free_bytes:1,min_free_inodes:1});
    archive=new RawArchive(storage,1024*1024);archive.setSessionFolding(false);archive.setAlert(async()=>{});
    const contains=storage.cold!.contains.bind(storage.cold),page=storage.tierWorkPage.bind(storage);
    t.mock.method(storage.cold!,'contains',async(namespace:string,key:string)=>namespace==='session-finals'||contains(namespace,key));
    t.mock.method(storage,'tierWorkPage',async(...args:Parameters<PosixStorage['tierWorkPage']>)=>{
      const [namespace,source]=args,result=await page(...args);
      if(namespace==='session-finals')finalRows+=result.entries.length;
      if(namespace==='objects'&&source===layout){reached=true;if(stop)busy=true;}
      return result;
    });
  };
  open();t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('pending original'),key=sha256(bytes);await storage.publish('objects',key,bytes);
  for(let n=0;n<130;n++)await storage.publishFinal({schema:'paios.session.final.v1',raw_ref:`l5:${sha256(`completed-${n}`)}`,
    object_hash:key,bytes:bytes.length,records:[],objects:[],ended_by:'fixture'});
  await until(async()=>{await archive.moveCold(2,Date.now(),{busy:()=>busy});return reached;});
  assert.equal(reached,true);assert.equal(finalRows,130);
  await archive.close();await storage.close();busy=false;finalRows=0;reached=false;open();
  await until(async()=>{await archive.moveCold(2,Date.now(),{busy:()=>busy});return reached;});
  assert.equal(reached,true);assert.equal(finalRows,0,'a completed earlier namespace must not be fully recounted after restart');
  let n=0,fresh=Buffer.from('behind cursor'),freshKey=sha256(fresh);
  while(freshKey>=key){fresh=Buffer.from(`behind cursor ${++n}`);freshKey=sha256(fresh);}
  await storage.publish('objects',freshKey,fresh);stop=false;busy=false;
  await until(async()=>{await archive.moveCold(2,Date.now());return storage.cold!.contains('objects',freshKey);});
  assert.equal(await storage.cold!.contains('objects',freshKey),true,'the next complete sweep must discover keys behind the cursor');
});
