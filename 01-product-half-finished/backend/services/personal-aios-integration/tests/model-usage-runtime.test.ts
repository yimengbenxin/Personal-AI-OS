import {scope} from './support/harness.ts';
import {waitForCondition} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PersonalAIOSRuntime} from '../src/runtime.ts';
import {RunAdmission} from '../src/admission.ts';
import {HermesClient} from '../src/hermes-client.ts';
import {OutputAuthority} from '../src/output.ts';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {PHONE_CAPABILITIES} from '../src/source-authority.ts';
import {sha256,canonical,digest,EVENT_SCHEMA} from '../src/contracts.ts';
import type {RegisteredDevice} from '../src/source-authority.ts';
import {ModelUsage} from '../src/model-usage.ts';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {UnifiedIngress} from '../src/ingress.ts';
import {sourceClient} from './native-source-fixture.ts';
import {PaymentAuthority} from '../src/payment/authority.ts';
import {watchdogAlerts,type WatchdogAlert} from '../src/watchdog.ts';

test('persisted parent run proof permits configured auxiliary routes without owner reserve',async t=>{
  const root=await mkdtemp(join(tmpdir(),'model-usage-auxiliary-')),storage=new PosixStorage(root),archive=new RawArchive(storage,8192);
  const authority=ModelSettingsAuthority.open(join(root,'models'),{environment_id:'test',master_key:Buffer.alloc(32,7)});
  authority.bootstrap({providers:[{id:'provider',display_name:'Fixture',wire_protocol:'chat_completions',base_url:'https://model.invalid/v1',credential_ref:'credential'}],
    roles:[{id:'brain',profile:'owner',provider_ref:'provider',model_id:'model',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle'},
      {id:'auxiliary.compression',profile:'owner',inherit_from:'brain',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle'}]}, {'credential':'fake-credential-1234'});
  const run={run_id:'parent-run',session_id:'parent-session',conversation_session_id:'parent-session',status:'running'};
  const native=sourceClient({create:async()=>({...run}),status:async()=>({...run}),cancel:async()=>({...run,status:'cancelled'})});
  const admission=new RunAdmission(storage,native,{max_pending_events:4,max_pending_bytes:100000,max_event_age_ms:10000,
    poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'auxiliary-source'});
  const runtime=new PersonalAIOSRuntime({storage,archive,admission,native,output:new OutputAuthority(storage),skill:'test',max_read_bytes:8192,
    payment:PaymentAuthority.open(join(root,'payments')),payment_devices:async()=>[]});
  scope(t).defer(()=>rm(root,{recursive:true,force:true}));scope(t).defer(async()=>{await runtime.close();authority.close();});
  const usage=new ModelUsage(authority.db,{notify:async()=>{}});runtime.installModelSettings(authority);runtime.installModelUsage(usage,'test');
  const d=await new UnifiedIngress(archive).accept({schema_version:EVENT_SCHEMA,event_id:'parent-event',device_id:'phone',device_type:'phone',captured_at:new Date().toISOString(),
    source:{channel:'fixture'},media_type:'text',mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('hello')},
    {principal_id:'owner',device_id:'phone',device_type:'phone',consent_ref:'fixture',channel:'fixture',submission:'explicit_text'});
  await storage.publish('processed-events',digest({principal_id:d.principal_id,processed_event_id:d.processed_event_id}),Buffer.from(canonical(d)));
  await admission.admit(d,run.session_id,'test');
  await waitForCondition(async()=>Boolean((await admission.readOnly('owner',run.session_id,d.processed_event_id))?.run_id));
  assert.equal((await admission.readOnly('owner',run.session_id,d.processed_event_id))?.run_id,run.run_id);
  const start={attempt_id:'compression-attempt',request_id:'compression-request',environment:'test',profile:'owner',revision:1,provider_id:'provider',
    model_id:'model',role:'auxiliary.compression',base_url:'https://model.invalid/v1',run_id:run.run_id,session_id:run.session_id,captured_at:new Date().toISOString(),
    phase:'started',status:'started',input_tokens:null,output_tokens:null,original_usage:{},cost:{kind:'unknown',amount:null,currency:'CNY'},
    source_context:{kind:'run',run_id:run.run_id,session_id:run.session_id,principal_id:'owner',processed_event_id:d.processed_event_id}};
  await runtime.recordModelWireAttempt(start);
  await runtime.recordModelWireAttempt({...start,phase:'terminal',status:'completed',input_tokens:5,output_tokens:1});
  assert.equal(usage.summary('test','owner').attempts,1);assert.equal(usage.recentAttempts('test','owner')[0]!.owner_chat,false);
  // L07: an attempt accounting cannot attribute or price is left out and logged; the model call it describes still completes.
  for(const unrecorded of [{...start,attempt_id:'unconfigured',role:'auxiliary.unknown'},{...start,attempt_id:'wrong-route',model_id:'other-model'},
    {...start,attempt_id:'forged-parent',source_context:{...start.source_context,processed_event_id:'other-event'}}])await runtime.recordModelWireAttempt(unrecorded);
  // A journaled brain attempt keeps its run and the provider's own report (DeepSeek's cache hit/miss split) beside the priced counters.
  const {phase:_phase,source_context:_source,...journaled}=start;
  const report={prompt_tokens:26771,completion_tokens:136,prompt_cache_hit_tokens:256,prompt_cache_miss_tokens:26515,'completion_tokens_details.reasoning_tokens':126};
  const brain={...journaled,attempt_id:'brain-attempt',request_id:'brain-request',role:'brain',status:'completed',input_tokens:26771,output_tokens:136,
    original_usage:{prompt_tokens:26771,completion_tokens:136,cached_tokens:256,reasoning_tokens:126},provider_usage:report};
  await runtime.recordModelWireAttempt({...brain,attempt_id:'brain-text',provider_usage:{prompt_cache_hit_tokens:'256'}});
  await runtime.recordModelWireAttempt(brain);
  const recorded=usage.recentAttempts('test','owner').find(attempt=>attempt.attempt_id==='brain-attempt')!;
  assert.equal(recorded.run_id,run.run_id);assert.deepEqual(recorded.provider_usage,report);assert.equal(recorded.cache_read_tokens,256);
  usage.pause('test','owner');await assert.rejects(runtime.recordModelWireAttempt({...start,attempt_id:'paused'}),/MODEL_USAGE_PAUSED/);
  assert.equal(usage.summary('test','owner').attempts,2);
  const view=await runtime.watchdogSnapshot(),observed=view.admission?.runs.find(row=>row.run_id===run.run_id);
  assert.equal(observed?.native?.status,'running');assert.equal(observed?.principal_id,'owner');
  assert.equal(view.usage?.find(row=>row.owner==='owner')?.known_cny,0);
  assert.equal(view.phone,undefined,'a deployment without a phone source is not reported as unreadable');
  runtime.setWatchdogPhoneSource(async()=>new Promise(()=>{}));
  assert.equal((await runtime.watchdogSnapshot()).phone,null);
});

test('budget event reaches timeline and phone text with broken brain; offline retry deduplicates',async t=>{
  const root=await mkdtemp(join(tmpdir(),'model-usage-runtime-')),db=new DatabaseSync(':memory:');
  const storage=new PosixStorage(root);let modelCalls=0,ttsCalls=0;
  const native=new HermesClient('http://127.0.0.1:1','fake-token-abcdefghijklmnop',1000,1048576,undefined,async()=>{
    modelCalls++;throw Error('BRAIN_DOWN');
  });
  const admission=new RunAdmission(storage,native,{max_pending_events:4,max_pending_bytes:100000,max_event_age_ms:10000,
    poll_interval_ms:1000,native_idempotency_retention_ms:86400000,policy_version:'budget-test'});
  const output=new OutputAuthority(storage,{listRunReceipts:async()=>({sources:[]}),
    tts:{synthesize:async()=>{ttsCalls++;throw Error('TTS_DOWN');}}});
  const inventory:RegisteredDevice[]=[{principal_id:'owner',device_id:'phone',device_type:'phone',capabilities:PHONE_CAPABILITIES,
    channel:'fixture',consent_ref:'fixture',route_version:'r1',output_modes:['text','voice']}];
  const runtime=new PersonalAIOSRuntime({storage,archive:new RawArchive(storage,8192),admission,native,output,payment_devices:async()=>inventory,
    skill:'test',max_read_bytes:8192,devices:[{principal_id:'owner',device_id:'phone',device_type:'phone',
      capabilities:PHONE_CAPABILITIES,channel:'fixture',consent_ref:'fixture',route_version:'r1',
      output_modes:['text','voice'],token_sha256:sha256('fake-phone-token')}]});
  scope(t).defer(()=>rm(root,{recursive:true,force:true}));scope(t).defer(async()=>{await runtime.close();db.close();});
  await runtime.configureTimeline({directory:join(root,'timeline')});
  const phone=await runtime.authenticate('fake-phone-token');
  const idle=await runtime.watchdogSnapshot();
  assert.equal(watchdogAlerts(idle,idle.observed_at_ms,idle.known_owners).some(alert=>alert.scope==='phone'),false);
  runtime.setWatchdogPhoneSource(async()=>null);
  const unreadable=await runtime.watchdogSnapshot();
  assert.ok(watchdogAlerts(unreadable,unreadable.observed_at_ms,unreadable.known_owners).some(alert=>
    alert.principal_id==='owner'&&alert.kind==='unknown'&&alert.scope==='phone'), 'an unreadable phone source is reported');
  const usage=new ModelUsage(db,{notify:notice=>runtime.modelUsageNotice(notice),resumeWork:()=>runtime.resumeModelUsageWork()});
  runtime.installModelUsage(usage,'staging');
  await assert.rejects(runtime.modelUsageRecord({attempt_id:'wire-1',request_id:'request-1',environment:'staging',owner:'owner',
    provider_id:'fake-provider',model_id:'fake-model',role:'main',revision:'1',owner_chat:false,
    captured_at:new Date().toISOString(),status:'completed',input_tokens:12,output_tokens:3,
    cost:{kind:'known',amount:10.1,currency:'CNY'}}),/CARE_OUTREACH_UNAVAILABLE/);
  assert.equal(runtime.timeline!.page('owner').items.length,1);
  const item=runtime.timeline!.page('owner').items[0];assert.ok(item);assert.equal(item.kind,'notice');
  inventory[0]={...inventory[0]!,device_id:'replacement-phone'};
  const delivered:{id:string;text:string}[]=[];
  scope(t).defer(await runtime.watchCare(phone,async(id,text)=>{delivered.push({id,text});return true;}));
  await usage.checkBudget('staging','owner');await usage.checkBudget('staging','owner');
  assert.equal(delivered.length,1);const delivery=delivered[0];assert.ok(delivery);assert.match(delivery.text,/已知消费 10.10 元/);
  assert.equal((await storage.list('system-events')).length,1);
  assert.equal((await storage.list('system-notice-deliveries')).length,1);
  const alert={principal_id:'owner',id:`watchdog:${'a'.repeat(64)}`,kind:'cost' as const,at_ms:Date.now(),suggestion:'check' as const,scope:'usage'};
  await runtime.watchdogNotify(alert);await runtime.watchdogNotify({...alert,at_ms:alert.at_ms+1000});
  assert.equal(delivered.length,1,'watchdog reuses the original budget notice');
  const observations:(WatchdogAlert&{event:string})[]=[];
  t.mock.method(console,'info',(line:string)=>{observations.push(JSON.parse(line));});
  const stuck={...alert,id:`watchdog:${'b'.repeat(64)}`,kind:'stuck' as const,scope:'run:one'};
  await storage.publish('watchdog-notices',digest(['owner',stuck.id]),Buffer.from(canonical({...stuck,device_id:'phone'})));
  await runtime.watchdogNotify(stuck);await runtime.watchdogNotify({...stuck,at_ms:stuck.at_ms+1000});
  assert.equal(delivered.length,1,'internal observations cannot replay a legacy user notification');
  const offline={...alert,id:`watchdog:${'c'.repeat(64)}`,kind:'unknown' as const,suggestion:'none' as const,scope:'phone'};
  const device=inventory.pop()!;
  await Promise.all((['unknown','stuck','backlog','stop_pending','release_pending','repeat','phone_timeout','phone_interrupted'] as const)
    .map(kind=>runtime.watchdogNotify({...offline,kind})));
  assert.deepEqual(observations.slice(-8).map(row=>row.kind),['unknown','stuck','backlog','stop_pending','release_pending','repeat','phone_timeout','phone_interrupted']);
  assert.ok(observations.every(row=>row.event==='watchdog_observation'));
  inventory.push(device);await runtime.watchdogNotify({...offline,at_ms:offline.at_ms+1000});
  assert.equal(delivered.length,1,'internal observations need no notification device');
  assert.equal(runtime.timeline!.page('owner').items.length,1,'only the budget notice enters the user timeline');
  assert.deepEqual(await storage.list('scheduled-deliveries'),[]);
  const start=delivered.length,runStuck={...stuck,id:`watchdog:${'e'.repeat(64)}`},runUnknown={...offline,id:`watchdog:${'f'.repeat(64)}`,scope:runStuck.scope};
  const incidentStart=observations.length;
  await runtime.watchdogSync(['owner'],[runStuck]);
  await runtime.watchdogSync(['owner'],[runUnknown]);
  await runtime.watchdogSync(['owner'],[runStuck]);
  assert.equal(observations[incidentStart]!.id,observations[incidentStart+2]!.id,'an unreadable run does not resolve its earlier incident');
  await runtime.watchdogSync(['owner'],[]);await runtime.watchdogSync(['owner'],[runStuck]);
  assert.notEqual(observations.at(-1)!.id,observations[incidentStart]!.id,'recovery followed by a new stall is recorded');
  const outage={...offline,id:`watchdog:${'d'.repeat(64)}`};
  await Promise.all([runtime.watchdogSync(['owner'],[outage]),runtime.watchdogSync(['owner'],[outage])]);
  assert.equal(observations.at(-1)!.id,observations.at(-2)!.id,'concurrent observations preserve one outage episode');
  const outageId=observations.at(-1)!.id;
  await runtime.watchdogSync(['owner'],[]);
  await runtime.watchdogSync(['owner'],[outage]);
  assert.notEqual(observations.at(-1)!.id,outageId,'a new outage after recovery is recorded');
  assert.equal(delivered.length,start,'concurrent sync and recovery never deliver internal diagnostics');
  const interrupted=new ModelUsage(db,{notify:async()=>{}});
  await interrupted.record({attempt_id:'other-wire',request_id:'other-request',environment:'other',owner:'owner',
    provider_id:'fixture',model_id:'fixture',role:'main',revision:'1',owner_chat:false,captured_at:new Date().toISOString(),
    status:'completed',input_tokens:1,output_tokens:1,cost:{kind:'known',amount:11,currency:'CNY'}});
  runtime.installModelUsage(interrupted,'other');inventory.pop();
  await assert.rejects(runtime.watchdogNotify(alert),/MODEL_USAGE_DEVICE_REQUIRED/);
  assert.ok(runtime.timeline!.page('owner').items.some(item=>item.text.includes('11.00 元')));
  inventory.push(device);await runtime.watchdogNotify(alert);assert.equal(delivered.length,start+1);
  await runtime.close();
  const reopened=new PersonalAIOSRuntime({storage,archive:new RawArchive(storage,8192),
    admission:new RunAdmission(storage,native,{max_pending_events:4,max_pending_bytes:100000,max_event_age_ms:10000,
      poll_interval_ms:1000,native_idempotency_retention_ms:86400000,policy_version:'budget-test'}),
    native,output:new OutputAuthority(storage),payment_devices:async()=>inventory,skill:'test',max_read_bytes:8192,
    devices:[{principal_id:'owner',device_id:'phone',device_type:'phone',capabilities:PHONE_CAPABILITIES,channel:'fixture',
      consent_ref:'fixture',route_version:'r1',output_modes:['text','voice'],token_sha256:sha256('fake-phone-token')}]});
  try{
    await reopened.watchdogNotify({...stuck,at_ms:Date.now()});
    await reopened.configureTimeline({directory:join(root,'timeline')});
    const source=await reopened.authenticate('fake-phone-token');
    const stop=await reopened.watchCare(source,async(id,text)=>{delivered.push({id,text});return true;});
    await reopened.watchdogSync(['owner'],[outage]);stop();
    assert.equal(delivered.length,start+1,'a restarted monitor cannot deliver internal diagnostics');
    assert.equal(reopened.timeline!.page('owner').items.length,2,'restarts retain only genuine budget notices');
  }finally{await reopened.close();}
  assert.equal(modelCalls,0);assert.equal(ttsCalls,0);
});

test('the terminal run snapshot replays journaled usage after admission retired the entry without failing the event owner',async t=>{
  const root=await mkdtemp(join(tmpdir(),'model-usage-terminal-replay-')),storage=new PosixStorage(root),archive=new RawArchive(storage,8192);
  const authority=ModelSettingsAuthority.open(join(root,'models'),{environment_id:'test',master_key:Buffer.alloc(32,9)});
  authority.bootstrap({providers:[{id:'provider',display_name:'Fixture',wire_protocol:'chat_completions',base_url:'https://model.invalid/v1',credential_ref:'credential'}],
    roles:[{id:'brain',profile:'owner',provider_ref:'provider',model_id:'model',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle'}]},{'credential':'fake-credential-5678'});
  const session='cron:'+'c'.repeat(64);
  const fact={attempt_id:'brain-attempt',request_id:'brain-request',environment:'test',profile:'owner',revision:1,provider_id:'provider',model_id:'model',
    role:'brain',base_url:'https://model.invalid/v1',run_id:'cron-run',session_id:session,captured_at:new Date().toISOString(),status:'completed',
    input_tokens:7,output_tokens:2,original_usage:{prompt_tokens:7,completion_tokens:2},cost:{kind:'unknown',amount:null,currency:'CNY'}};
  const usageEvent={event:'model.usage',run_id:'cron-run',timestamp:Date.now()/1000,seq:1,text:JSON.stringify(fact)};
  let status='running';
  const run=()=>({run_id:'cron-run',session_id:session,conversation_session_id:session,status,activity_events:[usageEvent],...(status==='completed'?{output:'收到'}:{})});
  const native=sourceClient({create:async()=>run(),status:async()=>run(),cancel:async()=>({...run(),status:'cancelled'})});
  const admission=new RunAdmission(storage,native,{max_pending_events:4,max_pending_bytes:100000,max_event_age_ms:10000,
    poll_interval_ms:5,native_idempotency_retention_ms:86400000,policy_version:'terminal-replay'});
  const errors:string[]=[];
  const runtime=new PersonalAIOSRuntime({storage,archive,admission,native,output:new OutputAuthority(storage),skill:'test',max_read_bytes:8192,
    payment:PaymentAuthority.open(join(root,'payments')),payment_devices:async()=>[],
    automatic_output:{onError:error=>{errors.push(error instanceof Error?error.message:String(error));}}});
  scope(t).defer(()=>rm(root,{recursive:true,force:true}));scope(t).defer(async()=>{await runtime.close();authority.close();});
  const usage=new ModelUsage(authority.db,{notify:async()=>{}});runtime.installModelSettings(authority);runtime.installModelUsage(usage,'test');
  const d=await new UnifiedIngress(archive).accept({schema_version:EVENT_SCHEMA,event_id:'cron-event',device_id:'phone',device_type:'phone',captured_at:new Date().toISOString(),
    source:{channel:'fixture'},media_type:'text',mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('self check')},
    {principal_id:'owner',device_id:'phone',device_type:'phone',consent_ref:'fixture',channel:'fixture',submission:'observation'});
  await storage.publish('processed-events',digest({principal_id:d.principal_id,processed_event_id:d.processed_event_id}),Buffer.from(canonical(d)));
  await admission.admit(d,session,'test');
  await waitForCondition(()=>!(usage.summary('test','owner').attempts===0));
  assert.equal(usage.summary('test','owner').attempts,1,'the live journal records the attempt while the run is admitted');
  status='completed';
  await waitForCondition(async()=>!((await admission.readOnly('owner',session,d.processed_event_id))?.state!=='completed'));
  assert.equal((await admission.readOnly('owner',session,d.processed_event_id))?.state,'completed');
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.deepEqual(errors.filter(code=>code.includes('MODEL_USAGE')),[]);
  assert.equal(usage.summary('test','owner').attempts,1,'the replay is the same attempt, not a second one');
});
