import test from 'node:test';
import assert from 'node:assert/strict';
import {paymentFixture} from './payment-fixture.ts';

async function ready(t:test.TestContext,checkout:'order_card'|'cashier'='order_card'){
  const f=await paymentFixture(t),request=await f.request();
  const card=await f.authority.checkpoint({intent_id:String(request.intent_id),job_id:'job-proof',seq:1,app:'千问',checkout,
    amount_fen:1660,payee:'shop-A',items:['tea'],screen_sha256:'a'.repeat(64),read_at:new Date(f.now).toISOString()});
  const id=String(card.payment_id);await f.pay(id);const grant=f.authority.store.getGrant(id)!;
  const binding={order_id:'order-A',order_namespace:'com.aliyun.tongyi',payee:'shop-A',amount_fen:1660,
    item_identity:[['sku','tea-A'],['quantity','1']]};
  const first={grant_id:grant.grant_id,step:1,read_amount_fen:1660,screen_sha256:'b'.repeat(64),order_binding:binding};
  const proof={state:'unpaid',scope:'current_order',transition:'order_card_to_cashier',signs:['支付状态：未支付'],read_at:new Date(f.now).toISOString()};
  const second={...first,step:2,screen_sha256:'c'.repeat(64),non_debit:proof};
  return {f,id,first,second};
}

test('one payment confirmation admits the original amount and replays both steps after restart',async t=>{
  const {f,id,first,second}=await ready(t);
  await assert.rejects(f.authority.tap(id,{...first,read_amount_fen:1661}),/PAYMENT_AMOUNT_MISMATCH/);
  assert.deepEqual(await f.authority.tap(id,first),{ok:true});f.setNow(f.now+f.config.grant_ttl_s*1000+1);f.reopen();
  const ack={ok:true,non_debit_admitted:true};assert.deepEqual(await f.authority.tap(id,second),ack);
  f.reopen();assert.deepEqual(await f.authority.tap(id,second),ack);
  await assert.rejects(f.authority.tap(id,{...second,step:3}),/PAYMENT_TAP_LIMIT/);
});

test('executor result, abort and cancellation enums also reject array/object coercion',async t=>{
  const {f,id,first}=await ready(t);await f.authority.tap(id,first);const grant=f.authority.store.getGrant(id)!,events=f.authority.store.events(id);
  for(const outcome of [['paid'],{value:'paid'}])await assert.rejects(f.authority.result(id,{grant_id:grant.grant_id,outcome,signs:[],screen_sha256:'d'.repeat(64)}),{code:'PAYMENT_AMOUNT_INVALID',status:400});
  for(const reason of [['JOB_CANCELLED'],{value:'JOB_CANCELLED'}])await assert.rejects(f.authority.abort(id,{grant_id:grant.grant_id,reason}),{code:'PAYMENT_AMOUNT_INVALID',status:400});
  for(const outcome of [['done'],{value:'done'}])await assert.rejects(f.authority.orderCancel(id,{outcome}),{code:'PAYMENT_AMOUNT_INVALID',status:400});
  assert.deepEqual(f.authority.store.getGrant(id),grant);assert.deepEqual(f.authority.store.events(id),events);assert.equal(f.authority.store.getPayment(id)!.state,'paying');
});
