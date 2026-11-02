import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {writeFileSync} from 'node:fs';
import {phoneGatewayPort} from '../../../../01-product-half-finished/backend/services/personal-aios-integration/src/capability/phone/gateway-port.ts';
import {accepted,succeeded,effect,type Receipt} from '../../../sdk/ts/receipt.ts';

const [directory,output]=process.argv.slice(2);
if(!directory||!output)throw new Error('usage: p1-probe.ts p1-capability-directory output.json');
const {CapabilityGateway}=await import(pathToFileURL(resolve(directory,'gateway.ts')).href);
const {recordFacts}=await import(pathToFileURL(resolve(directory,'renderer.ts')).href);
const bytes=new Map<string,Uint8Array>();
const storage={read:async(ns:string,key:string)=>{const body=bytes.get(ns+key);if(!body)throw Object.assign(new Error('missing'),{code:'ENOENT'});return body;},
  replace:async(ns:string,key:string,body:Uint8Array)=>{bytes.set(ns+key,body);}};
const gateway=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
const ledger=gateway.ledger,binding={principal_id:'owner',run_id:'run'},reportBinding={...binding,run_id:'report-run'};
const carried:unknown[]=[];
const carry=async(target:typeof binding,receipts:Receipt[])=>{
  carried.push({binding:target,receipts});
  await ledger.carry(target,(await ledger.records(binding)).filter((row:any)=>receipts.some(receipt=>
    row.receipt.job?.id===receipt.job!.id&&row.receipt.job.revision===receipt.job!.revision)));
};
const port=phoneGatewayPort({ledger,snapshotTool:'mcp__phone__phone_status',enabled:()=>true,jobRun:async()=>binding,carry});
const context={principal_id:'owner',origin_processed_event_id:'d:owner',job_id:'job-0123456789ab'};
await port.record(context,accepted({job:{id:context.job_id,revision:1}}));
const final=succeeded({job:{id:context.job_id,revision:2},effects:[effect('physical','fixture','提交订单','verified','screen reread')]});
const finalRef=await port.record(context,final);assert.equal(await port.record(context,final),finalRef);
assert.equal((await ledger.records(binding)).length,2);
await port.record({...context,job_id:'job-ffffffffffff'},accepted({job:{id:'job-ffffffffffff',revision:1}}));
assert.equal(await port.carry({...context,run_id:reportBinding.run_id},[context.job_id]),undefined);
assert.deepEqual(carried,[{binding:reportBinding,receipts:[final]}]);
const before=await gateway.report(reportBinding),rows=await ledger.current(reportBinding);
assert.equal(rows.length,1);assert.equal(rows[0].receipt.job.revision,2);assert.equal(rows[0].id,finalRef);
assert.deepEqual(before.refs.map((ref:any)=>ref.receipt_ref),[rows[0].id]);
assert.deepEqual(await gateway.report(reportBinding),before,'reading or publication cannot acknowledge facts');
const facts=recordFacts(rows,reportBinding.run_id),factIds=facts.map((fact:any)=>fact.id);
assert.deepEqual(await ledger.novel('owner',facts),facts);
// Recreated gateway reads the same carried identities and the same durable delivery set.
const restarted=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
assert.deepEqual(await restarted.report(reportBinding),before);
await ledger.delivered('owner',factIds,'rendered:fixture-device');
assert.deepEqual(await restarted.report(reportBinding),{refs:[],deferred_count:0,model_view:''});
await assert.rejects(()=>port.record({...context,job_id:'job-ffffffffffff'},final),/CAPABILITY_JOB_BINDING_REQUIRED/u);
writeFileSync(output,JSON.stringify({passed:true,carry_stubbed:false,latest_revision:2,ack_required:true,restart_dedup:true,
  record_binding:{run_id:reportBinding.run_id,records:rows},acknowledged_fact_ids:factIds,rendered_text:before.model_view,receipt:final},null,2)+'\n');
console.log('P1 ledger/novelty/latest-snapshot probe passed');
