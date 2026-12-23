import {scope} from './support/harness.ts';
import {waitForCondition} from './native-run-stream-fixture.ts';
import {ReceiptLedger} from '../src/capability/ledger.ts';
import {PosixStorage} from '../src/storage.ts';
import {succeeded,unknown as unknownReceipt} from '../../../../../capability/sdk/ts/receipt.ts';
import {cardProjection} from '../src/payment/projection.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {paymentFixture,phone,glasses,passing,signed} from './payment-fixture.ts';
import {handlePaymentExecutor} from '../src/payment/executor-api.ts';
import {PAYMENT_STATES,TERMINAL_STATES} from '../src/payment/contracts.ts';
import {PAYMENT_LIVE_LIMIT} from '../src/payment/wire-budget.ts';
import {ContractError} from '../src/contracts.ts';
import {MAC_CAPABILITIES} from '../src/source-authority.ts';
type Fixture=Awaited<ReturnType<typeof paymentFixture>>;
const state=(f:Fixture,id:string)=>f.authority.store.getPayment(id)!.state;
async function cancel(f:Fixture,id:string){const receipt=await f.authority.input(phone,{operation:'payment_decide',control_id:`cancel-${id}`,payment_id:id,decision:'cancel'});assert.ok(receipt);return receipt;}
async function ready(t:test.TestContext,auto=false){const f=await paymentFixture(t);await f.known();await f.locks();f.policy(true,auto);return f;}

test('legacy payment requests cannot be borrowed by a different request after restart',async t=>{
  const f=await paymentFixture(t),input={principal_id:'owner',run_id:'legacy-run',tool_call_id:'same-call',session_id:'session',
    processed_event_id:'legacy-event',initiating:f.initiating('text'),initiating_text:'买午饭',purpose:'午饭',app:'千问',budget_fen:1660};
  f.authority.store.insertIntent({...input,intent_id:'pi-legacy',created_at_ms:f.now,expires_at_ms:f.now+60000,state:'open',closed_reason:null});
  f.reopen();
  assert.equal((await f.authority.request(input,true)).intent_id,'pi-legacy');
  assert.equal(f.authority.store.getIntent('pi-legacy')!.child_id,undefined);
  assert.equal(f.authority.source(input.run_id,'pi-legacy',null,'owner'),true);
  assert.equal(f.authority.source(input.run_id,'pi-legacy','worker-a','owner'),true);
  const checkpoint={intent_id:'pi-legacy',job_id:'legacy-job',seq:1,app:'千问',checkout:'cashier' as const,
    amount_fen:1660,items:['午饭'],screen_sha256:'a'.repeat(64),read_at:new Date(f.now).toISOString()};
  const card=await f.authority.checkpoint(checkpoint);f.reopen();
  assert.deepEqual(await f.authority.checkpoint(checkpoint),card);
  assert.equal((f.authority.status('owner','pi-legacy').payments as {payment_id:string}[])[0]!.payment_id,card.payment_id);
  assert.equal((await f.authority.request(input,true)).intent_id,'pi-legacy');
  assert.equal(f.authority.store.getIntent('pi-legacy')!.child_id,undefined);
  assert.equal(f.authority.source(input.run_id,'pi-legacy','worker-a','owner'),false);
  assert.equal((await f.authority.request({...input,child_id:'worker-a'},true)).error_code,'PAYMENT_REQUEST_CONFLICT');
  assert.equal(f.authority.store.db.prepare('SELECT count(*) AS count FROM intents').get()!.count,1);
  assert.equal(f.authority.store.payments('pi-legacy').length,1);
  assert.deepEqual(await f.authority.request({...input,budget_fen:1800},true),{
    status:'rejected',error_code:'PAYMENT_REQUEST_CONFLICT',message:'付款请求冲突，需要重新发起'});
});

test('payment intent replay is scoped to authenticated child and preserves unknown legacy ownership',async t=>{
  const f=await paymentFixture(t),input={principal_id:'owner',run_id:'identity-run',tool_call_id:'shared-call',session_id:'session',
    processed_event_id:'identity-event',initiating:f.initiating('text'),initiating_text:'买午饭',purpose:'午饭',app:'千问',budget_fen:1660};
  const first=await f.authority.request({...input,child_id:'worker-a'},true);
  const sibling=await f.authority.request({...input,child_id:'worker-b'},true);
  assert.notEqual(first.intent_id,sibling.intent_id);
  assert.equal(f.authority.source(input.run_id,String(first.intent_id),'worker-a','owner'),true);
  assert.equal(f.authority.source(input.run_id,String(first.intent_id),'worker-a','foreign'),false);
  assert.equal(f.authority.source(input.run_id,String(first.intent_id),'worker-b','owner'),false);
  assert.equal(f.authority.source(input.run_id,String(first.intent_id),null,'owner'),false);
  assert.equal(f.authority.source(input.run_id,String(sibling.intent_id),'worker-b','owner'),true);
  assert.equal((await f.authority.request({...input,child_id:'worker-a'},true)).intent_id,first.intent_id);
  f.reopen();
  assert.equal((await f.authority.request({...input,child_id:'worker-b'},true)).intent_id,sibling.intent_id);
  assert.equal(f.authority.source(input.run_id,String(first.intent_id),'worker-a','owner'),true);
  assert.equal(f.authority.source(input.run_id,String(first.intent_id),'worker-b','owner'),false);
  assert.equal((await f.authority.request({...input,child_id:'worker-a',budget_fen:1800},true)).error_code,'PAYMENT_REQUEST_CONFLICT');
  f.authority.store.insertIntent({...input,tool_call_id:'legacy-call',intent_id:'pi-unknown-worker',created_at_ms:f.now,
    expires_at_ms:f.now+60000,state:'open',closed_reason:null});
  assert.equal((await f.authority.request({...input,tool_call_id:'legacy-call',child_id:'worker-a'},true)).error_code,'PAYMENT_REQUEST_CONFLICT');
  assert.equal(f.authority.store.db.prepare('SELECT count(*) AS count FROM intents').get()!.count,3);
});

test('payment cards reject changed amount, payee, items or delivery even after restart',async t=>{
  const f=await paymentFixture(t),card=await f.open(),checkpoint=card.checkpoint;
  for(const restarted of [false,true]){
    if(restarted)f.reopen();
    assert.equal((await f.authority.checkpoint(checkpoint)).payment_id,card.payment_id);
    for(const change of [{amount_fen:1800},{payee:'另一家店'},{items:['咖啡']},{delivery:'另一地址'}])
      await assert.rejects(f.authority.checkpoint({...checkpoint,...change}),{code:'PAYMENT_CHECKPOINT_CONFLICT',status:409});
  }
});

test('speaker model retirement clears cached voice approval while signed card still pays',async t=>{
  const f=await ready(t,true),c=await f.open({initiating:f.initiating('voice')});
  assert.equal(state(f,c.payment_id),'awaiting_owner');
  assert.equal(f.authority.store.getIntent(c.intent_id)!.initiating.verdict?.verdict,'pass');
  const dormant={...f.authority.store.policy('owner'),principal_id:'disconnected-owner'};
  f.authority.store.setPolicy(dormant);
  await f.authority.cascadeVoice('VOICEPRINT_MODEL_CHANGED');
  assert.equal(state(f,c.payment_id),'awaiting_owner');
  assert.equal(f.authority.store.getIntent(c.intent_id)!.initiating.verdict,undefined);
  assert.equal(f.authority.store.policy('owner').voice_enabled,false);
  assert.equal(f.authority.store.policy('disconnected-owner').voice_enabled,false);
  await f.advance(f.config.auto.undo_s*1000+1);
  assert.equal(f.authority.store.getGrant(c.payment_id),undefined);
  await f.pay(c.payment_id);
  assert.equal(f.authority.store.getGrant(c.payment_id)!.method,'card');
});

test('retired initiating verification cannot refill the cleared cache after model approval',async t=>{
  const f=await ready(t);let finish!:(value:typeof passing)=>void;
  f.deferInitiating(new Promise(resolve=>{finish=resolve;}));
  const c=await f.open({initiating:f.initiating('voice')});
  await f.authority.cascadeVoice('VOICEPRINT_MODEL_CHANGED');
  finish(passing);await new Promise(setImmediate);
  assert.equal(f.authority.store.getIntent(c.intent_id)!.initiating.verdict,undefined);
  assert.equal(f.authority.store.getGrant(c.payment_id),undefined);
});

test('a signed phone payment does not require a separate terminal-unlock lease',async t=>{
  const f=await paymentFixture(t,{},false),c=await f.open();
  await f.pay(c.payment_id);assert.equal(state(f,c.payment_id),'granted');
  await f.pay(c.payment_id);
  assert.equal(f.authority.store.events(c.payment_id).filter(e=>e.kind==='grant_issued').length,1);
  const next=await f.open();
  assert.equal((await f.authority.poll(next.payment_id)).state,'awaiting_owner');
  assert.equal((await f.authority.poll(next.payment_id)).grant,undefined);
  await f.pay(next.payment_id);await f.pay(next.payment_id);
  assert.equal((await f.authority.poll(next.payment_id)).state,'granted');
  assert.equal(f.authority.store.events(next.payment_id).filter(e=>e.kind==='grant_issued').length,1);
});
test('strict settings admission: device signatures cannot change limits; expired user challenge and stale-policy replay cannot mutate policy',async t=>{
  const f=await paymentFixture(t),change={kind:'limits' as const,auto_order_fen:2500};
  const policy=f.authority.store.policy('owner'),policy_version=policy.version;
  const {nonce}=await f.authority.keys.challenge(phone,'settings');
  const statement={purpose:'settings',device_id:'phone',nonce,policy_version,change};
  const submit=(signature:ReturnType<typeof signed>)=>f.authority.input(phone,{operation:'payment_settings_set',policy_version,change,...signature});
  await assert.rejects(submit(signed(f.dev,statement)),{code:'PAYMENT_SIGNATURE_INVALID',status:403});
  assert.deepEqual(f.authority.store.policy('owner'),policy);
  const authorized=signed(f.user,statement);await submit(authorized);
  assert.equal(f.authority.store.policy('owner').limits.auto_order_fen,2500);
  const updated=f.authority.store.policy('owner');
  await assert.rejects(submit(authorized),{code:'PAYMENT_POLICY_VERSION_STALE',status:409});
  const freshNonce=(await f.authority.keys.challenge(phone,'settings')).nonce;
  const expired=signed(f.user,{...statement,nonce:freshNonce,policy_version:updated.version});
  await f.advance(f.config.challenge_ttl_s*1000);
  await assert.rejects(f.authority.input(phone,{operation:'payment_settings_set',policy_version:updated.version,change,...expired}),{code:'PAYMENT_SIGNATURE_INVALID',status:403});
  assert.deepEqual(f.authority.store.policy('owner'),updated);
});

test('owner live-card cap is atomic, counts paying, and complete snapshots retain every live ID',async t=>{
  const f=await paymentFixture(t);await f.locks();
  const cards=[];for(let n=0;n<PAYMENT_LIVE_LIMIT;n++)cards.push(await f.open());
  const first=cards[0]!;await f.pay(first.payment_id);
  await f.authority.tap(first.payment_id,{grant_id:f.authority.store.getGrant(first.payment_id)!.grant_id,step:1,read_amount_fen:1660,screen_sha256:'b'.repeat(64)});
  assert.equal(state(f,first.payment_id),'paying');
  const blocked=await f.request(),before=f.authority.store.events().length;
  await assert.rejects(f.authority.checkpoint({...first.checkpoint,intent_id:String(blocked.intent_id),job_id:'blocked-job'}),{code:'PAYMENT_CHECKPOINT_ACTIVE',status:409});
  assert.equal(f.authority.store.events().filter(e=>e.kind==='card_opened').length,PAYMENT_LIVE_LIMIT);
  assert.equal(f.authority.store.events().length,before,'refused admission changes no payment audit or live ID');
  assert.equal((await f.authority.checkpoint(first.checkpoint)).payment_id,first.payment_id,'an existing checkpoint replay needs no new slot');
  const frames:Record<string,unknown>[]=[];const stop=await f.authority.watch(phone,async frame=>{frames.push(frame);});stop();
  const snapshot=frames.find(frame=>frame.operation==='payment_cards')!;
  assert.equal(snapshot.complete,true);assert.deepEqual((snapshot.cards as {payment_id:string}[]).map(c=>c.payment_id).sort(),cards.map(c=>c.payment_id).sort());
  assert.equal(frames.find(frame=>frame.operation==='payment_approvals')!.complete,true);
  await f.authority.cancel('owner',cards.at(-1)!.intent_id);
  const requested=await Promise.all([f.request(),f.request()]);
  const raced=await Promise.allSettled(requested.map((r,n)=>f.authority.checkpoint({...first.checkpoint,intent_id:String(r.intent_id),job_id:`cap-race-${n}`})));
  assert.equal(raced.filter(r=>r.status==='fulfilled').length,1);
  assert.deepEqual(raced.filter(r=>r.status==='rejected').map(r=>({code:r.reason.code,status:r.reason.status})),[{code:'PAYMENT_CHECKPOINT_ACTIVE',status:409}]);
  const admitted=raced.find(r=>r.status==='fulfilled')! as PromiseFulfilledResult<Record<string,unknown>>;
  const changed=await f.authority.amountChanged(String(admitted.value.payment_id),{read_amount_fen:1700,payee:'一点点 南门店',items:['奶茶'],screen_sha256:'c'.repeat(64)});
  assert.ok(changed.next,'a superseding recard replaces its existing slot at capacity');
  assert.equal(f.authority.store.principalPayments('owner').filter(p=>!TERMINAL_STATES.includes(p.state)).length,PAYMENT_LIVE_LIMIT);
  const other=await f.authority.request({principal_id:'other-owner',run_id:'other-run',tool_call_id:'other-tool',session_id:'other-session',processed_event_id:'other-d',
    initiating:{...f.initiating('text'),device_id:'other-phone'},initiating_text:'买午饭',purpose:'午饭',app:'千问',budget_fen:null},true);
  assert.ok((await f.authority.checkpoint({...first.checkpoint,intent_id:String(other.intent_id),job_id:'other-job'})).payment_id,'another owner has independent capacity');
});

test('S1 I1 I2 I3 I8: card happy path, immutable authorized amount, checkpoint and decision replays',async t=>{
  const f=await paymentFixture(t),request=await f.request();
  const checkpoint={intent_id:String(request.intent_id),job_id:'happy-job',seq:1,app:'千问',checkout:'order_card' as const,
    amount_fen:1660,payee:'一点点 南门店',items:['奶茶'],screen_sha256:'a'.repeat(64),read_at:new Date(f.now).toISOString()};
  const opened=await f.authority.checkpoint(checkpoint),c={payment_id:String(opened.payment_id),intent_id:checkpoint.intent_id,checkpoint};
  assert.equal(state(f,c.payment_id),'awaiting_owner');
  assert.equal((await f.authority.poll(c.payment_id)).method,undefined);
  assert.deepEqual(await f.authority.checkpoint(c.checkpoint),await f.authority.checkpoint(c.checkpoint));
  await assert.rejects(f.authority.checkpoint({...c.checkpoint,amount_fen:1661}),/PAYMENT_CHECKPOINT_CONFLICT/);
  const before=f.authority.store.getPayment(c.payment_id)!.version,wake=f.authority.poll(c.payment_id,25000,before);
  assert.equal((await f.pay(c.payment_id)).ok,true);const polled=await wake;assert.equal(polled.state,'granted');assert.equal(polled.method,'card');
  const grant=f.authority.store.getGrant(c.payment_id)!;assert.equal(grant.amount_fen,1660);
  assert.equal((await f.pay(c.payment_id)).ok,true);assert.equal(f.authority.store.getGrant(c.payment_id)!.grant_id,grant.grant_id);
  for(const step of [1,2]){
    if(step===1)await assert.rejects(f.authority.tap(c.payment_id,{grant_id:grant.grant_id,step,read_amount_fen:1661,screen_sha256:'d'.repeat(64)}),/PAYMENT_AMOUNT_MISMATCH/);
    const tap={grant_id:grant.grant_id,step,read_amount_fen:1660,screen_sha256:'d'.repeat(64),
      order_binding:{order_id:'order-A',order_namespace:'com.aliyun.tongyi',payee:c.checkpoint.payee,amount_fen:1660,item_identity:[['sku','tea'],['quantity','1']]},
      ...(step===2?{non_debit:{state:'unpaid',scope:'current_order',transition:'order_card_to_cashier',signs:['支付状态：未支付'],read_at:new Date(f.now).toISOString()}}:{})};
    await f.authority.tap(c.payment_id,tap);await f.authority.tap(c.payment_id,tap);
  }
  await f.authority.result(c.payment_id,{grant_id:grant.grant_id,outcome:'paid',signs:['支付成功'],screen_sha256:'e'.repeat(64)});
  assert.equal(state(f,c.payment_id),'paid');assert.equal(f.authority.store.getIntent(c.intent_id)!.state,'closed');
  assert.equal((await f.authority.poll(c.payment_id)).method,'card');
  assert.equal(f.authority.store.events(c.payment_id).filter(e=>e.kind==='grant_issued').length,1);
  assert.ok(!JSON.stringify(f.updates).includes(grant.grant_id));
});
test('S2 S3 I7 I10: unsigned cancellation and expiry preserve explicit order cleanup',async t=>{
  const f=await paymentFixture(t),cancelled=await f.open();assert.equal((await cancel(f,cancelled.payment_id)).ok,true);
  assert.equal(state(f,cancelled.payment_id),'cancelled');assert.equal(f.authority.store.getPayment(cancelled.payment_id)!.order_cancel,'pending');
  await f.authority.orderCancel(cancelled.payment_id,{outcome:'done',detail:'订单已取消'});
  assert.equal(f.authority.store.getPayment(cancelled.payment_id)!.order_cancel,'done');
  const granted=await f.open();await f.pay(granted.payment_id);assert.equal((await cancel(f,granted.payment_id)).ok,true);
  assert.equal(state(f,granted.payment_id),'cancelled');assert.equal((await f.authority.poll(granted.payment_id)).grant,undefined);
  const model=await f.open();assert.equal((await f.authority.cancel('owner',model.intent_id)).status,'cancelled');
  const expired=await f.open();await f.advance(f.config.card_ttl_s*1000);assert.equal(state(f,expired.payment_id),'expired');
  assert.equal(f.authority.store.getGrant(expired.payment_id),undefined);
});
test('S4 I2 I3: changed amount supersedes old card and recard cap stops unstable checkout',async t=>{
  const f=await paymentFixture(t),c=await f.open();await f.pay(c.payment_id);let id=c.payment_id;
  for(let n=0;n<f.config.max_recards_per_intent;n++){
    const response=await f.authority.amountChanged(id,{...(f.authority.store.getGrant(id)?{grant_id:f.authority.store.getGrant(id)!.grant_id}:{}),read_amount_fen:1700+n,payee:'一点点 南门店',items:['奶茶'],screen_sha256:'b'.repeat(64)});
    assert.equal(state(f,id),'superseded');id=(response.next as {payment_id:string}).payment_id;assert.equal(state(f,id),'awaiting_owner');
  }
  await assert.rejects(f.authority.amountChanged(id,{read_amount_fen:1800,payee:'一点点 南门店',items:['奶茶'],screen_sha256:'c'.repeat(64)}),/PAYMENT_RECARD_LIMIT/);
  assert.equal(state(f,id),'failed');assert.equal(f.authority.store.getPayment(id)!.reason,'AMOUNT_UNSTABLE');
  assert.equal(f.authority.store.payments(c.intent_id).length,1+f.config.max_recards_per_intent);
});
test('S5 S6 I5: glasses voice verdict grants; two failed attempts pause auto without granting',async t=>{
  const f=await ready(t),c=await f.open({initiating:f.initiating('voice',glasses)});
  await f.authority.observePayUtterance('owner',f.utterance(glasses));assert.equal(state(f,c.payment_id),'granted');
  assert.equal((await f.authority.poll(c.payment_id)).method,'voice');
  assert.equal(f.authority.store.getGrant(c.payment_id)!.method,'voice');await f.complete(c.payment_id);
  const bad=await f.open({initiating:f.initiating('voice',glasses)});f.verdict({...passing,verdict:'fail',reason:'other_speaker'});
  for(let n=0;n<2;n++){await f.advance(3001);await f.authority.observePayUtterance('owner',f.utterance(glasses));}
  assert.equal(f.authority.store.getPayment(bad.payment_id)!.voice_attempts,2);
  assert.equal(f.authority.store.getPayment(bad.payment_id)!.reason,'VOICE_NOT_RECOGNIZED');
  assert.ok(f.authority.store.policy('owner').paused_until_ms!>f.now);assert.equal(f.authority.store.getGrant(bad.payment_id),undefined);
  await f.advance(3001);await f.authority.observePayUtterance('owner',f.utterance(glasses));
  assert.equal(f.authority.store.getPayment(bad.payment_id)!.reason,'VOICE_ATTEMPTS_EXHAUSTED');
});
test('A6 composition: D and ambient share one attempt; windows close during verification and owner forget',async t=>{
  const f=await ready(t),windows=new Map<string,Parameters<NonNullable<typeof f.ports.openPayWindow>>[1]>();
  f.ports.openPayWindow=(input,heard)=>{windows.set(input.device_id,heard);return ()=>{if(windows.get(input.device_id)===heard)windows.delete(input.device_id);};};
  const c=await f.open({initiating:f.initiating('voice')});assert.equal(windows.size,2);
  f.verdict({...passing,verdict:'uncertain'});
  const utterance=f.utterance(),heard=windows.get(phone.device_id)!;
  await f.authority.observePayUtterance('owner',utterance); // D-level producer
  heard({...utterance,text:'付吧',speaker:'owner'}); // ambient replay of that same source span
  assert.equal(f.verifierCalls.pay,1);assert.equal(f.authority.store.getPayment(c.payment_id)!.voice_attempts,1);
  assert.equal(state(f,c.payment_id),'awaiting_owner');assert.equal(windows.size,2);
  await f.advance(3001);
  let finish!:(verdict:typeof passing)=>void;
  f.deferVoice(new Promise(resolve=>{finish=resolve;}));
  const checking=f.authority.observePayUtterance('owner',f.utterance());
  await new Promise(setImmediate);
  assert.equal(state(f,c.payment_id),'verifying');assert.equal(windows.size,0);
  f.owner(false);await f.authority.cascade('owner','VOICEPRINT_FORGOTTEN');
  finish(passing);await checking;
  assert.equal(f.authority.store.policy('owner').voice_enabled,false);
  assert.equal(f.authority.store.policy('owner').auto_enabled,false);
  assert.equal(f.authority.store.getGrant(c.payment_id),undefined);assert.equal(windows.size,0);
  await cancel(f,c.payment_id);assert.equal(windows.size,0);
});
test('restart requires a fresh decision for unused legacy auto grants and never repeats in-flight payments',{timeout:60000},async t=>{
  const f=await ready(t,true),queued=await f.open({initiating:f.initiating()}),unused=await f.open({initiating:f.initiating()});
  f.authority.store.updatePayment(queued.payment_id,{state:'auto_pending',auto_at_ms:f.now+1000});
  f.authority.store.updatePayment(unused.payment_id,{state:'granted',method:'auto',decision:'pay',decided_by_device:'phone'});
  f.authority.store.insertGrant({grant_id:'old-0',payment_id:unused.payment_id,amount_fen:1660,payee_key:null,method:'auto',device_id:'phone',
    issued_at_ms:f.now,expires_at_ms:f.now+60000,taps:0,first_tap_at_ms:null});
  const notices:{event:string;state:string}[]=[],contexts:string[]=[],drained=Promise.withResolvers<void>();
  f.ports.update=async(_intent,payment,event)=>{notices.push({event,state:payment.state});};
  f.ports.context=async(_principal,text)=>{contexts.push(text);if(text==='later update')drained.resolve();};
  const payment=f.authority.store.getPayment(queued.payment_id)!,intent=f.authority.store.getIntent(queued.intent_id)!;
  const save=f.authority.store.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)');
  for(const event of ['card_opened','auto_pending'])save.run(`payment-update:${queued.payment_id}:99:${event}`,JSON.stringify({intent,payment,event,extra:{}}));
  save.run(`payment-context:${unused.payment_id}:99:granted`,JSON.stringify({principal:'owner',text:'付款授权已通过，正在付款'}));
  save.run(`payment-context:${queued.payment_id}:100:other`,JSON.stringify({principal:'owner',text:'later update'}));
  f.reopen();
  await drained.promise;
  assert.deepEqual(notices,[{event:'card_opened',state:'awaiting_owner'}]);assert.deepEqual(contexts,['later update']);
  assert.equal((await f.authority.poll(queued.payment_id)).state,'awaiting_owner');
  assert.equal((await f.authority.poll(unused.payment_id)).state,'awaiting_owner');
  assert.equal((await f.authority.poll(unused.payment_id)).grant,undefined);
  await f.unlock();await f.pay(unused.payment_id);
  await f.complete(unused.payment_id);await cancel(f,queued.payment_id);
  const started=await f.open({initiating:f.initiating()});
  f.authority.store.updatePayment(started.payment_id,{state:'paying',method:'auto',decision:'pay',decided_by_device:'phone'});
  f.authority.store.insertGrant({grant_id:'old-1',payment_id:started.payment_id,amount_fen:1660,payee_key:null,method:'auto',device_id:'phone',
    issued_at_ms:f.now,expires_at_ms:f.now+60000,taps:1,first_tap_at_ms:f.now});
  f.reopen();
  await assert.rejects(f.authority.tap(started.payment_id,{grant_id:'old-1',step:1,read_amount_fen:1660,screen_sha256:'b'.repeat(64)}),/PAYMENT_CONFIRMATION_REQUIRED/);
  assert.equal((await f.authority.result(started.payment_id,{grant_id:'old-1',outcome:'unknown',signs:[],screen_sha256:'c'.repeat(64)})).state,'outcome_unknown');
  f.reopen();assert.equal((await f.authority.poll(started.payment_id)).state,'outcome_unknown');
  assert.equal((await f.authority.poll(unused.payment_id)).state,'paid');
});
test('S13 S14 I4 I15: locked glasses voice and forbidden card actors never grant; owner scope rejects',async t=>{
  const f=await ready(t);f.terminals.wear(glasses,false);
  const c=await f.open({initiating:f.initiating('voice',glasses)});await f.authority.observePayUtterance('owner',f.utterance(glasses));
  assert.equal(f.authority.store.getPayment(c.payment_id)!.reason,'TERMINAL_LOCKED');
  for(const source of [glasses,{...phone,device_id:'watch',device_type:'watch' as const},{...phone,device_id:'mac',device_type:'mac' as const}])
    await assert.rejects(f.pay(c.payment_id,source),/PAYMENT_TERMINAL_NOT_ALLOWED/);
  assert.equal(f.authority.store.getGrant(c.payment_id),undefined);
  const source=await f.request();const intent=f.authority.store.getIntent(source.intent_id as string)!;
  assert.equal(f.authority.source(intent.run_id,intent.intent_id,null,'owner'),true);assert.equal(f.authority.source('another-run',intent.intent_id,null,'owner'),false);
  const refused=await f.request(f.initiating(),null,false);assert.equal(refused.status,'rejected');assert.equal(refused.error_code,'PAYMENT_SOURCE_NOT_OWNER');
  f.revoke(phone);await assert.rejects(f.pay(c.payment_id),/fixture device revoked/);assert.equal(f.authority.keys.registered(phone,'device'),undefined);
  assert.equal(f.authority.store.locks('owner').some(l=>l.device_id==='phone'),false);assert.equal(f.authority.store.policy('owner').voice_enabled,false);
});
test('I5 I15: inactive transport clears its lease while durable pairing keys and policy survive reconnect',async t=>{
  const f=await ready(t,true),revalidate=f.ports.revalidate;
  f.ports.revalidate=async()=>{throw Object.assign(new Error('SOURCE_BINDING_INACTIVE'),{code:'SOURCE_BINDING_INACTIVE'});};
  await assert.rejects(f.authority.input(phone,{operation:'payment_settings_get'}),/SOURCE_BINDING_INACTIVE/);
  f.ports.revalidate=revalidate;
  assert.ok(f.authority.keys.registered(phone,'device'));assert.ok(f.authority.keys.registered(phone,'user'));
  assert.equal(f.authority.store.locks('owner').find(l=>l.device_id==='phone')!.enabled,true);
  assert.equal(f.authority.store.policy('owner').auto_enabled,true);assert.equal(await f.authority.leases.valid(phone),false);
  await f.unlock();assert.equal(await f.authority.leases.valid(phone),true);
  const c=await f.open();await f.pay(c.payment_id);assert.equal(state(f,c.payment_id),'granted');
});
test('I15: paired-device revocation removes durable keys and locks once even through repeated rejection paths',async t=>{
  const f=await ready(t,true);f.revoke(phone);
  await assert.rejects(f.authority.input(phone,{operation:'payment_settings_get'}),/fixture device revoked/);
  f.authority.sourceRejected(phone,Object.assign(new Error('revoked'),{code:'PAIRED_DEVICE_REVOKED'}));
  assert.equal(f.authority.keys.registered(phone,'device'),undefined);assert.equal(f.authority.keys.registered(phone,'user'),undefined);
  assert.equal(f.authority.store.locks('owner').some(l=>l.device_id==='phone'),false);
  assert.equal(f.authority.store.policy('owner').voice_enabled,false);assert.equal(f.authority.store.policy('owner').auto_enabled,false);
  const events=f.authority.store.db.prepare("SELECT data FROM events WHERE kind='keys_revoked'").all();assert.equal(events.length,2);
});
test('A8.4 I10 I15: an offline initiating terminal still gets a card and its durable update replays on attach',async t=>{
  const f=await paymentFixture(t),requested=await f.request(),revalidate=f.ports.revalidate,update=f.ports.update;
  const checkpoint={intent_id:String(requested.intent_id),job_id:'offline-job',seq:1,app:'千问',checkout:'cashier' as const,
    amount_fen:1660,payee:'一点点',items:['奶茶'],screen_sha256:'a'.repeat(64),read_at:new Date(f.now).toISOString()};
  f.ports.revalidate=async()=>{throw Object.assign(new Error('SOURCE_BINDING_INACTIVE'),{code:'SOURCE_BINDING_INACTIVE'});};
  f.ports.update=async()=>{throw new Error('fixture update offline');};
  await assert.rejects(f.authority.checkpoint(checkpoint),/fixture update offline/);
  const replay=await f.authority.checkpoint(checkpoint),payment_id=String(replay.payment_id);
  assert.equal(replay.state,'awaiting_owner');assert.equal(f.authority.store.getGrant(payment_id),undefined);
  assert.ok(f.authority.keys.registered(phone,'device'));
  f.ports.revalidate=revalidate;f.ports.update=update;const projections:Record<string,unknown>[]=[];
  await f.authority.watch({...phone},async p=>{projections.push(p);});await new Promise(resolve=>setImmediate(resolve));
  assert.ok((projections.find(p=>p.operation==='payment_cards')!.cards as Record<string,unknown>[]).some(p=>p.payment_id===payment_id));
  assert.equal(f.updates.filter(u=>u.payment_id===payment_id&&u.event==='card_opened').length,1);
});
test('S15 I3: write-ahead tap timeout is unknown and never regranted or cancelled',async t=>{
  const f=await paymentFixture(t),c=await f.open();await f.pay(c.payment_id);const g=f.authority.store.getGrant(c.payment_id)!;
  await f.authority.tap(c.payment_id,{grant_id:g.grant_id,step:1,read_amount_fen:g.amount_fen,screen_sha256:'b'.repeat(64)});
  await assert.rejects(cancel(f,c.payment_id),/PAYMENT_ALREADY_PAYING/);await f.advance(f.config.result_timeout_s*1000);
  assert.equal(state(f,c.payment_id),'outcome_unknown');await f.pay(c.payment_id);assert.equal(state(f,c.payment_id),'outcome_unknown');
  assert.equal(f.authority.store.events(c.payment_id).filter(e=>e.kind==='grant_issued').length,1);
});
test('S16 I13 I14: restart retains card/grant/tap lifecycle, voids verification/undo, staging closes snapshot',async t=>{
  for(const target of PAYMENT_STATES)await t.test(target,async t=>{
    const f=await ready(t,true),c=await f.open({initiating:f.initiating('text')});
    f.authority.store.updatePayment(c.payment_id,{state:target,auto_at_ms:target==='auto_pending'?f.now+5000:null,finished_at_ms:TERMINAL_STATES.includes(target)?f.now:null});
    if(TERMINAL_STATES.includes(target))f.authority.store.updateIntent(c.intent_id,{state:'closed',closed_reason:target});
    if(target==='granted'||target==='paying'){
      f.authority.store.insertGrant({grant_id:`grant-${target}`,payment_id:c.payment_id,amount_fen:1660,payee_key:'fixture',method:'card',device_id:'phone',issued_at_ms:f.now,expires_at_ms:f.now+60000,taps:target==='paying'?1:0,first_tap_at_ms:target==='paying'?f.now:null});
    }
    f.reopen();await f.authority.tick();
    assert.equal(state(f,c.payment_id),target==='auto_pending'||target==='verifying'?'awaiting_owner':target);
    if(target==='auto_pending')assert.equal(f.authority.store.getPayment(c.payment_id)!.reason,'AUTO_INTERRUPTED');
    await f.advance(60000);if(target==='granted')assert.equal(state(f,c.payment_id),'expired');
    await f.advance(60000);if(target==='paying')assert.equal(state(f,c.payment_id),'outcome_unknown');
    f.reopen({...f.config,staging:true});await f.authority.tick();
    if(TERMINAL_STATES.includes(target))assert.equal(state(f,c.payment_id),target);else assert.ok(TERMINAL_STATES.includes(state(f,c.payment_id)));
    if(target==='awaiting_owner')assert.equal(f.authority.store.getPayment(c.payment_id)!.reason,'STAGING_SNAPSHOT');
  });
});
test('S17 I6 I7 I15: signed settings prerequisites, invalid signature, unsigned off and voiceprint cascade',async t=>{
  const f=await paymentFixture(t);f.owner(false);
  const change={kind:'voice',enabled:true},nonce=(await f.authority.keys.challenge(phone,'settings')).nonce,policy_version=f.authority.store.policy('owner').version;
  await assert.rejects(f.authority.input(phone,{operation:'payment_settings_set',control_id:'bad-signature',change,policy_version,...signed(f.dev,{purpose:'settings',device_id:'phone',nonce,change,policy_version})}),/PAYMENT_SIGNATURE_INVALID/);
  await assert.rejects(f.settings({kind:'voice',enabled:true}),/PAYMENT_PREREQUISITE_MISSING/);
  await assert.rejects(f.settings({kind:'voice',enabled:true},false),/PAYMENT_SIGNATURE_REQUIRED/);
  assert.equal((await f.settings({kind:'auto',enabled:false},false)).ok,true);
  f.owner(true);await f.locks();assert.equal((await f.settings({kind:'voice',enabled:true})).ok,true);
  await assert.rejects(f.settings({kind:'auto',enabled:true}),/PAYMENT_CONFIRMATION_REQUIRED/);
  f.owner(false);await f.authority.cascade('owner','VOICEPRINT_FORGOTTEN');
  assert.equal(f.authority.store.policy('owner').voice_enabled,false);assert.equal(f.authority.store.policy('owner').auto_enabled,false);
});
test('S18: glasses enrolment is approval bound, consumed only on success and expires',async t=>{
  const f=await ready(t);assert.equal(await f.authority.enrolmentAllowed(glasses),false);
  const grant=async()=>f.approve(await f.authority.leases.requestApproval(glasses,'voiceprint_enrol'));
  await grant();assert.equal(await f.authority.enrolmentAllowed(glasses),true);
  await f.authority.leases.consumeEnrolment(glasses,'inconsistent');assert.equal(await f.authority.enrolmentAllowed(glasses),true);
  await f.authority.leases.consumeEnrolment(glasses,'enrolled');assert.equal(await f.authority.enrolmentAllowed(glasses),false);
  await grant();await f.advance(f.config.enrolment.grant_ttl_s*1000);await assert.rejects(f.authority.enrolmentAllowed(glasses),/VOICEPRINT_ENROL_GRANT_EXPIRED/);
  await f.authority.input(glasses,{operation:'voiceprint_enrol_request',control_id:'conversation-1',purpose:'conversation'});
  const [approval]=await f.authority.leases.approvals(phone);assert.equal(approval!.kind,'voice_enrollment');
  await f.approve(approval!.approval_id as string);
  assert.equal(await f.authority.enrolmentAllowed(glasses,'voice_enrollment'),true);
  await assert.rejects(f.authority.enrolmentAllowed(glasses),/VOICEPRINT_ENROL_GRANT_EXPIRED/,'the payment sentences stay ungranted');
  const lock:Record<string,unknown>[]=[];const stop=await f.authority.watch(glasses,async p=>{if(p.operation==='payment_lock_state')lock.push(p);});stop();
  assert.equal((lock.at(-1)!.voice_enrollment as {granted:boolean}).granted,true);assert.equal((lock.at(-1)!.enrolment as {granted:boolean}).granted,false);
});
test('S19 I10: verification abort never taps and leaves order for owner completion',async t=>{
  const f=await paymentFixture(t),c=await f.open();await f.pay(c.payment_id);
  await f.authority.abort(c.payment_id,{reason:'VERIFICATION_REQUIRED',grant_id:f.authority.store.getGrant(c.payment_id)!.grant_id});
  assert.equal(state(f,c.payment_id),'failed');assert.equal(f.authority.store.getPayment(c.payment_id)!.order_cancel,'not_needed');
  assert.equal(f.authority.store.getGrant(c.payment_id)!.taps,0);
});
test('S21: asynchronous voice result loses to card/cancel and grant-time relock',async t=>{
  const f=await ready(t);
  for(const winner of ['card','cancel','relock'] as const){
    const c=await f.open({initiating:f.initiating()});let resolve!:(value:typeof passing)=>void;
    f.deferVoice(new Promise(r=>{resolve=r;}));const verification=f.authority.observePayUtterance('owner',f.utterance());
    await waitForCondition(()=>!(state(f,c.payment_id)!=='verifying'));
    assert.equal(state(f,c.payment_id),'verifying');
    if(winner==='card')await f.pay(c.payment_id);else if(winner==='cancel')await cancel(f,c.payment_id);else await f.authority.leases.presence(phone,'locked');
    resolve(passing);await verification;f.deferVoice(undefined);
    assert.equal(state(f,c.payment_id),winner==='card'?'granted':winner==='cancel'?'cancelled':'awaiting_owner');
    if(winner==='card')await f.complete(c.payment_id);
    if(winner==='relock'){assert.equal(f.authority.store.getPayment(c.payment_id)!.reason,'TERMINAL_LOCKED');await f.pay(c.payment_id);}
    await f.advance(3001);
  }
});
test('voice grant rechecks a lock that arrives during verification',async t=>{
  const f=await ready(t),c=await f.open({initiating:f.initiating('voice',phone)});
  let release:(value:typeof passing)=>void=()=>{};
  f.deferVoice(new Promise(resolve=>{release=resolve;}));const pending=f.authority.observePayUtterance('owner',f.utterance(phone));
  await new Promise(resolve=>setImmediate(resolve));assert.equal(state(f,c.payment_id),'verifying');
  const valid=f.authority.leases.valid.bind(f.authority.leases);let locked=false;
  f.authority.leases.valid=async(...args:Parameters<typeof valid>)=>{
    const snapshot=await valid(...args);
    if(snapshot&&!locked){locked=true;await f.authority.leases.presence(phone,'locked');}
    return snapshot;
  };
  release(passing);await pending;
  assert.equal(locked,true);assert.equal(state(f,c.payment_id),'awaiting_owner');assert.equal(f.authority.store.getGrant(c.payment_id),undefined);
});
test('I5: source expiry during voice verification returns to the card and surfaces the source error',async t=>{
  const f=await ready(t),c=await f.open({initiating:f.initiating('voice',phone)});let release:(value:typeof passing)=>void=()=>{};
  f.deferVoice(new Promise(resolve=>{release=resolve;}));const pending=f.authority.observePayUtterance('owner',f.utterance(phone));
  await new Promise(resolve=>setImmediate(resolve));assert.equal(state(f,c.payment_id),'verifying');
  f.ports.revalidate=async()=>{throw Object.assign(new Error('SOURCE_BINDING_INACTIVE'),{code:'SOURCE_BINDING_INACTIVE'});};
  release(passing);await assert.rejects(pending,/SOURCE_BINDING_INACTIVE/);
  assert.equal(state(f,c.payment_id),'awaiting_owner');assert.equal(f.authority.store.getPayment(c.payment_id)!.reason,'TERMINAL_LOCKED');
  assert.equal(f.authority.store.getGrant(c.payment_id),undefined);assert.ok(f.authority.keys.registered(phone,'device'));
});
test('executor HTTP fixture authenticates checkpoints and polls the authoritative method through paid',async t=>{
  const f=await paymentFixture(t),key='fixture-executor-secret-32-bytes-long',server=createServer((req,res)=>{void handlePaymentExecutor(req,res,f.authority,key,32768);});
  server.listen(0,'127.0.0.1');await once(server,'listening');scope(t).defer(()=>new Promise<void>(r=>server.close(()=>r())));
  const address=server.address();assert.ok(address&&typeof address!=='string');const url=`http://127.0.0.1:${address.port}/internal/payment/executor/checkpoints`;
  const c=await f.open(),send=(token:string)=>fetch(url,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(c.checkpoint)});
  const denied=await send('wrong');assert.equal(denied.status,401);assert.equal((await denied.json() as {error_code:string}).error_code,'PAYMENT_EXECUTOR_AUTH_REQUIRED');
  const accepted=await send(key);assert.equal(accepted.status,200);assert.equal((await accepted.json() as {payment_id:string}).payment_id,c.payment_id);
  const collision=await fetch(url,{method:'POST',headers:{authorization:`Bearer ${key}`,'content-type':'application/json'},body:JSON.stringify({...c.checkpoint,amount_fen:1800})});
  assert.equal(collision.status,409);assert.deepEqual(await collision.json(),{error_code:'PAYMENT_CHECKPOINT_CONFLICT',message:'付款请求冲突，需要重新发起'});
  const poll=async()=>{const response=await fetch(url.replace('/checkpoints',`/payments/${c.payment_id}`),{headers:{authorization:`Bearer ${key}`}});
    assert.equal(response.status,200);return await response.json() as Record<string,unknown>;};
  assert.equal((await poll()).method,undefined);
  await f.pay(c.payment_id);const granted=await poll();assert.equal(granted.state,'granted');assert.equal(granted.method,'card');assert.ok(granted.grant);
  await f.complete(c.payment_id);const paid=await poll();assert.equal(paid.state,'paid');assert.equal(paid.method,'card');assert.equal(paid.grant,undefined);
});

test('an approved payment remains executable after its card deadline',async t=>{
  const f=await paymentFixture(t,{card_ttl_s:2}),c=await f.open(),opened=f.now;
  f.setNow(opened+1999);await f.pay(c.payment_id);
  f.setNow(opened+2001);assert.equal((await f.authority.poll(c.payment_id)).state,'granted');
  await f.authority.tap(c.payment_id,{step:1,read_amount_fen:1660,screen_sha256:'a'.repeat(64)});
  assert.equal(state(f,c.payment_id),'paying');
});
test('I10: failed notification cannot stop the timer from expiring the next card',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=await paymentFixture(t,{card_ttl_s:1}),first=await f.open(),opened=f.now;
  f.setNow(opened+500);t.mock.timers.tick(500);const next=await f.open();let fail=false;
  await f.authority.watch(phone,async()=>{if(fail)throw Error('fixture disconnected notification');});fail=true;
  const drain=async()=>{for(let n=0;n<5;n++)await new Promise<void>(resolve=>setImmediate(resolve));};
  f.setNow(opened+1000);t.mock.timers.tick(500);await drain();
  assert.equal(state(f,first.payment_id),'expired');assert.equal(state(f,next.payment_id),'awaiting_owner');
  f.setNow(opened+1500);t.mock.timers.tick(500);await drain();assert.equal(state(f,next.payment_id),'expired');
});
test('I10: a pending owner lookup does not block another card deadline or executor poll',{timeout:60000},async t=>{
  const f=await ready(t),voice=await f.open({initiating:f.initiating()}),card=await f.open();
  let release!:(value:{live:boolean;phone_app:boolean;glasses:boolean})=>void;
  const started=Promise.withResolvers<void>();
  f.ports.owner=()=>new Promise(resolve=>{release=resolve;started.resolve();});
  const checking=f.authority.observePayUtterance('owner',f.utterance());await started.promise;
  f.setNow(f.authority.store.getPayment(card.payment_id)!.expires_at_ms);
  try{assert.equal((await f.authority.poll(card.payment_id)).state,'expired');assert.equal(state(f,voice.payment_id),'expired');}
  finally{release({live:true,phone_app:true,glasses:true});await checking;}
});

for(const presence of ['background','locked'] as const)test(`phone ${presence} updates its lease without auto-authorizing payment`,async t=>{
  const f=await ready(t,true),card=await f.open({initiating:f.initiating('voice',phone)});
  await f.authority.input(phone,{operation:'phone_presence',state:presence});
  assert.equal(await f.authority.leases.valid(phone),presence==='background');
  await f.advance(f.config.auto.undo_s*1000);
  assert.equal((await f.authority.poll(card.payment_id)).state,'awaiting_owner');
  assert.equal((await f.authority.poll(card.payment_id)).grant,undefined);
  if(presence==='locked')assert.ok(f.authority.store.events().some(e=>e.kind==='lease_ended'&&e.data.reason==='locked'));
});

test('I7: cancel and unsigned OFF never read a failed registry, including watcher delivery',async t=>{
  const f=await ready(t,true),card=await f.open(),projections:Record<string,unknown>[]=[];
  let delivered=Promise.withResolvers<void>();
  await f.authority.watch(phone,async p=>{projections.push(p);if(p.operation==='payment_cards')delivered.resolve();});projections.length=0;delivered=Promise.withResolvers<void>();
  let ownerReads=0;const verifierBefore={...f.verifierCalls};
  f.ports.owner=async()=>{ownerReads++;throw new Error('fixture registry load failed');};
  await cancel(f,card.payment_id);assert.equal(state(f,card.payment_id),'cancelled');
  for(const kind of ['auto','voice'] as const){
    f.policy(true,true);await f.settings({kind,enabled:false},false);
    assert.equal(f.authority.store.policy('owner')[kind==='auto'?'auto_enabled':'voice_enabled'],false);
  }
  await delivered.promise;
  assert.equal(ownerReads,0);assert.deepEqual(f.verifierCalls,verifierBefore);assert.ok(projections.some(p=>p.operation==='payment_cards'));
  assert.ok(!projections.some(p=>p.operation==='payment_settings'));
  await assert.rejects(f.authority.input(phone,{operation:'payment_settings_set',policy_version:0,change:{kind:'voice',enabled:false}}),/PAYMENT_POLICY_VERSION_STALE/);
  await assert.rejects(f.settings({kind:'voice',enabled:true}),/fixture registry load failed/);assert.equal(ownerReads,1);
});
test('I5 I6: paired glasses without lock rows block voice/auto; no-glasses exception is principal scoped',async t=>{
  const f=await paymentFixture(t,{locks:{require_glasses_lock:false}});await f.known();await f.locks();
  f.authority.store.db.prepare("DELETE FROM locks WHERE device_type='glasses'").run();
  await assert.rejects(f.settings({kind:'voice',enabled:true}),e=>{assert.deepEqual((e as {missing:string[]}).missing,['GLASSES_LOCK']);return true;});
  f.policy(true,true);const blocked=await f.open({initiating:f.initiating()});
  assert.equal(state(f,blocked.payment_id),'awaiting_owner');
  await f.authority.observePayUtterance('owner',f.utterance());assert.equal(state(f,blocked.payment_id),'awaiting_owner');
  assert.equal(f.authority.store.getPayment(blocked.payment_id)!.reason,'LOCKS_NOT_ENABLED');assert.equal(f.authority.store.getGrant(blocked.payment_id),undefined);
  await cancel(f,blocked.payment_id);f.paired([phone,{...glasses,principal_id:'foreign'}]);
  await f.settings({kind:'voice',enabled:true});
  const allowed=await f.open({initiating:f.initiating()});assert.equal(state(f,allowed.payment_id),'awaiting_owner');
  f.paired([phone,glasses]);await f.authority.observePayUtterance('owner',f.utterance());
  assert.equal(state(f,allowed.payment_id),'awaiting_owner');assert.equal(f.authority.store.getPayment(allowed.payment_id)!.reason,'LOCKS_NOT_ENABLED');
});
test('I5: newly paired glasses during voice verification are re-read before grant',async t=>{
  const f=await paymentFixture(t,{locks:{require_glasses_lock:false}});await f.known();await f.locks();
  f.authority.store.db.prepare("DELETE FROM locks WHERE device_type='glasses'").run();f.paired([phone]);f.policy(true);
  const c=await f.open({initiating:f.initiating()});let release!:(v:typeof passing)=>void;
  f.deferVoice(new Promise(resolve=>{release=resolve;}));
  let started!:()=>void;const entered=new Promise<void>(resolve=>{started=resolve;});
  const unwatch=await f.authority.watch(phone,async p=>{if(p.operation==='payment_cards'&&state(f,c.payment_id)==='verifying')started();});
  const submission=f.authority.observePayUtterance('owner',f.utterance());
  try{await Promise.race([entered,submission.then(()=>{throw new Error('verification did not start');})]);f.paired([phone,glasses]);}
  finally{release(passing);await submission;unwatch();}
  assert.equal(state(f,c.payment_id),'awaiting_owner');assert.equal(f.authority.store.getGrant(c.payment_id),undefined);
});
test('same-D revision survives; distinct call audio requires its own revision',async t=>{
  const f=await paymentFixture(t),revision='a'.repeat(64),otherRevision='b'.repeat(64);
  const d={raw_ref:'l5:'+revision,archive_revision:revision,captured_at:new Date(f.now).toISOString(),processed_event_id:'d-archive',source:{channel:'livekit',microphone_id:'phone-mic'},
    content:{transcript:'给我买午饭'},processing:{path_id:'voice_frontend'},time_range:{kind:'interval',timebase_id:'utc_epoch_ms',start_ms:f.now-2000,end_ms:f.now}} as unknown as import('../src/contracts.ts').ProcessedEvent;
  assert.equal((await f.authority.initiating(phone,d)).utterance?.archive_revision,revision);
  assert.equal((await f.authority.initiating(phone,d)).utterance?.microphone_id,'phone-mic');
  const call={...d,content:{app_event:{kind:'voice_turn',audio:{raw_ref:'l5:'+otherRevision,start_ms:f.now-2000,end_ms:f.now}}}} as unknown as import('../src/contracts.ts').ProcessedEvent;
  assert.equal((await f.authority.initiating(phone,call)).kind,'other_voice');
  (call.content as {app_event:{audio:{archive_revision?:string}}}).app_event.audio.archive_revision=otherRevision;
  assert.equal((await f.authority.initiating(phone,call)).utterance?.archive_revision,otherRevision);
});

test('pre-lock unlock request held at revalidation cannot create a post-lock approval',async t=>{
  const f=await paymentFixture(t);await f.locks();f.authority.leases.lock(glasses,'screen_off');
  const connection=f.terminals.connectionIdentity(glasses),revalidate=f.ports.revalidate;
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();let first=true;
  f.ports.revalidate=async source=>{if(first&&source.device_id===glasses.device_id){first=false;entered.resolve();await resume.promise;}return revalidate(source);};
  const pending=f.authority.input(glasses,{operation:'glasses_unlock_request',control_id:'pre-lock',lock_cycle:0});
  try {
    await entered.promise;
    await f.authority.input(glasses,{operation:'glasses_lock',control_id:'screen-off',reason:'screen_off'});
    assert.equal(f.terminals.connectionIdentity(glasses),connection);
    assert.equal(await f.authority.leases.valid(glasses),false);
    resume.resolve();await assert.rejects(pending,/APPROVAL_WEAR_CHANGED/);
    assert.deepEqual(await f.authority.leases.approvals(phone),[]);assert.equal(f.terminals.lease(glasses),undefined);
    await f.authority.input(glasses,{operation:'glasses_unlock_request',control_id:'post-lock',lock_cycle:0});
    const [fresh]=await f.authority.leases.approvals(phone);assert.ok(fresh);
    await f.approve(fresh.approval_id as string);assert.equal(await f.authority.leases.valid(glasses),true);
  }finally{resume.resolve();await pending.catch(()=>{});f.ports.revalidate=revalidate;}
});

for(const operation of ['glasses_unlock_request','glasses_lock'] as const)test(`deferred ${operation} cannot mutate a replacement connection`,async t=>{
  const f=await paymentFixture(t);await f.locks();
  const revalidate=f.ports.revalidate;let release!:()=>void,entered!:()=>void,first=true;
  const blocked=new Promise<void>(resolve=>{release=resolve;}),entry=new Promise<void>(resolve=>{entered=resolve;});
  f.ports.revalidate=async source=>{if(first&&source.device_id===glasses.device_id){first=false;entered();await blocked;}return revalidate(source);};
  const pending=f.authority.input(glasses,{operation,control_id:`stale-${operation}`,lock_cycle:0,reason:'screen_off'});
  try {
    await entry;
    f.terminals.connect(glasses,'replacement-session');f.terminals.wear(glasses,true,0);
    await f.approve(await f.authority.leases.requestApproval(glasses,'glasses_unlock',undefined,0));
    const lease=f.terminals.lease(glasses)!;assert.ok(lease);
    const approvals=await f.authority.leases.approvals(phone);
    release();await assert.rejects(pending,/APPROVAL_WEAR_CHANGED/);
    assert.deepEqual(f.terminals.lease(glasses),lease);
    assert.deepEqual(await f.authority.leases.approvals(phone),approvals);
  }finally{release();await pending.catch(()=>{});f.ports.revalidate=revalidate;}
});
test('a watcher of an ended terminal session is dropped quietly and never fails another terminal request',async t=>{
  const f=await paymentFixture(t),revalidate=f.ports.revalidate;let delivered=0;
  await f.authority.watch(glasses,async()=>{delivered++;},'ended-session');delivered=0;
  f.ports.revalidate=async s=>{if(s.device_id==='glasses')throw Object.assign(new Error('SOURCE_BINDING_INACTIVE'),{code:'SOURCE_BINDING_INACTIVE'});return revalidate(s);};
  await f.authority.cascade(phone.principal_id,'fixture');
  f.ports.revalidate=revalidate;await f.authority.cascade(phone.principal_id,'fixture');
  assert.equal(delivered,0,'the stale watcher was removed, not retried');
});


test('external checkout binds admitted quote/order/status receipts, survives restart and never grants a debit',async t=>{
  const f=await paymentFixture(t),identity={principal_id:'owner',run_id:'external-run',child_id:'worker-a',task_id:'worker-a'};
  const requested=await f.authority.request({principal_id:identity.principal_id,run_id:identity.run_id,child_id:identity.child_id,tool_call_id:'request',session_id:'session',processed_event_id:'external-event',
    initiating:f.initiating('text'),initiating_text:'买午饭',purpose:'午饭',app:'麦当劳',budget_fen:1660},true);
  const ledger=new ReceiptLedger(new PosixStorage(f.directory));f.authority.bindLedger(ledger);let serial=0;
  const admit=async(data:object,override:object={},observed=true)=>ledger.admit(identity,{child_id:identity.child_id,task_id:identity.task_id,tool_call_id:`external-${++serial}`,
    tool_name:'food_order',args:{},package:'mcd',package_version:'1.0.0',...override},{...((data as {payment_status?:string}).payment_status==='unknown'?unknownReceipt:succeeded)({values:observed?[{key:'price',value:1660,unit:'CNY_fen',provenance:'observed',source:'mcd:calculate-price.data.price',as_of:new Date(f.now).toISOString()}]:[]}),external_checkout:data});
  const quote=await admit({kind:'quote',amount:{value:'16.60',unit:'yuan'}});
  const orderData={kind:'order',merchant:'麦当劳',order_id:'order-a',amount:{value:1660,unit:'fen'},
    qr_url:'https://merchant.example/pay?token=fixture-private',quote_receipt_ref:quote.id};
  const order=await admit(orderData),intent=String(requested.intent_id);
  const dispatch={...identity,tool_call_id:order.tool_call_id};
  const occupied=await f.open();
  assert.deepEqual(await f.authority.externalQuote(dispatch,intent,quote.id,'mcd','1.0.0'),{status:'verified',amount_fen:1660});
  assert.deepEqual(await f.authority.externalQuote(dispatch,intent,quote.id,'mcd','1.0.0'),{status:'already_dispatched'});
  const competing=await f.authority.request({principal_id:identity.principal_id,run_id:identity.run_id,child_id:identity.child_id,tool_call_id:'other-request',session_id:'session',processed_event_id:'external-event',
    initiating:f.initiating('text'),initiating_text:'买午饭',purpose:'午饭',app:'麦当劳',budget_fen:1660},true);
  f.reopen();f.authority.bindLedger(ledger);
  await assert.rejects(f.authority.externalQuote({...dispatch,tool_call_id:'other-order'},String(competing.intent_id),quote.id,'mcd','1.0.0'),{code:'PAYMENT_CHECKPOINT_ACTIVE'});
  await assert.rejects(f.open(),{code:'PAYMENT_CHECKPOINT_ACTIVE'});
  await f.authority.cancel('owner',occupied.intent_id);
  assert.equal((await f.authority.externalQuote({...dispatch,tool_call_id:'other-order'},String(competing.intent_id),quote.id,'mcd','1.0.0')).status,'verified');
  assert.deepEqual(await f.authority.cancel('owner',String(competing.intent_id)),{status:'cancelled',order_cancel:'not_attempted'});
  await assert.rejects(f.authority.externalQuote(dispatch,intent,quote.id,'mcd','2.0.0'),{code:'PAYMENT_QUOTE_SCOPE_DENIED'});
  const noCheckout=await admit({kind:'status',merchant:'麦当劳',order_id:'ordinary-order',payment_status:'unknown'});
  assert.deepEqual(await f.authority.externalStatus(identity,noCheckout.id),{status:'not_found'});
  await assert.rejects(f.authority.externalCheckout({...identity,child_id:'sibling'},intent,order.id),{code:'PAYMENT_INTENT_SCOPE_DENIED'});
  const foreign=await admit(orderData,{task_id:'sibling'});
  await assert.rejects(f.authority.externalCheckout(identity,intent,foreign.id),{code:'PAYMENT_RECEIPT_SCOPE_DENIED'});
  const foreignChild=await admit(orderData,{child_id:'sibling'});
  await assert.rejects(f.authority.externalCheckout(identity,intent,foreignChild.id),{code:'PAYMENT_RECEIPT_SCOPE_DENIED'});
  const mismatch=await admit({...orderData,amount:{value:1661,unit:'fen'}});
  await assert.rejects(f.authority.externalCheckout(identity,intent,mismatch.id),{code:'PAYMENT_QUOTE_AMOUNT_MISMATCH'});
  const version=await admit(orderData,{package_version:'2.0.0'});
  await assert.rejects(f.authority.externalCheckout(identity,intent,version.id),{code:'PAYMENT_QUOTE_SCOPE_DENIED'});
  const unverifiedQuote=await admit({kind:'quote',amount:{value:1660,unit:'fen'}},{},false);
  const unverifiedOrder=await admit({...orderData,quote_receipt_ref:unverifiedQuote.id});
  await assert.rejects(f.authority.externalCheckout(identity,intent,unverifiedOrder.id),{code:'PAYMENT_QUOTE_PRICE_UNVERIFIED'});
  assert.equal(f.authority.store.payments(intent).length,0);
  const originalUpdate=f.ports.update;f.ports.update=async(...args)=>{
    assert.ok(!JSON.stringify(f.authority.store.db.prepare("SELECT value FROM meta WHERE key LIKE 'payment-update:%'").all()).includes('fixture-private'));
    return originalUpdate(...args);
  };
  const response=await f.authority.externalCheckout(identity,intent,order.id),id=String(response.payment_id);
  assert.deepEqual(response,{payment_id:id,payment_status:'unknown'});
  const card=()=>cardProjection(f.authority.store,f.authority.store.getPayment(id)!,f.now,{voice:{available:false,tries_left:0},auto:{available:false}},0);
  assert.deepEqual(card(),{type:'external_checkout',action:'open_link',merchant:'麦当劳',order_id:'order-a',amount:{value:1660,unit:'fen'},
    qr_url:orderData.qr_url,quote_receipt_ref:quote.id,payment_status:'unknown'});
  const mac={...phone,device_id:'mac',device_type:'mac' as const,capabilities:MAC_CAPABILITIES};
  const macFrames:Record<string,unknown>[]=[];
  const stopMac=await f.authority.watch(mac,async frame=>{macFrames.push(frame);});stopMac();
  const macCards=macFrames.find(frame=>frame.operation==='payment_cards')!.cards as Record<string,unknown>[];
  assert.deepEqual(macCards.filter(value=>value.type==='external_checkout'),[card()]);
  assert.ok(macCards.some(value=>value.intent_id===occupied.intent_id));
  assert.equal(f.authority.store.getPayment(id)!.screen_sha256,null);
  await assert.rejects(f.authority.input(phone,{operation:'payment_decide',payment_id:id,decision:'pay'}),{code:'PAYMENT_EXTERNAL_CHECKOUT_ONLY'});
  await assert.rejects(f.authority.abort(id,{reason:'EXECUTOR_LOST'}),{code:'PAYMENT_EXTERNAL_CHECKOUT_ONLY'});
  await f.authority.observePayUtterance('owner',f.utterance());assert.equal(f.authority.store.getGrant(id),undefined);
  assert.ok(!JSON.stringify([response,f.authority.status('owner',intent),f.authority.store.events(),f.contexts,f.updates]).includes('fixture-private'));
  assert.deepEqual(await f.authority.externalCheckout(identity,intent,order.id),response);
  const unpaid=await admit({kind:'status',merchant:'麦当劳',order_id:'order-a',payment_status:'unpaid'});
  assert.equal((await f.authority.externalStatus(identity,unpaid.id)).payment_status,'unpaid');
  const unknown=await admit({kind:'status',merchant:'麦当劳',order_id:'order-a',payment_status:'unknown'});
  await f.authority.externalStatus(identity,unknown.id);assert.equal(card().payment_status,'unknown');
  const followup={principal_id:'owner',run_id:'later-run',child_id:'later-worker',task_id:'later-task'};
  const later=await ledger.admit(followup,{child_id:followup.child_id,task_id:followup.task_id,tool_call_id:'later-status',
    tool_name:'food_order',args:{},package:'mcd',package_version:'2.0.0'},
    {...succeeded(),external_checkout:{kind:'status',merchant:'麦当劳',order_id:'order-a',payment_status:'unpaid'}});
  await assert.rejects(f.authority.externalStatus({...followup,principal_id:'other-owner'},later.id),{code:'PAYMENT_RECEIPT_SCOPE_DENIED'});
  await f.authority.externalStatus(followup,later.id);assert.equal(card().payment_status,'unpaid');
  await f.authority.externalStatus(identity,unknown.id);assert.equal(card().payment_status,'unpaid');
  // P0-3: external checkout expires cleanly after intent TTL and late unpaid/unknown never resurrects it, while late paid still settles.
  f.reopen();f.authority.bindLedger(ledger);await f.advance(f.config.intent_ttl_s*1000+1);
  assert.equal(f.authority.store.getPayment(id)!.state,'expired');
  assert.equal(f.authority.store.getPayment(id)!.order_cancel,'not_attempted');
  assert.equal((f.authority.status('owner',intent).intent as {state:string}).state,'closed');
  assert.equal(f.authority.store.activePayments('owner',2).some(p=>p.payment_id===id),false);
  const afterExpire=await admit({kind:'status',merchant:'麦当劳',order_id:'order-a',payment_status:'unpaid'});
  await f.authority.externalStatus(identity,afterExpire.id);
  assert.equal(f.authority.store.getPayment(id)!.state,'expired');
  assert.equal((f.authority.status('owner',intent).intent as {state:string}).state,'closed');
  const paid=await admit({kind:'status',merchant:'麦当劳',order_id:'order-a',payment_status:'paid'});
  await f.authority.externalStatus(identity,paid.id);assert.equal(card().payment_status,'paid');
  assert.match(f.contexts.at(-1)!,/付款成功/);assert.doesNotMatch(f.contexts.at(-1)!,/打开.*付款|自行付款/);
  await f.authority.externalStatus(identity,unpaid.id);assert.equal(card().payment_status,'paid');
  f.reopen();f.authority.bindLedger(ledger);assert.equal(card().payment_status,'paid');
  const laterUnknown=await admit({kind:'status',merchant:'麦当劳',order_id:'order-a',payment_status:'unknown'});
  await f.authority.externalStatus(identity,laterUnknown.id);assert.equal(card().payment_status,'paid');
  assert.equal((f.authority.status('owner',intent).intent as {state:string}).state,'closed');
  assert.equal(f.authority.store.getGrant(id),undefined);assert.equal(f.authority.store.payments(intent).length,1);
  f.reopen({...f.config,staging:true});f.authority.bindLedger(ledger);
  assert.equal((f.authority.status('owner',intent).payments as Record<string,unknown>[])[0]!.state,'failed');
  assert.deepEqual(await f.authority.externalStatus(identity,paid.id),{status:'not_found'});
});

test('P0-3 & P0-5: external card cancel frees live slot and outbox isolates/dead-letters revoked or terminal offline rows',async t=>{
  const f=await paymentFixture(t),ledger=new ReceiptLedger(new PosixStorage(f.directory));f.authority.bindLedger(ledger);
  const identity={principal_id:'owner',run_id:'ext-run',child_id:'w',task_id:'t',tool_call_id:'tc'};
  const req=await f.authority.request({principal_id:'owner',run_id:'ext-run',tool_call_id:'req-1',child_id:'w',session_id:'s',processed_event_id:'d-ext-1',
    initiating:f.initiating('text'),initiating_text:'麦当劳',purpose:'午饭',app:'麦当劳',budget_fen:3000},true);
  const intent=String(req.intent_id);
  const q=await ledger.admit(identity,{child_id:'w',task_id:'t',tool_call_id:'q1',tool_name:'food_order',args:{},package:'mcd',package_version:'1.0.0',version_digest:'v1'},
    {...succeeded({values:[{key:'price',value:1500,unit:'CNY_fen',provenance:'observed',source:'mcd:q',as_of:'2026-10-16T00:00:00.000Z'}]}),external_checkout:{kind:'quote',amount:{value:1500,unit:'fen'}}});
  await f.authority.externalQuote(identity,intent,q.id,'mcd','1.0.0','v1');
  const o=await ledger.admit(identity,{child_id:'w',task_id:'t',tool_call_id:'tc',tool_name:'food_order',args:{},package:'mcd',package_version:'1.0.0',version_digest:'v1'},
    {...succeeded(),external_checkout:{kind:'order',merchant:'麦当劳',order_id:'ord-cancel',amount:{value:1500,unit:'fen'},qr_url:'https://checkout.example/c',quote_receipt_ref:q.id}});
  const opened=await f.authority.externalCheckout(identity,intent,o.id),pid=String(opened.payment_id);
  await assert.rejects(f.authority.input(phone,{operation:'payment_decide',payment_id:pid,decision:'pay'}),{code:'PAYMENT_EXTERNAL_CHECKOUT_ONLY'});
  const cancelled=await f.authority.input(phone,{operation:'payment_decide',control_id:'ctrl-cancel',payment_id:pid,decision:'cancel'});
  assert.equal(cancelled?.state,'cancelled');
  assert.equal(f.authority.store.getPayment(pid)!.order_cancel,'not_attempted');
  assert.equal(f.authority.store.activePaymentCount('owner'),0);
  // Outbox HOL isolation: revoked owner row dead-letters with update_dropped; active offline owner row does not block owner-b.
  const openForB=async(seq:number)=>{
    const r=await f.authority.request({principal_id:'owner-b',run_id:`run-b-${seq}`,tool_call_id:'t',session_id:'sb',processed_event_id:`db-${seq}`,
      initiating:f.initiating('text',{...phone,principal_id:'owner-b',device_id:'phone-b'}),initiating_text:'午饭',purpose:'午饭',app:'千问',budget_fen:3000},true);
    const c=await f.authority.checkpoint({intent_id:String(r.intent_id),job_id:`jb-${seq}`,seq:1,app:'千问',checkout:'cashier',amount_fen:1500,payee:'店B',items:['饭'],screen_sha256:'a'.repeat(64),read_at:new Date(f.now).toISOString()});
    return {intent_id:String(r.intent_id),payment_id:String(c.payment_id)};
  };
  const cardB=await openForB(1),pB=f.authority.store.getPayment(cardB.payment_id)!,iB=f.authority.store.getIntent(cardB.intent_id)!;
  const pA=f.authority.store.getPayment(pid)!,iA=f.authority.store.getIntent(intent)!;
  const delivered:string[]=[];
  f.ports.update=async(_i,payment)=>{
    if(payment.principal_id==='owner')throw new ContractError('PAIRED_DEVICE_REVOKED',403);
    delivered.push(payment.payment_id);
  };
  const ins=f.authority.store.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)');
  ins.run(`payment-update:${pA.payment_id}:99:closed`,JSON.stringify({intent:iA,payment:{...pA,version:99},event:'closed',extra:{}}));
  ins.run(`payment-update:${pB.payment_id}:99:card_opened`,JSON.stringify({intent:iB,payment:{...pB,version:99},event:'card_opened',extra:{}}));
  await f.authority.cancel('owner-b',cardB.intent_id);
  assert.ok(f.authority.store.events(pA.payment_id).some(e=>e.kind==='update_dropped'&&e.data.reason==='PAIRED_DEVICE_REVOKED'));
  assert.equal(f.authority.store.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'payment-update:%'").get()!.n,0);
  const activeA=await f.open(),activeB=await openForB(2);
  f.ports.update=async(_i,payment)=>{
    if(payment.principal_id==='owner')throw new ContractError('PAYMENT_SOURCE_NOT_CONNECTED',409);
    delivered.push(payment.payment_id);
  };
  ins.run(`payment-update:${activeA.payment_id}:99:card_opened`,JSON.stringify({intent:f.authority.store.getIntent(activeA.intent_id)!,payment:{...f.authority.store.getPayment(activeA.payment_id)!,version:99},event:'card_opened',extra:{}}));
  await f.authority.cancel('owner-b',activeB.intent_id);
  assert.notEqual(f.authority.store.db.prepare('SELECT 1 FROM meta WHERE key=?').get(`payment-update:${activeA.payment_id}:99:card_opened`),undefined,'active offline row remains queued for owner');
});

test('audit P0-3 & P1-6: late out-of-order paid receipt settles expired order once, clears EXPIRED reason, and retains highest status index',async t=>{
  const f=await paymentFixture(t),ledger=new ReceiptLedger(new PosixStorage(f.directory));f.authority.bindLedger(ledger);
  const identity={principal_id:'owner',run_id:'late-paid-run',child_id:'w',task_id:'t',tool_call_id:'tc'};
  const req=await f.authority.request({principal_id:'owner',run_id:'late-paid-run',tool_call_id:'req-1',child_id:'w',session_id:'s',processed_event_id:'d-late-1',
    initiating:f.initiating('text'),initiating_text:'麦当劳',purpose:'午饭',app:'麦当劳',budget_fen:3000},true);
  const intent=String(req.intent_id);
  const q=await ledger.admit(identity,{child_id:'w',task_id:'t',tool_call_id:'q1',tool_name:'food_order',args:{},package:'mcd',package_version:'1.0.0',version_digest:'v1'},
    {...succeeded({values:[{key:'price',value:1500,unit:'CNY_fen',provenance:'observed',source:'mcd:q',as_of:'2026-10-16T00:00:00.000Z'}]}),external_checkout:{kind:'quote',amount:{value:1500,unit:'fen'}}});
  await f.authority.externalQuote(identity,intent,q.id,'mcd','1.0.0','v1');
  const o=await ledger.admit(identity,{child_id:'w',task_id:'t',tool_call_id:'tc',tool_name:'food_order',args:{},package:'mcd',package_version:'1.0.0',version_digest:'v1'},
    {...succeeded(),external_checkout:{kind:'order',merchant:'麦当劳',order_id:'ord-late',amount:{value:1500,unit:'fen'},qr_url:'https://checkout.example/late',quote_receipt_ref:q.id}});
  const pid=String((await f.authority.externalCheckout(identity,intent,o.id)).payment_id);
  await f.advance(f.config.intent_ttl_s*1000+1);
  assert.equal(f.authority.store.getPayment(pid)!.state,'expired');
  assert.equal(f.authority.store.getPayment(pid)!.reason,'EXPIRED');
  // Persist earlier paid receipt (lower ledger index) then later unknown receipt (higher index).
  const earlierPaid=await ledger.admit(identity,{child_id:'w',task_id:'t',tool_call_id:'st-paid',tool_name:'food_order',args:{},package:'mcd',package_version:'1.0.0',version_digest:'v1'},
    {...succeeded(),external_checkout:{kind:'status',merchant:'麦当劳',order_id:'ord-late',payment_status:'paid'}});
  const laterUnknown=await ledger.admit(identity,{child_id:'w',task_id:'t',tool_call_id:'st-unk',tool_name:'food_order',args:{},package:'mcd',package_version:'1.0.0',version_digest:'v1'},
    {...succeeded(),external_checkout:{kind:'status',merchant:'麦当劳',order_id:'ord-late',payment_status:'unknown'}});
  // Process later unknown first, advancing status_indices past earlierPaid.
  await f.authority.externalStatus(identity,laterUnknown.id);
  const idxAfterUnknown=f.authority.store.getPayment(pid)!.external_checkout!.status_indices[identity.run_id]!;
  assert.equal(f.authority.store.getPayment(pid)!.state,'expired');
  // Late verified paid receipt still settles once, clears reason: 'EXPIRED', and retains highest status index.
  await f.authority.externalStatus(identity,earlierPaid.id);
  const settled=f.authority.store.getPayment(pid)!;
  assert.equal(settled.state,'paid');assert.equal(settled.reason,null);
  assert.equal(settled.external_checkout!.payment_status,'paid');
  assert.equal(settled.external_checkout!.status_indices[identity.run_id],idxAfterUnknown);
  assert.equal(f.updates.at(-1)?.extra?.payment_status,'paid');
  // Replay is idempotent.
  const versionAfterPaid=settled.version;
  await f.authority.externalStatus(identity,earlierPaid.id);
  assert.equal(f.authority.store.getPayment(pid)!.version,versionAfterPaid);
});
