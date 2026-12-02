import assert from 'node:assert/strict';
import test from 'node:test';
import {paymentFixture} from './payment-fixture.ts';

test('I1 replay: an owner phrase captured before a card cannot authorize it when delivery is delayed',async t=>{
  const f=await paymentFixture(t);await f.known();await f.locks();f.policy(true,false);
  const prior=f.utterance();await f.advance(3001);
  const card=await f.open({initiating:f.initiating('voice')});
  await f.authority.observePayUtterance('owner',prior);
  assert.equal(f.authority.store.getPayment(card.payment_id)!.state,'awaiting_owner');
  assert.equal(f.authority.store.getGrant(card.payment_id),undefined);
  assert.equal(f.verifierCalls.pay,0);
});

test('I1 exact card binding: a phrase beginning before the new amount card is ignored; a fresh phrase can pay',async t=>{
  const f=await paymentFixture(t);await f.known();await f.locks();f.policy(true,false);
  const card=await f.open({initiating:f.initiating('voice')}),opened=f.now;
  const overlapping=f.utterance();overlapping.start_ms=opened-1;
  await f.authority.observePayUtterance('owner',overlapping);
  assert.equal(f.authority.store.getGrant(card.payment_id),undefined);
  assert.equal(f.verifierCalls.pay,0);
  await f.advance(3001);await f.authority.observePayUtterance('owner',f.utterance());
  assert.equal(f.authority.store.getGrant(card.payment_id)!.method,'voice');
});

test('auto checkpoint and recard issue exact, restart-safe cashier grants',async t=>{
  const f=await paymentFixture(t,{},true,'Asia/Taipei','auto');
  const first=await f.open({budget:2000});
  const original=await f.authority.poll(first.payment_id);
  assert.equal(original.method,'auto_switch');
  assert.equal((original.grant as {amount_fen:number}).amount_fen,1660);
  const changed=await f.authority.amountChanged(first.payment_id,{read_amount_fen:1800,payee:first.checkpoint.payee,
    items:first.checkpoint.items,screen_sha256:'b'.repeat(64)});
  const next=(changed.next as {payment_id:string}).payment_id;
  f.reopen();
  const current=await f.authority.poll(next);
  assert.equal(current.method,'auto_switch');
  assert.equal((current.grant as {amount_fen:number}).amount_fen,1800);
  assert.equal((current.grant as {payee_key:string}).payee_key,(original.grant as {payee_key:string}).payee_key);
  await assert.rejects(f.authority.tap(next,{step:1,read_amount_fen:1660,screen_sha256:'b'.repeat(64)}),/PAYMENT_AMOUNT_MISMATCH/);
  assert.deepEqual(await f.authority.tap(next,{step:1,read_amount_fen:1800,screen_sha256:'b'.repeat(64)}),{ok:true});
});
