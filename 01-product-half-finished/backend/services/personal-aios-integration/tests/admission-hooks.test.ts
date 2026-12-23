import {sha256} from '../src/contracts.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const {AdmissionHooks}=await import(process.env.PAIOS_ADMISSION_HOOKS_TEST_SOURCE??'../src/admission-hooks.ts') as typeof import('../src/admission-hooks.ts');
import {PosixStorage} from '../src/storage.ts';

async function fixture(t:test.TestContext){
  const path=await mkdtemp(join(tmpdir(),'public-hooks-')),storage=new PosixStorage(path);
  t.after(()=>rm(path,{recursive:true,force:true}));
  return {storage,hooks:new AdmissionHooks(storage,'authenticated-owner-profile')};
}
const event=(hook:string,payload:object)=>({hook,payload});
const root=(session='session',turn='turn',task='root')=>({session_id:session,turn_id:turn,task_id:task});
const start=(depth:number,parent=root())=>event('subagent_start',{
  parent_session_id:parent.session_id,parent_turn_id:parent.turn_id,
  parent_subagent_id:parent.task_id==='root'?'':parent.task_id,
  child_session_id:`child-session-${depth}`,child_subagent_id:`child-${depth}`});

for(const depth of [1,2])test(`public child lineage authorizes exactly its original admission at depth ${depth}`,async t=>{
  const {hooks}=await fixture(t);
  await hooks.reserve('admission-a','session','immutable-input');
  await hooks.event(event('pre_llm_call',{...root(),input_sha256:sha256('immutable-input')}));
  let ids=root();
  for(let i=1;i<=depth;i++){
    await hooks.event(start(i,ids));ids=root(`child-session-${i}`,`child-turn-${i}`,`child-${i}`);
    await hooks.event(event('pre_llm_call',{...ids,input_sha256:sha256('delegated goal')}));
  }
  assert.equal(await hooks.resolve(ids,true),'admission-a');
  assert.deepEqual(await hooks.lineage(ids,true),{owner:'admission-a',is_child:true,child_id:`child-${depth}`,
    lineage:Array.from({length:depth},(_,i)=>`child-${i+1}`)});
  assert.equal(await hooks.resolve({...ids,session_id:'session'},true),'admission-a');
  await assert.rejects(hooks.resolve({...ids,task_id:'forged'},true),/BINDING_REQUIRED/);
});

test('concurrent reservations are matched by immutable input and never by active-run count',async t=>{
  const {hooks}=await fixture(t);
  await Promise.all([hooks.reserve('a','session-a','input-a'),hooks.reserve('b','session-b','input-b')]);
  await hooks.event(event('pre_llm_call',{...root('session-b','turn-b'),input_sha256:sha256('input-b')}));
  await hooks.event(event('pre_llm_call',{...root('session-a','turn-a'),input_sha256:sha256('input-a')}));
  assert.deepEqual(await Promise.all([hooks.resolve(root('session-a','turn-a')),hooks.resolve(root('session-b','turn-b'))]),['a','b']);
  await assert.rejects(hooks.resolve(root('session-a','unknown-turn'),true),/BINDING_REQUIRED/);
  await Promise.all([hooks.reserve('shared-a','shared','input-shared-a'),hooks.reserve('shared-b','shared','input-shared-b')]);
  await Promise.all(['a','b'].map(suffix=>hooks.event(event('pre_llm_call',{
    ...root('shared',`turn-shared-${suffix}`),input_sha256:sha256(`input-shared-${suffix}`)}))));
  assert.deepEqual(await Promise.all(['a','b'].map(suffix=>hooks.resolve(root('shared',`turn-shared-${suffix}`),true))),['shared-a','shared-b']);
  await hooks.reserve('duplicate','session-a','input-a');
  assert.equal(await hooks.event(event('pre_llm_call',{...root('session-a','new-turn'),input_sha256:sha256('input-a')})),undefined);
  await assert.rejects(hooks.resolve(root('session-a','new-turn'),true),/BINDING_REQUIRED/);
});

test('observer loss blocks effects; a matching public attempt can verify the root, but not a missing child edge',async t=>{
  const {hooks}=await fixture(t);await hooks.reserve('a','session','input');
  await assert.rejects(hooks.resolve(root(),true),/BINDING_REQUIRED/);
  await hooks.event(event('pre_api_request',{...root(),api_request_id:'opaque-attempt',input_sha256:sha256('input')}));
  assert.equal(await hooks.resolve(root(),true),'a');
  const child=root('child-session','child-turn','child');
  await hooks.event(event('pre_llm_call',{...child,input_sha256:sha256('goal')}));
  await assert.rejects(hooks.resolve(child,true),/BINDING_REQUIRED/);
});

test('compression aliases require a known turn; create acknowledgement confirms a rotated session',async t=>{
  const {hooks}=await fixture(t);await hooks.reserve('a','conversation','input');
  const ids=root('compressed-tip');
  assert.equal(await hooks.event(event('pre_llm_call',{...ids,input_sha256:sha256('input')})),undefined);
  await assert.rejects(hooks.resolve(ids,true),/BINDING_REQUIRED/);
  await hooks.accepted('a','compressed-tip');assert.equal(await hooks.resolve(ids,true),'a');
  await hooks.event(event('pre_api_request',{...ids,session_id:'next-tip',input_sha256:sha256('input')}));
  assert.equal(await hooks.resolve({...ids,session_id:'next-tip'},true),'a');
  await assert.rejects(hooks.resolve({...ids,session_id:'foreign'},true),/BINDING_REQUIRED/);
});

test('recovery retains original ownership; terminal and late evidence cannot authorize the next run',async t=>{
  const {hooks,storage}=await fixture(t);await hooks.reserve('old','session','old-input');
  await hooks.event(event('pre_llm_call',{...root(),input_sha256:sha256('old-input')}));
  await hooks.event(event('on_session_end',root()));
  const restarted=new AdmissionHooks(storage,'authenticated-owner-profile');
  await restarted.reserve('new','session','new-input');
  await restarted.event(event('pre_llm_call',{...root('session','new-turn'),input_sha256:sha256('new-input')}));
  await assert.rejects(restarted.resolve(root(),true),/TURN_ENDED/);
  assert.equal(await restarted.resolve(root()),'old');
  assert.equal(await restarted.resolve(root('session','new-turn'),true),'new');
  await assert.rejects(new AdmissionHooks(storage,'other-authenticated-profile').resolve(root()),/BINDING_REQUIRED/);
});

test('late child stop closes the child without transferring it to the next root',async t=>{
  const {hooks}=await fixture(t);await hooks.reserve('old','session','input');
  await hooks.event(event('pre_llm_call',{...root(),input_sha256:sha256('input')}));await hooks.event(start(1));
  const child=root('child-session-1','child-turn','child-1');
  await hooks.event(event('pre_llm_call',{...child,input_sha256:sha256('goal')}));
  await hooks.event(event('on_session_end',root()));await hooks.reserve('new','session','new-input');
  assert.equal(await hooks.event(event('subagent_stop',{parent_session_id:'session',parent_turn_id:'turn',
    child_session_id:'child-session-1',child_subagent_id:'child-1',child_status:'failed',duration_ms:100})),'old');
  await assert.rejects(hooks.resolve(child,true),/TURN_ENDED/);
});

test('system continuations join the original public history, never the next generation',async t=>{
  const {hooks}=await fixture(t);await hooks.reserve('old','session','original');
  await hooks.event(event('pre_llm_call',{...root(),input_sha256:sha256('original')}));
  await hooks.event(event('on_session_end',root()));
  await hooks.reserve('new','session','next-original');
  const resumed=root('session','resumed-turn');
  await hooks.event(event('pre_llm_call',{...resumed,input_sha256:sha256('child completion'),history_user_sha256:sha256('original')}));
  assert.equal(await hooks.resolve(resumed),'old');
  const foreign=root('session','unregistered-turn');
  await hooks.event(event('pre_llm_call',{...foreign,input_sha256:sha256('unregistered'),history_user_sha256:sha256('unregistered')}));
  await assert.rejects(hooks.resolve(foreign),/BINDING_REQUIRED/);
});

test('evidence received before a reservation cannot acquire a future grant',async t=>{
  const {hooks}=await fixture(t);
  await hooks.event(event('pre_llm_call',{...root(),input_sha256:sha256('future')}));
  await hooks.reserve('new','session','future');await hooks.accepted('new','session');
  await assert.rejects(hooks.resolve(root()),/BINDING_REQUIRED/);
  await hooks.reserve('old','old-session','repeated');
  await hooks.event(event('pre_llm_call',{...root('foreign-session','late'),input_sha256:sha256('repeated')}));
  await hooks.reserve('later','foreign-session','repeated');await hooks.accepted('later','foreign-session');
  await assert.rejects(hooks.resolve(root('foreign-session','late')),/BINDING_REQUIRED/);
});

test('verified immutable evidence is published once across retries and repeated observers',async t=>{
  const {storage,hooks}=await fixture(t),publish=storage.publish.bind(storage);let writes=0;
  storage.publish=async(namespace,key,data)=>{if(namespace==='admission-hooks')writes++;return publish(namespace,key,data);};
  await hooks.reserve('a','session','input');await hooks.reserve('a','session','input');
  assert.equal(writes,1);
  await hooks.accepted('a','session');assert.equal(writes,1);
  await assert.rejects(hooks.reserve('a','session','different-input'),/BINDING_CONFLICT/);
  const first=event('pre_llm_call',{...root(),input_sha256:sha256('input')});
  await hooks.event(first);const committed=writes;
  await hooks.event(first);await hooks.event(first);
  assert.equal(writes,committed+1); // The first repeat records its observed alias; later repeats reuse it.
  assert.equal(await hooks.resolve(root(),true),'a');
});

test('native completion closes only its known child across replay and restart',async t=>{
  const {hooks,storage}=await fixture(t);await hooks.reserve('owner','session','input');
  await hooks.event(event('pre_llm_call',{...root(),input_sha256:sha256('input')}));
  await hooks.event(start(1));await hooks.event(start(2));
  const first=root('child-session-1','child-turn-1','child-1'),second=root('child-session-2','child-turn-2','child-2');
  for(const child of [first,second])await hooks.event(event('pre_llm_call',{...child,input_sha256:sha256('goal')}));
  const completion={event:'subagent.complete',subagent_id:'child-1',status:'failed',timestamp:1700000000};
  await hooks.nativeChildren('owner',[completion]);await hooks.nativeChildren('owner',[completion]);
  await hooks.event(event('subagent_stop',{parent_session_id:'session',parent_turn_id:'turn',
    child_session_id:'child-session-1',child_subagent_id:'child-1',child_status:'error'}));
  await hooks.nativeChildren('owner',[completion]);
  const restarted=new AdmissionHooks(storage,'authenticated-owner-profile');
  await assert.rejects(restarted.resolve(first,true),/TURN_ENDED/);
  assert.equal(await restarted.resolve(second,true),'owner');
  await restarted.completionEnded('owner',['unknown-child'],'durable-completion');
  assert.equal(await restarted.resolve(second,true),'owner');
  await restarted.completionEnded('owner',['child-2'],'durable-completion');
  await restarted.completionEnded('owner',['child-2'],'durable-completion');
  await assert.rejects(new AdmissionHooks(storage,'authenticated-owner-profile').resolve(second,true),/TURN_ENDED/);
});

test('native interrupted completion does not close a worker before its thread returns',async t=>{
  const {hooks}=await fixture(t);await hooks.reserve('owner','session','input');
  await hooks.event(event('pre_llm_call',{...root(),input_sha256:sha256('input')}));await hooks.event(start(1));
  const child=root('child-session-1','child-turn-1','child-1');
  await hooks.event(event('pre_llm_call',{...child,input_sha256:sha256('goal')}));
  await hooks.nativeChildren('owner',[{event:'subagent.complete',subagent_id:'child-1',status:'interrupted'}]);
  assert.equal(await hooks.resolve(child,true),'owner');
  await hooks.event(event('on_session_end',{...child,interrupted:true}));
  await assert.rejects(hooks.resolve(child,true),/TURN_ENDED/);
});


test('a nested hook enriches a snapshot child without changing its identity across restart',async t=>{
  const {hooks,storage}=await fixture(t);await hooks.reserve('owner','session','input');
  await hooks.event(event('pre_llm_call',{...root(),input_sha256:sha256('input')}));await hooks.event(start(1));
  const parent=root('child-session-1','child-turn-1','child-1');
  await hooks.event(event('pre_llm_call',{...parent,input_sha256:sha256('goal')}));
  const snapshot={event:'subagent.start',subagent_id:'child-2',child_session_id:'child-session-2',timestamp:1700000000};
  await hooks.nativeChildren('owner',[snapshot]);await hooks.event(start(2,parent));
  await hooks.nativeChildren('owner',[{...snapshot,timestamp:snapshot.timestamp+0.001}]);
  const child=root('child-session-2','child-turn-2','child-2');
  await hooks.event(event('pre_llm_call',{...child,input_sha256:sha256('nested goal')}));
  const restarted=new AdmissionHooks(storage,'authenticated-owner-profile');
  assert.deepEqual((await restarted.lineage(child,true)).lineage,['child-1','child-2']);
  assert.equal((await restarted.workers('owner')).find(worker=>worker.child_id==='child-2')?.started_at,'2023-11-14T22:13:20.000Z');
  await restarted.recordStop(root(),'child-1');
  assert.equal(await restarted.stopRequested('owner',child.session_id,child.task_id),true);
  await assert.rejects(restarted.nativeChildren('owner',[{...snapshot,child_session_id:'foreign'}]),/BINDING_CONFLICT/);
});

test('admitted descendants and archive outcomes survive root completion and restart',async t=>{
  const {hooks,storage}=await fixture(t),binding={principal_id:'principal',root_raw_ref:`l5:${'a'.repeat(64)}`,
    root_session_id:'session',root_native_session_id:'session',processed_event_id:'processed',native_profile:'default' as const};
  await hooks.reserve('owner','session','input',binding);await hooks.rootRun('owner','run');
  await hooks.event(event('pre_llm_call',{...root(),input_sha256:sha256('input')}));await hooks.event(start(1));
  const parent=root('child-session-1','child-turn','child-1');
  await hooks.event(event('pre_llm_call',{...parent,input_sha256:sha256('goal')}));
  await hooks.nativeChildren('owner',[{event:'subagent.start',subagent_id:'child-2',child_session_id:'child-session-2',timestamp:1700000000}]);
  await hooks.nativeChildren('owner',[{event:'subagent.complete',subagent_id:'child-2',status:'completed',timestamp:1700000001}]);
  const incomplete=(await hooks.pendingChildren()).find(child=>child.child_id==='child-2')!;
  assert.equal(incomplete.ancestry_complete,false);
  await assert.rejects(hooks.recordChildArchive(incomplete,{status:'too_large'}),/CHILD_BINDING_REQUIRED/);
  await hooks.event(start(2,parent));await hooks.event(event('on_session_end',root()));await hooks.rootEnded('owner','completed');
  const restarted=new AdmissionHooks(storage,'authenticated-owner-profile'),pending=await restarted.pendingChildren();
  const first=pending.find(child=>child.child_id==='child-1')!,second=pending.find(child=>child.child_id==='child-2')!;
  assert.equal(first.state,'live');assert.equal(second.state,'terminal');assert.equal(second.root_terminal,true);
  assert.equal(second.parent_terminal,false);assert.equal(first.parent_terminal,true);
  assert.equal(second.started_at,'2023-11-14T22:13:20.000Z');
  assert.deepEqual(second.ancestor_raw_refs,[binding.root_raw_ref,first.raw_ref]);assert.equal(second.ancestry_complete,true);
  assert.deepEqual((await restarted.childRelations('principal',[binding.root_raw_ref])).map(child=>child.raw_ref).sort(),[first.raw_ref,second.raw_ref].sort());
  assert.deepEqual((await restarted.childRelations('principal',[first.raw_ref])).map(child=>child.raw_ref),[second.raw_ref]);
  assert.deepEqual(await restarted.childRelations('other-principal',[binding.root_raw_ref]),[]);
  assert.equal(await restarted.childRelation('principal',binding.root_raw_ref,'child-2','foreign-session'),undefined);
  await restarted.recordChildArchive(second,{status:'archived',raw_ref:second.raw_ref,archive_revision:'revision',payload_sha256:'payload'});
  await restarted.nativeChildren('owner',[{event:'subagent.complete',subagent_id:'child-1',status:'failed'}]);
  await restarted.recordChildArchive(first,{status:'too_large'});
  assert.deepEqual(await restarted.pendingChildren(),[]);
  const recovered=new AdmissionHooks(storage,'authenticated-owner-profile');
  assert.deepEqual(await recovered.pendingChildren(),[]);
  assert.deepEqual((await recovered.childRelations('principal',[binding.root_raw_ref])).map(child=>[child.child_id,child.archive?.status]).sort(),[['child-1','too_large'],['child-2','archived']]);
});

test('source_missing and attachment_unavailable drop from pending immediately and stay dropped across restart',async t=>{
  const {hooks,storage}=await fixture(t),binding={principal_id:'principal',root_raw_ref:`l5:${'c'.repeat(64)}`,
    root_session_id:'session',root_native_session_id:'session',processed_event_id:'processed',native_profile:'default' as const};
  await hooks.reserve('owner','session','input',binding);await hooks.rootRun('owner','run');
  await hooks.event(event('pre_llm_call',{...root(),input_sha256:sha256('input')}));
  await hooks.event(start(1));await hooks.event(start(2));
  await hooks.nativeChildren('owner',['child-1','child-2'].map(subagent_id=>({event:'subagent.complete',subagent_id,status:'completed'})));
  const beforeRootEnd=await hooks.pendingChildren();
  const missing=beforeRootEnd.find(child=>child.child_id==='child-1')!,unavailable=beforeRootEnd.find(child=>child.child_id==='child-2')!;
  await assert.rejects(hooks.recordChildArchive(missing,{status:'source_missing'}),/CHILD_BINDING_REQUIRED/);
  await hooks.recordChildArchive(unavailable,{status:'attachment_unavailable'});
  assert.deepEqual((await hooks.pendingChildren()).map(child=>child.child_id),['child-1']);
  await hooks.rootEnded('owner','completed');
  await hooks.recordChildArchive((await hooks.pendingChildren())[0]!,{status:'source_missing'});
  assert.deepEqual(await hooks.pendingChildren(),[]);
  const recovered=new AdmissionHooks(storage,'authenticated-owner-profile');
  assert.deepEqual(await recovered.pendingChildren(),[]);
  assert.deepEqual((await recovered.childRelations('principal',[binding.root_raw_ref])).map(child=>[child.child_id,child.archive?.status]).sort(),
    [['child-1','source_missing'],['child-2','attachment_unavailable']]);
});

test('out-of-order starts and shared root originals retain every descendant',async t=>{
  const {hooks,storage}=await fixture(t),binding={principal_id:'principal',root_raw_ref:`l5:${'b'.repeat(64)}`,
    root_session_id:'session',root_native_session_id:'session',processed_event_id:'processed',native_profile:'default' as const};
  await hooks.reserve('owner','session','input',binding);
  await hooks.nativeChildren('owner',[{event:'subagent.start',subagent_id:'nested',child_session_id:'nested-session',parent_id:'parent'}]);
  assert.equal((await hooks.pendingChildren())[0]?.ancestry_complete,false);
  await hooks.nativeChildren('owner',[{event:'subagent.start',subagent_id:'parent',child_session_id:'parent-session',parent_id:null}]);
  const children=await hooks.pendingChildren(),parent=children.find(child=>child.child_id==='parent')!,nested=children.find(child=>child.child_id==='nested')!;
  assert.equal(nested.ancestry_complete,true);assert.deepEqual(nested.ancestor_raw_refs,[binding.root_raw_ref,parent.raw_ref]);
  await hooks.reserve('other-owner','other-session','other-input',{...binding,processed_event_id:'processed-2'});
  await hooks.nativeChildren('other-owner',[{event:'subagent.start',subagent_id:'other',child_session_id:'other-child',parent_id:null}]);
  const recovered=new AdmissionHooks(storage,'authenticated-owner-profile');
  assert.deepEqual((await recovered.childRelations('principal',[binding.root_raw_ref])).map(child=>child.child_id).sort(),['nested','other','parent']);
});

test('observeSpawn settles all terminal failure statuses and ok-with-error to count 0 while keeping opaque ok undefined',async t=>{
  const {hooks}=await fixture(t);
  await hooks.reserve('owner','session','input');
  await hooks.event(event('pre_llm_call',{...root(),input_sha256:sha256('input')}));
  const statuses=['blocked','error','failed','timeout','timed_out','cancelled','rejected'] as const;
  for(const status of statuses){
    const call={...root(),tool_call_id:`fail-${status}`};
    await hooks.recordSpawn(call,1);
    const outcome=await hooks.observeSpawn({...call,status,result:{}});
    assert.equal(outcome?.count,0,`status=${status} without .error must settle count to 0`);
  }
  const okErr={...root(),tool_call_id:'ok-with-error'};
  await hooks.recordSpawn(okErr,1);
  assert.equal((await hooks.observeSpawn({...okErr,status:'ok',result:{error:'tool_failed'}}))?.count,0);
  const opaque={...root(),tool_call_id:'ok-opaque'};
  await hooks.recordSpawn(opaque,1);
  assert.equal((await hooks.observeSpawn({...opaque,status:'ok',result:{}}))?.count,undefined);
});
