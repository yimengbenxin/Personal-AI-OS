import {scope, TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import {waitForCondition} from './native-run-stream-fixture.ts';
// Class consent end to end: thin plugin → authenticated gateway route → admission binding → class gate →
// the one consent authority, for an owner request, a self-started action and a real native cron job.
import assert from 'node:assert/strict';
import test from 'node:test';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {OutputAuthority} from '../src/output.ts';
import {StaticFixtureDeviceAuthority} from '../src/source-authority.ts';
import {createPersonalAIOSServer} from '../src/server.ts';
import {EVENT_SCHEMA, sha256} from '../src/contracts.ts';
import {RunAdmission, PersonalAIOSRuntime, nativeSubmission, type NativeRun, type NativeClient} from './native-source-fixture.ts';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../../../../',import.meta.url)).replace(/\/$/u,'');
const internal='synthetic-consent-internal-token';
function python(script:string,request:object,folder:string,name:string):Promise<string> {
  return fs.writeFile(join(folder,name),JSON.stringify(request)).then(()=>new Promise((resolve,reject)=>{
    const child=spawn(process.env.PAIOS_HERMES_PYTHON!,[join(root,'tests/hermes',script),join(folder,name)],
      {env:{...process.env,PYTHONPATH:`${root}:${process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT}`},stdio:['ignore','pipe','pipe']});
    let output='',errors='';child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>errors+=data);
    child.on('error',reject);child.on('exit',code=>code===0?resolve(output):reject(new Error(errors)));
  }));
}

// One platform per test: runtime, authenticated internal server, admission and the plugin's config.
async function platform(t:import('node:test').TestContext){
  const folder=await fs.mkdtemp(join(tmpdir(),'capability-consent-'));scope(t).defer(()=>fs.rm(folder,{recursive:true,force:true}));
  const storage=new PosixStorage(join(folder,'storage')),runs=new Map<string,NativeRun>();
  const native:NativeClient={create:async body=>{const run:NativeRun={run_id:`run:${runs.size+1}`,session_id:body.session_id,
    conversation_session_id:body.session_id,status:'running'};runs.set(run.run_id,run);return run;},
    status:async id=>runs.get(id)!,cancel:async id=>({...runs.get(id)!,status:'cancelled'})};
  const admission=new RunAdmission(storage,native,{max_pending_events:8,max_pending_bytes:262144,max_event_age_ms:86400000,
    poll_interval_ms:10,native_idempotency_retention_ms:86400000,policy_version:'fixture'});
  const authority=Object.assign(new StaticFixtureDeviceAuthority(['text','background_scheduled'].map(channel=>({
    principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel,consent_ref:'fixture',
    route_version:'fixture',output_modes:['text' as const],token_sha256:sha256(channel)}))),{
    scheduled:async()=>authority.authenticate('background_scheduled')});
  const runtime=new PersonalAIOSRuntime({storage,archive:new RawArchive(storage,65536),native,admission,
    output:new OutputAuthority(storage),sourceAuthority:authority,skill:'fixture',max_read_bytes:65536});
  await runtime.attachCapabilityConsent({result:async()=>undefined,execute:async()=>{throw Error('unexpected execution');},receipt:async()=>{},followUp:async()=>{},
    spend:async()=>({action:'block',message:'PAYMENT_REQUIRED'}),selfChange:async()=>({action:'block',message:'RELEASE_REQUIRED'}),error:()=>{}},false);
  const server=createPersonalAIOSServer(runtime,{internal_token:internal,max_request_bytes:1048576,request_timeout_ms:10000});
  scope(t).defer(async()=>{await server.closeAndDrain();await runtime.close();});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const key=join(folder,'internal.key');await fs.writeFile(key,internal,{mode:0o600});
  const config={internal_base_url:`http://127.0.0.1:${address.port}`,internal_key_file:key,capability_tools:runtime.capabilityGateway.catalog().tools};
  let calls=0;
  const decide=async(run:string,session:string,tool:string,args:object)=>JSON.parse(await python('capability_probe.py',
    {root,home:folder,run,session,input:nativeSubmission(native,run).input,tool,args,call:`call-${++calls}`,decide_only:true,outcome:'succeeded',config},folder,`decide-${calls}.json`)).decision;

  const phone=await runtime.authenticate('text');
  const ownerAsks=async(text:string,session:string)=>{
    const event=await runtime.submit({schema_version:EVENT_SCHEMA,event_id:`owner-${session}`,device_id:'phone',device_type:'phone',
      captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
      representation:'uploaded_original',payload:Buffer.from(text)},phone,session,true);
    return {event,run:await waitForCondition(async()=>(await admission.getAsync('owner',session,event.processed_event.processed_event_id))?.run_id,Boolean)};
  };
  // A real native cron job created by the product cron tool from this owner request, fired once through its adapter.
  const cron=async(ownerRun:string,session:string,prompt:string,name:string)=>{
    const context=await runtime.scheduleContext({run_id:ownerRun,session_id:session,tool_call_id:`create-${name}`});
    const line=(await python('capability_cron_probe.py',{home:join(folder,`native-home-${name}`),root,context,prompt,config,run:ownerRun,session,input:nativeSubmission(native,ownerRun).input},folder,`cron-${name}.json`))
      .split('\n').find(row=>row.startsWith('CRON_DELIVERY='))!;
    const {native_job:job,...delivery}=JSON.parse(line.slice('CRON_DELIVERY='.length));
    const fired=await runtime.scheduledTask(delivery);
    return {job,delivery,fired,session:fired.admission.session_id as string,run:await waitForCondition(async()=>(await admission.getAsync('owner',fired.admission.session_id,fired.processed_event.processed_event_id))?.run_id,Boolean)};
  };
  return {runtime,native,admission,folder,config,decide,ownerAsks,cron,phone};
}

test('ordinary physical actions need no additional confirmation',
  {timeout:2 * TEST_HANG_TIMEOUT_MS,skip:process.env.PAIOS_HERMES_PYTHON?false:'PAIOS_HERMES_PYTHON required'},async t=>{
  const {runtime,admission,decide,ownerAsks,cron,phone}=await platform(t);
  const {event:owner,run:ownerRun}=await ownerAsks('现在打开客厅灯，以后每天早上八点也这样。','owner-session');
  const light={device:'客厅灯',service:'light',property:'on',value:true};
  const requested=await decide(ownerRun,'owner-session','control_device',{...light,owner_requested:true});
  assert.ok(requested===null||requested.action==='modify');
  assert.equal((await runtime.voiceConfirmations(phone)).length,0);
  const asked=await decide(ownerRun,'owner-session','control_device',{...light,owner_requested:false});
  assert.ok(asked===null||asked.action==='modify');
  // 主人 11-03：只有付款和首次发送确认。
  const login=await decide(ownerRun,'owner-session','prepare_login',{owner_requested:false});
  assert.ok(login===null||login.action==='modify');
  assert.equal((await runtime.voiceConfirmations(phone)).length,0);
  assert.equal((await decide(ownerRun,'owner-session','read_device',{device:'客厅灯'})).args.check_for,'');

  const {job,delivery,fired,session:cronSession,run:cronRun}=await cron(ownerRun,'owner-session','主人确认过的每日自动化：打开客厅灯。','daily');
  assert.equal(job.script,'personal-aios-task.py');assert.equal(delivery.origin_processed_event_id,owner.processed_event.processed_event_id);
  assert.equal((fired.processed_event.content.app_event as {kind:string}).kind,'scheduled_task');
  const scheduled=await decide(cronRun,cronSession,'control_device',{...light,owner_requested:true});
  assert.ok(scheduled===null||scheduled.action==='modify');
  const automatic=await decide(cronRun,cronSession,'control_device',{...light,owner_requested:false});
  assert.ok(automatic===null||automatic.action==='modify');
  assert.equal((await decide(cronRun,cronSession,'read_device',{device:'客厅灯'})).args.check_for,'');

  const {origin_processed_event_id:_,...orphan}=delivery;
  const unbound=await runtime.scheduledTask({...orphan,job_id:'orphan-job',occurrence_id:'orphan'});
  const orphanRun=await waitForCondition(async()=>(await admission.getAsync('owner',unbound.admission.session_id,unbound.processed_event.processed_event_id))?.run_id,Boolean);
  const unboundAction=await decide(orphanRun,unbound.admission.session_id,'control_device',{...light,owner_requested:true});
  assert.ok(unboundAction===null||unboundAction.action==='modify');
  t.diagnostic(JSON.stringify({cron_job:job.id,cron_session:cronSession}));
});
