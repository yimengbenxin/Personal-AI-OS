import {scope} from './support/harness.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {meetingFixture} from './meeting-fixture.ts';
import {MeetingSession} from '../src/meeting/session.ts';
import {MeetingObservations} from '../src/meeting/observations.ts';
import {PosixStorage} from '../src/storage.ts';
import {ScopeGrants} from '../src/capability/consent/scope-decision.ts';
import {canonical,digest} from '../src/contracts.ts';
import {succeeded,to_mcp_result} from '../../../../../capability/sdk/ts/receipt.ts';

test('meeting history discovery happens once, then live reads stay within their scope',async t=>{
  const f=await meetingFixture(t),lists:string[]=[],list=f.storage.list.bind(f.storage);
  t.mock.method(f.storage,'list',async(space:string,max?:number)=>{lists.push(space);return list(space,max);});
  await f.service.tick();await f.observations.words('owner',f.workspace.scope_session_id);await f.observations.frames('owner',f.workspace.scope_session_id);
  lists.length=0;
  await f.service.tick();await f.service.execution.pending(f.workspace);
  await f.observations.words('owner',f.workspace.scope_session_id);await f.observations.frames('owner',f.workspace.scope_session_id);
  assert.deepEqual(lists.filter(space=>space.startsWith('meeting-')),[]);
});

test('idle meeting ticks do not publish timestamp-only snapshots or duplicate deck pages',async t=>{
  const f=await meetingFixture(t);
  for(let n=0;n<4;n++){f.advance(100);f.snapshot.observed_at=new Date(f.now()).toISOString();await f.service.tick();}
  assert.equal(f.actions.filter(action=>action==='presentation_snapshot').length,0);
  assert.deepEqual(await f.storage.list('meeting-snapshots'),[]);
  const read=await f.call('read_deck',{});
  assert.equal(f.actions.filter(action=>action==='presentation_snapshot').length,1);
  assert.equal((await f.storage.list('meeting-snapshots')).length,1);
  assert.ok(read.structuredContent.content.some(row=>row.key==='snapshot_ref'));
});

for(const root of ['plan','unknown operation'] as const)test(`ended meeting reclaims unused evidence and retains the ${root} reference closure after restart`,async t=>{
  const f=await meetingFixture(t,{word:'第1页改成60家店'}),invoke=f.ports.invoke;
  f.snapshot.slide_id='slide:1';f.snapshot.slide_number=1;
  f.ports.invoke=async(binding,action,args,signal)=>action==='presentation_snapshot'?{
    ...to_mcp_result(succeeded({content:[{key:'slide_snapshot',text:canonical(f.snapshot),provenance:'observed'},
      {key:'deck_outline',text:canonical({version:1,target:f.target,deck_revision:f.snapshot.deck_revision,observed_at:f.snapshot.observed_at,
        source:'document_tree',slides:[{slide_id:f.snapshot.slide_id,slide_number:1,elements:f.snapshot.elements}]}),provenance:'observed'}]})),
    content:[{type:'image',mimeType:'image/jpeg',data:f.image.toString('base64')}]} as any:invoke(binding,action,args,signal);
  const plan=await f.plan(),snapshots=await f.storage.list('meeting-snapshots'),pages=await f.storage.list('meeting-pages');
  assert.equal(snapshots.length,1);assert.equal(pages.length,1);
  for(let n=0;n<3;n++){f.advance(100);f.snapshot.observed_at=new Date(f.now()).toISOString();await f.call('read_deck',{});}
  assert.equal((await f.storage.list('meeting-snapshots')).length,4);
  if(root==='unknown operation'){
    await f.approve();f.disconnectDuringWrite();
    assert.equal((await f.call('apply_text',{plan_id:plan.plan_id,plan_sha256:plan.plan_sha256,idempotency_key:'history:unknown'})).structuredContent.status.state,'unknown');
    await f.storage.removeOriginals([{namespace:'meeting-plans',key:digest(['owner',plan.plan_id])}]);
  }
  await f.observations.end('owner',f.workspace.scope_session_id);
  await f.service.close();f.observations.close();
  const storage=new PosixStorage(f.storage.root),scopes=new ScopeGrants(storage,async()=> 'owner',f.now),observations=new MeetingObservations(storage,scopes,f.now);
  const recovered=new MeetingSession(storage,scopes,observations,f.ports,f.now);scope(t).defer(()=>recovered.close());
  await recovered.tick();await recovered.tick();
  assert.deepEqual(await storage.list('meeting-snapshots'),snapshots);
  assert.deepEqual(await storage.list('meeting-pages'),pages);
  assert.equal((await observations.words('owner',f.workspace.scope_session_id)).length,1);
  assert.equal((await observations.frames('owner',f.workspace.scope_session_id)).length,1);
  if(root==='unknown operation')assert.ok(await recovered.execution.pending(f.workspace));
});
