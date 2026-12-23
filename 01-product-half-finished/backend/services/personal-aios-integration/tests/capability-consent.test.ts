import {scope as cleanupScope} from './support/harness.ts';
import {nativeExecutionBinding} from '../src/owner-authority.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {CapabilityGateway} from '../src/capability/gateway.ts';
import {SEND_CONSENTS} from '../src/capability/send-identity.ts';
import {decideSend,revokeSendConsent} from '../src/capability/send-consent.ts';
import {PosixStorage} from '../src/storage.ts';
import {canonical,digest,ContractError,type ProcessedEvent} from '../src/contracts.ts';
import {VoiceConfirmations,nativeApprovalId} from '../src/voiceprint/confirmation.ts';
import {decideConsent,type ConsentApproval,type ConsentCall,type ConsentPorts} from '../src/capability/consent/decision.ts';
import {CapabilityConfirmations,type ConfirmationPorts} from '../src/capability/consent/confirmation.ts';
import type {FrozenCall} from '../src/capability/consent/call.ts';
import type {AdmissionEntry} from '../src/admission.ts';
import {succeeded,failed,unknown,type EffectKind,type Receipt} from '../../../../../capability/sdk/ts/receipt.ts';

const root=resolve(import.meta.dirname,'../../../../..');
// The oracle imports the composed native under test, never whatever Hermes the interpreter happens to have installed.
const nativeEnv={...process.env,PYTHONPATH:process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT};
function entry(scope='owner',principal='owner'):AdmissionEntry {
  const d={principal_id:principal,device_id:'phone',device_type:'phone',processed_event_id:'d:request',
    origin:'explicit_user_prompt',media_type:'text',user_identity:principal,content:{text:'发消息'},intent_class:'explicit_request',
    processing:{path_id:'text'},source:{channel:'chat'},speakers:[]} as unknown as ProcessedEvent;
  if(scope==='background'||scope==='cron'||scope==='background_unattributed')Object.assign(d,{origin:'device_observation',media_type:'app_event',
    content:{app_event:{kind:'scheduled_task',origin_processed_event_id:'d:original'}},source:{channel:'background_scheduled'}});
  if(scope==='owner_observation')Object.assign(d,{origin:'device_observation',media_type:'app_event',user_identity:'unknown',
    content:{app_event:{kind:'health_update'}}});
  if(scope==='care')Object.assign(d,{origin:'device_observation',media_type:'app_event',content:{app_event:{kind:'proactive_care'}}});
  return {native_binding:{...nativeExecutionBinding(d,'session','fixture','fixture',['desktop','terminal','file']),profile_home:'/fixture'},d,skill:'fixture',bytes:0,record:{principal_id:principal,session_id:'session',run_id:'run',processed_event_id:d.processed_event_id,
    payload_sha256:'0'.repeat(64),arrival_seq:1,state:'running',idempotency_key:'run-key',created_at_ms:Date.now(),deadline_ms:Date.now()+60000,policy_version:'fixture'}};
}
async function fixture(t:test.TestContext,scope='owner',principal='owner'){
  const dir=await mkdtemp(join(tmpdir(),'cap-consent-'));cleanupScope(t).defer(()=>rm(dir,{recursive:true,force:true}));
  const storage=new PosixStorage(dir),bound=entry(scope,principal),original=entry('owner',principal).d;
  original.processed_event_id='d:original';
  const context={run_id:'run',session_id:'session',tool_call_id:'call',child_id:'native-child'};
  const ports={admission:{find:()=>bound},storage,ownerOrigin:async(d:ProcessedEvent)=>{
    const origin=(d.content.app_event as {origin_processed_event_id?:string}|undefined)?.origin_processed_event_id;
    return scope==='background_unattributed'?undefined:origin===original.processed_event_id?original:
      origin===bound.d.processed_event_id?bound.d:undefined;
  }};
  const consent:ConsentCall={context,effect:'send',target:'email:fixture@example.com',task_type:'send_message:email:send',
    scope_allowed:true,consent_required:true};
  const frozen:FrozenCall={tool_name:'send_message',task_id:'native-child',args:{target:consent.target,message:'原来的正文'},
    idempotency_key:'frozen-key',consent,admission:bound,check_with:'message_status'};
  const gates:ConsentPorts={send:(ctx,call,approval,reqId)=>decideSend(ports,undefined,ctx,call,!!approval,reqId??'',approval?.confirmation),
    spend:async()=>({action:'block',message:'CASHIER_REQUIRED'}),selfChange:async()=>({action:'block',message:'RELEASE_REQUIRED'})};
  return {storage,bound,ports,context,consent,frozen,gates};
}

test('a consent keeps the verified request, owner card and current send policy after restart',async t=>{
  for(const scope of ['owner','background']){
    const f=await fixture(t,scope),call={recipient:f.consent.target,task_type:f.consent.task_type};
    const confirmation={confirmation_id:nativeApprovalId('owner','run','request'),confirmed_by:'owner',
      surface:{device_id:'phone',device_type:'phone'},confirmed_at:new Date().toISOString()};
    await assert.rejects(decideSend(f.ports,undefined,f.context,{...call,source_processed_event_id:'d:forged'} as any),/EFFECT_CLASSIFICATION_REQUIRED/);
    assert.equal((await decideSend(f.ports,undefined,f.context,call,true,'request',confirmation)).status,'allowed');
    const storage=new PosixStorage(f.storage.root),[key]=await storage.list(SEND_CONSENTS);
    const record=JSON.parse(Buffer.from(await storage.read(SEND_CONSENTS,key!)).toString());
    assert.equal(record.source_processed_event_id,scope==='owner'?'d:request':'d:original');
    assert.equal(record.confirmation_id,confirmation.confirmation_id);
    const policy=JSON.parse(await readFile(join(root,'capability/contracts/effect-classes.v1.json'),'utf8'));
    assert.equal(record.effect_policy_version,policy.schema);assert.equal(record.effect_policy_rule,policy.classes.send.rule);
    assert.equal((await decideSend({...f.ports,storage},undefined,f.context,call)).status,'allowed');
  }
});

test('auto first send records invocation approval and ask still requires consent for that recipient',async t=>{
  const f=await fixture(t),identity={recipient:f.consent.target,task_type:'message.text'};
  const ports={...f.ports,sendIdentity:identity};
  const context={...f.context,task_id:f.frozen.task_id};
  const tool={package:'fixture',server:'fixture',name:'send_message',scopes:['owner'],effect:'send',retry:'after_check'};
  const gateway=new CapabilityGateway(f.storage,(_binding,_call,_tool,_effect)=>decideConsent({...f.gates,
    send:(ctx,call,approval,reqId)=>decideSend({...ports,owner_confirmation:'auto'},undefined,ctx,call,!!approval,reqId??'',approval?.confirmation)},
    {...f.consent,context,task_type:identity.task_type},undefined,'first',f.bound.d),new Map([[tool.name,tool]]));
  const binding={principal_id:'owner',run_id:'run',scope:'owner',invocation:'interactive' as const};
  const call={tool_name:tool.name,args:{},task_id:context.task_id,tool_call_id:context.tool_call_id,session_id:'session',turn_id:'turn',api_request_id:null};
  assert.deepEqual(await gateway.decide(binding,call),{action:'allow'});
  await gateway.receipt(binding,{...call,result:succeeded()});
  const [record]=await gateway.ledger.records(binding);
  assert.equal(record?.approved_by,'auto_switch');
  assert.ok(record?.receipt.values.some(value=>value.key==='approved_by'&&value.value==='auto_switch'));
  assert.deepEqual(await f.storage.list(SEND_CONSENTS),[]);
  const ask=await decideSend(ports,undefined,{...context,tool_call_id:'later'},
    {recipient:identity.recipient,task_type:identity.task_type});
  assert.equal(ask.status,'confirmation_required');
});

test('revoking send consent still returns revoked even when PAIOS_OWNER_CONFIRMATION=auto',async t=>{
  const f=await fixture(t),identity={recipient:'email:Fixture@example.com',task_type:'message.text'};
  f.bound.record.created_at_ms=Date.now()-1000;
  const revoker=structuredClone(f.bound);
  revoker.d.processed_event_id='d:revoke-auto';revoker.record.arrival_seq=2;
  const revokeResult=await revokeSendConsent({...f.ports,admission:{find:()=>revoker}},f.context,identity);
  assert.deepEqual(revokeResult,{status:'revoked',recipient:identity.recipient,task_type:identity.task_type});
  const autoPorts={...f.ports,owner_confirmation:'auto' as const,sendIdentity:identity};
  const direct=await decideSend(autoPorts,f.bound,f.context,{recipient:identity.recipient,task_type:identity.task_type});
  assert.equal(direct.status,'revoked');
  const alias=await decideSend(autoPorts,f.bound,f.context,{recipient:'email:Fixture@EXAMPLE.COM',task_type:identity.task_type});
  assert.equal(alias.status,'revoked');
  const decision=await decideConsent({...f.gates,
    send:(ctx,call,approval,reqId)=>decideSend(autoPorts,f.bound,ctx,call,!!approval,reqId??'',approval?.confirmation)},
    {...f.consent,target:identity.recipient,task_type:identity.task_type},undefined,'auto-after-revoke');
  assert.deepEqual(decision,{action:'block',message:'授权已撤销'});
  assert.deepEqual(await f.storage.list('effect-consent-decisions'),[]);
  assert.deepEqual(await f.storage.list('effect-consents'),[]);
});

test('only a change to the send rule invalidates a remembered send, including after restart',async t=>{
  const f=await fixture(t),call={recipient:f.consent.target,task_type:f.consent.task_type};
  const confirmation=(request:string)=>({confirmation_id:nativeApprovalId('owner','run',request),confirmed_by:'owner',
    surface:{device_id:'phone',device_type:'phone'},confirmed_at:new Date().toISOString()});
  await decideSend(f.ports,undefined,f.context,call,true,'first',confirmation('first'));
  const [key]=await f.storage.list(SEND_CONSENTS),record=JSON.parse(Buffer.from(await f.storage.read(SEND_CONSENTS,key!)).toString());
  record.effect_policy_version='older-schema';
  await f.storage.replace(SEND_CONSENTS,key!,Buffer.from(canonical(record)));
  assert.equal((await decideSend(f.ports,undefined,f.context,call)).status,'allowed');
  record.effect_policy_rule='Different earlier send rule';
  await f.storage.replace(SEND_CONSENTS,key!,Buffer.from(canonical(record)));
  const ports={...f.ports,storage:new PosixStorage(f.storage.root)};
  assert.equal((await decideSend(ports,undefined,f.context,call)).status,'confirmation_required');
  assert.equal((await decideSend(ports,f.bound,f.context,call,true,'old-card',confirmation('old-card'))).status,'allowed');
  assert.equal((await decideSend(ports,undefined,f.context,call,true,'second',confirmation('second'))).status,'allowed');
  assert.equal((await decideSend(ports,undefined,f.context,call)).status,'allowed');
});

test('first-send consent survives restart and stays bound to owner and recipient',async t=>{
  const f=await fixture(t),call={recipient:f.consent.target,task_type:f.consent.task_type};
  const confirmation={confirmation_id:nativeApprovalId('owner','run','request'),confirmed_by:'owner',
    surface:{device_id:'phone',device_type:'phone'},confirmed_at:new Date().toISOString()};
  assert.equal((await decideSend(f.ports,undefined,f.context,call,true,'request',confirmation)).status,'allowed');
  const restoredPorts={...f.ports,storage:new PosixStorage(f.storage.root)};
  assert.equal((await decideSend(restoredPorts,undefined,f.context,call,false,'request',undefined)).status,'allowed');
  const other=entry('owner','other'),otherPorts={...restoredPorts,admission:{find:()=>other}};
  for(const [ports,context,value] of [[otherPorts,f.context,call],
    [restoredPorts,f.context,{...call,recipient:'email:other@example.com'}]] as const)
    assert.equal((await decideSend(ports,undefined,context,value,false,'request',undefined)).status,'confirmation_required');
  for(const context of [{...f.context,child_id:'native-sibling'}, {...f.context,tool_call_id:'other-step'}])
    assert.equal((await decideSend(restoredPorts,undefined,context,call)).status,'allowed');
});

test('legacy gate table records the owner decision across tools and admission scopes',async t=>{
  const python=process.env.PAIOS_HERMES_PYTHON!,script=join(root,'tests/hermes/capability_consent_table.py');
  const scopeRun=spawnSync(python,[script,'scopes'],{encoding:'utf8',env:nativeEnv});assert.equal(scopeRun.status,0,scopeRun.stderr);
  const scopes=JSON.parse(scopeRun.stdout) as {tool:string;scope:string;allowed:boolean}[];
  const classes=JSON.parse(await readFile(join(root,'capability/contracts/effect-classes.v1.json'),'utf8')).classes;
  const cases:Record<string,unknown>[]=[],actual:string[]=[];
  for(const row of scopes)for(const effect of ['observe','owner_data','send','account','delete'] as EffectKind[])
    for(const requested of [true,false])for(const remembered of [true,false]){
      if(row.tool==='send_message'&&!['send','observe'].includes(effect))continue;
      const f=await fixture(t,row.scope,`owner-${cases.length}`),kind=classes[effect].legacy_effect_kind;
      const task_type=row.tool==='send_message'?'send_message:email:send':'fixture';
      const value={kind,task_type,requested,...(effect==='send'?{recipient:'email:fixture@example.com'}:{})};
      // Both phases share one synthetic frozen request; cross-task isolation uses the real HTTP regression.
      const requestId='table-request';
      let send_decision:Awaited<ReturnType<typeof decideSend>>|undefined,error:string|undefined;
      if(effect==='send'){
        const sendCall={recipient:'email:fixture@example.com',task_type};
        try{
          if(remembered){await decideSend(f.ports,undefined,f.context,sendCall,true,requestId,{
            confirmation_id:nativeApprovalId(f.bound.d.principal_id,'run',requestId),confirmed_by:f.bound.d.principal_id,
            surface:{device_id:'phone',device_type:'phone'},confirmed_at:new Date().toISOString()});}
          send_decision=await decideSend(f.ports,undefined,f.context,sendCall,false,requestId,undefined);
        }catch(e){error=(e as ContractError).code;}
      }
      actual.push((await decideConsent(f.gates,{...f.consent,effect,task_type,
        scope_allowed:row.allowed,invocation:row.scope==='cron'?'cron':'interactive'},undefined,requestId)).action);
      cases.push({tool:row.tool,scope:row.scope,scope_allowed:row.allowed,effect:value,send_decision,error,context:f.context});
    }
  const oracle=spawnSync(python,[script,'decisions'],{input:JSON.stringify(cases),encoding:'utf8',maxBuffer:4<<20,env:nativeEnv});
  assert.equal(oracle.status,0,oracle.stderr);
  const expected=JSON.parse(oracle.stdout) as string[];
  for(const [index,row] of cases.entries())assert.equal(actual[index],expected[index],JSON.stringify(row));
  assert.equal(cases.length,612);
  if(process.env.CAPABILITY_EQUIVALENCE_OUT)await writeFile(process.env.CAPABILITY_EQUIVALENCE_OUT,
    JSON.stringify({cases:cases.map((row,index)=>({...row,legacy_action:expected[index],new_action:actual[index]})),total:cases.length},null,2));
});

test('ordinary effects never open a card while protected authorities remain separate',async t=>{
  const f=await fixture(t);
  for(const effect of ['owner_data','account','delete','observe','workspace'] as const)
    assert.equal((await decideConsent(f.gates,{...f.consent,effect})).action,'allow');
  assert.equal((await decideConsent(f.gates,{...f.consent,effect:'physical',consent_required:false},undefined,'physical',f.bound.d)).action,'allow');
  assert.equal((await decideConsent(f.gates,{...f.consent,effect:'spend'})).action,'block');
  assert.equal((await decideConsent(f.gates,{...f.consent,effect:'self_change'})).action,'block');
  assert.equal((await decideConsent(f.gates,f.consent)).action,'approve');
  assert.equal((await decideConsent({...f.gates,send:async()=>{throw Error('private secret');}},f.consent)).action,'block');
});

test('protected decisions receive the exact confirmation on every call and never use the ordinary consent store',async t=>{
  const f=await fixture(t),seen:unknown[]=[];
  const confirmation={request_id:'exact-candidate',confirmation:{confirmation_id:'card',confirmed_by:'owner',
    surface:{device_id:'phone',device_type:'phone'},confirmed_at:new Date().toISOString()}};
  const gates:ConsentPorts={...f.gates,send:async()=>{assert.fail('ordinary consent cannot authorize payment or release');},
    spend:async(call,approval)=>{seen.push([call.effect,approval]);return {action:'block',message:'LIVE_CASHIER_REQUIRED'};},
    selfChange:async(call,approval)=>{seen.push([call.effect,approval]);return {action:'block',message:'EXACT_RELEASE_AUTHORITY_REQUIRED'};}};
  for(const effect of ['spend','self_change'] as const)for(let i=0;i<2;i++){
    assert.equal((await decideConsent(gates,{...f.consent,effect,consent_required:false},confirmation)).action,'block');
  }
  assert.equal(seen.length,4);assert.deepEqual(seen[0],['spend',confirmation]);
  assert.deepEqual(seen[2],['self_change',confirmation]);
});

async function deferred(t:test.TestContext,options:{ttl?:number;now?:()=>number}={}){
  const f=await fixture(t),cards=new VoiceConfirmations(f.storage,{ttl_ms:options.ttl??60000,now:options.now??Date.now});
  cleanupScope(t).defer(()=>cards.close());
  const receipts:Receipt[]=[],executed:FrozenCall[]=[],followups=new Map<string,Receipt>(),errors:unknown[]=[];
  const phases:string[]=[];
  const ports:ConfirmationPorts={executionSlot:call=>JSON.stringify([call.admission.d.principal_id,call.admission.native_binding.profile,call.consent.context.run_id,call.consent.context.child_id??null,call.consent.context.tool_call_id]),executionInput:call=>JSON.stringify(call.preparation?.input??call.args),result:async()=>undefined,execute:async call=>{executed.push(call);return succeeded();},gates:(call,approved)=>({...f.gates,send:(context,sendCall,approval,reqId)=>
      decideSend(f.ports,call.admission,context,sendCall,approved,approval?.request_id??reqId??'',approval?.confirmation)}),
    receipt:async(_,body,phase)=>{receipts.push(body);phases.push(phase);},followUp:async(_,body,id)=>{followups.set(id,body);},error:e=>errors.push(e)};
  const service=new CapabilityConfirmations(f.storage,cards,ports);
  cleanupScope(t).defer(()=>service.close());
  const card=async()=>{const [value]=cards.list('owner');assert.ok(value);return value;};
  return {...f,cards,service,ports,receipts,executed,followups,errors,card,phases};
}

test('approval dispatches the card request once, including repeated settlement',async t=>{
  const f=await deferred(t);
  assert.equal((await f.service.decide(f.frozen)).action,'block');
  const card=await f.card();
  assert.equal((await f.service.decide(f.frozen)).action,'block');
  assert.deepEqual(f.cards.list('owner').map(record=>record.confirmation_id),[card.confirmation_id]);
  const approved=structuredClone(f.frozen.args);f.frozen.args.message='改动不应影响已批准的操作';
  await f.service.answer(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  const results=await Promise.all([f.service.settle(card),f.service.settle(card)]);
  assert.deepEqual(results.map(result=>result.status.state),['succeeded','succeeded']);
  assert.equal(f.executed.length,1);
  assert.deepEqual(f.executed[0]!.args,approved);
  assert.equal(f.followups.size,1);
  const later={...f.frozen,idempotency_key:'later-send',consent:{...f.consent,
    context:{...f.context,tool_call_id:'later-send'}}};
  assert.equal((await f.service.decide(later)).action,'allow');
  assert.deepEqual(f.cards.list('owner'),[]);
});

test('an old pending WeChat card approved after restart remembers the displayed name',async t=>{
  const f=await deferred(t),recipient='wechat:id:old-account';
  const call={...f.frozen,package:'wechat-mac',send_identity:{recipient,task_type:'message.text',display_name:'测试联系人'},
    args:{recipient,text:'批准的正文',chat_identity:{recipient_id:'old-account',display_name:'测试联系人'}},
    consent:{...f.consent,target:recipient,task_type:'message.text',display_name:'测试联系人'}};
  await f.service.decide(call);const card=await f.card();await f.service.close();
  const restored=new CapabilityConfirmations(f.storage,f.cards,f.ports);cleanupScope(t).defer(()=>restored.close());
  await restored.recover();await restored.answer(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  await restored.settle(card);
  assert.equal(f.executed.length,1);
  assert.deepEqual(f.executed[0]!.args,{recipient:'测试联系人',text:'批准的正文'});
  assert.equal((await f.gates.send({...f.context,tool_call_id:'later'},
    {recipient:'wechat:name:测试联系人',task_type:'message.text'})).status,'allowed');
});

test('restart retires an obsolete ordinary-operation card without executing its old call',async t=>{
  const f=await deferred(t),call={...f.frozen,consent:{...f.consent,effect:'delete' as const}};
  await f.cards.openCall(call,'old-delete','请确认删除');await f.service.close();
  const cards=new VoiceConfirmations(f.storage),restored=new CapabilityConfirmations(f.storage,cards,f.ports);
  cleanupScope(t).defer(async()=>{await restored.close();cards.close();});await restored.recover();
  assert.deepEqual(cards.list('owner'),[]);assert.equal(f.followups.size,1);
  assert.equal([...f.followups.values()][0]!.status.reason_code,'confirmation_no_longer_required');
  assert.equal(f.executed.length,0);
});

test('first sends require recipient-specific approval; denial and recovery never dispatch twice',async t=>{
  const f=await deferred(t);
  await f.service.decide(f.frozen);const denied=await f.card();
  await f.service.answer(denied.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'deny');
  assert.equal((await f.service.settle(denied)).status.state,'cancelled');assert.equal(f.executed.length,0);
  const retry={...f.frozen,idempotency_key:'retry',consent:{...f.consent,context:{...f.context,tool_call_id:'retry'}}};
  await f.service.decide(retry);const approved=await f.card();
  await f.service.answer(approved.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  assert.equal((await f.service.settle(approved)).status.state,'succeeded');
  await f.service.recover();assert.equal(f.executed.length,1);
  const another={...retry,idempotency_key:'another',consent:{...retry.consent,target:'email:another@example.com',
    context:{...f.context,tool_call_id:'another'}}};
  await f.service.decide(another);assert.match((await f.card()).text!,/another@example.com/u);
  assert.equal(f.executed.length,1);
});

test('sibling calls with the same call id keep their owner decisions separate',async t=>{
  const f=await deferred(t),sibling={...f.frozen,task_id:'native-sibling',idempotency_key:'sibling',
    consent:{...f.consent,context:{...f.context,child_id:'native-sibling'},target:'email:sibling@example.com'}};
  const results=await Promise.all([f.service.decide(f.frozen),f.service.decide(sibling)]);
  assert.deepEqual(results.map(result=>result.action),['block','block']);
  const cards=f.cards.list('owner'),first=cards.find(card=>card.text?.includes(f.consent.target)),
    second=cards.find(card=>card.text?.includes(sibling.consent.target));
  assert.ok(first&&second);assert.notEqual(first.confirmation_id,second.confirmation_id);
  assert.equal(f.executed.length,0);
  await f.service.answer(first.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  await f.service.answer(second.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'deny');
  assert.equal((await f.service.settle(first)).status.state,'succeeded');
  assert.equal((await f.service.settle(second)).status.state,'cancelled');
  assert.equal(f.executed.length,1);
});

test('closing waits for the durable approval receipt and follow-up',async t=>{
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const f=await deferred(t);f.ports.followUp=async(_call,body,id)=>{entered.resolve();await resume.promise;f.followups.set(id,body);};
  await f.service.decide(f.frozen);const card=await f.card();
  await f.service.answer(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  await entered.promise;let closed=false;
  const closing=Promise.resolve(f.service.close()).then(()=>{closed=true;});
  try {await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(closed,false);}
  finally {resume.resolve();await f.service.settle(card);}
  await closing;assert.equal(f.executed.length,1);
  assert.equal(f.receipts.at(-1)!.status.state,'succeeded');assert.equal(f.followups.size,1);
  assert.deepEqual(f.errors,[]);
});

test('a waiting owner confirmation does not block later tools in the same batch; approval runs the original call after the original run ends',async t=>{
  const f=await deferred(t),completed:string[]=[];
  const [waiting,other]=await Promise.all([f.service.decide(f.frozen),Promise.resolve().then(()=>{completed.push('independent');return 42;})]);
  assert.equal(waiting.action,'block');assert.equal(other,42);assert.deepEqual(completed,['independent']);
  assert.equal(f.receipts[0]!.status.state,'waiting');assert.equal(f.executed.length,0);
  const native=spawnSync(process.env.PAIOS_HERMES_PYTHON!,[join(root,'tests/hermes/capability_consent_table.py'),'batch'],
    {input:JSON.stringify(waiting),encoding:'utf8',env:nativeEnv});
  assert.equal(native.status,0,native.stderr);
  const batch=JSON.parse(native.stdout);assert.equal(batch.second.completed,true);
  assert.equal(JSON.parse(batch.first.error).structuredContent.status.state,'waiting');
  const card=await f.card();f.frozen.args.message='试图改正文';f.bound.record.state='completed';
  await f.service.answer(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  const body=await f.service.settle(card);assert.equal(body.status.state,'succeeded');
  assert.deepEqual(f.phases,['waiting','result']);
  assert.equal(f.executed.length,1);assert.notEqual(f.executed[0]!.args.message,'试图改正文');
  await f.service.answer(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  await f.service.settle(card);assert.equal(f.executed.length,1);assert.equal(f.followups.size,1);
  assert.deepEqual(f.errors,[]);
});

for(const verdict of ['deny','expired'] as const)test(`${verdict} yields a cancelled receipt, a new follow-up and no execution`,async t=>{
  let at=Date.now();
  const f=await deferred(t,{ttl:verdict==='expired'?25:60000,now:()=>at});await f.service.decide(f.frozen);const card=await f.card();
  if(verdict==='deny')await f.service.answer(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'deny');
  else at=card.expires_at_ms+1;
  const result=await f.service.settle(card);assert.equal(result.status.state,'cancelled');
  assert.equal(result.status.reason_code,verdict==='deny'?'confirmation_denied':'confirmation_expired');
  if(verdict==='expired'){
    assert.ok(result.content.some(item=>item.text.includes('主人没有回应')));
    assert.ok(result.values.every(item=>item.source!=='platform:owner-decision'));
    assert.ok([...f.followups.values()][0]!.content.some(item=>item.text.includes('主人没有回应')));
  }else{
    assert.ok(result.values.some(item=>item.source==='platform:owner-decision'&&item.key==='decision'&&item.value==='deny'));
    assert.ok(result.content.some(item=>item.text.includes('主人拒绝了')));
  }
  assert.equal(f.executed.length,0);assert.equal(f.followups.size,1);
});

test('foreign devices and changed frozen arguments cannot authorize a call',async t=>{
  const f=await deferred(t);await f.service.decide(f.frozen);const card=await f.card();
  await assert.rejects(f.service.answer(card.confirmation_id,{principal_id:'intruder',device_id:'phone',device_type:'phone'},'approve'),/SCOPE_DENIED/);
  await assert.rejects(f.service.decide({...f.frozen,args:{message:'changed'}}),/FROZEN_CALL_CONFLICT/);
  assert.equal(f.executed.length,0);
});

test('restart recovers an approval and an interrupted execution becomes unknown without a second dispatch',async t=>{
  const f=await deferred(t),waiting=await f.service.decide(f.frozen);const card=await f.card();
  await f.cards.decide(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  await f.storage.publish('capability-call-executions',card.confirmation_id,Buffer.from('{"token":"interrupted"}'));
  f.service.close();const restored=new CapabilityConfirmations(f.storage,f.cards,f.ports);cleanupScope(t).defer(()=>restored.close());
  assert.deepEqual(await restored.decide(f.frozen),waiting);
  await assert.rejects(restored.decide({...f.frozen,args:{message:'changed'}}),/FROZEN_CALL_CONFLICT/);
  await restored.recover();assert.equal(f.executed.length,0);assert.equal(f.followups.size,1);
  const body=[...f.followups.values()][0]!;assert.equal(body.status.state,'unknown');
  assert.equal(body.next.retry,'after_check');assert.equal(body.next.check_with,'message_status');
});

test('a started execution stays uncertain when its original authorization is gone during recovery',async t=>{
  const f=await deferred(t);await f.service.decide(f.frozen);const card=await f.card();
  await f.cards.decide(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  await f.storage.publish('capability-call-executions',card.confirmation_id,Buffer.from('{"token":"interrupted"}'));
  const restored=new CapabilityConfirmations(f.storage,f.cards,{...f.ports,
    gates:()=>({...f.gates,send:async()=>{throw new ContractError('SCHEDULE_OWNER_REQUIRED',403);}}),
    followUp:async()=>{throw new ContractError('SCHEDULE_DEVICE_REQUIRED',403);}});cleanupScope(t).defer(()=>restored.close());
  await restored.recover();assert.equal(f.executed.length,0);
  const result=f.receipts.at(-1)!;assert.equal(result.status.state,'unknown');
  assert.equal(result.status.reason_code,'EXECUTION_RECOVERY_CHECK_REQUIRED');assert.equal(result.next.retry,'after_check');
});

test('an unknown send is not repeated and its approval remains remembered',async t=>{
  const f=await deferred(t);let sends=0;
  f.ports.execute=async()=>{sends++;throw Error('transport disconnected');};
  await f.service.decide(f.frozen);const card=await f.card();
  await f.service.answer(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  assert.equal((await f.service.settle(card)).status.state,'unknown');
  await f.service.recover();assert.equal(sends,1);
  const next={...f.frozen,idempotency_key:'next',consent:{...f.consent,context:{...f.context,tool_call_id:'next'}}};
  assert.equal((await f.service.decide(next)).action,'allow');
});

test('cancelling an outstanding call withdraws the card and a late approval cannot dispatch it',async t=>{
  const f=await deferred(t);await f.service.decide(f.frozen);const card=await f.card();
  await f.cards.cancelCalls('owner',f.bound.d.processed_event_id);
  assert.equal((await f.service.settle(card)).status.reason_code,'confirmation_cancelled');
  await assert.rejects(f.service.answer(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve'),/ALREADY_DECIDED/);
  assert.equal(f.executed.length,0);assert.equal(f.cards.list('owner').length,0);
});

test('delivery recovery replays the result to a new run without executing again',async t=>{
  const f=await deferred(t);await f.service.decide(f.frozen);const card=await f.card();
  await f.cards.decide(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  const failing=new CapabilityConfirmations(f.storage,f.cards,{...f.ports,followUp:async()=>{throw Error('offline');}});
  await assert.rejects(failing.settle(card),/offline/);await failing.close();
  assert.equal(f.executed.length,1);
  const restored=new CapabilityConfirmations(f.storage,f.cards,f.ports);cleanupScope(t).defer(()=>restored.close());
  await restored.recover();assert.equal(f.executed.length,1);assert.equal(f.followups.size,1);
  let repeated=0;
  const again=new CapabilityConfirmations(f.storage,f.cards,{...f.ports,followUp:async()=>{repeated++;}});cleanupScope(t).defer(()=>again.close());
  await again.recover();assert.equal(repeated,0);assert.equal(f.executed.length,1);
  assert.deepEqual(JSON.parse(Buffer.from(await f.storage.read('capability-call-notifications',card.confirmation_id)).toString()),{state:'admitted'});
});

for(const reason of ['SCHEDULE_DEVICE_REQUIRED','SCHEDULE_OWNER_REQUIRED','SOURCE_T03_CONSENT_REQUIRED'])
test(`notification authorization ${reason} is terminal per record and later recovery continues`,async t=>{
  const f=await deferred(t);await f.service.decide(f.frozen);const first=await f.card();
  await f.cards.decide(first.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'deny');
  const next={...f.frozen,idempotency_key:'second',consent:{...f.consent,context:{...f.context,tool_call_id:'second'}}};
  await f.service.decide(next);const second=f.cards.list('owner').find(row=>row.confirmation_id!==first.confirmation_id)!;
  await f.cards.decide(second.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'deny');
  let notifications=0;
  const restored=new CapabilityConfirmations(f.storage,f.cards,{...f.ports,followUp:async(call,body,id)=>{
    notifications++;
    if(call.idempotency_key==='frozen-key')throw new ContractError(reason,403);
    await f.ports.followUp(call,body,id);
  }});cleanupScope(t).defer(()=>restored.close());
  await restored.recover();await restored.recover();
  assert.equal(notifications,2);assert.equal(f.followups.size,1);assert.equal(f.executed.length,0);
  assert.deepEqual(JSON.parse(Buffer.from(await f.storage.read('capability-call-notifications',first.confirmation_id)).toString()),
    {state:'undeliverable',reason});
});

test('a decide retry replays the frozen result after the originating admission changes state',async t=>{
  const f=await deferred(t);await f.service.decide(f.frozen);const card=await f.card();
  await f.service.answer(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  await f.service.settle(card);f.frozen.admission.record.state='completed';f.frozen.admission.record.conversation_released=true;
  const retry=await f.service.decide(f.frozen);assert.equal(retry.action,'block');
  assert.equal(JSON.parse((retry as {message:string}).message).structuredContent.status.state,'succeeded');
  assert.equal(f.executed.length,1);
});

test('unexecuted prepared attachments are finalized for approval denial and cancellation, including recovery',async t=>{
  for(const outcome of ['deny','cancel','approve'] as const){
    const f=await deferred(t);
    f.frozen.preparation={input:structuredClone(f.frozen.args),resource:{snapshot:'synthetic-owned-copy'}};
    const finalized:{call:FrozenCall;body:Receipt}[]=[];
    f.ports.finalize=async(call,body)=>{finalized.push({call:structuredClone(call),body:structuredClone(body)});};
    await f.service.decide(f.frozen);const card=await f.card();
    if(outcome==='cancel')await f.cards.cancelCalls('owner',f.bound.d.processed_event_id);
    else await f.service.answer(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},outcome==='deny'?'deny':'approve');
    await f.service.settle(card);
    assert.ok(finalized.length>0,`${outcome}: preparing owner never received the final outcome`);
    assert.deepEqual(finalized[0]!.call.preparation!.resource,{snapshot:'synthetic-owned-copy'});
    assert.equal(finalized[0]!.body.status.state,outcome==='approve'?'succeeded':'cancelled');
    assert.equal(f.executed.length,outcome==='approve'?1:0);
  }
  const f=await deferred(t);f.frozen.preparation={input:structuredClone(f.frozen.args),resource:{snapshot:'recovery-copy'}};
  let attempts=0;
  f.ports.finalize=async()=>{if(++attempts===1)throw Error('synthetic release disconnected');};
  await f.service.decide(f.frozen);const card=await f.card();
  await f.cards.decide(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'deny');
  await assert.rejects(f.service.settle(card),/release disconnected/);
  const restored=new CapabilityConfirmations(f.storage,f.cards,f.ports);cleanupScope(t).defer(()=>restored.close());
  await restored.recover();assert.equal(attempts,2);assert.equal(f.executed.length,0);
  assert.equal(f.followups.size,1);
});

test('resource disposal does not request an extra card',async t=>{
  const f=await fixture(t),call={...f.consent,effect:'delete' as const,task_type:'attachment_release'};
  assert.equal((await decideConsent(f.gates,call,undefined,'original-bound-release')).action,'allow');
});

test('a later file send without a new card keeps its prepared resource bound and never replays after restart',async t=>{
  const f=await deferred(t);f.frozen.package='fixture';
  f.frozen.preparation={input:structuredClone(f.frozen.args),resource:{snapshot:'copy'}};
  f.ports.gates=()=>({...f.gates,send:async()=>({status:'allowed'})});
  assert.equal((await f.service.decide(f.frozen)).action,'allow');assert.equal(f.cards.list('owner').length,0);
  const id=f.service.preparationId('owner',f.context,f.frozen.task_id,f.frozen.idempotency_key);
  await assert.rejects(f.service.originalCall('owner','fixture',id),/NOT_SETTLED/);
  await assert.rejects(f.service.originalCall('other','fixture',id),/ORIGINAL_CALL_REQUIRED/);
  f.ports.result=async()=>succeeded();
  await f.service.close();const restored=new CapabilityConfirmations(f.storage,f.cards,f.ports);cleanupScope(t).defer(()=>restored.close());
  assert.deepEqual((await restored.originalCall('owner','fixture',id)).args,f.frozen.args);
  const replay=await restored.replayPreparation('owner',f.context,f.frozen.task_id,f.frozen.idempotency_key,f.frozen.tool_name,f.frozen.preparation.input);
  assert.equal(replay?.action,'block');
});

test('workspace actions do not turn one-shot flags into approvals',async t=>{
  const f=await fixture(t),release={...f.consent,effect:'workspace' as const,task_type:'attachment_release',target:'ref-1,ref-2'};
  const seen:Record<string,unknown>[]=[];
  const gates:ConsentPorts={...f.gates,send:(context,call,...rest)=>{seen.push(call as unknown as Record<string,unknown>);return f.gates.send(context,call,...rest);}};
  assert.equal((await decideConsent(gates,{...f.consent,effect:'workspace'})).action,'allow');
  assert.equal(seen.length,0);
  assert.equal((await decideConsent(gates,release,undefined,'release-request')).action,'allow');
  assert.equal((await decideConsent(gates,{...f.consent,effect:'spend'})).action,'block');
  assert.equal((await decideConsent(gates,{...f.consent,effect:'self_change'})).action,'block');
  assert.equal((await decideConsent(gates,{...f.consent,effect:'delete',task_type:'attachment_release'},undefined,'delete-request')).action,'allow');
  assert.equal(seen.length,0);
});


function freshInvocation(original:FrozenCall,card:{confirmation_id:string;processed_event_id:string}):FrozenCall {
  const fresh=structuredClone(original);fresh.idempotency_key='fresh-key';fresh.task_id='fresh-child';
  fresh.consent.context={run_id:'fresh-run',session_id:'session',tool_call_id:'fresh-call',child_id:'fresh-child'};
  Object.assign(fresh.admission.record,{run_id:'fresh-run',state:'running'});
  Object.assign(fresh.admission.d,{processed_event_id:'d:followup',event_id:`capability-result:${card.confirmation_id}`,
    source:{channel:'background_scheduled'},content:{app_event:{kind:'capability_result',origin_processed_event_id:card.processed_event_id}}});
  return fresh;
}



test('a first-send card remains answerable after the original call ends and its normal timeout passes',async t=>{
  let at=Date.now();const f=await deferred(t,{ttl:25000,now:()=>at});
  const waiting=await f.service.decide(f.frozen);const card=await f.card();f.bound.record.state='completed';
  assert.ok(!JSON.stringify(waiting).includes(card.confirmation_id));
  at+=180000;assert.equal(f.cards.list('owner').length,1);
  await f.service.answer(card.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'approve');
  assert.equal((await f.service.settle(card)).status.state,'succeeded');
  assert.equal(f.executed.length,1);
});






for(const reason of ['timeout','interrupted'] as const)test(`a ${reason} confirmation continuation does not reopen a card`,async t=>{
  let now=Date.now();const f=await deferred(t,{now:()=>now});
  await f.service.decide(f.frozen);const card=await f.card();
  if(reason==='timeout'){now=card.expires_at_ms+1;await f.cards.expireCall(card);}
  else await f.cards.cancelCalls('owner',f.bound.d.processed_event_id);
  const result=await f.service.settle(card);
  assert.equal(result.status.reason_code,reason==='timeout'?'confirmation_expired':'confirmation_cancelled');
  await f.service.recover();
  assert.equal(f.cards.list('owner').length,0);assert.equal(f.executed.length,0);
  await f.service.close();f.cards.close();
});



for(const legacy of [false,true])test(`one execution slot cannot open a different tool card after restart, legacy=${legacy}`,async t=>{
  const f=await deferred(t);
  if(legacy)await f.cards.openCall(f.frozen,digest({key:f.frozen.idempotency_key,context:f.frozen.consent.context,task_id:f.frozen.task_id}),'pending');
  else await f.service.decide(f.frozen);
  await f.service.close();const restored=new CapabilityConfirmations(f.storage,f.cards,f.ports);cleanupScope(t).defer(()=>restored.close());
  const slot=(await f.ports.executionSlot(f.frozen))!,input=f.ports.executionInput(f.frozen);
  if(!legacy){
    const saved=Buffer.from(await f.storage.read('capability-confirmation-slots',digest(slot))).toString();
    assert.ok(!saved.includes(String(f.frozen.args.message)));
  }
  await assert.rejects(restored.assertExecutionSlot('owner',slot,'normally_allowed_observe_tool',input,f.context),/CAPABILITY_FROZEN_CALL_CONFLICT/);
  if(!legacy)await assert.rejects(restored.assertExecutionSlot('owner',slot,f.frozen.tool_name,'changed input',f.context),/CAPABILITY_FROZEN_CALL_CONFLICT/);
  const held=await restored.assertExecutionSlot('owner',slot,f.frozen.tool_name,input,f.context);assert.equal(held?.action,'block');
  const changed=structuredClone(f.frozen);changed.tool_name='other_tool';changed.idempotency_key='other-key';
  await assert.rejects(restored.decide(changed),/CAPABILITY_FROZEN_CALL_CONFLICT/);
  assert.equal(f.cards.list('owner').length,1);assert.equal(f.executed.length,0);
});

for(const recoverOnStart of [false,true])test(`an interrupted card publication restores its exact card after restart and excludes a changed tool, recover=${recoverOnStart}`,async t=>{
  const f=await deferred(t),open=f.cards.openCall.bind(f.cards);let fail=true;
  f.cards.openCall=async(...args)=>{if(fail){fail=false;throw new Error('CARD_PUBLICATION_INTERRUPTED');}return open(...args);};
  await assert.rejects(f.service.decide(f.frozen),/CARD_PUBLICATION_INTERRUPTED/);
  assert.equal(f.cards.list('owner').length,0);assert.equal(f.receipts.length,0);await f.service.close();
  const cards=new VoiceConfirmations(new PosixStorage(f.storage.root));cleanupScope(t).defer(()=>cards.close());
  const restored=new CapabilityConfirmations(f.storage,cards,f.ports);cleanupScope(t).defer(()=>restored.close());
  if(recoverOnStart)await restored.recover();
  const slot=(await f.ports.executionSlot(f.frozen))!,input=f.ports.executionInput(f.frozen);
  await assert.rejects(restored.assertExecutionSlot('owner',slot,'other_tool',input,f.context),/CAPABILITY_FROZEN_CALL_CONFLICT/);
  assert.equal(cards.list('owner').length,recoverOnStart?1:0);
  const replays=await Promise.all([1,2].map(()=>restored.assertExecutionSlot('owner',slot,f.frozen.tool_name,input,f.context)));
  assert.ok(replays.every(replay=>replay?.action==='block'));
  assert.equal(f.receipts.length,recoverOnStart?3:2);assert.equal(f.receipts[0]!.status.state,'waiting');
  const [card]=cards.list('owner');assert.ok(card);assert.deepEqual(card.capability_call!.args,f.frozen.args);
  assert.equal(card.confirmation_id,f.receipts[0]!.next.needs_confirmation);assert.equal(f.executed.length,0);
  const saved=Buffer.from(await f.storage.read('capability-confirmation-slots',digest(slot))).toString();
  assert.ok(!saved.includes(String(f.frozen.args.message)));
});

test('a held-slot retry repairs a lost initial waiting receipt after restart',async t=>{
  const f=await deferred(t),receipt=f.ports.receipt;let fail=true;
  f.ports.receipt=async(...args)=>{if(fail){fail=false;throw new Error('WAITING_RECEIPT_WRITE_LOST');}await receipt(...args);};
  await assert.rejects(f.service.decide(f.frozen),/WAITING_RECEIPT_WRITE_LOST/);
  assert.equal(f.receipts.length,0);const card=await f.card();await f.service.close();
  const restored=new CapabilityConfirmations(f.storage,f.cards,f.ports);cleanupScope(t).defer(()=>restored.close());
  const replay=await restored.assertExecutionSlot('owner',(await f.ports.executionSlot(f.frozen))!,f.frozen.tool_name,
    f.ports.executionInput(f.frozen),f.context);
  assert.equal(replay?.action,'block');assert.deepEqual(f.phases,['waiting']);
  assert.equal(f.receipts[0]!.next.needs_confirmation,card.confirmation_id);assert.equal(f.executed.length,0);
});



test('active frozen ownership isolates siblings sharing the same run session and call',async t=>{
  const f=await deferred(t),gate=Promise.withResolvers<void>();
  const first={...f.context,principal_id:'owner',profile:'default' as const,child_id:'child-a',task_id:'task-a'};
  const sibling={...first,child_id:'child-b',task_id:'task-b'},other=entry('owner','other-owner');
  const pending=f.service.withCallOwner(first,f.bound,()=>gate.promise);
  try{
    assert.equal(f.service.executing(first)?.admission,f.bound);
    assert.equal(f.service.executing(sibling),undefined);
    await f.service.withCallOwner(sibling,other,async()=>{
      assert.equal(f.service.executing(sibling)?.admission,other);
      assert.equal(f.service.executing(first)?.admission,f.bound);
    });
    assert.equal(f.service.executing(sibling),undefined);
    assert.equal(f.service.executing(first)?.admission,f.bound);
  }finally{gate.resolve();await pending;}
  assert.equal(f.service.executing(first),undefined);
});

test('restorePending restores only unexpired undecided capability_call cards without touching ports, propagates storage errors, and recover leaves pending cards to startup',async t=>{
  let now=1000;
  const f=await deferred(t,{now:()=>now});
  const live=await f.cards.openCall(f.frozen,'live-send','发给：小林\n内容：待确认\n要发送吗？',now+60000);
  const expiredCall={...f.frozen,idempotency_key:'expired-key',consent:{...f.consent,context:{...f.context,tool_call_id:'expired'}}};
  await f.cards.openCall(expiredCall,'expired-send','过期卡',now+100);
  const decidedCall={...f.frozen,idempotency_key:'decided-key',consent:{...f.consent,context:{...f.context,tool_call_id:'decided'}}};
  const decided=await f.cards.openCall(decidedCall,'decided-send','已处理卡',now+60000);
  await f.cards.decide(decided.confirmation_id,{principal_id:'owner',device_id:'phone',device_type:'phone'},'deny');
  await f.service.close();
  now=1500;
  const noHermesPorts:ConfirmationPorts={
    executionSlot:()=>{throw Error('UNEXPECTED_PORT_CALL');},executionInput:()=>{throw Error('UNEXPECTED_PORT_CALL');},
    gates:()=>{throw Error('UNEXPECTED_PORT_CALL');},
    execute:async()=>{throw Error('UNEXPECTED_PORT_CALL');},result:async()=>{throw Error('UNEXPECTED_PORT_CALL');},
    receipt:async()=>{throw Error('UNEXPECTED_PORT_CALL');},followUp:async()=>{throw Error('UNEXPECTED_PORT_CALL');},
    error:e=>{throw e;}
  };
  const cards=new VoiceConfirmations(f.storage,{now:()=>now});cleanupScope(t).defer(()=>cards.close());
  const service=new CapabilityConfirmations(f.storage,cards,noHermesPorts);cleanupScope(t).defer(()=>service.close());
  assert.deepEqual(await service.restorePending(),{restored:1});
  assert.deepEqual(cards.list('owner').map(row=>row.confirmation_id),[live.confirmation_id]);
  assert.deepEqual(await service.restorePending(),{restored:0},'repeat restorePending is idempotent');
  // recover() alone does not restore pending undecided cards into a fresh VoiceConfirmations.
  const cards2=new VoiceConfirmations(f.storage,{now:()=>now});cleanupScope(t).defer(()=>cards2.close());
  const service2=new CapabilityConfirmations(f.storage,cards2,f.ports);cleanupScope(t).defer(()=>service2.close());
  await service2.recover();
  assert.deepEqual(cards2.list('owner'),[],'recover settles decided/expired cards without restoring pending ones');
  // Storage read failure propagates out of restorePending instead of being swallowed.
  const brokenStorage={...f.storage,list:f.storage.list.bind(f.storage),read:async()=>{throw Object.assign(new Error('STORAGE_EIO'),{code:'EIO'});}};
  const cards3=new VoiceConfirmations(f.storage,{now:()=>now});cleanupScope(t).defer(()=>cards3.close());
  const service3=new CapabilityConfirmations(brokenStorage as never,cards3,noHermesPorts);cleanupScope(t).defer(()=>service3.close());
  await assert.rejects(service3.restorePending(),/STORAGE_EIO/);
});
