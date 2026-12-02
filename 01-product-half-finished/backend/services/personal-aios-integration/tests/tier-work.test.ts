import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {TierWork} from '../src/tier-work.ts';

test('existing queued records survive migration to source intents',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-source-migrate-')),path=join(root,'session-records.sqlite');
  let db=new DatabaseSync(path);t.after(async()=>{db.close();await rm(root,{recursive:true,force:true});});
  db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,PRIMARY KEY(namespace,key));
    CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
    CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));
    CREATE TABLE l5_tier_work(id INTEGER PRIMARY KEY AUTOINCREMENT,namespace TEXT NOT NULL,layout TEXT NOT NULL,key TEXT NOT NULL,
      version INTEGER NOT NULL,ready_at INTEGER NOT NULL,ready_kind TEXT NOT NULL DEFAULT 'time',wait_token TEXT NOT NULL DEFAULT '',UNIQUE(namespace,layout,key));
    CREATE TRIGGER l5_work_name_insert AFTER INSERT ON l5_names BEGIN
      INSERT INTO l5_tier_work(namespace,layout,key,version,ready_at) VALUES(NEW.namespace,'records',NEW.key,1,1); END;
    INSERT INTO l5_blobs VALUES(1,1);INSERT INTO l5_names VALUES('objects','old',1);`);
  let work=new TierWork(db);assert.equal(work.bootstrap('objects','records',8).done,true);
  db.exec("INSERT INTO l5_names(namespace,key,blob,tier_pending) VALUES('objects','new',1,1)");db.close();
  db=new DatabaseSync(path);work=new TierWork(db);const page=work.page('objects','records',10,0,8);
  assert.deepEqual(new Set(page.map(item=>item.key)),new Set(['old','new']));
  for(const item of page)assert.equal(work.complete(item),true);
  assert.deepEqual(work.page('objects','records',10,0,8),[]);
});

test('source projection resumes its bounded walk after restart while new keys arrive earlier',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-source-walk-')),path=join(root,'session-records.sqlite');
  let db=new DatabaseSync(path);t.after(async()=>{db.close();await rm(root,{recursive:true,force:true});});
  db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));
    CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
    CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));
    INSERT INTO l5_blobs VALUES(1,1);
    INSERT INTO l5_names(namespace,key,blob) VALUES('objects','y',1),('objects','z',1);`);
  let work=new TierWork(db);const first=work.page('objects','records',10,0,1)[0]!;
  assert.equal(first.key,'y');assert.equal(work.complete(first),true);db.close();
  db=new DatabaseSync(path);db.exec("INSERT INTO l5_names(namespace,key,blob) VALUES('objects','a',1)");work=new TierWork(db);
  const second=work.page('objects','records',10,0,1)[0]!;
  assert.equal(second.key,'z','new lower keys must not reset the in-progress walk');
  assert.equal(work.complete(second),true);assert.equal(work.page('objects','records',10,0,1)[0]!.key,'a');
});

test('a source walk advances when its original high key is deleted before projection',()=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));
      CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
      CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));
      INSERT INTO l5_blobs VALUES(1,1),(2,1);
      INSERT INTO l5_names(namespace,key,blob) VALUES('objects','old',1);`);
    const work=new TierWork(db);work.page('objects','records',10,0,1);
    db.exec("INSERT INTO l5_names(namespace,key,blob) VALUES('objects','m',2);UPDATE l5_blobs SET modified=2 WHERE id=1");
    work.page('objects','records',10,0,1);
    db.exec("DELETE FROM l5_names WHERE key='m';INSERT INTO l5_names(namespace,key,blob) VALUES('objects','z',2)");
    assert.equal(work.page('objects','records',10,0,1)[0]!.key,'z');
  }finally{db.close();}
});

test('new records make progress while an older record is repeatedly touched, including after restart',()=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));
      CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
      CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));
      INSERT INTO l5_blobs VALUES(1,1),(2,1);`);
    let work=new TierWork(db);
    db.exec("INSERT INTO l5_names(namespace,key,blob) VALUES('objects','old',1),('manifests','old',1)");
    for(const namespace of ['objects','manifests'])assert.equal(work.page(namespace,'records',100,0,1)[0]!.key,'old');
    db.exec("INSERT INTO l5_names(namespace,key,blob) VALUES('objects','fresh',2),('manifests','fresh',2)");
    const found=new Set<string>();
    for(let tick=0;tick<4&&found.size<2;tick++){
      db.exec('UPDATE l5_blobs SET modified=modified+1 WHERE id=1');work=new TierWork(db);
      for(const namespace of ['objects','manifests'])if(work.page(namespace,'records',100,0,1).some(item=>item.key==='fresh'))found.add(namespace);
    }
    assert.deepEqual(found,new Set(['objects','manifests']),'new source work must not starve behind recurring updates');
  }finally{db.close();}
});

test('a concurrent source deletion cannot be lost while projection starts',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-projection-race-')),path=join(root,'session-records.sqlite');
  const db=new DatabaseSync(path),other=new DatabaseSync(path);
  t.after(async()=>{other.close();db.close();await rm(root,{recursive:true,force:true});});
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));
    CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
    CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));
    INSERT INTO l5_blobs VALUES(1,1);`);
  const work=new TierWork(db);
  db.exec("INSERT INTO l5_names(namespace,key,blob) VALUES('objects','a',1)");
  assert.equal(work.page('objects','records',10,0,8).length,1);
  db.exec("UPDATE l5_names SET blob=blob WHERE key='a'");
  const execute=db.exec.bind(db);let armed=true;
  t.mock.method(db,'exec',(sql:string)=>{
    if(armed&&sql==='BEGIN IMMEDIATE'){armed=false;other.exec("DELETE FROM l5_names WHERE key='a'");}
    execute(sql);
  });
  assert.deepEqual(work.page('objects','records',10,0,8),[]);
  assert.equal(armed,false,'the other writer must run at the projection transaction boundary');
});

test('a projection deadline commits bounded progress and resumes after restart',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-projection-deadline-')),path=join(root,'session-records.sqlite');
  let db=new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));
    CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
    CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));
    INSERT INTO l5_blobs VALUES(1,1);`);
  let work=new TierWork(db);t.after(async()=>{db.close();await rm(root,{recursive:true,force:true});});
  const insert=db.prepare("INSERT INTO l5_names(namespace,key,blob) VALUES('objects',?,1)");for(let n=0;n<7;n++)insert.run(`item-${n}`);
  let steps=0;assert.throws(()=>work.page('objects','records',10,0,7,undefined,[],[],()=>{
    if(++steps>3)throw new Error('fixture deadline');
  }),/fixture deadline/);
  db.close();db=new DatabaseSync(path);work=new TierWork(db);const seen=new Set<string>();
  for(let tick=0;tick<7;tick++)for(const item of work.page('objects','records',10,0,2)){
    assert.equal(seen.has(item.key),false);seen.add(item.key);assert.equal(work.complete(item),true);
  }
  assert.deepEqual(seen,new Set(Array.from({length:7},(_,n)=>`item-${n}`)));
});

test('source triggers preserve versions, aliases and deletion/recreation across restart',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-work-')),path=join(root,'session-records.sqlite');
  let db!:DatabaseSync,work!:TierWork;
  const open=()=>{db=new DatabaseSync(path);db.exec(`CREATE TABLE IF NOT EXISTS l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));
    CREATE TABLE IF NOT EXISTS l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
    CREATE TABLE IF NOT EXISTS l5_tier_files(namespace TEXT,key TEXT,size INTEGER,modified INTEGER,PRIMARY KEY(namespace,key));
    CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,created INTEGER);`);work=new TierWork(db);};
  open();t.after(async()=>{db.close();await rm(root,{recursive:true,force:true});});
  db.exec("INSERT INTO l5_blobs VALUES(1,100);INSERT INTO l5_names(namespace,key,blob) VALUES('objects','a',1),('objects','alias',1),('raw-ingress','input',1)");
  const page=work.page('objects','records',100,0,8);assert.equal(page.length,2);
  assert.deepEqual(work.page('raw-ingress','records',1000,0,8),[]);
  db.exec('UPDATE l5_blobs SET modified=200 WHERE id=1');
  assert.equal(work.complete(page[0]!),false);const changed=work.page('objects','records',200,0,8);
  assert.ok(changed.every(row=>row.version>page.find(old=>old.key===row.key)!.version));
  assert.equal(work.defer(changed[0]!,500),true);assert.equal(work.page('objects','records',200,0,8).length,1);
  const former=changed.find(row=>row.key==='a')!;db.exec("DELETE FROM l5_names WHERE key='a';INSERT INTO l5_names(namespace,key,blob) VALUES('objects','a',1)");
  assert.equal(work.complete(former),false);const recreated=work.page('objects','records',500,0,8).find(row=>row.key==='a')!;
  assert.ok(recreated.id>former.id);db.close();open();assert.equal(work.complete(recreated),true);
  db.exec("INSERT INTO l5_tier_files VALUES('objects','intent',10,300);INSERT INTO sessions VALUES('final',400)");
  const file=work.page('objects','files',500,0,8)[0]!;assert.equal(file.key,'intent');
  db.exec("UPDATE l5_tier_files SET modified=450 WHERE key='intent'");assert.equal(work.complete(file),false);assert.equal(work.defer(file,9999),false);
  const final=work.page('session-finals','records',500,0,8)[0]!;assert.equal(final.key,'final');
  db.exec("DELETE FROM sessions WHERE id='final';INSERT INTO sessions VALUES('final',400)");assert.equal(work.complete(final),false);
  const alias=work.page('objects','records',1000,0,8).find(row=>row.key==='alias')!;
  db.exec("INSERT INTO l5_blobs VALUES(2,800);UPDATE l5_names SET blob=2 WHERE key='alias'");
  assert.equal(work.complete(alias),false);assert.equal(work.page('objects','records',799,0,8).some(row=>row.key==='alias'),false);
  db.exec('BEGIN');db.exec("INSERT INTO l5_names(namespace,key,blob) VALUES('objects','rolled-back',1)");
  work.bootstrap('objects','records',1);assert.equal(db.isTransaction,true);db.exec('ROLLBACK');
  assert.ok(!work.page('objects','records',1000,0,8).some(row=>row.key==='rolled-back'));
});
test('bounded idempotent bootstrap never replaces newer trigger work',()=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
      CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,size INTEGER,modified INTEGER,PRIMARY KEY(namespace,key));CREATE TABLE sessions(id TEXT PRIMARY KEY,created INTEGER);
      INSERT INTO l5_blobs VALUES(1,1);INSERT INTO l5_names(namespace,key,blob,tier_pending) VALUES('objects','a',1,0),('objects','b',1,0),('objects','c',1,0);`);
    const work=new TierWork(db);const first=work.bootstrap('objects','records',2);assert.equal(first.keys.length,2);
    db.exec('UPDATE l5_blobs SET modified=20 WHERE id=1');const before=work.page('objects','records',20,0,8);
    const resumed=new TierWork(db);assert.deepEqual(resumed.bootstrap('objects','records',2).keys,['c']);assert.deepEqual(work.page('objects','records',20,0,8),before);
    for(const row of before)work.complete(row);assert.equal(work.bootstrap('objects','records',2).done,true);
    assert.deepEqual(work.page('objects','records',20,0,8),[]);
  }finally{db.close();}
});
test('wake selection bounds both unequal-token ranges and ignores unchanged waits',()=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
      CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));CREATE TABLE sessions(id TEXT PRIMARY KEY,created INTEGER);`);
    const work=new TierWork(db);db.exec("INSERT INTO l5_blobs VALUES(1,1);INSERT INTO l5_names(namespace,key,blob) VALUES('objects','lower',1),('objects','equal',1),('objects','upper',1)");
    for(const item of work.page('objects','records',10,0,8))work.defer(item,999999,'wake',item.key==='lower'?'a':item.key==='equal'?'m':'z');
    const first=work.page('objects','records',10,0,1,'m');assert.equal(first.length,1);work.complete(first[0]!);
    const second=work.page('objects','records',10,0,1,'m');assert.equal(second.length,1);work.complete(second[0]!);
    assert.deepEqual(work.page('objects','records',10,0,8,'m'),[]);
    assert.deepEqual(new Set([first[0]!.key,second[0]!.key]),new Set(['lower','upper']));
    for(const comparison of ['<','>']){
      const plan=db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM l5_tier_work WHERE namespace=? AND layout=? AND ready_kind='wake'
        AND wait_token${comparison}? ORDER BY wait_token,id LIMIT ?`).all('objects','records','m',1);
      assert.ok(plan.some(row=>String(row.detail).includes('l5_tier_work_wake')));
      assert.ok(!plan.some(row=>String(row.detail).includes('TEMP B-TREE')));
    }
  }finally{db.close();}
});
test('wake and regular due work alternate even when the page budget is one',()=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
      CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));CREATE TABLE sessions(id TEXT PRIMARY KEY,created INTEGER);`);
    const work=new TierWork(db);db.exec("INSERT INTO l5_blobs VALUES(1,1);INSERT INTO l5_names(namespace,key,blob) VALUES('objects','wake-a',1),('objects','wake-b',1),('objects','fresh-a',1),('objects','fresh-b',1)");
    for(const item of work.page('objects','records',10,0,8))if(item.key.startsWith('wake'))work.defer(item,0,'wake','old');
    const kinds=[];for(let n=0;n<4;n++){const page=work.page('objects','records',10,0,1,'new');kinds.push(page[0]!.ready_kind);work.complete(page[0]!);}
    assert.deepEqual(new Set(kinds.slice(0,2)),new Set(['wake','time']));
    assert.deepEqual(new Set(kinds.slice(2,4)),new Set(['wake','time']));
  }finally{db.close();}
});
test('older wake pages cannot starve when unrelated activity advances every tick',()=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
      CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));CREATE TABLE sessions(id TEXT PRIMARY KEY,created INTEGER);
      INSERT INTO l5_blobs VALUES(1,1);`);
    const work=new TierWork(db),insert=db.prepare("INSERT INTO l5_names(namespace,key,blob) VALUES('objects',?,1)");
    for(let n=0;n<128;n++)insert.run(`key-${n}`);
    const initial=work.wakeToken({read:0,ingress:9,producer:0});
    for(const item of work.page('objects','records',10,0,128))work.defer(item,0,'wake',initial);
    const seen=new Set<string>();
    for(let tick=10;tick<18;tick++){
      const token=work.wakeToken({read:0,ingress:tick,producer:0}),page=work.page('objects','records',10,0,64,token);
      for(const item of page){seen.add(item.key);work.defer(item,0,'wake',token);}
    }
    assert.equal(seen.size,128,'older unprocessed work must not be displaced by fresh activity');
  }finally{db.close();}
});
test('read waits select only released owners and resume after restart',()=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
      CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));CREATE TABLE sessions(id TEXT PRIMARY KEY,created INTEGER);
      INSERT INTO l5_blobs VALUES(1,1);`);
    let work=new TierWork(db),insert=db.prepare("INSERT INTO l5_names(namespace,key,blob) VALUES('objects',?,1)");
    for(let n=0;n<130;n++)insert.run(`key-${n}`);
    const initial=work.page('objects','records',10,0,130);
    for(const item of initial)work.defer(item,0,'read',work.wakeToken(),'owner-a');
    assert.deepEqual(work.page('objects','records',10,0,64,work.wakeToken({read:99,ingress:0,producer:0}),['other','owner-a']),[]);
    const seen=new Set<string>();
    for(let n=0;n<3;n++)for(const item of work.page('objects','records',10,0,64,work.wakeToken(),['other'])){seen.add(item.key);work.complete(item);}
    assert.equal(seen.size,130,'all and only released owner work must be resumed in bounded pages');
    insert.run('restart');const item=work.page('objects','records',10,0,1)[0]!;
    work.defer(item,0,'read',work.wakeToken(),'owner-a');work=new TierWork(db);
    assert.deepEqual(work.page('objects','records',10,0,1,work.wakeToken(),[]).map(row=>row.key),['restart']);
    for(const kind of ['read','input','producer']){
      const plan=db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM l5_tier_work WHERE namespace=? AND layout=? AND ready_kind=?
        AND ready_kind IN ('read','input','producer') AND wait_subject>? AND wait_subject<=? ORDER BY wait_subject,id LIMIT ?`)
        .all('objects','records',kind,'a','z',64);
      assert.ok(plan.some(row=>String(row.detail).includes('l5_tier_work_read')));
      assert.ok(!plan.some(row=>String(row.detail).includes('TEMP B-TREE')));
    }
  }finally{db.close();}
});
test('read waits advance past more active owners than one bounded page',()=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
      CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));CREATE TABLE sessions(id TEXT PRIMARY KEY,created INTEGER);
      INSERT INTO l5_blobs VALUES(1,1);`);
    const work=new TierWork(db),insert=db.prepare("INSERT INTO l5_names(namespace,key,blob) VALUES('objects',?,1)"),active=[];
    for(let n=0;n<130;n++){const ref=`l5:active-${String(n).padStart(3,'0')}`;active.push(ref);insert.run(ref);}
    insert.run('released');
    for(const item of work.page('objects','records',10,0,256))work.defer(item,0,'read',work.wakeToken(),item.key==='released'?'l5:released':item.key);
    const first=work.page('objects','records',10,0,1,work.wakeToken(),active);
    assert.deepEqual(first,[]);assert.equal(work.waitScanMore('objects','records'),true);
    let found:string|undefined;
    for(let n=0;n<4&&!found;n++)found=work.page('objects','records',10,0,1,work.wakeToken(),active)[0]?.key;
    assert.equal(found,'released');
  }finally{db.close();}
});
test('the blocked-subject walk survives a restart before its next page',()=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
      CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));CREATE TABLE sessions(id TEXT PRIMARY KEY,created INTEGER);
      INSERT INTO l5_blobs VALUES(1,1);`);
    let work=new TierWork(db);const insert=db.prepare("INSERT INTO l5_names(namespace,key,blob) VALUES('objects',?,1)"),active=[];
    for(let n=0;n<70;n++){const ref=`l5:active-${String(n).padStart(3,'0')}`;active.push(ref);insert.run(ref);}insert.run('released');
    for(const item of work.page('objects','records',10,0,128))work.defer(item,0,'read',work.wakeToken(),item.key==='released'?'l5:released':item.key);
    assert.deepEqual(work.page('objects','records',10,0,1,work.wakeToken(),active),[]);
    work=new TierWork(db);
    assert.deepEqual(work.page('objects','records',10,0,1,work.wakeToken(),active).map(item=>item.key),['released']);
  }finally{db.close();}
});
test('a wait page does not advance past candidates that lost the merge for this page',()=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
      CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));CREATE TABLE sessions(id TEXT PRIMARY KEY,created INTEGER);
      INSERT INTO l5_blobs VALUES(1,1);`);
    let work=new TierWork(db);const insert=db.prepare("INSERT INTO l5_names(namespace,key,blob) VALUES('objects',?,1)"),active=[];
    for(let n=0;n<70;n++){const ref=`l5:m-${String(n).padStart(3,'0')}`;active.push(ref);insert.run(ref);}
    for(let n=0;n<3;n++)insert.run(`read-${n}`);
    for(let n=0;n<8;n++)insert.run(`fresh-${n}`);
    for(const item of work.page('objects','records',10,0,128))if(!item.key.startsWith('fresh-'))
      work.defer(item,0,'read',work.wakeToken(),item.key.startsWith('read-')?`l5:a-${item.key}`:item.key);
    const first=work.page('objects','records',10,0,4,work.wakeToken(),active);
    const received=new Set(first.filter(item=>item.ready_kind==='read').map(item=>item.key));
    assert.ok(received.size>0&&received.size<3);
    for(const item of first)work.complete(item);
    work=new TierWork(db);
    const second=work.page('objects','records',10,0,4,work.wakeToken(),active);
    assert.ok(second.some(item=>item.ready_kind==='read'&&!received.has(item.key)),'a restart must not skip unreturned candidates');
  }finally{db.close();}
});
test('a deadline inside the blocked-subject walk preserves its bounded progress',()=>{
  const db=new DatabaseSync(':memory:');try{
    db.exec(`CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,modified INTEGER);
      CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,modified INTEGER,PRIMARY KEY(namespace,key));CREATE TABLE sessions(id TEXT PRIMARY KEY,created INTEGER);
      INSERT INTO l5_blobs VALUES(1,1);`);
    let work=new TierWork(db);const insert=db.prepare("INSERT INTO l5_names(namespace,key,blob) VALUES('objects',?,1)"),active=[];
    for(let n=0;n<12;n++){const ref=`l5:active-${String(n).padStart(3,'0')}`;active.push(ref);insert.run(ref);}insert.run('released');
    for(const item of work.page('objects','records',10,0,32))work.defer(item,0,'read',work.wakeToken(),item.key==='released'?'l5:released':item.key);
    let found:string|undefined;
    for(let tick=0;tick<12&&!found;tick++){
      let checks=0;try{found=work.page('objects','records',10,0,1,work.wakeToken(),active,[],()=>{
        if(++checks===3)throw new Error('deadline');})[0]?.key;}catch(error){assert.equal((error as Error).message,'deadline');}
      work=new TierWork(db);
    }
    assert.equal(found,'released','each interrupted process must resume after its completed gaps');
  }finally{db.close();}
});
