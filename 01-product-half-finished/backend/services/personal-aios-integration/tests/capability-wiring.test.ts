import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {PersonalAIOSRuntime,RunAdmission,sourceClient,nativeSubmission,type NativeClient,type NativeRun} from './native-source-fixture.ts';
import {PosixStorage} from '../src/storage.ts';
import {OutputAuthority} from '../src/output.ts';
import {RawArchive} from '../src/archive.ts';
import {sha256,canonical,digest,ownerActionGrant,principalAttribution,ContractError} from '../src/contracts.ts';
import {nativeApprovalId,VoiceConfirmations} from '../src/voiceprint/confirmation.ts';
import {StaticFixtureDeviceAuthority,PHONE_CAPABILITIES,MAC_CAPABILITIES} from '../src/source-authority.ts';
import {createPersonalAIOSServer} from '../src/server.ts';
import {createPersonalAIOSAssembly} from '../src/assembly.ts';
import {packageCatalog,mcpIdentity} from '../src/capability/packages.ts';
import {CapabilityGateway,toolEffect} from '../src/capability/gateway.ts';
import {enabledToolSchemas} from '../src/tool-contracts.ts';
import {packageNames,cases} from './ts-packages-fixture.ts';
import {recordFacts,receiptFacts,renderFacts} from '../src/capability/renderer.ts';
import {checkReport} from '../src/capability/checker.ts';
import {readPackage} from '../src/capability/registry/registry.ts';
import {OfflineRegistrationRunner} from '../src/capability/registry/runner.ts';
import {EnabledPackages} from '../src/capability/registry/selection.ts';
import type {PackageContext} from '../src/capability/registry/interfaces.ts';
import {PaymentAuthority} from '../src/payment/authority.ts';
import {paymentFixture,signed} from './payment-fixture.ts';
import {receipt,succeeded,failed,effect,to_mcp_result,value} from '../../../../../capability/sdk/ts/receipt.ts';
import {fileURLToPath} from 'node:url';
import {deriveNativeProfileKey} from '../src/hermes-client.ts';
import type {NativeProfile} from '../src/owner-authority.ts';
import {migrateSendConsents} from '../src/capability/send-consent-migration.ts';
import {directory,records,recordScope} from './send-consent-fixture.ts';
import {SEND_CONSENTS} from '../src/capability/send-identity.ts';

async function until<T>(read:()=>T|Promise<T>,done:(row:T)=>boolean):Promise<T>{
  const deadline=Date.now()+5000;
  for(;;){const row=await read();if(done(row))return row;assert.ok(Date.now()<deadline,'gateway lifecycle did not settle');await new Promise(r=>setTimeout(r,5));}
}
async function fixture(t:test.TestContext,packages:string[],payment?:PaymentAuthority,automaticOutput=false){
  const folder=await mkdtemp(join(tmpdir(),'cap-wiring-')),storage=new PosixStorage(join(folder,'data'));
  const runs=new Map<string,NativeRun>(),inputs:unknown[]=[],executed:any[]=[];
  const fake:NativeClient={create:async body=>{
    const run={run_id:`run-${runs.size}`,session_id:body.session_id,conversation_session_id:body.session_id,status:'running' as const};
    runs.set(run.run_id,run);inputs.push(body);return run;
  },status:async run=>runs.get(run)!,cancel:async run=>({...runs.get(run)!,status:'cancelled'})};
  const native=sourceClient(fake);
  native.capability=async(op,body:any)=>{
    if(op==='finalize')return {released:true};
    if(op==='prepare')return {args:body.args,consent:{target:body.args.target??(String(body.tool_name).includes('wechat-mac')?'wechat:name:fixture':body.args.recipient),
      message_kind:body.args.task_type==='send_file'?'file':body.args.action==='react'?'react':body.args.action==='unreact'?'unreact':'text',
      task_type:`send_message:${String(body.args.target??'email:').split(':')[0]}:${body.args.action??'send'}`}};
    assert.equal(op,'execute');executed.push(structuredClone(body));
    return to_mcp_result(succeeded({effects:[effect(body.consent.effect,body.consent.target,'fixture','service_ack','isolated fake')] }));
  };
  const phone={principal_id:'owner',device_id:'phone',device_type:'phone' as const,capabilities:PHONE_CAPABILITIES,
    channel:'chat',consent_ref:'fixture',token_sha256:sha256('device'),route_version:'route',output_modes:['text']};
  const mac={...phone,device_id:'mac',device_type:'mac' as const,capabilities:MAC_CAPABILITIES,token_sha256:sha256('mac')};
  const authority=Object.assign(new StaticFixtureDeviceAuthority([phone,mac,{...phone,channel:'background_scheduled',token_sha256:sha256('scheduled')}]),{
    scheduled:async()=>authority.authenticate('scheduled')});
  const admission=new RunAdmission(storage,native,{max_pending_events:12,max_pending_bytes:1048576,max_event_age_ms:60000,
    poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'wiring'});
  const errors:unknown[]=[];
  const runtime=new PersonalAIOSRuntime({storage,native,admission,output:new OutputAuthority(storage),archive:new RawArchive(storage,1048576),
    sourceAuthority:authority,skill:'fixture',max_read_bytes:1048576,...(payment?{payment,payment_devices:async()=>[phone,mac]}:{}),
    ...(automaticOutput?{automatic_output:{onError:(error:unknown)=>errors.push(error)}}:{})});
  runtime.capabilityGateway.tools.clear();for(const [id,tool] of packageCatalog({enabled:packages,gateway:packages}))runtime.capabilityGateway.tools.set(id,tool);
  const server=createPersonalAIOSServer(runtime,{internal_token:'synthetic-internal-token-abcdefghijklmnop',max_request_bytes:4<<20,
    request_timeout_ms:10000,capability_ready:runtime.wireCapabilities({enabled:packages,gateway:packages})});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await server.closeAndDrain();await runtime.close();await rm(folder,{recursive:true,force:true});});
  const address=server.address();assert.ok(address&&typeof address!=='string');const base=`http://127.0.0.1:${address.port}`;
  const source=await runtime.authenticate('device');let sequence=0;
  const bindings=new Map<string,{root_session:string;child_session:string;child_task:string;child_turn:string;profile:NativeProfile}>();
  const wireProfiles=new Map<string,NativeProfile>();
  async function bind(context:{run:string;session:string}){
    const entry=admission.find(context.run);assert.ok(entry);assert.equal(entry.record.session_id,context.session);
    const current=await native.status(context.run,admission.nativeConsumerScope(entry));admission.assertNativeBinding(entry,current);
    const nativeSession=current.session_id!,profile=entry.native_binding.profile,prior=bindings.get(context.run);
    const root={session_id:nativeSession,turn_id:`turn-${context.run}`,task_id:'trusted-child'};
    if(prior&&prior.root_session!==nativeSession)await admission.observeHook({hook:'pre_api_request',payload:{...root,
      conversation_history:[{role:'user',content:nativeSubmission(native,context.run).input}]}},profile);
    await admission.observeHook({hook:'pre_llm_call',payload:{...root,user_message:nativeSubmission(native,context.run).input}},profile);
    const child=prior??{root_session:nativeSession,child_session:`execution-session-${context.run}`,
      child_task:`execution-${context.run}`,child_turn:`execution-turn-${context.run}`,profile};
    if(!prior)await admission.observeHook({hook:'subagent_start',payload:{parent_session_id:nativeSession,
      parent_turn_id:root.turn_id,parent_subagent_id:root.task_id,child_session_id:child.child_session,child_subagent_id:child.child_task}},profile);
    await admission.observeHook({hook:'pre_llm_call',payload:{session_id:child.child_session,turn_id:child.child_turn,
      task_id:child.child_task,user_message:'Synthetic authorized execution task'}},profile);
    child.root_session=nativeSession;bindings.set(context.run,child);
    wireProfiles.set(root.turn_id,profile);wireProfiles.set(child.child_turn,profile);
  }
  async function owner(session='session'){
    const result=await runtime.submit({schema_version:'paios.event.v1',event_id:`owner-${++sequence}`,device_id:source.device_id,
      device_type:source.device_type,captured_at:new Date().toISOString(),source:{channel:'chat'},media_type:'text',mime:'text/plain;charset=utf-8',
      representation:'uploaded_original',payload:Buffer.from('按我的要求办理')},source,session,true);
    const bound=await until(()=>admission.getAsync('owner',session,result.processed_event.processed_event_id),row=>!!row?.run_id);
    await bind({session,run:bound!.run_id!});
    return {run:bound!.run_id!,session,processed:result.processed_event.processed_event_id};
  }
  async function rpc(operation:string,body:unknown){
    const profile=wireProfiles.get((body as {turn_id?:string}).turn_id??'')??'default';
    const response=await fetch(base+`/internal/hermes/gateway/${profile}/`+operation,{method:'POST',headers:{
      Authorization:'Bearer '+deriveNativeProfileKey('synthetic-internal-token-abcdefghijklmnop',profile),'Content-Type':'application/json'},body:JSON.stringify(body)});
    const result=await response.json();assert.equal(response.status,200,JSON.stringify(result));return result as any;
  }
  const rootEnvelope=(context:{run:string;session:string},tool:string,args:object,call=`call-${++sequence}`)=>{
    const bound=bindings.get(context.run);assert.ok(bound);return {api_request_id:`opaque-attempt-${call}`,
      session_id:bound.root_session,task_id:'trusted-child',tool_call_id:call,turn_id:`turn-${context.run}`,tool_name:tool,args,middleware_trace:[]};
  };
  const envelope=(context:{run:string;session:string},tool:string,args:object,call=`call-${++sequence}`)=>{
    const bound=bindings.get(context.run);assert.ok(bound);return {...rootEnvelope(context,tool,args,call),
      session_id:bound.child_session,task_id:bound.child_task,turn_id:bound.child_turn};
  };
  return {runtime,storage,owner,bind,rpc,envelope,rootEnvelope,runs,inputs,executed,source,base,native,folder,admission,authority,errors};
}

test('native file preparation receipts settle before consent and replay without preparing again',async t=>{
  const f=await fixture(t,['wechat-mac']);let preparations=0,executions=0;const preparedPaths:string[]=[];
  const blocked=()=>receipt('unknown',{status:{reason_code:'WECHAT_FILE_DELIVERY_BOUNDARY_UNAVAILABLE'},
    values:[value('input_posted',false,'boolean','observed','native:ax-send',new Date().toISOString())],
    unknowns:[{about:'delivery_boundary',why:'No bound input/content consumption is available; nothing was posted.'}],
    next:{retry:'forbidden'}});
  f.native.capability=async(op,body:any)=>{
    if(op==='prepare'){
      preparations++;preparedPaths.push(String(body.args.path));
      return {args:structuredClone(body.args),consent:{target:'wechat:name:fixture',display_name:'fixture',force_once:true,
        confirmation_reason:'本次单独确认',summary:body.args.path},receipt:blocked()};
    }
    if(op==='finalize')return {retained:true};
    assert.equal(op,'execute');executions++;
    return to_mcp_result(failed({status:{reason_code:'PREPARATION_RECEIPT_MUST_BLOCK'}}));
  };
  const bound=await f.owner(),calls:any[]=[],decisions:any[]=[];
  for(let index=0;index<12;index++){
    const call=f.envelope(bound,'mcp__wechat-mac__wechat_send_file',{
      recipient:'wechat:name:fixture',path:`/tmp/preflight-${index}.pdf`,owner_requested:true},`preflight-${index}`);
    calls.push(call);decisions.push(await f.rpc('decide',call));
  }
  const repeated=await f.rpc('decide',calls[0]);
  const changed={...calls[0],args:{...calls[0].args,path:'/tmp/preflight-changed.pdf'}};
  const conflict=await fetch(f.base+'/internal/hermes/gateway/decide',{method:'POST',headers:{
    Authorization:'Bearer synthetic-internal-token-abcdefghijklmnop','Content-Type':'application/json'},body:JSON.stringify(changed)});
  const conflictBody=await conflict.json() as {error?:unknown};
  const rows=await f.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:bound.run});
  const cards=await f.runtime.voiceConfirmations(f.source);
  const view=(decision:any)=>{
    try{return JSON.parse(decision.message).structuredContent;}catch{return null;}
  };
  const firstReceipt=view(decisions[0]),replayReceipt=view(repeated);
  const resultRows=rows.filter(row=>row.phase==='result'&&row.receipt.status.state==='unknown'&&
    row.receipt.status.reason_code==='WECHAT_FILE_DELIVERY_BOUNDARY_UNAVAILABLE');
  const evidence={preparations,preparedPaths,executions,cards:cards.length,
    rows:rows.map(row=>({tool_call_id:row.tool_call_id,phase:row.phase,state:row.receipt.status.state,
      reason_code:row.receipt.status.reason_code})),firstReceipt,replayReceipt,
    changed_call_status:conflict.status,changed_call_error:conflictBody.error};
  assert.equal(preparations,12,JSON.stringify(evidence));
  assert.equal(executions,0,JSON.stringify(evidence));
  assert.equal(cards.length,0,JSON.stringify(evidence));
  assert.equal(rows.length,12,JSON.stringify(evidence));
  assert.equal(resultRows.length,12,JSON.stringify(evidence));
  assert.equal(firstReceipt?.status.reason_code,'WECHAT_FILE_DELIVERY_BOUNDARY_UNAVAILABLE',JSON.stringify(evidence));
  assert.deepEqual(replayReceipt,firstReceipt,JSON.stringify(evidence));
  assert.equal(conflict.status,409,JSON.stringify(evidence));
});

test('prepared text canonicalization replays its saved result from the original envelope',async t=>{
  const f=await fixture(t,['wechat-mac']);let preparations=0,executions=0;
  f.native.capability=async(op,body:any)=>{
    if(op==='prepare'){
      preparations++;
      return {args:{...body.args,recipient:'wechat:name:fixture',chat_identity:{display_name:'fixture',unique:false}},
        consent:{target:'wechat:name:fixture',display_name:'fixture',force_once:true,
          confirmation_reason:'synthetic canonicalization',summary:String(body.args.text)}};
    }
    if(op==='finalize')return {retained:true};
    assert.equal(op,'execute');executions++;f.executed.push(structuredClone(body));
    return to_mcp_result(succeeded({effects:[effect('send','wechat:name:fixture','fixture','service_ack','synthetic transport')]}));
  };
  const bound=await f.owner(),call=f.envelope(bound,'mcp__wechat-mac__wechat_send_text',{
    recipient:'fixture',text:'frozen synthetic text',owner_requested:true},'canonical-text-replay');
  const first=await f.rpc('decide',call);assert.equal(first.action,'block');
  const [card]=await f.runtime.voiceConfirmations(f.source);assert.ok(card);
  await f.runtime.confirmVoice(f.source,{confirmation_id:card.confirmation_id,choice:'approve'});
  const rows=await until(()=>f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run}),
    current=>current.some(row=>row.tool_call_id===call.tool_call_id&&row.phase==='result'&&row.receipt.status.state==='succeeded'));
  assert.equal(executions,1);
  const before=await f.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:bound.run});
  const cardsBefore=await f.runtime.voiceConfirmations(f.source);
  const response=await fetch(f.base+'/internal/hermes/gateway/decide',{method:'POST',headers:{
    Authorization:'Bearer synthetic-internal-token-abcdefghijklmnop','Content-Type':'application/json'},body:JSON.stringify(call)});
  const replay=await response.json() as {action?:string;message?:unknown};
  let parsedMessage:unknown=null;
  try{if(typeof replay.message==='string')parsedMessage=JSON.parse(replay.message);}catch{}
  const after=await f.runtime.capabilityGateway.ledger.records({principal_id:'owner',run_id:bound.run});
  const cardsAfter=await f.runtime.voiceConfirmations(f.source);
  const evidence=JSON.stringify({preparations,executions,phase:rows.find(row=>row.tool_call_id===call.tool_call_id)?.phase,
    status:response.status,action:replay.action,message:replay.message,parsedMessage,
    cards_before:cardsBefore.length,cards_after:cardsAfter.length,records_before:before.length,records_after:after.length});
  assert.equal(response.status,200,evidence);
  assert.equal(replay.action,'block',evidence);
  assert.equal(typeof replay.message,'string',evidence);
  assert.equal(executions,1,evidence);
  assert.equal(cardsAfter.length,cardsBefore.length,evidence);
  assert.deepEqual(after,before,evidence);
});

test('ninth and later file preparations reclaim snapshots after denied failed and blocked sends',async t=>{
  const f=await fixture(t,['wechat-mac']),active=new Set<string>();let created=0,executions=0;
  f.native.capability=async(op,body:any)=>{
    if(op==='prepare'){
      if(active.size>=8)console.error('WECHAT_ATTACHMENT_SNAPSHOT_LIMIT', {preparation:created+1,pending:active.size});
      assert.ok(active.size<8,'WECHAT_ATTACHMENT_SNAPSHOT_LIMIT');
      const snapshot=`synthetic-copy-${++created}`;active.add(snapshot);
      return {args:{...body.args,chat_identity:{display_name:'A',unique:false},file_identity:{snapshot}},
        resource:{snapshot},consent:{target:'wechat:name:A',display_name:'A',force_once:true,
          confirmation_reason:'完整联系人列表未核实；本次单独确认',summary:body.args.path}};
    }
    if(op==='finalize'){
      const released=spawnSync(process.env.PAIOS_HERMES_PYTHON!,['-c',
        `import importlib,json,sys
server=importlib.import_module('capability.packages.wechat-mac.server.server')
server.execute=lambda args:{'released':True}
body=json.load(sys.stdin)
print(json.dumps(server.finalize_call('wechat_send_file',body['args'],body['preparation']['resource'],body['result'])))`],
        {input:JSON.stringify(body),encoding:'utf8',env:{...process.env,PYTHONPATH:resolve(import.meta.dirname,'../../../../..')+':'+process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT}});
      assert.equal(released.status,0,released.stderr);
      if(JSON.parse(released.stdout).released)active.delete(body.preparation.resource.snapshot);
      return {};
    }
    assert.equal(op,'execute');executions++;
    return to_mcp_result(body.args.path.includes('blocked')?receipt('unknown',{
      status:{reason_code:'WECHAT_FILE_DELIVERY_BOUNDARY_UNAVAILABLE'},
      values:[value('input_posted',false,'boolean','observed','native:ax-send',new Date().toISOString())],
      next:{retry:'forbidden'}}):failed({status:{reason_code:'WECHAT_ATTACHMENT_CHANGED'}}));
  };
  const bound=await f.owner();
  for(let index=0;index<12;index++){
    const mode=['denied','failed','blocked'][index%3]!,call=f.envelope(bound,'mcp__wechat-mac__wechat_send_file',{
      recipient:'wechat:name:A',path:`/tmp/${mode}-${index}.pdf`,owner_requested:true},`snapshot-${index}`);
    const decision=await f.runtime.capabilityCall('decide',call) as {action?:string};assert.equal(decision.action,'block');
    const card=(await f.runtime.voiceConfirmations(f.source)).find(row=>row.text?.includes(`${mode}-${index}.pdf`));assert.ok(card);
    await f.runtime.confirmVoice(f.source,{confirmation_id:card.confirmation_id,choice:mode==='denied'?'deny':'approve'});
    await until(()=>f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run}),
      rows=>rows.some(row=>row.tool_call_id===call.tool_call_id&&row.receipt.status.state!=='waiting'));
    // The finalizer completes before the result's follow-up is admitted.
    await until(()=>active.size,size=>size===0||index<8);
  }
  await until(()=>active.size,size=>size===0);
  assert.equal(created,12);assert.equal(executions,8);
});

test('prepared attachment copies survive service ACKs and unknown sends until a fresh owner decision, beyond ten sends',async t=>{
  const f=await fixture(t,['wechat-mac']),active=new Set<string>();let created=0,released=0,sends=0;
  f.native.capability=async(op,body:any)=>{
    const disposal=body.tool_name.endsWith('__wechat_release_attachment');
    if(op==='prepare'){
      assert.equal(disposal,false,'the platform owns the original-call relationship and owner decision');
      assert.ok(active.size<8);const snapshot=`snapshot-${++created}`;active.add(snapshot);
      return {args:{...body.args,file_identity:{snapshot},device_id:'frozen_mac',chat_identity:{display_name:'A'}},
        resource:{snapshot},consent:{target:'wechat:name:A',force_once:true,summary:body.args.path}};
    }
    if(op==='finalize')return {retained:true};
    assert.equal(op,'execute');
    if(disposal){
      const [original]=body.args.original_calls;
      assert.deepEqual([original.confirmation_id],body.args.confirmation_ids);
      assert.equal(original.args.device_id,'frozen_mac');
      assert.ok(active.delete(original.args.file_identity.snapshot));released++;
      return to_mcp_result(succeeded({effects:[effect('delete',original.confirmation_id,'release_snapshot','verified','synthetic Mac release')]}));
    }
    sends++;
    if(sends%3===1)return to_mcp_result(succeeded({effects:[effect('send','wechat:name:A','send','service_ack','synthetic service ACK',body.idempotency_key)]}));
    return to_mcp_result(receipt('unknown',{effects:[effect('send','wechat:name:A','send','unknown','',body.idempotency_key)],
      next:{retry:'after_check',check_with:'wechat_read_recent'}}));
  };
  const bound=await f.owner();
  for(let index=0;index<12;index++){
    const send=f.envelope(bound,'mcp__wechat-mac__wechat_send_file',{
      recipient:'wechat:name:A',path:`/tmp/unknown-${index}.pdf`,owner_requested:true},`unknown-${index}`);
    const [left,right]=await Promise.all([f.runtime.capabilityCall('decide',send),f.runtime.capabilityCall('decide',send)]);
    assert.deepEqual(left,right);assert.equal(created,index+1,'prepare replay must reuse the same owned copy');
    const [card]=await f.runtime.voiceConfirmations(f.source);assert.ok(card);
    await assert.rejects(f.runtime.capabilityConsent!.originalCall('foreign','wechat-mac',card.confirmation_id),/ORIGINAL_CALL_REQUIRED/);
    await assert.rejects(f.runtime.capabilityConsent!.originalCall('owner','messaging',card.confirmation_id),/ORIGINAL_CALL_REQUIRED/);
    await assert.rejects(f.runtime.capabilityConsent!.originalCall('owner','wechat-mac',card.confirmation_id),/NOT_SETTLED/);
    await f.runtime.confirmVoice(f.source,{confirmation_id:card.confirmation_id,choice:'approve'});
    const settled=await until(()=>f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run}),
      rows=>rows.some(row=>row.tool_call_id===send.tool_call_id&&!['waiting','running','accepted'].includes(row.receipt.status.state)));
    const sendResult=settled.find(row=>row.tool_call_id===send.tool_call_id);assert.ok(sendResult);
    const serviceAck=index%3===0;
    assert.equal(sendResult.receipt.status.state,serviceAck?'succeeded':'unknown');
    if(serviceAck)assert.equal(sendResult.receipt.effects[0]!.verification,'service_ack');
    assert.equal(active.size,1,serviceAck?'a native service ACK alone must not release its copy':'an unknown send must retain its copy');
    const dispose=f.envelope(bound,'mcp__wechat-mac__wechat_release_attachment',{
      confirmation_ids:[card.confirmation_id],outcome:serviceAck?'read_complete':'discarded',owner_requested:true},`release-${index}`);
    const decision=await f.runtime.capabilityCall('decide',dispose) as {action?:string};assert.equal(decision.action,'block');
    assert.equal(active.size,1,'an explicit request cannot bypass the owner confirmation');
    const [releaseCard]=await f.runtime.voiceConfirmations(f.source);assert.ok(releaseCard);
    assert.ok(releaseCard.text?.includes(`/tmp/unknown-${index}.pdf`),'the new card must show the original frozen file');
    const frozen=JSON.parse(Buffer.from(await f.storage.read('voice-confirmations',releaseCard.confirmation_id)).toString());
    assert.equal(frozen.capability_call.args.original_calls[0].args.file_identity.snapshot,`snapshot-${index+1}`);
    await f.runtime.confirmVoice(f.source,{confirmation_id:releaseCard.confirmation_id,choice:'approve'});
    await until(()=>active.size,size=>size===0);
    await f.runtime.confirmVoice(f.source,{confirmation_id:releaseCard.confirmation_id,choice:'approve'});
    assert.equal(released,index+1,'a replayed owner confirmation must not release or execute another call');
  }
  assert.equal(created,12);assert.equal(sends,12);assert.equal(released,12);assert.equal(active.size,0);
});

test('a lost release acknowledgement permits a fresh owner decision for the same prepared WeChat copy',async t=>{
  const f=await fixture(t,['wechat-mac']),active=new Set<string>();let created=0,sends=0,releases=0;
  f.native.capability=async(op,body:any)=>{
    if(op==='prepare'){
      const snapshot=`snapshot-${++created}`;active.add(snapshot);
      return {args:{...body.args,device_id:'frozen_mac',chat_identity:{display_name:'A'},file_identity:{snapshot}},
        resource:{snapshot,device_id:'frozen_mac'},consent:{target:'wechat:name:A',display_name:'A',force_once:true,
          confirmation_reason:'本次单独确认',summary:body.args.path}};
    }
    if(op==='finalize')return {retained:true};
    assert.equal(op,'execute');
    if(body.tool_name.endsWith('__wechat_release_attachment')){
      const [original]=body.args.original_calls;
      assert.deepEqual([original.confirmation_id],body.args.confirmation_ids);
      assert.equal(original.args.device_id,'frozen_mac');
      assert.equal(original.args.file_identity.snapshot,'snapshot-1');
      releases++;assert.equal(active.delete('snapshot-1'),releases===1);
      if(releases===1)throw new Error('lost_ACK');
      assert.equal(active.size,0);
      return to_mcp_result(succeeded({effects:[effect('delete',original.confirmation_id,'release_snapshot','verified',
        'synthetic Mac release',original.confirmation_id)]}));
    }
    sends++;
    return to_mcp_result(receipt('unknown',{effects:[effect('send','wechat:name:A','send','unknown','',body.idempotency_key)],
      next:{retry:'after_check',check_with:'wechat_read_recent'}}));
  };
  const bound=await f.owner(),send=f.envelope(bound,'mcp__wechat-mac__wechat_send_file',{
    recipient:'wechat:name:A',path:'/tmp/lost-ack.pdf',owner_requested:true},'send-lost-ack');
  assert.equal((await f.runtime.capabilityCall('decide',send) as {action?:string}).action,'block');
  const [sendCard]=await f.runtime.voiceConfirmations(f.source);assert.ok(sendCard);
  const sendFrozen=JSON.parse(Buffer.from(await f.storage.read('voice-confirmations',sendCard.confirmation_id)).toString());
  await f.runtime.confirmVoice(f.source,{confirmation_id:sendCard.confirmation_id,choice:'approve'});
  await until(()=>f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run}),
    rows=>rows.some(row=>row.tool_call_id===send.tool_call_id&&row.receipt.status.state==='unknown'));
  assert.equal(active.size,1,'an unknown send must retain the approved copy');
  const releaseArgs={confirmation_ids:[sendCard.confirmation_id],outcome:'discarded',owner_requested:true};
  const first=f.envelope(bound,'mcp__wechat-mac__wechat_release_attachment',releaseArgs,'release-lost-ack');
  assert.equal((await f.runtime.capabilityCall('decide',first) as {action?:string}).action,'block');
  const releaseCard=(await f.runtime.voiceConfirmations(f.source)).find(row=>row.confirmation_id!==sendCard.confirmation_id);assert.ok(releaseCard);
  const releaseFrozen=JSON.parse(Buffer.from(await f.storage.read('voice-confirmations',releaseCard.confirmation_id)).toString());
  assert.equal(releaseFrozen.capability_call.args.original_calls[0].confirmation_id,sendCard.confirmation_id);
  assert.equal(releaseFrozen.capability_call.args.original_calls[0].args.file_identity.snapshot,sendFrozen.capability_call.args.file_identity.snapshot);
  await f.runtime.confirmVoice(f.source,{confirmation_id:releaseCard.confirmation_id,choice:'approve'});
  const firstRows=await until(()=>f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run}),
    rows=>rows.some(row=>row.tool_call_id===first.tool_call_id&&row.receipt.status.state==='unknown'));
  const firstResult=firstRows.find(row=>row.tool_call_id===first.tool_call_id&&row.receipt.status.state==='unknown');assert.ok(firstResult);
  assert.equal(firstResult.receipt.next.retry,'allowed','release can safely retry the same native snapshot identity');
  assert.equal(active.size,0);assert.equal(sends,1);
  const retry=f.envelope(bound,'mcp__wechat-mac__wechat_release_attachment',releaseArgs,'release-lost-ack-retry');
  assert.equal((await f.runtime.capabilityCall('decide',retry) as {action?:string}).action,'block');
  const retryCard=(await f.runtime.voiceConfirmations(f.source)).find(row=>row.confirmation_id!==releaseCard.confirmation_id);assert.ok(retryCard);
  const retryFrozen=JSON.parse(Buffer.from(await f.storage.read('voice-confirmations',retryCard.confirmation_id)).toString());
  assert.equal(retryFrozen.capability_call.args.original_calls[0].args.file_identity.snapshot,sendFrozen.capability_call.args.file_identity.snapshot);
  await f.runtime.confirmVoice(f.source,{confirmation_id:retryCard.confirmation_id,choice:'approve'});
  await until(()=>f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run}),
    rows=>rows.some(row=>row.tool_call_id===retry.tool_call_id&&row.receipt.status.state==='succeeded'));
  assert.equal(created,1);assert.equal(sends,1);assert.equal(releases,2);assert.equal(active.size,0);
});

test('settled WeChat file copies release without an owner card; held copies release together on one card',async t=>{
  const f=await fixture(t,['wechat-mac']),active=new Map<string,string>();let sends=0;const releases:string[][]=[];
  f.native.capability=async(op,body:any)=>{
    const tool=body.tool_name.split('__').at(-1);
    if(op==='prepare'){
      assert.match(body.args.preparation_id,/^[a-f0-9]{64}$/,'the platform names the preparation before it exists');
      active.set(body.args.preparation_id,body.args.path);
      return {args:{...body.args,device_id:'frozen_mac',chat_identity:{display_name:'A'},file_identity:{snapshot:body.args.preparation_id}},
        resource:{snapshot:body.args.preparation_id,device_id:'frozen_mac'},consent:{target:'wechat:name:A',force_once:true,summary:body.args.path}};
    }
    if(op==='finalize')return {retained:true};
    assert.equal(op,'execute');
    if(tool!=='wechat_send_file'){
      const originals=body.args.original_calls??[body.args.original_call];
      releases.push(originals.map((original:any)=>original.confirmation_id));
      for(const original of originals)assert.ok(active.delete(original.args.file_identity.snapshot));
      return to_mcp_result(succeeded({effects:originals.map((original:any)=>effect(tool==='wechat_release_attachment'?'delete':'workspace',
        original.confirmation_id,'release_snapshot','verified','synthetic Mac release'))}));
    }
    sends++;
    return to_mcp_result(receipt('unknown',{effects:[effect('send','wechat:name:A','send','unknown','',body.idempotency_key)],
      next:{retry:'after_check',check_with:'wechat_read_recent'}}));
  };
  const bound=await f.owner(),cards:string[]=[];
  const decide=async(call:unknown)=>await f.runtime.capabilityCall('decide',call) as {action:string;args:Record<string,any>};
  for(let index=0;index<3;index++){
    const send=f.envelope(bound,'mcp__wechat-mac__wechat_send_file',{recipient:'wechat:name:A',path:`/tmp/settled-${index}.pdf`,owner_requested:true},`settled-${index}`);
    assert.equal((await decide(send)).action,'block');
    const card=(await f.runtime.voiceConfirmations(f.source)).find(row=>row.text?.includes(`settled-${index}.pdf`));assert.ok(card);
    assert.ok(active.has(card.confirmation_id),'the prepared resource is named by its own confirmation id');
    cards.push(card.confirmation_id);
    await f.runtime.confirmVoice(f.source,{confirmation_id:card.confirmation_id,choice:'approve'});
    await until(()=>f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run}),
      rows=>rows.some(row=>row.tool_call_id===send.tool_call_id&&row.receipt.status.state==='unknown'));
  }
  const before=(await f.runtime.voiceConfirmations(f.source)).length;
  const forged=f.envelope(bound,'mcp__wechat-mac__wechat_release_settled_attachment',
    {confirmation_id:cards[0],outcome:'settled_in_chat',original_call:{args:{file_identity:{snapshot:'foreign'}}}},'forged-release');
  await assert.rejects(decide(forged),/CAPABILITY_RESOURCE_RELEASE_INVALID/);
  const settled=f.envelope(bound,'mcp__wechat-mac__wechat_release_settled_attachment',
    {confirmation_id:cards[0],outcome:'settled_in_chat'},'settled-release');
  const decision=await decide(settled);
  assert.equal(decision.action,'modify',JSON.stringify(decision));
  assert.equal(decision.args.original_call.confirmation_id,cards[0]);
  assert.equal(decision.args.original_call.args.file_identity.snapshot,cards[0],'the platform injects the original, not the caller');
  assert.equal((await f.runtime.voiceConfirmations(f.source)).length,before,'a settled release needs no owner card');
  const batch=f.envelope(bound,'mcp__wechat-mac__wechat_release_attachment',
    {confirmation_ids:cards.slice(1),outcome:'discarded',owner_requested:true},'batch-release');
  assert.equal((await decide(batch)).action,'block');
  const batchCards=(await f.runtime.voiceConfirmations(f.source)).filter(row=>!cards.includes(row.confirmation_id));
  assert.equal(batchCards.length,1,'one owner card covers the whole batch');
  assert.ok(batchCards[0]!.text?.includes('/tmp/settled-1.pdf')&&batchCards[0]!.text?.includes('/tmp/settled-2.pdf'));
  await f.runtime.confirmVoice(f.source,{confirmation_id:batchCards[0]!.confirmation_id,choice:'approve'});
  await until(()=>active.size,size=>size===1);
  assert.deepEqual(releases,[cards.slice(1)]);assert.equal(sends,3);
  const duplicate=f.envelope(bound,'mcp__wechat-mac__wechat_release_attachment',
    {confirmation_ids:[cards[0],cards[0]],outcome:'discarded',owner_requested:true},'duplicate-release');
  await assert.rejects(decide(duplicate),/CAPABILITY_RESOURCE_RELEASE_INVALID/);
});

test('declared MCP identities match the exact composed native sanitizer and length limit',()=>{
  const pairs=[['yimi_shared','wechat-mac__wechat_send_text'],['yimi_shared','12345678_very-long-package-name__'+'word-'.repeat(12)],
    ['phone','phone_task'],['server-中文','emoji-😀']];
  const native=spawnSync(process.env.PAIOS_HERMES_PYTHON!,['-c',
    'import json,sys;from tools.mcp_tool_schema import mcp_prefixed_tool_name;print(json.dumps([mcp_prefixed_tool_name(*pair) for pair in json.load(sys.stdin)]))'],
    {input:JSON.stringify(pairs),encoding:'utf8',env:{...process.env,PYTHONPATH:process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT}});
  assert.equal(native.status,0,native.stderr);assert.deepEqual(pairs.map(pair=>mcpIdentity(pair[0]!,pair[1]!)),JSON.parse(native.stdout));
});

test('HTTP gateway overwrites all phone identity and job fields and preserves scope-only reads and workspace stops',async t=>{
  const f=await fixture(t,['phone']),context=await f.owner();
  for(const [name,args] of [['phone_task',{task_type:'read_app',goal:'read',owner_requested:false}],['phone_cancel',{}],['phone_start',{}]] as const){
    const input=f.envelope(context,'mcp__phone__'+name,{...args,principal_id:'attacker',job_id:'foreign',origin_processed_event_id:'foreign',
      context:{run_id:'foreign'},self_check_of:'forged'});
    const result=await f.rpc('decide',input);assert.equal(result.action,'modify');assert.equal(result.args.principal_id,'owner');
    if(name!=='phone_cancel'){assert.notEqual(result.args.job_id,'foreign');assert.equal(result.args.context.run_id,context.run);}
  }
  const result=await f.rpc('decide',f.envelope(context,'mcp__phone__phone_save_apps',{apps:['fixture'],owner_requested:false}));
  assert.equal(result.action,'block');assert.equal(JSON.parse(result.message).structuredContent.status.state,'waiting');
});

test('HTTP reconciliation injects the original operation identity and requires an explicit choice when ambiguous',async t=>{
  const f=await fixture(t,['wechat-mac','mijia']),bound=await f.owner();
  for(const [send,read,args,target]of [
    ['wechat_send_text','wechat_read_recent',{recipient:'wechat:fixture',text:'fixture'},'wechat:fixture'],
    ['control_device','read_device',{device:'lamp',service:'light',property:'on',value:true},'mijia:1']
  ] as const){
    const identity=(name:string)=>[...f.runtime.capabilityGateway.tools].find(([,tool])=>tool.name===name)![0];
    const original=f.envelope(bound,identity(send),args),id=digest(['owner',bound.run,original.task_id,original.tool_call_id]);
    const {middleware_trace:_,...wire}=original;
    const telemetry={status:'success',duration_ms:1,error_type:null,error_message:null};
    await f.rpc('receipt',{...wire,...telemetry,result:to_mcp_result(receipt('unknown',{
      effects:[effect(send==='control_device'?'physical':'send',target,'fixture','unknown','',id)],
      next:{retry:'after_check',check_with:read}}))});
    const input=f.envelope(bound,identity(read),send==='control_device'?{device:'lamp'}:{recipient:'wechat:fixture'});
    const checked=await f.rpc('decide',input);assert.equal(checked.action,'modify');assert.equal(checked.args.check_for,id);
    const later=f.envelope(bound,identity(send),{...args,fixture:'another'}),laterId=digest(['owner',bound.run,later.task_id,later.tool_call_id]);
    const {middleware_trace:__,...laterWire}=later;
    await f.rpc('receipt',{...laterWire,...telemetry,result:to_mcp_result(receipt('unknown',{
      effects:[effect(send==='control_device'?'physical':'send',target,'fixture','unknown','',laterId)],next:{retry:'after_check',check_with:read}}))});
    const ambiguous=await f.rpc('decide',input);assert.equal(ambiguous.args.check_for,'');
    const explicit=await f.rpc('decide',{...input,args:{...input.args,check_for:id}});
    assert.ok(['allow','modify'].includes(explicit.action));assert.equal(explicit.args?.check_for??id,id);
    await assert.rejects(f.runtime.capabilityCall('decide',{...input,args:{...input.args,check_for:'foreign'}}),/CAPABILITY_CHECK_BINDING_REQUIRED/);
  }
});

test('real HTTP confirmation executes the frozen send once after parent completion, carries the same ledger facts and remembers only person plus kind',async t=>{
  const f=await fixture(t,['messaging']),first=await f.owner();
  const call=f.envelope(first,'send_message',{action:'send',target:'email:fixture@example.com',message:'original',owner_requested:true,idempotency_key:'forged'});
  const result=await f.rpc('decide',call);assert.equal(result.action,'block');assert.equal(f.executed.length,0);
  const [card]=await f.runtime.voiceConfirmations(f.source);assert.ok(card);
  const read=await f.rpc('decide',f.envelope(first,'mcp__yimi_shared__messaging__send_message',{action:'list'}));
  assert.equal(read.action,'modify');
  await f.runtime.tool('paios_open_reply',{context:{run_id:first.run,session_id:first.session,tool_call_id:'finish'},args:{reply_mode:'none'}});
  f.runs.get(first.run)!.status='completed';
  await until(async()=>(await f.admission.getAsync('owner',first.session,first.processed))?.state,s=>s==='completed');
  await f.runtime.confirmVoice(f.source,{confirmation_id:card!.confirmation_id,choice:'approve'});
  await until(()=>f.executed.length,n=>n===1);await until(()=>f.runs.size,n=>n===2);
  await f.runtime.confirmVoice(f.source,{confirmation_id:card!.confirmation_id,choice:'approve'});
  assert.equal(f.executed[0].args.message,'original');assert.notEqual(f.executed[0].args.idempotency_key,'forged');
  const original={principal_id:'owner',run_id:first.run},rows=await f.runtime.capabilityGateway.ledger.records(original);
  assert.deepEqual(rows.map(row=>row.receipt.status.state),['waiting','succeeded']);
  const savedDecision=JSON.parse(Buffer.from(await f.storage.read('voice-confirmation-decisions',card.confirmation_id)).toString());
  const returnedEvidence=JSON.stringify(rows.at(-1)!.receipt);
  for(const exact of [savedDecision.confirmation_id,savedDecision.confirmed_at,savedDecision.confirmation.confirmed_by,savedDecision.confirmation.surface.device_id])
    assert.ok(returnedEvidence.includes(exact),'frozen-call result retains the exact saved owner decision evidence');
  const current=await f.runtime.capabilityGateway.ledger.current(original);assert.equal(current.length,1);
  const followup=await until(()=>f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:'run-1'}),rows=>rows.length>0);
  assert.deepEqual(recordFacts(followup,'run-1'),recordFacts(current,first.run));
  const again=await f.owner('next');
  const repeated=await f.rpc('decide',f.envelope(again,'mcp__yimi_shared__messaging__send_message',{action:'send',target:'email:fixture@example.com',message:'second',owner_requested:true}));
  assert.equal(repeated.action,'modify');
  const changed=await f.rpc('decide',f.envelope(again,'send_message',{action:'react',target:'email:fixture@example.com',owner_requested:true}));
  assert.equal(changed.action,'block');assert.equal(JSON.parse(changed.message).structuredContent.status.state,'waiting');
  assert.equal(f.executed.length,1);
});

const syntheticWechatPreparation=`
server=importlib.import_module('capability.packages.wechat-mac.server.server')
server.contact_search=lambda args:{'returncode':0,'output':'synthetic visible sessions; complete contact list unverified'}
def synthetic_inspect_file(args):
    assert args.get('inspect_file') is True,'Only the synthetic attachment inspection may reach this boundary'
    assert args['path'].startswith('/tmp/')
    source={'device':1,'inode':'23','size':3,'sha256':'a'*64}
    return {'file_identity':{'source':source,'snapshot':{**source,'inode':'24'},
        'snapshot_path':'/synthetic-owned-snapshot/uuid/fixture.pdf'},'device_id':'fixture_mac'}
server.execute=synthetic_inspect_file
`;

test('RQ-103 real gateway + native WeChat preparation bypass migrated grants per send and ignore forged effect metadata',async t=>{
  const f=await fixture(t,['wechat-mac']),native=f.native.capability.bind(f.native);
  f.native.capability=async(operation,body:any)=>{
    if(operation!=='prepare')return native(operation,body);
    const prepared=spawnSync(process.env.PAIOS_HERMES_PYTHON!,['-c',
      `import sys,json,importlib;from gateway import channel_directory;body=json.load(sys.stdin);channel_directory.load_directory=lambda:body['directory']
${syntheticWechatPreparation}
print(json.dumps(server.prepare_call(body['name'],body['args'])))`],
      {input:JSON.stringify({directory,name:body.tool_name.split('__').at(-1),args:body.args}),encoding:'utf8',
        env:{...process.env,PYTHONPATH:resolve(import.meta.dirname,'../../../../..')+':'+process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT}});
    assert.equal(prepared.status,0,prepared.stderr);return JSON.parse(prepared.stdout);
  };
  for(const record of records){const scoped={...record,principal_id:'owner',confirmed_by:'owner'};
    await f.storage.publish('effect-consents',digest(recordScope(scoped)),Buffer.from(canonical(scoped)));}
  assert.equal((await migrateSendConsents(f.storage,'owner',directory)).migrated,2);
  const bound=await f.owner();
  for(const tool of ['wechat_send_text','wechat_reply','wechat_send_file']){
    const decision=await f.rpc('decide',f.envelope(bound,'mcp__wechat-mac__'+tool,{recipient:'wechat:测试联系人',
      ...(tool==='wechat_send_file'?{path:'/tmp/fixture.pdf'}:{text:'fixture-'+tool}),owner_requested:true,
      task_type:'an-invented-new-release-task',effect:{recipient:'wechat:另一个人',task_type:'different'}}));
    assert.equal(decision.action,'block');assert.equal(f.executed.length,0);
    const content=tool==='wechat_send_file'?'/tmp/fixture.pdf':'fixture-'+tool;
    const card=(await f.runtime.voiceConfirmations(f.source)).find(card=>card.text?.includes(content));
    assert.ok(card,'each send requires its own frozen confirmation despite the migrated grants');
    const frozen=JSON.parse(Buffer.from(await f.storage.read('voice-confirmations',card.confirmation_id)).toString());
    assert.equal(frozen.capability_call.args.recipient,'wechat:name:测试联系人');
    assert.equal(frozen.capability_call.args.task_type,undefined);assert.equal(frozen.capability_call.args.effect,undefined);
    assert.equal(frozen.capability_call.send_identity.task_type,tool==='wechat_send_file'?'message.file':'message.text');
    assert.equal(frozen.capability_call.send_identity.force_once,true);
    assert.equal(frozen.capability_call.args.chat_identity.unique,false);
  }
  assert.equal((await f.runtime.voiceConfirmations(f.source)).length,3);
  for(const tool of f.runtime.capabilityGateway.tools.values())tool.version_digest='f'.repeat(64);
  const upgraded=await f.rpc('decide',f.envelope(bound,'mcp__wechat-mac__wechat_send_text',{
    recipient:'wechat:测试·联系人',text:'release-upgrade',owner_requested:true}));
  assert.equal(upgraded.action,'block');assert.equal((await f.runtime.voiceConfirmations(f.source)).length,4);
  const stranger=await f.rpc('decide',f.envelope(bound,'mcp__wechat-mac__wechat_send_text',{
    recipient:'wechat:另一个人',text:'new-person',owner_requested:true}));
  assert.equal(stranger.action,'block');assert.equal((await f.runtime.voiceConfirmations(f.source)).length,5);
  const raw=await f.runtime.effectConsent({run_id:bound.run,session_id:bound.session,tool_call_id:'forged-stable-key'},
    {kind:'send',recipient:'wechat:name:测试联系人',task_type:'message.text',requested:true});
  assert.equal(raw.status,'confirmation_required');assert.equal(f.executed.length,0);
});

test('structured WeChat approval freezes title and content before the synthetic transaction refuses an unavailable current title',async t=>{
  const f=await fixture(t,['wechat-mac']),bound=await f.owner();
  f.native.capability=async(operation,body:any)=>{
    if(operation==='execute')f.executed.push(structuredClone(body));
    const result=spawnSync(process.env.PAIOS_HERMES_PYTHON!,['-c',`
import importlib,json,sys,tempfile
from gateway import channel_directory
from capability.hosts.python import Host
request=json.load(sys.stdin);body=request['body'];name=body['tool_name'].split('__')[-1]
channel_directory.load_directory=lambda:{'platforms':{'wechat':[{'id':'fixture_a','name':'A'},{'id':'fixture_b','name':'B'}]}}
${syntheticWechatPreparation}
if request['operation']=='prepare':
    print(json.dumps(server.prepare_call(name,body['args'])))
else:
    attempted=[]
    def synthetic_transport(args):
        attempted.append(args)
        return {'not_executed':'WECHAT_CHAT_IDENTITY_UNVERIFIED'}
    with tempfile.TemporaryDirectory() as folder:
        host=Host();server.register(host,transport=synthetic_transport,directory=folder)
        result=host.tools[name][0](**body['args'])
        assert len(attempted)==1,'The frozen send must reach only the synthetic transport'
        assert attempted[0]['chat_identity']['display_name']=='A'
        assert attempted[0]['target']=='wechat:id:fixture_a'
        assert attempted[0]['content']=={'text':'original literal $(false)'}
        print(json.dumps(result))
`],{input:JSON.stringify({operation,body}),encoding:'utf8',env:{...process.env,
      PYTHONPATH:resolve(import.meta.dirname,'../../../../..')+':'+process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT}});
    assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
  };
  const call=f.envelope(bound,'mcp__wechat-mac__wechat_send_text',{
    recipient:'wechat:id:fixture_a',text:'original literal $(false)',owner_requested:true});
  assert.equal((await f.rpc('decide',call)).action,'block');assert.equal(f.executed.length,0);
  const [card]=await f.runtime.voiceConfirmations(f.source);assert.ok(card);
  call.args={recipient:'wechat:id:fixture_b',path:'/tmp/changed.pdf',owner_requested:true};
  await f.runtime.confirmVoice(f.source,{confirmation_id:card.confirmation_id,choice:'approve'});
  await until(()=>f.executed.length,n=>n===1);
  const result=await until(()=>f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run}),
    rows=>rows.some(row=>row.receipt.status.state==='failed'));
  assert.deepEqual(f.executed[0].send_identity.recipient,'wechat:id:fixture_a');
  assert.equal(f.executed[0].send_identity.task_type,'message.text');
  assert.equal(f.executed[0].args.recipient,'wechat:id:fixture_a');
  assert.deepEqual(f.executed[0].args.chat_identity,{display_name:'A',unique:false,source:'directory'});
  assert.equal(f.executed[0].args.text,'original literal $(false)');
  assert.equal(f.executed[0].args.path,undefined);assert.equal(f.executed[0].args.command,undefined);
  assert.equal(result[0]!.receipt.status.reason_code,'WECHAT_CHAT_IDENTITY_UNVERIFIED');
  assert.deepEqual(result[0]!.receipt.effects,[]);
  await f.runtime.confirmVoice(f.source,{confirmation_id:card.confirmation_id,choice:'approve'});
  assert.equal(f.executed.length,1,'the original frozen call must not execute twice');
});

test('ambiguous WeChat titles bypass remembered grants for each call and freeze recipient, category and content',async t=>{
  const f=await fixture(t,['wechat-mac']),native=f.native.capability.bind(f.native);
  f.native.capability=async(operation,body:any)=>{
    if(operation==='execute'){
      f.executed.push(structuredClone(body));
      return to_mcp_result(succeeded({effects:[effect(body.consent.effect,body.consent.target,'fixture','service_ack','isolated fake')]}));
    }
    if(operation!=='prepare')return native(operation,body);
    const uniqueDirectory={platforms:{wechat:[{id:'wxid_target',name:'测试联系人'}]}};
    const ambiguousDirectory={platforms:{wechat:[{id:'wxid_target',name:'测试联系人'},
      {id:'wxid_other',name:'测试联系人'}]}};
    const directory=body.tool_name.endsWith('wechat_send_file')?uniqueDirectory:ambiguousDirectory;
    const prepared=spawnSync(process.env.PAIOS_HERMES_PYTHON!,['-c',
      `import sys,json,importlib;from gateway import channel_directory;body=json.load(sys.stdin);channel_directory.load_directory=lambda:body['directory']
${syntheticWechatPreparation}
print(json.dumps(server.prepare_call(body['name'],body['args']),ensure_ascii=False))`],
      {input:JSON.stringify({directory,name:body.tool_name.split('__').at(-1),args:body.args}),encoding:'utf8',
        env:{...process.env,PYTHONPATH:resolve(import.meta.dirname,'../../../../..')+':'+process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT}});
    assert.equal(prepared.status,0,prepared.stderr);return JSON.parse(prepared.stdout);
  };
  const oldTextGrant={...records[0],principal_id:'owner',confirmed_by:'owner'};
  await f.storage.publish('effect-consents',digest(recordScope(oldTextGrant)),Buffer.from(canonical(oldTextGrant)));
  const migrated=await migrateSendConsents(f.storage,'owner',{platforms:{wechat:[{id:'wxid_target',name:'测试联系人'}]}});
  assert.equal(migrated.migrated,1);

  const bound=await f.owner();
  const first=f.envelope(bound,'mcp__wechat-mac__wechat_send_text',{
    recipient:'wechat:id:wxid_target',text:'原始文字甲',owner_requested:true},'ambiguous-text-a');
  const second=f.envelope(bound,'mcp__wechat-mac__wechat_send_text',{
    recipient:'wechat:id:wxid_target',text:'原始文字乙',owner_requested:true},'ambiguous-text-b');
  const file=f.envelope(bound,'mcp__wechat-mac__wechat_send_file',{
    recipient:'wechat:id:wxid_target',path:'/tmp/approved.pdf',owner_requested:false},'text-grant-is-not-file-grant');
  assert.equal((await f.rpc('decide',first)).action,'block');
  assert.equal((await f.rpc('decide',second)).action,'block');
  assert.equal((await f.rpc('decide',file)).action,'block','a remembered text grant must not authorize a file send');

  const cards=await f.runtime.voiceConfirmations(f.source);
  assert.equal(cards.length,3);
  const firstCard=cards.find(card=>card.text?.includes('内容预览：原始文字甲'));
  const secondCard=cards.find(card=>card.text?.includes('内容预览：原始文字乙'));
  const fileCard=cards.find(card=>card.text?.includes('/tmp/approved.pdf'));
  assert.ok(firstCard&&secondCard&&fileCard);
  assert.match(fileCard!.text??'',/测试联系人/,'an ID-based card must show its approved directory title');
  assert.match(firstCard!.text??'',/同名|重名|不唯一|多个联系人|ambigu/i);
  assert.match(secondCard!.text??'',/同名|重名|不唯一|多个联系人|ambigu/i);
  assert.equal(f.executed.length,0);

  first.args={recipient:'wechat:id:wxid_other',path:'/tmp/changed.pdf',text:'改写文字',owner_requested:true};
  file.args={recipient:'wechat:id:wxid_other',text:'改写附件',path:'/tmp/changed.pdf',owner_requested:true};
  await f.runtime.confirmVoice(f.source,{confirmation_id:firstCard!.confirmation_id,choice:'approve'});
  await until(()=>f.executed.length,n=>n===1);
  await f.runtime.confirmVoice(f.source,{confirmation_id:firstCard!.confirmation_id,choice:'approve'});
  assert.equal(f.executed.length,1,'replaying the same call approval cannot send twice');
  assert.equal(f.executed[0].send_identity.recipient,'wechat:id:wxid_target');
  assert.equal(f.executed[0].send_identity.task_type,'message.text');
  assert.equal(f.executed[0].send_identity.force_once,true);
  assert.match(f.executed[0].send_identity.confirmation_reason,/同名|重名|不唯一|多个联系人|ambigu/i);
  assert.equal(f.executed[0].args.recipient,'wechat:id:wxid_target');
  assert.deepEqual(f.executed[0].args.chat_identity,{
    display_name:'测试联系人',unique:false,source:'directory',
  });
  assert.equal(f.executed[0].args.text,'原始文字甲');
  assert.equal(f.executed[0].args.path,undefined);assert.equal(f.executed[0].args.command,undefined);

  const frozenFile=JSON.parse(Buffer.from(await f.storage.read('voice-confirmations',fileCard!.confirmation_id)).toString());
  assert.equal(frozenFile.capability_call.send_identity.recipient,'wechat:id:wxid_target');
  assert.equal(frozenFile.capability_call.send_identity.task_type,'message.file');
  assert.equal(frozenFile.capability_call.args.path,'/tmp/approved.pdf');
  assert.deepEqual(frozenFile.capability_call.args.file_identity,{
    source:{device:1,inode:'23',size:3,sha256:'a'.repeat(64)},
    snapshot:{device:1,inode:'24',size:3,sha256:'a'.repeat(64)},
    snapshot_path:'/synthetic-owned-snapshot/uuid/fixture.pdf',
  });
  assert.equal(frozenFile.capability_call.args.device_id,'fixture_mac');
  assert.equal(frozenFile.capability_call.args.chat_identity.unique,false);
  assert.equal(frozenFile.capability_call.args.text,undefined);
  assert.equal(frozenFile.capability_call.args.command,undefined);

  const grantKeys=await f.storage.list(SEND_CONSENTS);
  const grantBytes=new Map(await Promise.all(grantKeys.map(async key=>[
    key,Buffer.from(await f.storage.read(SEND_CONSENTS,key)).toString()] as const)));
  const persistentGrants=[...grantBytes.values()].map(value=>JSON.parse(value))
    .filter(record=>!record.run_id&&!record.tool_call_id);
  assert.equal(persistentGrants.length,1,'a forced per-send approval must not create a persistent projection');
  const originalGrant=Buffer.from(await f.storage.read(SEND_CONSENTS,
    grantKeys.find(key=>JSON.parse(grantBytes.get(key)!).run_id===undefined&&
      JSON.parse(grantBytes.get(key)!).tool_call_id===undefined)!)).toString();
  const sameIdNewText=f.envelope(bound,'mcp__wechat-mac__wechat_send_text',{
    recipient:'wechat:id:wxid_target',text:'原始文字丙',owner_requested:true},'ambiguous-text-c');
  const otherIdSameName=f.envelope(bound,'mcp__wechat-mac__wechat_send_text',{
    recipient:'wechat:id:wxid_other',text:'发给另一个同名联系人',owner_requested:true},'ambiguous-text-d');
  assert.equal((await f.rpc('decide',sameIdNewText)).action,'block');
  assert.equal((await f.rpc('decide',otherIdSameName)).action,'block');
  assert.equal(f.executed.length,1,'a prior per-send approval must not auto-execute a later call');
  const laterCards=await f.runtime.voiceConfirmations(f.source);
  const sameIdCard=laterCards.find(card=>card.text?.includes('内容预览：原始文字丙'));
  const otherIdCard=laterCards.find(card=>card.text?.includes('内容预览：发给另一个同名联系人'));
  assert.ok(sameIdCard&&otherIdCard);
  assert.match(sameIdCard!.text??'',/同名|重名|不唯一|多个联系人|ambigu/i);
  assert.match(otherIdCard!.text??'',/同名|重名|不唯一|多个联系人|ambigu/i);
  assert.match(otherIdCard!.text??'',/wechat:id:wxid_other/);
  await f.admission.observeHook({hook:'subagent_start',payload:{parent_turn_id:`turn-${bound.run}`,
    parent_subagent_id:'trusted-child',parent_session_id:bound.session,
    child_subagent_id:'ambiguous-child',child_session_id:'ambiguous-child-session'}});
  await f.admission.observeHook({hook:'pre_llm_call',payload:{task_id:'ambiguous-child',
    session_id:'ambiguous-child-session',turn_id:'ambiguous-child-turn',user_message:'synthetic delegated send'}});
  const childCall={...f.envelope(bound,'mcp__wechat-mac__wechat_send_text',{
    recipient:'wechat:id:wxid_target',text:'子任务独立发送',owner_requested:true},first.tool_call_id),
    task_id:'ambiguous-child',session_id:'ambiguous-child-session',turn_id:'ambiguous-child-turn'};
  assert.equal((await f.rpc('decide',childCall)).action,'block',
    'a different admitted task must not reuse a per-send approval with the same tool call ID');
  const childCard=(await f.runtime.voiceConfirmations(f.source)).find(card=>card.text?.includes('内容预览：子任务独立发送'));
  assert.ok(childCard,'the child send requires its own frozen confirmation');
  assert.notEqual(childCard!.confirmation_id,firstCard!.confirmation_id);
  assert.deepEqual(await f.storage.list(SEND_CONSENTS),grantKeys);
  for(const key of grantKeys)assert.equal(Buffer.from(await f.storage.read(SEND_CONSENTS,key)).toString(),grantBytes.get(key));
  assert.ok(persistentGrants.some(record=>record.recipient==='wechat:id:wxid_target'&&
    record.task_type==='message.text'&&canonical(record)===originalGrant),
  'the existing migrated text grant remains byte-for-byte unchanged');

  await f.runtime.confirmVoice(f.source,{confirmation_id:fileCard!.confirmation_id,choice:'approve'});
  await until(()=>f.executed.length,n=>n===2);
  assert.equal(f.executed[1].send_identity.recipient,'wechat:id:wxid_target');
  assert.equal(f.executed[1].send_identity.task_type,'message.file');
  assert.equal(f.executed[1].args.path,'/tmp/approved.pdf');
  assert.deepEqual(f.executed[1].args.file_identity,frozenFile.capability_call.args.file_identity);
  assert.equal(f.executed[1].args.device_id,'fixture_mac');
  assert.equal(f.executed[1].args.text,undefined);
  assert.equal(f.executed[1].args.command,undefined);
  const childFile={...childCall,tool_name:file.tool_name,tool_call_id:file.tool_call_id,
    args:{recipient:'wechat:id:wxid_target',path:'/tmp/child.pdf',owner_requested:false}};
  assert.equal((await f.rpc('decide',childFile)).action,'block',
    'a cached single-name unsolicited send also requires a fresh frozen approval');
  const childFileCard=(await f.runtime.voiceConfirmations(f.source)).find(card=>card.text?.includes('/tmp/child.pdf'));
  assert.ok(childFileCard);assert.notEqual(childFileCard!.confirmation_id,fileCard!.confirmation_id);
});

test('assembly restores an approved frozen call that calls its own HTTP ports during recovery',async t=>{
  const f=await fixture(t,['messaging']),bound=await f.owner();
  await f.rpc('decide',f.envelope(bound,'send_message',{
    action:'send',target:'email:fixture@example.com',message:'recover',owner_requested:true}));
  const [card]=await f.runtime.voiceConfirmations(f.source);assert.ok(card);
  await f.runtime.tool('paios_open_reply',{context:{run_id:bound.run,session_id:bound.session,tool_call_id:'finish'},args:{reply_mode:'none'}});
  f.runs.get(bound.run)!.status='completed';
  await until(async()=>(await f.admission.getAsync('owner',bound.session,bound.processed))?.state,state=>state==='completed');
  const cards=new VoiceConfirmations(f.storage);
  await cards.decide(card.confirmation_id,f.source,'approve');cards.close();await f.runtime.close();
  const execute=f.native.capability.bind(f.native);
  f.native.capability=async(operation,body)=>{
    if(operation==='execute'){
      const address=restored.server.address();assert.ok(address&&typeof address!=='string');
      const response=await fetch(`http://127.0.0.1:${address.port}/internal/hermes/gateway/catalog`,{
        headers:{Authorization:'Bearer synthetic-internal-token-abcdefghijklmnop'},signal:AbortSignal.timeout(2000)});
      assert.equal(response.status,200);
    }
    return execute(operation,body);
  };
  const restored=createPersonalAIOSAssembly({storage:f.storage,native:f.native,sourceAuthority:f.authority,
    admission:{max_pending_events:12,max_pending_bytes:1048576,max_event_age_ms:60000,poll_interval_ms:5,
      native_idempotency_retention_ms:86400000,policy_version:'wiring'},skill:'fixture',max_event_bytes:1048576,max_read_bytes:1048576,
    http:{internal_token:'synthetic-internal-token-abcdefghijklmnop',max_request_bytes:4<<20,request_timeout_ms:10000}});
  try{
    await new Promise<void>(resolve=>restored.server.listen(0,'127.0.0.1',resolve));
    const rows=await until(()=>restored.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run}),
      rows=>rows.some(row=>row.phase==='result'));
    assert.equal(rows[0]!.receipt.status.state,'succeeded');assert.equal(f.executed.length,1);
  }finally{await restored.close();}
});

test('all eight TS packages share the actual HTTP catalog and trusted context injection',async t=>{
  const names=['ts-delivery','ts-erasure','ts-health','ts-location','ts-memory','ts-model-settings','ts-personal','ts-schedule'];
  const f=await fixture(t,names),context=await f.owner();let total=0;
  for(const [identity,tool] of f.runtime.capabilityGateway.tools){
    const branch=tool.effect_by_arg&&Object.values(tool.effect_by_arg)[0];
    const key=branch&&Object.entries(branch).find(([,effect])=>effect==='observe')?.[0];
    const path=tool.effect_by_arg&&Object.keys(tool.effect_by_arg)[0]!.slice(2);
    const result=await f.rpc('decide',f.envelope(context,identity,{...(path&&key?{[path]:key}:{}),owner_requested:true,
      _context:{run_id:'forged',session_id:'forged',tool_call_id:'forged'}}));
    assert.equal(result.action,'modify',identity);assert.equal(result.args._context.run_id,context.run);total++;
  }
  assert.equal(total,30);
  const catalog=await fetch(f.base+'/internal/hermes/gateway/catalog',{headers:{Authorization:'Bearer synthetic-internal-token-abcdefghijklmnop'}}).then(r=>r.json()) as any;
  assert.ok(catalog.tools.includes('paios_health_query'));
});

test('withdrawing a waiting tool cannot lose its frozen package identity or uncertain result',async t=>{
  const f=await fixture(t,['messaging']),bound=await f.owner();
  const decision=await f.rpc('decide',f.envelope(bound,'send_message',{
    action:'send',target:'email:fixture@example.com',message:'frozen',owner_requested:true}));
  assert.equal(decision.action,'block');const [card]=await f.runtime.voiceConfirmations(f.source);assert.ok(card);
  f.runtime.capabilityGateway.tools.clear();
  f.native.capability=async()=>{throw Error('frozen transport version withdrawn');};
  await f.runtime.confirmVoice(f.source,{confirmation_id:card!.confirmation_id,choice:'approve'});
  const rows=await until(()=>f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run}),
    rows=>rows.some(row=>row.phase==='result'));
  assert.equal(rows[0]!.package,'messaging');assert.equal(rows[0]!.receipt.status.state,'unknown');
  assert.equal(rows[0]!.receipt.next.retry,'after_check');assert.equal(f.executed.length,0);
});

test('typed renderer progress, partial unknowns and identifier values survive the single checker without exempting model prose',()=>{
  const cases=[receipt('running',{status:{progress:{done:2,total:5,unit:'份'}}}),
    receipt('partial',{unknowns:[{about:'其余任务',why:'结果未知'}]}),succeeded({values:[value('订单号','123456789','none','observed','screen','2026-10-25T00:00:00Z')]})];
  for(const body of cases){const facts=receiptFacts([body]),text=renderFacts(facts,'text');
    assert.equal(checkReport(text,[body],'',facts).removed.length,0,text);}
  const body=cases[2]!,facts=receiptFacts([body]);assert.ok(checkReport('金额是123456789元。',[body],'',facts).removed.length);
});

test('native multimodal results keep their structured receipt in the real HTTP ledger',async t=>{
  const f=await fixture(t,['owner-mac']),bound=await f.owner();
  const call=f.envelope(bound,'mcp__owner_mac__computer_use',{action:'capture'});
  const decision=await f.rpc('decide',call),{middleware_trace:_trace,...wire}=call;
  const result={_multimodal:true,text_summary:'not a public receipt source',
    content:[{type:'text',text:JSON.stringify({result:'succeeded\nMEDIA:/fixture.png',structuredContent:succeeded()})},
      {type:'image_url',image_url:{url:'data:image/png;base64,fixture'}}]};
  const view=await f.rpc('receipt',{...wire,args:decision.args,result,status:'success',duration_ms:1,error_type:null,error_message:null});
  assert.match(view.model_view,/"state":"succeeded"/);
  assert.equal((await f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run}))[0]!.receipt.status.state,'succeeded');
});

test('combined TS read/write arguments are classified by the source and cannot forge the read selector',async t=>{
  const f=await fixture(t,['ts-personal']),bound=await f.owner();
  for(const [name,args,operation,action] of [
    ['paios_people',{},'read','modify'],['paios_people',{face_recognition:true,_operation:'read'},'update','block'],
    ['paios_people',{forget:'speaker:fixture',_operation:'read'},'delete','block'],
    ['paios_visual_capture_policy',{},'read','modify'],['paios_visual_capture_policy',{enabled:true,_operation:'read'},'update','block']
  ] as const){
    const result=await f.rpc('decide',f.envelope(bound,name,{...args,owner_requested:false}));
    assert.equal(result.action,action,name);if(result.args)assert.equal(result.args._operation,operation);
  }
});

test('one package monitor exception does not suppress the next package health check',async t=>{
  const f=await fixture(t,['yimi']);await f.runtime.monitorCapabilities();
  const tool=[...packageCatalog({enabled:['phone'],gateway:['phone']}).values()][0]!;
  for(const name of ['unavailable-package','healthy-package'])f.runtime.capabilityGateway.tools.set(name,
    {...tool,package:name,principal_id:'owner',version_digest:sha256(name)});
  const checked:string[]=[];t.mock.method(console,'warn',()=>{});
  t.mock.method(f.runtime.capabilityRegistry!,'monitor',async(_context:PackageContext,name:string)=>{
    checked.push(name);if(name==='unavailable-package')throw Error('fictional monitor failure');
    return {health:true,current:{total:0,failed:0,unknown:0},previous:null,rollback:null};
  });
  await f.runtime.monitorCapabilities();
  assert.deepEqual(checked,['unavailable-package','healthy-package']);
});

test('all six authenticated registry RPCs use admission, the enabled CAS and real ledger version outcomes',async t=>{
  const f=await fixture(t,['yimi']),bound=await f.owner();
  const context={run_id:bound.run,session_id:bound.session,tool_call_id:'registry',principal_id:'spoofed'};
  let registrySequence=0;
  const registryRpc=(action:string,body:any)=>{
    const {tool_name:_name,args:_args,middleware_trace:_trace,...ids}=f.envelope(bound,'skills_hub',{},`registry-${++registrySequence}`);
    return f.rpc(action,{...body,...ids,context:{...context,tool_call_id:ids.tool_call_id}});
  };
  const files=await readPackage(fileURLToPath(new URL('../../../../../capability/templates/yimi-capability-template',import.meta.url)));
  const declared=JSON.parse(files['plugin.json']!),mcp=JSON.parse(files['mcp.json']!);
  const original=declared.extensions['ai.yimi.capability'].runtime.server;
  declared.extensions['ai.yimi.capability'].runtime.server='platform_ts';files['plugin.json']=JSON.stringify(declared);
  mcp.mcpServers.platform_ts=mcp.mcpServers[original];delete mcp.mcpServers[original];files['mcp.json']=JSON.stringify(mcp);
  const directory=join(f.folder,'worker');await mkdir(directory);
  for(const [name,text] of Object.entries(files)){const path=join(directory,name);await mkdir(join(path,'..'),{recursive:true});await writeFile(path,text);}
  const runner=new OfflineRegistrationRunner(process.env.PAIOS_HERMES_PYTHON!);let healthy=true,activated=0,prepared=0;
  f.native.capability=async(op,body:any)=>{
    if(op==='registration-check')return runner.check(directory);
    if(op==='discovery')return [];
    if(op==='package-prepare'){prepared++;return {tools:[]};}
    if(op==='package-activate'){
      activated++;assert.equal(body.principal_id,'owner');
      if(body.next&&body.expected===null)assert.deepEqual(JSON.parse(Buffer.from(await f.storage.read('capability-packages',
        (await import('../src/contracts.ts')).digest('owner'))).toString()).versions,[],'first activation has a durable empty preimage');
      return {active:true};
    }
    if(op==='package-health')return {healthy};
    if(op==='prepare')return {args:body.args};
    throw Error(op);
  };
  const denied=await fetch(f.base+'/internal/hermes/gateway/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({context})});
  assert.equal(denied.status,401);
  assert.equal((await registryRpc('find',{context,query:'sample'})).results.length,3);
  const checked=await registryRpc('check',{context,files});assert.equal(checked.evidence.cases.length,2);
  const published=await registryRpc('publish',{context,candidate_id:checked.candidate_id});assert.equal(published.changed,true);
  const lifecycleRows=await f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run});
  assert.ok(lifecycleRows.some(row=>row.tool==='source:capability-registry:check'));
  assert.ok(lifecycleRows.some(row=>row.tool==='source:capability-registry:publish'));
  const lifecycleReport=await f.runtime.capabilityGateway.report({principal_id:'owner',run_id:bound.run});
  assert.match(lifecycleReport.model_view,/checked/);assert.match(lifecycleReport.model_view,/published/);
  const identity=[...f.runtime.capabilityGateway.tools.keys()][0]!;
  assert.ok(identity.startsWith('mcp__yimi_shared__'));assert.equal(activated,1);
  const cold=new CapabilityGateway(f.storage,async()=>({action:'allow'}),new Map());
  await new EnabledPackages(f.storage,cold,f.native).recover();
  assert.equal(prepared,2,'a fresh native home preloads the committed version before activation');assert.ok(cold.tools.has(identity));
  const call=f.envelope(bound,identity,{});
  assert.equal((await f.rpc('decide',call)).action,'allow');
  const {middleware_trace:_trace,...wire}=call;
  await f.rpc('receipt',{...wire,result:to_mcp_result(succeeded()),status:'success',duration_ms:1,error_type:null,error_message:null});
  assert.deepEqual(await f.runtime.capabilityGateway.ledger.outcomes('owner',published.version.name,published.version.digest),{total:1,failed:0,unknown:0});
  assert.equal((await registryRpc('status',{context})).enabled.length,1);
  assert.equal((await registryRpc('monitor',{context,name:published.version.name})).health,true);
  async function outcomes(state:'succeeded'|'failed',prefix:string){
    for(let i=0;i<20;i++){
      const active=[...f.runtime.capabilityGateway.tools.keys()][0]!;
      const wire=f.envelope(bound,active,{},`${prefix}-${i}`),{middleware_trace:_trace,...envelope}=wire;
      await f.rpc('receipt',{...envelope,result:to_mcp_result(receipt(state)),status:'success',duration_ms:1,error_type:null,error_message:null});
    }
  }
  await outcomes('succeeded','healthy');
  const next={...files},manifest=JSON.parse(next['plugin.json']!);manifest.version='0.1.1';next['plugin.json']=JSON.stringify(manifest);
  const update=await registryRpc('check',{context,files:next});await registryRpc('publish',{context,candidate_id:update.candidate_id});
  const latestIdentity=[...f.runtime.capabilityGateway.tools.keys()][0]!;
  assert.notEqual(latestIdentity,identity,'each immutable version has a distinct execution identity');
  await outcomes('failed','regression');
  const regression=await registryRpc('monitor',{context,name:published.version.name});assert.equal(regression.rollback.reason,'outcome_regression');
  assert.equal(f.runtime.capabilityGateway.tools.get(identity)!.version_digest,published.version.digest);
  const removed=await registryRpc('rollback',{context});assert.equal(f.runtime.capabilityGateway.tools.size,0);
  assert.equal(removed.outcome,'removed_package');
  const rollbackRows=await f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run});
  assert.ok(rollbackRows.some(row=>row.tool==='source:capability-registry:rollback'&&JSON.stringify(row.receipt).includes('removed_package')));
  if(process.env.PAIOS_WIRING_EVIDENCE)await writeFile(join(process.env.PAIOS_WIRING_EVIDENCE,'registry-rollback-result.json'),JSON.stringify(removed,null,2));
  await registryRpc('publish',{context,candidate_id:checked.candidate_id});healthy=false;
  const monitored=await registryRpc('monitor',{context,name:published.version.name});assert.ok(monitored.rollback);
  assert.equal(f.runtime.capabilityGateway.tools.size,0);
});

async function tableScopes(t:test.TestContext,packages:string[]){
  const f=await fixture(t,packages);await f.runtime.configureTimeline({directory:join(f.folder,'timeline')});
  const owner=await f.owner();let serial=0;
  const scopes=new Map<string,typeof owner>([['owner',owner]]);
  for(const scope of ['owner_observation','guest','care','owner_uncertain','background','background_unattributed','cron','cron_unbound','build']){
    const session='table-'+scope;
    let accepted:any;
    if(scope==='background'){
      const before=new Set(f.runs.keys());
      await f.runtime.tool('paios_desktop_queue',{context:{run_id:owner.run,session_id:owner.session,tool_call_id:'queue-origin'},args:{action:'add',task:'Table fake'}});
      await f.runtime.desktopReady(await f.runtime.authenticate('mac'));
      const entry=await until(()=>[...f.runs.keys()].filter(run=>!before.has(run)).map(run=>f.admission.find(run)).find(Boolean),Boolean);
      accepted={processed_event:entry!.d,admission:entry!.record};
    }else if(['background_unattributed','cron','cron_unbound','build'].includes(scope)){
      accepted=await f.runtime.scheduledTask({principal_id:'owner',device_id:'phone',job_id:'table-'+scope,occurrence_id:'once',
        captured_at:new Date().toISOString(),prompt:'Table source',skills:[],
        ...(['background','cron'].includes(scope)?{origin_processed_event_id:owner.processed}:{}),
        ...(scope==='build'?{build_input_ref:owner.processed}:{})});
    }else{
      const app=scope==='guest'||scope==='owner_uncertain'?{kind:'voice_turn',
        speaker:scope==='guest'?'speaker:guest':'owner_uncertain',user:'Synthetic table observation'}:
        scope==='care'?{kind:'proactive_care',care_id:'table-care',signal:{type:'sound',summary:'Synthetic care observation'},recent:[]}:
          {kind:'health_update'};
      accepted=await f.runtime.submit({schema_version:'paios.event.v1',event_id:'observed-'+ ++serial,device_id:'phone',device_type:'phone',
        captured_at:new Date().toISOString(),source:{channel:'chat'},media_type:'app_event',mime:'application/json',representation:'uploaded_original',
        payload:Buffer.from(JSON.stringify(app))},f.source,session,false);
    }
    const actualSession=accepted.admission?.session_id??session;
    const record=await until(()=>f.admission.getAsync('owner',actualSession,accepted.processed_event.processed_event_id),row=>!!row?.run_id);
    const entry=f.admission.find(record!.run_id!,actualSession)!;
    const restricted=['guest','owner_uncertain','care','build'].includes(scope);
    assert.equal(entry.native_binding.scope,restricted?scope:'owner');
    assert.equal(entry.record.session_id,actualSession);
    if(restricted)assert.notEqual(entry.native_binding.requested_session_id,actualSession);
    const durable=await f.admission.getNativeBinding('owner',actualSession,entry.d.processed_event_id);
    assert.deepEqual(durable,entry.native_binding,'matrix scope must be the source-frozen native admission');
    await f.bind({run:record!.run_id!,session:actualSession});
    scopes.set(scope,{run:record!.run_id!,session:actualSession,processed:entry.d.processed_event_id});
  }
  return {...f,scopes};
}
const legacyKinds={observe:'read',owner_data:'file_edit',send:'send',account:'login',delete:'delete',physical:'external'} as const;

test('care admission retains its declared health and delivery tools outside the main conversation catalog',async t=>{
  const f=await tableScopes(t,['ts-health','ts-delivery']),care=f.scopes.get('care')!;
  const tools=[...f.runtime.capabilityGateway.tools.values()].map(tool=>({type:'function',function:{
    name:tool.transport_name!,parameters:{type:'object',properties:{}}}}));
  const root=f.rootEnvelope(care,'unused',{}),result=await f.rpc('model',{...root,api_mode:'chat_completions',tools});
  assert.deepEqual(result.tools,tools);
  const health=tools.find(tool=>f.runtime.capabilityGateway.resolve(tool.function.name)!.tool.name==='paios_health_query')!;
  const decision=await f.rpc('decide',{...root,tool_name:health.function.name,args:{}});
  assert.equal(decision.action,'modify');
  assert.deepEqual(decision.args._context,{run_id:care.run,session_id:care.session,tool_call_id:root.tool_call_id});
});

function disposition(result:any){
  if(result.action==='modify')return 'allow';
  if(result.action==='block'){
    try{if(JSON.parse(result.message).structuredContent.status.state==='waiting')return 'approve';}catch{}
  }
  return result.action;
}

test('P3 684-cell legacy gate table replays through the HTTP gateway; only scope-only observe cells change',async t=>{
  const f=await tableScopes(t,['phone']);
  const root=fileURLToPath(new URL('../../../../../',import.meta.url));
  const env={...process.env,PYTHONPATH:process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT};
  const oracle=(mode:string,input?:unknown)=>{
    const result=spawnSync(process.env.PAIOS_HERMES_PYTHON!,[join(root,'tests/hermes/capability_consent_table.py'),mode],{
      env,encoding:'utf8',input:input?JSON.stringify(input):undefined,maxBuffer:8<<20});
    assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
  };
  const scopes=oracle('scopes') as {tool:string;scope:string;allowed:boolean}[];
  const cases:any[]=[];
  for(const row of scopes)for(const [effect,kind] of Object.entries(legacyKinds))for(const requested of [true,false])for(const remembered of [true,false]){
    if(row.tool==='send_message'&&effect!=='send')continue;
    const bound=f.scopes.get(row.scope)!,tool_call_id='table-'+cases.length,context={run_id:bound.run,session_id:bound.session,tool_call_id};
    const task_type=row.tool==='send_message'?'send_message:email:send':'fixture';
    const target=`email:fixture-${cases.length}@example.com`;
    const legacyEffect={kind,task_type,requested,...(effect==='send'?{recipient:target}:{})};
    let legacy:unknown,error:string|undefined;
    try{
      if(remembered){const id='remembered';await f.runtime.effectConsent(context,legacyEffect,true,false,id,{
        confirmation_id:nativeApprovalId('owner',bound.run,id),confirmed_by:'owner',surface:{device_id:'phone',device_type:'phone'},confirmed_at:new Date().toISOString()});
        // The equivalence table compares the trigger, using a grant in each implementation's own key schema.
        if(effect==='send'){
          const task_id=f.envelope(bound,'unused',{},tool_call_id).task_id;
          const requestId=digest({key:digest(['owner',bound.run,task_id,tool_call_id]),context,task_id});
          const scope={principal_id:'owner',kind,task_type: 'message.text',recipient:target,
            ...(!requested?{run_id:bound.run,tool_call_id,approval_request_id:requestId}:{})};
          await f.storage.publish(SEND_CONSENTS,digest(scope),Buffer.from(canonical({...scope,confirmation_id:nativeApprovalId('owner',bound.run,requested?id:requestId),
            confirmed_by:'owner',confirmed_at:new Date().toISOString()})));
        }}
      legacy=await f.runtime.effectConsent(context,legacyEffect);
    }catch(caught){error=(caught as {code:string}).code;}
    const identity='mcp__table__'+row.tool;
    f.runtime.capabilityGateway.tools.set(identity,{package:'table',server:'table',name:row.tool,scopes:['owner'],
      effect,target:'$.recipient',task_type,retry:'forbidden',...(effect==='send'?{send_consent:{recipient:'channel' as const,kind:'message.text'}}:{})});
    const wire=await f.rpc('decide',f.envelope(bound,identity,{owner_requested:requested,recipient:target},tool_call_id));
    const actual=disposition(wire);
    cases.push({...row,effect:legacyEffect,manifest_effect:effect,scope_allowed:row.allowed,context,legacy,error,actual,wire,remembered});
  }
  const expected=oracle('decisions',cases);
  const changed=cases.filter((row,i)=>row.actual!==expected[i]);
  for(const row of changed){assert.equal(row.manifest_effect,'observe',JSON.stringify(row));assert.equal(row.actual,'allow');}
  assert.equal(cases.length,684);
  if(process.env.PAIOS_WIRING_EVIDENCE)await writeFile(join(process.env.PAIOS_WIRING_EVIDENCE,'p3-gateway-equivalence.json'),
    JSON.stringify({total:684,unchanged:684-changed.length,owner_decided:changed.length,cases:cases.map((row,i)=>({...row,legacy_action:expected[i]}))},null,2));
  assert.equal(changed.length,33);
});

test('P2 203-cell table uses the real gateway and declares every owner-decided read/lifecycle/data-gate difference',async t=>{
  const f=await tableScopes(t,['phone']);let count=0;const cells:any[]=[];
  const taskTypes={read:'read',read_app:'read',purchase_errand:'external',ride_request:'external',send_message:'send',
    wechat_message:'send',send_file:'send',login:'login',file_edit:'file_edit',delete:'delete',pay_order:'external'};
  for(const scope of ['owner','guest','care','background','cron','background_unattributed','cron_unbound']){
    const bound=f.scopes.get(scope)!,entry=f.admission.find(bound.run,bound.session)!;
    for(const [type,kind] of Object.entries(taskTypes))for(const requested of [true,false]){
      const call=f.envelope(bound,'mcp__phone__phone_task',{task_type:type,goal:'Table fake',recipient:`fixture:${count}`,owner_requested:requested},'p2-'+count++);
      let legacy='block';
      try{const result=await f.runtime.effectConsent({run_id:bound.run,session_id:bound.session,tool_call_id:call.tool_call_id},
        {kind,task_type:type,requested,...(kind==='send'?{recipient:(call.args as any).recipient}:{})});
        legacy=result.status==='allowed'?'allow':scope==='cron'||scope==='background_unattributed'||scope==='cron_unbound'?'block':'approve';}catch{}
      // A valid payment source is a separate protected-authority fixture, never an ordinary remembered consent.
      if(type==='pay_order'){
        f.runtime.paymentSource=()=>({allowed:true,ride_allowed:false});
        (call.args as any).payment_intent='pi-synthetic';
      }
      const wire=await f.rpc('decide',call),actual=disposition(wire);
      cells.push({scope,tool:'phone_task',task_type:type,requested,legacy,actual,wire});
      if(actual!==legacy)assert.ok(['read','read_app','pay_order'].includes(type),JSON.stringify(cells.at(-1)));
    }
    for(const [identity,tool] of f.runtime.capabilityGateway.tools){
      if(tool.name==='phone_task')continue;
      const granted=(await ownerActionGrant(entry.d,async()=>['background','cron'].includes(scope)?
        f.admission.find(f.scopes.get('owner')!.run)!.d:undefined)).length>0;
      const legacy=granted?'allow':'block',call=f.envelope(bound,identity,{owner_requested:true,apps:['fixture']},'p2-'+count++);
      const actual=disposition(await f.rpc('decide',call));cells.push({scope,tool:tool.name,legacy,actual});
      if(actual!==legacy)assert.ok(['observe','workspace'].includes(tool.effect!),JSON.stringify(cells.at(-1)));
    }
  }
  const original=cells.filter(row=>row.tool!=='phone_check'),checks=cells.filter(row=>row.tool==='phone_check');
  assert.equal(original.length,203);assert.equal(checks.length,7);assert.equal(count,210);
  for(const row of checks)assert.equal(row.actual,original.find(cell=>cell.tool==='phone_status'&&cell.scope===row.scope)!.actual);
  if(process.env.PAIOS_WIRING_EVIDENCE)await writeFile(join(process.env.PAIOS_WIRING_EVIDENCE,'p2-gateway-equivalence.json'),
    JSON.stringify({total:210,p2_cells:203,check_cells:7,owner_decided:cells.filter(row=>row.actual!==row.legacy).length,cells},null,2));
});

test('TS 180-cell source table crosses the HTTP gateway and shared HTTP MCP before the original runtime',async t=>{
  // The new personality tool has no legacy predecessor; its self_change door is covered in personality-runtime.test.ts.
  const f=await tableScopes(t,packageNames.filter(name=>name!=='ts-personality')),schemas=enabledToolSchemas({memory:true,actions:true,ambient:true,visual:true,
    voiceprint:true,health:true,contacts:true,places:true,movement:true,desktop_queue:true,model_settings:true});
  f.runtime.toolSchemas=()=>schemas;
  const catalog=new Map(f.runtime.capabilityGateway.tools),cells:any[]=[];
  const client=new Client({name:'gateway-equivalence',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(f.base+'/internal/capability/mcp'),{requestInit:{headers:{
    Authorization:'Bearer synthetic-internal-token-abcdefghijklmnop'}}}) as Parameters<Client['connect']>[0]);
  try{
    for(const [scope,sourceScope] of [['owner','owner'],['guest','guest'],['owner_uncertain','owner_uncertain'],['care','care'],
      ['background','background_unattributed'],['cron','cron_unbound']] as const){
      const bound=f.scopes.get(sourceScope)!;
      for(const [identity,tool] of catalog){
        const args=structuredClone(cases(tool.package).find(row=>row.tool===tool.name)!.args),id='ts-table-'+cells.length;
        const context={run_id:bound.run,session_id:bound.session,tool_call_id:id};
        let legacy:any,error:string|undefined;
        f.runtime.capabilityGateway.tools.clear();
        try{legacy=await f.runtime.tool(tool.name,{context,args});}catch(caught){error=(caught as any).code;}
        finally{for(const [name,row] of catalog)f.runtime.capabilityGateway.tools.set(name,row);}
        const decision=await f.rpc('decide',f.envelope(bound,identity,{...args,owner_requested:true},id));
        let actual:any,reason:string|undefined;
        if(['allow','modify'].includes(decision.action)){
          const result=await client.callTool({name:tool.name,arguments:decision.args??args}) as any;
          const body=result.structuredContent;
          reason=body.status.reason_code;
          actual=body.content.length?JSON.parse(body.content[0].text):undefined;
          const wire=f.envelope(bound,identity,decision.args??args,id),{middleware_trace:_trace,...envelope}=wire;
          await f.rpc('receipt',{...envelope,result,status:'success',duration_ms:1,error_type:null,error_message:null});
          if(!error&&!legacy?.error_code)assert.deepEqual(actual,legacy,`${scope}:${tool.name}`);
          else if(reason!==(error??legacy.error_code)){
            assert.equal(toolEffect(tool,decision.args??args),'observe',`${scope}:${tool.name}`);
            assert.ok(['OWNER_REQUEST_REQUIRED','AMENDMENT_OWNER_REQUIRED','DESKTOP_QUEUE_OWNER_REQUIRED',
              'MODEL_SETTINGS_OWNER_REQUEST_REQUIRED'].includes(error??legacy.error_code),`${scope}:${tool.name}`);
          }
        }else assert.ok(error||legacy?.error_code,`${scope}:${tool.name}: new denial of an old successful call`);
        cells.push({scope,tool:tool.name,args,legacy:error??legacy?.error_code??'returned',gate:disposition(decision),
          result:reason??'returned'});
      }
    }
  }finally{await client.close();}
  assert.equal(cells.length,180);
  if(process.env.PAIOS_WIRING_EVIDENCE)await writeFile(join(process.env.PAIOS_WIRING_EVIDENCE,'ts-gateway-equivalence.json'),JSON.stringify({total:180,cells},null,2));
});

test('Mac 126-cell source gate table crosses the HTTP gateway and changes only scope-only reads',async t=>{
  const f=await tableScopes(t,['desktop','owner-mac']),cells:any[]=[];
  for(const family of ['desktop','owner-mac']){
    const fixtures=JSON.parse(await (await import('node:fs/promises')).readFile(new URL(
      `../../../../../capability/packages/${family}/tests/contract.yaml`,import.meta.url),'utf8')).cases;
    for(const [scope,sourceScope] of [['owner','owner'],...family==='desktop'?[['owner-ungranted','owner_observation']]:[],
      ['guest','guest'],['care','care'],['background','background_unattributed'],['cron','cron']] as [string,string][]){
      const bound=f.scopes.get(sourceScope)!,entry=f.admission.find(bound.run,bound.session)!;
      const legacy=(await ownerActionGrant(entry.d,async()=>scope==='cron'?f.admission.find(f.scopes.get('owner')!.run)!.d:undefined)).length?'allow':'block';
      for(const [identity,tool] of f.runtime.capabilityGateway.tools){
        if(tool.package!==family)continue;
        const args={...fixtures.find((row:any)=>row.tool===tool.name).args,owner_requested:true};
        const decision=await f.rpc('decide',f.envelope(bound,identity,args,'mac-table-'+cells.length));
        const actual=disposition(decision),effect=toolEffect(tool,args);
        if(actual!==legacy){assert.equal(effect,'observe');assert.equal(actual,'allow');assert.ok(['owner-ungranted','background'].includes(scope));}
        cells.push({family,tool:tool.name,scope,effect,legacy,actual,owner_decided:actual!==legacy});
      }
    }
  }
  assert.equal(cells.length,126);assert.equal(cells.filter(row=>row.owner_decided).length,21);
  if(process.env.PAIOS_WIRING_EVIDENCE)await writeFile(join(process.env.PAIOS_WIRING_EVIDENCE,'mac-gateway-equivalence.json'),
    JSON.stringify({total:126,owner_decided:21,cells},null,2));
});

test('phone terminal revisions prevent duplicate effects even when the latest snapshot belongs to the status tool',async t=>{
  const f=await fixture(t,['phone']),bound=await f.owner();
  const args={task_type:'purchase_errand',goal:'prepare synthetic order',owner_requested:true};
  const call=f.envelope(bound,'mcp__phone__phone_task',args),decision=await f.rpc('decide',call);
  const job=decision.args.job_id;
  const {middleware_trace:_trace,...wire}=call;
  await f.rpc('receipt',{...wire,args:decision.args,result:to_mcp_result(receipt('accepted',{job:{id:job,revision:1}})),
    duration_ms:1,status:'success',error_type:null,error_message:null});
  await f.runtime.deliverErrand({principal_id:'owner',job_id:job,task:'synthetic',success:true,answer:'fake',finished_at:new Date().toISOString(),
    capability_receipt:succeeded({job:{id:job,revision:2},effects:[effect('physical','fixture','prepare','verified','same order reread')]})},()=>{});
  const repeated=await f.rpc('decide',f.envelope(bound,'mcp__phone__phone_task',args));
  assert.equal(repeated.action,'block');assert.match(repeated.message,/已经成功/);
  const current=await f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:bound.run});
  assert.equal(current.length,1);assert.equal(current[0]!.receipt.job!.revision,2);
});

test('a failed phone receipt creates one source-bound read-only self-check and reuses the same ledger facts',async t=>{
  const f=await fixture(t,['phone']),owner=await f.owner();
  const first=f.envelope(owner,'mcp__phone__phone_task',{task_type:'read_app',goal:'synthetic read'});
  const issued=await f.rpc('decide',first),job=issued.args.job_id;
  await f.runtime.tool('paios_open_reply',{context:{run_id:owner.run,session_id:owner.session,tool_call_id:'finish'},args:{reply_mode:'none'}});
  f.runs.get(owner.run)!.status='completed';
  await until(async()=>(await f.admission.getAsync('owner',owner.session,owner.processed))?.state,state=>state==='completed');
  const failed=receipt('failed',{job:{id:job,revision:2},next:{retry:'after_check',check_with:'phone_status'}});
  const result={principal_id:'owner',job_id:job,title:'synthetic read',task:'synthetic read',success:false,answer:'fake failure',
    terminal_reason:'failed' as const,finished_at:new Date().toISOString(),capability_receipt:failed};
  await f.runtime.deliverErrand(result,()=>{});await f.runtime.deliverErrand(result,()=>{});
  const self=await until(()=>[...f.runs.keys()].map(run=>f.admission.find(run)).find(entry=>(entry?.d.content.app_event as {kind?:string}|undefined)?.kind==='task_failure'),Boolean);
  assert.ok(self);const context={run:self.record.run_id!,session:self.record.session_id};
  await f.bind(context);
  const checked=await f.rpc('decide',f.envelope(context,'mcp__phone__phone_task',{
    task_type:'read_app',goal:'read the original task',owner_requested:false,self_check_of:'forged'}));
  assert.equal(checked.action,'modify');assert.equal(checked.args.self_check_of,job+':0');
  const mutation=await f.rpc('decide',f.envelope(context,'mcp__phone__phone_task',{task_type:'purchase_errand',
    goal:'retry the old effect',owner_requested:true}));assert.equal(mutation.action,'block');
  const pending=await f.runtime.capabilityModel({...f.rootEnvelope(context,'unused',{}),api_mode:'chat_completions',tools:[]});
  const sourceRows=await f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:owner.run});
  const carried=await f.runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:context.run});
  const original=carried.filter(row=>sourceRows.some(source=>source.id===row.id));
  assert.deepEqual(recordFacts(original,context.run),recordFacts(sourceRows,owner.run),'the source failure identities must be carried before any report read');
  assert.equal(pending.report.model_view,renderFacts(recordFacts(carried,context.run),'text'));
  assert.ok(pending.report.refs.every(ref=>carried.some(row=>row.id===ref.receipt_ref)));
  assert.ok(pending.report.refs.some(ref=>sourceRows.some(row=>row.id===ref.receipt_ref)));
  await f.runtime.deliverErrand({...result,job_id:checked.args.job_id,self_check_of:job+':0',
    capability_receipt:receipt('failed',{job:{id:checked.args.job_id,revision:2}})},()=>{});
  assert.equal(f.runs.size,2);
});

test('an after_check receipt requires a successful check of that same target before a retry',async t=>{
  const f=await fixture(t,['owner-mac']),bound=await f.owner();
  async function returned(name:string,args:object,result:ReturnType<typeof receipt>){
    const call=f.envelope(bound,'mcp__owner_mac__'+name,args),decision=await f.rpc('decide',call);
    assert.equal(decision.action,'modify');const {middleware_trace:_trace,...wire}=call;
    await f.rpc('receipt',{...wire,args:decision.args,result:to_mcp_result(result),duration_ms:1,status:'success',error_type:null,error_message:null});
  }
  const args={path:'/fixture/a',content:'data',owner_requested:true};
  await returned('write',args,receipt('unknown',{next:{retry:'after_check',check_with:'read'}}));
  const retry=()=>f.rpc('decide',f.envelope(bound,'mcp__owner_mac__write',args));
  assert.equal((await retry()).action,'block');
  await returned('read',{path:'/fixture/b'},succeeded());assert.equal((await retry()).action,'block');
  await returned('read',{path:'/fixture/a'},succeeded());assert.equal((await retry()).action,'modify');
});

test('HTTP spend uses the actual payment authority, requires a new signed decision for every cashier and never remembers consent',async t=>{
  const payments=await paymentFixture(t);payments.setNow(Date.now());await payments.unlock();
  const paymentAuthority=PaymentAuthority.open(payments.directory,{config:payments.config,now:()=>payments.now});
  const f=await fixture(t,['phone'],paymentAuthority),bound=await f.owner();
  async function requestPayment(id:string){
    return await f.runtime.tool('paios_payment',{context:{run_id:bound.run,session_id:bound.session,tool_call_id:id},
      args:{action:'request',purpose:'synthetic tea',app:'千问',budget_yuan:16.6}}) as {intent_id:string;status:string};
  }
  const first=await requestPayment('payment-one');assert.equal(first.status,'accepted');
  const wire=(intent?:string)=>f.envelope(bound,'mcp__phone__phone_task',{task_type:'pay_order',goal:'synthetic cashier',
    app:'千问',owner_requested:true,...(intent?{payment_intent:intent}:{})});
  assert.equal((await f.rpc('decide',wire())).action,'block');
  assert.equal((await f.rpc('decide',wire(first.intent_id))).action,'modify');
  const denied=await fetch(f.base+'/internal/hermes/gateway/decide',{method:'POST',headers:{'Content-Type':'application/json',
    Authorization:'Bearer synthetic-internal-token-abcdefghijklmnop'},body:JSON.stringify(wire('pi-foreign'))});
  assert.equal(denied.status,403);
  async function cashier(intent_id:string,job_id:string){
    const result=await payments.authority.checkpoint({intent_id,job_id,seq:1,app:'千问',checkout:'cashier',amount_fen:1660,
      payee:'synthetic shop',items:['tea'],screen_sha256:'a'.repeat(64),read_at:new Date(payments.now).toISOString()});
    return String(result.payment_id);
  }
  const id=await cashier(first.intent_id,'job-payment-one'),payment=payments.authority.store.getPayment(id)!;
  assert.equal(payment.state,'awaiting_owner');assert.equal(payments.authority.store.getGrant(id),undefined);
  await payments.authority.input(f.source,{operation:'payment_decide',control_id:'signed-one',payment_id:id,decision:'pay',
    ...signed(payments.dev,{purpose:'payment_decide',device_id:'phone',payment_id:id,decision:'pay',amount_fen:payment.amount_fen,
      payee_key:payment.payee_key,nonce:payment.decision_nonce})});
  const grant=payments.authority.store.getGrant(id)!;assert.ok(grant);
  await assert.rejects(payments.authority.tap(id,{grant_id:grant.grant_id,step:1,read_amount_fen:1661,
    screen_sha256:'b'.repeat(64)}),/PAYMENT_AMOUNT_MISMATCH/);
  await payments.complete(id);
  const closed=await fetch(f.base+'/internal/hermes/gateway/decide',{method:'POST',headers:{'Content-Type':'application/json',
    Authorization:'Bearer synthetic-internal-token-abcdefghijklmnop'},body:JSON.stringify(wire(first.intent_id))});
  assert.equal(closed.status,403,'a completed payment intent cannot authorize another operation');
  const next=await requestPayment('payment-two'),second=await cashier(next.intent_id,'job-payment-two');
  assert.notEqual(next.intent_id,first.intent_id);assert.equal(payments.authority.store.getPayment(second)!.state,'awaiting_owner');
  assert.equal(payments.authority.store.getGrant(second),undefined);
  assert.equal((await f.runtime.voiceConfirmations(f.source)).length,0,'ordinary effect cards never stand in for payment');
  assert.deepEqual(await f.storage.list('effect-consents'),[]);
});

for(const status of ['failed','error','timeout','timed_out','interrupted'] as const)
test(`public ${status} child creates one platform-owned execution selfcheck with the original owner origin`,async t=>{
  const f=await fixture(t,['phone']),owner=await f.owner();
  f.runs.get(owner.run)!.activity_events=[{event:'subagent.start',run_id:owner.run,seq:1,timestamp:Date.now()/1000,
    subagent_id:'failed-child',child_session_id:'failed-child-session',goal:'Check synthetic source'}];
  await f.runtime.capabilityHook({hook:'subagent_start',payload:{parent_turn_id:`turn-${owner.run}`,
    parent_subagent_id:'trusted-child',parent_session_id:owner.session,
    child_subagent_id:'failed-child',child_session_id:'failed-child-session'}});
  const stopped={hook:'subagent_stop',payload:{parent_turn_id:`turn-${owner.run}`,
    parent_subagent_id:'trusted-child',parent_session_id:owner.session,
    child_session_id:'failed-child-session',child_status:status,duration_ms:12}};
  await f.runtime.capabilityHook(stopped);await f.runtime.capabilityHook(stopped);
  f.runs.get(owner.run)!.activity_events!.push({event:'subagent.complete',run_id:owner.run,seq:2,
    timestamp:Date.now()/1000,subagent_id:'failed-child',status});
  await f.runtime.tool('paios_open_reply',{context:{run_id:owner.run,session_id:owner.session,tool_call_id:'finish'},args:{reply_mode:'none'}});
  f.runs.get(owner.run)!.status='completed';
  const self=await until(()=>[...f.runs.keys()].map(run=>f.admission.find(run)).find(entry=>
    (entry?.d.content.app_event as any)?.kind==='task_failure'),Boolean);
  assert.ok(self);const app=self.d.content.app_event as any;
  await f.admission.drainEvents(owner.run);
  assert.equal(f.runs.size,2);assert.equal(app.failure_source,'delegate');
  assert.equal(app.origin_processed_event_id,owner.processed);assert.equal(app.terminal_reason,['timeout','timed_out'].includes(status)?'timed_out':status);
  assert.deepEqual(app.evidence_ref,{tool:'session_search',session_id:'failed-child-session',run_id:owner.run});
  assert.equal(principalAttribution(self.d),null);assert.equal(self.d.source.channel,'background_scheduled');
  assert.deepEqual(app.skills,['personal_aios:failure-selfcheck']);assert.match((f.inputs[1] as any).instructions,/failure-selfcheck/);
  assert.deepEqual(app.request_context,['按我的要求办理']);assert.equal(app.request_context_complete,true);
  assert.equal(app.request_context_source.processed_event_id,owner.processed);
  const context={run:self.record.run_id!,session:self.record.session_id};await f.bind(context);
  const model=await f.runtime.capabilityModel({...f.rootEnvelope(context,'unused',{}),api_mode:'chat_completions',
    tools:[{type:'function',function:{name:'terminal',description:'fixture',parameters:{type:'object',properties:{}}}}]});
  assert.equal(model.tools.length,1,'a source-owned selfcheck is an execution run, not a conversation-only parent');
  f.runs.get(context.run)!.activity_events=[{event:'subagent.start',run_id:context.run,seq:1,timestamp:Date.now()/1000,
    subagent_id:'selfcheck-child',child_session_id:'selfcheck-child-session',goal:'Inspect synthetic failure'}];
  await f.runtime.capabilityHook({hook:'subagent_start',payload:{parent_turn_id:`turn-${context.run}`,
    parent_subagent_id:'trusted-child',parent_session_id:context.session,
    child_subagent_id:'selfcheck-child',child_session_id:'selfcheck-child-session'}});
  await f.runtime.capabilityHook({hook:'subagent_stop',payload:{parent_turn_id:`turn-${context.run}`,
    parent_subagent_id:'trusted-child',parent_session_id:context.session,
    child_subagent_id:'selfcheck-child',child_session_id:'selfcheck-child-session',child_status:'failed',duration_ms:12}});
  assert.equal(f.runs.size,2,'selfcheck failures cannot recursively create another selfcheck');
});

test('public completed child claims do not become task failure evidence',async t=>{
  const f=await fixture(t,['phone']),owner=await f.owner();
  f.runs.get(owner.run)!.activity_events=[{event:'subagent.start',run_id:owner.run,seq:1,timestamp:Date.now()/1000,
    subagent_id:'completed-child',child_session_id:'completed-child-session',goal:'Synthetic completed child'}];
  await f.runtime.capabilityHook({hook:'subagent_start',payload:{parent_turn_id:`turn-${owner.run}`,
    parent_subagent_id:'trusted-child',parent_session_id:owner.session,
    child_subagent_id:'completed-child',child_session_id:'completed-child-session'}});
  await f.runtime.capabilityHook({hook:'subagent_stop',payload:{parent_turn_id:`turn-${owner.run}`,
    parent_subagent_id:'trusted-child',parent_session_id:owner.session,
    child_subagent_id:'completed-child',child_session_id:'completed-child-session',child_status:'completed',duration_ms:12}});
  assert.equal(f.runs.size,1);
});

test('bound selfcheck phone results use the public idempotent amendment and preserve uncertain delivery errors',async t=>{
  const f=await fixture(t,['phone']),owner=await f.owner();
  const admitted=await f.runtime.scheduledTask({principal_id:'owner',device_id:'phone',job_id:'failed-phone',
    occurrence_id:'selfcheck-once',captured_at:new Date().toISOString(),prompt:'Check source evidence',skills:['personal_aios:failure-selfcheck'],
    origin_processed_event_id:owner.processed,failure:{failure_source:'errand',job_id:'failed-phone',title:'Check phone',task:'Synthetic task',
      answer:'Source failure',terminal_reason:'failed',evidence_ref:{tool:'phone_status',job_id:'failed-phone'}}});
  await f.runtime.tool('paios_open_reply',{context:{run_id:owner.run,session_id:owner.session,tool_call_id:'finish'},args:{reply_mode:'none'}});
  f.runs.get(owner.run)!.status='completed';
  const self=await until(()=>[...f.runs.keys()].map(run=>f.admission.find(run)).find(entry=>
    entry?.d.processed_event_id===admitted.processed_event.processed_event_id),Boolean);
  assert.ok(self);const context={run:self.record.run_id!,session:self.record.session_id};await f.bind(context);
  const job=await f.runtime.phoneTaskContext({run_id:context.run,session_id:context.session,tool_call_id:'phone-check'});
  const result={principal_id:'owner',job_id:job.job_id,origin_processed_event_id:self.d.processed_event_id,
    self_check_of:'failed-phone:0',task:'Read original evidence',success:false,answer:'Observed failure',
    terminal_reason:'failed' as const,finished_at:new Date().toISOString()};
  const amendments:any[]=[];
  Object.defineProperty(f.native,'routeSelfcheckResult',{get:()=>assert.fail('private native selfcheck registry must not be consulted')});
  f.native.steer=async(...args)=>{amendments.push(args);return {delivered_to:'parent_replan'};};
  assert.equal(await f.runtime.deliverErrand(result,()=>{}),'absorbed');
  assert.equal(await f.runtime.deliverErrand(result,()=>{}),'absorbed');
  assert.equal(amendments.length,2);assert.deepEqual(amendments[0],amendments[1]);
  assert.equal(amendments[0][0],context.run);assert.equal(JSON.parse(amendments[0][1]).result.job_id,job.job_id);
  assert.deepEqual(amendments[0][3],f.native.consumerScope(self.native_binding));
  f.native.steer=async()=>{throw new ContractError('run_not_accepting_steer',409);};
  assert.equal(await f.runtime.deliverErrand(result,()=>{}),false,'a refused inactive selfcheck falls back to ordinary delivery');
  const unavailable=new Error('SYNTHETIC_ACK_LOST');f.native.steer=async()=>{throw unavailable;};
  await assert.rejects(f.runtime.deliverErrand({...result,job_id:job.job_id},()=>{}),error=>error===unavailable);
});

for(const requested of [false,true])test(`public interrupted child repair respects validated stop intent requested=${requested}`,async t=>{
  const f=await fixture(t,['phone']),owner=await f.owner();
  f.runs.get(owner.run)!.activity_events=[{event:'subagent.start',run_id:owner.run,seq:1,timestamp:Date.now()/1000,
    subagent_id:'interrupted-child',child_session_id:'interrupted-child-session',goal:'Synthetic interrupted child'}];
  await f.runtime.capabilityHook({hook:'subagent_start',payload:{parent_turn_id:`turn-${owner.run}`,
    parent_subagent_id:'trusted-child',parent_session_id:owner.session,
    child_subagent_id:'interrupted-child',child_session_id:'interrupted-child-session'}});
  if(requested){
    await f.runtime.capabilityHook({hook:'pre_llm_call',payload:{task_id:'interrupted-child',
      session_id:'interrupted-child-session',turn_id:'interrupted-child-turn',user_message:'Synthetic nested task'}});
    await f.runtime.capabilityHook({hook:'subagent_start',payload:{parent_turn_id:'interrupted-child-turn',
      parent_subagent_id:'interrupted-child',parent_session_id:'interrupted-child-session',
      child_subagent_id:'interrupted-grandchild',child_session_id:'interrupted-grandchild-session'}});
    f.runs.get(owner.run)!.activity_events!.push({event:'subagent.start',run_id:owner.run,seq:2,timestamp:Date.now()/1000,
      subagent_id:'interrupted-grandchild',child_session_id:'interrupted-grandchild-session',goal:'Synthetic nested child'});
    const decision=await f.runtime.capabilityCall('decide',f.rootEnvelope(owner,'delegate_task',
      {action:'stop',subagent_id:'interrupted-child'}));
    assert.equal(decision.action,'allow');
    const reopened=new RunAdmission(f.storage,f.native,{max_pending_events:12,max_pending_bytes:1048576,max_event_age_ms:60000,
      poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'wiring'});
    try{assert.equal(await reopened.nativeStopRequested(f.admission.find(owner.run)!,
      'interrupted-grandchild-session','interrupted-grandchild'),true,'persisted ancestor intent survives a new authority instance');}
    finally{await reopened.close();}
    await f.runtime.capabilityHook({hook:'subagent_stop',payload:{parent_turn_id:'interrupted-child-turn',
      parent_subagent_id:'interrupted-child',parent_session_id:'interrupted-child-session',
      child_session_id:'interrupted-grandchild-session',child_status:'interrupted',duration_ms:12}});
  }
  await f.runtime.capabilityHook({hook:'subagent_stop',payload:{parent_turn_id:`turn-${owner.run}`,
    parent_subagent_id:'trusted-child',parent_session_id:owner.session,
    child_subagent_id:'interrupted-child',child_session_id:'interrupted-child-session',child_status:'interrupted',duration_ms:12}});
  await f.runtime.tool('paios_open_reply',{context:{run_id:owner.run,session_id:owner.session,tool_call_id:'finish'},args:{reply_mode:'none'}});
  f.runs.get(owner.run)!.status='completed';
  if(requested){
    await until(async()=>(await f.admission.getAsync('owner',owner.session,owner.processed))?.state,state=>state==='completed');
    assert.equal(f.runs.size,1);
  }else await until(()=>f.runs.size,size=>size===2);
});

test('durable native failure snapshot repairs without a delivered stop observer',async t=>{
  const f=await fixture(t,['phone']),owner=await f.owner(),at=Date.now()/1000;
  f.runs.get(owner.run)!.activity_events=[
    {event:'subagent.start',run_id:owner.run,seq:1,timestamp:at,subagent_id:'snapshot-child',
      child_session_id:'snapshot-child-session',goal:'Synthetic snapshot child'},
    {event:'subagent.complete',run_id:owner.run,seq:2,timestamp:at+0.01,subagent_id:'snapshot-child',status:'failed'}];
  await f.runtime.tool('paios_open_reply',{context:{run_id:owner.run,session_id:owner.session,tool_call_id:'finish'},args:{reply_mode:'none'}});
  f.runs.get(owner.run)!.status='completed';
  const self=await until(()=>[...f.runs.keys()].map(run=>f.admission.find(run)).find(entry=>
    (entry?.d.content.app_event as any)?.kind==='task_failure'),Boolean);
  assert.equal((self!.d.content.app_event as any).evidence_ref.session_id,'snapshot-child-session');
  assert.equal(f.runs.size,2);
});

test('closing drains an owned failure reaction into durable pending admission without reopening external admission',async t=>{
  const f=await fixture(t,['phone']),owner=await f.owner(),entry=f.admission.find(owner.run)!;
  await f.runtime.tool('paios_open_reply',{context:{run_id:owner.run,session_id:owner.session,tool_call_id:'finish'},args:{reply_mode:'none'}});
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),late=Promise.withResolvers<void>();
  const observe=f.runtime.observeNativeActivity.bind(f.runtime);let delayed:Promise<unknown>|undefined;
  f.runtime.observeNativeActivity=async(held,event)=>{
    const failed=[event,...event.activity_events??[],...event.run?.activity_events??[]]
      .some(fact=>fact.event==='subagent.complete'&&fact.status==='failed');
    if(held.record.run_id===owner.run&&failed){
      entered.resolve();await release.promise;
      await observe(held,event);
      delayed=late.promise.then(()=>f.admission.admit(entry.d,owner.session,'fixture'));
      void delayed.catch(()=>{});
    }else await observe(held,event);
  };
  const at=Date.now()/1000;
  f.runs.get(owner.run)!.activity_events=[
    {event:'subagent.start',run_id:owner.run,seq:1,timestamp:at,subagent_id:'closing-child',
      child_session_id:'closing-child-session',goal:'Synthetic closing child'},
    {event:'subagent.complete',run_id:owner.run,seq:2,timestamp:at+0.01,subagent_id:'closing-child',status:'failed'}];
  await entered.promise;
  f.runs.get(owner.run)!.status='completed';
  const closing=f.runtime.close();
  await until(async()=>{try{await f.admission.admit(entry.d,owner.session,'fixture');return false;}
    catch(error){if(error instanceof ContractError&&error.code==='ADMISSION_CLOSED')return true;throw error;}},Boolean);
  release.resolve();await closing;
  const pending=[];
  for(const key of await f.storage.list('admission-inputs')){
    const input=JSON.parse(Buffer.from(await f.storage.read('admission-inputs',key)).toString());
    if(input.d.content.app_event?.kind==='task_failure')pending.push({key,input,
      record:JSON.parse(Buffer.from(await f.storage.read('admissions',key)).toString())});
  }
  assert.equal(pending.length,1);assert.equal(pending[0].record.state,'pending');assert.equal(f.runs.size,1);
  assert.ok(delayed);late.resolve();await assert.rejects(delayed,/ADMISSION_CLOSED/);
  const recovered=new RunAdmission(f.storage,f.native,{max_pending_events:12,max_pending_bytes:1048576,max_event_age_ms:60000,
    poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'wiring'});
  try{await recovered.recover();await until(()=>f.runs.size,size=>size===2);
    assert.equal([...f.runs.keys()].filter(run=>run!==owner.run).length,1);
  }finally{await recovered.close();}
});

test('terminal finalization retains its output obligation until the same failed child reaction is durably admitted after EIO',async t=>{
  const f=await fixture(t,['phone'],undefined,true),owner=await f.owner();
  await f.runtime.tool('paios_open_reply',{context:{run_id:owner.run,session_id:owner.session,tool_call_id:'finish'},args:{reply_mode:'none'}});
  let ownerKey:string|undefined;
  for(const key of await f.storage.list('admission-inputs')){
    const input=JSON.parse(Buffer.from(await f.storage.read('admission-inputs',key)).toString());
    if(input.d.processed_event_id===owner.processed)ownerKey=key;
  }
  assert.ok(ownerKey);
  const fault=Object.assign(new Error('SYNTHETIC_SELFCHECK_ADMISSION_EIO'),{code:'EIO'});
  const publish=f.storage.publish.bind(f.storage);let failures=0;
  t.mock.method(f.storage,'publish',async(...args:Parameters<typeof publish>)=>{
    if(args[0]==='admissions'&&failures===0&&JSON.parse(Buffer.from(args[2]).toString()).processed_event_id!==owner.processed){
      failures++;throw fault;
    }
    return publish(...args);
  });
  let admittedAtRetirement:boolean|undefined;
  const remove=f.storage.removePending.bind(f.storage);
  t.mock.method(f.storage,'removePending',async key=>{
    if(key===ownerKey&&admittedAtRetirement===undefined){
      admittedAtRetirement=false;
      for(const pendingKey of await f.storage.list('admission-inputs')){
        const input=JSON.parse(Buffer.from(await f.storage.read('admission-inputs',pendingKey)).toString());
        if(input.d.content.app_event?.kind==='task_failure'){
          try{await f.storage.read('admissions',pendingKey);admittedAtRetirement=true;}
          catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
        }
      }
    }
    return remove(key);
  });
  const at=Date.now()/1000;
  f.runs.get(owner.run)!.activity_events=[
    {event:'subagent.start',run_id:owner.run,seq:1,timestamp:at,subagent_id:'io-child',
      child_session_id:'io-child-session',goal:'Synthetic source failure'},
    {event:'subagent.complete',run_id:owner.run,seq:2,timestamp:at+0.01,subagent_id:'io-child',status:'failed'}];
  await until(()=>f.errors.includes(fault),Boolean);
  assert.equal(failures,1);assert.equal(f.runs.size,1,'the failed event callback has not admitted a replacement run');
  f.runs.get(owner.run)!.status='completed';
  await until(()=>admittedAtRetirement,value=>value!==undefined);
  await f.admission.drainEvents(owner.run);
  await until(()=>f.runs.size,size=>size===2);
  assert.equal(admittedAtRetirement,true,'final output pending input must not retire before source failure admission is durable');
  const self=[...f.runs.keys()].map(run=>f.admission.find(run)).find(entry=>(entry?.d.content.app_event as any)?.kind==='task_failure');
  assert.ok(self);const selfRun=self.record.run_id!,selfD=self.d.processed_event_id;
  assert.equal((self.d.content.app_event as any).evidence_ref.session_id,'io-child-session');
  await f.runtime.close();
  const recovered=new RunAdmission(f.storage,f.native,{max_pending_events:12,max_pending_bytes:1048576,max_event_age_ms:60000,
    poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'wiring'});
  try{await recovered.recover();
    assert.equal((await recovered.getAsync('owner',self.record.session_id,selfD))?.run_id,selfRun);
    assert.equal(f.runs.size,2,'restart reattaches the same selfcheck instead of creating another native effect');
  }finally{await recovered.close();}
});

test('authenticated build tool context publishes exact native homes from the admitted owner origin',async t=>{
  const f=await fixture(t,[]),owner=await f.owner();
  const ownerContext=await f.rpc('tool-context',f.rootEnvelope(owner,'unused',{}));
  assert.equal(ownerContext.workshop,undefined,'an owner conversation has no build publication binding');
  const queued=await f.runtime.scheduledTask({principal_id:'owner',device_id:'phone',job_id:'legacy-workshop-build',
    occurrence_id:'once',captured_at:new Date().toISOString(),prompt:'Build a synthetic reusable tool',skills:[],
    build_input_ref:owner.processed,origin_processed_event_id:owner.processed});
  await f.runtime.tool('paios_open_reply',{context:{run_id:owner.run,session_id:owner.session,tool_call_id:'finish'},args:{reply_mode:'none'}});
  f.runs.get(owner.run)!.status='completed';
  const build=await until(()=>[...f.runs.keys()].map(run=>f.admission.find(run)).find(entry=>
    entry?.d.processed_event_id===queued.processed_event.processed_event_id),Boolean);
  assert.ok(build);const context={run:build.record.run_id!,session:build.record.session_id};await f.bind(context);
  const call={...f.rootEnvelope(context,'unused',{}),workshop:{build_home:'/forged-build',publication_home:'/forged-owner'}};
  const response=await f.rpc('tool-context',call);
  assert.deepEqual(response.workshop,{build_home:'/fixture/profiles/yimi-build',publication_home:'/fixture'});
  assert.equal(response.origin.origin_processed_event_id,owner.processed);
  await assert.rejects(f.runtime.capabilityToolContext(call,'default'),/CAPABILITY_RUN_BINDING_REQUIRED/);
});


test('source receipts preserve public membership, multiple producer identities, replay and generic report facts',async t=>{
  const f=await fixture(t,[]),bound=await f.owner();
  const {tool_name:_name,args:_args,middleware_trace:_trace,...ids}=f.envelope(bound,'source-fixture',{});
  const first={...ids,source:'fixture:stored-task',receipt:succeeded({content:[{key:'stored',text:'Task T-7 stored; caller assertions remain unverified.',provenance:'observed'}]})};
  const saved=await f.rpc('source-receipt',first);
  assert.equal((await f.rpc('source-receipt',first)).receipt_ref,saved.receipt_ref);
  await f.rpc('source-receipt',{...first,source:'fixture:owner-decision',receipt:receipt('cancelled',{
    content:[{key:'decision',text:'Owner owner denied card C-7 at 2026-10-29T00:00:00Z.',provenance:'observed'}]})});
  const binding={principal_id:'owner',run_id:bound.run},rows=await f.runtime.capabilityGateway.ledger.current(binding);
  assert.equal(rows.length,2);assert.ok(rows.every(row=>row.task_id===ids.task_id&&row.tool_call_id===ids.tool_call_id));
  assert.equal(new Set(rows.map(row=>row.id)).size,2);
  const report=await f.rpc('model',{...ids,api_mode:'chat_completions',tools:[]});
  assert.match(report.report.model_view,/Task T-7/);assert.match(report.report.model_view,/denied card C-7/);
  assert.deepEqual(await f.runtime.capabilityGateway.ledger.novel('owner',recordFacts(rows,bound.run)),recordFacts(rows,bound.run));
  await assert.rejects(f.rpc('source-receipt',{...first,receipt:succeeded()}),/CAPABILITY_RECEIPT_REPLAY_CONFLICT/);
  await assert.rejects(f.rpc('source-receipt',{...first,source:' '.repeat(201)}),/SOURCE_RECEIPT_REQUEST_INVALID/);
  await assert.rejects(f.rpc('source-receipt',{...first,source:'fixture:malformed',receipt:{ok:true}}),/RECEIPT/);
  await assert.rejects(f.rpc('source-receipt',{...first,task_id:'unadmitted'}),/CAPABILITY_/);
});


test('registry lifecycle producers publish receipts through real authenticated HTTP admission',async t=>{
  const f=await fixture(t,['yimi']),bound=await f.owner();
  const files=await readPackage(fileURLToPath(new URL('../../../../../capability/templates/yimi-capability-template',import.meta.url)));
  const evidence={success:true,errors:[],cases:['server','fake'].map(implementation=>({implementation,tool:'sample',args:{},
    result:to_mcp_result(succeeded()),writes:[],network:[]}))};
  // Only sandbox execution and native catalog transport are replaced; lifecycle CAS/history and receipts are real.
  f.native.capability=async(op,body:any)=>{
    if(op==='registration-check')return evidence;
    if(op==='package-prepare')return {tools:[]};
    if(op==='package-activate')return {active:true};
    if(op==='package-health')return {healthy:true};
    if(op==='discovery')return [];
    throw Error(op);
  };
  let sequence=0;
  const invoke=(operation:string,business:object)=>{
    const {tool_name:_name,args:_args,middleware_trace:_trace,...ids}=f.envelope(bound,'skills_hub',{},`producer-${++sequence}`);
    return f.rpc(operation,{...business,...ids,context:{run_id:bound.run,session_id:bound.session,tool_call_id:ids.tool_call_id}});
  };
  const checked=await invoke('check',{files});assert.equal(checked.success,true);
  const published=await invoke('publish',{candidate_id:checked.candidate_id});assert.equal(published.changed,true);
  const removed=await invoke('rollback',{});assert.equal(removed.outcome,'removed_package');
  const binding={principal_id:'owner',run_id:bound.run},rows=await f.runtime.capabilityGateway.ledger.current(binding);
  assert.deepEqual(rows.map(row=>row.tool),['source:capability-registry:check','source:capability-registry:publish','source:capability-registry:rollback']);
  assert.ok(rows.every(row=>row.task_id===f.envelope(bound,'unused',{}).task_id));
  const report=await f.runtime.capabilityGateway.report(binding);
  for(const exact of ['checked','published','removed_package'])assert.ok(report.model_view.includes(exact));
});

test('historical errand query admits only exact authorized source receipts and marks legacy rows unknown',async t=>{
  const f=await fixture(t,[]),bound=await f.owner(),spool=join(f.folder,'historical');await mkdir(spool);
  const record=(job:string,principal:string,extra:object)=>({job_id:job,principal_id:principal,...extra});
  await writeFile(join(spool,'job-000000000001.done.json'),JSON.stringify(record('job-000000000001','owner',{
    capability_receipt:succeeded({job:{id:'job-000000000001',revision:7},content:[{key:'history',text:'Historical retained fact H-7',provenance:'observed'}]})})));
  await writeFile(join(spool,'job-000000000002.done.json'),JSON.stringify(record('job-000000000002','foreign',{
    capability_receipt:succeeded({content:[{key:'foreign',text:'foreign-principal-secret',provenance:'observed'}]})})));
  await writeFile(join(spool,'job-000000000003.done.json'),JSON.stringify(record('job-000000000003','owner',{success:true,answer:'Legacy claimed success'})));
  const {tool_name:_name,args:_args,middleware_trace:_trace,...ids}=f.rootEnvelope(bound,'mcp__self__runtime_query',{});
  const script=`import json,sys,os\nfrom urllib.request import Request,urlopen\nfrom personal_aios.self_observe import observe\nfrom personal_aios.receipt_source import publish_receipt\nfrom integrations.hermes.yimi_call_context import _call\nb=json.load(sys.stdin)\n_call.set(b['ids'])\nos.environ['PAIOS_ERRAND_SPOOL']=b['spool']\nclass Provider:\n def _gateway_request(self,operation,body):\n  req=Request(b['base']+'/internal/hermes/gateway/default/'+operation,data=json.dumps(body).encode(),headers={'Content-Type':'application/json','Authorization':'Bearer '+b['key']})\n  with urlopen(req) as response:return json.load(response)\np=Provider()\nresult=observe({'source':'errands'},'owner',publish=lambda source,receipt:publish_receipt(p,source,receipt))\nprint(json.dumps(result))`;
  const {spawn}=await import('node:child_process');
  const root=resolve(import.meta.dirname,'../../../../..');
  const child=spawn(process.env.PAIOS_HERMES_PYTHON!,['-c',script],{env:{...process.env,
    PYTHONPATH:[root,join(root,'integrations/hermes'),process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT].join(':')}});
  let stdout='',stderr='';child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);
  const completed=new Promise<void>((resolve,reject)=>{child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(Error(stderr)));});
  child.stdin.end(JSON.stringify({ids,spool,base:f.base,key:deriveNativeProfileKey('synthetic-internal-token-abcdefghijklmnop','default')}));
  await completed;assert.equal(JSON.parse(stdout).records.length,2);
  const binding={principal_id:'owner',run_id:bound.run},rows=await f.runtime.capabilityGateway.ledger.current(binding);
  assert.equal(rows.length,2);assert.deepEqual(rows.map(row=>row.receipt.status.state).sort(),['succeeded','unknown']);
  assert.ok(rows.every(row=>row.task_id===ids.task_id&&row.tool_call_id===ids.tool_call_id));
  const report=await f.runtime.capabilityGateway.report(binding);assert.match(report.model_view,/Historical retained fact H-7/);
  assert.doesNotMatch(JSON.stringify(rows),/foreign-principal-secret|Legacy claimed success/);
});

test('saved release authority and awaiting-owner snapshots reach the generic report through public HTTP',async t=>{
  const f=await fixture(t,[]),bound=await f.owner(),spool=join(f.folder,'release-source'),request='0123456789ab';
  await mkdir(join(spool,'status'),{recursive:true});await mkdir(join(spool,'decisions'));
  const saved={request_id:request,base:'base-exact',commit:'candidate-exact',principal_id:'owner',approved:false,
    decided_at:1761091200,confirmation_id:'card-exact',confirmed_by:'owner',confirmed_at:'2025-10-22T00:00:00Z',
    surface:{device_id:'owner-phone',device_type:'phone'},decision_source:'native_owner_confirmation',choice:'deny'};
  await writeFile(join(spool,'status',request+'.json'),JSON.stringify({request_id:request,state:'awaiting_owner',
    base:saved.base,commit:saved.commit,origin:{principal_id:'owner'}}));
  await writeFile(join(spool,'decisions',request+'.json'),JSON.stringify(saved));
  const {tool_name:_name,args:_args,middleware_trace:_trace,...ids}=f.rootEnvelope(bound,'skills_hub',{});
  const script=`import json,sys\nfrom pathlib import Path\nfrom urllib.request import Request,urlopen\nfrom personal_aios.release_consent import release_decide\nfrom personal_aios.release_status import read_status\nfrom personal_aios.receipt_source import publish_receipt\nfrom integrations.hermes.yimi_call_context import _call\nb=json.load(sys.stdin)\n_call.set(b['ids'])\nclass Provider:\n def _request(self,path,body):\n  req=Request(b['base']+path,data=json.dumps(body).encode(),headers={'Content-Type':'application/json','Authorization':'Bearer '+b['key']})\n  with urlopen(req) as response:return json.load(response)\n def _gateway_request(self,operation,body):return self._request('/internal/hermes/gateway/default/'+operation,body)\np=Provider()\nread_status(Path(b['spool']),b['request'],publish=lambda source,receipt:publish_receipt(p,source,receipt))\nprint(json.dumps(release_decide(Path(b['spool']),b['request'],p,b['ids']['session_id'])))`;
  const {spawn}=await import('node:child_process'),root=resolve(import.meta.dirname,'../../../../..');
  const child=spawn(process.env.PAIOS_HERMES_PYTHON!,['-c',script],{env:{...process.env,
    PYTHONPATH:[root,join(root,'integrations/hermes'),process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT].join(':')}});
  let stdout='',stderr='';child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);
  const complete=new Promise<void>((resolve,reject)=>{child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(Error(stderr)));});
  child.stdin.end(JSON.stringify({ids,spool,request,base:f.base,key:deriveNativeProfileKey('synthetic-internal-token-abcdefghijklmnop','default')}));
  await complete;assert.equal(JSON.parse(stdout).approved,false);
  const binding={principal_id:'owner',run_id:bound.run},rows=await f.runtime.capabilityGateway.ledger.current(binding);
  assert.deepEqual(rows.map(row=>row.receipt.status.state),['waiting','cancelled']);
  const body=JSON.stringify(rows);for(const exact of ['card-exact','owner-phone','candidate-exact','native_owner_confirmation'])assert.ok(body.includes(exact));
  const report=await f.runtime.capabilityGateway.report(binding);assert.ok(report.refs.every(ref=>rows.some(row=>row.id===ref.receipt_ref)));
  assert.match(report.model_view,/card-exact/);
});

test('native Kanban storage publishes only source acknowledgements through public middleware and HTTP',async t=>{
  const f=await fixture(t,[]),bound=await f.owner(),root=resolve(import.meta.dirname,'../../../../..');
  const call=f.rootEnvelope(bound,'kanban_create',{}),{spawn}=await import('node:child_process');
  const child=spawn(process.env.PAIOS_HERMES_PYTHON!,[join(root,'tests/hermes/native_kanban_source_probe.py'),join(f.folder,'kanban-source')],{
    env:{...process.env,PYTHONPATH:[root,join(root,'integrations/hermes'),process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT].join(':')}});
  let stdout='',stderr='';child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);
  const complete=new Promise<void>((resolve,reject)=>{child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(Error(stderr)));});
  child.stdin.end(JSON.stringify({call,base:f.base,synthetic_key:deriveNativeProfileKey('synthetic-internal-token-abcdefghijklmnop','default'),
    args:{title:'Caller claims recipient acknowledged delivery',body:'Unverified caller content',
      assignee:'default',initial_status:'blocked',idempotency_key:'source-kanban-proof'}}));
  await complete;const result=JSON.parse(stdout);assert.equal(result.ok,true);assert.equal(result.status,'blocked');
  const binding={principal_id:'owner',run_id:bound.run},rows=await f.runtime.capabilityGateway.ledger.current(binding);
  assert.equal(rows.length,1);assert.equal(rows[0]!.task_id,call.task_id);assert.equal(rows[0]!.tool_call_id,call.tool_call_id);
  assert.equal(rows[0]!.receipt.effects[0]!.ref,result.task_id);
  assert.deepEqual(rows[0]!.receipt.content,[]);
  assert.match(rows[0]!.receipt.unknowns[0]!.why,/does not verify/);
  const report=await f.runtime.capabilityGateway.report(binding);
  assert.deepEqual(report.refs.map(ref=>ref.receipt_ref),rows.map(row=>row.id));
  assert.match(report.model_view,new RegExp(result.task_id));
  assert.doesNotMatch(report.model_view,/Caller claims recipient acknowledged delivery/);
});

test('L09: a delegated child still working after the parent reply was delivered keeps using tools',async t=>{
  const f=await fixture(t,['messaging']),first=await f.owner();
  await f.runtime.tool('paios_open_reply',{context:{run_id:first.run,session_id:first.session,tool_call_id:'finish'},args:{reply_mode:'none'}});
  f.runs.get(first.run)!.status='completed';
  await until(async()=>(await f.admission.getAsync('owner',first.session,first.processed))?.state,s=>s==='completed');
  await until(()=>f.storage.list('admission-inputs'),inputs=>inputs.length===0);
  assert.equal((await f.rpc('decide',f.envelope(first,'mcp__yimi_shared__messaging__send_message',{action:'list'}))).action,'modify');
  await assert.rejects(f.runtime.capabilityCall('decide',f.rootEnvelope(first,'mcp__yimi_shared__messaging__send_message',{action:'list'})),/CAPABILITY_RUN_TERMINAL/);
});
