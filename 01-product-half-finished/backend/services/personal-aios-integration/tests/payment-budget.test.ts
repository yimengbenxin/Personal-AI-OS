import test from 'node:test';
import assert from 'node:assert/strict';
import {paymentFixture} from './payment-fixture.ts';

test('each order needs its own payment decision even when a legacy auto policy was enabled',async t=>{
  const f=await paymentFixture(t);await f.known();await f.locks();f.policy(true,true);
  const first=await f.open({initiating:f.initiating()}),second=await f.open({initiating:f.initiating()});
  await f.advance(f.config.auto.undo_s*1000);
  assert.equal((await f.authority.poll(first.payment_id)).state,'awaiting_owner');
  assert.equal((await f.authority.poll(second.payment_id)).state,'awaiting_owner');
  await f.pay(first.payment_id);await f.complete(first.payment_id);f.reopen();
  assert.equal((await f.authority.poll(second.payment_id)).state,'awaiting_owner');
  await f.unlock();await f.pay(second.payment_id);await f.complete(second.payment_id);
  assert.equal((await f.authority.poll(first.payment_id)).state,'paid');
  assert.equal((await f.authority.poll(second.payment_id)).state,'paid');
});
