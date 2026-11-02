import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {L5Layout} from '../src/l5-layout.ts';

for(const source of ['files','records'] as const)test(`empty ${source} sweeps write nothing and discover later publication`,async t=>{
  const root=await mkdtemp(join(tmpdir(),'tier-empty-')),db=new DatabaseSync(join(root,'session-records.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  const layout=new L5Layout(root,{database:async()=>db});
  t.after(async()=>{await layout.close();db.close();await rm(root,{recursive:true,force:true});});
  await layout.put('seed',[{key:'init',bytes:Buffer.from('schema')}]);await layout.durable();
  const changes=()=>Number(db.prepare('SELECT total_changes() AS count').get()!.count);
  let fences=0;const durable=layout.durable.bind(layout),mock=t.mock.method(layout,'durable',()=>{fences++;return durable();});
  const before=changes();let priorIdle:Awaited<ReturnType<L5Layout['tierScanPage']>>;
  for(let n=0;n<3;n++){const page=await layout.tierScanPage('manifests',source,2);
    assert.deepEqual(page.entries,[]);await layout.commitTierScanPage(page);priorIdle=page;}
  assert.equal(changes(),before,'idle scan/ack must not insert or update cursor state');
  assert.equal(fences,0,'idle scan/ack must not request a WAL durability fence');mock.mock.restore();
  if(source==='records')await layout.put('manifests',[{key:'new',bytes:Buffer.from('later')}]);
  else await layout.registerTierFile('manifests','new',5,1);
  const real=await layout.tierScanPage('manifests',source,2);assert.deepEqual(real.entries.map(e=>e.key),['new']);
  await layout.commitTierScanPage(priorIdle!);
  assert.deepEqual(await layout.tierScanPage('manifests',source,2),real,'late idle ack must not advance a newly created real page');
  await layout.commitTierScanPage(real);await assert.rejects(layout.commitTierScanPage(real),/TIER_CURSOR_STALE/);
  if(source==='records')await layout.remove([{namespace:'manifests',key:'new'}],false);else await layout.unregisterTierFile('manifests','new');
  // This empty page completes an active sweep and must retain the existing durable acknowledgement protocol.
  const terminal=await layout.tierScanPage('manifests',source,2);await layout.commitTierScanPage(terminal);
  await assert.rejects(layout.commitTierScanPage(terminal),/TIER_CURSOR_STALE/);
  const completed=changes();
  const idle=await layout.tierScanPage('manifests',source,2);await layout.commitTierScanPage(idle);
  assert.equal(changes(),completed,'completed empty cursor also takes the no-write path');
});
