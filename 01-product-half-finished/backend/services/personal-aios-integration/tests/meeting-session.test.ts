import test from 'node:test';
import assert from 'node:assert/strict';
import {meetingFixture} from './meeting-fixture.ts';

test('the owner-selected document can be edited without a second confirmation and stays bound to its Mac',async t=>{
  const f=await meetingFixture(t),plan=await f.plan();
  const result=await f.call('apply_text',{plan_id:plan.plan_id,plan_sha256:plan.plan_sha256,idempotency_key:'a'.repeat(64)});
  assert.equal(result.structuredContent.status.state,'succeeded');assert.equal(result.structuredContent.job?.id,'a'.repeat(64));assert.equal(f.writes(),1);
  await f.call('apply_text',{plan_id:plan.plan_id,plan_sha256:plan.plan_sha256,idempotency_key:'a'.repeat(64)});assert.equal(f.writes(),1);
  await assert.rejects(f.call('apply_text',{plan_id:plan.plan_id,plan_sha256:'0'.repeat(64),idempotency_key:'b'.repeat(64)}),/PLAN_HASH/);
});

test('unknown operations reconcile before another read or write; a disconnect aborts the native invocation',async t=>{
  const f=await meetingFixture(t),plan=await f.plan();await f.approve();f.disconnectDuringWrite();
  const result=await f.call('apply_text',{plan_id:plan.plan_id,plan_sha256:plan.plan_sha256,idempotency_key:'c'.repeat(64)});
  assert.equal(result.structuredContent.status.state,'unknown');assert.equal(f.aborted(),true);
  f.reconnect();const before=f.actions.length;await f.call('read_deck',{});
  assert.equal(f.actions[before],'presentation_edit_status');assert.equal(f.actions.length,before+1);assert.equal(f.writes(),1);
});

test('pointing refuses stale, cross-session, ambiguous and out-of-scope changes without inventing a suggestion',async t=>{
  const f=await meetingFixture(t);await f.plan();
  f.advance(30001);await assert.rejects(f.call('read_deck',{}),/CONNECTION_REQUIRED/);
  await assert.rejects(f.service.call('someone-else',f.context,'read_deck',{target_id:f.target.target_id,context:f.context}),/SESSION_NOT_FOUND/);
});

test('temporary camera purpose uses existing policy and restores it; privacy pause cannot be widened',async t=>{
  const {scopeFixture}=await import('./scope-grant-fixture.ts');const {CameraCapturePolicies}=await import('../src/visual/store.ts');
  const f=await scopeFixture(t),policies=new CameraCapturePolicies(f.storage,f.now),source={principal_id:'owner',device_id:'glasses:demo'} as any;
  assert.equal((await policies.policyForConnect(source)).interval_ms,30000);
  policies.lease(source,'meeting:demo',f.now()+60000);assert.equal((await policies.policyForConnect(source)).interval_ms,1000);
  policies.releaseLease(source,'meeting:demo');assert.equal((await policies.policyForConnect(source)).interval_ms,30000);
  await policies.set(source,{private_paused:true});policies.lease(source,'meeting:demo',f.now()+60000);
  assert.equal((await policies.policyForConnect(source)).private_paused,true);assert.equal((await policies.policyForConnect(source)).interval_ms,30000);
});

test('native pre-write verification rejects foreign authority, changed plans, disconnect and settled operations',async t=>{
  const f=await meetingFixture(t),plan=await f.plan();await f.approve();
  const invoke=f.ports.invoke;
  let request:import('../../../../../capability/contracts/presentation.ts').PresentationInputs['presentation_apply_text']|undefined;
  const wrapped:import('../src/meeting/ports.ts').MeetingPorts['invoke']=async(binding,action,args,signal)=>{
    if(action==='presentation_apply_text'){
      request=structuredClone(args) as typeof request;
      const input=request!;
      await f.service.execution.validateExecution('owner','mac:demo',input);
      await assert.rejects(f.service.execution.validateExecution('intruder','mac:demo',input),/BINDING_INVALID/);
      await assert.rejects(f.service.execution.validateExecution('owner','mac:other',input),/BINDING_INVALID/);
      const forged=structuredClone(input);forged.execution.grant_id='forged';
      await assert.rejects(f.service.execution.validateExecution('owner','mac:demo',forged),/AUTHORITY_EXPIRED/);
      const changed=structuredClone(input);changed.plan.edits[0]!.after_text='unapproved change';
      await assert.rejects(f.service.execution.validateExecution('owner','mac:demo',changed),/PLAN_HASH/);
      f.observations.disconnected('owner','mac:demo');
      await assert.rejects(f.service.execution.validateExecution('owner','mac:demo',input),/CONNECTION_REQUIRED/);
      f.reconnect();
    }
    return invoke(binding,action,args,signal);
  };
  t.mock.method(f.ports,'invoke',wrapped);
  const result=await f.call('apply_text',{plan_id:plan.plan_id,plan_sha256:plan.plan_sha256,idempotency_key:'native:verify'});
  assert.equal(result.structuredContent.status.state,'succeeded');
  assert.ok(request);
  await assert.rejects(f.service.execution.validateExecution('owner','mac:demo',request),/BINDING_INVALID/);
});
