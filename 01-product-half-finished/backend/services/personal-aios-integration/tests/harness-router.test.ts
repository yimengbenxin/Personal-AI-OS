import assert from 'node:assert/strict';
import {mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {RawArchive} from '../src/archive.ts';
import {createHarnessRouter,createPersonalAIOSAssembly} from '../src/assembly.ts';
import {canonical,digest,EVENT_SCHEMA,sha256} from '../src/contracts.ts';
import {ExecutionIdentityAuthority,type ExecutionIdentity} from '../src/execution-identity.ts';
import type {AgentHarnessPort} from '../src/harness-port.ts';
import {HermesClient,NATIVE_RUN_SHAPE_SHA256,type NativeRun} from '../src/hermes-client.ts';
import {HarnessRouter} from '../src/harness-router.ts';
import {provisionCentralResources} from '../src/main.ts';
import {StaticFixtureDeviceAuthority} from '../src/source-authority.ts';
import {PosixStorage} from '../src/storage.ts';
import {runWorkId} from '../src/work-record.ts';
import {policy} from './sealed-replay-check.ts';
import {scope,TEST_HANG_TIMEOUT_MS,waitForCondition as until} from './support/harness.ts';

test('platform claims isolate siblings and retain prepared inputs until the owning task ends',async()=>{
  const authority=new ExecutionIdentityAuthority(),facts:ExecutionIdentity={principal_id:'owner',profile:'default',
    run_id:'r',task_id:'main',child_id:null,tool_call_id:'call',tool_name:'read',lineage:[],source_lineage:[]};
  authority.beginExecutionIdentity(facts,{path:'a',approved:true});
  authority.finishExecutionIdentity(facts,{path:'a'});
  await authority.withExecutionIdentity({...facts,child_id:'child'},{path:'b'},async()=>{});
  await authority.withExecutionIdentity(facts,{path:'a'},async()=>{});
  await assert.rejects(authority.withExecutionIdentity(facts,{path:'b'},async()=>{}),{code:'EXECUTION_IDENTITY_CONFLICT',status:409});
  authority.releaseExecutionTask('owner','default','r','main');
  assert.throws(()=>authority.executionRequest(facts),{code:'EXECUTION_IDENTITY_REQUIRED',status:409});
  await assert.rejects(authority.withExecutionIdentity({...facts,tool_name:null},{},async()=>{}),{code:'EXECUTION_TOOL_IDENTITY_REQUIRED',status:403});
});

const routes={default:'hermesLike',profiles:{coding:'codexLike'}},swapped={default:'codexLike',profiles:{coding:'hermesLike'}};
function harness(name:string,home?:string){
  const runs=new Map<string,NativeRun>(),streams=new Map<string,()=>void>(),keys:string[]=[],calls:string[]=[];
  const client:AgentHarnessPort={
    ...(home?{profileHome:()=>home}:{}),ready:async()=>true,
    async create(body,key){
      keys.push(key);
      const run_id=name+keys.length,run:NativeRun={schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,
        profile_home:home??'default',run_id,session_id:body.session_id,conversation_session_id:body.session_id,status:'running'};
      runs.set(run_id,run);return run;
    },
    async events(id,emit,signal){
      calls.push('events:'+id);
      const done=Promise.withResolvers<void>();
      streams.set(id,done.resolve);signal!.addEventListener('abort',()=>done.resolve(),{once:true});
      await done.promise;streams.delete(id);
      if(!signal!.aborted)await emit({event:'run.completed',seq:1,run_id:id,timestamp:Date.now()/1000});
    },
    async status(id){calls.push('status:'+id);return runs.get(id)!;},
    async amendRun(id){calls.push('amend:'+id);return 'queued';},
    async cancel(id){calls.push('cancel:'+id);return runs.get(id)!;},
    async approve(){return undefined;}
  };
  return {client,keys,calls,streams,finish(id:string){
    Object.assign(runs.get(id)!,{status:'completed',output:'answer '+id});streams.get(id)!();
  }};
}

test('route edits are atomic, ambiguous calls fail closed and legacy single runs still resolve',async()=>{
  const a=harness('a'),b=harness('b'),harnesses={hermesLike:a.client,codexLike:b.client};
  const router=createHarnessRouter({harnesses,routes});
  b.client.ready=async()=>false;
  assert.equal(await router.ready(1024),false);
  await assert.rejects(router.status('r',{conversation_session_id:'s',harness_id:'missing'}),{code:'HARNESS_ROUTE_TARGET_UNKNOWN',status:400});
  assert.throws(()=>router.setRoutes({default:'../bad'}),{code:'HARNESS_ROUTE_INVALID',status:400});
  assert.throws(()=>router.setRoutes({default:'codexLike',profiles:{coding:'missing'}}),{code:'HARNESS_ROUTE_TARGET_UNKNOWN',status:400});
  assert.deepEqual(router.routeTable(),routes);
  for(const call of [router.status('r'),router.cancel('r'),router.events('r',()=>{})])
    await assert.rejects(call,{code:'HARNESS_RUN_BINDING_REQUIRED',status:409});
  await assert.rejects(router.sessions(1),{code:'HARNESS_EXTENSION_UNSUPPORTED',status:501});
  const single=createHarnessRouter({harnesses:{a:a.client},routes:{default:'a'}});
  const run=await single.create({input:'one',instructions:'test',session_id:'s'},'k');
  assert.deepEqual(await single.status(run.run_id),run);
});

test('central provisioning lazily shares one Hermes router',async t=>{
  const dir=mkdtempDisposableSync(join(tmpdir(),'harness-router-'));scope(t).defer(()=>dir.remove());
  const key=join(dir.path,'key'),skill=join(dir.path,'skill');
  writeFileSync(key,'synthetic-offline-fixture-key',{mode:0o600});writeFileSync(skill,'fixture');
  let reads=0;
  const provision=await provisionCentralResources({port:18898,storage_root:join(dir.path,'storage'),lock_file:join(dir.path,'lock'),
    get hermes_base_url(){reads++;return 'http://127.0.0.1:1';},hermes_key_file:key,internal_key_file:key,skill_file:skill,
    native_request_timeout_ms:1000,http_request_timeout_ms:1000,max_request_bytes:8192,max_event_bytes:8192,max_read_bytes:8192,admission:policy});
  try{
    assert.equal(reads,0);
    const native=provision.native;
    assert.ok(native instanceof HarnessRouter);
    assert.deepEqual(native.routeTable(),{default:'hermes'});
    assert.equal(provision.resources.native,native);
    assert.equal(reads,1);
  }finally{await provision.release();}
});

test('default-only Hermes supports hook recovery without enabling named profiles',()=>{
  const local=new HermesClient('http://127.0.0.1:1','fixture-only-no-transport',1000,8192);
  const router=createHarnessRouter({harnesses:{local},routes:{default:'local'}});
  assert.deepEqual(router.profileHomes(),['default']);
  assert.throws(()=>router.profileHome('yimi-build'),{code:'NATIVE_PROFILE_HOME_REQUIRED'});
});

function fixture(t:test.TestContext,initial=routes){
  const dir=mkdtempDisposableSync(join(tmpdir(),'harness-router-'));scope(t).defer(()=>dir.remove());
  const storage=new PosixStorage(dir.path),a=harness('a','/mock/hermes'),b=harness('b');
  const device={principal_id:'owner',device_id:'mac',device_type:'mac' as const,consent_ref:'test',route_version:'v1',output_modes:['text']};
  const devices=new StaticFixtureDeviceAuthority([{...device,channel:'text',token_sha256:sha256('text')},
    {...device,device_type:'phone',device_id:'phone',channel:'fixture',token_sha256:sha256('phone')},
    {...device,channel:'background_scheduled',token_sha256:sha256('scheduled')}]);
  const sourceAuthority=Object.assign(devices,{scheduled:()=>devices.authenticate('scheduled')});
  const start=async(table=initial)=>{
    const router=createHarnessRouter({harnesses:{[initial.default]:a.client,[initial.profiles.coding]:b.client},routes:table});
    const archive=new RawArchive(storage,65536);
    const delivered:string[]=[];
    const {runtime,close}=createPersonalAIOSAssembly({storage,archive,native:router,sourceAuthority,admission:policy,skill:'test',
      notify:async notice=>{delivered.push(notice.body);},max_event_bytes:65536,max_read_bytes:65536,http:{internal_token:'fixture-internal-token-123456',max_request_bytes:65536,request_timeout_ms:10000}});
    scope(t).defer(close);
    const source=await runtime.authenticate('text');
    const submit=(session:string)=>runtime.submit({schema_version:EVENT_SCHEMA,event_id:session,device_id:'mac',device_type:'mac',
      captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
      representation:'uploaded_original',payload:Buffer.from('build a calculator')},source,session,true);
    return {router,runtime,archive,close,submit,delivered,admission:runtime.admission,source};
  };
  return {a,b,storage,start};
}

for(const mixed of [false,true])test(mixed?'history follows the default while existing runs stay bound':'pure harnesses need no legacy extensions',
  {timeout:TEST_HANG_TIMEOUT_MS},async t=>{
  const {a,b,start}=fixture(t,{default:'hermesWithHistory',profiles:{coding:'pureCodex'}});
  const failure=new Error('HERMES_HTTP_500'),rows:{role:string;content:string;timestamp:number}[]=[];
  if(mixed)Object.assign(a.client,{
    sessions:async()=>[{id:'previous'}],messages:async(id:string)=>{if(id==='broken')throw failure;return rows;},
    mirrorCallTurn:async()=>'mirror',reminders:async()=>[]
  });
  const {router,runtime,archive,submit,admission}=await start();
  const capabilities=['sessions','messages','mirrorCallTurn','reminders'] as const;
  if(mixed){
    for(const op of capabilities)assert.equal(router.supportsExtension(op),true);
    const previous=await submit('previous'),origin=previous.processed_event.processed_event_id;
    await until(()=>a.streams.has('a1'));
    const bound=router.consumerScope(admission.findNativeBinding('owner','previous',origin)!);
    rows.push({role:'user',content:canonical(previous.processed_event),timestamp:Date.now()/1000});
    await submit('current');
    await until(()=>a.streams.has('a2'));
    assert.match(runtime.turnContext({run_id:'a2'}).context,/build a calculator/);
    await runtime.scheduledTask({principal_id:'owner',device_id:'mac',job_id:'calc',occurrence_id:'once',
      captured_at:new Date().toISOString(),prompt:'build',skills:[],build_input_ref:origin});
    await until(()=>b.streams.has('b1'));
    await assert.rejects(router.messages('previous',40,undefined,0,{conversation_session_id:'previous'}),
      {code:'HARNESS_RUN_BINDING_REQUIRED',status:409});
    await assert.rejects(router.messages('broken',40),error=>error===failure);
    router.setRoutes({default:'pureCodex',profiles:{coding:'hermesWithHistory'}});
    assert.deepEqual(await router.messages('previous',40,undefined,0,bound),rows);
  }
  for(const op of capabilities)assert.equal(router.supportsExtension(op),false);
  await submit('pure');
  await until(()=>(mixed?b:a).streams.has(mixed?'b2':'a1'));
  const phone=await runtime.authenticate('phone'),payload=Buffer.from(canonical({kind:'voice_turn',speaker:'owner',
    user:'hello',assistant:'hi',route:'front_only'}));
  const {processed_event:d,admission:run}=await runtime.submitCallTurn({schema_version:EVENT_SCHEMA,event_id:'front',
    device_id:'phone',device_type:'phone',captured_at:new Date().toISOString(),source:{channel:phone.channel},
    media_type:'app_event',mime:'application/json',representation:'uploaded_original',payload},phone,'call');
  assert.equal(run,null);
  assert.deepEqual(Buffer.from(await archive.read(d.raw_ref,'owner',d.archive_revision)),payload);
  const deliveries:unknown[]=[];
  const stop=await runtime.watchReminders(phone,async reminders=>{deliveries.push(reminders);},error=>{throw error;});
  await stop();
  assert.deepEqual(deliveries,[[]]);
});

test('live route swap preserves normal, build and completion hook homes and sealed output',{timeout:TEST_HANG_TIMEOUT_MS},async t=>{
  const {a,b,storage,start}=fixture(t),{runtime,router,admission,submit,source,delivered}=await start();
  const normal=await submit('normal'),origin=normal.processed_event.processed_event_id;
  const build=await runtime.scheduledTask({principal_id:'owner',device_id:'mac',job_id:'calc',occurrence_id:'once',
    captured_at:new Date().toISOString(),prompt:'build',skills:[],build_input_ref:origin});
  const session=build.admission.session_id,buildId=build.processed_event.processed_event_id;
  await until(()=>a.streams.has('a1')&&b.streams.has('b1'));
  const owner=admission.findNativeBinding('owner','normal',origin)!,coding=admission.findNativeBinding('owner',session,buildId)!;
  assert.deepEqual([owner.task_profile,owner.harness_id,owner.profile_home],['default','hermesLike','/mock/hermes']);
  assert.deepEqual([coding.task_profile,coding.harness_id,coding.profile_home],['coding','codexLike',undefined]);
  router.setRoutes(swapped);
  assert.deepEqual(new Set(router.profileHomes()),new Set(['/mock/hermes','default']));
  assert.throws(()=>router.consumerScope({...coding,profile_home:'/mock/hermes'}),{code:'NATIVE_PROFILE_BINDING_CONFLICT',status:503});
  for(const [id,binding,host] of [['a1',owner,a],['b1',coding,b]] as const){
    const bound=router.consumerScope(binding);
    await router.amendRun(id,'change','amend',bound);await router.cancel(id,bound);
    assert.deepEqual(host.calls.filter(x=>/^(amend|cancel):/.test(x)),['amend:'+id,'cancel:'+id]);
  }
  const next=await submit('next');await until(()=>b.streams.has('b2'));
  assert.equal(admission.findNativeBinding('owner','next',next.processed_event.processed_event_id)?.harness_id,'codexLike');
  const replies=await Promise.all(([['a1','normal'],['b1',session]] as const).map(([run_id,session_id])=>
    runtime.tool('paios_open_reply',{context:{run_id,session_id,tool_call_id:'open'},args:{reply_mode:'text'}})));
  for(const reply of replies)assert.partialDeepStrictEqual(reply,{status:'opened'});
  a.finish('a1');b.finish('b1');b.finish('b2');
  await until(async()=>!(await storage.list('admission-inputs')).length);
  assert.deepEqual(delivered,['answer b1']);
  const scheduled=await runtime.authenticate('scheduled');
  for(const [device,s,id,run] of [[source,'normal',origin,'a1'],[scheduled,session,buildId,'b1']] as const){
    const sealed=await runtime.result(device,s,id,{text_replay:'sealed'});
    assert.equal(sealed.result.reply_text,'answer '+run);
  }
  const unit='deleg_11223344',native_session_id=coding.requested_session_id,key=digest([coding.profile,native_session_id,unit]);
  const captured_at=new Date().toISOString();
  await storage.publish('native-completion-events',key,Buffer.from(canonical({principal_id:'owner',session_id:session,unit,
    origin_processed_event_id:buildId,run_id:'b1',profile:coding.profile,native_session_id,native_row_id:1,captured_at})));
  const wake=await runtime.submit({schema_version:EVENT_SCHEMA,event_id:'native-completion:'+key,captured_at,device_id:'mac',device_type:'mac',
    source:{channel:scheduled.channel},media_type:'app_event',mime:'application/json',representation:'uploaded_original',
    payload:Buffer.from(canonical({kind:'capability_result',origin_processed_event_id:buildId,native_completion:{key,unit}}))},scheduled,session,false);
  await until(()=>b.streams.has('b3'));b.finish('b3');
  await until(async()=>!(await storage.list('admission-inputs')).length);
  assert.deepEqual(await admission.getNativeBinding('owner',session,wake.processed_event.processed_event_id),coding);
  const work=await runtime.workRecords();
  const rows=await Promise.all((await storage.list('admission-hooks')).map(async k=>JSON.parse(Buffer.from(await storage.read('admission-hooks',k)).toString())));
  for(const [s,id,home] of [['normal',origin,'/mock/hermes'],[session,buildId,'default'],[session,wake.processed_event.processed_event_id,'default']] as const){
    const ownerKey=digest({principal_id:'owner',session_id:s,processed_event_id:id});
    const runRecord=work.get('owner',runWorkId(ownerKey));
    assert.equal(runRecord?.hook_root_terminal,'completed');
    assert.equal(runRecord?.hook_profile,home);
    const records=rows.filter(row=>row.owner===ownerKey);
    assert.equal(records.some(row=>['root','root_run','root_terminal'].includes(row.kind)),false);
    assert.deepEqual([...new Set(records.map(row=>row.profile))],[home]);
  }
});

test('unknown acceptance replays the frozen create and restart resumes the bound stream',{timeout:TEST_HANG_TIMEOUT_MS},async t=>{
  const {a,b,storage,start}=fixture(t),first=await start();
  const create=a.client.create;
  a.client.create=async(...args)=>{a.client.create=create;a.keys.push(args[1]);throw new Error('response lost');};
  const {processed_event:d}=await first.submit('retry'),id=d.processed_event_id;
  await until(()=>first.admission.get('owner','retry',id)?.retry_reason==='acceptance_unknown');
  first.router.setRoutes(swapped);
  await first.admission.reconcile('owner','retry',id);
  await until(()=>a.streams.has('a2'));await first.close();
  const second=await start(swapped);await second.admission.recover();
  await until(()=>a.streams.has('a2'));a.finish('a2');
  await until(async()=>!(await storage.list('admission-inputs')).length);
  assert.deepEqual(a.keys,[a.keys[0],a.keys[0]]);assert.deepEqual(b.keys,[]);
  assert.equal((await second.runtime.result(second.source,'retry',id,{text_replay:'sealed'})).result.reply_text,'answer a2');
});
