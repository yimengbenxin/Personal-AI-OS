import test from 'node:test';
import assert from 'node:assert/strict';
import {scopeFixture} from './scope-grant-fixture.ts';
import {CapabilityConfirmations} from '../src/capability/consent/confirmation.ts';
import type {FrozenCall} from '../src/capability/consent/call.ts';
import {VoiceConfirmations,type ConfirmationNotifications,type ConfirmationDecisionReference} from '../src/voiceprint/confirmation.ts';
import {confirmFrozenEffect,effectConsent} from '../src/effect-consent.ts';
import {decideConsent} from '../src/capability/consent/decision.ts';
import {succeeded} from '../../../../../capability/sdk/ts/receipt.ts';

async function deferred(t:test.TestContext,prepared=false,notifications:ConfirmationNotifications={}) {
  const f=await scopeFixture(t),cards=new VoiceConfirmations(f.storage,{ttl_ms:60000,now:f.now,...notifications});
  const started=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();let executed=0;
  const frozen:FrozenCall={tool_name:'mcp__messaging__send',task_id:'demo-task',args:{target_id:'deck:demo',text:'fixture'},
    idempotency_key:'key:demo',admission:f.bound,consent:{...f.call,effect:'send'},check_with:'send_status'};
  if(prepared)frozen.preparation={input:{},resource:{snapshot:'synthetic'}};
  const ports={executionSlot:(call:FrozenCall)=>JSON.stringify([call.admission.d.principal_id,'fixture-profile',call.consent.context.run_id,call.consent.context.child_id??null,call.consent.context.tool_call_id]),executionInput:(call:FrozenCall)=>JSON.stringify(call.preparation?.input??call.args),result:async()=>undefined,physicalPreview:()=>null,gates:(call:FrozenCall,approved:boolean)=>({...f.gates,
    scopes:f.authority.forOwner(async()=> 'owner'),
    effectConsent:(context:any,effect:any,_approved?:boolean,rideOk?:boolean,requestId?:string,confirmation?:any)=>approved?
      confirmFrozenEffect(f.effectPorts,call.admission,context,effect,rideOk===true,requestId!,confirmation!):
      effectConsent(f.effectPorts,context,effect,false,false,'',undefined)}),
    execute:async()=>{executed++;started.resolve();await resume.promise;return succeeded();},
    finalize:async()=>{},receipt:async()=>{},followUp:async()=>{},error:()=>{}};
  const service=new CapabilityConfirmations(f.storage,cards,ports);
  t.after(async()=>{resume.resolve();await service.close();cards.close();});
  await service.decide(frozen);const card=cards.list('owner')[0]!;
  return {...f,service,cards,card,frozen,started,resume,executed:()=>executed};
}

test('first-send approval records consent and dispatches the frozen call once',async t=>{
  const references:ConfirmationDecisionReference[]=[],errors:unknown[]=[];
  const f=await deferred(t,false,{onDecision:reference=>{references.push(reference);throw Error('projection unavailable');},
    onNotificationError:error=>{errors.push(error);}});
  assert.equal(f.executed(),0);assert.equal((await f.storage.list('effect-consents')).length,0);
  assert.deepEqual(await f.cards.decisionReferences(),[]);
  await f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve');
  await f.started.promise;assert.equal((await f.storage.list('effect-consents')).length,1);
  assert.equal(f.executed(),1);
  assert.equal((await decideConsent(f.gates,f.frozen.consent)).action,'allow');
  f.resume.resolve();await f.service.settle(f.card);
  await f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve');
  await f.service.settle(f.card);assert.equal(f.executed(),1);
  assert.deepEqual(references,[{principal_id:'owner',confirmation_id:f.card.confirmation_id,session_id:f.card.session_id,
    processed_event_id:f.card.processed_event_id,run_id:f.card.native_run_id}]);
  assert.equal(errors.length,1);
  const restored=new VoiceConfirmations(f.storage);
  t.after(()=>restored.close());
  assert.deepEqual(await restored.decisionReferences(),references);
});

test('expired prepared confirmations retain budget until their terminal result is saved',async t=>{
  const f=await deferred(t,true),budget={scope:f.frozen.tool_name,limit:1};
  await assert.rejects(f.service.preparing('new-preparation',async()=>{},budget),/CAPABILITY_PREPARATION_LIMIT/);
  f.advance(3600001);
  await assert.rejects(f.service.preparing('new-preparation',async()=>{},budget),/CAPABILITY_PREPARATION_LIMIT/);
  await f.service.recover();
  assert.equal((await f.service.settle(f.card)).status.state,'cancelled');
  await f.service.preparing('new-preparation',async()=>{},budget);
  assert.equal(f.executed(),0);
});

test('cancel and late approve do not create a send grant or dispatch',async t=>{
  const f=await deferred(t);await f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'deny');
  assert.equal((await f.service.settle(f.card)).status.state,'cancelled');
  await assert.rejects(f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve'),/ALREADY_DECIDED/);
  assert.equal(f.executed(),0);assert.equal((await f.storage.list('effect-consents')).length,0);
});

test('approval dispatches without repeating the scope check',async t=>{
  const f=await deferred(t);await f.authority.sessions.end('owner',f.input.id,'privacy_pause');
  await f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve');
  await f.started.promise;f.resume.resolve();
  assert.equal((await f.service.settle(f.card)).status.state,'succeeded');assert.equal(f.executed(),1);
});

test('send consent storage failure cannot dispatch',async t=>{
  const f=await deferred(t),publish=f.storage.publish.bind(f.storage);
  t.mock.method(f.storage,'publish',async(namespace:string,key:string,bytes:Uint8Array)=>{
    if(namespace==='effect-consents')throw Error('fixture disk unavailable');return publish(namespace,key,bytes);
  });
  await f.service.answer(f.card.confirmation_id,{principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve');
  assert.equal((await f.service.settle(f.card)).status.state,'cancelled');
  assert.equal((await f.storage.list('effect-consents')).length,0);assert.equal(f.executed(),0);
});

test('an attempted send stays unknown after scope ends and must be checked',async t=>{
  const f=await deferred(t),{decision}=await f.cards.decide(f.card.confirmation_id,
    {principal_id:'owner',device_id:'mac:demo',device_type:'mac'},'approve');
  assert.equal((await decideConsent(f.gates,f.frozen.consent,{request_id:f.card.approval_request_id!,confirmation:decision.confirmation!})).action,'allow');
  await f.storage.publish('capability-call-executions',f.card.confirmation_id,Buffer.from('{"token":"interrupted"}'));
  await f.authority.sessions.end('owner',f.input.id);
  const result=await f.service.settle(f.card);assert.equal(result.status.state,'unknown');
  assert.equal(result.values.find(row=>row.key==='idempotency_key')?.value,f.frozen.idempotency_key);
  assert.equal(result.next.check_with,'send_status');assert.equal(result.next.retry,'after_check');assert.equal(f.executed(),0);
});
