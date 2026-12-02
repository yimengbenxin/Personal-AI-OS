import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {L5Layout,TIER_SCOPES} from '../src/l5-layout.ts';
import {PosixStorage} from '../src/storage.ts';
import {sha256} from '../src/contracts.ts';
import {TEST_HANG_TIMEOUT_MS} from './native-run-stream-fixture.ts';

test('batched records keep tier intent durable without a row per projection',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-source-batch-'));
  let db!:DatabaseSync,layout!:L5Layout;
  const open=()=>{db=new DatabaseSync(join(root,'session-records.sqlite'));db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    layout=new L5Layout(root,{database:async()=>db});};
  const close=async()=>{await layout.close();db.close();};open();
  t.after(async()=>{await close();await rm(root,{recursive:true,force:true});});
  const first=Buffer.from('establish record storage');await layout.put('manifests',[{key:sha256(first),bytes:first}]);await layout.durable();
  const changes=db.prepare('SELECT total_changes() AS n');
  const records=Array.from({length:3},(_,n)=>{const bytes=Buffer.from(`batch record ${n}`);return {key:sha256(bytes),bytes};});
  const before=Number(changes.get()!.n);await layout.put('manifests',records);await layout.durable();
  assert.ok(Number(changes.get()!.n)-before<=records.length*2+1,'one batch must add at most one intent row');
  const original=Buffer.from('repeated original'),originalKey=sha256(original);
  await layout.appendObjects([{key:originalKey,bytes:original}]);await layout.durable();
  const beforeTouches=Number(changes.get()!.n);
  for(let n=0;n<5;n++)await layout.appendObjects([{key:originalKey,bytes:original}]);
  await layout.durable();assert.equal(Number(changes.get()!.n)-beforeTouches,5,'touching an unprojected original writes only its source row');
  const objectPage=await layout.tierWorkPage('objects','records',1,Date.now()+1000);
  await layout.commitTierWorkPage(objectPage,objectPage.entries.map(item=>({item,readyAt:Date.now()+100000})));
  const beforeQueuedTouches=Number(changes.get()!.n);
  for(let n=0;n<5;n++)await layout.appendObjects([{key:originalKey,bytes:original}]);
  await layout.durable();assert.equal(Number(changes.get()!.n)-beforeQueuedTouches,6,'repeated touches share one pending projection');
  await close();open();
  const whole=await layout.tierWorkPage('manifests','records',3,Date.now()+1000);
  const partial=await layout.tierWorkPage('manifests','records',1,Date.now()+1000);
  assert.deepEqual(partial.entries,whole.entries.slice(0,1));
  await layout.commitTierWorkPage(partial,partial.entries.map(item=>({item,readyAt:null})));
  await close();open();
  const seen=new Set<string>(partial.entries.map(item=>item.key));
  for(let run=0;run<5;run++){
    const page=await layout.tierWorkPage('manifests','records',1,Date.now()+1000);
    for(const item of page.entries){assert.equal(seen.has(item.key),false);seen.add(item.key);}
    await layout.commitTierWorkPage(page,page.entries.map(item=>({item,readyAt:null})));
    await close();open();
  }
  assert.deepEqual(seen,new Set([sha256(first),...records.map(record=>record.key)]));
});

test('an original touched before projection retains its latest age across restart',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-source-touch-')),now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  let storage=new PosixStorage(root,{layout:'records',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('touched before tier projection'),key=sha256(bytes),alias='f'.repeat(64);
  await storage.publish('objects',key,bytes);await storage.publishAliased('objects',key,alias,bytes);
  const initial=await storage.tierWorkPage('objects','records',1,now);
  await storage.commitTierWorkPage(initial,initial.entries.map(item=>({item,readyAt:now+100000})));
  t.mock.timers.setTime(now+1000);await storage.publish('objects',key,bytes);
  t.mock.timers.setTime(now+2000);await storage.publish('objects',key,bytes);
  await storage.close();storage=new PosixStorage(root,{layout:'records',min_free_bytes:1,min_free_inodes:1});
  assert.deepEqual((await storage.tierWorkPage('objects','records',1,now+1500)).entries,[]);
  const seen=new Set<string>();for(let tick=0;tick<2;tick++){
    const page=await storage.tierWorkPage('objects','records',1,now+2000);
    for(const item of page.entries)seen.add(item.key);
    await storage.commitTierWorkPage(page,page.entries.map(item=>({item,readyAt:null})));
  }
  assert.deepEqual(seen,new Set([key,alias]));
});

for(const mode of ['files','records'] as const)test(`storage ${mode} work resumes with CAS outcomes and durable scope frontier`,async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-work-storage-'));
  let storage=new PosixStorage(root,{layout:mode,min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('initial'),key=sha256(bytes);await storage.publish('manifests',key,bytes);
  await storage.close();storage=new PosixStorage(root,{layout:mode,min_free_bytes:1,min_free_inodes:1});
  const page=await storage.tierWorkPage('manifests',mode,1,Date.now()+1000);assert.equal(page.entries.length,1);
  await storage.close();storage=new PosixStorage(root,{layout:mode,min_free_bytes:1,min_free_inodes:1});
  assert.deepEqual((await storage.tierWorkPage('manifests',mode,1,Date.now()+1000)).entries,page.entries);
  await storage.replace('manifests',key,Buffer.from('changed'));
  await storage.close();storage=new PosixStorage(root,{layout:mode,min_free_bytes:1,min_free_inodes:1});
  const next=TIER_SCOPES[3]!;await storage.commitTierWorkPage(page,[{item:page.entries[0]!,readyAt:null}],next);
  const newer=await storage.tierWorkPage('manifests',mode,1,Date.now()+1000);assert.equal(newer.entries.length,1);
  assert.ok(newer.entries[0]!.version>page.entries[0]!.version);
  const readyAt=Date.now()+100000;
  await storage.commitTierWorkPage(newer,[{item:newer.entries[0]!,readyAt}]);
  await storage.close();storage=new PosixStorage(root,{layout:mode,min_free_bytes:1,min_free_inodes:1});
  assert.equal(await storage.tierWalkStart(),3);
  assert.deepEqual((await storage.tierWorkPage('manifests',mode,2,readyAt-1)).entries,[]);
  const due=await storage.tierWorkPage('manifests',mode,2,readyAt);assert.equal(due.entries.length,1);
  await storage.commitTierWorkPage(due,[{item:due.entries[0]!,readyAt:null}]);
  assert.deepEqual((await storage.tierWorkPage('manifests',mode,2,readyAt)).entries,[]);
});
test('bare L5 installs final triggers when final source appears later on the shared connection',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-work-l5-')),db=new DatabaseSync(join(root,'session-records.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  let layout=new L5Layout(root,{database:async()=>db});
  t.after(async()=>{await layout.close();db.close();await rm(root,{recursive:true,force:true});});
  await layout.put('manifests',[{key:'a',bytes:Buffer.from('a')}]);
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,created INTEGER);INSERT INTO sessions VALUES(\'historical\',1)');
  const first=await layout.tierWorkPage('session-finals','records',1,10);assert.equal(first.entries[0]!.key,'historical');
  await layout.commitTierWorkPage(first,first.entries.map(item=>({item,readyAt:null})));
  db.exec("INSERT INTO sessions VALUES('new-final',2)");
  await layout.close();layout=new L5Layout(root,{database:async()=>db});
  const later=await layout.tierWorkPage('session-finals','records',2,10);assert.deepEqual(later.entries.map(item=>item.key),['new-final']);
});
test('new file publications remain queued across restarts before directory discovery finishes',async t=>{
  const {promises:fs}=await import('node:fs');
  const root=await mkdtemp(join(tmpdir(),'tier-new-files-restart-')),expected=new Set<string>(),seen=new Set<string>();
  let storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const legacy=Buffer.from('uncatalogued earlier file');await fs.mkdir(join(root,'objects'),{recursive:true});
  await fs.writeFile(join(root,'objects',sha256(legacy)),legacy);
  for(let n=0;n<70;n++){const bytes=Buffer.from(`new publication ${n}`),key=sha256(bytes);
    expected.add(key);await storage.publish('objects',key,bytes);}
  assert.equal(storage.tierDiscoveryComplete('objects'),false);
  await storage.close();
  for(let run=0;run<6;run++){
    storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
    const page=await storage.tierWorkPage('objects','files',16,Date.now()+1000);
    for(const item of page.entries)if(expected.has(item.key))seen.add(item.key);
    await storage.commitTierWorkPage(page,page.entries.map(item=>({item,readyAt:null})));
    await storage.close();
  }
  assert.deepEqual(seen,expected,'every published file has durable queue work even when discovery restarts');
});
test('a fresh files namespace does not rescan new publications after restart',async t=>{
  const {promises:fs}=await import('node:fs');
  const root=await mkdtemp(join(tmpdir(),'tier-fresh-files-'));
  let storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  for(let n=0;n<20;n++){const bytes=Buffer.from(`fresh namespace ${n}`);await storage.publish('objects',sha256(bytes),bytes);}
  await storage.close();storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  const directory=await fs.realpath(join(root,'objects')),opendir=fs.opendir.bind(fs);
  t.mock.method(fs,'opendir',async(...args:Parameters<typeof fs.opendir>)=>{
    if(String(args[0])===directory)throw new Error('fresh namespace was recounted');return opendir(...args);
  });
  const page=await storage.tierWorkPage('objects','files',64,Date.now()+1000);
  assert.equal(page.entries.length,20);
});
test('a concurrent publication remains catalogued when the initial empty check races its link',async t=>{
  const {promises:fs}=await import('node:fs');
  const root=await mkdtemp(join(tmpdir(),'tier-fresh-race-'));
  let storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),opendir=fs.opendir.bind(fs);
  let intercepted=false;const mock=t.mock.method(fs,'opendir',async(...args:Parameters<typeof fs.opendir>)=>{
    const dir=await opendir(...args);
    if(!intercepted&&String(args[0]).endsWith('/objects')){
      intercepted=true;return {read:async()=>{const item=await dir.read();entered.resolve();await release.promise;return item;},close:()=>dir.close()} as Awaited<ReturnType<typeof fs.opendir>>;
    }
    return dir;
  });
  const first=Buffer.from('first fresh writer'),second=Buffer.from('second fresh writer'),a=sha256(first),b=sha256(second);
  const firstWrite=storage.publish('objects',a,first);let secondWrite:Promise<Uint8Array>|undefined;
  try{await entered.promise;secondWrite=storage.publish('objects',b,second);release.resolve();await Promise.all([firstWrite,secondWrite]);}
  finally{release.resolve();await firstWrite;if(secondWrite)await secondWrite;mock.mock.restore();}
  await storage.close();storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  const page=await storage.tierWorkPage('objects','files',64,Date.now()+1000);
  assert.deepEqual(new Set(page.entries.map(item=>item.key)),new Set([a,b]));
  assert.deepEqual(await storage.read('objects',a),first);assert.deepEqual(await storage.read('objects',b),second);
});
test('a fresh streamed original does not force a full files rescan after restart',async t=>{
  const {promises:fs}=await import('node:fs');const root=await mkdtemp(join(tmpdir(),'tier-fresh-stream-'));
  let storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('fresh streamed original');
  const result=await storage.publishObjectStream((async function*(){yield bytes;})());
  await storage.close();storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  const directory=await fs.realpath(join(root,'objects')),opendir=fs.opendir.bind(fs);
  t.mock.method(fs,'opendir',async(...args:Parameters<typeof fs.opendir>)=>{
    if(String(args[0])===directory)throw new Error('streamed namespace was recounted');return opendir(...args);
  });
  const page=await storage.tierWorkPage('objects','files',64,Date.now()+1000);
  assert.deepEqual(page.entries.map(item=>item.key),[result.object_hash]);
  assert.deepEqual(await storage.read('objects',result.object_hash),bytes);
});
test('a fresh replace does not force a full files rescan after restart',async t=>{
  const {promises:fs}=await import('node:fs');const root=await mkdtemp(join(tmpdir(),'tier-fresh-replace-'));
  let storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('fresh replace'),key=sha256(bytes);await storage.replace('manifests',key,bytes);
  await storage.close();storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  const directory=await fs.realpath(join(root,'manifests')),opendir=fs.opendir.bind(fs);
  t.mock.method(fs,'opendir',async(...args:Parameters<typeof fs.opendir>)=>{
    if(String(args[0])===directory)throw new Error('replaced namespace was recounted');return opendir(...args);
  });
  const page=await storage.tierWorkPage('manifests','files',64,Date.now()+1000);
  assert.deepEqual(page.entries.map(item=>item.key),[key]);assert.deepEqual(await storage.read('manifests',key),bytes);
});
test('concurrent first streams establish the empty namespace before either creates a pending file',async t=>{
  const {promises:fs}=await import('node:fs');const root=await mkdtemp(join(tmpdir(),'tier-fresh-stream-race-'));
  let storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),opendir=fs.opendir.bind(fs);let first=true;
  const mock=t.mock.method(fs,'opendir',async(...args:Parameters<typeof fs.opendir>)=>{
    if(first&&String(args[0]).endsWith('/objects')){first=false;entered.resolve();await release.promise;}
    return opendir(...args);
  });
  const a=Buffer.from('first stream'),b=Buffer.from('second stream');
  const one=storage.publishObjectStream((async function*(){yield a;})());await entered.promise;
  const two=storage.publishObjectStream((async function*(){yield b;})());
  await new Promise(resolve=>setTimeout(resolve,200));release.resolve();
  const [firstResult,secondResult]=await Promise.all([one,two]);mock.mock.restore();
  await storage.close();storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  const directory=await fs.realpath(join(root,'objects'));
  t.mock.method(fs,'opendir',async(...args:Parameters<typeof fs.opendir>)=>{
    if(String(args[0])===directory)throw new Error('concurrent fresh streams were recounted');return opendir(...args);
  });
  const page=await storage.tierWorkPage('objects','files',64,Date.now()+1000);
  assert.deepEqual(new Set(page.entries.map(item=>item.key)),new Set([firstResult.object_hash,secondResult.object_hash]));
});
test('the fresh-namespace check does not mark a directory containing an uncatalogued old file complete',async t=>{
  const {promises:fs}=await import('node:fs');const root=await mkdtemp(join(tmpdir(),'tier-legacy-before-new-'));
  const storage=new PosixStorage(root,{layout:'files',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const old=Buffer.from('existing legacy file'),fresh=Buffer.from('new publication'),oldKey=sha256(old),freshKey=sha256(fresh);
  await fs.mkdir(join(root,'objects'),{recursive:true});await fs.writeFile(join(root,'objects',oldKey),old);
  await storage.publish('objects',freshKey,fresh);assert.equal(storage.tierDiscoveryComplete('objects'),false);
  const page=await storage.tierWorkPage('objects','files',64,Date.now()+1000);
  assert.deepEqual(new Set(page.entries.map(item=>item.key)),new Set([oldKey,freshKey]));
});
test('age deferral follows a shortened hot window after storage restart',{timeout:TEST_HANG_TIMEOUT_MS},async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-work-age-')),day=86400000,now=Date.now(),modified=now-1.5*day;
  t.mock.timers.enable({apis:['Date'],now});
  let storage=new PosixStorage(root,{layout:'records',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('age-policy'),key=sha256(bytes);await storage.publish('manifests',key,bytes);
  const page=await storage.tierWorkPage('manifests','records',2,now,2*day);
  await storage.commitTierWorkPage(page,[{item:page.entries[0]!,readyAt:modified,kind:'age'}]);
  assert.deepEqual((await storage.tierWorkPage('manifests','records',2,now,2*day)).entries,[]);
  await storage.close();storage=new PosixStorage(root,{layout:'records',min_free_bytes:1,min_free_inodes:1});
  const shortened=await storage.tierWorkPage('manifests','records',2,now,day);
  assert.equal(shortened.entries[0]!.key,key);assert.equal(shortened.entries[0]!.ready_kind,'age');
  await storage.replace('manifests',key,Buffer.from('producer supersedes age delay'));
  await storage.commitTierWorkPage(shortened,[{item:shortened.entries[0]!,readyAt:null}]);
  const updated=await storage.tierWorkPage('manifests','records',2,now,day);
  assert.equal(updated.entries[0]!.ready_kind,'time','source writes reset policy deferral to direct work');
});
for(const event of ['read-release','input-remove','append','end','final'] as const)test(`wake work retries ${event} with identical now and preserves claim token`,{timeout:TEST_HANG_TIMEOUT_MS},async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-work-wake-')),now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  let storage=new PosixStorage(root,{layout:'records',min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('protected'),key=sha256(bytes),rawRef=`l5:${sha256('owner')}`;
  await storage.publish('manifests',key,bytes);
  let release!:()=>void,entered!:()=>void,reading:Promise<unknown>|undefined;
  if(event==='read-release'){
    const gate=new Promise<void>(done=>{release=done;}),started=new Promise<void>(done=>{entered=done;});
    reading=storage.withSessionRead(rawRef,async()=>{entered();await gate;throw new Error('read failed');}).catch(()=>{});await started;
  }
  const input=Buffer.from(JSON.stringify({schema:'paios.raw-ingress.v1',record:{kind:'original',raw:{event_id:'pending'},trusted:{principal_id:'owner'}},object_hash:sha256('pending'),bytes:7})),inputKey=sha256(input);
  if(event==='input-remove')await storage.publish('raw-ingress',inputKey,input);
  const page=await storage.tierWorkPage('manifests','records',8,now);
  await storage.commitTierWorkPage(page,page.entries.map(item=>({item,readyAt:now+60000,kind:'wake'})));
  assert.deepEqual((await storage.tierWorkPage('manifests','records',8,now)).entries,[],'unchanged signals do not repeat protected work');
  const change=async()=>{
    if(event==='read-release'){release();await reading;}
    else if(event==='input-remove')await storage.removeOriginals([{namespace:'raw-ingress',key:inputKey}]);
    else if(event==='append')await storage.trackSessionRecords(rawRef,[{namespace:'objects',key:sha256('append')}]);
    else if(event==='end')await storage.publish('session-ends',rawRef.slice(3),Buffer.from('ended'));
    else await storage.publishFinal({schema:'paios.session.final.v1',raw_ref:rawRef,object_hash:sha256('final-object'),bytes:0,records:[],objects:[],ended_by:'fixture'});
  };
  await change();const retry=await storage.tierWorkPage('manifests','records',8,now);
  assert.equal(retry.entries[0]!.key,key);assert.notEqual(retry.wakeToken,page.wakeToken);
  // A generation change between selection and acknowledgement must not be consumed by that acknowledgement.
  if(event==='read-release')await storage.withSessionRead(rawRef,async()=>{});else await change();
  await storage.commitTierWorkPage(retry,retry.entries.map(item=>({item,readyAt:now+60000,kind:'wake'})));
  const raced=await storage.tierWorkPage('manifests','records',8,now);assert.equal(raced.entries[0]!.key,key);
  await storage.commitTierWorkPage(raced,raced.entries.map(item=>({item,readyAt:now+60000,kind:'wake'})));
  assert.deepEqual((await storage.tierWorkPage('manifests','records',8,now)).entries,[]);
  await storage.close();storage=new PosixStorage(root,{layout:'records',min_free_bytes:1,min_free_inodes:1});
  const restarted=await storage.tierWorkPage('manifests','records',8,now);assert.equal(restarted.entries[0]!.key,key);
  assert.notEqual(restarted.wakeToken,raced.wakeToken,'durable run epoch wakes prior-process waits');
});
test('confirmed file publication wakes an intent even when size and mtime are unchanged',{timeout:TEST_HANG_TIMEOUT_MS},async t=>{
  const {promises:fs}=await import('node:fs');
  const root=await mkdtemp(join(tmpdir(),'tier-work-confirm-')),storage=new PosixStorage(root,{min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('same publication metadata'),key=sha256(bytes),now=Date.now(),link=fs.link.bind(fs),stat=fs.lstat.bind(fs);
  t.mock.timers.enable({apis:['Date'],now});
  let intentModified=0;
  t.mock.method(fs,'link',async(source:Parameters<typeof fs.link>[0],target:Parameters<typeof fs.link>[1])=>{
    if(String(target).endsWith(`/manifests/${key}`)){
      const intent=await storage.tierWorkPage('manifests','files',8,now);intentModified=intent.entries[0]!.ready_at;
      await storage.commitTierWorkPage(intent,intent.entries.map(item=>({item,readyAt:now+60000,kind:'wake'})));
      assert.deepEqual((await storage.tierWorkPage('manifests','files',8,now)).entries,[]);
    }
    return link(source,target);
  });
  t.mock.method(fs,'lstat',async(...args:Parameters<typeof fs.lstat>)=>{
    const actual=await stat(...args);if(intentModified&&String(args[0]).endsWith(`/manifests/${key}`))actual.mtimeMs=intentModified;
    return actual;
  });
  await storage.publish('manifests',key,bytes);
  const confirmed=await storage.tierWorkPage('manifests','files',8,now);
  assert.equal(confirmed.entries[0]?.key,key,'same-metadata confirmation must reset wake deferral to ready source work');
  assert.equal(confirmed.entries[0]!.ready_kind,'time');
});
test('tick-frozen signals defer a mid-tick event until the next tick',{timeout:TEST_HANG_TIMEOUT_MS},async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-work-frozen-')),storage=new PosixStorage(root,{layout:'records',min_free_bytes:1,min_free_inodes:1}),now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const bytes=Buffer.from('tick scoped wait'),key=sha256(bytes);await storage.publish('manifests',key,bytes);
  const frozen=storage.tierSignals(),page=await storage.tierWorkPage('manifests','records',8,now,0,frozen);
  await storage.trackSessionRecords(`l5:${sha256('tick-owner')}`,[{namespace:'objects',key:sha256('append')}]);
  await storage.commitTierWorkPage(page,page.entries.map(item=>({item,readyAt:0,kind:'wake'})));
  assert.deepEqual((await storage.tierWorkPage('manifests','records',8,now,0,frozen)).entries,[]);
  const nextTick=await storage.tierWorkPage('manifests','records',8,now,0,storage.tierSignals());
  assert.equal(nextTick.entries[0]!.key,key);assert.notEqual(nextTick.wakeToken,page.wakeToken);
});
