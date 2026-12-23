import {mkdtempDisposableSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createHarnessRouter,createPersonalAIOSAssembly,ReminderScheduler,ScheduledTaskScheduler} from '../src/assembly.ts';
import {EVENT_SCHEMA,sha256} from '../src/contracts.ts';
import {NATIVE_RUN_SHAPE_SHA256,NativeNotAcceptedError,type NativeRun} from '../src/hermes-client.ts';
import {RawArchive} from '../src/archive.ts';
import {UnifiedIngress} from '../src/ingress.ts';
import {OutputTargetAuthority} from '../src/routing.ts';
import {GLASSES_CAPABILITIES,StaticFixtureDeviceAuthority,PHONE_CAPABILITIES} from '../src/source-authority.ts';
import {policy} from './sealed-replay-check.ts';
import {scope,waitForCondition} from './support/harness.ts';

import { Ajv } from 'ajv';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {CapabilityGateway} from '../src/capability/gateway.ts';
import {nativeToolRefusal} from '../src/capability/scope.ts';
import {PosixStorage} from '../src/storage.ts';
import { enabledToolSchemas } from '../src/tool-contracts.ts';
import { prepareMemoryCommand, type MemoryCommandInput } from '../src/memory/tools.ts';
import { commandDigest } from '../src/memory/contracts.ts';

test('platform gateway withholds owner data schemas and blocks forged dispatch for restricted scope',async t=>{
  const root=await mkdtemp(join(tmpdir(),'paios-scope-contract-')),storage=new PosixStorage(root);
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const gateway=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
  const schemas=enabledToolSchemas({memory:true,sky_harness:true,health:true,contacts:true,reminders:true,scheduled_tasks:true,visual:true,voiceprint:true});
  for(const scope of ['owner','owner_uncertain','guest','build','care']){
    const binding={principal_id:'owner',run_id:'run',scope,invocation:'interactive' as const,
      native:{conversation:false,grant_toolsets:['desktop','terminal','file']}};
    const names=gateway.modelTools(binding,schemas).map(schema=>schema.name);
    const allowedDispatch=(tool_name:string)=>!nativeToolRefusal(binding,tool_name);
    for(const name of ['paios_health_query','paios_contacts_search','paios_reminder','paios_scheduled_task','paios_visual_recall','paios_visual_delete','paios_people','paios_speaker_name','paios_personality_zone','paios_sky_harness']){
      const allowed=scope==='owner'||scope==='care'&&name==='paios_health_query';
      assert.equal(names.includes(name),allowed,scope+':'+name);
      assert.equal(allowedDispatch(name),allowed,scope+':'+name);
    }
    for(const name of ['paios_terminal_question','paios_call_offer'])
      assert.equal(allowedDispatch(name),['owner','care'].includes(scope));
    assert.equal(allowedDispatch('paios_open_reply'),true);
    const conversation={...binding,native:{...binding.native,conversation:true}};
    for(const name of ['paios_l3_commit','paios_l3_forget']){
      assert.equal(gateway.modelTools(conversation,schemas).some(schema=>schema.name===name),scope==='owner');
      assert.equal(nativeToolRefusal(conversation,name)===undefined,scope==='owner');
    }
  }
});

function input(): MemoryCommandInput {
  const evidence = {event_id: 'event', processed_event_id: 'processed', raw_ref: `l5:${'1'.repeat(64)}`,
    archive_revision: '2'.repeat(64), time_range: {kind: 'instant' as const, timebase_id: 'clock', at_ms: 0}};
  return {command_id: 'command', operation: 'create', expected_version: 0, evidence_refs: [evidence],
    assertion: {assertion_id: 'assertion', kind: 'inference', subject_ref: {type: 'unknown_subject', id: 'unknown'},
      predicate: 'role', value: 'coordinator', scope: {principal_id: 'owner', purpose: 'advice', situation: 'work',
        role: 'unknown', evaluation_frame: 'business'}, evidence_refs: [evidence], evidence_status: 'available',
      unknown_conditions: ['identity unknown'], conflicts: [], status: 'candidate', applicability_status: 'applicable',
      relation_to_peers: 'unknown', typed_scores: {}, depends_on: []}};
}
test('enabled central schema registers only implemented tools and leaves confirmation out of model tools', () => {
  assert.deepEqual(enabledToolSchemas({memory: false}).map(s => s.name), ['paios_l5_read', 'paios_l5_locate', 'paios_open_reply','paios_personality_zone','paios_task_amend','paios_capability_registry','paios_terminal_question','paios_call_offer','paios_glasses_pay','paios_visual_delete','paios_payment','paios_avatar','paios_senses']);
  assert.deepEqual(enabledToolSchemas({memory: true}).map(s => s.name),
    ['paios_l5_read', 'paios_l5_locate', 'paios_open_reply','paios_personality_zone','paios_task_amend', 'paios_l3_query', 'paios_l3_inspect', 'paios_l3_commit', 'paios_l3_forget','paios_capability_registry','paios_terminal_question','paios_call_offer','paios_glasses_pay','paios_visual_delete','paios_payment','paios_avatar','paios_senses']);
  assert.equal(enabledToolSchemas({memory: true, actions: true}).some(s => s.name === 'paios_action_request'), true);
  // Owner-only ambient tools appear only with the journal / voiceprint registry they serve.
  assert.deepEqual(enabledToolSchemas({memory: false, ambient: true, voiceprint: true}).map(s => s.name).slice(5),
    ['paios_capability_registry','paios_terminal_question','paios_call_offer','paios_glasses_pay','paios_visual_delete','paios_payment','paios_avatar','paios_senses','paios_ambient_journal_search', 'paios_speaker_name','paios_people']);
  assert.equal(enabledToolSchemas({memory: false, ambient: true}).some(s => s.name === 'paios_speaker_name'), false);
  assert.deepEqual(enabledToolSchemas({memory: false, voiceprint: true}).find(s => s.name === 'paios_speaker_name')!.parameters.required, ['speaker']);
  for (const schema of enabledToolSchemas({memory: true})) {
    assert.equal(schema.parameters.type, 'object'); assert.equal(schema.parameters.additionalProperties, false);
    assert.equal(schema.name.includes('action'), false); assert.equal(schema.name.includes('confirm'), false);
    for (const field of ['principal_id', 'run_id', 'session_id', 'authenticated', 'authorize', 'consent_ref']) {
      assert.equal(field in schema.parameters.properties, schema.name==='paios_task_amend'&&field==='run_id');
    }
  }
  const commit = enabledToolSchemas({memory: true}).find(s => s.name === 'paios_l3_commit')!;
  const read = enabledToolSchemas({memory: false}).find(s => s.name === 'paios_l5_read')!;
  const pay=new Ajv().compile(enabledToolSchemas({memory:false}).find(s=>s.name==='paios_glasses_pay')!.parameters);
  assert.ok(pay({}));assert.equal(pay({amount:10}),false);
  assert.deepEqual(read.parameters.required, []);
  assert.ok(read.parameters.properties.source_range);
  assert.equal((read.parameters.properties.track_ids as any).uniqueItems, true);
  assert.equal(commit.parameters.required.includes('payload_sha256'), false);
  assert.equal('payload_sha256' in commit.parameters.properties, false);
  assert.deepEqual(commit.parameters.required, []);
  assert.equal(commit.parameters.oneOf!.length, 2);
  const action = enabledToolSchemas({memory: true, actions: true}).find(s => s.name === 'paios_action_request')!;
  for (const field of ['action_id', 'payload_sha256', 'consent_ref', 'run_id']) {
    assert.equal(field in action.parameters.properties, false);
  }
});
test('contract consumers cannot mutate future schema responses', () => {
  const first = enabledToolSchemas({memory: true}); first[0]!.parameters.required.push('principal_id');
  first[0]!.parameters.properties.principal_id = {type: 'string'};
  assert.equal(enabledToolSchemas({memory: true})[0]!.parameters.required.includes('principal_id'), false);
  assert.equal('principal_id' in enabledToolSchemas({memory: true})[0]!.parameters.properties, false);
});
test('MEM derives identical stable digest for omitted or correct supplied digest without changing arguments', () => {
  const args = input(); const before = structuredClone(args);
  const prepared = prepareMemoryCommand(args);
  assert.equal(prepared.payload_sha256, commandDigest(args as Omit<typeof prepared, 'payload_sha256'>));
  assert.deepEqual(args, before);
  assert.deepEqual(prepareMemoryCommand(prepared), prepared);
  assert.equal(prepareMemoryCommand({...args, expected_version: 1}).payload_sha256 === prepared.payload_sha256, false);
});
test('forged supplied digest and top-level caller/run/authorization fields reject at MEM boundary', () => {
  assert.throws(() => prepareMemoryCommand({...input(), payload_sha256: '0'.repeat(64)}), /DIGEST_MISMATCH/);
  for (const key of ['principal_id', 'run_id', 'session_id', 'authenticated', 'authorization', 'authorize', 'consent_ref', 'unknown']) {
    assert.throws(() => prepareMemoryCommand({...input(), [key]: 'model supplied'}), /UNKNOWN_COMMAND_ARGUMENT/);
  }
  assert.throws(() => prepareMemoryCommand([]), /INVALID_COMMAND/);
  const args = input() as Partial<MemoryCommandInput>; delete args.command_id;
  assert.throws(() => prepareMemoryCommand(args), /ARGUMENT_REQUIRED/);
});

test('public commit schema accepts exactly full command or dual references', () => {
  const schema = enabledToolSchemas({memory: true}).find(s => s.name === 'paios_l3_commit')!;
  // This matrix checks parameter forms. Domain time formats retain their original authority.
  const validate = new Ajv({strict: true, strictRequired: false, validateFormats: false}).compile(schema.parameters);
  const refs = {proposal_ref: 'l3-proposal:owned:proposal', decision_ref: 'l3-decision:owned:decision'};
  assert.equal(validate(input()), true);
  assert.equal(validate(refs), true);
  for (const invalid of [{}, {proposal_ref: refs.proposal_ref}, {decision_ref: refs.decision_ref},
    {...input(), ...refs}, {...input(), proposal_ref: refs.proposal_ref}, {...refs, command_id: 'command'}])
    assert.equal(validate(invalid), false);
  for (const key of ['principal_id', 'run_id', 'session_id', 'authenticated', 'authorization', 'authorize', 'consent_ref']) {
    assert.equal(validate({...input(), [key]: 'forged'}), false);
    assert.equal(validate({...refs, [key]: 'forged'}), false);
  }
  const incomplete = input() as unknown as {assertion: Partial<MemoryCommandInput['assertion']>};
  delete incomplete.assertion.evidence_refs;
  assert.equal(validate(incomplete), false);
  schema.parameters.oneOf!.push({required: ['authorize']});
  (schema.parameters.properties.assertion as {required: string[]}).required.push('authorize');
  const fresh = enabledToolSchemas({memory: true}).find(s => s.name === 'paios_l3_commit')!;
  assert.equal(fresh.parameters.oneOf!.length, 2);
  assert.equal((fresh.parameters.properties.assertion as {required: string[]}).required.includes('authorize'), false);
});

test('public forget contract can select one exact evidence source',()=>{
  const schema=enabledToolSchemas({memory:true}).find(s=>s.name==='paios_l3_forget')!;
  const validate=new Ajv({strict:true,validateFormats:false}).compile(schema.parameters);
  const request={command_id:'forget',assertion_id:'assertion',expected_version:1,
    scope:'l3_live_payloads_all_versions',retention:'audit_metadata'};
  assert.equal(validate(request),true);
  assert.equal(validate({...request,evidence_ref:input().evidence_refs[0]}),true);
  const {time_range,...imported}=input().evidence_refs[0]!;
  assert.equal(validate({...request,evidence_ref:imported}),true);
  assert.equal(validate({...request,evidence_ref:{raw_ref:input().evidence_refs[0]!.raw_ref}}),false);
});


test('place contracts bound history and require exact geofence operations and forget confirmation', () => {
  const schemas = enabledToolSchemas({memory: false, places: true});
  assert.deepEqual(schemas.slice(-3).map(s => s.name), ['paios_place_history', 'paios_geofences', 'paios_place_forget']);
  const ajv = new Ajv({strict: true, strictRequired: false, validateFormats: false});
  const history = ajv.compile(schemas.find(s => s.name === 'paios_place_history')!.parameters);
  assert.equal(history({view: 'visits', time_zone: 'Asia/Shanghai', place_id: 'wgs84:30.000,120.000', cursor: 0, limit: 100}), true);
  for (const args of [{view: 'visits'}, {view: 'unknown', time_zone: 'UTC'},
    {view: 'visits', time_zone: 'UTC', cursor: -1}, {view: 'visits', time_zone: 'UTC', limit: 101},
    {view: 'visits', time_zone: 'UTC', from: '2026-10-13T00:00:00+08:00'}]) assert.equal(history(args), false);
  const geofences = ajv.compile(schemas.find(s => s.name === 'paios_geofences')!.parameters);
  const region = {id: 'home', label: '家', latitude: 30, longitude: 120, radius_m: 100};
  for (const args of [{action: 'list'}, {action: 'set', region}, {action: 'remove', region_id: 'home'}]) assert.equal(geofences(args), true);
  for (const args of [{action: 'set'}, {action: 'remove'}, {action: 'list', region},
    {action: 'set', region, region_id: 'home'}, {action: 'set', region: {...region, label: 'home'}},
    {action: 'set', region: {...region, latitude: 91}}, {action: 'set', region: {...region, radius_m: 1001}}]) assert.equal(geofences(args), false);
  const forget = ajv.compile(schemas.find(s => s.name === 'paios_place_forget')!.parameters);
  assert.equal(forget({confirm: true}), true);
  for (const args of [{}, {confirm: false}, {confirm: true, principal_id: 'forged'}]) assert.equal(forget(args), false);
});

test('exact L5 owner deletion stays enabled without optional visual indexes and rejects mixed scopes',()=>{
  const schema=enabledToolSchemas({memory:false}).find(tool=>tool.name==='paios_visual_delete')!;
  const validate=new Ajv({strict:false,formats:{'date-time':true}}).compile(schema.parameters),ref=`l5:${'a'.repeat(64)}`;
  assert.equal(validate({raw_refs:[ref]}),true);
  assert.equal(validate({raw_refs:[ref,`l5-quarantine:${'b'.repeat(64)}`]}),true);
  assert.equal(validate({from:'2026-10-14T00:00:00Z',until:'2026-10-15T00:00:00Z'}),true);
  assert.equal(validate({raw_refs:[ref],from:'2026-10-14T00:00:00Z',until:'2026-10-15T00:00:00Z'}),false);
  assert.equal(validate({raw_refs:[]}),false);assert.equal(validate({raw_refs:['foreign-ref']}),false);
});

test('avatar schema requires CAS for approved-look changes and rejects forged identity or confirmation',()=>{
  const schema=enabledToolSchemas({memory:false}).find(tool=>tool.name==='paios_avatar')!;
  const validate=new Ajv({strict:false}).compile(schema.parameters);
  for(const args of [{action:'get'},{action:'list'},{action:'change',look_id:'formal',expected_version:0}])assert.ok(validate(args));
  for(const args of [{action:'change',look_id:'formal'},{action:'change',expected_version:0},
    {action:'change',look_id:'formal',expected_version:-1},{action:'get',look_id:'formal'},
    {action:'change',look_id:'formal',expected_version:0,principal_id:'other'},
    {action:'change',look_id:'formal',expected_version:0,owner_confirmed:true}])assert.equal(validate(args),false);
});

test('fixed reminders reject mixed actions, schedules and empty updates',()=>{
  const schema=enabledToolSchemas({memory:false,reminders:true}).find(tool=>tool.name==='paios_reminder')!;
  const valid=new Ajv({strict:true,strictRequired:false}).compile(schema.parameters);
  const cron='0 9 * * *',fire_at='2030-01-01T09:00:00Z',reminder_id='water';
  for(const args of [{action:'create',text:'喝水',cron,repeat:2},{action:'update',reminder_id,repeat:3},
    {action:'pause',reminder_id},{action:'list',include_completed:true}])assert.ok(valid(args));
  for(const args of [{action:'list',text:'x'},{action:'create',text:'x',fire_at,cron},{action:'create',text:'x'},
    {action:'update',reminder_id},{action:'update',reminder_id,fire_at,repeat:1},{action:'create',text:'x',cron,repeat:1001},
    {action:'remove',reminder_id,cron},{action:'resume',reminder_id,principal_id:'other'}])assert.ok(!valid(args));
});

test('scheduled task schema separates management, reasoning and one-shot builds',()=>{
  const schema=enabledToolSchemas({memory:false,scheduled_tasks:true}).find(tool=>tool.name==='paios_scheduled_task')!;
  const valid=new Ajv({strict:true,strictRequired:false}).compile(schema.parameters);
  const cron='0 9 * * *',fire_at='2030-01-01T09:00:00Z',task_id='review',self_check={id:'job:0',source:'cron'};
  const create={action:'create',prompt:'review'},build={...create,fire_at,build:true};
  for(const args of [{...build,self_check},{...create,cron,skills:['read'],repeat:2},{action:'update',task_id,title:'daily'},
    {action:'pause',task_id},{action:'resume',task_id},{action:'list',include_completed:true}])assert.ok(valid(args));
  for(const args of [create,{...create,cron,fire_at},{...create,cron,build:true},{...build,skills:[]},{...build,repeat:2},
    {...create,fire_at,self_check},{...build,self_check:{id:'job'}},{...create,cron,skills:Array(17).fill('x')},
    {action:'list',prompt:'x'},{action:'update',task_id},{action:'update',task_id,build:true},{action:'update',task_id,fire_at,repeat:1},
    {action:'run',task_id,prompt:'override'},{action:'remove',task_id:'invalid id'}])assert.ok(!valid(args));
});

async function pureHarness(t:test.TestContext){
  const dir=mkdtempDisposableSync(join(tmpdir(),'reminder-mcp-')),storage=new PosixStorage(join(dir.path,'central'));
  const clock={now:Date.now()},options={now:()=>clock.now};
  const reminders=ReminderScheduler.open(join(dir.path,'reminders'),options);
  const scheduled_tasks=ScheduledTaskScheduler.open(join(dir.path,'tasks'),options);
  scope(t).defer(()=>dir.remove());
  scope(t).defer(()=>{reminders.close();scheduled_tasks.close();});
  const runs=new Map<string,NativeRun>(),inputs:string[]=[],finish=Promise.withResolvers<void>();
  const native=createHarnessRouter({routes:{default:'pure'},harnesses:{pure:{
    ready:async()=>true,create:async({input,session_id})=>{
      if(session_id.startsWith('cron:')&&input.includes('refuse-once'))throw new NativeNotAcceptedError('gateway_draining');
      const run:NativeRun={schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:'default',
        run_id:'run'+runs.size,session_id,conversation_session_id:session_id,status:'running'};
      inputs.push(input);runs.set(run.run_id,run);return run;
    },
    status:async id=>runs.get(id)!,cancel:async id=>runs.get(id)!,amendRun:async()=>'queued',approve:async()=>undefined,
    async events(id,emit,signal){
      const aborted=new Promise<void>(resolve=>signal!.addEventListener('abort',()=>resolve(),{once:true}));
      if(id!=='run0')return aborted;
      await Promise.race([finish.promise,aborted]);
      if(!signal!.aborted)await emit({event:'run.completed',seq:1,run_id:id,timestamp:Date.now()/1000});
    }
  }}});
  const phone={device_id:'phone',device_type:'phone' as const},internal_token=crypto.randomUUID();
  const device={...phone,principal_id:'owner',capabilities:PHONE_CAPABILITIES,channel:'chat',consent_ref:'test',
    route_version:'v1',output_modes:['text'],token_sha256:sha256('fixture')};
  const archive=new RawArchive(storage,65536);
  const sourceAuthority=Object.assign(new StaticFixtureDeviceAuthority([device,
    {...device,device_id:'glasses',device_type:'glasses',capabilities:GLASSES_CAPABILITIES,token_sha256:sha256('glasses')},
    {...device,channel:'background_scheduled',token_sha256:sha256('scheduled')}]),{
    scheduled:async()=>sourceAuthority.authenticate('scheduled')});
  const {server,runtime,close}=createPersonalAIOSAssembly({storage,native,reminders,scheduled_tasks,archive,sourceAuthority,
    admission:{...policy,native_retry:{max_attempts:1,initial_backoff_ms:1,max_backoff_ms:1}},skill:'test',
    max_event_bytes:65536,max_read_bytes:65536,
    http:{internal_token,max_request_bytes:65536,request_timeout_ms:10000}});
  scope(t).defer(close);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address(),source=await runtime.authenticate('fixture');
  assert.ok(address&&typeof address!=='string');
  const client=new Client({name:'reminders',version:'1'});
  scope(t).defer(()=>client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/internal/capability/mcp`),
    {requestInit:{headers:{Authorization:'Bearer '+internal_token}}}) as Parameters<Client['connect']>[0]);
  await runtime.submit({...phone,schema_version:EVENT_SCHEMA,event_id:'ask',source:{channel:'chat'},captured_at:new Date().toISOString(),
    media_type:'text',mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('提醒我喝水')},source,'chat',true);
  await waitForCondition(()=>!!runtime.admission.find('run0','chat'));
  const context={run_id:'run0',session_id:'chat',tool_call_id:'schedule'};
  return {runtime,client,context,source,clock,runs,inputs,finish,storage,archive};
}

test('pure harness: HTTP MCP schedules, phone syncs, live call recalls and the timer delivers',async t=>{
  const {runtime,client,context,source,clock}=await pureHarness(t);
  assert.equal((await runtime.scheduleContext(context)).platform_reminders,true);
  const seen:unknown[]=[],shown:unknown[]=[];
  scope(t).defer(await runtime.watchReminders(source,async rows=>{seen.push(rows);},error=>{throw error;}));
  scope(t).defer(await runtime.watchCare(source,async(id,text,ref)=>{shown.push({id,text,ref});return true;},undefined,undefined,()=>true));
  const call=async(args:{action:string;text?:string;fire_at?:string})=>{
    const packet=await client.callTool({name:'paios_reminder',arguments:{...args,owner_requested:true,_context:{...context,tool_call_id:args.action}}});
    const receipt=packet.structuredContent as {status:{state:string;reason_code?:string};content:{text:string}[]};
    assert.equal(receipt.status.state,'succeeded',receipt.status.reason_code);
    return JSON.parse(receipt.content[0]!.text);
  };
  const fire_at=new Date(clock.now+100).toISOString(),text='喝水';
  const {reminder}=await call({action:'create',text,fire_at}),id=reminder.id;
  assert.deepEqual((await call({action:'list'})).reminders,[reminder]);
  assert.deepEqual(seen,[[],[{id,text,fire_at}]]);
  const lookup=await runtime.frontLookup(source,{kind:'memory',query:'有哪些提醒',reason:'owner',max_results:5});
  assert.ok(lookup.items.some(item=>item.id==='reminder:'+id&&item.source==='paios_reminder'));
  clock.now+=100;
  await waitForCondition(()=>shown.length>0);
  assert.deepEqual(shown,[{id,text,ref:id}]);
  assert.deepEqual(seen.at(-1),[]);
});

test('pure harness admits HTTP scheduled reasoning and a live child build after parent completion',async t=>{
  const {runtime,client,context,clock,runs,inputs,finish}=await pureHarness(t);
  assert.equal((await runtime.scheduleContext(context)).platform_scheduled_tasks,true);
  const fire_at=new Date(clock.now+100).toISOString(),name='paios_scheduled_task';
  const packet=await client.callTool({name,arguments:{action:'create',prompt:'review',skills:['read'],fire_at,_context:context}});
  const receipt=packet.structuredContent as {status:{state:string;reason_code?:string};content:{text:string}[]};
  assert.equal(receipt.status.state,'succeeded',receipt.status.reason_code);
  clock.now+=100;
  await waitForCondition(()=>inputs.length===2);
  const task=JSON.parse(inputs[1]!).content.app_event;
  assert.equal(task.kind,'scheduled_task');
  assert.equal(task.job_id,JSON.parse(receipt.content[0]!.text).task.id);
  assert.deepEqual(task.skills,['read']);
  const {admission}=runtime,child={session_id:'worker',task_id:'worker',turn_id:'child-turn'};
  await admission.observeHook({hook:'pre_llm_call',payload:{session_id:'chat',task_id:'root',turn_id:'parent',input_sha256:sha256(inputs[0]!)}});
  await admission.observeHook({hook:'subagent_start',payload:{parent_session_id:'chat',parent_turn_id:'parent',
    parent_subagent_id:'root',child_session_id:child.session_id,child_subagent_id:child.task_id}});
  await admission.observeHook({hook:'pre_llm_call',payload:{...child,input_sha256:sha256('build')}});
  await runtime.tool('paios_open_reply',{context:{...context,tool_call_id:'end'},args:{reply_mode:'none'}});
  runs.get('run0')!.status='completed';finish.resolve();
  await waitForCondition(()=>!admission.find('run0'));
  const call={...child,tool_call_id:'build',tool_name:name};
  const bound=await runtime.capabilityToolContext(call);
  assert.ok(bound.context.native_call);
  await runtime.tool(name,{context:bound.context,args:{action:'create',prompt:'build',build:true,fire_at:new Date(clock.now+100).toISOString()}});
  clock.now+=100;
  await waitForCondition(()=>inputs.length===3);
  const build=JSON.parse(inputs[2]!);
  assert.equal(build.kind,'build_task');
  assert.equal(build.build_origin.kind,'owner_request');
  assert.equal(build.input,'提醒我喝水');
});

test('refused scheduler admission produces platform evidence and only the bound self-check can schedule repair',async t=>{
  const {runtime,context,clock,inputs,finish,runs}=await pureHarness(t);
  const name='paios_scheduled_task';
  await runtime.tool(name,{context,args:{action:'create',prompt:'refuse-once',fire_at:new Date(clock.now+100).toISOString()}});
  await runtime.tool('paios_open_reply',{context:{...context,tool_call_id:'end'},args:{reply_mode:'none'}});
  runs.get('run0')!.status='completed';finish.resolve();
  await waitForCondition(()=>!runtime.admission.find('run0'));
  clock.now+=100;
  const entry=await waitForCondition(()=>runtime.admission.find('run1'),Boolean);
  const failure=JSON.parse(inputs[1]!).content.app_event;
  assert.equal(failure.kind,'task_failure');
  assert.equal(failure.evidence_ref.tool,name);
  const check={id:failure.job_id+':0',source:failure.failure_source};
  const repair=(id:string)=>runtime.tool(name,{context:{run_id:'run1',session_id:entry.record.session_id,tool_call_id:id},
    args:{action:'create',build:true,prompt:'repair',self_check:{...check,id},fire_at:new Date(clock.now+100).toISOString()}});
  await assert.rejects(repair('forged'),{code:'BUILD_SELFCHECK_ORIGIN_REQUIRED',status:403});
  await repair(check.id);
  clock.now+=100;
  await waitForCondition(()=>inputs.length===3);
  const build=JSON.parse(inputs[2]!);
  assert.equal(build.kind,'build_task');
  assert.equal(build.build_origin.kind,'system_selfcheck');
  assert.equal(build.build_origin.failed_card,check.id);
});

test('a paired glasses owner gesture does not authorize a scheduled mutation',async t=>{
  const {runtime,archive,storage,clock}=await pureHarness(t);
  const source=await runtime.authenticate('glasses'),session='gesture';
  const d=await new UnifiedIngress(archive).accept({schema_version:EVENT_SCHEMA,event_id:session,device_id:source.device_id,
    device_type:source.device_type,captured_at:new Date().toISOString(),source:{channel:source.channel},media_type:'app_event',
    mime:'application/json',representation:'uploaded_original',payload:Buffer.from(JSON.stringify({kind:'glasses_gesture',intent:'ride',answer:'yes',input_kind:'nod'}))},
    {...source,submission:'owner_gesture'});
  await new OutputTargetAuthority(storage).capture(d,source);
  await runtime.admission.admit(d,session,'controlled');
  await waitForCondition(()=>!!runtime.admission.find('run1'));
  await assert.rejects(runtime.tool('paios_scheduled_task',{context:{session_id:session,run_id:'run1',tool_call_id:'create'},
    args:{action:'create',prompt:'check',fire_at:new Date(clock.now+100).toISOString()}}),{code:'SCHEDULE_OWNER_REQUIRED',status:403});
});
