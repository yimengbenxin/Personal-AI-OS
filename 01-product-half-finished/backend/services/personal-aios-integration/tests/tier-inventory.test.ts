import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {TierInventory} from '../src/tier-inventory.ts';
import {TIER_NAMESPACES} from '../src/l5-layout.ts';

function fixture(install=true){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE l5_blobs(id INTEGER PRIMARY KEY,size INTEGER NOT NULL,modified REAL NOT NULL);
    CREATE TABLE l5_names(namespace TEXT,key TEXT,blob INTEGER,PRIMARY KEY(namespace,key));
    CREATE INDEX l5_names_blob ON l5_names(blob);
    CREATE TABLE l5_tier_files(namespace TEXT,key TEXT,size INTEGER,modified REAL,PRIMARY KEY(namespace,key));`);
  const record=(key:string,id:number,size=10,modified=10,namespace='objects')=>{
    db.prepare('INSERT OR IGNORE INTO l5_blobs VALUES(?,?,?)').run(id,size,modified);
    db.prepare('INSERT INTO l5_names VALUES(?,?,?)').run(namespace,key,id);
  };
  return {db,record,inventory:install?new TierInventory(db,TIER_NAMESPACES):undefined};
}

test('record names, aliases, touches, replacement and deletion project in the source transaction',()=>{
  const {db,record,inventory:i}=fixture();try{
    i!.advance(20,20);record('a',1);record('alias',1);
    assert.equal(i!.snapshot(true).hot_records,2);assert.equal(i!.snapshot().hot_bytes,20);
    assert.equal(i!.snapshot().old_records,2);
    db.exec('UPDATE l5_blobs SET modified=30 WHERE id=1');
    assert.equal(i!.snapshot().old_records,0);assert.equal(i!.snapshot().oldest!.modified,30);
    db.exec("INSERT INTO l5_blobs VALUES(2,70000000,5); UPDATE l5_names SET blob=2 WHERE key='a'");
    assert.equal(i!.snapshot().hot_bytes,70000010);assert.equal(i!.snapshot().oversized_records,1);
    assert.equal(i!.snapshot().old_bytes,70000000);
    db.exec("DELETE FROM l5_names WHERE key='a'");
    assert.equal(i!.snapshot().hot_bytes,10);assert.equal(i!.snapshot().oversized_records,0);
    record('a',2);assert.equal(i!.snapshot().hot_records,2);
    record('ignored',3,10,10,'raw-ingress');record('also-ignored',4,10,10,'session-finals');
    assert.equal(i!.snapshot().hot_records,2);
  }finally{db.close();}
});

test('record projection avoids duplicate aggregate writes and unchanged aliases',()=>{
  const {db,record,inventory}=fixture();try{
    inventory!.advance(20,20);record('a',1);
    const changes=()=>Number(db.prepare('SELECT total_changes() AS n').get()!.n);
    let before=changes();db.exec('UPDATE l5_blobs SET modified=30 WHERE id=1');
    assert.equal(changes()-before,3,'one source change and one projection change need one aggregate update');
    const snapshot=inventory!.snapshot();
    before=changes();db.exec("UPDATE l5_names SET blob=blob WHERE namespace='objects' AND key='a'");
    assert.equal(changes()-before,1,'an unchanged source alias must not rewrite its inventory');
    assert.deepEqual(inventory!.snapshot(),snapshot);
    before=changes();db.exec('UPDATE l5_blobs SET modified=modified WHERE id=1');
    assert.equal(changes()-before,1,'a repeated timestamp must not rewrite aliases');
    db.exec("UPDATE l5_names SET namespace='raw-ingress' WHERE namespace='objects' AND key='a'");
    assert.equal(inventory!.snapshot().hot_records,0);
    db.exec("UPDATE l5_names SET namespace='objects' WHERE namespace='raw-ingress' AND key='a'");
    assert.deepEqual(inventory!.snapshot(),snapshot,'moving between tracked and untracked namespaces preserves counts');
  }finally{db.close();}
});

test('file intents remain unconfirmed; real stat confirms only matching catalog metadata',()=>{
  const {db,inventory:i}=fixture();try{
    i!.advance(20,2);db.exec("INSERT INTO l5_tier_files VALUES('objects','f',100,10)");
    assert.equal(i!.snapshot(true).complete,false);assert.equal(i!.snapshot().unconfirmed,1);
    assert.equal(i!.snapshot().hot_records,0);
    assert.equal(i!.confirmFile('objects','f',99,10),false);
    assert.equal(i!.confirmFile('objects','f',100,10),true);
    assert.equal(i!.snapshot(true).complete,true);assert.equal(i!.snapshot().old_bytes,100);
    db.exec("UPDATE l5_tier_files SET modified=10 WHERE key='f'");
    assert.equal(i!.snapshot().unconfirmed,1,'same metadata publication invalidates prior confirmation');
    assert.equal(i!.confirmFile('objects','f',100,10),true);
    db.exec("UPDATE l5_tier_files SET size=101 WHERE key='f'");
    assert.equal(i!.confirmFile('objects','f',100,10),false);
    assert.equal(i!.snapshot().hot_records,0);
    db.exec("DELETE FROM l5_tier_files WHERE key='f'");assert.equal(i!.snapshot().unconfirmed,0);
    db.exec("INSERT INTO l5_tier_files VALUES('objects','f',100,10)");
    assert.equal(i!.snapshot(true).complete,false,'recreated intent requires stat again');
  }finally{db.close();}
});

test('absent observations are version checked and invalidated by a later source publication',()=>{
  const {db,inventory:i}=fixture();try{
    db.exec(`CREATE TABLE l5_tier_work(id INTEGER PRIMARY KEY,version INTEGER,namespace TEXT,layout TEXT,key TEXT);
      INSERT INTO l5_tier_files VALUES('objects','f',100,10);
      INSERT INTO l5_tier_work VALUES(1,2,'objects','files','f')`);
    const item={id:1,version:1,namespace:'objects',layout:'files' as const,key:'f',ready_at:0,ready_kind:'time' as const,wait_token:'',wait_subject:''};
    assert.equal(i!.confirmAbsent(item),false,'a newer reservation wins over a stale observation');
    assert.equal(i!.snapshot(true).complete,false);
    item.version=2;assert.equal(i!.confirmAbsent(item),true);
    assert.equal(i!.snapshot(true).complete,true);assert.equal(i!.snapshot().hot_records,0);
    const restarted=new TierInventory(db,TIER_NAMESPACES);
    assert.equal(restarted.snapshot(true).complete,true,'source publication must reserve before making a name visible');
    db.exec("UPDATE l5_tier_files SET modified=10 WHERE key='f'");
    assert.equal(restarted.snapshot(true).complete,false,'a new publication invalidates the absence observation');
  }finally{db.close();}
});

test('130 real records age in bounded pages in both directions',()=>{
  const {db,record,inventory:i}=fixture();try{
    for(let n=0;n<130;n++)record(`k${n}`,n+1,10,n);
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
  const {db,record,inventory:i}=fixture();try{
    record('b',1,10,10);record('a',2,10,10);record('newer',3,10,30);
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
  const {db,record}=fixture(false);try{
    record('a',1);record('b',2);db.exec("INSERT INTO l5_tier_files VALUES('objects','f',30,5)");
    let i=new TierInventory(db,TIER_NAMESPACES);assert.equal(i.snapshot().hot_records,0);
    assert.equal(i.bootstrap('objects','records',['a']),1);assert.equal(i.snapshot().hot_records,1);
    i=new TierInventory(db,TIER_NAMESPACES);assert.equal(i.bootstrap('objects','records',['a','b']),1);
    db.exec('UPDATE l5_blobs SET modified=50 WHERE id=1');
    assert.equal(i.bootstrap('objects','records',['a']),0);
    assert.equal(i.snapshot().oldest!.key,'b');
    assert.equal(i.bootstrap('objects','files',['f']),1);assert.equal(i.snapshot(true).complete,false);
    assert.equal(i.confirmFile('objects','f',30,5),true);
    assert.equal(i.snapshot(false).complete,false);assert.equal(i.snapshot(true).complete,true);
  }finally{db.close();}
});

test('a touched blob finds its own aliases through indexes instead of scanning the inventory',()=>{
  const {db}=fixture();try{
    const plan=db.prepare(`EXPLAIN QUERY PLAN UPDATE tier_inventory SET modified=? WHERE layout='records'
      AND (namespace,key) IN (SELECT namespace,key FROM l5_names WHERE blob=?)`).all(1,2).map(row=>String(row.detail));
    assert.ok(plan.some(line=>line.includes('l5_names_blob')),plan.join('\n'));
    assert.ok(!plan.some(line=>line.includes('SCAN tier_inventory')),plan.join('\n'));
  }finally{db.close();}
});

test('rollback restores source, work projection, age threshold and aggregate together',()=>{
  const {db,record,inventory:i}=fixture();try{
    record('a',1);const before=i!.snapshot(true);
    db.exec('BEGIN');record('b',2);db.exec("UPDATE l5_blobs SET modified=100 WHERE id=1");
    i!.advance(200,1);db.exec('ROLLBACK');assert.deepEqual(i!.snapshot(true),before);
    db.exec('BEGIN');db.exec("INSERT INTO l5_tier_files VALUES('objects','f',30,5)");
    i!.confirmFile('objects','f',30,5);db.exec('ROLLBACK');assert.deepEqual(i!.snapshot(true),before);
  }finally{db.close();}
});
