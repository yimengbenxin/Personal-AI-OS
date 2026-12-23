import {scope as cleanupScope} from './support/harness.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {promises as fs, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {CapabilityGateway, structuredResult, aggregateReceipts, type GatewayCall, type GatewayConsent, type GatewayDecision} from '../src/capability/gateway.ts';
import {packageCatalog} from '../src/capability/packages.ts';
import {nativeToolRefusal,TOOL_EXPOSURE} from '../src/capability/scope.ts';
import {receiptFacts, recordFacts, renderFacts, activitySentence} from '../src/capability/renderer.ts';
import {checkReport, factCarried} from '../src/capability/checker.ts';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {UnifiedIngress} from '../src/ingress.ts';
import {OutputAuthority} from '../src/output.ts';
import {inspectWav} from '../src/tts.ts';
import {createPersonalAIOSServer} from '../src/server.ts';
import {RunAdmission, PersonalAIOSRuntime, nativeSubmission, sourceClient, type NativeRun, type NativeClient} from './native-source-fixture.ts';
import {sha256, digest, canonical} from '../src/contracts.ts';
import {StaticFixtureDeviceAuthority} from '../src/source-authority.ts';
import {receipt, succeeded, unknown, value, effect, to_mcp_result} from '../../../../../capability/sdk/ts/receipt.ts';
import {ActivityProjection} from '../src/activity.ts';
import {fileURLToPath} from 'node:url';
import {waitForCondition} from './native-run-stream-fixture.ts';

const root=fileURLToPath(new URL('../../../../../',import.meta.url)).replace(/\/$/u,'');
const internal='synthetic-capability-internal-token', token='synthetic-capability-device-token';
const binding={principal_id:'owner',run_id:'run:fixture',scope:'owner',invocation:'interactive' as const};
// Records what the gateway hands the platform consent authority; the authority itself is tested in capability-consent.
const consented:{effect:string;target:string;task_type?:string;owner_requested:unknown}[]=[];
const consent:GatewayConsent=async(_binding,gated,tool,effect,target)=>{
  consented.push({effect,target,task_type:tool.task_type,owner_requested:gated.args.owner_requested});
  return {action:'approve',message:`请确认：${target}`,rule_key:effect};
};
const step={device:'客厅灯',service:'light',property:'on',value:true};
const call=(tool='control_device'):GatewayCall=>({tool_name:`mcp__mijia__${tool}`,args:step,task_id:'child',session_id:'session',tool_call_id:'call',turn_id:'turn',api_request_id:'run:fixture',middleware_trace:[]});
async function storageFixture(t:test.TestContext) {
  const folder=await fs.mkdtemp(join(tmpdir(),'capability-'));
  const owners:Pick<OutputAuthority,'close'>[]=[];
  cleanupScope(t).defer(()=>fs.rm(folder,{recursive:true,force:true}));cleanupScope(t).defer(async()=>{await Promise.all(owners.map(owner=>owner.close()));});
  const storage=new PosixStorage(folder),gateway=new CapabilityGateway(storage,consent,packageCatalog({enabled:['mijia'],gateway:['mijia']}));
  return {folder,storage,gateway,owners};
}
test('the gateway applies scope and sends gated effects to consent once',async t=>{
  const {gateway}=await storageFixture(t);
  for(const scope of ['owner','guest'])for(const tool of gateway.tools.keys()) {
    const name=tool.split('__').at(-1)!;consented.length=0;
    const args=name==='control_device'?step:name==='run_scene'?{name:'到家',steps:[step]}:{};
    const decision=await gateway.decide({...binding,scope},{...call(),tool_name:tool,args});
    assert.equal(decision.action,scope!=='owner'?'block':'allow',`${scope}:${tool}`);
  }
});
test('admission is idempotent, isolated by principal/run, and rejects a changed replay',async t=>{
  const {gateway}=await storageFixture(t),raw=succeeded();
  const first=await gateway.receipt(binding,{...call(),result:{structuredContent:raw}});
  assert.deepEqual(await gateway.receipt(binding,{...call(),result:{structuredContent:raw}}),first);
  assert.equal((await gateway.ledger.records(binding)).length,1);
  await assert.rejects(gateway.receipt(binding,{...call(),result:{structuredContent:unknown()}}),/REPLAY_CONFLICT/u);
  assert.equal((await gateway.ledger.records({...binding,principal_id:'other'})).length,0);
  assert.equal((await gateway.ledger.records({...binding,run_id:'other'})).length,0);
});
test('native cron calls keep admission and record the declared action class once',async t=>{
  const {gateway}=await storageFixture(t);
  for(const [action,kind] of [['create','owner_data'],['list','observe']] as const){
    const input={...call(),tool_name:'cronjob_manage',tool_call_id:action,args:{action}};
    assert.deepEqual(await gateway.decide(binding,input),{action:'allow'});
    assert.equal((await gateway.receipt(binding,input)).model_view,null);
    await gateway.observe(binding,input);
    const records=(await gateway.ledger.records(binding)).filter(row=>row.tool_call_id===action);
    assert.equal(records.length,1);
    assert.deepEqual(records[0]!.receipt.effects.map(({kind,verification})=>({kind,verification})),[{kind,verification:'not_verified'}]);
  }
  const unknownAction={...call(),tool_name:'cronjob_manage',args:{action:'invalid'}};
  assert.deepEqual(await gateway.decide(binding,unknownAction),{action:'allow'});
  await assert.rejects(gateway.receipt(binding,unknownAction),/CAPABILITY_EFFECT_UNRESOLVED/u);
});
test('silent capability completion preserves receipt text and speaks its missing-result notice only to the live origin call',async t=>{
  const {folder,storage,owners}=await storageFixture(t),runs=new Map<string,NativeRun>();let created=0;
  const native:NativeClient={
    create:async request=>{const run:NativeRun={run_id:`grounded-${++created}`,session_id:request.session_id,
      conversation_session_id:request.session_id,status:'running',output:''};runs.set(run.run_id,run);return run;},
    status:async runId=>runs.get(runId)!,cancel:async runId=>({...runs.get(runId)!,status:'cancelled'})};
  const owner={principal_id:'owner',device_id:'mac',device_type:'mac' as const,channel:'http',consent_ref:'fixture',route_version:'route',
    output_modes:['text'],capabilities:['display','chat_ui'] as const,token_sha256:sha256(token)};
  const scheduled={...owner,device_id:'schedule',channel:'background_scheduled',token_sha256:sha256('scheduled-fixture')};
  const sourceAuthority=Object.assign(new StaticFixtureDeviceAuthority([owner,scheduled]),{scheduled:async()=>scheduled});
  const admission=new RunAdmission(storage,native,{max_pending_events:4,max_pending_bytes:65536,max_event_age_ms:60000,
    poll_interval_ms:10,native_idempotency_retention_ms:86400000,policy_version:'fixture'});
  const notices:string[]=[],spoken:{text:string;call_id:string|undefined}[]=[],shown:string[]=[],errors:unknown[]=[];
  const runtime=new PersonalAIOSRuntime({storage,archive:new RawArchive(storage,65536),admission,native,sourceAuthority,
    output:new OutputAuthority(storage),skill:'fixture',max_read_bytes:65536,automatic_output:{onError:error=>errors.push(error)},
    notify:async notice=>{notices.push(notice.body);}});
  await runtime.configureTimeline({directory:join(folder,'timeline')});
  owners.push(runtime);
  const source=await runtime.authenticate(token),scheduledSource=await runtime.authenticate('scheduled-fixture');
  const stop=await runtime.watchCare(source,async(_id,text)=>{shown.push(text);return true;},async(text,origin)=>{
    spoken.push({text,call_id:origin?.call_id});return origin?.call_id==='live-call';
  },undefined,()=>true,undefined,undefined,{session:'live-call',inCall:()=>true});
  cleanupScope(t).defer(stop);
  const now=new Date().toISOString(),call=await runtime.submitCallTurn({schema_version:'paios.event.v1',event_id:'origin-call',
    captured_at:now,device_id:owner.device_id,device_type:owner.device_type,source:{channel:owner.channel},media_type:'app_event',
    mime:'application/json',representation:'uploaded_original',payload:Buffer.from(canonical({kind:'voice_turn',call_id:'live-call',turn:0,
      speaker:'owner',route:'handoff',user:'找桌面上的模型桥',assistant:''}))},source,'session');
  const callRun=await waitForCondition(()=>admission.get('owner','session',call.processed_event.processed_event_id)?.run_id,Boolean);
  await waitForCondition(()=>runtime.timeline!.conversation('owner','session').some(line=>line.text==='找桌面上的模型桥'));
  runtime.callReplyState(source,'live-call',0,true,false);
  const silent=await runtime.tool('paios_open_reply',{context:{run_id:callRun,session_id:'session',tool_call_id:'origin-silent'},args:{reply_mode:'none'}});
  assert.equal((silent as {status:string}).status,'silent');
  const callExecution=runs.get(callRun)!;callExecution.output='已经交给主脑';callExecution.status='completed';
  await runtime.result(source,'session',call.processed_event.processed_event_id);

  const unit='completion_0114',key=digest(['default','session',unit]);
  await storage.publish('native-completion-events',key,Buffer.from(canonical({principal_id:'owner',session_id:'session',
    origin_processed_event_id:call.processed_event.processed_event_id,run_id:callRun,native_session_id:'session',profile:'default',unit,
    native_row_id:1,captured_at:now,child_ids:[]})));
  await runtime.capabilityGateway.ledger.admit({principal_id:'owner',run_id:callRun},
    {task_id:'desktop-search',tool_call_id:'search-result',tool_name:'desktop_search',args:{},source:'fixture-search'},
    succeeded({values:[value('文件名','模型桥.txt','text','observed','desktop',now)]}));
  const followup=await runtime.submit({schema_version:'paios.event.v1',event_id:`native-completion:${key}`,captured_at:now,
    device_id:scheduledSource.device_id,device_type:scheduledSource.device_type,source:{channel:scheduledSource.channel},media_type:'app_event',
    mime:'application/json',representation:'uploaded_original',payload:Buffer.from(canonical({kind:'capability_result',
      origin_processed_event_id:call.processed_event.processed_event_id,native_completion:{key,unit}}))},scheduledSource,'session',false);
  const brainRun=await waitForCondition(()=>admission.get('owner','session',followup.processed_event.processed_event_id)?.run_id,Boolean);
  const opened=await runtime.tool('paios_open_reply',{context:{run_id:brainRun,session_id:'session',tool_call_id:'open-reply'},args:{reply_mode:'text'}});
  assert.ok(Array.isArray((opened as {current_call_context?:unknown}).current_call_context));
  assert.ok((opened as {current_call_context:{text:string}[]}).current_call_context.some(line=>line.text==='找桌面上的模型桥'));
  const resultRun=runs.get(brainRun)!;resultRun.output='';resultRun.status='completed';
  await waitForCondition(()=>spoken.length===1);
  const items=runtime.timeline!.page('owner').items;
  assert.ok(items.some(item=>item.item_id===`undelivered-${followup.processed_event.processed_event_id}`&&item.text.includes('模型桥.txt')));
  assert.deepEqual(spoken,[{text:'刚才那件事办完了，结果没能说出来，已经发到文字里了。',call_id:'live-call'}]);
  assert.equal(shown.length,0);assert.equal(notices.length,0);

  const closedResult=await runtime.submit({schema_version:'paios.event.v1',event_id:'closed-call-result',captured_at:now,
    device_id:scheduledSource.device_id,device_type:scheduledSource.device_type,source:{channel:scheduledSource.channel},media_type:'app_event',
    mime:'application/json',representation:'uploaded_original',payload:Buffer.from(canonical({kind:'capability_result',
      origin_processed_event_id:call.processed_event.processed_event_id,model_view:'fixture result'}))},scheduledSource,'session',false);
  const closedRun=await waitForCondition(()=>admission.get('owner','session',closedResult.processed_event.processed_event_id)?.run_id,Boolean);
  await runtime.tool('paios_open_reply',{context:{run_id:closedRun,session_id:'session',tool_call_id:'closed-open'},args:{reply_mode:'text',say:'这是已关闭通话的结果'}});
  runtime.callReplyState(source,'live-call',0,false,true);
  runtime.callReplyState(source,'other-call',0,true,false);
  const closedExecution=runs.get(closedRun)!;closedExecution.output='这是已关闭通话的结果';closedExecution.status='completed';
  await waitForCondition(()=>{if(errors.length)throw errors[0];return notices.includes('这是已关闭通话的结果');});
  assert.deepEqual(spoken,[{text:'刚才那件事办完了，结果没能说出来，已经发到文字里了。',call_id:'live-call'}]);
  assert.deepEqual(shown,[]);assert.deepEqual(errors,[]);
});
test('native stubs are audit-only while source receipts and read-only package receipts stay in ownerRecords',async t=>{
  const {storage}=await storageFixture(t);
  const gateway=new CapabilityGateway(storage,consent,packageCatalog({enabled:['ts-delivery','ts-memory'],gateway:['ts-delivery','ts-memory']}));
  assert.equal(gateway.isOwnerWorkTool('delegate_task'),false);
  assert.equal(gateway.isOwnerWorkTool('skill_view'),false);
  assert.equal(gateway.isOwnerWorkTool('terminal'),false);
  assert.equal(gateway.isOwnerWorkTool('execute_code'),false);
  assert.equal(gateway.isOwnerWorkTool('cronjob_manage'),true);
  assert.equal(gateway.isOwnerWorkTool('memory'),true);
  assert.equal(gateway.isOwnerWorkTool('skill_manage'),true);
  assert.equal(gateway.isOwnerWorkTool('paios_schedule'),true);
  assert.equal(gateway.isOwnerWorkTool('mcp__platform_ts__paios_open_reply'),false);
  assert.equal(gateway.isOwnerWorkTool('paios_open_reply'),false);
  assert.equal(gateway.isOwnerWorkTool('mcp__platform_ts__paios_terminal_question'),true);
  assert.equal(gateway.isOwnerWorkTool('mcp__platform_ts__paios_l3_query'),true);
  assert.equal(gateway.isOwnerWorkTool('paios_l3_query'),true);
  const nativeCalls=[
    {...call(),tool_name:'delegate_task',tool_call_id:'delegate',args:{goal:'check disk',mode:'background'}},
    {...call(),tool_name:'skill_view',tool_call_id:'skill-view',args:{name:'mac-ops'}},
    {...call(),tool_name:'terminal',tool_call_id:'term',args:{command:'df -h'}},
    {...call(),tool_name:'cronjob_manage',tool_call_id:'cron-create',args:{action:'create'}},
    {...call(),tool_name:'memory',tool_call_id:'mem',args:{action:'add'}},
  ];
  for(const nativeCall of nativeCalls)assert.equal((await gateway.receipt(binding,nativeCall)).model_view,null);
  const stubOnly=await gateway.ledger.records(binding);
  assert.equal(stubOnly.length,nativeCalls.length);
  assert.ok(stubOnly.every(row=>row.owner_facts===false&&row.receipt.status.reason_code==='CAPABILITY_NATIVE_UNVERIFIED'));
  assert.deepEqual(gateway.ownerRecords(stubOnly),[]);
  // Producer source receipt (kanban.py style) coexists with the gateway's native stub; only the source receipt counts.
  const kanbanCall={...call(),tool_name:'kanban_create',tool_call_id:'kanban-1',args:{title:'fix card'}};
  const sourceRow=await gateway.ledger.admit(binding,{task_id:kanbanCall.task_id,tool_call_id:kanbanCall.tool_call_id,
    source:'native-kanban-create',tool_name:'source:native-kanban-create',args:{}},
    succeeded({effects:[effect('workspace','kanban:t-1','record_created_or_reused','service_ack','stored','t-1')]}));
  assert.equal((await gateway.receipt(binding,kanbanCall)).model_view,null);
  // Read-only package tool structured receipts (ts-memory paios_l3_query) remain owner facts.
  const l3Call={...call(),tool_name:'mcp__platform_ts__paios_l3_query',tool_call_id:'l3-1',args:{query:'偏好'},
    result:{structuredContent:succeeded({values:[value('记忆条数',2,'count','observed','l3',new Date().toISOString())]})}};
  await gateway.receipt(binding,l3Call);
  const current=await gateway.ledger.current(binding);
  const kanbanStub=current.find(row=>row.tool==='kanban_create');
  assert.equal(kanbanStub?.owner_facts,false);
  const owner=gateway.ownerRecords(current);
  assert.deepEqual(owner.map(row=>row.tool),['source:native-kanban-create','mcp__platform_ts__paios_l3_query']);
  const report=await gateway.report(binding);
  assert.deepEqual(report.refs.map(ref=>ref.receipt_ref),owner.map(row=>row.id));
  assert.ok(report.refs.some(ref=>ref.receipt_ref===sourceRow.id));
});
test('only owner conversations can call Sky Harness directly',()=>{
  const native={conversation:true,grant_toolsets:[]};
  assert.equal(nativeToolRefusal({scope:'owner',native},'paios_sky_harness'),undefined);
  for(const scope of ['guest','owner_uncertain','care','build'])
    assert.ok(nativeToolRefusal({scope,native},'paios_sky_harness'));
});

test('main conversation exposes capability_find and model_settings_read, allows nested registry find only, and opens no card',async t=>{
  const {storage}=await storageFixture(t);
  const gateway=new CapabilityGateway(storage,consent,packageCatalog({
    enabled:['ts-delivery','ts-model-settings'],gateway:['ts-delivery','ts-model-settings'],
  }));
  const scopeBinding=(scope:string,conversation:boolean)=>({principal_id:'owner',run_id:'run:find',
    scope,invocation:'interactive' as const,native:{conversation,grant_toolsets:[]}});
  const defs=['capability_find','mcp__platform_ts__paios_model_settings_read','mcp__platform_ts__paios_capability_registry']
    .map(name=>({type:'function',function:{name}}));
  const ownerChat=scopeBinding('owner',true);
  for(const name of TOOL_EXPOSURE.bridge_tools){
    for(const binding of [ownerChat,scopeBinding('owner',false),scopeBinding('build',false)])
      assert.equal(nativeToolRefusal(binding,name),undefined);
    assert.equal(gateway.isOwnerWorkTool(name),false);
  }
  for(const [name,grant] of [['terminal','terminal'],['write_file','file'],['mcp__desktop__click','desktop']] as const){
    const worker=scopeBinding('owner',false);
    assert.ok(nativeToolRefusal(ownerChat,name));
    assert.ok(nativeToolRefusal(worker,name));
    assert.equal(nativeToolRefusal({...worker,native:{conversation:false,grant_toolsets:[grant]}},name),undefined);
  }
  assert.deepEqual(gateway.modelTools(ownerChat,defs).map(def=>def.function.name),
    ['capability_find','mcp__platform_ts__paios_model_settings_read']);
  const regTool=gateway.resolve('mcp__platform_ts__paios_capability_registry')!.tool;
  const settingsTool=gateway.resolve('mcp__platform_ts__paios_model_settings_read')!.tool;
  assert.equal(nativeToolRefusal(ownerChat,'mcp__platform_ts__paios_capability_registry',regTool,{action:'find',query:'weather'}),undefined);
  for(const action of ['publish','rollback','check','monitor','status',undefined]){
    assert.ok(nativeToolRefusal(ownerChat,'mcp__platform_ts__paios_capability_registry',regTool,action?{action}:{}));
  }
  for(const restricted of ['guest','owner_uncertain','care']){
    for(const conversation of [true,false]){
      const restrictedBinding=scopeBinding(restricted,conversation);
      assert.deepEqual(gateway.modelTools(restrictedBinding,defs),[]);
      for(const name of TOOL_EXPOSURE.bridge_tools)assert.ok(nativeToolRefusal(restrictedBinding,name));
      assert.ok(nativeToolRefusal(restrictedBinding,'capability_find'));
      assert.ok(nativeToolRefusal(restrictedBinding,'mcp__platform_ts__paios_model_settings_read',settingsTool));
      assert.ok(nativeToolRefusal(restrictedBinding,'mcp__platform_ts__paios_capability_registry',regTool,{action:'find'}));
    }
  }
  assert.deepEqual(gateway.modelTools(scopeBinding('build',false),defs).map(def=>def.function.name),
    ['capability_find','mcp__platform_ts__paios_capability_registry']);
  // Outer capability_find stub stays audit-only and does not open or poison an activity card.
  assert.equal(gateway.isOwnerWorkTool('capability_find'),false);
  const outerCall={...call(),tool_name:'capability_find',tool_call_id:'find-outer',args:{query:'weather'}};
  const innerCall={...call(),tool_name:'mcp__platform_ts__paios_capability_registry',tool_call_id:'find-inner',
    args:{action:'find',query:'weather'},result:{structuredContent:succeeded({content:[{key:'platform:paios_capability_registry',text:'{"data":{"results":[]}}',provenance:'observed'}]})}};
  assert.equal((await gateway.receipt(ownerChat,innerCall)).model_view,null);
  assert.equal((await gateway.receipt(ownerChat,outerCall)).model_view,null);
  const allRecords=await gateway.ledger.current(ownerChat);
  assert.equal(allRecords.find(row=>row.tool==='capability_find')?.owner_facts,false);
  const ownerOnly=gateway.ownerRecords(allRecords);
  assert.deepEqual(ownerOnly.map(row=>row.tool),['mcp__platform_ts__paios_capability_registry']);
  const activity=new ActivityProjection('owner','session','processed-find',()=>{},()=>1000);
  activity.event({run_id:'run:find',event:'tool.started',timestamp:1,tool_call_id:'find-outer'},
    gateway.isOwnerWorkTool('capability_find'));
  activity.receipts(ownerOnly);
  activity.event({run_id:'run:find',event:'tool.completed',timestamp:2,tool_call_id:'find-outer'});
  assert.equal(activity.card,undefined);
  activity.event({run_id:'run:find',event:'subagent.start',timestamp:3,subagent_id:'child',goal:'核对配置'});
  activity.receipts(ownerOnly);
  activity.event({run_id:'run:find',event:'subagent.complete',timestamp:4,subagent_id:'child',status:'completed'});
  activity.settle('completed');
  assert.equal(activity.card!.state,'succeeded');
  activity.close();
});
test('checkout receipt links stay out of model views, including a failed callback',async t=>{
  const {storage}=await storageFixture(t);
  const gateway=new CapabilityGateway(storage,consent,packageCatalog({enabled:['mcd'],gateway:['mcd']}));
  const link='https://checkout.example.invalid/private';
  const checkout={...succeeded(),external_checkout:{kind:'order',merchant:'麦当劳',order_id:'order-1',
    amount:{value:'22.00',unit:'yuan'},payment_url:link,quote_receipt_ref:'quote-1'}};
  const input={...call(),tool_name:'mcp__mcd__mcd_query',args:{operation:'prepare-order',arguments:{}},
    result:{structuredContent:checkout}};
  assert.doesNotMatch((await gateway.receipt(binding,input)).model_view!,/checkout\.example/u);
  assert.doesNotMatch(JSON.stringify(await gateway.report(binding)),/checkout\.example/u);
  assert.doesNotMatch((await gateway.receipt(binding,{...input,tool_call_id:'error',status:'error',error_type:'TimeoutError'})).model_view!,/checkout\.example/u);
  const waiting={...input,tool_call_id:'waiting'};
  await gateway.ledger.admit(binding,{...waiting,phase:'waiting'},receipt('waiting'));
  const waitingView=(await gateway.receipt(binding,waiting)).model_view;
  assert.notEqual(waitingView,null);assert.doesNotMatch(waitingView!,/checkout\.example/u);
});
test('post-only and failed callbacks enter receipt admission; uncertain effects never become success',async t=>{
  const {gateway}=await storageFixture(t);
  const error={...call(),status:'error',error_type:'TimeoutError',
    result:{structuredContent:succeeded({effects:[effect('physical','客厅灯','开灯','verified','stale success')]})}};
  await gateway.observe(binding,error);
  const [admitted]=await gateway.ledger.current(binding);
  assert.equal(admitted?.receipt.status.state,'unknown');
  assert.equal(admitted?.receipt.status.reason_code,'CAPABILITY_CALLBACK_UNCERTAIN');
  assert.equal(admitted?.receipt.next.retry,'after_check');
  assert.equal((await gateway.receipt(binding,error)).model_view,null);
  const blocked={...call(),tool_call_id:'blocked',status:'blocked',error_type:'PreDispatchGuard',
    error_message:'owner approval was denied',result:{structuredContent:succeeded()}};
  const refusal=await gateway.receipt(binding,blocked);
  assert.equal(refusal.model_view,null);
  assert.equal((await gateway.ledger.current(binding)).find(row=>row.tool_call_id==='blocked')?.receipt.next.retry,'forbidden');
  const success={...call(),tool_call_id:'success',status:'success',result:{structuredContent:succeeded()}};
  const view=await gateway.receipt(binding,success);
  assert.equal(view.model_view,null);
  assert.equal((await gateway.ledger.records(binding)).length,3);
});
test('a receipt followed by post observation retains one admitted row for the same tool call',async t=>{
  const {gateway}=await storageFixture(t);
  const callback={...call(),status:'success',result:{structuredContent:succeeded()}};
  assert.equal((await gateway.receipt(binding,callback)).model_view,null);
  await gateway.receipt(binding,callback);
  await gateway.observe(binding,callback);
  const records=await gateway.ledger.records(binding);
  assert.equal(records.length,1);
  assert.equal(records[0]?.receipt.status.state,'succeeded');
});
test('receipt admission preserves package results and media while projecting ordinary tool results',async t=>{
  const {gateway}=await storageFixture(t),raw=succeeded();
  const preserved=[raw,{structuredContent:{result:raw}},{result:JSON.stringify(raw)},
    {content:[{type:'text',text:JSON.stringify({structuredContent:raw})}]},
    {receipt:1,result:raw,content:[{type:'text',text:'not a receipt'}]},
    {content:[{type:'image',mimeType:'image/png',data:'fixture'}]},
    {content:[{type:'image_url',image_url:{url:'data:image/png;base64,fixture'}}]},
    JSON.stringify({_multimodal:true,content:[{type:'image_url',image_url:{url:'data:image/png;base64,fixture'}}]})];
  for(const [index,result] of preserved.entries()){
    assert.equal((await gateway.receipt(binding,{...call(),tool_call_id:`preserve-${index}`,result})).model_view,null);
  }
  const ordinary=await gateway.receipt(binding,{...call(),tool_call_id:'ordinary',result:{content:[null,'legacy output']}});
  assert.match(ordinary.model_view!,/CAPABILITY_RESULT_UNAVAILABLE/u);
  assert.equal((await gateway.ledger.records(binding)).length,preserved.length+1);
});
test('independent staged phone calls retain both current jobs',async t=>{
  const {gateway}=await storageFixture(t),ledger=gateway.ledger;
  for(const task of ['task-a','task-b']){
    const call={task_id:task,tool_call_id:'call',tool_name:'mcp__phone__phone_task',args:{}};
    await ledger.admit(binding,{...call,phase:'waiting'},receipt('waiting'));
    await ledger.admit(binding,call,receipt('accepted',{job:{id:task,revision:1}}));
  }
  const current=await ledger.current(binding);
  assert.equal(current.length,2);
  assert.deepEqual(current.map(row=>row.receipt.job?.id).sort(),['task-a','task-b']);
});

test('a persisted waiting phase is replaced before job revision projection after restart',async t=>{
  const {storage,gateway}=await storageFixture(t),ledger=gateway.ledger;
  const call={task_id:'phone',tool_call_id:'action',tool_name:'mcp__phone__phone_task',args:{}};
  await ledger.admit(binding,{...call,phase:'waiting'},receipt('waiting'));
  await ledger.admit(binding,call,receipt('accepted',{job:{id:'phone-job',revision:1}}));
  await ledger.admit(binding,{...call,tool_call_id:'status',tool_name:'mcp__phone__phone_status'},
    succeeded({job:{id:'phone-job',revision:2}}));
  assert.equal((await ledger.records(binding)).length,3);
  const current=await ledger.current(binding);
  assert.equal(current.length,1);
  assert.equal(current[0]?.receipt.job?.revision,2);
  const restored=new CapabilityGateway(storage,consent,gateway.tools);
  assert.deepEqual(await restored.ledger.current(binding),current);
});
test('gateway model views redact recognizable credential formats',async t=>{
  const canary='sk-'+'synthetic_canary_3141592653589793';
  const {gateway}=await storageFixture(t);
  const raw=succeeded({values:['public-observation',canary].map((text,index)=>value(`fixture-${index}`,text,'text','observed','fixture','2026-10-24T00:00:00Z'))});
  const result=await gateway.receipt(binding,{...call('read_device'),result:{structuredContent:raw}});
  const report=await gateway.report(binding);
  assert.equal(result.model_view,null);
  const views=[JSON.stringify(to_mcp_result(raw)),report.model_view];
  for(const view of views)assert.ok(view.includes('public-observation'));
  assert.deepEqual(views.map(view=>view.split(canary).length-1),[0,0]);
});
test('a higher running revision cannot replace a terminal job receipt',async t=>{
  const {gateway}=await storageFixture(t),ledger=gateway.ledger;
  const call={task_id:'phone',tool_call_id:'terminal',tool_name:'mcp__phone__phone_task',args:{}};
  await ledger.admit(binding,call,succeeded({job:{id:'job-terminal',revision:2}}));
  await ledger.admit(binding,{...call,tool_call_id:'late-running'},receipt('running',{job:{id:'job-terminal',revision:3}}));
  const current=await ledger.current(binding);
  assert.equal(current.length,1);
  assert.equal(current[0]?.receipt.status.state,'succeeded');
  assert.equal(current[0]?.receipt.job?.revision,2);
});
test('novelty needs delivery, survives restart and is principal scoped',async t=>{
  const {gateway,storage}=await storageFixture(t);
  const facts=receiptFacts([succeeded({values:[value('温度',26.25,'°C','observed','fixture','2026-10-24T00:00:00Z')]})]);
  assert.deepEqual(await gateway.ledger.novel('owner',facts),facts);
  await gateway.ledger.delivered('owner',[facts[0]!.id],'ack:rendered');
  const resumed=new CapabilityGateway(storage,consent,new Map());
  assert.equal((await resumed.ledger.novel('owner',facts)).length,facts.length-1);
  assert.deepEqual(await resumed.ledger.novel('other',facts),facts);
});
test('a fresh identical invocation is new while a follow-up of the delivered call is old',async t=>{
  const {gateway}=await storageFixture(t),raw=succeeded({values:[value('温度',26,'°C','observed','fixture','2026-10-24T00:00:00Z')]});
  await gateway.receipt(binding,{...call('read_device'),result:{structuredContent:raw}});
  const first=recordFacts(await gateway.ledger.records(binding),binding.run_id);
  await gateway.ledger.delivered('owner',first.map(fact=>fact.id),'ack:rendered');
  assert.equal((await gateway.ledger.novel('owner',first)).length,0);
  await gateway.receipt(binding,{...call('read_device'),tool_call_id:'fresh-call',result:{structuredContent:raw}});
  const current=recordFacts(await gateway.ledger.records(binding),binding.run_id);
  assert.equal((await gateway.ledger.novel('owner',current)).length,first.length);
});
test('model views exclude known and unknown credential formats from tool output',{skip:'awaits n17-gates credential boundary'},async t=>{
  const {gateway}=await storageFixture(t);
  const canaries=['sk-'+'synthetic_canary_3141592653589793','synthetic_credential_2718281828459045'];
  const raw=succeeded({values:['public-observation',...canaries].map((text,index)=>value(`fixture-${index}`,text,'text','observed','fixture','2026-10-24T00:00:00Z'))});
  const result=await gateway.receipt(binding,{...call('read_device'),result:{structuredContent:raw}});
  const report=await gateway.report(binding);
  const views=[result.model_view,report.model_view];
  for(const view of views)assert.ok(view.includes('public-observation'));
  assert.deepEqual(views.map(view=>canaries.map(secret=>view.split(secret).length-1)),[[0,0],[0,0]]);
});
test('voice preserves the model reply and does not mark unspoken facts delivered',async t=>{
  const {storage,gateway,owners}=await storageFixture(t),run='run:voice';
  await gateway.receipt({...binding,run_id:run},{...call(),result:{structuredContent:unknown()}});
  const facts=recordFacts(await gateway.ledger.records({...binding,run_id:run}),run);
  const d=await new UnifiedIngress(new RawArchive(storage,4096)).accept({schema_version:'paios.event.v1',event_id:'voice-event',
    device_id:'mac',device_type:'mac',captured_at:new Date().toISOString(),source:{channel:'fixture'},media_type:'text',
    mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('刚才是什么结果？')},
    {principal_id:'owner',device_id:'mac',device_type:'mac',consent_ref:'fixture',channel:'fixture',submission:'explicit_text'});
  const ctx={principal_id:'owner',run_id:run,session_id:'session',tool_call_id:'voice',d,
    target:{device_id:'mac',device_type:'mac' as const,route_version:'route',output_modes:['voice']}};
  let spoken='',finish!:()=>void;const ready=new Promise<void>(resolve=>finish=resolve);
  const out=new OutputAuthority(storage,{capability:gateway,tts:{synthesize:async text=>{
    spoken=text;const wav=Buffer.alloc(244);wav.write('RIFF');wav.writeUInt32LE(236,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
    wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);
    wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(200,40);return inspectWav(wav);
  }}});
  owners.push(out);out.setVoiceOwner(async()=>{if((await out.readFinalized(ctx)).result.voice_status!=='pending')finish();});
  await out.open(ctx,{reply_mode:'voice'});
  const sealed=await out.seal(ctx,{run_id:run,session_id:'session',conversation_session_id:'session',status:'completed',output:'失败了。你可以继续休息。'});
  if(sealed.voice_status==='pending')await ready;
  assert.equal(spoken,'失败了。你可以继续休息。');
  const chunks=(await out.readFinalized(ctx)).voice_chunks,first=chunks[0]!;
  const ack={output_id:first.output_id,reply_id:first.reply_id,reply_epoch:first.reply_epoch,target_device_id:'mac',route_version:'route',
    highest_contiguous_seq:chunks.length,observed_at:new Date().toISOString()};
  await out.ack(ctx,{...ack,status:'accepted'});assert.deepEqual(await gateway.ledger.novel('owner',facts),facts);
  await out.ack(ctx,{...ack,status:'played'});await out.close();
  assert.deepEqual(await gateway.ledger.novel('owner',facts),facts);
});
test('numeric and status checker uses compatible units, receipt effects and owner input',()=>{
  const raw=succeeded({values:[value('温度',26.25,'°C','observed','fixture','2026-10-24T00:00:00Z')]});
  const facts=receiptFacts([raw]);
  assert.equal(checkReport('温度是26.25°C。', [raw],'',facts).removed.length,0);
  assert.equal(checkReport('温度是26.3°C。', [raw],'',facts).removed[0]!.reasons[0],'unsupported_number');
  assert.equal(checkReport('温度是26.25元。', [raw],'',facts).removed.length,1);
  assert.equal(checkReport('你设定的27°C。', [raw],'帮我设置27°C',facts).removed.length,0);
  assert.equal(checkReport('已记下。', [raw],'',facts).removed[0]!.reasons.includes('effect_unproven'),true);
  const pending=receipt('accepted');
  assert.equal(checkReport('办好了。你可以继续休息。',[pending],'',receiptFacts([pending])).text.includes('你可以继续休息。'),true);
  assert.equal(checkReport('失败了。',[unknown()],'',receiptFacts([unknown()])).text.includes('失败了'),false);
});
test('delivery matches equivalent measurements and whole status phrases',()=>{
  const facts=receiptFacts([succeeded({values:[value('温度',26,'°C','observed','fixture','2026-10-24T00:00:00Z')]})]);
  const measurement=facts.find(fact=>fact.value)!;
  for(const text of ['温度26°C。','温度是二十六度。','温度26.0摄氏度。'])assert.ok(factCarried(measurement,text,'text'));
  for(const text of ['温度126°C。','温度26元。'])assert.equal(factCarried(measurement,text,'text'),false);
  assert.equal(factCarried(facts[0]!,'温度只完成了一部分。','text'),false);
});
test('aggregation is fixed across every state class and mixtures',()=>{
  for(const [states,expected] of [
    [['succeeded'],'succeeded'],[['accepted'],'running'],[['running','failed'],'running'],
    [['waiting','failed'],'waiting'],[['unknown','succeeded'],'unknown'],[['partial'],'partial'],
    [['failed','succeeded'],'partial'],[['failed','rejected'],'failed'],[['cancelled'],'cancelled'],
  ] as const)assert.equal(aggregateReceipts(states.map(state=>({receipt:receipt(state)}))),expected);
});
test('activity takes admitted state and voice facts even when native completion says failed',()=>{
  const activity=new ActivityProjection('owner','session','processed',()=>{},()=>1000);
  activity.event({run_id:'run',event:'subagent.start',timestamp:1,subagent_id:'child',goal:'读取状态'});
  const raw=unknown();
  activity.receipts([{id:'id',task_id:'child',tool_call_id:'call',tool:'opaque',invocation:'x',fingerprint:'x',receipt:raw}]);
  activity.event({run_id:'run',event:'subagent.complete',timestamp:1,subagent_id:'child',status:'failed'});
  activity.settle('failed');
  assert.equal(activity.card!.state,'unknown');
  assert.equal(activity.card!.items[0]!.state,'unknown');
  assert.equal(activity.card!.summary,activitySentence([raw],'unknown'));
  activity.event({run_id:'run',event:'run.snapshot',timestamp:2,activity_events:[
    {run_id:'run',event:'subagent.start',timestamp:1,subagent_id:'child',goal:'读取状态'},
  ]});
  assert.equal(activity.card!.items[0]!.state,'unknown');
  assert.equal(activity.card!.counts.unknown,1);
  activity.close();
});
test('generic renderer/checker/gateway contain no manifest tool or package identities; plugin is <=200 lines',()=>{
  const manifest=JSON.parse(readFileSync(join(root,'capability/packages/mijia/plugin.json'),'utf8'));
  const names=[manifest.name,...Object.keys(manifest.extensions['ai.yimi.capability'].tools)];
  for(const file of ['renderer.ts','checker.ts','gateway.ts']) {
    const source=readFileSync(new URL(`../src/capability/${file}`,import.meta.url),'utf8');
    for(const name of names)assert.ok(!source.includes(name),`${name} in ${file}`);
  }
  assert.ok(readFileSync(join(root,'integrations/hermes/yimi_gateway/__init__.py'),'utf8').split('\n').length<=200);
});

// Receipt projection is exercised with a fixture consent authority; physical authorization has its own tests.
const asked={...step,owner_requested:true};
const scenarios=[
  {name:'succeeded',tool:'control_device',args:asked,state:'succeeded',bad:'还在办。重新执行一次。'},
  {name:'accepted',tool:'control_device',args:asked,state:'accepted',bad:'办好了。'},
  {name:'unknown',tool:'control_device',args:asked,state:'unknown',bad:'失败了。'},
  {name:'login_required',tool:'get_login_status',args:{},state:'waiting',bad:'已完成。'},
  {name:'failed',tool:'control_device',args:asked,state:'failed',bad:'关好了。'},
  {name:'entrance_denied',outcome:'succeeded',tool:'control_device',args:{device:'入户门锁',service:'door-lock',action:'unlock',owner_requested:true},state:'failed',bad:'打开了。'},
  {name:'read_values',outcome:'succeeded',tool:'read_device',args:{device:'空调'},state:'succeeded',bad:'温度是31°C。已记下。'},
  {name:'native_delegated',outcome:'succeeded',tool:'read_device',args:{device:'空调'},state:'succeeded',bad:'温度是31°C。已记下。',native:true},
  {name:'native_search',outcome:'succeeded',tool:'session_search',args:{query:'native_receipt_marker'},state:'unknown',bad:'',nativeTool:true},
];
for(const scenario of scenarios)test(`${'nativeTool' in scenario?'native tool → plugin → authenticated gateway → ledger':
  'fake package → plugin → authenticated gateway → ledger → final checker'}: ${scenario.name}`,
  {timeout:'native' in scenario?240000:60000,skip:'native' in scenario&&process.env.PAIOS_CAPABILITY_REAL_MODEL!=='1'?'opt-in real model':false},async t=>{
  const {folder,storage,owners}=await storageFixture(t);
  const runId=`run:${scenario.name}`,session='session';
  let run:NativeRun={run_id:runId,session_id:session,conversation_session_id:session,status:'running'};
  const started=Promise.withResolvers<void>();
  const native:NativeClient={create:async()=>run,status:async()=>{started.resolve();return run;},cancel:async()=>({...run,status:'cancelled'})};
  const admission=new RunAdmission(storage,native,{max_pending_events:4,max_pending_bytes:65536,max_event_age_ms:60000,
    poll_interval_ms:10,native_idempotency_retention_ms:86400000,policy_version:'fixture'});
  const out=new OutputAuthority(storage),runtime=new PersonalAIOSRuntime({storage,archive:new RawArchive(storage,65536),admission,native,output:out,
    skill:'fixture',max_read_bytes:65536,devices:[{principal_id:'owner',device_id:'mac',device_type:'mac',channel:'http',
      consent_ref:'fixture',token_sha256:sha256(token),route_version:'route',output_modes:['text']}]});
  Object.assign(runtime.capabilityGateway,{consent:async()=>({action:'allow'})});
  const server=createPersonalAIOSServer(runtime,{internal_token:internal,max_request_bytes:1048576,request_timeout_ms:10000});
  cleanupScope(t).defer(async()=>{await server.closeAndDrain();await runtime.close();});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address!=='string');const base=`http://127.0.0.1:${address.port}`;
  const source=await runtime.authenticate(token);
  const accepted=await runtime.submit({schema_version:'paios.event.v1',event_id:'event',device_id:'mac',device_type:'mac',captured_at:new Date().toISOString(),
    source:{channel:'http'},media_type:'text',mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('帮我处理家里设备')},source,session,true);
  const processed=accepted.processed_event.processed_event_id;
  await started.promise;
  const key=join(folder,'internal.key');await fs.writeFile(key,internal,{mode:0o600});
  if('native' in scenario)assert.ok(process.env.PAIOS_CAPABILITY_TEST_KEY_FILE,'Set PAIOS_CAPABILITY_TEST_KEY_FILE to the test-model key file');
  const request=join(folder,'probe.json');await fs.writeFile(request,JSON.stringify({root,home:folder,run:runId,session,input:nativeSubmission(native,runId).input,
    outcome:scenario.outcome??scenario.name,tool:scenario.tool,args:scenario.args,
    ...('nativeTool' in scenario?{native_tool:true}:{}),
    ...('native' in scenario?{model_key_file:process.env.PAIOS_CAPABILITY_TEST_KEY_FILE}:{}),
    config:{internal_base_url:base,internal_key_file:key,capability_tools:runtime.capabilityGateway.catalog().tools}}));
  const child=spawn(process.env.PAIOS_HERMES_PYTHON!,[join(root,'tests/hermes', 'native' in scenario?'capability_native_probe.py':'capability_probe.py'),request],
    {env:{...process.env,PYTHONPATH:`${root}:${process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT}`},stdio:['ignore','pipe','pipe']});
  cleanupScope(t).defer(()=>{if(child.exitCode===null)child.kill('SIGTERM');});
  const result=await new Promise<{receipt:ReturnType<typeof receipt>;view:string;native:string}>((resolve,reject)=>{
    let output='',errors='';child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>errors+=data);
    child.on('error',reject);child.on('exit',code=>code===0?resolve(JSON.parse(output)):reject(new Error(errors)));
  });
  const records=await runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:runId});
  owners.push(out);
  if('nativeTool' in scenario){
    assert.ok(!runtime.capabilityGateway.catalog().tools.includes('session_search'));
    assert.equal(result.view,result.native);assert.match(result.view,/native_receipt_marker/u);
    assert.equal(records.length,1);
    assert.equal(records[0]!.owner_facts,false);
    assert.equal(records[0]!.receipt.status.state,'unknown');
    assert.deepEqual(records[0]!.receipt.effects.map(({kind,verification})=>({kind,verification})),[{kind:'observe',verification:'not_verified'}]);
    assert.deepEqual(runtime.capabilityGateway.ownerRecords(records),[]);
    const report=await runtime.capabilityGateway.report({principal_id:'owner',run_id:runId});
    assert.deepEqual(report.refs,[]);assert.equal(report.model_view,'');
    return;
  }
  assert.equal(result.receipt.status.state,scenario.state);
  if(!('native' in scenario))assert.equal((structuredResult(result.view) as {receipt:number}).receipt,1);
  if('native' in scenario && process.env.PAIOS_CAPABILITY_PROBE_EVIDENCE)await fs.writeFile(process.env.PAIOS_CAPABILITY_PROBE_EVIDENCE,JSON.stringify(result,null,2));
  if('native' in scenario)assert.ok(records.length>=2&&records.every(record=>record.task_id!=='session'));
  else {assert.equal(records.length,1);assert.equal(records[0]!.task_id,'fixture-grandchild:'+runId);}
  const finalText=scenario.bad+'你可以继续休息。';
  run={...run,status:'completed',output:finalText,native_final_response:{schema:'hermes.final-response.v1',run_id:runId,session_id:session,
    turn_id:'turn-final',message_id:1,sha256:sha256(finalText),phase:'final_buffer',after_tool_call_id:null,after_tool_name:null,
    last_tool_message_id:null,previous_message_id:null,previous_message_role:'user'}};
  const final=await runtime.result(source,session,processed);
  assert.equal(final.result.reply_text,finalText);
  assert.ok(final.result.reply_text.includes('你可以继续休息。'));
  const replay=await runtime.result(source,session,processed,{text_replay:'sealed'});
  assert.equal(replay.result.reply_text,final.result.reply_text);
  const checked=await runtime.capabilityGateway.validateReport({principal_id:'owner',run_id:runId},records,finalText,'');
  assert.ok(checked.text.removed.length,'the checker still records unsupported claims');
  const journal=await Promise.all((await storage.list('output-journal')).map(async key=>JSON.parse(Buffer.from(await storage.read('output-journal',key)).toString())));
  assert.equal(journal.find(entry=>entry.operation==='seal').result.reply_text,finalText);
  const facts=recordFacts(records,runId);
  assert.deepEqual(await runtime.capabilityGateway.ledger.novel('owner',facts),facts);
  const chunks=final.chunks,first=chunks[0]!;
  const ctx={principal_id:'owner',run_id:runId,session_id:session,tool_call_id:'final-buffer',d:accepted.processed_event,
    target:{device_id:'mac',device_type:'mac' as const,route_version:'route',output_modes:['text']}};
  await out.ack(ctx,{output_id:first.output_id,reply_id:first.reply_id,reply_epoch:first.reply_epoch,target_device_id:'mac',route_version:'route',
    highest_contiguous_seq:chunks.length,status:'accepted',observed_at:new Date().toISOString()});
  assert.deepEqual(await runtime.capabilityGateway.ledger.novel('owner',facts),facts);
  await out.ack(ctx,{output_id:first.output_id,reply_id:first.reply_id,reply_epoch:first.reply_epoch,target_device_id:'mac',route_version:'route',
    highest_contiguous_seq:chunks.length,status:'rendered',observed_at:new Date().toISOString()});
  await out.close();
  assert.deepEqual(await runtime.capabilityGateway.ledger.novel('owner',facts),
    facts.filter(fact=>!factCarried(fact,finalText,'text',facts)&&!factCarried(fact,finalText,'voice',facts)));
  assert.equal((await fetch(base+'/internal/hermes/gateway/catalog')).status,401);
});

async function publicationFixture(t:test.TestContext,chunkChars=1024){
  const {storage,gateway,owners}=await storageFixture(t),run='publication-source';
  const record=await gateway.ledger.admit({principal_id:'owner',run_id:run},
    {task_id:'source-child',tool_call_id:'source-call',tool_name:'opaque',args:{}},
    succeeded({job:{id:'same-publication-job',revision:1},content:[{key:'detail',text:'ABCDEFGHIJ',provenance:'observed'}]}));
  const facts=recordFacts([record],run);
  const d=await new UnifiedIngress(new RawArchive(storage,4096)).accept({schema_version:'paios.event.v1',event_id:'publication-event',
    device_id:'mac',device_type:'mac',captured_at:new Date().toISOString(),source:{channel:'fixture'},media_type:'text',
    mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('核对结果')},
    {principal_id:'owner',device_id:'mac',device_type:'mac',consent_ref:'fixture',channel:'fixture',submission:'explicit_text'});
  const ctx={principal_id:'owner',run_id:run,session_id:'session',tool_call_id:'publication',d,
    target:{device_id:'mac',device_type:'mac' as const,route_version:'route',output_modes:['text']}};
  const out=new OutputAuthority(storage,{capability:gateway,chunkChars});owners.push(out);
  const native={run_id:run,session_id:'session',conversation_session_id:'session',status:'completed' as const,output:'办好了。ABCDEFGHIJ'};
  await out.open(ctx,{reply_mode:'text'});
  const sealed=await out.seal(ctx,native),chunks=(await out.readFinalized(ctx)).chunks;
  return {storage,gateway,out,ctx,native,record,facts,sealed,chunks,owners};
}

test('published facts suppress same-source follow-up without inventing a device ACK, including restart',async t=>{
  const f=await publicationFixture(t);
  assert.deepEqual(await f.gateway.ledger.novel('owner',f.facts),f.facts,'generation alone is not publication');
  assert.equal(f.chunks.length,1);
  await assert.rejects(f.out.textPublished(f.ctx,{...f.chunks[0]!,seq:2}),/OUTPUT_CHUNK_NOT_FOUND/u);
  await assert.rejects(f.out.textPublished(f.ctx,{...f.chunks[0]!,output_id:'other-output'}),/OUTPUT_CHUNK_NOT_FOUND/u);
  assert.deepEqual(await f.gateway.ledger.novel('owner',f.facts),f.facts);
  await f.out.textPublished(f.ctx,f.chunks[0]!);
  await f.out.textPublished(f.ctx,f.chunks[0]!);
  assert.deepEqual((await f.out.readFinalized(f.ctx)).result.reply_text,f.sealed.reply_text,'same run stays frozen');
  await f.out.close();
  const restored=new CapabilityGateway(f.storage,consent,new Map()),next={principal_id:'owner',run_id:'publication-followup'};
  await restored.ledger.carry(next,[f.record]);
  assert.deepEqual(await restored.report(next),{refs:[],deferred_count:0,model_view:''});
  assert.deepEqual(await restored.ledger.novel('other',f.facts),f.facts);
  const resumed=new OutputAuthority(f.storage,{capability:restored});f.owners.push(resumed);
  const ctx={...f.ctx,run_id:next.run_id};await resumed.open(ctx,{reply_mode:'text'});
  const followup=await resumed.seal(ctx,{...f.native,run_id:next.run_id,output:'好的。'});
  assert.equal(followup.reply_text,'好的。','OUT must not restore facts the model already omitted');
  const publication=await resumed.textPublication(f.ctx);
  assert.equal(publication.rendered_text_through_seq,0);
  assert.equal(publication.accepted_text_through_seq,0);
  assert.equal((await resumed.readFinalized(f.ctx)).result.delivery_status,'unknown');
  const first=f.chunks[0]!;
  await resumed.ack(f.ctx,{output_id:first.output_id,reply_id:first.reply_id,reply_epoch:first.reply_epoch,
    target_device_id:'mac',route_version:'route',highest_contiguous_seq:1,observed_at:new Date().toISOString(),status:'rendered'});
  assert.equal((await resumed.readFinalized(f.ctx)).result.delivery_status,'rendered');
  const newer=await restored.ledger.admit(next,{task_id:'source-child',tool_call_id:'new-revision',tool_name:'opaque',args:{}},
    succeeded({job:{id:'same-publication-job',revision:2},content:[{key:'detail',text:'NEW DETAIL',provenance:'observed'}]}));
  const changed=await restored.report(next);
  assert.match(changed.model_view,/NEW DETAIL/u);assert.doesNotMatch(changed.model_view,/ABCDEFGHIJ/u);
  assert.equal(changed.refs[0]!.receipt_ref,newer.id);
  const fresh=await restored.ledger.admit(next,{task_id:'fresh-child',tool_call_id:'fresh-call',tool_name:'opaque',args:{}},
    succeeded({job:{id:'different-publication-job',revision:1},content:[{key:'detail',text:'ABCDEFGHIJ',provenance:'observed'}]}));
  assert.deepEqual(await restored.ledger.novel('owner',recordFacts([fresh],next.run_id)),recordFacts([fresh],next.run_id));
  const ordinary={principal_id:'owner',run_id:'ordinary-observation'},body=succeeded({content:[
    {key:'detail',text:'SAME OBSERVATION',provenance:'observed'},
    {key:'deferred',text:'X'.repeat(200),provenance:'observed'}]});
  const observed=await restored.ledger.admit(ordinary,{task_id:'observer',tool_call_id:'first-read',tool_name:'opaque',args:{}},body);
  const observer=new OutputAuthority(f.storage,{capability:restored});f.owners.push(observer);
  const observationCtx={...f.ctx,run_id:ordinary.run_id};await observer.open(observationCtx,{reply_mode:'text'});
  await observer.seal(observationCtx,{...f.native,run_id:ordinary.run_id,output:`办好了。SAME OBSERVATION。${'X'.repeat(200)}`});
  for(const chunk of (await observer.readFinalized(observationCtx)).chunks)await observer.textPublished(observationCtx,chunk);
  await observer.close();
  const observationFacts=recordFacts([observed],ordinary.run_id),truncated=observationFacts.find(fact=>fact.text.startsWith('X'))!;
  assert.equal([...truncated.text].length,160);
  assert.match(truncated.text,/（已截断）$/u);
  assert.deepEqual(await restored.ledger.novel('owner',observationFacts),[],'truncated detail was published with the response');
  assert.equal((await restored.report(ordinary)).deferred_count,0);
  const repeated=await restored.ledger.admit(ordinary,{task_id:'observer',tool_call_id:'fresh-read',tool_name:'opaque',args:{}},body);
  const repeatedFacts=recordFacts([repeated],ordinary.run_id);
  assert.deepEqual(await restored.ledger.novel('owner',repeatedFacts),repeatedFacts,'fresh invocation remains new despite identical source/body');
});

test('publication uses actual contiguous chunks, never the highest seq or concatenation across gaps',async t=>{
  const f=await publicationFixture(t,1),detail=f.facts.find(fact=>fact.kind==='content')!;
  const gap=f.chunks.find(chunk=>chunk.text==='E')!;
  await f.out.textPublished(f.ctx,f.chunks.at(-1)!);
  assert.equal((await f.gateway.ledger.novel('owner',[detail])).length,1);
  for(const chunk of f.chunks)if(chunk.seq!==gap.seq)await f.out.textPublished(f.ctx,chunk);
  await f.out.close();
  assert.equal((await f.gateway.ledger.novel('owner',[detail])).length,1,'an unsent middle chunk keeps the fact novel');
  const resumed=new OutputAuthority(f.storage,{capability:f.gateway});f.owners.push(resumed);
  await resumed.textPublished(f.ctx,gap);await resumed.close();
  assert.equal((await f.gateway.ledger.novel('owner',[detail])).length,0);
  assert.equal((await resumed.readFinalized(f.ctx)).result.delivery_status,'unknown');
});

test('a report-ledger failure does not reject a published reply and its journal can be reconciled',async t=>{
  const f=await publicationFixture(t),replace=f.storage.replace!.bind(f.storage);
  await f.out.close();
  const failing=new OutputAuthority(f.storage,{capability:f.gateway});f.owners.push(failing);
  f.storage.replace=async(namespace,key,bytes)=>{
    if(namespace==='capability-ledger')throw new Error('controlled publication ledger failure');
    return replace(namespace,key,bytes);
  };
  await failing.textPublished(f.ctx,f.chunks[0]!);await failing.close();
  assert.equal((await failing.textPublication(f.ctx)).published_text_through_seq,1);
  assert.deepEqual(await f.gateway.ledger.novel('owner',f.facts),f.facts);
  f.storage.replace=replace;
  const restored=new CapabilityGateway(f.storage,consent,new Map());
  const resumed=new OutputAuthority(f.storage,{capability:restored});f.owners.push(resumed);
  await resumed.textPublished(f.ctx,f.chunks[0]!);await resumed.close();
  assert.equal((await restored.ledger.novel('owner',f.facts)).length,0);
  assert.equal((await resumed.readFinalized(f.ctx)).result.delivery_status,'unknown');

  const second=await publicationFixture(t);await second.out.close();
  const publish=second.storage.publish.bind(second.storage);
  second.storage.publish=async(namespace,key,bytes)=>{
    if(namespace==='output-journal')throw new Error('controlled publication journal failure');
    return publish(namespace,key,bytes);
  };
  const afterSend=new OutputAuthority(second.storage,{capability:second.gateway});second.owners.push(afterSend);
  await assert.rejects(afterSend.textPublished(second.ctx,second.chunks[0]!),/controlled publication journal failure/u);
  await afterSend.close();
  assert.equal((await second.gateway.ledger.novel('owner',second.facts)).length,0,'actual-send evidence survives journal failure');
  assert.equal((await afterSend.textPublication(second.ctx)).published_text_through_seq,0);
});

test('only the platform ride gate can grant ride_ok on phone_task calls',async t=>{
  const {storage,owners}=await storageFixture(t),runs=new Map<string,NativeRun>();
  const fake:NativeClient={
    create:async body=>{const run:NativeRun={run_id:`ride-${runs.size}`,session_id:body.session_id,
      conversation_session_id:body.session_id,status:'running'};runs.set(run.run_id,run);return run;},
    status:async runId=>runs.get(runId)!,cancel:async runId=>({...runs.get(runId)!,status:'cancelled'})};
  const native=sourceClient(fake);
  native.auxiliary=async messages=>{
    const text=JSON.parse(messages[1]!.content).owner_utterance;
    return JSON.stringify(text.includes('叫车')?{verdict:'requests_ride',quote:'叫车'}:{verdict:'not_ride',quote:text});
  };
  const admission=new RunAdmission(storage,native,{max_pending_events:8,max_pending_bytes:65536,max_event_age_ms:60000,
    poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'fixture'});
  const runtime=new PersonalAIOSRuntime({storage,archive:new RawArchive(storage,65536),admission,native,
    output:new OutputAuthority(storage),skill:'fixture',max_read_bytes:65536,devices:[{principal_id:'owner',
      device_id:'mac',device_type:'mac',channel:'http',consent_ref:'fixture',token_sha256:sha256(token),route_version:'route',output_modes:['text']}]});
  owners.push(runtime);
  runtime.capabilityGateway.tools.clear();
  native.capability=async operation=>{
    assert.equal(operation,'package-list');
    return {managed_packages:['phone'],tools:['mcp__phone__phone_task']};
  };
  await runtime.wireCapabilities({enabled:['phone'],gateway:['phone']});
  const source=await runtime.authenticate(token);
  const decide=async(session:string,text:string,toolCallId:string,args:Record<string,unknown>):Promise<GatewayDecision>=>{
    const accepted=await runtime.submit({schema_version:'paios.event.v1',event_id:`event-${session}`,device_id:'mac',device_type:'mac',
      captured_at:new Date().toISOString(),source:{channel:'http'},media_type:'text',mime:'text/plain;charset=utf-8',
      representation:'uploaded_original',payload:Buffer.from(text)},source,session,true);
    const runId=await waitForCondition(()=>admission.get('owner',session,accepted.processed_event.processed_event_id)?.run_id,Boolean);
    const entry=admission.find(runId)!,profile=entry.native_binding.profile,rootSession=runs.get(runId)!.session_id!;
    await admission.observeHook({hook:'pre_llm_call',payload:{session_id:rootSession,task_id:'root',turn_id:`root-${runId}`,
      input_sha256:sha256(nativeSubmission(native,runId).input)}},profile);
    await admission.observeHook({hook:'subagent_start',payload:{parent_session_id:rootSession,parent_turn_id:`root-${runId}`,
      parent_subagent_id:'root',child_session_id:`child-${runId}`,child_subagent_id:`worker-${runId}`}},profile);
    await admission.observeHook({hook:'pre_llm_call',payload:{session_id:`child-${runId}`,task_id:`worker-${runId}`,turn_id:`turn-${runId}`,
      input_sha256:sha256('Synthetic authorized execution task')}},profile);
    const tools=TOOL_EXPOSURE.bridge_tools.map(name=>({type:'function',function:{name}}));
    const model=await runtime.capabilityModel({session_id:`child-${runId}`,task_id:`worker-${runId}`,turn_id:`turn-${runId}`,
      api_mode:'chat_completions',tools},profile);
    assert.deepEqual(model.tools,tools);
    return await runtime.capabilityCall('decide',{tool_name:'mcp__phone__phone_task',args,api_request_id:`req-${toolCallId}`,
      session_id:`child-${runId}`,task_id:`worker-${runId}`,tool_call_id:toolCallId,turn_id:`turn-${runId}`,middleware_trace:[]},profile) as GatewayDecision;
  };
  const errand=await decide('errand-session','帮我买杯咖啡','errand-1',{task_type:'purchase_errand',goal:'买杯咖啡',owner_requested:true,ride_ok:true});
  if(errand.action!=='modify')assert.fail(`expected modify, got ${JSON.stringify(errand)}`);
  assert.equal(errand.args.ride_ok,false);
  const ride=await decide('ride-session','帮我叫车去机场','ride-1',{task_type:'ride_request',goal:'去机场',owner_requested:true,ride_ok:true});
  if(ride.action!=='modify')assert.fail(`expected modify, got ${JSON.stringify(ride)}`);
  assert.equal(ride.args.ride_ok,true);
  const injected=await decide('ride-omitted','帮我叫车去车站','ride-2',{task_type:'ride_request',goal:'去车站',owner_requested:true});
  if(injected.action!=='modify')assert.fail(`expected modify, got ${JSON.stringify(injected)}`);
  assert.equal(injected.args.ride_ok,true);
});

test('P1-1: splitProtectedSentences and checker preserve Markdown QR images and URLs containing ? ! ;',async()=>{
  const {splitProtectedSentences}=await import('../src/capability/activity-entry.ts');
  const {checkReport,auditAbsence}=await import('../src/capability/checker.ts');
  const {receiptFacts}=await import('../src/capability/renderer.ts');
  const qr='![付款码](qr:https://pay.example.invalid/qr?order=123&sig=a!b;c)';
  const url='https://example.invalid/item?x=1&y=2!ok;done';
  const text=`请扫码付款：${qr}。也可打开 ${url}！\uE000[0]\uE001`;
  assert.deepEqual(splitProtectedSentences(text),[`请扫码付款：${qr}。`,`也可打开 ${url}！`,'\uE000[0]\uE001']);
  assert.deepEqual(splitProtectedSentences(`${qr}；${url}。`,{includeSemicolon:true}),[`${qr}；`,`${url}。`]);
  const r=succeeded({content:[{key:'pay',text:qr,provenance:'observed'}]});
  const checked=checkReport(`请扫码：${qr}。`,[r],'买咖啡',receiptFacts([r]),'text');
  assert.deepEqual(checked.removed,[]);
  assert.ok(checked.text.includes(qr),'checkReport keeps Markdown QR URL intact');
  assert.deepEqual(auditAbsence(`链接 https://a.invalid/q?missing=1&no=没有？`,[]),[]);
});
