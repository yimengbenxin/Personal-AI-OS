import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CapabilityGateway} from '../src/capability/gateway.ts';
import {packageCatalog} from '../src/capability/packages.ts';
import {recordFacts,projectFacts,renderFacts,MAX_RENDERED_FACTS,MAX_FACT_CHARACTERS} from '../src/capability/renderer.ts';
import {checkReport} from '../src/capability/checker.ts';
import {PosixStorage} from '../src/storage.ts';
import {receipt,effect,value,type Receipt} from '../../../../../capability/sdk/ts/receipt.ts';

const binding={principal_id:'owner',run_id:'run'};
const at='2026-10-25T09:00:00Z';
async function fixture(t:test.TestContext){
  const root=await mkdtemp(join(tmpdir(),'capability-report-')),storage=new PosixStorage(root);
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const gateway=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
  const admit=(body:Receipt,task='child-a',call='call-a',run=binding)=>gateway.ledger.admit(run,
    {task_id:task,tool_call_id:call,tool_name:'opaque-extension',args:{}},body);
  return {gateway,storage,admit};
}

test('pipeline and confirmation receipts stay in the ledger but are not owner facts',async t=>{
  const {storage}=await fixture(t);
  const gateway=new CapabilityGateway(storage,async()=>({action:'allow'}),packageCatalog({enabled:['ts-delivery'],gateway:['ts-delivery']}));
  const hidden=receipt('cancelled',{effects:[effect('observe','opaque_tool','inspect','unknown','fixture')],
    values:[value('error_code',null,'none','observed','platform:fixture',at),
      value('failure_code','GATEWAY_DECIDE_FAILED','none','observed','platform:fixture',at),
      value('confirmation_id','card-test-42','none','observed','platform:fixture',at)],
    content:[{key:'confirmation',text:'请用新的工具调用继续。',provenance:'observed'}],
    unknowns:[{about:'retry_status',why:'没有回执'}]});
  await gateway.ledger.admit(binding,{task_id:'pipeline',tool_call_id:'open',tool_name:'mcp__platform_ts__paios_open_reply',args:{}},hidden);
  const approval={task_id:'approval',tool_call_id:'confirm',tool_name:'opaque',args:{}};
  await gateway.ledger.admit(binding,approval,hidden);
  await gateway.ledger.admit(binding,{...approval,owner_facts:false},hidden);
  await gateway.ledger.admit(binding,{task_id:'old-approval',tool_call_id:'old',tool_name:'opaque',args:{},phase:'result'},hidden);
  await gateway.ledger.admit(binding,{task_id:'preparation',tool_call_id:'prepare',tool_name:'opaque',args:{},phase:'result',preparation_result:true},
    receipt('succeeded',{content:[{key:'准备',text:'准备完成。',provenance:'observed'}]}));
  await gateway.ledger.admit(binding,{task_id:'business',tool_call_id:'work',tool_name:'opaque',args:{}},
    receipt('failed',{content:[{key:'原因',text:'没能确认聊天窗口。',provenance:'observed'}]}));
  const hook=await gateway.receipt({...binding,scope:'owner',invocation:'interactive'},
    {session_id:'session',turn_id:'turn',api_request_id:'run',task_id:'pipeline-hook',tool_call_id:'open-hook',
      tool_name:'mcp__platform_ts__paios_open_reply',args:{reply_mode:'text'},
      result:{status:'opened',error_code:null}});
  assert.equal(hook.model_view,null);
  assert.equal((await gateway.ledger.records(binding)).length,6);
  const report=await gateway.report(binding);
  assert.equal(report.refs.length,2);assert.match(report.model_view,/没能确认聊天窗口/u);assert.match(report.model_view,/准备完成/u);
  assert.doesNotMatch(report.model_view,/paios_open_reply|confirmation|card-test-42|opaque_tool|error_code|failure_code|GATEWAY_DECIDE_FAILED|retry_status|（观察）|请用新的工具/u);
});

test('business receipts do not turn internal action or reason codes into owner facts',async t=>{
  const {gateway,admit}=await fixture(t);
  await admit(receipt('unknown',{status:{reason_code:'PHONE_DISCONNECTED'},
    unknowns:[{about:'outcome',why:'PHONE_DISCONNECTED'}]}),'phone','phone-call');
  await admit(receipt('succeeded',{effects:[effect('workspace','报告','edit_file','service_ack','fixture')]}),'file','file-call');
  await admit(receipt('failed',{unknowns:[{about:'聊天窗口',why:'没能确认聊天窗口'}]}),'message','message-call');
  const {model_view}=await gateway.report(binding);
  assert.doesNotMatch(model_view,/PHONE_DISCONNECTED|outcome|edit_file|回执未指定核查/u);
  assert.match(model_view,/结果尚未核实/u);
  assert.match(model_view,/报告.*服务已确认/u);
  assert.match(model_view,/没能确认聊天窗口/u);
});

test('report takes only admitted sibling receipts and preserves partial, unknown and provenance facts',async t=>{
  const {gateway,admit}=await fixture(t);
  const first=await admit(receipt('succeeded',{effects:[effect('observe','样本甲','读取','verified','fixture')],
    values:[value('计数甲',3,'count','observed','sensor-fixture',at)]}));
  const second=await admit(receipt('partial',{effects:[effect('workspace','样本乙','写入','not_verified','fixture')],
    values:[value('估计乙',4,'count','inferred','model-fixture',at)],
    unknowns:[{about:'样本乙',why:'尚无独立核验'}]}),'child-b','call-b');
  await admit(receipt('unknown',{unknowns:[{about:'样本丙',why:'未取得回执'}]}),'child-c','call-c');
  await admit(receipt('succeeded',{content:[{key:'outside',text:'隔离运行内容',provenance:'observed'}]}),'child-d','call-d',
    {...binding,run_id:'foreign'});
  const report=await gateway.report(binding),rows=await gateway.ledger.current(binding);
  assert.deepEqual(report.refs.map(ref=>ref.receipt_ref),rows.map(row=>row.id));
  assert.ok(report.refs.some(ref=>ref.receipt_ref===first.id&&ref.task_id==='child-a'));
  assert.ok(report.refs.some(ref=>ref.receipt_ref===second.id&&ref.task_id==='child-b'));
  assert.match(report.model_view,/部分完成|尚未核实/u);
  assert.match(report.model_view,/尚未核验|尚无独立核验/u);
  assert.doesNotMatch(report.model_view,/隔离运行内容/u);
  assert.match(report.model_view,/计数甲：3个/u);assert.equal(first.receipt.values[0]!.source,'sensor-fixture');
  assert.match(report.model_view,/估计乙：4个/u);assert.equal(second.receipt.values[0]!.provenance,'inferred');
  assert.equal(report.deferred_count,0);
  assert.equal(report.model_view,renderFacts(recordFacts(rows,binding.run_id),'text'));
  assert.deepEqual(await gateway.report({...binding,principal_id:'other'}),
    {refs:[],deferred_count:0,model_view:''});
});

test('the report keeps verification, provenance and retry permission within each fact',async t=>{
  const {gateway,admit}=await fixture(t);
  const admitted=await admit(receipt('unknown',{effects:[effect('physical','样本','更新','not_verified','fixture')],
    values:[value('耗时',101,'ms','inferred','fixture',at)],
    content:[{key:'线索',text:'合成内容',provenance:'peer'}],
    unknowns:[{about:'现场结果',why:'没有独立证据'}],next:{retry:'after_check',check_with:'check'}}));
  const {model_view}=await gateway.report(binding);
  assert.match(model_view,/结果尚未核实/u);
  assert.match(model_view,/样本的更新，尚未核验/u);
  assert.match(model_view,/估计，耗时：0\.101秒/u);assert.equal(admitted.receipt.values[0]!.provenance,'inferred');
  assert.match(model_view,/外部称，合成内容/u);assert.equal(admitted.receipt.content[0]!.provenance,'peer');
  assert.match(model_view,/现场结果尚不清楚/u);
  assert.match(model_view,/先核实才能决定是否再试/u);
  const other={...binding,run_id:'no-check'};
  const noCheck=await admit(receipt('unknown'),'child','no-check',other);
  assert.equal(noCheck.receipt.next.retry,'after_check');
  assert.doesNotMatch((await gateway.report(other)).model_view,/回执未指定核查方式/u);
  const waiting={...binding,run_id:'approval'};
  await admit(receipt('waiting',{next:{waiting_on:'owner',needs_confirmation:'confirmation-fixture'}}),'child','approval',waiting);
  const approval=(await gateway.report(waiting)).model_view;
  assert.match(approval,/在等你确认/u);assert.doesNotMatch(approval,/confirmation-fixture/u);
});

test('reports disclose bounded facts and defer hidden details without treating reads as ACKs',async t=>{
  const {gateway,storage,admit}=await fixture(t);
  await admit(receipt('succeeded',{values:[
    ...Array.from({length:40},(_,index)=>value(`测量${index}`,index,'count','observed','fixture',at)),
    value('超长详情','长'.repeat(MAX_FACT_CHARACTERS+1),'none','observed','fixture',at)]}));
  const rows=await gateway.ledger.current(binding),all=recordFacts(rows,binding.run_id);
  const first=await gateway.report(binding);
  const projection=projectFacts(all,'text');
  assert.ok(projection.visible.length<=MAX_RENDERED_FACTS);
  assert.ok(projection.visible.every(fact=>[...fact.text].length<=MAX_FACT_CHARACTERS));
  assert.equal(first.deferred_count,projection.deferred.length);
  assert.ok(first.deferred_count>0);
  assert.deepEqual(Object.keys(first).sort(),['deferred_count','model_view','refs']);
  assert.doesNotMatch(first.model_view,/长{161}/u);
  assert.match(first.model_view,/其余可按需查看/u);
  assert.deepEqual(await gateway.report(binding),first);
  assert.deepEqual(await gateway.ledger.novel(binding.principal_id,all),all);
  // OUT's checker owns carrying fact IDs; only delivery acknowledgement advances novelty.
  const checked=checkReport(first.model_view,rows.map(row=>row.receipt),'',all,'text',all);
  assert.deepEqual(new Set(checked.fact_ids),new Set(projection.visible.map(fact=>fact.id)));
  await gateway.ledger.delivered(binding.principal_id,checked.fact_ids,'rendered:fixture');
  const restored=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
  const next=await restored.report(binding);
  const novel=await restored.ledger.novel(binding.principal_id,all);
  assert.ok(novel.every(fact=>!checked.fact_ids.includes(fact.id)));
  assert.ok(novel.some(fact=>projection.deferred.some(deferred=>deferred.id===fact.id)));
  assert.equal(next.model_view,renderFacts(novel,'text'));
  assert.equal(next.deferred_count,projectFacts(novel,'text').deferred.length);
});

test('carried revisions report exactly the admitted OUT snapshot, never a newer owner-only job revision',async t=>{
  const {gateway,storage,admit}=await fixture(t);
  const owner={...binding,run_id:'owner-run'},carried={...binding,run_id:'followup-run'};
  const initial=await admit(receipt('running',{job:{id:'opaque-job',revision:0}}),'child','initial',owner);
  await gateway.ledger.carry(carried,[initial]);
  const newer=await admit(receipt('succeeded',{job:{id:'opaque-job',revision:1},
    values:[value('最终计数',7,'count','observed','fixture',at)]}),'child','completion',owner);
  assert.equal((await gateway.ledger.jobCurrent(carried,async()=>owner))[0]!.receipt.job!.revision,1);
  const before=await gateway.report(carried);
  assert.match(before.model_view,/正在执行/u);
  assert.doesNotMatch(before.model_view,/最终计数|已完成/u);
  assert.equal(before.refs[0]!.origin_run,owner.run_id);
  assert.equal(before.model_view,renderFacts(recordFacts(await gateway.ledger.current(carried),carried.run_id),'text'));
  await gateway.ledger.carry(carried,[newer]);
  const restored=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
  const after=await restored.report(carried);
  assert.deepEqual(after.refs.map(ref=>ref.receipt_ref),[newer.id]);
  assert.match(after.model_view,/最终计数：7/u);
  assert.doesNotMatch(after.model_view,/正在执行/u);
  assert.equal(after.model_view,renderFacts(recordFacts(await restored.ledger.current(carried),carried.run_id),'text'));
  assert.equal(after.refs[0]!.job_revision,1);
});

test('many identical causal receipts keep the model payload bounded without changing OUT identity accounting',async t=>{
  const {gateway,admit}=await fixture(t);
  for(let index=0;index<80;index++)await admit(receipt('unknown'),'child',`call-${index}`);
  const rows=await gateway.ledger.current(binding),facts=recordFacts(rows,binding.run_id);
  const report=await gateway.report(binding),projection=projectFacts(facts,'text');
  assert.ok(facts.length>MAX_RENDERED_FACTS);
  assert.equal(projection.visible.length,facts.length);
  assert.equal(report.refs.length,MAX_RENDERED_FACTS);
  assert.equal(report.deferred_count,0);
  assert.equal(report.model_view,renderFacts(facts,'text'));
  assert.ok(report.model_view.length<MAX_FACT_CHARACTERS);
  assert.deepEqual(Object.keys(report).sort(),['deferred_count','model_view','refs']);
  assert.ok(report.refs.every(ref=>rows.some(row=>row.id===ref.receipt_ref)));
  assert.deepEqual(await gateway.ledger.novel(binding.principal_id,facts),facts);
});
