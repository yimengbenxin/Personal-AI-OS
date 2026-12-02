import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {TierInventory} from '../src/tier-inventory.ts';
import {TierWork} from '../src/tier-work.ts';
import {TIER_NAMESPACES} from '../src/l5-layout.ts';

function fixture(install=true){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,size INTEGER NOT NULL,modified REAL NOT NULL);
    CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,tier_pending INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(namespace,key));
    CREATE INDEX l5_names_blob ON l5_names(blob);
    CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,size INTEGER,modified REAL,confirmed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(namespace,key));`);
  const record=(key:string,id:number,size=10,modified=10,namespace='objects')=>{
    db.prepare('INSERT OR IGNORE INTO l5_blobs VALUES(?,?,?)').run(id,size,modified);
    db.prepare('INSERT INTO l5_names(namespace,key,blob,tier_pending) VALUES(?,?,?,?)').run(namespace,key,id,work?1:0);
  };
  let work:TierWork|undefined,inventory:TierInventory|undefined;
  const start=()=>{work=new TierWork(db);inventory=new TierInventory(db,TIER_NAMESPACES);return inventory;};
  if(install)start();
  const flush=(layout:'records'|'files'='records')=>work!.page('objects',layout,Number.MAX_SAFE_INTEGER,0,1024);
  const confirm=(key:string,size:number,modified:number)=>Number(db.prepare(`UPDATE l5_tier_files SET confirmed=1
    WHERE namespace='objects' AND key=? AND size=? AND modified=?`).run(key,size,modified).changes)>0;
  return {db,record,inventory,work,start,flush,confirm};
}

test('record names, aliases, touches, replacement and deletion project on the tier tick',()=>{
  const {db,record,inventory:i,flush}=fixture();try{
    i!.advance(20,20);record('a',1);record('alias',1);
    assert.equal(i!.snapshot().hot_records,0);flush();
    assert.equal(i!.snapshot(true).hot_records,2);assert.equal(i!.snapshot().hot_bytes,20);
    assert.equal(i!.snapshot().old_records,2);
    db.exec('UPDATE l5_blobs SET modified=30 WHERE id=1');flush();
    assert.equal(i!.snapshot().old_records,0);assert.equal(i!.snapshot().oldest!.modified,30);
    db.exec("INSERT INTO l5_blobs VALUES(2,70000000,5); UPDATE l5_names SET blob=2 WHERE key='a'");flush();
    assert.equal(i!.snapshot().hot_bytes,70000010);assert.equal(i!.snapshot().oversized_records,1);
    assert.equal(i!.snapshot().old_bytes,70000000);
    db.exec("DELETE FROM l5_names WHERE key='a'");flush();
    assert.equal(i!.snapshot().hot_bytes,10);assert.equal(i!.snapshot().oversized_records,0);
    record('a',2);flush();assert.equal(i!.snapshot().hot_records,2);
    record('ignored',3,10,10,'raw-ingress');record('also-ignored',4,10,10,'session-finals');
    assert.equal(i!.snapshot().hot_records,2);
  }finally{db.close();}
});

test('record projection preserves counts across unchanged aliases and namespace changes',()=>{
  const {db,record,inventory,flush}=fixture();try{
    inventory!.advance(20,20);record('a',1);flush();
    db.exec('UPDATE l5_blobs SET modified=30 WHERE id=1');flush();
    const snapshot=inventory!.snapshot();
    db.exec("UPDATE l5_names SET blob=blob WHERE namespace='objects' AND key='a'");flush();
    assert.deepEqual(inventory!.snapshot(),snapshot);
    db.exec('UPDATE l5_blobs SET modified=modified WHERE id=1');flush();
    db.exec("UPDATE l5_names SET namespace='raw-ingress' WHERE namespace='objects' AND key='a'");flush();
    assert.equal(inventory!.snapshot().hot_records,0);
    db.exec("UPDATE l5_names SET namespace='objects' WHERE namespace='raw-ingress' AND key='a'");flush();
    assert.deepEqual(inventory!.snapshot(),snapshot,'moving between tracked and untracked namespaces preserves counts');
  }finally{db.close();}
});

test('file intents remain unconfirmed; real stat confirms only matching catalog metadata',()=>{
  const {db,inventory:i,flush,confirm}=fixture();try{
    i!.advance(20,2);db.exec("INSERT INTO l5_tier_files(namespace,key,size,modified) VALUES('objects','f',100,10)");flush('files');
    assert.equal(i!.snapshot(true).complete,false);assert.equal(i!.snapshot().unconfirmed,1);
    assert.equal(i!.snapshot().hot_records,0);
    assert.equal(confirm('f',99,10),false);
    assert.equal(confirm('f',100,10),true);flush('files');
    assert.equal(i!.snapshot(true).complete,true);assert.equal(i!.snapshot().old_bytes,100);
    db.exec("UPDATE l5_tier_files SET modified=10,confirmed=0 WHERE key='f'");flush('files');
    assert.equal(i!.snapshot().unconfirmed,1,'same metadata publication invalidates prior confirmation');
    assert.equal(confirm('f',100,10),true);flush('files');
    db.exec("UPDATE l5_tier_files SET size=101,confirmed=0 WHERE key='f'");flush('files');
    assert.equal(confirm('f',100,10),false);
    assert.equal(i!.snapshot().hot_records,0);
    db.exec("DELETE FROM l5_tier_files WHERE key='f'");flush('files');assert.equal(i!.snapshot().unconfirmed,0);
    db.exec("INSERT INTO l5_tier_files(namespace,key,size,modified) VALUES('objects','f',100,10)");flush('files');
    assert.equal(i!.snapshot(true).complete,false,'recreated intent requires stat again');
  }finally{db.close();}
});

test('absent observations are version checked and invalidated by a later source publication',()=>{
  const {db,inventory:i,work,flush}=fixture();try{
    db.exec("INSERT INTO l5_tier_files(namespace,key,size,modified) VALUES('objects','f',100,10)");
    const item=work!.page('objects','files',100,0,10)[0]!;
    assert.equal(i!.confirmAbsent({...item,version:item.version-1}),false,'a newer reservation wins over a stale observation');
    assert.equal(i!.snapshot(true).complete,false);
    assert.equal(i!.confirmAbsent(item),true);
    assert.equal(i!.snapshot(true).complete,true);assert.equal(i!.snapshot().hot_records,0);
    const restarted=new TierInventory(db,TIER_NAMESPACES);
    assert.equal(restarted.snapshot(true).complete,true,'source publication must reserve before making a name visible');
    db.exec("UPDATE l5_tier_files SET modified=10 WHERE key='f'");flush('files');
    assert.equal(restarted.snapshot(true).complete,false,'a new publication invalidates the absence observation');
  }finally{db.close();}
});

test('130 real records age in bounded pages in both directions',()=>{
  const {db,record,inventory:i,flush}=fixture();try{
    for(let n=0;n<130;n++)record(`k${n}`,n+1,10,n);
    flush();
    assert.equal(i!.snapshot().hot_records,130);assert.equal(i!.snapshot().hot_bytes,1300);
    assert.deepEqual(i!.advance(200,64),{changed:64,agesCurrent:false});
    assert.equal(i!.snapshot().old_records,64);assert.equal(i!.snapshot(true).complete,false);
    assert.deepEqual(i!.advance(200,64),{changed:64,agesCurrent:false});
    assert.deepEqual(i!.advance(200,64),{changed:2,agesCurrent:true});
    assert.equal(i!.snapshot().old_bytes,1300);
    assert.deepEqual(i!.advance(0,64),{changed:64,agesCurrent:false});
    i!.advance(0,64);assert.deepEqual(i!.advance(0,64),{changed:2,agesCurrent:true});
    assert.equal(i!.snapshot().old_records,0);assert.equal(i!.snapshot(true).complete,true);
  }finally{db.close();}
});

test('oldest remains exact while records occupy both age buckets',()=>{
  const {db,record,inventory:i,flush}=fixture();try{
    record('b',1,10,10);record('a',2,10,10);record('newer',3,10,30);flush();
    assert.equal(i!.advance(20,1).agesCurrent,false);
    assert.equal(i!.snapshot().oldest!.key,'a','ties use the physical-name order across buckets');
    for(const old of [0,1]){
      const plan=db.prepare(`EXPLAIN QUERY PLAN SELECT namespace,layout,key,modified FROM tier_inventory
        WHERE confirmed=1 AND old=? ORDER BY modified,namespace,layout,key LIMIT 1`).all(old);
      assert.ok(plan.some(row=>String(row.detail).includes('tier_inventory_age')));
      assert.ok(!plan.some(row=>String(row.detail).includes('TEMP B-TREE')));
    }
  }finally{db.close();}
});

test('bootstrap is bounded and replayable across projection reopen; live changes win',()=>{
  const {db,record,start,flush,confirm}=fixture(false);try{
    record('a',1);record('b',2);db.exec("INSERT INTO l5_tier_files(namespace,key,size,modified) VALUES('objects','f',30,5)");
    let i=start();assert.equal(i.snapshot().hot_records,0);
    assert.equal(i.bootstrap('objects','records',['a']),1);assert.equal(i.snapshot().hot_records,1);
    i=new TierInventory(db,TIER_NAMESPACES);assert.equal(i.bootstrap('objects','records',['a','b']),1);
    db.exec('UPDATE l5_blobs SET modified=50 WHERE id=1');flush();
    assert.equal(i.bootstrap('objects','records',['a']),0);
    assert.equal(i.snapshot().oldest!.key,'b');
    assert.equal(i.bootstrap('objects','files',['f']),1);assert.equal(i.snapshot(true).complete,false);
    assert.equal(confirm('f',30,5),true);flush('files');
    assert.equal(i.snapshot(false).complete,false);assert.equal(i.snapshot(true).complete,true);
  }finally{db.close();}
});

test('a touched shared blob refreshes all aliases across bounded projection pages',()=>{
  const {db,record,work,inventory,flush}=fixture();try{
    for(let n=0;n<130;n++)record(`alias-${n}`,1,10,10);
    record('unrelated',2,10,50);flush();inventory!.advance(20,256);
    assert.equal(inventory!.snapshot().old_records,130);
    db.exec('UPDATE l5_blobs SET modified=30 WHERE id=1');
    for(let n=0;n<5;n++)work!.page('objects','records',100,0,32);
    assert.equal(inventory!.snapshot().hot_records,131);
    assert.equal(inventory!.snapshot().old_records,0);
    assert.equal(inventory!.snapshot().oldest!.modified,30);
  }finally{db.close();}
});

test('rollback restores source, work projection, age threshold and aggregate together',()=>{
  const {db,record,inventory:i,flush,confirm}=fixture();try{
    record('a',1);flush();const before=i!.snapshot(true);
    db.exec('BEGIN');record('b',2);db.exec("UPDATE l5_blobs SET modified=100 WHERE id=1");
    flush();i!.advance(200,1);db.exec('ROLLBACK');assert.deepEqual(i!.snapshot(true),before);
    db.exec('BEGIN');db.exec("INSERT INTO l5_tier_files(namespace,key,size,modified) VALUES('objects','f',30,5)");
    confirm('f',30,5);flush('files');db.exec('ROLLBACK');assert.deepEqual(i!.snapshot(true),before);
  }finally{db.close();}
});
