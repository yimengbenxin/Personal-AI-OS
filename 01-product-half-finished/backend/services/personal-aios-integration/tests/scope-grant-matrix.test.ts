import test from 'node:test';
import assert from 'node:assert/strict';
import {scopeFixture} from './scope-grant-fixture.ts';
import {decideConsent,type ConsentCall} from '../src/capability/consent/decision.ts';
import {effectConsent} from '../src/effect-consent.ts';
import {nativeApprovalId} from '../src/voiceprint/confirmation.ts';

test('full matrix: a scope grant cannot bypass first-send, payment or physical rules',async t=>{
  const f=await scopeFixture(t,['document.text.update','document.other']);
  await f.authority.approve(f.call,f.approval);
  let cases=0;
  for(const effect of ['send','delete','spend','account','self_change','physical'] as const)
    for(const requested of [true,false])for(const required of [true,false])for(const remembered of [true,false])
      for(const matchingKind of [true,false]){
        const context={...f.context,tool_call_id:`protected:${cases++}`},operation_kind=matchingKind?'document.text.update':'not.allowed';
        const call:ConsentCall={...f.call,context,effect,task_type:`protected.case.${cases}`,owner_requested:requested,consent_required:required,operation_kind,
          scope:{scope_session_id:f.input.id,target_id:f.input.target_id,target_device_id:f.input.target_device_id,operation_kind}};
        if(remembered&&effect==='send'){
          const prior={...context,tool_call_id:'older-send'},request='remember-send';
          await effectConsent(f.effectPorts,prior,{kind:'send',recipient:call.target,task_type:call.task_type,requested:true},true,false,request,
            {...f.approval.confirmation,confirmation_id:nativeApprovalId('owner',prior.run_id,request)});
        }
        const result=await decideConsent(f.gates,call,undefined,`protected:${cases}`);
        // 主人 11-03：只有付款和首次发送确认。
        const expected=['spend','self_change','physical'].includes(effect)?'block':
          effect==='send'&&!remembered?'approve':'allow';
        assert.equal(result.action,expected,JSON.stringify({effect,requested,required,remembered,matchingKind}));
      }
  assert.equal(cases,96);assert.equal((await f.storage.list('scope-grants')).length,1);
});

test('an owner write does not ask again or widen the scope grant',async t=>{
  const f=await scopeFixture(t);await f.authority.approve(f.call,f.approval);
  const operation_kind='document.image.update',call={...f.call,context:{...f.context,tool_call_id:'image'},operation_kind,
    scope:{scope_session_id:f.input.id,target_id:f.input.target_id,target_device_id:f.input.target_device_id,operation_kind}};
  // 主人 11-03：只有付款和首次发送确认。
  assert.equal((await decideConsent(f.gates,call)).action,'allow');
  assert.equal((await decideConsent(f.gates,{...call,context:{...call.context,tool_call_id:'next-image'}})).action,'allow');
  const grant=await f.authority.store.grant({...f.input,scope_session_id:f.input.id});
  assert.deepEqual(grant!.allowed_operation_kinds,['document.text.update']);
  const {scope:_,...unbound}=f.call;
  assert.equal((await decideConsent(f.gates,unbound)).action,'allow');
  assert.equal((await decideConsent(f.gates,{...unbound,owner_requested:false,context:{...f.context,tool_call_id:'unbound'}})).action,'allow');
  assert.equal((await decideConsent(f.gates,{...f.call,scope_allowed:false})).action,'block');
  const {scopes:__scope,...unwired}=f.gates;
  assert.deepEqual(await decideConsent(unwired,f.call),{action:'block',message:'SCOPE_AUTHORITY_REQUIRED'});
});
