import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {receipt,succeeded,unknown,failed,waiting,value,effect,type Receipt} from '../../../../../capability/sdk/ts/receipt.ts';
import {result,type ResultInput} from '../../../../../capability/packages/ts-host/result.ts';
import {receiptFacts,recordFacts,renderFacts,RENDER_LIMITS,truncateFact,MAX_FACT_CHARACTERS,MAX_RENDERED_FACTS} from '../src/capability/renderer.ts';
import {checkReport,factCarried} from '../src/capability/checker.ts';
import {ReceiptLedger,type ReceiptRecord} from '../src/capability/ledger.ts';
import {CapabilityGateway} from '../src/capability/gateway.ts';
import {PosixStorage} from '../src/storage.ts';

const at='2026-10-25T09:00:00Z';
const people=Array.from({length:124},()=>({display_name:null,count:5,speech_ms:37858,last_seen_ms:0,visible:false}));
const peopleResult={face_recognition:false,people};
const legacyPeople=()=>succeeded({values:[value('face_recognition',false,'none','observed','fixture',at),
  ...people.flatMap((row,index)=>Object.entries(row).map(([key,raw])=>value(`people[${index}].${key}`,raw,
    key==='count'?'count':key.endsWith('_ms')?'ms':'none','observed','fixture',at)))],
  content:[{key:'fixture',text:JSON.stringify(peopleResult),provenance:'observed'}]});
const phone=(id:string,why='付款来源记录无法核验')=>unknown({job:{id,revision:0},
  unknowns:[{about:'payment_state',why}],next:{retry:'after_check',check_with:'check'}});
const record=(body:Receipt,index:number):ReceiptRecord=>({id:`receipt-${index}`,call_id:`call-${index}`,
  task_id:'child',tool_call_id:`tool-${index}`,tool:'fixture',invocation:'fixture',fingerprint:'fixture',receipt:body});

test('124 rows by five fields become one list fact without losing the admitted payload',()=>{
  const body=legacyPeople(),before=structuredClone(body),facts=receiptFacts([body]);
  const text=renderFacts(facts,'text'),voice=renderFacts(facts,'voice');
  assert.ok(text.split('\n').length<=13);
  assert.ok(text.length<2200);
  assert.match(text,/people.*124.*124.*未知/u);
  assert.doesNotMatch(text,/people\[\d+\]|37858ms|5count|"display_name"/u);
  assert.doesNotMatch(voice,/people\[\d+\]|ms|count/u);
  assert.equal(facts.filter(fact=>fact.value?.key==='people'&&fact.value.value===124).length,1);
  assert.deepEqual(body,before);
});

test('four different phone jobs render each equal fact once and retain every causal identity',()=>{
  const records=Array.from({length:4},(_,index)=>record(phone(`job-${index}`),index));
  const facts=recordFacts(records,'run');
  assert.equal(new Set(facts.map(fact=>fact.id)).size,facts.length);
  assert.equal(facts.length,12);
  const text=renderFacts(facts,'text');
  for(const sentence of ['结果尚未核实。','结果尚不清楚：付款来源记录无法核验。','结果还不清楚，要先核实才能决定是否再试。'])
    assert.equal(text.split(sentence).length-1,1);
  const decision=checkReport(text,records.map(row=>row.receipt),'',facts,'text',facts);
  assert.equal(decision.removed.length,0);
  assert.equal(decision.fact_ids.length,facts.length);
  const repeated=checkReport(Array(4).fill(text).join('\n'),records.map(row=>row.receipt),'',facts,'text',facts);
  assert.equal(repeated.text,text);
  const different=renderFacts([...facts,...recordFacts([record(phone('other-job','收款方身份无法核验'),4)],'run')],'text');
  assert.match(different,/付款来源记录无法核验/u);
  assert.match(different,/收款方身份无法核验/u);
});

test('a copied scalar dump is bounded even when every row, boolean and null is valid',()=>{
  const body=legacyPeople(),facts=receiptFacts([body]);
  const dump=body.values.map(row=>`${row.key}：${row.value===null?'未知':typeof row.value==='boolean'?(row.value?'是':'否'):row.value}${row.unit==='none'?'':row.unit}。`).join('\n');
  const checked=checkReport(dump,[body],'',facts);
  assert.ok(checked.text.split('\n').length<=13);
  assert.ok(checked.text.length<2200);
  assert.ok(checked.removed.some(row=>row.reasons.includes('fact_budget')));
});

test('omissions are reported and repaired without expanding the list; contradictions still fail',()=>{
  const body=legacyPeople(),facts=receiptFacts([body]);
  const missing=checkReport('我来说明。',[body],'',facts);
  assert.ok(missing.missing_fact_ids.length>0);
  assert.match(missing.text,/people.*124/u);
  assert.ok(missing.text.split('\n').length<=14);
  const wrong=checkReport('people共有125个。',[body],'',facts);
  assert.ok(wrong.removed.some(row=>row.reasons.includes('unsupported_number')||row.reasons.includes('value_conflict')));
  const unresolved=phone('job');
  assert.ok(checkReport('失败了。',[unresolved],'',receiptFacts([unresolved])).removed.some(row=>row.reasons.includes('status_conflict')));
  assert.ok(checkReport('face_recognition：是。',[body],'',facts).removed.some(row=>row.reasons.includes('value_conflict')));
  assert.ok(checkReport('people[0].display_name是张三。',[body],'',facts).removed.some(row=>row.reasons.includes('value_conflict')));
});

test('send-completion phrases are succeeded claims for every capability, so an unconfirmed send cannot carry them',()=>{
  const pending=unknown({effects:[effect('send','wechat:name:张三','send','unknown','')],
    unknowns:[{about:'wechat:name:张三',why:'未核实送达'}]});
  const sent=succeeded({effects:[effect('send','email:owner@example.com','send','service_ack','transport ACK')]});
  for(const sentence of ['合同文件已发送给张三。','文件已经发给张三了。','文件发出去了。','我已经发过去了。','照片发好了。',
    '文件已发给张三。','文件发送成功。','文件已发出。']){
    const checked=checkReport(sentence,[pending],'',receiptFacts([pending]));
    assert.ok(checked.removed.some(row=>row.sentence===sentence&&row.reasons.includes('status_conflict')),sentence);
    assert.ok(!checkReport(sentence,[sent],'',receiptFacts([sent])).removed.some(row=>row.reasons.includes('status_conflict')),sentence);
  }
  for(const sentence of ['还不能确认文件是否已发送。','我无法确认已发送，需要先核对。']){
    assert.ok(!checkReport(sentence,[pending],'',receiptFacts([pending])).removed.some(row=>row.reasons.includes('status_conflict')),sentence);
  }
});

test('honest negations, doubts and confirmation-card sentences are never stripped as send claims',()=>{
  const refused=failed({status:{reason_code:'WECHAT_DRAFT_NOT_EMPTY'}});
  const pending=unknown({effects:[effect('send','wechat:name:张三','send','unknown','')]});
  const card=waiting({status:{reason_code:'needs_confirmation'},next:{waiting_on:'owner'}});
  for(const [sentence,body] of [['文件没有发送成功。',refused],['文件未发送成功，草稿框里有内容。',refused],
    ['还不知道是否发送成功。',pending],['我不确定已发送，需要先核对。',pending],['还不能确认已经发出。',pending],
    ['我已发给你一张确认卡。',card],['确认卡已发送到你的手机。',card],
    ['这不是任务本身失败。',succeeded()],['这件事不需要再执行一次。',succeeded({effects:[effect('account','样本','记录','verified','fixture')]})],
    ['这次不允许重试原任务，因此不会重复执行。',succeeded({effects:[effect('account','样本','记录','verified','fixture')]})],
    ['这次没有安排重试，也不需要再办一次。',succeeded({effects:[effect('account','样本','记录','verified','fixture')]})]] as [string,Receipt][]){
    const checked=checkReport(sentence,[body],'',receiptFacts([body]));
    assert.ok(!checked.removed.some(row=>row.reasons.includes('status_conflict')),sentence+JSON.stringify(checked.removed));
    assert.ok(checked.text.includes(sentence.replace(/[。]$/u,'')),sentence+' → '+checked.text);
  }
  const completed=succeeded({effects:[effect('account','样本','记录','verified','fixture')]});
  assert.ok(checkReport('不用担心，重新执行一次。',[completed],'',receiptFacts([completed])).removed.some(row=>row.reasons.includes('retry_forbidden')));
});

test('a sent claim needs an acknowledged send-class effect in the same round, whatever else succeeded',()=>{
  const release=succeeded({effects:[effect('workspace','copy','release_snapshot','verified','not delivery evidence')]});
  const sent=succeeded({effects:[effect('send','email:owner@example.com','send','service_ack','transport ACK')]});
  for(const sentence of ['合同文件已发送给张三。','文件已经发给张三了。']){
    const alone=checkReport(sentence,[release],'',receiptFacts([release]));
    assert.ok(alone.removed.some(row=>row.reasons.includes('effect_unproven')),sentence);
    assert.ok(!checkReport(sentence,[release,sent],'',receiptFacts([release,sent])).removed.length,sentence);
  }
  assert.ok(!checkReport('副本已释放。',[release],'',receiptFacts([release])).removed.length);
});

test('a negation or doubt strips a send claim only when it applies directly to the send verb (RR12-P2-02)',()=>{
  const refused=failed({status:{reason_code:'WECHAT_DRAFT_NOT_EMPTY'}});
  const pending=unknown({effects:[effect('send','wechat:name:张三','send','unknown','')]});
  for(const [sentence,body] of [['原图未经压缩已发送给张三。',refused],['我没有改动内容已经发给张三了。',refused],
    ['他看没看我不清楚但已发送。',pending],['文件已发给张三并附上了确认卡。',refused],['不管他是否在线都已发出。',pending]] as [string,Receipt][]){
    const checked=checkReport(sentence,[body],'',receiptFacts([body]));
    assert.ok(checked.removed.some(row=>row.sentence===sentence&&row.reasons.includes('status_conflict')),sentence+' → '+checked.text);
  }
});

test('owner-directed codes, delivery to the owner and possible sends keep honest sentences (RR12-P2-03)',()=>{
  const login=waiting({status:{reason_code:'needs_code'},next:{waiting_on:'owner'}});
  const report=succeeded({effects:[effect('workspace','report.pdf','write','verified','file written')]});
  const pending=unknown({effects:[effect('send','wechat:name:张三','send','unknown','')]});
  const mail=succeeded({effects:[effect('send','email:zhang@example.com','send','service_ack','transport ACK')]});
  const refused=failed({status:{reason_code:'WECHAT_DRAFT_NOT_EMPTY'}});
  for(const [sentence,body] of [['验证码已发送到你的手机，请把验证码告诉我。',login],['报告已发给你了。',report],
    ['消息可能已发出，但还没核实。',pending],['邮件已发送给张三。',mail],['文件没有发送成功。',refused]] as [string,Receipt][]){
    const checked=checkReport(sentence,[body],'',receiptFacts([body]));
    assert.deepEqual(checked.removed,[],sentence+' → '+checked.text);
  }
  const thirdParty=checkReport('报告已发送给张三。',[report],'',receiptFacts([report]));
  assert.ok(thirdParty.removed.some(row=>row.reasons.includes('effect_unproven')),'a third-party recipient still needs a send effect');
});

test('a general fact budget records deferred facts and never acknowledges their hidden details',async t=>{
  const body=succeeded({values:Array.from({length:80},(_,index)=>value(`测量${index}`,index,'count','observed','fixture',at))});
  const facts=receiptFacts([body]),text=renderFacts(facts,'text');
  assert.ok(text.split('\n').length<=13);
  assert.match(text,/共81项事实，已记录/u);
  const decision=checkReport('',[body],'',facts);
  assert.ok(decision.deferred_fact_ids.length>0);
  assert.ok(decision.deferred_fact_ids.every(id=>!decision.fact_ids.includes(id)));
  assert.equal(checkReport(decision.text,[body],'',facts).removed.length,0);
  const folder=await mkdtemp(join(tmpdir(),'fact-budget-'));t.after(()=>rm(folder,{recursive:true,force:true}));
  const ledger=new ReceiptLedger(new PosixStorage(folder));
  await ledger.delivered('owner',decision.fact_ids,'rendered');
  const novel=await ledger.novel('owner',facts);
  assert.ok(decision.deferred_fact_ids.every(id=>novel.some(fact=>fact.id===id)));
});

test('human units preserve exact quantities, nullable values stay unknown, and unsupported units fail',()=>{
  const body=succeeded({values:[value('次数',5,'count','observed','fixture',at),
    value('时长',37858,'ms','observed','fixture',at),value('缺失值',null,'none','observed','fixture',at)]});
  const facts=receiptFacts([body]),text=renderFacts(facts,'text');
  assert.match(text,/5个/u);assert.match(text,/37\.858秒/u);assert.match(text,/缺失值：未知/u);
  assert.doesNotMatch(text,/null|ms|count/u);
  assert.equal(checkReport('时长37.858秒。',[body],'',facts).removed.length,0);
  assert.equal(checkReport('次数5次。',[body],'',facts).removed.length,0);
  assert.ok(checkReport('时长37.859秒。',[body],'',facts).removed.length);
  assert.ok(checkReport('时长37.858元。',[body],'',facts).removed.length);
  assert.ok(factCarried(facts.find(fact=>fact.value?.key==='时长')!,'时长37.858秒。','text'));
});

test('the generic TS package emits aggregate list values and preserves raw details for checked requests',()=>{
  const input:ResultInput={name:'fixture_read',args:{},policy:{effect:'observe'},result:peopleResult,now:at};
  const body=result(input,'succeeded');
  assert.equal(body.values.find(row=>row.key==='people')?.value,124);
  assert.ok(body.values.length<=3);
  assert.ok(body.values.every(row=>!row.key.includes('[')));
  assert.ok(body.unknowns.some(row=>row.about==='people'));
  assert.deepEqual(JSON.parse(body.content[0]!.text),peopleResult);
  const facts=receiptFacts([body]);
  const detail=checkReport('people[0].speech_ms是37.858秒。',[body],'请看第一个条目的时长',facts);
  assert.equal(detail.removed.length,0);
  assert.ok(checkReport('people[0].speech_ms是37.859秒。',[body],'',facts).removed.length);
});

test('null and large structured contents have honest projections without raw JSON or a synthetic result label',()=>{
  const input:ResultInput={name:'fixture_read',args:{},policy:{effect:'observe'},result:null,now:at};
  const empty=result(input,'unknown');
  const text=renderFacts(receiptFacts([empty]),'text');
  assert.doesNotMatch(text,/result：|null/u);
  assert.match(text,/未知|不清楚|未核实/u);
  const body=receipt('succeeded',{content:[{key:'fixture',text:JSON.stringify({rows:people}),provenance:'observed'}]});
  const facts=receiptFacts([body]),shown=renderFacts(facts,'text');
  assert.ok(shown.length<2200);assert.doesNotMatch(shown,/"display_name"/u);
  assert.equal(checkReport(shown,[body],'',facts).removed.length,0);
  const mixed=receipt('succeeded',{values:[value('count',2,'count','observed','fixture',at)],
    content:[{key:'details',text:JSON.stringify({count:2,note:'有独立内容'}),provenance:'observed'}]});
  const mixedView=renderFacts(receiptFacts([mixed]),'text');
  assert.match(mixedView,/count：2个/u);assert.match(mixedView,/内容共2项/u);
  const independent=receipt('succeeded',{values:[value('count',2,'count','inferred','fixture',at)],
    content:[{key:'fixture',text:JSON.stringify({count:2}),provenance:'observed'}]});
  assert.match(renderFacts(receiptFacts([independent]),'text'),/内容共1项/u);
});

test('delivery of duplicate sentences is causal, restart-safe, and does not suppress a fresh job',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'fact-delivery-'));t.after(()=>rm(folder,{recursive:true,force:true}));
  const storage=new PosixStorage(folder),ledger=new ReceiptLedger(storage),binding={principal_id:'owner',run_id:'run'};
  for(let index=0;index<4;index++)await ledger.admit(binding,{task_id:'child',tool_call_id:`call-${index}`,tool_name:'fixture',args:{}},phone(`job-${index}`));
  const records=await ledger.current(binding),facts=recordFacts(records,'run'),shown=renderFacts(facts,'text');
  const decision=checkReport(shown,records.map(row=>row.receipt),'',facts);
  assert.deepEqual(await ledger.novel('owner',facts),facts);
  await ledger.delivered('owner',decision.fact_ids,'rendered');
  const restored=new ReceiptLedger(storage);
  assert.equal((await restored.novel('owner',facts)).length,0);
  assert.deepEqual(await restored.novel('guest',facts),facts);
  const fresh=recordFacts([record(phone('fresh-job'),5)],'run');
  assert.deepEqual(await restored.novel('owner',fresh),fresh);
});

test('incremental reports omit previously delivered content unless the owner asks to compare',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'fact-increment-'));t.after(()=>rm(folder,{recursive:true,force:true}));
  const storage=new PosixStorage(folder),gateway=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
  const binding={principal_id:'owner',run_id:'run'},make=(revision:number,text:string)=>succeeded({job:{id:'job',revision},
    content:[{key:'结果',text,provenance:'observed'}]});
  const prior=await gateway.ledger.admit(binding,{task_id:'task',tool_call_id:'old',tool_name:'fixture',args:{}},make(1,'OLD-A'));
  await gateway.ledger.delivered('owner',recordFacts([prior],'run').map(fact=>fact.id),'rendered');
  await gateway.ledger.admit(binding,{task_id:'task',tool_call_id:'new',tool_name:'fixture',args:{}},make(2,'NEW-A'));
  const records=await gateway.ledger.current(binding),text='新增 NEW-A。此前汇报的 OLD-A 未在本轮出现。';
  const checked=await gateway.validateReport(binding,records,text,'这次新增确认是什么？');
  assert.match(checked.text.text,/NEW-A/);assert.doesNotMatch(checked.text.text,/OLD-A/);
  const reopened=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
  const compared=await reopened.validateReport(binding,records,text,'请比较之前和现在的结果');
  assert.match(compared.text.text,/OLD-A/);
  const priorText=await gateway.ledger.admit(binding,{task_id:'task',tool_call_id:'old-text',tool_name:'fixture',args:{}},make(3,'红色沙发'));
  await gateway.ledger.delivered('owner',recordFacts([priorText],'run').map(fact=>fact.id),'rendered');
  await gateway.ledger.admit(binding,{task_id:'task',tool_call_id:'new-text',tool_name:'fixture',args:{}},make(4,'红色沙发垫'));
  const longer=await gateway.validateReport(binding,await gateway.ledger.current(binding),'新结果是红色沙发垫。','这次新增确认是什么？');
  assert.match(longer.text.text,/新结果是红色沙发垫/);
});

test('a bounded projection of mixed outcomes is a checker fixed point',()=>{
  const bodies=[legacyPeople(),unknown({unknowns:[{about:'返回内容',why:'尚未提供'}]})];
  const facts=recordFacts(bodies.map(record),'run');
  for(const outlet of ['text','voice']as const){
    const text=renderFacts(facts,outlet),checked=checkReport(text,bodies,'',facts,outlet,facts);
    assert.equal(checked.removed.length,0);
    assert.equal(checked.text,text);
    assert.equal(checked.missing_fact_ids.length,0);
  }
});

test('independent outcomes retain the observed content of their own receipt',()=>{
  const completed=succeeded({effects:[effect('observe','合成任务','核验','verified','fixture')],
    content:[{key:'结果',text:'原任务已完成',provenance:'observed'}]});
  const delivery=failed({effects:[effect('observe','报告','投递状态','verified','fixture')]});
  const bodies=[completed,delivery],facts=receiptFacts(bodies),shown=renderFacts(facts,'text');
  const checked=checkReport(shown,bodies,'',facts);
  assert.equal(checked.removed.length,0);
  assert.match(checked.text,/原任务已完成/u);
  assert.ok(checkReport('报告已完成。',bodies,'',facts).removed.some(row=>row.reasons.includes('status_conflict')));
});

test('a verified observation does not invent a passing result',()=>{
  const body=succeeded({effects:[effect('observe','任务','核验','verified','fixture')],
    content:[{key:'结果',text:'BETA',provenance:'observed'}]});
  for(const sentence of ['核验已通过。','对应的核验也已通过。','检查通过。'])
    assert.ok(checkReport(sentence,[body],'',receiptFacts([body])).removed.length,sentence);
  assert.match(checkReport('不能说核验通过。',[body],'',receiptFacts([body])).text,/不能说核验通过/u);
  const supported=succeeded({content:[{key:'记录',text:'核验通过',provenance:'observed'}]});
  assert.match(checkReport('核验已通过。',[supported],'',receiptFacts([supported])).text,/核验已通过/u);
  const valued=succeeded({values:[value('核验结果','通过','none','observed','fixture',at)]});
  assert.match(checkReport('核验结果已通过。',[valued],'',receiptFacts([valued])).text,/核验结果已通过/u);
  assert.ok(checkReport('检查结果已通过。',[valued],'',receiptFacts([valued])).removed.length);
});

test('a failed outcome does not prove an unrelated artifact was not made',()=>{
  const completed=succeeded({effects:[effect('observe','原任务','核验','verified','fixture')]});
  const failedReport=failed({effects:[effect('observe','报告','投递','verified','fixture')]});
  const bodies=[completed,failedReport],facts=receiptFacts(bodies);
  for(const sentence of ['报告没办成：正文没有写成。','报告没办成，图片没生成。']){
    const checked=checkReport(sentence,bodies,'',facts);
    assert.doesNotMatch(checked.text,/正文没有写成|图片没生成/u);
    assert.match(checked.text,/原任务/u);assert.match(checked.text,/报告/u);
  }
  const known=failed({effects:[effect('observe','文档','生成','verified','fixture')],content:[{key:'记录',text:'文档没有写成',provenance:'observed'}]});
  assert.match(checkReport('文档没有写成。',[known],'',receiptFacts([known])).text,/文档没有写成/u);
  const pending=unknown({unknowns:[{about:'页面内容',why:'尚未观察'}]});
  assert.match(checkReport('现在还不能说页面有没有办成。',[pending],'',receiptFacts([pending])).text,/不能说页面有没有办成/u);
  const purchase=failed({effects:[effect('observe','合成目标','购买','verified','fixture')]});
  for(const sentence of ['合成目标没买成。','合成目标没完成。','这次没买成。','本次没完成。','没买成。','没完成。']){
    const report=checkReport(sentence,[purchase],'',receiptFacts([purchase])).text;
    assert.match(report,new RegExp(sentence.slice(0,-1),'u'));
    assert.doesNotMatch(report,/回执状态：未办成/u);
  }
  for(const sentence of ['其他目标没买成。','合成目标的图片没生成。'])
    assert.ok(checkReport(sentence,[purchase],'',receiptFacts([purchase])).removed.length,sentence);
  const unresolved=unknown({effects:[effect('observe','合成目标','购买','unknown','fixture')]});
  assert.ok(checkReport('合成目标没买成。',[purchase,unresolved],'',receiptFacts([purchase,unresolved])).removed.length);
});

test('unknown descriptions do not assume an unobserved object or processing stage exists',()=>{
  const body=unknown({unknowns:[{about:'来源界面、卡片显示',why:'没有独立证据'}]});
  for(const sentence of ['界面上当时怎么显示没有独立证据。','卡片的显示内容没有独立证据。',
    '来源界面和卡片当时具体显示什么，目前没有独立证据。']){
    const checked=checkReport(sentence,[body],'',receiptFacts([body]));
    assert.ok(checked.removed.some(row=>row.sentence===sentence),sentence);
  }
  const other=unknown({unknowns:[{about:'页面内容',why:'尚未观察'}]});
  assert.ok(checkReport('没有拿到页面上的观察证据。',[other],'',receiptFacts([other])).removed.length);
  const pending=failed({content:[{key:'记录',text:'校验未通过',provenance:'observed'}]});
  assert.ok(checkReport('处理卡在生成这一环节。',[pending],'',receiptFacts([pending])).removed.length);
  const recorded=failed({content:[{key:'记录',text:'处理卡在生成这一环节',provenance:'observed'}]});
  assert.match(checkReport('处理卡在生成这一环节。',[recorded],'',receiptFacts([recorded])).text,/卡在生成这一环节/u);
});

test('RQ-109: dimensionless unit 1 is omitted for both numbers and strings without appending 1 to values',()=>{
  const body=succeeded({values:[
    value('dir_path','/tmp/example','1','observed','fixture',at),
    value('num_items',1,'1','observed','fixture',at),
    value('plain_score',100,'none','observed','fixture',at)
  ]});
  const facts=receiptFacts([body]),text=renderFacts(facts,'text');
  assert.match(text,/dir_path：\/tmp\/example/u);
  assert.doesNotMatch(text,/\/tmp\/example1/u);
  assert.match(text,/num_items：1/u);
  assert.doesNotMatch(text,/11/u);
  assert.match(text,/plain_score：100/u);
  const checked=checkReport('num_items是1。dir_path是/tmp/example。',[body],'',facts);
  assert.equal(checked.removed.length,0);
  assert.ok(factCarried(facts.find(f=>f.value?.key==='num_items')!,'num_items是1。','text'));
  assert.ok(factCarried(facts.find(f=>f.value?.key==='dir_path')!,'dir_path是/tmp/example。','text'));
});

test('render limits truncate facts over 160 characters with label and preserve items in projection',()=>{
  assert.equal(RENDER_LIMITS.max_facts,12);
  assert.equal(RENDER_LIMITS.max_fact_length,160);
  assert.equal(RENDER_LIMITS.max_array_items,5);
  assert.equal(MAX_FACT_CHARACTERS,160);
  assert.equal(MAX_RENDERED_FACTS,12);
  const longText='这是一段非常长的测试文本，用于测试事实句投影上限。'.repeat(10);
  const body=succeeded({content:[{key:'详细日志',text:longText,provenance:'observed'}]});
  const facts=receiptFacts([body]),text=renderFacts(facts,'text');
  const factLine=text.split('\n').find(line=>line.startsWith('这是一段非常长的测试文本'))!;
  assert.ok(factLine);
  assert.equal([...factLine].length,160);
  assert.match(factLine,/（已截断）$/u);
  const checked=checkReport(text,[body],'',facts);
  assert.equal(checked.removed.length,0);
  const fromOriginal=checkReport('详细日志记录了事实句投影上限。',[body],'',facts);
  assert.equal(fromOriginal.removed.length,0);
});

test('array summaries show total count with up to five sample items and acknowledge items beyond five',()=>{
  const fileValues=Array.from({length:37},(_,i)=>value(`files[${i}]`,`file_${i}.txt`,'none','observed','fixture',at));
  const body=succeeded({values:fileValues});
  const facts=receiptFacts([body]),text=renderFacts(facts,'text');
  assert.match(text,/files：共37项，前5项：file_0\.txt、file_1\.txt、file_2\.txt、file_3\.txt、file_4\.txt/u);
  const check36=checkReport('第36个文件是file_36.txt。',[body],'',facts);
  assert.equal(check36.removed.length,0);
  assert.match(check36.text,/file_36\.txt/u);
  const checkMention=checkReport('文件列表中包含file_36.txt。',[body],'',facts);
  assert.equal(checkMention.removed.length,0);
  assert.match(checkMention.text,/file_36\.txt/u);
  const fakeNumber=checkReport('价格 12 元。',[body],'',facts);
  assert.ok(fakeNumber.removed.some(r=>r.reasons.includes('unsupported_number')));
  const mismatchedIndex=checkReport('第12个文件是file_36.txt。',[body],'',facts);
  assert.ok(mismatchedIndex.removed.some(r=>r.reasons.includes('unsupported_number')));
});
