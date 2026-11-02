import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {L5Layout,TIER_SCOPES} from '../src/l5-layout.ts';

async function fixture(){
  const root=await mkdtemp(join(tmpdir(),'tier-cursor-'));
  let db:DatabaseSync;let layout:L5Layout;
  const reopen=()=>{db=new DatabaseSync(join(root,'session-records.sqlite'));db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    layout=new L5Layout(root,{database:async()=>db});return layout;};
  reopen();
  return {root,get layout(){return layout;},get db(){return db;},async restart(){await layout.close();db.close();return reopen();},
    async close(){await layout.close();db.close();await rm(root,{recursive:true,force:true});}};
}
const bytes=Buffer.from('record');
for(const source of ['records','files'] as const)test(`durable ${source} pages resume, wrap and find insertions and recreated keys`,async()=>{
  const f=await fixture();try{
    const directory=join(f.root,'manifests');await mkdir(directory);
    const publish=async(key:string)=>{if(source==='records')await f.layout.put('manifests',[{key,bytes}]);
      else{await writeFile(join(directory,key),bytes);await f.layout.registerTierFile('manifests',key,bytes.length,1);}};
    const remove=async(key:string)=>{if(source==='records')await f.layout.remove([{namespace:'manifests',key}],false);
      else{await unlink(join(directory,key));await f.layout.unregisterTierFile('manifests',key);}};
    for(const key of ['b','d','f'])await publish(key);
    const first=await f.layout.tierScanPage('manifests',source,1);
    assert.deepEqual(first.entries.map(e=>e.key),['b']);
    // No acknowledgement: restart must replay exactly this bounded pending page.
    await f.restart();const replay=await f.layout.tierScanPage('manifests',source,1);
    assert.deepEqual(replay,first);await f.layout.commitTierScanPage(replay);
    await f.restart();
    await publish('a');await publish('z');await remove('d');await remove('b');await publish('b');
    const second=await f.layout.tierScanPage('manifests',source,1);
    assert.deepEqual(second.entries.map(e=>e.key),['f']);await f.layout.commitTierScanPage(second);
    await assert.rejects(f.layout.commitTierScanPage(second),/TIER_CURSOR_STALE/);
    await f.restart();const end=await f.layout.tierScanPage('manifests',source,1);
    assert.equal(end.entries.length,0);await f.layout.commitTierScanPage(end);
    const next=await f.layout.tierScanPage('manifests',source,8);
    assert.deepEqual(next.entries.map(e=>e.key),['a','b','f','z']);
  }finally{await f.close();}
});
test('file catalog registration is idempotent and layouts have independent cursors',async()=>{
  const f=await fixture();try{
    await f.layout.registerTierFile('objects','x',12,100);
    await f.layout.registerTierFile('objects','x',12,100);
    await f.layout.put('manifests',[{key:'row',bytes}]);
    const files=await f.layout.tierScanPage('objects','files',2);
    assert.deepEqual(files.entries,[{key:'x',size:12,modified:100}]);
    const rows=await f.layout.tierScanPage('manifests','records',2);
    assert.deepEqual(rows.entries.map(e=>e.key),['row']);
    await f.layout.commitTierScanPage(files);
    assert.deepEqual((await f.layout.tierScanPage('manifests','records',2)).entries,rows.entries);
  }finally{await f.close();}
});
test('pending pages retain the sweep high water while keys change before acknowledgement',async()=>{
  const f=await fixture();try{
    await f.layout.put('manifests',[{key:'b',bytes},{key:'d',bytes}]);
    const page=await f.layout.tierScanPage('manifests','records',2);
    await f.layout.remove([{namespace:'manifests',key:'b'}],false);
    await f.layout.put('manifests',[{key:'a',bytes},{key:'z',bytes}]);
    await f.restart();
    await assert.rejects(f.layout.tierScanPage('manifests','records',1),/TIER_CURSOR_PENDING_LIMIT/);
    assert.deepEqual(await f.layout.tierScanPage('manifests','records',2),page);
    await f.layout.commitTierScanPage(page);
    const end=await f.layout.tierScanPage('manifests','records',2);
    assert.deepEqual(end.entries,[]);await f.layout.commitTierScanPage(end);
    assert.deepEqual((await f.layout.tierScanPage('manifests','records',3)).entries.map(e=>e.key),['a','d','z']);
  }finally{await f.close();}
});
test('the scope frontier and the completed page commit atomically across restart',async()=>{
  const f=await fixture();try{
    await f.layout.put('manifests',[{key:'record',bytes}]);
    const first=await f.layout.tierScanPage('manifests','records',2);await f.layout.commitTierScanPage(first);
    const end=await f.layout.tierScanPage('manifests','records',2),next=TIER_SCOPES[5]!;
    f.db.exec("CREATE TRIGGER fail_walk BEFORE INSERT ON l5_tier_walk BEGIN SELECT RAISE(ABORT,'scope checkpoint fault'); END");
    await assert.rejects(f.layout.commitTierScanPage(end,next),/scope checkpoint fault/);
    await f.restart();assert.deepEqual(await f.layout.tierScanPage('manifests','records',2),end);
    assert.equal(await f.layout.tierWalkStart(),0);
    f.db.exec('DROP TRIGGER fail_walk');await f.layout.commitTierScanPage(end,next);
    await f.restart();assert.equal(await f.layout.tierWalkStart(),5);
  }finally{await f.close();}
});
