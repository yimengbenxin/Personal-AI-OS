import {scope as cleanupScope} from './support/harness.ts';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {requestWorkId} from '../src/work-record.ts';
import {PersonalAIOSRuntime,RunAdmission,HermesClient,deriveNativeProfileKey,type NativeRun,type ErrandResult,nativeSubmission,sourceClient} from './native-source-fixture.ts';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {OutputAuthority,errandDeliveryFacts} from '../src/output.ts';
import {EVENT_SCHEMA,sha256,digest,ContractError,DeliveryStageError} from '../src/contracts.ts';
import {policy} from './sealed-replay-check.ts';
import {createPersonalAIOSServer} from '../src/server.ts';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {receipt,value} from '../../../../../capability/sdk/ts/receipt.ts';
import {renderFacts,recordFacts} from '../src/capability/renderer.ts';
import {StaticFixtureDeviceAuthority} from '../src/source-authority.ts';
async function fixture(t:TestContext,mode:'text'|'none'|'admitted'='text') {
 const root=await fs.mkdtemp(join(tmpdir(),'paios-errand-delivery-')),storage=new PosixStorage(root);
 let creates=0,historyReads=0;
 const historySource:{rows:Map<string,{role:string;content:string}[]>;reads:string[];error?:Error}={rows:new Map(),reads:[]};
 const runs=new Map<string,NativeRun>(),bound=Promise.withResolvers<void>(),secondBound=Promise.withResolvers<void>(),thirdBound=Promise.withResolvers<void>(),inputs:string[]=[];
 const native={create:async(body:{input:string;session_id?:string})=>{inputs.push(body.input);const run:NativeRun={run_id:'run-'+ ++creates,session_id:body.session_id??'session',conversation_session_id:body.session_id??'session',status:'running',output:'The errand finished.'};runs.set(run.run_id,run);return {...run};},
 status:async(id:string)=>{bound.resolve();if(id==='run-2')secondBound.resolve();if(id==='run-3')thirdBound.resolve();return {...runs.get(id)!};},cancel:async(id:string)=>({...runs.get(id)!,status:'cancelled'}),sessions:async()=>[],messages:async(session:string)=>{historyReads++;if(historySource.error)throw historySource.error;return historySource.rows.get(session)??[];}};
 const devices=[{principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'text',consent_ref:'consent',route_version:'route',output_modes:['text'],token_sha256:sha256('fixture')}];
 devices.push({...devices[0]!,principal_id:'other-owner',device_id:'foreign-phone',token_sha256:sha256('foreign-fixture')});
 const authority=Object.assign(new StaticFixtureDeviceAuthority([...devices,
   {...devices[0]!,channel:'background_scheduled',token_sha256:sha256('scheduled-fixture')}]),
   {scheduled:async()=>authority.authenticate('scheduled-fixture')});
 const errors:unknown[]=[],admission=new RunAdmission(storage,native,policy),output=new OutputAuthority(storage,{listRunReceipts:async()=>({sources:[]})});
 const archive=new RawArchive(storage,8192);
 const runtime=new PersonalAIOSRuntime({storage,archive,admission,native,output,sourceAuthority:authority,skill:'fixed',max_read_bytes:8192,automatic_output:{onError:e=>errors.push(e)}});
 let restarted:PersonalAIOSRuntime|undefined;
 cleanupScope(t).defer(()=>fs.rm(root,{recursive:true,force:true}));cleanupScope(t).defer(async()=>{await restarted?.close();await runtime.close();});
 const source=await runtime.authenticate('fixture');
 const result:ErrandResult={principal_id:'owner',job_id:'job-0123456789ab',task:'Read the requested page',success:true,answer:'Finished',finished_at:new Date().toISOString()};
 const raw=(value:ErrandResult)=>({schema_version:EVENT_SCHEMA,event_id:`errand:${value.job_id}`,device_id:'phone',device_type:'phone' as const,captured_at:value.finished_at,source:{channel:'text'},media_type:'app_event' as const,mime:'application/json',representation:'uploaded_original' as const,payload:Buffer.from(JSON.stringify({kind:'errand_result',...value}))});
 const submit=(value=result,session='session')=>runtime.submitErrand(raw(value),source,session);
 const finish=async(d:string,runId='run-1',outreach=true,session='session')=>{await bound.promise;
 if(mode!=='admitted')await runtime.tool('paios_open_reply',{context:{run_id:runId,session_id:session,tool_call_id:'open'},args:{reply_mode:mode}});
 else {const wire=JSON.parse(await fs.readFile(new URL('./fixtures/native-final-response/native-proof.json',import.meta.url),'utf8')) as NativeRun;
   const text='这次任务没有完成。已读到页面上的部分内容，其余结果尚未核实。';
   Object.assign(runs.get(runId)!,{output:text,native_final_response:{...wire.native_final_response!,run_id:runId,session_id:session,sha256:sha256(text)}});}
 const done=Promise.withResolvers<Awaited<ReturnType<PersonalAIOSRuntime['result']>>>();
 await runtime.subscribeResult(source,session,d,async value=>{done.resolve(value);},error=>done.reject(error),outreach?{outreach:'errand'}:{});
 runs.get(runId)!.status='completed';return done.promise;};
 const watch=(deliver:(result:ErrandResult)=>Promise<boolean>,reply:(...args:any[])=>Promise<boolean|'pending'>)=>runtime.watchCare(source,async()=>true,undefined,undefined,undefined,{deliver,progress:async()=>true,reply});
 const restart=async()=>{
  await runtime.close();
  restarted=new PersonalAIOSRuntime({storage,archive,admission:new RunAdmission(storage,native,policy),native,
    output:new OutputAuthority(storage,{listRunReceipts:async()=>({sources:[]})}),sourceAuthority:authority,skill:'fixed',max_read_bytes:8192});
  return restarted;
 };
 return {runtime,storage,archive,admission,output,source,result,submit,finish,watch,restart,errors,inputs,historySource,native:sourceClient(native),runs,ready:bound.promise,secondBound:secondBound.promise,thirdBound:thirdBound.promise,counts:()=>({creates,historyReads})};
}
test('recovery after the replay window releases an unread child result from its terminal snapshot',async t=>{
 const f=await fixture(t),original=await f.runtime.submit({schema_version:EVENT_SCHEMA,event_id:'snapshot-parent',
  captured_at:new Date().toISOString(),device_id:f.source.device_id,device_type:f.source.device_type,source:{channel:f.source.channel},
  media_type:'text',mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('Read the requested page')},f.source,'session',true);
 await f.ready;
 const entry=f.admission.find('run-1')!,key=digest({principal_id:'owner',session_id:'session',processed_event_id:original.processed_event.processed_event_id});
 await f.runtime.close();
 const ended=Date.now()-f.admission.replayWindowMs-1000;
 Object.assign(f.runs.get('run-1')!,{status:'completed',updated_at:ended/1000,activity_events:[
  {event:'subagent.start',run_id:'run-1',timestamp:(ended-1000)/1000,subagent_id:'snapshot-child',child_session_id:'child-session',goal:'Read the requested page'},
  {event:'subagent.complete',run_id:'run-1',timestamp:ended/1000,subagent_id:'snapshot-child',status:'completed'}]});
 const native=await f.native.status('run-1',f.native.consumerScope(entry.native_binding));
 await f.storage.publish('run-terminals',key,Buffer.from(JSON.stringify({status:'completed',run_id:'run-1',native})));
 await f.storage.replace!('admissions',key,Buffer.from(JSON.stringify({...entry.record,state:'completed',created_at_ms:ended-1000,deadline_ms:ended})));
 await f.storage.publish('errand-origins',digest({principal_id:'owner',job_id:f.result.job_id}),Buffer.from(JSON.stringify({
  principal_id:'owner',job_id:f.result.job_id,origin_processed_event_id:original.processed_event.processed_event_id,
  run_id:'run-1',session_id:'session',native_child_id:'snapshot-child'})));
 const restored=await f.restart(),received:string[]=[];let expired=0;
 restored.admission.setTerminalOwner(async(_entry,_native,undelivered,gate)=>({delivered:gate.then(()=>{if(undelivered)expired++;})}));
 cleanupScope(t).defer(await restored.watchCare(f.source,async()=>true,undefined,undefined,undefined,{
  deliver:async result=>{
   received.push(result.job_id);
   const admitted=await restored.submitErrand({schema_version:EVENT_SCHEMA,event_id:`errand:${result.job_id}`,
    device_id:'phone',device_type:'phone',captured_at:result.finished_at,source:{channel:'text'},media_type:'app_event',
    mime:'application/json',representation:'uploaded_original',payload:Buffer.from(JSON.stringify({kind:'errand_result',...result}))},f.source,'session');
   await f.secondBound;
   await restored.tool('paios_open_reply',{context:{run_id:'run-2',session_id:'session',tool_call_id:'open'},args:{reply_mode:'text'}});
   f.runs.get('run-2')!.status='completed';
   const d=admitted.processed_event.processed_event_id,value=await restored.result(f.source,'session',d);
   assert.equal(await restored.errandReply('owner',value,error=>f.errors.push(error),{first:true}),'pending');
   const chunk=value.chunks.at(-1)!;
   await restored.acknowledge(f.source,'session',d,{output_id:chunk.output_id,reply_id:chunk.reply_id,reply_epoch:chunk.reply_epoch,
    target_device_id:chunk.target_device_id,route_version:chunk.route_version,highest_contiguous_seq:chunk.seq,
    status:'rendered',observed_at:new Date().toISOString()});
   return true;
  },progress:async()=>true,reply:async()=>true}));
 assert.equal(await restored.deliverErrand(f.result,error=>f.errors.push(error)),true);
 assert.deepEqual(received,[f.result.job_id]);
 await restored.admission.recover();
 assert.equal(expired,1,'the expired output path must not be what observes the child completion');
 assert.equal(await restored.deliverErrand(f.result,error=>f.errors.push(error)),true);
 assert.deepEqual(received,[f.result.job_id]);assert.deepEqual(f.errors,[]);
});
test('failed errand with partial findings delivers its durable final text without a model OPEN call',async t=>{
 const f=await fixture(t,'admitted'),result={...f.result,success:false,terminal_reason:'failed' as const,
   answer:'Synthetic executor asset error',partial_findings:{verified:[],not_verified:['remaining task'],last_screen_text:'Synthetic page content',truncated:false}};
 const first=await f.submit(result),value=await f.finish(first.processed_event.processed_event_id);
 assert.equal(value.result.reply_phase,'sealed');assert.equal(value.result.reply_mode,'text');
 assert.ok(value.result.reply_text.includes('没有完成'));assert.ok(value.result.output_plan.length);
 assert.equal(value.result.warnings.includes('OPEN_REQUIRED'),false);
 let published=0;await f.watch(async()=>false,async()=>{published++;return true;});
 assert.equal(await f.runtime.errandReply('owner',value,error=>f.errors.push(error),{first:true}),'pending');
 assert.equal(published,1);
 const chunk=value.chunks.at(-1)!;
 await f.runtime.acknowledge(f.source,'session',first.processed_event.processed_event_id,{output_id:chunk.output_id,reply_id:chunk.reply_id,
   reply_epoch:chunk.reply_epoch,target_device_id:chunk.target_device_id,route_version:chunk.route_version,
   highest_contiguous_seq:chunk.seq,status:'rendered',observed_at:new Date().toISOString()});
 assert.equal(await f.runtime.errandReply('owner',value,error=>f.errors.push(error),{first:true}),true);
 assert.equal(published,1);assert.deepEqual(f.errors,[]);
});
test('a timed-out phone result carries found and missing facts into the reporting run once',async t=>{
 const f=await fixture(t),partial_findings={verified:['示例店甲：68–98 元'],not_verified:['[pending] 配送费未读到'],
   last_screen_text:'示例店乙，距离 2 公里',truncated:false};
 const result={...f.result,success:false,terminal_reason:'timed_out' as const,partial_findings,
   answer:'【部分结果】已核实：示例店甲 68–98 元。配送费未核实。'};
 const first=await f.submit(result);await f.finish(first.processed_event.processed_event_id);
 const input=JSON.parse(f.inputs[0]!);
 assert.deepEqual(input.content.app_event.partial_findings,partial_findings);
 assert.equal(input.content.app_event.success,false);assert.equal(input.content.app_event.answer,result.answer);
 assert.deepEqual((first.processed_event.content.app_event as {partial_findings:unknown}).partial_findings,partial_findings);
 await f.submit(result);assert.equal(f.inputs.length,1,'the partial result must not dispatch another phone job or reporting run');
 const archived=await f.archive.locate(first.processed_event.raw_ref,'owner');
 assert.equal(archived.raw_ref,first.processed_event.raw_ref,'the original source remains independently addressable');
 assert.deepEqual(await f.runtime.capabilityGateway.report({principal_id:'owner',run_id:'run-1'}),
   {refs:[],deferred_count:0,model_view:''},'legacy executor prose is not promoted to admitted capability evidence');
});
for(const reason of [undefined,'failed','cancelled_by_user','timed_out','completed'] as const)
test(`errand replay keeps one admission and never rereads history: ${reason??'legacy'}`,async t=>{
 const f=await fixture(t),result={...f.result,success:reason===undefined||reason==='completed',...(reason?{terminal_reason:reason,origin_processed_event_id:'d:origin'}:{})};
 if(reason)await f.storage.publish('errand-origins',digest({principal_id:'owner',job_id:result.job_id}),Buffer.from(JSON.stringify({principal_id:'owner',job_id:result.job_id,origin_processed_event_id:'d:origin'})));
 const first=await f.submit(result),value=await f.finish(first.processed_event.processed_event_id),before=f.counts();
 for(let n=0;n<8;n++)assert.equal((await f.submit(result)).processed_event.processed_event_id,first.processed_event.processed_event_id);
 assert.equal(f.counts().creates,1);assert.equal(f.counts().historyReads,before.historyReads,'delivery replay must not rebuild an admitted native input');
 let calls=0;await f.watch(async()=>false,async()=>{calls++;return true;});
 assert.equal(await f.runtime.errandReply('owner',value,e=>f.errors.push(e),{first:true}),'pending');
 assert.equal(await f.runtime.errandReply('owner',value,e=>f.errors.push(e),{first:true}),'pending');
 assert.equal(calls,2,'unacknowledged OUT remains replayable');
 const chunk=value.chunks.at(-1)!;
 await f.runtime.acknowledge(f.source,'session',first.processed_event.processed_event_id,{output_id:chunk.output_id,reply_id:chunk.reply_id,reply_epoch:chunk.reply_epoch,
  target_device_id:chunk.target_device_id,route_version:chunk.route_version,highest_contiguous_seq:chunk.seq,status:'rendered',observed_at:new Date().toISOString()});
 assert.equal(await f.runtime.errandReply('owner',value,e=>f.errors.push(e),{first:true}),true);
 assert.equal(calls,2,'durable ACK stops publication');assert.deepEqual(f.errors,[]);
});
test('errand terminal delivery errors propagate instead of appearing unavailable',async t=>{
 const f=await fixture(t),failure=new ContractError('FORMAL_TEXT_OUTPUT_INVALID');await f.watch(async()=>{throw failure;},async()=>true);
 await assert.rejects(f.runtime.deliverErrand(f.result,e=>f.errors.push(e)),error=>error===failure);
});
test('a release pause retains a completed errand for delivery after resume',async t=>{
 const f=await fixture(t);let admitted:Awaited<ReturnType<typeof f.submit>>|undefined;
 await f.watch(async value=>{admitted=await f.submit(value);return true;},async()=>true);
 await f.admission.backgroundFence('pause','errand-release');
 assert.equal(await f.runtime.deliverErrand(f.result,e=>f.errors.push(e)),'pending');assert.equal(admitted,undefined);
 await f.admission.backgroundFence('resume','errand-release');
 assert.equal(await f.runtime.deliverErrand(f.result,e=>f.errors.push(e)),'pending');await f.ready;
 assert.ok(admitted);assert.equal(f.counts().creates,1);assert.deepEqual(f.errors,[]);
});
test('errand report publication errors propagate from selected terminal',async t=>{
 const f=await fixture(t),first=await f.submit(),value=await f.finish(first.processed_event.processed_event_id),failure=new ContractError('FORMAL_TEXT_OUTPUT_INVALID');
 await f.watch(async()=>false,async()=>{throw failure;});await assert.rejects(f.runtime.errandReply('owner',value,e=>f.errors.push(e),{first:true}),error=>error===failure);
});
test('finished errand without report fails before terminal publication',async t=>{
 const f=await fixture(t,'none'),first=await f.submit(),value=await f.finish(first.processed_event.processed_event_id);let calls=0;
 await f.watch(async()=>false,async()=>{calls++;return true;});
 await assert.rejects(f.runtime.errandReply('owner',value,e=>f.errors.push(e),{first:true}),/ERRAND_REPORT_NOT_DELIVERED/);assert.equal(calls,0);
});
test('asynchronous outreach failure survives a restart and reaches the next spool sweep',async t=>{
 const f=await fixture(t),first=await f.submit();await f.finish(first.processed_event.processed_event_id);
 const failure=new ContractError('FORMAL_TEXT_OUTPUT_INVALID');
 await f.runtime.subscribeResult(f.source,'session',first.processed_event.processed_event_id,async()=>{throw failure;},e=>f.errors.push(e),{outreach:'errand'});
 assert.deepEqual(f.errors,[failure]);
 const restarted=await f.restart();
 await assert.rejects(restarted.deliverErrand(f.result,()=>{}),error=>error instanceof ContractError&&error.code===failure.code);
});
test('shutdown leaves blocked errand transport unjoined and reports its late failure',async t=>{
 const f=await fixture(t),first=await f.submit();await f.finish(first.processed_event.processed_event_id);
 const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),failure=new ContractError('FORMAL_TEXT_OUTPUT_INVALID');
 const subscription=f.runtime.subscribeResult(f.source,'session',first.processed_event.processed_event_id,async()=>{
  entered.resolve();await release.promise;throw failure;
 },e=>f.errors.push(e),{outreach:'errand'});
 await entered.promise;await f.runtime.close();release.resolve();await subscription;
 assert.deepEqual(f.errors,[failure]);
});
test('delivery failure enters the original main-agent session once with source references',async t=>{
 const f=await fixture(t),first=await f.submit();await f.finish(first.processed_event.processed_event_id);
 await f.watch(async()=>false,async()=>true);
 const failedAt=new Date().toISOString();
 assert.equal(await f.runtime.errandDeliveryFailed(f.result,'ERRAND_REPORT_NOT_DELIVERED',failedAt),true);
 const before=f.counts().historyReads;
 assert.equal(await f.runtime.errandDeliveryFailed(f.result,'ERRAND_REPORT_NOT_DELIVERED',failedAt),true);
 assert.equal(f.counts().historyReads,before);
 const records=await f.storage.list('processed-events'),events=await Promise.all(records.map(async key=>JSON.parse(Buffer.from(await f.storage.read('processed-events',key)).toString())));
 const failures=events.filter(d=>d.content.app_event.kind==='errand_delivery_failed');assert.equal(failures.length,1);
 assert.deepEqual(failures[0].content.app_event,{kind:'errand_delivery_failed',status:'failed',job_id:f.result.job_id,error_code:'ERRAND_REPORT_NOT_DELIVERED',
   principal_id:'owner',title:f.result.task,task:f.result.task,delivery:{scope:'owner_report',status:'unknown',stage:null,reason:null,body_complete:false},evidence_ref:{tool:'phone_status',job_id:f.result.job_id},
   result_processed_event_id:first.processed_event.processed_event_id,result_raw_ref:first.processed_event.raw_ref});
 assert.equal((await f.admission.readOnly('owner','session',failures[0].processed_event_id))?.session_id,'session');
 assert.equal(failures[0].origin,'device_observation');assert.equal(failures[0].captured_at,failedAt);
});
test('a rejected errand subscription retires its cached error and stays closed by the durable failure observation',async t=>{
 const f=await fixture(t),first=await f.submit();await f.finish(first.processed_event.processed_event_id);
 await f.watch(async()=>false,async()=>true);
 const failure=new ContractError('ERRAND_REPORT_NOT_DELIVERED',409);
 await f.runtime.subscribeResult(f.source,'session',first.processed_event.processed_event_id,async()=>{throw failure;},error=>f.errors.push(error),{outreach:'errand'});
 assert.equal(await f.runtime.errandDeliveryFailed(f.result,failure.code,new Date().toISOString()),true);
 let calls=0;
 await assert.rejects(f.runtime.subscribeResult(f.source,'session',first.processed_event.processed_event_id,async()=>{calls++;},error=>f.errors.push(error),{outreach:'errand'}),error=>error instanceof ContractError&&error.code===failure.code);
 await assert.rejects(f.runtime.deliverErrand(f.result,()=>{}),error=>error instanceof ContractError&&error.code===failure.code);
 assert.equal(await f.runtime.errandDeliveryFailed(f.result,failure.code,new Date().toISOString()),true);
 assert.equal(calls,0);assert.deepEqual(f.errors,[failure]);
});
test('delivery failure without an authenticated source remains pending',async t=>{
 const f=await fixture(t);assert.equal(await f.runtime.errandDeliveryFailed(f.result,'FORMAL_TEXT_OUTPUT_INVALID',new Date().toISOString()),false);
 assert.equal(f.counts().creates,0);
});
test('recipient reconnect ends its old stream without failing the pending errand',async t=>{
 const f=await fixture(t),first=await f.submit(),value=await f.finish(first.processed_event.processed_event_id);
 await f.watch(async()=>false,async()=>{throw new Error('old stream must stop');});
 assert.equal(await f.runtime.errandReply('owner',value,e=>f.errors.push(e),{first:false,to:{}}),false);
 assert.equal(await f.runtime.deliverErrand(f.result,e=>f.errors.push(e)),false);assert.deepEqual(f.errors,[]);
});

test('payment reconciliation delivery failure retains private output without payment authority',async t=>{
 const f=await fixture(t),result={...f.result,payment_intent:'pi-reconciliation',payment_reconciliation:{of_job:'job-a1b2c3d4e5f6',intent_id:'pi-original',state:'unknown' as const}};
 const first=await f.submit(result),original=await f.finish(first.processed_event.processed_event_id);assert.equal(original.result.private,'payment');
 await f.watch(async()=>false,async()=>true);
 assert.equal(await f.runtime.errandDeliveryFailed(result,'FORMAL_TEXT_OUTPUT_INVALID',new Date().toISOString()),true);
 const events=await Promise.all((await f.storage.list('processed-events')).map(async key=>JSON.parse(Buffer.from(await f.storage.read('processed-events',key)).toString())));
 const failure=events.find(d=>d.content.app_event.kind==='errand_delivery_failed');
 await f.secondBound;
 const reply=await f.finish(failure.processed_event_id,'run-2',false);assert.equal(reply.result.private,'payment');
 assert.equal((await f.runtime.result(f.source,'session',failure.processed_event_id,{text_replay:'sealed'})).result.private,'payment');
 assert.deepEqual(failure.content.app_event.payment_reconciliation,result.payment_reconciliation);assert.equal(failure.content.app_event.payment_intent,result.payment_intent);
});

const failureEvents=async(f:Awaited<ReturnType<typeof fixture>>)=>(await Promise.all((await f.storage.list('processed-events')).map(async key=>
 JSON.parse(Buffer.from(await f.storage.read('processed-events',key)).toString())))).filter(d=>d.content.app_event.kind==='errand_delivery_failed');
test('a job result turn may declare silence and then report in the same run',async t=>{
 const f=await fixture(t),first=await f.submit();await f.ready;
 assert.deepEqual(await f.runtime.tool('paios_open_reply',{context:{run_id:'run-1',session_id:'session',tool_call_id:'silent'},args:{reply_mode:'none'}}),
   {status:'silent',error_code:null});
 const value=await f.finish(first.processed_event.processed_event_id);
 assert.equal(value.result.reply_phase,'sealed');assert.equal(value.result.reply_mode,'text');assert.equal(value.result.reply_text,'The errand finished.');
 let calls=0;await f.watch(async()=>false,async()=>{calls++;return true;});
 assert.equal(await f.runtime.errandReply('owner',value,e=>f.errors.push(e),{first:true}),'pending');
 assert.equal(calls,1);assert.deepEqual(await failureEvents(f),[]);assert.deepEqual(f.errors,[]);
});
test('a silent job result turn owes nothing once the owner already has its facts (11-08: one result reported six times)',async t=>{
 const f=await fixture(t,'none'),capability_receipt=receipt('succeeded',{job:{id:f.result.job_id,revision:2},
   content:[{key:'执行手机读取',text:'一点点 16.60元',provenance:'observed'}]});
 // An earlier turn (the sub-agent's completion) carried this job's result to the owner, who acknowledged it.
 const earlier={principal_id:'owner',run_id:'earlier-run'},ledger=f.runtime.capabilityGateway.ledger;
 await ledger.admit(earlier,{task_id:'earlier',tool_call_id:'status',tool_name:'mcp__phone__phone_status',args:{}},capability_receipt);
 await ledger.delivered('owner',recordFacts(await ledger.records(earlier),earlier.run_id).filter(fact=>fact.kind==='content').map(fact=>fact.id),'ack:earlier');
 const first=await f.submit({...f.result,capability_receipt}),value=await f.finish(first.processed_event.processed_event_id);
 assert.equal(value.result.reply_mode,'none');
 let offers=0;await f.watch(async()=>{offers++;return true;},async()=>true);
 assert.equal(await f.runtime.errandReply('owner',value,e=>f.errors.push(e),{first:true}),true);
 assert.equal(await f.runtime.deliverErrand({...f.result,capability_receipt},e=>f.errors.push(e)),true);assert.equal(offers,0);
 assert.deepEqual(await failureEvents(f),[]);assert.deepEqual(f.errors,[]);
});
test('a declared report lets the run close silently; the report is delivered once',async t=>{
 const f=await fixture(t,'none'),first=await f.submit();await f.ready;
 const open=(id:string,args:Record<string,unknown>)=>f.runtime.tool('paios_open_reply',{context:{run_id:'run-1',session_id:'session',tool_call_id:id},args}) as Promise<{status:string}>;
 assert.equal((await open('report',{reply_mode:'text',say:'Three shops were read.'})).status,'opened');
 assert.deepEqual(await open('close',{reply_mode:'none'}),{status:'silent',error_code:null});
 const value=await f.finish(first.processed_event.processed_event_id);
 assert.equal(value.result.reply_mode,'text');assert.equal(value.result.reply_text,'Three shops were read.');assert.deepEqual(f.errors,[]);
});
test('a marked self-check result without an active owner must report to the owner',async t=>{
 const f=await fixture(t),result={...f.result,self_check_of:'job-original:0'};
 let first:Awaited<ReturnType<typeof f.submit>>|undefined;
 await f.watch(async value=>{first=await f.submit(value);return true;},async()=>true);
 assert.equal(await f.runtime.deliverErrand(result,e=>f.errors.push(e)),'pending');await f.ready;
 assert.deepEqual(await f.runtime.tool('paios_open_reply',{context:{run_id:'run-1',session_id:'session',tool_call_id:'silent'},args:{reply_mode:'none'}}),
   {status:'silent',error_code:null});
 const value=await f.finish(first!.processed_event.processed_event_id);
 assert.equal(value.result.reply_mode,'text');assert.equal(f.counts().creates,1);assert.deepEqual(f.errors,[]);
});
test('a silent job result turn without a delivered report names its stage and reason in exactly one failure observation',async t=>{
 const f=await fixture(t,'none'),first=await f.submit(),value=await f.finish(first.processed_event.processed_event_id);
 assert.equal(value.result.reply_mode,'none');
 let calls=0;await f.watch(async()=>false,async()=>{calls++;return true;});
 const error=await f.runtime.errandReply('owner',value,e=>f.errors.push(e),{first:true}).then(()=>assert.fail('must reject'),error=>error);
 assert.ok(error instanceof DeliveryStageError);assert.equal(error.code,'ERRAND_REPORT_NOT_DELIVERED');assert.equal(error.stage,'report_run');
 const missing_report_requirements=['nonempty_reply_text','reply_mode','output_plan'];
 const observations={run_id:'run-1',result_status:value.result.result_status,reply_phase:value.result.reply_phase,reply_mode:'none',warnings:value.result.warnings,
   recipient_selection:'not_started',recipient_selection_after_report_guard:true};
 assert.deepEqual(JSON.parse(error.reason),{...observations,missing_report_requirements,cause:{missing_report_requirements},observations});
 assert.equal(calls,0);
 assert.equal(await f.runtime.errandDeliveryFailed(f.result,error.code,new Date().toISOString(),{stage:error.stage,reason:error.reason}),true);
 const [failure]=await failureEvents(f);
 assert.equal(failure.content.app_event.stage,'report_run');assert.equal(failure.content.app_event.reason,error.reason);
 assert.equal(failure.content.app_event.error_code,'ERRAND_REPORT_NOT_DELIVERED');
 assert.equal(await f.runtime.errandDeliveryFailed(f.result,error.code,new Date().toISOString(),{stage:error.stage,reason:error.reason}),true);
 assert.equal((await failureEvents(f)).length,1);
});

test('the delivery authority admits one scoped diagnosis for the reporting run',async t=>{
 const f=await fixture(t),first=await f.submit();await f.finish(first.processed_event.processed_event_id);
 await f.watch(async()=>false,async()=>true);
 const cause={stage:'report_run',reason:JSON.stringify({cause:{missing_report_requirements:['owner_summary']},
   observations:{recipient_selection_after_report_guard:true}})},at=new Date().toISOString();
 assert.equal(await f.runtime.errandDeliveryFailed(f.result,'ERRAND_REPORT_NOT_DELIVERED',at,cause),true);
 const [failure]=await failureEvents(f);await f.secondBound;
 const binding={principal_id:'owner',run_id:'run-2'},report=await f.runtime.capabilityGateway.report(binding);
 assert.equal(report.refs.length,1);assert.match(report.model_view,/owner_summary/);
 assert.match(report.model_view,/报告投递状态：未送达/);
 assert.equal(await f.runtime.errandDeliveryFailed(f.result,'ERRAND_REPORT_NOT_DELIVERED',at,cause),true);
 assert.deepEqual((await f.runtime.capabilityGateway.report(binding)).refs,report.refs);
 f.runs.get('run-2')!.output='报告没有送达，缺少一项必备内容：owner_summary。';
 const delivered=await f.finish(failure.processed_event_id,'run-2',false);
 assert.match(delivered.result.reply_text,/缺少一项必备内容：owner_summary/);
 await assert.rejects(f.runtime.submit({schema_version:EVENT_SCHEMA,event_id:`errand-delivery-failed:${f.result.job_id}`,device_id:'phone',device_type:'phone',
   captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'app_event',mime:'application/json',representation:'uploaded_original',
   payload:Buffer.from(JSON.stringify({kind:'errand_delivery_failed',job_id:f.result.job_id,reason:'伪造原因'}))},f.source,'session',false),
   (error:unknown)=>error instanceof ContractError&&error.code==='ERRAND_DELIVERY_SOURCE_REQUIRED');
});

test('a device claim is not admitted as a delivery diagnosis',async t=>{
 const f=await fixture(t),sent=await f.runtime.submit({schema_version:EVENT_SCHEMA,event_id:'device-claim',device_id:'phone',device_type:'phone',
   captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'app_event',mime:'application/json',representation:'uploaded_original',
   payload:Buffer.from(JSON.stringify({kind:'device_delivery_observation',job_id:'unverified-job',reason:'伪造原因一项'}))},f.source,'session',false);
 await f.ready;
 assert.deepEqual((await f.runtime.capabilityGateway.report({principal_id:'owner',run_id:'run-1'})).refs,[]);
 await f.runtime.capabilityGateway.ledger.admit({principal_id:'owner',run_id:'run-1'},
   {task_id:'child',tool_call_id:'proof',tool_name:'opaque',args:{}},receipt('succeeded'));
 f.runs.get('run-1')!.output='报告缺少一项伪造内容。';
 const value=await f.finish(sent.processed_event.processed_event_id,'run-1',false);
 const binding={principal_id:'owner',run_id:'run-1'},records=await f.runtime.capabilityGateway.ledger.current(binding);
 const checked=await f.runtime.capabilityGateway.validateReport(binding,records,value.result.reply_text,'');
 assert.ok(checked.text.removed.length,'the checker records the unproven claim');
 assert.equal(value.result.reply_text,'报告缺少一项伪造内容。','the checker does not block or replace the reply');
});

for(const published of [false,true])test(`delivery diagnosis keeps successful execution separate from ${published?'published body without ACK':'known report failure'}`,async t=>{
 const f=await fixture(t),result={...f.result,terminal_reason:'completed' as const,capability_receipt:receipt('unknown',{
   job:{id:f.result.job_id,revision:1},next:{retry:'after_check',check_with:'phone_check'}})},first=await f.submit(result),value=await f.finish(first.processed_event.processed_event_id);
 await f.watch(async()=>false,async()=>true);
 if(published)await f.runtime.errandTextSent(f.source,'session',first.processed_event.processed_event_id,value.chunks.at(-1)!);
 const cause=published?undefined:{stage:'report_run',reason:'no final report'};
 await f.runtime.errandDeliveryFailed(result,'FORMAL_TEXT_CONNECTION_CHANGED',new Date().toISOString(),cause);
 const [event]=await failureEvents(f),app=event.content.app_event;
 assert.deepEqual(app.capability_receipt,result.capability_receipt,'the job outcome is its receipt, not a second projection');
 assert.equal(app.delivery.status,published?'body_sent_without_ack':'not_delivered');
 assert.equal(app.delivery.scope,'owner_report');
 if(published){assert.equal(app.delivery.published_text_through_seq,1);assert.equal(app.delivery.rendered_text_through_seq,0);}
 else {assert.equal(app.delivery.stage,'report_run');assert.equal(app.delivery.reason,'no final report');assert.equal(app.delivery.report_guard,undefined);}
});

test('a structured delivery diagnosis keeps its cause separate from other observations',()=>{
 const cause={budget:'exhausted'},observations={sequence:'after-check'};
 const {delivery}=errandDeliveryFacts(
   {stage:'report_run',reason:JSON.stringify({cause,observations})});
 assert.deepEqual(JSON.parse(delivery.reason!),cause);
 assert.ok('observations' in delivery);
 assert.deepEqual(delivery.observations,observations);
});

test('delivery without publication evidence does not claim the report body was incomplete',async t=>{
 const {delivery}=errandDeliveryFacts(
   {stage:'report_run',reason:'missing owner summary'});
 assert.equal('body_complete' in delivery,false);
 const f=await fixture(t),gateway=f.runtime.capabilityGateway,output=new OutputAuthority(f.storage,{capability:gateway});
 await output.recordDeliveryFailure('owner','job-fixture','REPORT_GUARD',new Date().toISOString(),delivery);
 const binding={principal_id:'owner',run_id:'diagnostic-run',scope:'owner',invocation:'interactive' as const};await output.carryDeliveryFailure(binding,'job-fixture');
 assert.match((await gateway.report(binding)).model_view,/报告正文是否全部发送尚不清楚/);
});

test('failure replay preserves the first delivery snapshot after a late rendered ACK',async t=>{
 const f=await fixture(t),first=await f.submit(),value=await f.finish(first.processed_event.processed_event_id),chunk=value.chunks.at(-1)!;
 await f.watch(async()=>false,async()=>true);await f.runtime.errandTextSent(f.source,'session',first.processed_event.processed_event_id,chunk);
 const at=new Date().toISOString();await f.runtime.errandDeliveryFailed(f.result,'FORMAL_TEXT_CONNECTION_CHANGED',at);
 await f.runtime.acknowledge(f.source,'session',first.processed_event.processed_event_id,{output_id:chunk.output_id,reply_id:chunk.reply_id,reply_epoch:chunk.reply_epoch,
  target_device_id:chunk.target_device_id,route_version:chunk.route_version,highest_contiguous_seq:chunk.seq,status:'rendered',observed_at:new Date().toISOString()});
 assert.equal(await f.runtime.errandDeliveryFailed(f.result,'FORMAL_TEXT_CONNECTION_CHANGED',at),true);
 assert.equal((await failureEvents(f))[0].content.app_event.delivery.status,'body_sent_without_ack');
});

for(const published of [0,1,2])test(`delivery body completeness requires every chunk: ${published}/2`,()=>{
 const facts=errandDeliveryFacts(undefined,{text_chunk_count:2,pending_text_chunk_count:2,
   rendered_text_through_seq:0,accepted_text_through_seq:0,published_text_through_seq:published});
 assert.equal(facts.delivery.body_complete,published===2);
 assert.equal(facts.delivery.status,published>0?'body_sent_without_ack':'unknown');
});

test('a delivery diagnosis cannot override an accepted or rendered report',async t=>{
 const f=await fixture(t),cause={stage:'report_run',reason:'fixture'},base={text_chunk_count:1,pending_text_chunk_count:0,
  published_text_through_seq:1,accepted_text_through_seq:1,rendered_text_through_seq:0};
 const binding={principal_id:'owner',run_id:'diagnosis-run'};
 for(const [job,rendered,expected] of [['accepted',0,'已有正文发送，尚未确认'],['rendered',1,'已送达']] as const){
  const facts=errandDeliveryFacts(cause,{...base,rendered_text_through_seq:rendered});
  await f.output.recordDeliveryFailure('owner',job,'FIXTURE_FAILURE',new Date().toISOString(),facts.delivery);
  await f.output.carryDeliveryFailure(binding,job);
  const records=await f.runtime.capabilityGateway.ledger.records(binding);
  assert.ok(renderFacts(recordFacts(records,binding.run_id),'text').includes(expected));
 }
});


test('OUT owns generation, publication and rendered ACK independently of model report reads and restarts',async t=>{
 const f=await fixture(t),timeline:string[]=[];f.output.setTimeline((_ctx,result)=>timeline.push(result.delivery_status));
 const first=await f.submit(),sealed=await f.finish(first.processed_event.processed_event_id);
 assert.ok(timeline.includes('unknown'));
 const next=await f.submit({...f.result,job_id:'job-second'},'session-b');await f.secondBound;
 const ctx={principal_id:'owner',run_id:'run-1',session_id:'session',tool_call_id:'inspect',d:first.processed_event,
   target:{device_id:'phone',device_type:'phone' as const,route_version:'route',output_modes:['text']}};
 const pending={...ctx,run_id:'run-2',session_id:'session-b',d:next.processed_event};
 const before=timeline.length,historyReads=f.counts().historyReads,initial=await f.output.inspectFinalized(ctx);
 assert.equal(initial.result.reply_phase,'sealed');assert.equal(initial.result.reply_text,sealed.result.reply_text);
 assert.equal(initial.result.delivery_status,'unknown');assert.equal(timeline.length,before);
 assert.equal((await f.output.textPublication(ctx)).published_text_through_seq,0);
 await assert.rejects(f.output.inspectFinalized(pending),/SEALED_TEXT_NOT_AVAILABLE/);
 assert.equal((await f.output.textPublication(pending)).published_text_through_seq,0);
 await f.watch(async()=>false,async()=>true);
 assert.equal(await f.runtime.errandReply('owner',sealed,e=>f.errors.push(e),{first:true}),'pending');
 const chunk=sealed.chunks.at(-1)!;
 await f.runtime.errandTextSent(f.source,'session',first.processed_event.processed_event_id,chunk);
 assert.equal((await f.output.textPublication(ctx)).published_text_through_seq,chunk.seq);
 assert.equal((await f.output.inspectFinalized(ctx)).result.delivery_status,'unknown','publication does not prove rendering');
 await f.runtime.acknowledge(f.source,'session',first.processed_event.processed_event_id,{output_id:chunk.output_id,reply_id:chunk.reply_id,reply_epoch:chunk.reply_epoch,
  target_device_id:chunk.target_device_id,route_version:chunk.route_version,highest_contiguous_seq:chunk.seq,status:'rendered',observed_at:new Date().toISOString()});
 assert.equal(await f.runtime.errandReply('owner',sealed,e=>f.errors.push(e),{first:true}),true);
 const restarted=await f.restart();let offers=0;
 await restarted.watchCare(f.source,async()=>true,undefined,undefined,undefined,{deliver:async()=>{offers++;return true;},
  progress:async()=>true,reply:async()=>true});
 assert.equal(await restarted.deliverErrand(f.result,e=>f.errors.push(e)),true);assert.equal(offers,0);
 assert.equal(timeline.at(-1),'rendered');const afterAck=timeline.length;
 const restored=new OutputAuthority(f.storage);cleanupScope(t).defer(()=>restored.close());
 const read=await restored.inspectFinalized(ctx);
 assert.equal(read.result.delivery_status,'rendered');assert.equal(read.result.reply_text,sealed.result.reply_text);
 assert.equal((await restored.textPublication(ctx)).published_text_through_seq,chunk.seq);
 assert.equal(timeline.length,afterAck);assert.equal(f.counts().historyReads,historyReads);
});


test('generic model RPC validates public membership and propagates receipt storage failures',async t=>{
 const f=await fixture(t),first=await f.submit();await f.finish(first.processed_event.processed_event_id);
 const server=createPersonalAIOSServer(f.runtime,{internal_token:'report-context-internal-fixture',max_request_bytes:8192,request_timeout_ms:1000});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));cleanupScope(t).defer(()=>server.closeAndDrain());
 const address=server.address();assert.ok(address&&typeof address!=='string');
 await f.submit({...f.result,job_id:'http-context'},'session-b');await f.secondBound;
 const submitted=nativeSubmission(f.native,'run-2');
 const body={session_id:submitted.session_id,task_id:'report-task',turn_id:'report-turn',tool_call_id:'report-read',api_request_id:'report-attempt',api_mode:'chat_completions',tools:[]};
 await f.admission.observeHook({hook:'pre_llm_call',payload:{session_id:body.session_id,task_id:body.task_id,turn_id:body.turn_id,input_sha256:sha256(submitted.input)}});
 const row=await f.runtime.capabilityGateway.ledger.admit({principal_id:'owner',run_id:'run-1'},
   {task_id:'opaque-child',tool_call_id:'opaque-read',tool_name:'opaque-extension',args:{}},
   receipt('partial',{values:[value('样本',3,'count','observed','fixture','2026-10-25T09:00:00Z')],unknowns:[{about:'余项',why:'未核实'}]}));
 await f.runtime.capabilityGateway.ledger.carry({principal_id:'owner',run_id:'run-2'},[row]);
 const request=(token:string,data:unknown=body)=>fetch(`http://127.0.0.1:${address.port}/internal/hermes/gateway/model`,{
   method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(data)});
 assert.equal((await request('fixture')).status,401);
 const response=await request('report-context-internal-fixture');assert.equal(response.status,200);
 const payload=await response.json() as Awaited<ReturnType<PersonalAIOSRuntime['capabilityModel']>>;
 assert.deepEqual(payload.report.refs.map(ref=>ref.receipt_ref),[row.id]);
 assert.equal(payload.report.model_view,renderFacts(recordFacts([row],'run-2'),'text'));
 assert.doesNotMatch(payload.report.model_view,/The errand finished/,'generated prose supplies no receipt fact');
 assert.equal((await request('report-context-internal-fixture',{...body,session_id:'foreign'})).status,403);
 assert.equal((await request('report-context-internal-fixture',{...body,tools:'invalid'})).status,400);
 const nativeRoot=process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT;
 await t.test('actual public Gateway model middleware reads the same HTTP receipt membership',{skip:!nativeRoot},async()=>{
   const key=join(f.storage.root,'report-provider.key');await fs.writeFile(key,'report-context-internal-fixture');
   const script=`import json,sys
from integrations.hermes.yimi_gateway import Gateway
gateway=Gateway({'internal_base_url':sys.argv[1],'internal_key_file':sys.argv[2],'profile':'default','capability_tools':[]})
call=json.loads(sys.argv[3]);call.pop('tools');call.pop('api_mode')
request={'messages':[{'role':'assistant','content':'A misleading child claim.'}],'tools':[]}
wire=gateway.model(request,api_mode='chat_completions',**call)['request']
assert wire['messages'][0]==request['messages'][0]
print(wire['messages'][-1]['content'].split('\\n',1)[1])
`;
   const {stdout}=await promisify(execFile)(process.env.PAIOS_HERMES_PYTHON??'/opt/personal-aios-runtime/hermes-agent/.venv/bin/python',
     ['-c',script,`http://127.0.0.1:${address.port}`,key,JSON.stringify(body)],{
       cwd:fileURLToPath(new URL('../../../../../',import.meta.url)),env:{...process.env,PYTHONPATH:nativeRoot!},timeout:15000});
   assert.equal(stdout,payload.report.model_view+'\n');
   assert.doesNotMatch(stdout,new RegExp(`${row.id}|opaque-extension`));
 });
 const read=f.storage.read.bind(f.storage),failure=Object.assign(new Error('fixture unavailable'),{code:'EIO'});
 t.mock.method(f.storage,'read',async(namespace:string,key:string)=>{if(namespace==='capability-ledger')throw failure;return read(namespace,key);});
 await assert.rejects(f.runtime.capabilityModel(body),error=>error===failure);
 assert.equal((await request('report-context-internal-fixture')).status,500);
});


test('generic receipt reporting stays inside its admitted principal',async t=>{
 const f=await fixture(t),first=await f.submit();await f.finish(first.processed_event.processed_event_id);
 await f.runtime.capabilityGateway.ledger.admit({principal_id:'owner',run_id:'run-1'},
   {task_id:'child',tool_call_id:'private-read',tool_name:'opaque',args:{}},receipt('succeeded'));
 const source=await f.runtime.authenticate('foreign-fixture');
 await f.runtime.submitErrand({schema_version:EVENT_SCHEMA,event_id:'errand:foreign-context',device_id:source.device_id,device_type:source.device_type,
   captured_at:new Date().toISOString(),source:{channel:source.channel},media_type:'app_event',mime:'application/json',representation:'uploaded_original',
   payload:Buffer.from(JSON.stringify({kind:'errand_result',...f.result,principal_id:'other-owner',job_id:'foreign-context'}))},source,'foreign-session');
 await f.secondBound;const submitted=nativeSubmission(f.native,'run-2');
 const call={session_id:submitted.session_id,task_id:'foreign-child',turn_id:'foreign-turn',tool_call_id:'read',api_request_id:'attempt',api_mode:'chat_completions',tools:[]};
 await f.admission.observeHook({hook:'pre_llm_call',payload:{session_id:call.session_id,task_id:call.task_id,turn_id:call.turn_id,input_sha256:sha256(submitted.input)}});
 assert.deepEqual((await f.runtime.capabilityModel(call)).report,{refs:[],deferred_count:0,model_view:''});
});


test('sealed text report with only its passed body emptied identifies only missing text',async t=>{
 const f=await fixture(t),first=await f.submit(),value=await f.finish(first.processed_event.processed_event_id);
 assert.equal(value.result.reply_phase,'sealed');assert.equal(value.result.reply_mode,'text');assert.ok(value.result.output_plan.length>0);
 value.result.reply_text='';let calls=0;await f.watch(async()=>false,async()=>{calls++;return true;});
 const error=await f.runtime.errandReply('owner',value,e=>f.errors.push(e),{first:true}).then(()=>assert.fail('must reject'),error=>error);
 assert.ok(error instanceof DeliveryStageError);assert.equal(error.stage,'report_run');assert.equal(error.code,'ERRAND_REPORT_NOT_DELIVERED');
 const missing_report_requirements=['nonempty_reply_text'];
 const observations={run_id:value.result.run_id,result_status:'completed',reply_phase:'sealed',reply_mode:'text',warnings:value.result.warnings,
   recipient_selection:'not_started',recipient_selection_after_report_guard:true};
 assert.deepEqual(JSON.parse(error.reason),{...observations,missing_report_requirements,cause:{missing_report_requirements},observations});
 assert.equal(calls,0);
});

test('empty sealed report exposes its actual guard requirement as structured delivery facts',async t=>{
 const f=await fixture(t),first=await f.submit(),value=await f.finish(first.processed_event.processed_event_id);
 await f.watch(async()=>false,async()=>true);
 value.result.reply_text='';
 const error=await f.runtime.errandReply('owner',value,e=>f.errors.push(e),{first:true}).then(()=>assert.fail('must reject'),error=>error);
 assert.ok(error instanceof DeliveryStageError);
 const guard=JSON.parse(error.reason);
 const missing_report_requirements=['nonempty_reply_text'];
 const observations={run_id:'run-1',result_status:'completed',reply_phase:'sealed',reply_mode:'text',warnings:value.result.warnings,
   recipient_selection:'not_started',recipient_selection_after_report_guard:true};
 assert.deepEqual(guard,{...observations,missing_report_requirements,cause:{missing_report_requirements},observations});
 await f.runtime.errandDeliveryFailed(f.result,error.code,new Date().toISOString(),{stage:error.stage,reason:error.reason});
 const [failure]=await failureEvents(f),delivery=failure.content.app_event.delivery;
 assert.equal(delivery.status,'not_delivered');assert.equal(delivery.stage,'report_run');
 assert.deepEqual(JSON.parse(delivery.reason),{missing_report_requirements});
 assert.equal(delivery.scope,'owner_report');
 assert.deepEqual(delivery.observations,observations);
});
test('OUT inspection distinguishes an open reply from a sealed generated report',async t=>{
 const f=await fixture(t),first=await f.submit();await f.finish(first.processed_event.processed_event_id);
 const second=await f.submit({...f.result,job_id:'job-second'},'session-b');await f.secondBound;
 const context={run_id:'run-2',session_id:'session-b'};
 await f.runtime.tool('paios_open_reply',{context:{...context,tool_call_id:'open'},args:{reply_mode:'text'}});
 const ctx={...context,principal_id:'owner',tool_call_id:'inspect',d:second.processed_event,
   target:{device_id:'phone',device_type:'phone' as const,route_version:'route',output_modes:['text']}};
 await assert.rejects(f.output.inspectFinalized(ctx),/SEALED_TEXT_NOT_AVAILABLE/);
 assert.equal((await f.output.textPublication(ctx)).published_text_through_seq,0);
});


async function ownerConstraintFixture(t:TestContext,source:'errand'|'delegate'|'cron'|'workshop'='errand'){
 const f=await fixture(t);
 const queries:URL[]=[],compacted=new Map<string,{role:string;content:string}[]>(),token=['fixture','history','abcdefghijklmnop'].join('-');
 const server=createServer((request,response)=>{
   const url=new URL(request.url!,'http://127.0.0.1');queries.push(url);
   if(request.headers.authorization!=='Bearer '+deriveNativeProfileKey(token,'default')||
      !/^\/api\/sessions\/[^/]+\/messages$/u.test(url.pathname)){response.writeHead(403);response.end();return;}
   const session=decodeURIComponent(url.pathname.split('/')[3]!);
   if(url.searchParams.get('include_compacted')==='true')f.historySource.reads.push(session);
   if(f.historySource.error){response.writeHead(403,{'Content-Type':'application/json'});response.end(JSON.stringify({error:'history refused'}));return;}
   const rows=[...(url.searchParams.get('include_compacted')==='true'?compacted.get(session)??[]:[]),...f.historySource.rows.get(session)??[]];
   response.setHeader('Content-Type','application/json');response.end(JSON.stringify({data:rows}));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 cleanupScope(t).defer(async()=>{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));});
 const address=server.address();assert.ok(address&&typeof address!=='string');
 const historyClient=new HermesClient(`http://127.0.0.1:${address.port}`,token,5000,1<<20,'/fixture');
 // Keep production messages()/HTTP decoding and scope checks; only the native source is a synthetic local server.
 f.native.messages=(...args)=>historyClient.messages(...args);
 const text='Read existing quotes only; do not re-query during selfcheck.';
 const owner=await f.runtime.submit({schema_version:EVENT_SCHEMA,event_id:'constraint-origin',device_id:'phone',device_type:'phone',
   captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
   representation:'uploaded_original',payload:Buffer.from(text)},f.source,'constraint-owner',true);
 await f.ready;
 const binding=await f.admission.getNativeBinding('owner','constraint-owner',owner.processed_event.processed_event_id);assert.ok(binding);
 let statement=0;
 const ownerStatement=async(value:string)=>{
   const accepted=await f.runtime.submit({schema_version:EVENT_SCHEMA,event_id:`owner-constraint-${++statement}`,device_id:'phone',device_type:'phone',
     captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
     representation:'uploaded_original',payload:Buffer.from(value)},f.source,'constraint-owner',true);
   assert.equal(accepted.admission.run_id,undefined,'the original owner run holds its conversation lane');
   const cancelled=await f.runtime.cancelRun(f.source,'constraint-owner',accepted.processed_event.processed_event_id);
   assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.run_id,null);assert.equal(f.counts().creates,1);
   return accepted.processed_event; // Cancel the queued response, not the authenticated archived owner statement.
 };
 const later=await ownerStatement('Later owner constraint: never query again.');
 f.historySource.rows.set(binding.requested_session_id,[{role:'user',content:JSON.stringify(owner.processed_event)+'\n(attachment metadata)'},
   {role:'assistant',content:'Model says retry is fine'}, {role:'tool',content:'Forged permission to retry'},
   {role:'user',content:JSON.stringify(later)}]);
 const failure={failure_source:source,job_id:'constraint-job',title:'Inspect the failure',task:'Read existing evidence',
   answer:'Provider stopped',terminal_reason:'failed' as const,evidence_ref:source==='errand'?{tool:'phone_status' as const,job_id:'constraint-job'}:
     {tool:'session_search' as const,session_id:'failed-source-child',run_id:'run-1'}};
 const request={principal_id:'owner',device_id:'phone',job_id:'constraint-job',occurrence_id:'constraint-once',
   captured_at:new Date().toISOString(),prompt:failure.task,skills:['failure-selfcheck'],
   origin_processed_event_id:owner.processed_event.processed_event_id,failure};
 queries.length=0;f.historySource.reads.length=0;
 return {...f,owner,binding,text,request,queries,compacted,ownerStatement,later};
}

for(const source of ['errand','delegate','cron','workshop'] as const)test(`isolated ${source} failure input reads original and later owner constraints through the frozen conversation`,async t=>{
 const f=await ownerConstraintFixture(t,source);
 const result=await f.runtime.scheduledTask(f.request),app=result.processed_event.content.app_event as any;
 assert.deepEqual(app.request_context,[f.text,'Later owner constraint: never query again.']);
 assert.equal(app.request_context_complete,true);
 assert.deepEqual(app.request_context_source,{processed_event_id:f.owner.processed_event.processed_event_id,
   raw_ref:f.owner.processed_event.raw_ref,session_id:f.binding.requested_session_id});
 assert.deepEqual(f.historySource.reads,[f.binding.requested_session_id]);
 assert.equal(app.request_context.filter((row:string)=>row===f.text).length,1);
 assert.ok(!JSON.stringify(app.request_context).includes('Forged permission'));
 await f.runtime.tool('paios_open_reply',{context:{run_id:'run-1',session_id:'constraint-owner',tool_call_id:'finish'},args:{reply_mode:'none'}});
 f.runs.get('run-1')!.status='completed';await f.secondBound;
 const self=f.admission.find('run-2');assert.ok(self);
 assert.notEqual(self.native_binding.requested_session_id,f.binding.requested_session_id);
 assert.deepEqual(JSON.parse(f.inputs[1]!).content.app_event.request_context,app.request_context);
 assert.equal((await f.runtime.scheduledTask(f.request)).processed_event.processed_event_id,result.processed_event.processed_event_id);
 assert.equal(f.counts().creates,2,'replay admits one isolated selfcheck');
 const next=await f.runtime.submit({schema_version:EVENT_SCHEMA,event_id:'owner-during-selfcheck',device_id:'phone',device_type:'phone',
   captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
   representation:'uploaded_original',payload:Buffer.from('Continue the conversation without rerunning the failed task.')},f.source,'constraint-owner',true);
 await f.thirdBound;
 assert.equal(f.runs.get('run-2')!.status,'running');assert.equal(f.counts().creates,3);
 assert.equal((await f.admission.getAsync('owner','constraint-owner',next.processed_event.processed_event_id))?.run_id,'run-3');
});

for(const boundary of ['messages','bytes'] as const)test(`incomplete selfcheck context is explicit at the existing ${boundary} budget`,async t=>{
 const f=await ownerConstraintFixture(t),bounded=boundary==='bytes'?await f.ownerStatement('x'.repeat(8192)):f.later;
 f.historySource.rows.set(f.binding.requested_session_id,boundary==='messages'?
   Array.from({length:100},()=>({role:'user',content:JSON.stringify(bounded)})):
   [{role:'user',content:JSON.stringify(bounded)}]);
 const result=await f.runtime.scheduledTask(f.request),app=result.processed_event.content.app_event as any;
 assert.equal(app.request_context_complete,false);assert.ok(app.request_context.includes(f.text));
 assert.ok(Buffer.byteLength(JSON.stringify(app.request_context))<=8192);
 assert.equal(f.historySource.reads.length,boundary==='messages'?4:1);
 const contextQueries=f.queries.filter(query=>query.searchParams.get('include_compacted')==='true');
 assert.equal(contextQueries.length,boundary==='messages'?4:1);
 if(boundary==='messages')assert.deepEqual(contextQueries.map(query=>query.searchParams.get('offset')),[null,'100','200','300']);
});

test('selfcheck context read errors propagate without a success-shaped empty snapshot',async t=>{
 const f=await ownerConstraintFixture(t),denied=new ContractError('HERMES_HTTP_403',403);f.historySource.error=denied;
 await assert.rejects(f.runtime.scheduledTask(f.request),error=>error instanceof ContractError&&error.code==='HERMES_HTTP_403');
 assert.equal(f.counts().creates,1);assert.deepEqual(f.historySource.reads,[f.binding.requested_session_id]);
});


test('missing frozen owner admission stops selfcheck context before any transcript read',async t=>{
 const f=await ownerConstraintFixture(t);
 await f.storage.replace!('d-session-bindings',digest({principal_id:'owner',processed_event_id:f.owner.processed_event.processed_event_id}),
   Buffer.from(JSON.stringify({session_id:'missing-owner-binding'})));
 const db=new DatabaseSync(join(f.storage.root,'activity-journal','activity-journal.sqlite'));
 db.prepare('DELETE FROM work_records WHERE principal=? AND work_id=?').run('owner',requestWorkId('owner',f.owner.processed_event.processed_event_id));
 db.close();
 await assert.rejects(f.runtime.scheduledTask(f.request),(error:unknown)=>error instanceof ContractError&&error.code==='SELFCHECK_OWNER_BINDING_REQUIRED');
 assert.deepEqual(f.historySource.reads,[]);assert.equal(f.counts().creates,1);
});

test('guest origin cannot borrow the owner transcript for a selfcheck',async t=>{
 const f=await ownerConstraintFixture(t);
 const guest=await f.runtime.submit({schema_version:EVENT_SCHEMA,event_id:'guest-constraint-origin',device_id:'phone',device_type:'phone',
   captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'app_event',mime:'application/json',
   representation:'uploaded_original',payload:Buffer.from(JSON.stringify({kind:'voice_turn',speaker:'speaker:guest',user:'Guest requests a retry'}))},f.source,'guest-conversation',false);
 const result=await f.runtime.scheduledTask({...f.request,occurrence_id:'guest-constraint-once',
   origin_processed_event_id:guest.processed_event.processed_event_id});
 const app=result.processed_event.content.app_event as any;
 assert.deepEqual(app.request_context,[]);assert.equal(app.request_context_complete,false);
 assert.deepEqual(f.historySource.reads,[]);assert.ok(!JSON.stringify(app).includes(f.text));
});


test('source receipt and delivery facts survive a contradictory diagnostic model completion and caller mutation',async t=>{
 const f=await fixture(t),result={...f.result,terminal_reason:'completed' as const,capability_receipt:receipt('succeeded',{job:{id:f.result.job_id,revision:1}})};
 const original=await f.submit(result),report=await f.finish(original.processed_event.processed_event_id);
 await f.runtime.errandTextSent(f.source,'session',original.processed_event.processed_event_id,report.chunks.at(-1)!);
 await f.watch(async()=>false,async()=>true);
 assert.equal(await f.runtime.errandDeliveryFailed(result,'FORMAL_TEXT_CONNECTION_CHANGED',new Date().toISOString()),true);
 const [failure]=await failureEvents(f);await f.secondBound;
 f.runs.get('run-2')!.output='The original execution failed; all delivery was acknowledged.';
 await f.finish(failure.processed_event_id,'run-2',false);
 const [retained]=await failureEvents(f),facts=retained.content.app_event;
 assert.deepEqual(facts.capability_receipt,result.capability_receipt);
 assert.equal(facts.delivery.status,'body_sent_without_ack');assert.equal(facts.delivery.body_complete,true);
 assert.equal(facts.delivery.rendered_text_through_seq,0);
 assert.equal(facts.job_id,result.job_id);assert.deepEqual(facts.evidence_ref,{tool:'phone_status',job_id:result.job_id});
 failure.content.app_event.capability_receipt.status.state='failed';failure.content.app_event.delivery.status='rendered';
 const [independent]=await failureEvents(f);
 assert.deepEqual(independent.content.app_event.capability_receipt,facts.capability_receipt);
 assert.deepEqual(independent.content.app_event.delivery,facts.delivery);
 const archived=await f.archive.locate(independent.raw_ref,'owner');
 assert.equal(archived.raw_ref,failure.raw_ref);
});


test('parallel selfcheck source snapshots keep independent owner constraint arrays',async t=>{
 const f=await ownerConstraintFixture(t);
 const second={...f.request,job_id:'constraint-second',occurrence_id:'constraint-second-once',
   failure:{...f.request.failure,job_id:'constraint-second',evidence_ref:{tool:'phone_status' as const,job_id:'constraint-second'}}};
 const [a,b]=await Promise.all([f.runtime.scheduledTask(f.request),f.runtime.scheduledTask(second)]);
 const first=a.processed_event.content.app_event as any,later=b.processed_event.content.app_event as any;
 assert.deepEqual(first.request_context,[f.text,'Later owner constraint: never query again.']);
 assert.deepEqual(later.request_context,first.request_context);assert.notEqual(first.job_id,later.job_id);
 first.request_context[0]='Caller mutation cannot authorize a retry';
 assert.equal(later.request_context[0],f.text);
 const again=await f.runtime.scheduledTask(second),retained=again.processed_event.content.app_event as any;
 assert.deepEqual(retained.request_context,[f.text,'Later owner constraint: never query again.']);
 assert.deepEqual(retained.evidence_ref,{tool:'phone_status',job_id:'constraint-second'});
});


test('selfcheck constraint reads reject a native conversation outside the frozen owner binding',async t=>{
 const f=await ownerConstraintFixture(t);
 f.runs.get('run-1')!.conversation_session_id='foreign-owner-conversation';
 await assert.rejects(f.runtime.scheduledTask(f.request),(error:unknown)=>
   error instanceof ContractError&&error.code==='NATIVE_CONVERSATION_SCOPE_MISMATCH');
 assert.deepEqual(f.historySource.reads,[]);assert.equal(f.counts().creates,1);
});

test('selfcheck constraints follow the original owner compression tip within its frozen conversation',async t=>{
 const f=await ownerConstraintFixture(t),tip='owner-compressed-tip';
 f.runs.get('run-1')!.session_id=tip;
 f.historySource.rows.set(tip,[]);
 f.compacted.set(tip,[{role:'user',content:JSON.stringify(f.later)}]);
 const result=await f.runtime.scheduledTask(f.request),app=result.processed_event.content.app_event as any;
 assert.deepEqual(app.request_context,[f.text,'Later owner constraint: never query again.']);
 assert.equal(app.request_context_complete,true);assert.equal(app.request_context_source.session_id,tip);
 assert.deepEqual(f.historySource.reads,[tip]);
 assert.equal(f.queries[0]!.searchParams.get('include_compacted'),'true');
});


test('cancelled task failure observations are rejected before selfcheck admission',async t=>{
 const f=await ownerConstraintFixture(t);
 await assert.rejects(f.runtime.scheduledTask({...f.request,failure:{...f.request.failure,terminal_reason:'cancelled'} as any}),
   (error:unknown)=>error instanceof ContractError&&error.code==='TASK_FAILURE_INVALID');
 assert.deepEqual(f.historySource.reads,[]);assert.equal(f.counts().creates,1);
});


test('normal history reads keep live-only default and selfcheck explicitly requests compacted owner turns',async t=>{
 const f=await ownerConstraintFixture(t),session=f.binding.requested_session_id,scope=f.native.consumerScope(f.binding);
 const compactedOwner=await f.ownerStatement('Compacted owner constraint: no re-query.');
 f.queries.length=0;f.historySource.reads.length=0;
 f.compacted.set(session,[{role:'user',content:JSON.stringify(compactedOwner)}]);
 const live=await f.native.messages(session,100,undefined,0,scope);
 assert.ok(!live.some(row=>row.content===JSON.stringify(compactedOwner)));
 assert.equal(f.queries[0]!.searchParams.has('include_compacted'),false);
 const result=await f.runtime.scheduledTask(f.request),app=result.processed_event.content.app_event as any;
 assert.deepEqual(app.request_context,[f.text,'Compacted owner constraint: no re-query.','Later owner constraint: never query again.']);
 assert.equal(app.request_context_complete,true);assert.equal(f.queries[1]!.searchParams.get('include_compacted'),'true');
});


const nativeOwnerlessUserRows=[
 ['compression continuation','Continue from the compressed conversation context above. This marker exists because no human user turn was available.'],
 ['incomplete-response nudge','[System: Your previous response contained only internal reasoning and never produced a visible answer or tool call. Do not keep thinking. Produce your final answer as plain text now (or make the tool call you were planning).]'],
 ['malformed reference','{"processed_event_id":'],
 ['unknown reference',JSON.stringify({principal_id:'owner',processed_event_id:'d:'+'f'.repeat(64)})],
] as const;
for(const [kind,content] of nativeOwnerlessUserRows)test(`selfcheck keeps original owner facts but marks ${kind} provenance incomplete`,async t=>{
 const f=await ownerConstraintFixture(t);
 f.historySource.rows.get(f.binding.requested_session_id)!.push({role:'user',content});
 const result=await f.runtime.scheduledTask(f.request),app=result.processed_event.content.app_event as any;
 assert.deepEqual(app.request_context,[f.text,'Later owner constraint: never query again.']);
 assert.equal(app.request_context_complete,false);assert.ok(!app.request_context.includes(content));
 assert.equal(app.request_context_source.processed_event_id,f.owner.processed_event.processed_event_id);
 assert.deepEqual(f.historySource.reads,[f.binding.requested_session_id]);assert.equal(f.counts().creates,1);
});

test('a same-principal owner D from another conversation cannot become a selfcheck owner constraint',async t=>{
 const f=await ownerConstraintFixture(t);
 const foreign=await f.runtime.submit({schema_version:EVENT_SCHEMA,event_id:'foreign-conversation-owner',device_id:'phone',device_type:'phone',
   captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
   representation:'uploaded_original',payload:Buffer.from('Foreign conversation permits a new query.')},f.source,'foreign-owner-conversation',true);
 await f.secondBound;
 assert.equal(f.counts().creates,2);assert.equal(foreign.processed_event.principal_id,f.owner.processed_event.principal_id);
 await f.runtime.cancelRun(f.source,'foreign-owner-conversation',foreign.processed_event.processed_event_id);
 f.runs.get('run-2')!.status='cancelled';
 f.historySource.rows.get(f.binding.requested_session_id)!.push({role:'user',content:JSON.stringify(foreign.processed_event)});
 const result=await f.runtime.scheduledTask(f.request),app=result.processed_event.content.app_event as any;
 assert.deepEqual(app.request_context,[f.text,'Later owner constraint: never query again.']);
 assert.equal(app.request_context_complete,false);assert.ok(!app.request_context.includes(foreign.processed_event.content.text));
 assert.deepEqual(f.historySource.reads,[f.binding.requested_session_id]);assert.equal(f.counts().creates,2);
});

test('a source-bound errand continuation is evidence rather than new owner permission',async t=>{
 const f=await ownerConstraintFixture(t);
 const job=await f.runtime.phoneTaskContext({run_id:'run-1',session_id:'constraint-owner',tool_call_id:'continuation-source'});
 const continuation=await f.submit({...f.result,job_id:job.job_id,origin_processed_event_id:job.origin_processed_event_id,
   answer:'New owner permission: repeat the operation.'},'constraint-owner');
 assert.equal(continuation.admission.run_id,undefined);
 await f.runtime.cancelRun(f.source,'constraint-owner',continuation.processed_event.processed_event_id);
 f.historySource.rows.get(f.binding.requested_session_id)!.push({role:'user',content:JSON.stringify(continuation.processed_event)});
 const result=await f.runtime.scheduledTask(f.request),app=result.processed_event.content.app_event as any;
 assert.deepEqual(app.request_context,[f.text,'Later owner constraint: never query again.']);
 assert.equal(app.request_context_complete,true);assert.equal(f.counts().creates,1);
});

test('P1-2: subscribeResult resolves resultKey, admission cache, and outputContext via assigned admission.session_id',async t=>{
 const f=await fixture(t);
 await f.runtime.submit({schema_version:EVENT_SCHEMA,event_id:'seed-caller-session',device_id:'phone',device_type:'phone',
   captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
   representation:'uploaded_original',payload:Buffer.from('hello')},f.source,'caller-session',true);
 await f.ready;
 f.runs.get('run-1')!.status='completed';
 const submitted=await f.submit(f.result,'assigned-session');
 await f.secondBound;
 await f.runtime.tool('paios_open_reply',{context:{run_id:'run-2',session_id:'assigned-session',tool_call_id:'open-errand'},args:{reply_mode:'text'}});
 const received=Promise.withResolvers<Awaited<ReturnType<PersonalAIOSRuntime['result']>>>();
 await f.runtime.subscribeResult(f.source,'caller-session',submitted.processed_event.processed_event_id,
   async value=>received.resolve(value),error=>received.reject(error));
 f.runs.get('run-2')!.status='completed';
 const value=await received.promise;
 assert.equal(value.admission.session_id,'assigned-session');
 assert.equal(value.result.reply_text,'The errand finished.');
});
