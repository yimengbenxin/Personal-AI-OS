import test from 'node:test';
import assert from 'node:assert/strict';
import {PhoneReceiptLifecycle,type PhoneGatewayPort,type SelfCheckRequest} from '../src/capability/phone/lifecycle.ts';
import {cancelled,failed,running,succeeded,unknown} from '../../../../../capability/sdk/ts/receipt.ts';

function fixture(){
  let enabled=true;const records:unknown[]=[],calls:unknown[]=[],checks=new Map<string,SelfCheckRequest>();
  const gateway:PhoneGatewayPort={enabled:()=>enabled,record:async(context,receipt)=>{records.push({context,receipt});return 'receipt:exact';},
    carry:async(context,jobIds)=>{calls.push({context,jobIds});}};
  const policy=new PhoneReceiptLifecycle(gateway,{ensure:async request=>{checks.set(request.id,request);}});
  return {policy,records,calls,checks,disable:()=>{enabled=false;}};
}
test('phone follow-up carries admitted identities without projecting report facts',async()=>{
  const f=fixture(),context={principal_id:'owner',run_id:'run'};
  assert.equal(await f.policy.carry(context,['job-a','job-a']),undefined);
  assert.deepEqual(f.calls,[{context,jobIds:['job-a']}]);
});
test('phone source identity and origin bind the receipt; failed card schedules one source-keyed system check',async()=>{
  const f=fixture(),receipt=failed({job:{id:'job-a',revision:2},status:{reason_code:'failed',ended_at:'2026-11-09T01:00:00Z'}});
  const job={principal_id:'owner',job_id:'job-a',success:false,capability_receipt:receipt};
  await f.policy.observe(job,'d:owner');await f.policy.observe(job,'d:owner');
  assert.equal(f.records.length,2,'the ledger owns duplicate receipt admission');
  assert.equal(f.checks.size,1,'the existing scheduler owns durable source deduplication');
  assert.deepEqual(f.checks.get('job-a:0'),{id:'job-a:0',principal_id:'owner',source:'errand',failed_card:'job-a',
    title:'检查未完成的任务',origin_processed_event_id:'d:owner',evidence_ref:{tool:'phone_status',job_id:'job-a',receipt_ref:'receipt:exact'},
    message_role:'system',owner_requested:false});
});
test('the receipt status alone decides the self-check: no check for stops, unverified completions, running jobs or self-checks',async()=>{
  const f=fixture(),ended_at='2026-11-09T01:00:00Z';
  for(const extra of [{self_check_of:'source:0',capability_receipt:failed({status:{reason_code:'failed',ended_at}})},
    {capability_receipt:cancelled({status:{reason_code:'cancelled_by_user',ended_at}})},
    {capability_receipt:cancelled({status:{reason_code:'cancelled_by_agent',ended_at}})},
    {capability_receipt:unknown({status:{reason_code:'completed',ended_at}})},{capability_receipt:running({status:{reason_code:'running'}})}])
    await f.policy.observe({principal_id:'owner',job_id:'job-a',success:false,...extra},'d:owner');
  assert.equal(f.checks.size,0);
});
test('phone family off preserves legacy path and performs no package writes',async()=>{
  const f=fixture();f.disable();await f.policy.observe({principal_id:'owner',job_id:'job-a',success:false,capability_receipt:succeeded()},'d:owner');
  assert.equal(f.records.length,0);assert.equal(f.checks.size,0);assert.equal(f.policy.enabled(),false);
});
