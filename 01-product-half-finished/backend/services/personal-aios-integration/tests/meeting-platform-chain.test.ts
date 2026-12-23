import {scope} from './support/harness.ts';
import {succeeded} from '../../../../../capability/sdk/ts/receipt.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {meetingFixture} from './meeting-fixture.ts';
import {CapabilityGateway,type GatewayCall,type GatewayBinding} from '../src/capability/gateway.ts';
import {packageCatalog} from '../src/capability/packages.ts';
import {CapabilityConfirmations} from '../src/capability/consent/confirmation.ts';
import type {FrozenCall} from '../src/capability/consent/call.ts';
import {VoiceConfirmations} from '../src/voiceprint/confirmation.ts';
import {decideSend} from '../src/capability/send-consent.ts';
import {ActivityProjection} from '../src/activity.ts';
import {carryMeetingReceipts,meetingRuns} from '../src/meeting/history.ts';
import {WorkRecords,runWorkId} from '../src/work-record.ts';
import {PersonalAIOSRuntime,RunAdmission} from './native-source-fixture.ts';
import {waitForCondition as until} from './native-run-stream-fixture.ts';
import {PosixStorage} from '../src/storage.ts';
import {EVENT_SCHEMA,canonical,digest,sha256} from '../src/contracts.ts';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recordFacts} from '../src/capability/renderer.ts';
import {presentationResult} from '../../../phase0/gateway/src/presentation-relay.ts';
import {validatePresentationInput} from '../src/presentation-validate.ts';
import {UnifiedIngress} from '../src/ingress.ts';
import {RawArchive} from '../src/archive.ts';
import {OutputAuthority} from '../src/output.ts';
import {DashScopeTts} from '../src/tts.ts';
import {fakeQwenConfiguration,fakeTtsConfiguration} from './speech-fixture.ts';

const root=new URL('../../../../../',import.meta.url).pathname;
test('Full chain: owner-selected package edit → exact relay fake → ledger/page card → next-run evidence',async t=>{
  const f=await meetingFixture(t);const invoke=f.ports.invoke;
  f.ports.invoke=async(binding,action,args,signal)=>{validatePresentationInput(action,args,binding,f.now());
    return presentationResult(action,args,JSON.parse(JSON.stringify(await invoke(binding,action,args,signal))));};
  const server=createServer(async(req,res)=>{try{
    assert.equal(req.url,'/internal/meeting/call');assert.equal(req.headers.authorization,'Bearer demo-only-token');
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString());
    assert.deepEqual(body.args.context,f.context);
    const value=body.method==='prepare'?await f.service.prepare('owner',f.context,body.tool,body.args):await f.service.call('owner',f.context,body.tool,body.args);
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(value));
  }catch(error){res.writeHead(409);res.end(JSON.stringify({error:String(error)}));}});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));scope(t).defer(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const port=(server.address() as {port:number}).port;
  const mcp=(tool:string,args:object)=>new Promise<any>((resolve,reject)=>{
    const child=spawn(process.env.PAIOS_HERMES_PYTHON??'python3',[root+'capability/packages/meeting-assistant/tests/pc1_client.py'],
      {cwd:root,env:{...process.env,PYTHONPATH:root,PAIOS_INTEGRATION_PORT:String(port),PAIOS_HERMES_INTERNAL_KEY:'demo-only-token'},timeout:30000});
    let out='',err='';child.stdout.on('data',data=>{out+=data;});child.stderr.on('data',data=>{err+=data;});child.on('error',reject);
    child.on('exit',code=>{try{assert.equal(code,0,err);resolve(JSON.parse(out));}catch(error){reject(error);}});
    child.stdin.end(JSON.stringify({tool,args:{target_id:f.target.target_id,context:f.context,...args}}));
  });
  const read=await mcp('read_deck',{}),snapshot=read.structuredContent.content.find((c:any)=>c.key==='snapshot_ref').text;
  const word=(await f.observations.words('owner',f.workspace.scope_session_id))[0]!;
  const located=await mcp('locate_region',{utterance_id:word.utterance_id,snapshot_ref:snapshot,frame_refs:[f.frame_ref]});
  const suggestion=JSON.parse(located.structuredContent.content.find((c:any)=>c.key==='suggestion').text);
  const planned=await mcp('plan_text',{suggestion_ids:[suggestion.id],base_snapshot_ref:snapshot});
  const plan=JSON.parse(planned.structuredContent.content.find((c:any)=>c.key==='text_plan').text);
  const args={target_id:f.target.target_id,context:f.context,plan_id:plan.plan_id,plan_sha256:plan.plan_sha256,idempotency_key:'chain:one'};
  const prepared=await f.service.prepare('owner',f.context,'apply_text',args),cards=new VoiceConfirmations(f.storage,{now:f.now});
  const admission={...f.bound,record:{...f.bound.record,run_id:f.context.run_id,session_id:f.context.session_id}};
  const effectPorts={...f.effectPorts,admission:{find:()=>admission}};
  let frozen:FrozenCall,gateway:CapabilityGateway,service:CapabilityConfirmations;
  const binding:GatewayBinding={principal_id:'owner',run_id:f.context.run_id,scope:'owner',invocation:'background'};
  const call:GatewayCall={tool_name:'mcp__meeting_assistant__apply_text',args,task_id:'main',session_id:f.context.session_id,
    tool_call_id:f.context.tool_call_id,api_request_id:'opaque-provider-attempt',turn_id:'turn:chain'};
  gateway=new CapabilityGateway(f.storage,async(_binding,gated,_tool,effect,target)=>{
    frozen={tool_name:gated.tool_name,task_id:gated.task_id,args:gated.args,idempotency_key:args.idempotency_key,admission,check_with:'edit_status',
      consent:{context:f.context,effect:effect as any,target,task_type:'document.text.update',
        scope_allowed:true,consent_required:true,invocation:'background',...prepared.consent}};
    return service.decide(frozen);
  },packageCatalog({enabled:['meeting-assistant'],gateway:['meeting-assistant']}));
  service=new CapabilityConfirmations(f.storage,cards,{executionSlot:call=>JSON.stringify([call.admission.d.principal_id,'fixture-profile',call.consent.context.run_id,call.consent.context.child_id??null,call.consent.context.tool_call_id]),executionInput:call=>JSON.stringify(call.preparation?.input??call.args),result:async()=>undefined,execute:async()=>succeeded(),
    gates:(saved,approved)=>({...f.gates,send:(context,sendCall,approval,reqId)=>
      decideSend(effectPorts,approved?saved.admission:undefined,context,sendCall,approved,approval?.request_id??reqId??'',approval?.confirmation)}),
    receipt:async(saved,receipt,phase)=>{await gateway.ledger.admit(binding,{task_id:saved.task_id,tool_call_id:f.context.tool_call_id,tool_name:saved.tool_name,args:saved.args,phase},receipt);},
    followUp:async()=>{},error:assert.fail});
  scope(t).defer(async()=>{await service.close();cards.close();});
  assert.equal((await gateway.decide(binding,call)).action,'allow');assert.equal(f.writes(),0);
  assert.equal(cards.list('owner').filter(c=>c.kind==='capability_call').length,0);
  await gateway.receipt(binding,{...call,result:await mcp('apply_text',args)});assert.equal(f.writes(),1);
  const activity=new ActivityProjection('owner','session','processed',()=>{},f.now);scope(t).defer(()=>activity.close());
  const receipts=await gateway.ledger.current(binding);activity.receipts(receipts);assert.deepEqual(activity.card!.progress,{version:1,value:1,total:1});
  await f.observations.bindRun('owner',f.workspace.scope_session_id,{run_id:'run:next',session_id:'session:next'});
  await carryMeetingReceipts(f.storage,gateway.ledger,'owner',f.workspace.scope_session_id,'run:next');
  const next=await gateway.ledger.current({principal_id:'owner',run_id:'run:next'});assert.ok(next.some(row=>receipts.some(previous=>previous.id===row.id)));
  assert.ok(recordFacts(next,'run:next').some(fact=>fact.kind==='progress'&&fact.quantities?.some(q=>q.value===1)));
  assert.equal((await gateway.decide(binding,call)).action,'allow');assert.equal(f.writes(),1);
  const at=new Date(f.now()).toISOString(),d=await new UnifiedIngress(new RawArchive(f.storage,4096,()=>at)).accept({schema_version:'paios.event.v1',event_id:'chain:stage',
    device_id:'glasses:demo',device_type:'glasses',captured_at:at,source:{channel:'fixture'},media_type:'app_event',mime:'application/json',representation:'uploaded_original',payload:Buffer.from('{"kind":"stage_result"}')},
    {principal_id:'owner',device_id:'glasses:demo',device_type:'glasses',channel:'fixture',consent_ref:'consent:demo',submission:'observation'});
  const ctx={principal_id:'owner',run_id:'run:next',session_id:'session:next',tool_call_id:'call:out',d,speech_role:'call' as const,report_budget:{max_characters:48},
    target:{device_id:'glasses:demo',device_type:'glasses' as const,route_version:'route:demo',output_modes:['text','voice']}};
  const tts=new DashScopeTts({...fakeQwenConfiguration(),call:{model:'existing-call',voice:'existing-call-voice'}},fakeTtsConfiguration);
  const out=new OutputAuthority(f.storage,{tts,capability:gateway}),done=Promise.withResolvers<void>();
  out.setVoiceOwner(async context=>{if((await out.readFinalized(context)).result.voice_status==='ready')done.resolve();});
  scope(t).defer(async()=>{await out.close();tts.close();});await out.openAdmittedPrompt(ctx,{mode:'text_and_voice'});
  await out.seal(ctx,{run_id:ctx.run_id,session_id:ctx.session_id,conversation_session_id:ctx.session_id,status:'completed',output:'都改好了，一处。'});await done.promise;
  let value=await out.readFinalized(ctx);assert.ok([...value.result.reply_text].length<=48,value.result.reply_text);
  assert.equal(value.result.voice_status,'ready');assert.ok(value.voice_chunks.length>0);assert.equal(value.rendered_text_through_seq,0);
  const ack=(chunk:any,status:'accepted'|'rendered'|'played')=>({output_id:chunk.output_id,reply_id:chunk.reply_id,reply_epoch:chunk.reply_epoch,
    target_device_id:chunk.target_device_id,route_version:chunk.route_version,highest_contiguous_seq:1,status,observed_at:at});
  await out.ack(ctx,ack(value.chunks[0],'accepted'));assert.equal((await out.readFinalized(ctx)).rendered_text_through_seq,0);
  await out.ack(ctx,ack(value.chunks[0],'rendered'));await out.ack(ctx,ack(value.voice_chunks[0],'played'));
  value=await out.readFinalized(ctx);assert.equal(value.pending_voice_chunk_count,0);assert.equal(value.rendered_text_through_seq,1);
});

test('meetingRuns, carryMeetingReceipts, and runtime meeting cancel read via work_record_scope with legacy union',async t=>{
  const rootDir=await mkdtemp(join(tmpdir(),'meeting-work-wave5-'));scope(t).defer(()=>rm(rootDir,{recursive:true,force:true}));
  const storage=new PosixStorage(rootDir);
  const runs=new Map<string,{run_id:string;session_id:string;conversation_session_id:string;status:string}>();
  const native={
    create:async(body:{session_id:string})=>{const run={run_id:`m-run-${runs.size+1}`,session_id:body.session_id,conversation_session_id:body.session_id,status:'running'};runs.set(run.run_id,run);return {...run};},
    status:async(id:string)=>({...runs.get(id)!}),
    cancel:async(id:string)=>{const r=runs.get(id)!;r.status='cancelled';return {...r};},
  };
  const policy={max_pending_events:4,max_pending_bytes:100000,max_event_age_ms:60000,poll_interval_ms:5,native_idempotency_retention_ms:60000,policy_version:'meeting-w5'};
  const devices=[{principal_id:'owner',device_id:'mac:demo',device_type:'mac' as const,channel:'text',consent_ref:'c',route_version:'r',output_modes:['text'],token_sha256:sha256('mac-token')}];
  const admission=new RunAdmission(storage,native,policy);
  const runtime=new PersonalAIOSRuntime({storage,archive:new RawArchive(storage,8192),admission,native,output:new OutputAuthority(storage),devices,skill:'fixed',max_read_bytes:8192});
  scope(t).defer(async()=>{await runtime.close();await storage.close();});
  const source=await runtime.authenticate('mac-token');
  const {processed_event:d}=await runtime.submit({schema_version:EVENT_SCHEMA,event_id:'meeting-live',device_id:'mac:demo',device_type:'mac',
    captured_at:'2026-10-26T00:00:00.000Z',source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
    representation:'uploaded_original',payload:Buffer.from('meeting work')},source,'sess-live',true);
  await until(()=>admission.get('owner','sess-live',d.processed_event_id)?.state==='running');
  const liveRunId=admission.get('owner','sess-live',d.processed_event_id)!.run_id!;
  runtime.meetingObservations.evidence('owner','mac:demo');
  runtime.meetingObservations.evidence('owner','glasses:demo');
  await runtime.meetingObservations.open({id:'meeting:w5',principal_id:'owner',target_id:'deck:w5',target_device_id:'mac:demo',glasses_device_id:'glasses:demo'});
  const liveBinding=await runtime.meetingObservations.bindRun('owner','meeting:w5',{run_id:liveRunId,session_id:'sess-live'});
  // Remove legacy scope-run-bindings for the live run and add one legacy-only binding for union coverage.
  await rm(join(rootDir,'scope-run-bindings',digest([liveRunId,'sess-live'])));
  const legacyOnly={principal_id:'owner',run_id:'m-run-legacy',session_id:'sess-legacy',scope_session_id:'meeting:w5',target_id:'deck:w5',target_device_id:'mac:demo'};
  await storage.publish('scope-run-bindings',digest(['m-run-legacy','sess-legacy']),Buffer.from(canonical(legacyOnly)));
  const ro=WorkRecords.openReadOnly(join(rootDir,'activity-journal'))!;
  scope(t).defer(()=>ro.close());
  const work=async()=>ro.work;
  const listed=await meetingRuns(storage,'owner','meeting:w5',work);
  assert.deepEqual(listed.map(b=>b.run_id).sort(),[liveRunId,'m-run-legacy'].sort());
  const key=digest({principal_id:'owner',session_id:'sess-live',processed_event_id:d.processed_event_id});
  assert.deepEqual(ro.work.get('owner',runWorkId(key))?.scope_binding,liveBinding);
  // carryMeetingReceipts carries receipts from the work_records-backed live run without legacy scope-run-bindings.
  const ledger=new CapabilityGateway(storage,async()=>({action:'allow'})).ledger;
  await ledger.admit({principal_id:'owner',run_id:liveRunId},{task_id:'t',tool_call_id:'c',tool_name:'opaque',args:{}},succeeded());
  await carryMeetingReceipts(storage,ledger,'owner','meeting:w5','m-run-next',work);
  assert.equal((await ledger.current({principal_id:'owner',run_id:'m-run-next'})).length,1);
  // Ending the meeting cancels the live run via runtime.ts's meetingRuns(..., work) even though legacy scope-run-bindings was removed.
  await runtime.meetingObservations.end('owner','meeting:w5','explicit');
  await until(async()=>(await admission.readOnly('owner','sess-live',d.processed_event_id))?.state==='cancelled');
});
