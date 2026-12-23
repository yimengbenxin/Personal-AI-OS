import test from 'node:test';
import assert from 'node:assert/strict';
import {scopeFixture} from './scope-grant-fixture.ts';
import {decideConsent,type ConsentCall} from '../src/capability/consent/decision.ts';
import {decideSend} from '../src/capability/send-consent.ts';
import {nativeApprovalId} from '../src/voiceprint/confirmation.ts';

test('full matrix: a scope grant cannot bypass first-send, payment or physical rules',async t=>{
  const f=await scopeFixture(t,['document.text.update','document.other']);
  await f.authorize();
  let cases=0;
  for(const effect of ['send','delete','spend','account','self_change','physical'] as const)
    for(const requested of [true,false])for(const required of [true,false])for(const remembered of [true,false])
      for(const matchingKind of [true,false]){
        const context={...f.context,tool_call_id:`protected:${cases++}`};
        const call:ConsentCall={...f.call,context,effect,task_type:`protected.case.${cases}`,consent_required:required};
        if(remembered&&effect==='send'){
          const prior={...context,tool_call_id:'older-send'},request='remember-send';
          await decideSend(f.effectPorts,undefined,prior,{recipient:call.target,task_type:call.task_type},true,request,
            {...f.approval.confirmation,confirmation_id:nativeApprovalId('owner',prior.run_id,request)});
        }
        const result=await decideConsent(f.gates,call,undefined,`protected:${cases}`);
        // 主人 11-03：只有付款和首次发送确认。
        const expected=['spend','self_change'].includes(effect)?'block':
          effect==='send'&&!remembered?'approve':'allow';
        assert.equal(result.action,expected,JSON.stringify({effect,requested,required,remembered,matchingKind}));
      }
  assert.equal(cases,96);assert.equal((await f.storage.list('scope-grants')).length,1);
  // A3: an ended meeting scope session does not block send/spend/self_change with scope errors.
  await f.authority.sessions.end('owner',f.input.id,'explicit');
  assert.equal((await decideConsent(f.gates,{...f.call,effect:'send',task_type:'after.scope.end'},undefined,'after-end')).action,'approve');
  assert.deepEqual(await decideConsent(f.gates,{...f.call,effect:'spend'}),{action:'block',message:'LIVE_CASHIER_REQUIRED'});
  assert.deepEqual(await decideConsent(f.gates,{...f.call,effect:'self_change'}),{action:'block',message:'EXACT_RELEASE_REQUIRED'});
});

test('an owner write does not ask again or widen the scope grant',async t=>{
  const f=await scopeFixture(t);await f.authorize();
  const operation_kind='document.image.update';
  assert.deepEqual(await f.authority.check({...f.scopeCall,context:{...f.context,tool_call_id:'image'},operation_kind,
    scope:{scope_session_id:f.input.id,target_id:f.input.target_id,target_device_id:f.input.target_device_id,operation_kind}}),{allowed:false});
  // 主人 11-03：只有付款和首次发送确认。
  assert.equal((await decideConsent(f.gates,{...f.call,context:{...f.context,tool_call_id:'image'}})).action,'allow');
  const grant=await f.authority.store.grant({...f.input,scope_session_id:f.input.id});
  assert.deepEqual(grant!.allowed_operation_kinds,['document.text.update']);
  assert.equal((await decideConsent(f.gates,{...f.call,context:{...f.context,tool_call_id:'unbound'}})).action,'allow');
  assert.equal((await decideConsent(f.gates,{...f.call,scope_allowed:false})).action,'block');
});
