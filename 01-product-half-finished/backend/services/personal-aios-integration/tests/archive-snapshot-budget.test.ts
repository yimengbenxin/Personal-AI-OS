import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {check} from '../src/contracts.ts';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {snapshotCharge} from '../src/archive-snapshot.ts';

test('prospective budget covers the actual consumer snapshot and committed SQLite WAL pages',async t=>{
  const path=await fs.mkdtemp(join(tmpdir(),'snapshot-budget-')),root=join(path,'hot');
  const storage=new PosixStorage(root,{min_free_bytes:1,min_free_inodes:1}),archive=new RawArchive(storage,320000);
  let db:DatabaseSync|undefined;
  t.after(async()=>{db?.close();await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
  await storage.recoverPending();
  for(const name of ['resources','state','hot/.snapshots','hot/voiceprints','hot/.pending-skip'])await fs.mkdir(join(path,name),{recursive:true});
  await fs.writeFile(join(path,'resources/model'),Buffer.alloc(65536,7));
  await fs.writeFile(join(root,'.pending-skip/data'),'excluded');
  await fs.writeFile(join(root,'voiceprints/data'),'excluded');
  await fs.writeFile(join(root,'.snapshots/old'),'excluded');
  await fs.writeFile(join(root,'objects/original'),'retained');
  await fs.link(join(root,'objects/original'),join(root,'objects/alias'));
  db=new DatabaseSync(join(path,'state/consumer.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE consumer(value BLOB); INSERT INTO consumer VALUES(zeroblob(131072))');
  const databaseBytes=(db.prepare('PRAGMA page_count').get()!.page_count as number)*
    (db.prepare('PRAGMA page_size').get()!.page_size as number);
  assert.ok(databaseBytes>(await fs.stat(join(path,'state/consumer.sqlite'))).size,'committed pages are still in WAL');
  const reserve=storage.reserve.bind(storage),reservedPaths:(string|undefined)[]=[];
  t.mock.method(storage,'reserve',async(bytes:number,target?:string)=>{
    reservedPaths.push(target);
    await reserve(bytes,target);
  });
  const budget=await snapshotCharge(root,true,check),snapshot=await archive.snapshot(true);
  assert.ok(reservedPaths.length>0);
  assert.ok(reservedPaths.every(target=>target?.startsWith(join(root,'.snapshots','.pending-'))),
    'the actual copy checks its pending destination filesystem');
  let copiedBytes=0,copiedInodes=0;
  async function inventory(directory:string){
    copiedInodes++;
    for(const entry of await fs.readdir(directory,{withFileTypes:true})){
      const target=join(directory,entry.name);
      if(entry.isDirectory())await inventory(target);
      else{copiedInodes++;if(entry.name!=='snapshot.json')copiedBytes+=(await fs.stat(target)).size;}
    }
  }
  await inventory(snapshot.root);
  assert.equal(budget.inodes,copiedInodes,'every destination name is charged, including wrappers and receipt');
  assert.equal(budget.bytes-4096,copiedBytes,'the census and actual copy use identical payload sizes');
  assert.equal(snapshot.consumer_bytes,65536+databaseBytes);
  await assert.rejects(fs.access(join(snapshot.consumer_root!,'state/consumer.sqlite-wal')),/ENOENT/);
  const saved=new DatabaseSync(join(snapshot.consumer_root!, 'state/consumer.sqlite'),{readOnly:true});
  try{assert.equal(saved.prepare('SELECT length(value) AS size FROM consumer').get()!.size,131072);}
  finally{saved.close();}
  const savedOriginal=join(snapshot.root,'objects/original'),savedAlias=join(snapshot.root,'objects/alias');
  assert.notEqual((await fs.stat(savedOriginal)).ino,(await fs.stat(savedAlias)).ino,'hard links consume independent snapshot inodes');
  await fs.access(join(snapshot.consumer_root!,'resources/model'));
  await assert.rejects(fs.access(join(snapshot.root,'voiceprints')),/ENOENT/);
  await assert.rejects(fs.access(join(snapshot.root,'.pending-skip')),/ENOENT/);
});

for(const scenario of [
  {name:'snapshot reserve rejects an exhausted destination when the source has room',source:1000,target:50,same:false,passes:false},
  {name:'snapshot reserve permits a feasible destination when the source is exhausted',source:50,target:1000,same:false,passes:true},
  {name:'snapshot reserve retains central-storage reclaim on the same device',source:50,target:50,same:true,passes:true}
])test(scenario.name,async t=>{
  const path=await fs.mkdtemp(join(tmpdir(),'snapshot-target-reserve-')),root=join(path,'hot'),target=join(root,'.snapshots');
  await fs.mkdir(target,{recursive:true});
  const storage=new PosixStorage(root,{min_free_bytes:100,min_free_inodes:10});
  t.after(async()=>{await storage.close();await fs.rm(path,{recursive:true,force:true});});
  let sourceFree=scenario.source,targetFree=scenario.target,reclaims=0;
  const statfs=fs.statfs,stat=fs.stat;
  t.mock.method(fs,'statfs',async location=>({...await statfs(location),bsize:1,
    bavail:String(location)===target?targetFree:sourceFree,ffree:1000}));
  t.mock.method(fs,'stat',async location=>{
    const value=await stat(location);
    if(String(location)===target&&!scenario.same)value.dev++;
    return value;
  });
  storage.setReservePolicy(async()=>{
    reclaims++;
    if(scenario.same){sourceFree=1000;targetFree=1000;}
  });
  if(scenario.passes)await storage.reserve(25,target);
  else await assert.rejects(storage.reserve(25,target),{code:'ENOSPC'});
  assert.equal(reclaims,scenario.same?1:0,'a different device never runs the source reclaim owner');
});

test('the shared copy owner keeps empty consumer wrappers and rejects linked consumer roots',async t=>{
  const path=await fs.mkdtemp(join(tmpdir(),'snapshot-consumer-scope-')),root=join(path,'hot');
  const storage=new PosixStorage(root,{min_free_bytes:1,min_free_inodes:1}),archive=new RawArchive(storage,320000);
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
  await storage.recoverPending();
  const budget=await snapshotCharge(root,true,check),snapshot=await archive.snapshot(true);
  assert.equal(snapshot.consumer_bytes,0);
  assert.deepEqual(await fs.readdir(snapshot.consumer_root!),[]);
  assert.ok(budget.inodes>0);
  await fs.mkdir(join(path,'external'));
  await fs.symlink(join(path,'external'),join(path,'resources'));
  await assert.rejects(snapshotCharge(root,true,check),/UNSAFE_ARCHIVE_SNAPSHOT/);
  await assert.rejects(archive.snapshot(true),/UNSAFE_ARCHIVE_SNAPSHOT/);
  assert.deepEqual(await fs.readdir(join(root,'.snapshots')),[snapshot.snapshot_id],
    'a rejected copy leaves no pending or published snapshot');
});
