import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {Ajv} from 'ajv';
import addFormats from 'ajv-formats';
import {paymentWire,mergePaymentWire,dispatchPayment} from '../src/personal-aios-payment-wire.ts';
import type {RegisteredDevice} from '../../../services/personal-aios-integration/src/source-authority.ts';
import {utc} from '../../../services/personal-aios-integration/src/contracts.ts';
import {errandNotice} from '../src/errand-spool.ts';
import {effect,succeeded,unknown,unknown_fact} from '../../../../../capability/sdk/ts/receipt.ts';

const ajv=new Ajv({strict:true,coerceTypes:false});addFormats.default(ajv,['date-time']);
ajv.addFormat('paios-utc',{type:'string',validate:value=>{try{utc(value);return true;}catch{return false;}}});
const compile=(schema:object)=>ajv.compile({$defs:paymentWire.$defs,...schema});
const inputs=Object.fromEntries(Object.entries(paymentWire.inputs).map(([op,value])=>[op,compile(value.definition as object)]));
const outputs=Object.fromEntries(Object.entries(paymentWire.outputs).map(([op,value])=>[op,compile(value)]));

test('payment wire validates all 88 examples across 18 inputs and 10 outputs',()=>{
  assert.equal(Object.keys(inputs).length,18);assert.equal(Object.keys(outputs).length,10);
  let count=0;
  for(const [operation,examples] of Object.entries(paymentWire.examples)){
    const validate=inputs[operation]??outputs[operation];assert.ok(validate,operation);
    for(const example of examples){assert.equal(validate(example),true,`${operation}: ${JSON.stringify(validate.errors)}`);count++;
      assert.equal(validate({...example,unexpected:true}),false,`${operation} rejects extra fields`);}
  }
  assert.equal(count,88);
  const receipt=paymentWire.examples.payment_receipt![0]!;
  assert.equal(outputs.payment_receipt!({...receipt,confirmation_surface:'mac'}),true);
  assert.equal(outputs.payment_receipt!({...receipt,confirmation_surface:'phone'}),false);
  const base=JSON.parse(readFileSync(new URL('../../../../../integrations/contracts/formal-message.v1.json',import.meta.url),'utf8'));
  const submit=base.inputs.submit;mergePaymentWire(base);assert.equal(base.inputs.submit,submit);
  assert.equal(base.inputs.payment_decide,paymentWire.inputs.payment_decide);
  assert.equal(base.outputs.payment_notice,paymentWire.outputs.payment_notice);
});
test('signed payment controls reject malformed, missing and partial signatures before authority dispatch',()=>{
  for(const operation of ['payment_decide','payment_keys_register','phone_unlock','payment_approval_decide','voiceprint_channel_forget','payment_mac_publish_key']){
    const signed=paymentWire.examples[operation]!.find(e=>e.signature_b64)!;
    assert.ok(signed,operation);
    for(const signature_b64 of ['%%%', 'abc', 'YWJj\n','YWJj_', 'a'.repeat(4097),null,undefined])
      assert.equal(inputs[operation]!({...signed,signature_b64}),false,`${operation}: ${signature_b64}`);
    assert.equal(inputs[operation]!({...signed,statement_b64:undefined}),false,operation);
  }
});
test('payment_cards accepts external checkout alongside legacy cards and rejects ambiguous or incomplete checkout',()=>{
  const envelope=paymentWire.examples.payment_cards![0]!;
  const card={type:'external_checkout',action:'open_link',merchant:'示例商户',order_id:'order-1',
    amount:{value:1660,unit:'fen'},payment_url:'https://checkout.example/order-1',
    quote_receipt_ref:'quote-1',payment_status:'unpaid'};
  const validate=(value:object)=>outputs.payment_cards!({...envelope,cards:[value]});
  for(const payment_status of ['unpaid','paid','unknown'])assert.equal(validate({...card,payment_status}),true);
  const {payment_url,...withoutUrl}=card;
  assert.equal(validate({...withoutUrl,qr_url:payment_url}),true);
  assert.equal(validate({...card,payment_url:'http://checkout.example/order-1'}),true);
  assert.equal(outputs.payment_cards!({...envelope,cards:[...(envelope.cards as object[]),card]}),true);
  assert.equal(validate(withoutUrl),false);
  assert.equal(validate({...card,qr_url:payment_url}),false);
  for(const key of Object.keys(withoutUrl)){
    const missing:Record<string,unknown>={...card};delete missing[key];
    assert.equal(validate(missing),false,`requires ${key}`);
  }
  for(const extra of [{type:'payment'},{action:'pay'},{merchant:''},{order_id:''},{quote_receipt_ref:''},
    {payment_status:'outcome_unknown'},{amount:{value:16.6,unit:'fen'}},{amount:{value:1660,unit:'yuan'}},
    {amount:{value:1660,unit:'fen',currency:'CNY'}},{payment_url:'javascript:alert(1)'},
    {payment_url:'https://checkout.example/\n'},{payment_url:'https://checkout.example/'+ 'a'.repeat(2048)},
    {button_text:'去付款'},{decision_nonce:'a'.repeat(43)}])assert.equal(validate({...card,...extra}),false,JSON.stringify(extra));
});
test('Payment wire stays integer v1; unlock requires a cycle, while legacy wear and lock snapshots remain valid',()=>{
  assert.equal(paymentWire.version,1);assert.equal(paymentWire.schema,'paios.payment.wire.v1');
  const request=paymentWire.examples.glasses_unlock_request![0]!;
  assert.equal(inputs.glasses_unlock_request!({...request,lock_cycle:undefined}),false);
  const base=JSON.parse(readFileSync(new URL('../../../../../integrations/contracts/formal-message.v1.json',import.meta.url),'utf8'));
  const wear=ajv.compile({$defs:base.$defs,...base.inputs.wear_state.definition});
  const legacy={operation:'wear_state',control_id:'wear-1',worn:true};
  assert.equal(wear(legacy),true);assert.equal(wear({...legacy,lock_cycle:0}),true);
  const unlocked=paymentWire.examples.payment_lock_state!.find(e=>e.locked===false)!;
  for(const lock_cycle of [-1,0.5,Number.MAX_SAFE_INTEGER+1,'1']){
    assert.equal(inputs.glasses_unlock_request!({...request,lock_cycle}),false);
    assert.equal(outputs.payment_lock_state!({...unlocked,lock_cycle}),false);
    assert.equal(wear({...legacy,lock_cycle}),false);
  }
});
test('D13 locked notice is redacted by schema, including voice hint, amount, payee and summary',()=>{
  const notice=paymentWire.examples.payment_notice!.find(e=>(e.notice as {reason?:string})?.reason==='TERMINAL_LOCKED')!;
  assert.ok(outputs.payment_notice!(notice));
  for(const extra of [{amount_fen:1660},{payee:'private'},{line:'private'},{voice_hint:true},{voice_hint:false},{decision_nonce:'a'.repeat(43)}])
    assert.equal(outputs.payment_notice!({...notice,notice:{...notice.notice as object,...extra}}),false);
});
test('iPhone payment contract has byte-identical parity with the shared contract',t=>{
  const app=new URL('../../../../../01-product-half-finished/apple/current-mac-source-20260930/clients/phase0/apple-native/PersonalAIOSPhase0/OpenSource/apple-health-exporter/app/Contracts/payment-message.v1.json',import.meta.url);
  if(!existsSync(app)){t.skip('Integration gap: iPhone payment-message.v1.json copy is absent');return;}
  assert.deepEqual(readFileSync(app),readFileSync(new URL('../../../../../integrations/contracts/payment-message.v1.json',import.meta.url)));
});
test('payment framing permits owner terminals and delegates operation authorization to the payment authority',async()=>{
  const device=(device_type:string)=>({device_type}) as RegisteredDevice;
  let calls=0;const runtime={paymentInput:async()=>{calls++;return undefined;}};
  for(const [operation,examples] of Object.entries(paymentWire.examples).filter(([op])=>inputs[op]&&op!=='payment_contract_version')){
    const body=examples[0]!,kind=['glasses_unlock_request','glasses_lock','voiceprint_enrol_request'].includes(operation)?'glasses':'phone';
    const value=await dispatchPayment(runtime,device(kind),body);
    assert.deepEqual(value,typeof body.control_id==='string'?{operation:'payment_receipt',control_id:body.control_id,ok:true}:undefined);
    if(kind==='phone')await dispatchPayment(runtime,device('mac'),body);
    for(const wrong of ['watch',kind==='phone'?'glasses':'phone',...(kind==='glasses'?['mac']:[])])await assert.rejects(dispatchPayment(runtime,device(wrong),body),/PAYMENT_TERMINAL_NOT_ALLOWED/);
  }
  assert.equal(calls,31);
  const receipt={operation:'payment_receipt',control_id:'c',ok:false,error_code:'PAYMENT_ALREADY_DECIDED'};
  assert.equal(await dispatchPayment({paymentInput:async()=>receipt},device('phone'),paymentWire.examples.payment_decide![0]!),receipt);
});
test('payment errand notices take paid or unknown from the job receipt and keep amounts off the lock screen',()=>{
  const result={principal_id:'owner',job_id:'job-00000000',task:'order',success:true,finished_at:'2026-10-15T00:00:00.000Z',payment_intent:'pi-fixture'};
  const paid=succeeded({effects:[effect('spend','千问','付款','verified','原订单收银台回读确认已支付')]});
  for(const [answer,capability_receipt,title] of [['【已付款】 一点点 ¥16.60',paid,'依米：已付款'],
    ['【付款结果不明】 一点点 ¥16.60',unknown({unknowns:[unknown_fact('payment_state','付款结果尚未按原订单核对')]}),'依米：付款结果不明，请核对']] as const)
    assert.deepEqual(errandNotice({...result,answer,capability_receipt}),{title,body:'解锁依米查看金额和收款方。'});
});
