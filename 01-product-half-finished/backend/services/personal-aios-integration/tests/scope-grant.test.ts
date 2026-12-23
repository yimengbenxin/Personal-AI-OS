import test from 'node:test';
import assert from 'node:assert/strict';
import {scopeFixture} from './scope-grant-fixture.ts';
import {ScopeGrants} from '../src/capability/consent/scope-decision.ts';
import {decideConsent} from '../src/capability/consent/decision.ts';
import {SCOPE_SESSION_CAP_MS} from '../../../../../capability/contracts/scope-grant.ts';

test('owner document edits need no additional confirmation and retain session boundaries after restart',async t=>{
  // 主人 11-03：只有付款和首次发送确认。
  const f=await scopeFixture(t);assert.equal((await decideConsent(f.gates,f.call)).action,'allow');
  assert.deepEqual(await f.authority.store.grant({...f.input,scope_session_id:f.input.id}),undefined);
  const restored=new ScopeGrants(f.storage,async()=> 'owner',f.now);
  await assert.rejects(restored.check(f.scopeCall),/SCOPE_SESSION_DISCONNECTED/);
  await restored.sessions.connection('owner',f.input.id,true,f.input);
  assert.deepEqual(await restored.check(f.scopeCall),{allowed:false});
  await f.authorize();
  assert.deepEqual(await restored.check(f.scopeCall),{allowed:true});
  const {request:_,...scope}=f.scopeCall.scope!;
  assert.deepEqual(await f.authority.check({...f.scopeCall,context:{...f.context,tool_call_id:'other'},target:'deck:other',scope:{...scope,target_id:'deck:other'}}),{allowed:false});
});

test('owner document selection grants only the bound live file and device',async t=>{
  const f=await scopeFixture(t),selection={principal_id:'owner',scope_session_id:f.input.id,target_id:f.input.target_id,
    target_device_id:f.input.target_device_id,selection_id:'gesture:chosen',selected_at:new Date(f.now()).toISOString()};
  await assert.rejects(f.authority.authorizeOwnerSelection(f.context,{...selection,target_device_id:'mac:other'}),/BINDING_INVALID/);
  f.principal('guest');await assert.rejects(f.authority.authorizeOwnerSelection(f.context,selection),/PRINCIPAL_MISMATCH/);
  f.principal('owner');await f.authority.sessions.connection('owner',f.input.id,false,f.input);
  await assert.rejects(f.authority.authorizeOwnerSelection(f.context,selection),/BINDING_INVALID/);
  assert.equal((await f.storage.list('scope-grants')).length,0);
  await f.authority.sessions.connection('owner',f.input.id,true,f.input);
  await f.authority.authorizeOwnerSelection(f.context,selection);
  f.advance(1);await f.authority.authorizeOwnerSelection(f.context,{...selection,selected_at:new Date(f.now()).toISOString()});
  assert.deepEqual(await f.authority.check(f.scopeCall),{allowed:true});
  await f.authority.sessions.end('owner',f.input.id,'disconnected');
  await assert.rejects(f.authority.check(f.scopeCall),/SCOPE_SESSION_ENDED/);
});

test('device, run, owner, operation and frozen request tampering cannot reuse or mint a grant',async t=>{
  const f=await scopeFixture(t);await f.authorize();
  for(const change of [
    (c:any)=>{c.scope.target_device_id='mac:other';},(c:any)=>{c.scope.scope_session_id='other';},
    (c:any)=>{c.context.session_id='other';},(c:any)=>{c.scope.operation_kind='delete';},
    (c:any)=>{c.scope.request.expires_at='2099-01-01T00:00:00Z';},(c:any)=>{c.scope.request.allowed_operation_kinds.push('delete');},
  ]){const call=structuredClone(f.scopeCall);change(call);await assert.rejects(f.authority.check(call),/SCOPE_/);}
  f.principal('intruder');await assert.rejects(f.authority.check(f.scopeCall),/SCOPE_CALL_BINDING_INVALID/);
  await assert.rejects(f.authority.prepare(f.context,'deck:demo','document.text.update','owner_data'),/PRINCIPAL_MISMATCH/);
});

test('permission is refused while disconnected; reconnect before 60s restores it, exactly 60s ends permanently',async t=>{
  const f=await scopeFixture(t);await f.authorize();
  await f.authority.sessions.connection('owner',f.input.id,false,f.input);f.advance(59000);
  await assert.rejects(f.authority.check(f.scopeCall),/SCOPE_SESSION_DISCONNECTED/);
  await f.authority.sessions.connection('owner',f.input.id,true,f.input);
  assert.deepEqual(await f.authority.check(f.scopeCall),{allowed:true});
  await f.authority.sessions.connection('owner',f.input.id,false,f.input);f.advance(30000);
  await f.authority.sessions.connection('owner',f.input.id,false,f.input);f.advance(30000);
  const restored=new ScopeGrants(f.storage,async()=> 'owner',f.now);
  assert.equal((await restored.sessions.current('owner',f.input.id))!.end_reason,'disconnected');
  await restored.sessions.connection('owner',f.input.id,true,f.input);
  await assert.rejects(restored.check(f.scopeCall),/SCOPE_SESSION_ENDED/);
});

for(const reason of ['explicit','companion_off','privacy_pause','pairing_revoked','device_paused'] as const)
  test(`${reason} expires the grant without reopening on duplicate open`,async t=>{
    const f=await scopeFixture(t);await f.authorize();
    await f.authority.sessions.end('owner',f.input.id,reason);
    assert.equal((await f.authority.sessions.open(f.input)).state,'ended');
    await assert.rejects(f.authority.check(f.scopeCall),/SCOPE_SESSION_ENDED/);
  });

test('two-hour cap is absolute and target changes end the session',async t=>{
  const f=await scopeFixture(t);await f.authorize();
  f.advance(SCOPE_SESSION_CAP_MS-1);assert.deepEqual(await f.authority.check(f.scopeCall),{allowed:true});
  f.advance(1);await assert.rejects(f.authority.check(f.scopeCall),/SCOPE_SESSION_ENDED/);
  assert.equal((await f.authority.sessions.current('owner',f.input.id))!.end_reason,'expired');
  const other=await scopeFixture(t);await other.authority.sessions.connection('owner',other.input.id,true,{...other.input,target_id:'deck:new'});
  assert.equal((await other.authority.sessions.current('owner',other.input.id))!.end_reason,'target_changed');
});

test('run binding is immutable and sessions cannot widen their operation list',async t=>{
  const f=await scopeFixture(t);await f.authority.sessions.open({...f.input,id:'scope:other'});
  await assert.rejects(f.authority.sessions.bindRun(f.context,'owner','scope:other'),/BINDING_CONFLICT/);
  await assert.rejects(f.authority.sessions.open({...f.input,allowed_operation_kinds:['document.text.update','delete']}),/SESSION_CONFLICT/);
});

test('cold recovery requires fresh same-target continuity and ends after an unproved 60-second gap',async t=>{
  const f=await scopeFixture(t);await f.authorize();f.advance(59000);
  const quick=new ScopeGrants(f.storage,async()=> 'owner',f.now);
  await assert.rejects(quick.check(f.scopeCall),/SCOPE_SESSION_DISCONNECTED/);
  await quick.sessions.connection('owner',f.input.id,true,f.input);
  assert.deepEqual(await quick.check(f.scopeCall),{allowed:true});
  f.advance(60000);const late=new ScopeGrants(f.storage,async()=> 'owner',f.now);
  assert.equal((await late.sessions.connection('owner',f.input.id,true,f.input)).end_reason,'disconnected');
  await assert.rejects(late.check(f.scopeCall),/SCOPE_SESSION_ENDED/);
});

test('failed end persistence blocks permission immediately and flushes the end after storage recovers',async t=>{
  const f=await scopeFixture(t);await f.authorize();
  const replace=f.storage.replace.bind(f.storage);let broken=true;
  t.mock.method(f.storage,'replace',async(...args:Parameters<typeof replace>)=>{if(broken)throw Error('fixture disk failure');await replace(...args);});
  await assert.rejects(f.authority.sessions.end('owner',f.input.id),/disk failure/);
  await assert.rejects(f.authority.check(f.scopeCall),/disk failure/);
  await assert.rejects(f.authority.sessions.connection('owner',f.input.id,true,f.input),/disk failure/);
  broken=false;assert.equal((await f.authority.sessions.current('owner',f.input.id))!.state,'ended');
  await assert.rejects(f.authority.check(f.scopeCall),/SCOPE_SESSION_ENDED/);
});

test('a recorded short disconnect resumes during a long meeting, even after a restart',async t=>{
  const f=await scopeFixture(t);await f.authorize();f.advance(3600000);
  await f.authority.sessions.connection('owner',f.input.id,false,f.input);f.advance(59000);
  const restored=new ScopeGrants(f.storage,async()=> 'owner',f.now);
  assert.equal((await restored.sessions.connection('owner',f.input.id,true,f.input)).state,'active');
  assert.deepEqual(await restored.check(f.scopeCall),{allowed:true});
});
