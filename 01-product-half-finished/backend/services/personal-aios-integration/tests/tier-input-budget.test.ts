import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {PosixStorage} from '../src/storage.ts';
import {TierIngress} from '../src/tier-ingress.ts';
import {canonical,sha256} from '../src/contracts.ts';
import {captureRef,type Capture} from '../src/capture-ref.ts';

function input(event:string,object=sha256(`body-${event}`)){
  const record={kind:'original',raw:{schema_version:'paios.event.v1',event_id:event,device_id:'phone',device_type:'phone',
    captured_at:'2026-10-01T00:00:00.000Z',source:{channel:'upload'},media_type:'file',mime:'application/octet-stream',representation:'uploaded_original'},
    trusted:{principal_id:'owner',device_id:'phone',device_type:'phone',channel:'upload',consent_ref:'fixture',submission:'observation'},
    received_at:'2026-10-01T00:00:00.000Z'} as Capture;
  const bytes=Buffer.from(canonical({schema:'paios.raw-ingress.v1',record,object_hash:object,bytes:8}));
  return {bytes,key:sha256(bytes),ref:captureRef(record),object};
}
const options={min_free_bytes:1,min_free_inodes:1,onAlert:()=>{}} as const;

test('file intent lookup stays indexed after many confirmed files',t=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec('CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,PRIMARY KEY(namespace,key))');
    const ingress=new TierIngress(db),insert=db.prepare('INSERT INTO l5_ingress_index VALUES(?,?,?,?,?,?)');
    for(let n=0;n<256;n++)insert.run('files',`key-${String(n).padStart(4,'0')}`,'ref','object',1,1);
    insert.run('files','pending','ref','object',1,0);
    const prepare=db.prepare.bind(db);let query='';
    t.mock.method(db,'prepare',(sql:string)=>{if(sql.startsWith('SELECT key,version FROM l5_ingress_index'))query=sql;return prepare(sql);});
    assert.deepEqual(ingress.fileIntentPage(1).map(item=>item.key),['pending']);
    assert.ok(query,'the actual file-intent query must be observed');
    const plan=prepare(`EXPLAIN QUERY PLAN ${query}`).all(1);
    assert.ok(plan.some(row=>String(row.detail).includes('l5_ingress_intent')),plan.map(row=>row.detail).join('\n'));
    assert.ok(!plan.some(row=>String(row.detail).includes('TEMP B-TREE')));
  }finally{db.close();}
});

test('old input rows resume after deadline and process restart while new inputs are admitted',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-input-rows-')),dbpath=join(root,'session-records.sqlite');
  let storage=new PosixStorage(root,{...options,layout:'records'});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const expected=new Map<string,ReturnType<typeof input>>();
  for(let n=0;n<16;n++){const item=input(`old-${n}`);expected.set(item.key,item);await storage.publish('raw-ingress',item.key,item.bytes);}
  await storage.close();
  // Reopen an old schema with some inputs already indexed and the rest still awaiting discovery.
  let db=new DatabaseSync(dbpath);
  db.exec(`DROP TRIGGER l5_ingress_record_delete; DROP TRIGGER l5_ingress_record_migrate;
    DROP INDEX l5_ingress_source_ref; DROP INDEX l5_ingress_source_object;
    ALTER TABLE l5_names DROP COLUMN ingress_ref; ALTER TABLE l5_names DROP COLUMN ingress_object;
    DELETE FROM l5_ingress_index;
    CREATE TRIGGER l5_ingress_record_delete AFTER DELETE ON l5_names WHEN OLD.namespace='raw-ingress' BEGIN
      DELETE FROM l5_ingress_index WHERE layout='records' AND key=OLD.key; END;`);
  const insert=db.prepare("INSERT INTO l5_ingress_index VALUES('records',?,?,?,1,1)");
  for(const item of [...expected.values()].slice(0,8))insert.run(item.key,item.ref,item.object);
  db.close();
  storage=new PosixStorage(root,{...options,layout:'records'});
  const republished=[...expected.values()][0]!;
  await storage.replace('raw-ingress',republished.key,republished.bytes);
  await storage.removeIngress(republished.key);expected.delete(republished.key);
  assert.equal(await storage.tierPendingInput('ref',republished.ref),false,'republishing then removing an old input must clear its former index');
  await storage.close();
  let after='',done=false;
  for(let tick=0;tick<10&&!done;tick++){
    storage=new PosixStorage(root,{...options,layout:'records'});let calls=0;
    const gate=()=>{if(++calls>3)throw new Error('fixture deadline');};
    try{done=await storage.withTierGate(gate,()=>storage.advanceTierIngress(64));}
    catch(error){assert.match(String(error),/fixture deadline/);}
    await storage.close();
    db=new DatabaseSync(dbpath,{readOnly:true});
    const row=db.prepare("SELECT after,done FROM l5_ingress_bootstrap WHERE layout='records'").get() as {after:string;done:number};
    db.close();assert.ok(row.after>after||row.done===1,'the durable row frontier advances');after=row.after;
    if(tick===0){
      storage=new PosixStorage(root,{...options,layout:'records'});
      let n=0,fresh=input(`new-${n}`);while(fresh.key>=after)fresh=input(`new-${++n}`);
      await storage.publish('raw-ingress',fresh.key,fresh.bytes);expected.set(fresh.key,fresh);
      const later=[...expected.values()].find(item=>item.key>after)!;
      await storage.removeIngress(later.key);expected.delete(later.key);
      await storage.close();
    }
  }
  assert.equal(done,true);
  storage=new PosixStorage(root,{...options,layout:'records'});
  for(const item of expected.values()){
    assert.equal(await storage.tierPendingInput('key',item.key),true);
    assert.equal(await storage.tierPendingInput('ref',item.ref),true);
    assert.equal(await storage.tierPendingInput('object',item.object),true);
  }
});

for(const layout of ['files','records'] as const)test(`${layout} keeps a shared owner and object protected until the last input is removed`,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-input-multiple-'));
  let storage=new PosixStorage(root,{...options,layout});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const object=sha256('shared object'),a=input('same-event',object),b=input('same-event',object);
  // Differing payload metadata keeps the capture identity and object identical while changing the content-addressed input key.
  const secondBytes=Buffer.from(`${b.bytes.toString().slice(0,-1)},"fixture":2}`),secondKey=sha256(secondBytes);
  await storage.publish('raw-ingress',a.key,a.bytes);await storage.publish('raw-ingress',secondKey,secondBytes);
  while(!await storage.advanceTierIngress(8)){}
  await storage.removeIngress(a.key);
  assert.equal(await storage.tierPendingInput('ref',a.ref),true);
  assert.equal(await storage.tierPendingInput('object',object),true);
  await storage.close();storage=new PosixStorage(root,{...options,layout});
  assert.equal(await storage.tierPendingInput('key',secondKey),true);
  await storage.removeIngress(secondKey);
  assert.equal(await storage.tierPendingInput('ref',a.ref),false);
  assert.equal(await storage.tierPendingInput('object',object),false);
  await storage.close();storage=new PosixStorage(root,{...options,layout});
  assert.equal(await storage.tierPendingInput('key',secondKey),false,'the actual input index removal is durable');
});

test('legacy input file scanning resumes across tick deadlines without rereading its prefix',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-input-files-')),directory=join(root,'raw-ingress');
  await fs.mkdir(directory,{recursive:true});
  const items=Array.from({length:9},(_,n)=>input(`legacy-${n}`));
  for(const item of items)await fs.writeFile(join(directory,item.key),item.bytes);
  const storage=new PosixStorage(root,{...options,layout:'files'});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const disk=storage as any,read=disk.readHotFile.bind(storage),reads:string[]=[];
  t.mock.method(disk,'readHotFile',async(namespace:string,key:string)=>{if(namespace==='raw-ingress')reads.push(key);return read(namespace,key);});
  let done=false;
  for(let tick=0;tick<16&&!done;tick++){
    let calls=0;const gate=()=>{if(++calls>6)throw new Error('fixture deadline');};
    try{done=await storage.withTierGate(gate,()=>storage.advanceTierIngress(64));}
    catch(error){assert.match(String(error),/fixture deadline/);}
  }
  assert.equal(done,true);assert.equal(reads.length,items.length);
  assert.deepEqual(new Set(reads),new Set(items.map(item=>item.key)));
  for(const item of items)assert.equal(await storage.tierPendingInput('key',item.key),true);
});

test('an interrupted file publication keeps its intent until absence is reconciled after restart',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-input-intent-'));
  let storage=new PosixStorage(root,{...options,layout:'files'});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const item=input('interrupted'),link=fs.link.bind(fs);
  const mock=t.mock.method(fs,'link',async(source:Parameters<typeof fs.link>[0],target:Parameters<typeof fs.link>[1])=>{
    if(String(target).endsWith(`/raw-ingress/${item.key}`))throw new Error('fixture link failure');return link(source,target);
  });
  await assert.rejects(storage.publish('raw-ingress',item.key,item.bytes),/fixture link failure/);mock.mock.restore();
  assert.equal(await storage.tierPendingInput('key',item.key),true);
  await storage.close();storage=new PosixStorage(root,{...options,layout:'files'});
  while(!await storage.advanceTierIngress(8)){}
  assert.equal(await storage.tierPendingInput('key',item.key),false);
});

test('reconciling an absent file intent cannot erase a concurrent publication',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-input-publication-race-'));
  const storage=new PosixStorage(root,{...options,layout:'files'}),item=input('concurrent');
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),observed=Promise.withResolvers<void>();
  const link=fs.link.bind(fs),lstat=fs.lstat.bind(fs);let blocked=false;
  t.mock.method(fs,'link',async(source:Parameters<typeof fs.link>[0],target:Parameters<typeof fs.link>[1])=>{
    if(String(target).endsWith(`/raw-ingress/${item.key}`)){blocked=true;entered.resolve();await release.promise;}
    return link(source,target);
  });
  t.mock.method(fs,'lstat',async(...args:Parameters<typeof fs.lstat>)=>{
    try{return await lstat(...args);}catch(error){
      if(blocked&&String(args[0]).endsWith(`/raw-ingress/${item.key}`)&&(error as NodeJS.ErrnoException).code==='ENOENT')observed.resolve();
      throw error;
    }
  });
  const publishing=storage.publish('raw-ingress',item.key,item.bytes);
  try{
    await entered.promise;const reconciling=storage.advanceTierIngress(8);await observed.promise;release.resolve();
    await Promise.all([publishing,reconciling]);
    assert.equal(await storage.tierPendingInput('key',item.key),true);
    assert.equal(await storage.tierPendingInput('ref',item.ref),true);
    assert.equal(await storage.tierPendingInput('object',item.object),true);
  }finally{release.resolve();await publishing;}
});

test('a legacy input removed during discovery cannot be reintroduced by a stale observation',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-input-discovery-race-')),directory=join(root,'raw-ingress'),item=input('removed');
  await fs.mkdir(directory,{recursive:true});await fs.writeFile(join(directory,item.key),item.bytes);
  const storage=new PosixStorage(root,{...options,layout:'files'});
  t.after(async()=>{await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const fence=storage.withOriginalWrite.bind(storage);let armed=true;
  t.mock.method(storage,'withOriginalWrite',async <T,>(work:()=>Promise<T>)=>{
    if(armed){armed=false;await storage.removeIngress(item.key);}return fence(work);
  });
  while(!await storage.advanceTierIngress(8)){}
  assert.equal(armed,false);
  assert.equal(await storage.tierPendingInput('key',item.key),false);
  assert.equal(await storage.tierPendingInput('ref',item.ref),false);
});
