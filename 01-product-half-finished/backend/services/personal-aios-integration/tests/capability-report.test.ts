import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CapabilityGateway} from '../src/capability/gateway.ts';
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
  assert.match(report.model_view,/计数甲：3个，来源sensor-fixture/u);
  assert.match(report.model_view,/估计乙：4个，来源model-fixture/u);
  assert.equal(report.deferred_count,0);
  assert.equal(report.model_view,renderFacts(recordFacts(rows,binding.run_id),'text'));
  assert.deepEqual(await gateway.report({...binding,principal_id:'other'}),
    {refs:[],deferred_count:0,model_view:''});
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
