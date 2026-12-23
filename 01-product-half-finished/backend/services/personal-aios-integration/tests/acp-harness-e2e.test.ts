import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createAcpHarness} from '../src/acp/harness.ts';
import {createHarnessRouter,createPersonalAIOSAssembly,ReminderScheduler} from '../src/assembly.ts';
import {EVENT_SCHEMA,digest,sha256} from '../src/contracts.ts';
import type {HarnessMcpBinding} from '../src/harness-contract.ts';
import {StaticFixtureDeviceAuthority} from '../src/source-authority.ts';
import {PosixStorage} from '../src/storage.ts';
import {VoiceprintRegistry} from '../src/voiceprint/registry.ts';
import {sourceClient} from './native-source-fixture.ts';
import {policy} from './sealed-replay-check.ts';
import {scope,waitForCondition as until} from './support/harness.ts';
import {SkyHarnessController} from '../src/sky-harness/index.ts';
import {SEND_CONSENTS} from '../src/capability/send-identity.ts';
import {succeeded,to_mcp_result} from '../../../../../capability/sdk/ts/receipt.ts';

const program=`
import {agent,ndJsonStream,PROTOCOL_VERSION} from '@agentclientprotocol/sdk';
import {Readable,Writable} from 'node:stream';
const sessions=new Map();
agent().onRequest('initialize',()=>({protocolVersion:PROTOCOL_VERSION,agentCapabilities:{mcpCapabilities:{http:true}}}))
.onRequest('session/new',async({params})=>{
  const {url,headers}=params.mcpServers[0],authorization=headers[0].value;
  const rpc=async(method,params={})=>{
    const res=await fetch(url,{method:'POST',headers:{authorization,'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    return res.ok?(await res.json()).result:res.status;
  };
  const reminder=args=>rpc('tools/call',{name:'paios_reminder',arguments:args});
  const init=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}});
  const list=await rpc('tools/list');
  const isolated=await Promise.all(['/internal/capability/mcp','/internal/desktop/mcp','/internal/hermes/tools/paios_reminder']
    .map(async path=>(await fetch(new URL(path,url),{method:'POST',headers:{authorization},body:'{}'})).status));
  const sessionId=String(sessions.size);
  sessions.set(sessionId,{rpc,reminder,summary:{isolated,version:init.protocolVersion,scoped:/^Bearer paios_hmcp_[a-f0-9]{64}$/.test(authorization),
    clean:!/"(_context|owner_requested)":/.test(JSON.stringify(list)),visible:list.tools?.some(t=>t.name==='paios_reminder'),
    early:await reminder({action:'list'})}});
  return {sessionId};
}).onRequest('session/prompt',async({client,params:{sessionId}})=>{
  const {rpc,reminder,summary}=sessions.get(sessionId);
  if(process.argv[1]==='send'){
    const result=sessionId==='0'?await rpc('tools/call',{name:'paios_sky_harness',arguments:{
      action:'send',channel:'wechat',recipient:'首次联系人',instruction:'发一句你好'}}):null;
    await client.notify('session/update',{sessionId,update:{sessionUpdate:'agent_message_chunk',
      content:{type:'text',text:result?JSON.stringify({error:!!result.isError,state:result.structuredContent?.status?.state}):'done'}}});
    return {stopReason:'end_turn'};
  }
  const tools=(await rpc('tools/list')).tools;
  summary.listed=tools.some(t=>t.name==='paios_reminder');
  const create={action:'create',text:'water',fire_at:new Date(Date.now()+3600000).toISOString()};
  summary.blocked=(await reminder({...create,text:'blocked',owner_requested:true})).isError;
  if(summary.visible){
    summary.created=(await reminder(create)).structuredContent?.status.state;
    summary.spoof=(await reminder({action:'list',_context:{session_id:'other',run_id:'other'}})).structuredContent?.status.state;
    summary.registry=(await rpc('tools/call',{name:'paios_capability_registry',arguments:{action:'status'}})).structuredContent?.status.state;
    summary.people=(await rpc('tools/call',{name:'paios_people',arguments:{_operation:'spoof'}})).structuredContent?.status.state;
  }
  const name='list_allowed_directories';
  summary.desktop=tools.find(t=>t.name===name)?.inputSchema??null;
  const result=await rpc('tools/call',{name,arguments:{owner_requested:true}});
  summary.state=result.isError?'blocked':result.structuredContent?.status.state;
  if(!summary.visible)await rpc('tools/call',{name:'paios_open_reply',arguments:{reply_mode:'text'}});
  await client.notify('session/update',{sessionId,update:{sessionUpdate:'agent_message_chunk',
    content:{type:'text',text:JSON.stringify(summary)}}});
  return {stopReason:'end_turn'};
}).connect(ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin)));
`;

async function setup(t:test.TestContext,sky_harness?:SkyHarnessController){
  const dir=mkdtempDisposableSync(join(tmpdir(),'acp-')),storage=new PosixStorage(join(dir.path,'storage'));
  const cleanup=scope(t);
  cleanup.defer(()=>dir.remove());
  const reminders=ReminderScheduler.open(join(dir.path,'reminders'));
  cleanup.defer(()=>reminders.close());
  const device={principal_id:'owner',device_id:'phone',device_type:'phone' as const,consent_ref:'test',route_version:'v1',output_modes:['text']};
  const sourceAuthority=Object.assign(new StaticFixtureDeviceAuthority([{...device,channel:'chat',token_sha256:sha256('phone')},
    {...device,channel:'background_scheduled',token_sha256:sha256('scheduled')}]),{scheduled:async()=>sourceAuthority.authenticate('scheduled')});
  const old={run_id:'hermes-old',session_id:'first',conversation_session_id:'first',status:'running',output:'original'};
  const hermes=sourceClient({create:async()=>old,status:async()=>old,cancel:async()=>old});
  let binding:HarnessMcpBinding;
  const issued=new Map<string,{url:string;token:string}>();
  const acp=createAcpHarness({command:process.execPath,args:['--input-type=module','-e',program,sky_harness?'send':'desktop'],cwd:process.cwd(),mcp:{
    mintRunToken(req){const mount=binding.mintRunToken(req);issued.set(req.run_id,mount);return mount;},
    revokeRunToken:id=>binding.revokeRunToken(id)}});
  cleanup.defer(()=>acp.close());
  const router=createHarnessRouter({harnesses:{hermes,acp},routes:sky_harness?{default:'acp'}:{default:'hermes',profiles:{coding:'acp'}},
    extensions:{capability:async op=>{assert.equal(op,'package-list');return {tools:[],managed_packages:[]};}}});
  const internal_token=randomUUID();
  const http:Parameters<typeof createPersonalAIOSAssembly>[0]['http']={internal_token,max_request_bytes:65536,request_timeout_ms:10000};
  const {runtime,server,close}=createPersonalAIOSAssembly({storage,native:router,admission:policy,skill:'test',sourceAuthority,
    reminders,voiceprint:new VoiceprintRegistry(storage,{id:'fixture',dim:32,sha256:'a'.repeat(64)}),
    attachHarnessMcp:mcp=>{binding=mcp;},max_event_bytes:65536,max_read_bytes:65536,
    http,...(sky_harness?{sky_harness}:{})});
  cleanup.defer(close);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const source=await runtime.authenticate('phone');
  const submit=(session:string,speaker?:string)=>runtime.submit({schema_version:EVENT_SCHEMA,event_id:session,device_id:'phone',
    device_type:'phone',captured_at:new Date().toISOString(),source:{channel:'chat'},representation:'uploaded_original',
    ...(speaker?{media_type:'app_event' as const,mime:'application/json',payload:Buffer.from(JSON.stringify({kind:'voice_turn',speaker,user:'test'}))}:
      {media_type:'text' as const,mime:'text/plain;charset=utf-8',payload:Buffer.from(sky_harness?'微信给首次联系人发一句你好':'remind me')})},source,session,!speaker);
  return {runtime,server,http,internal_token,storage,reminders,old,submit,router,issued,acp,source};
}

test('live routing, scoped handshake, P0 refusal, TS execution and sealed receipts',{timeout:60000},async t=>{
  const {runtime,server,http,internal_token,storage,reminders,old,submit,router,issued,acp,source}=await setup(t);
  const gateway=runtime.capabilityGateway,decide=gateway.decide.bind(gateway);
  t.mock.method(gateway,'decide',async(...args:Parameters<typeof decide>)=>args[1].args.text==='blocked'&&args[0].scope==='owner'?
    {action:'approve',message:'confirmation required',rule_key:'test'}:decide(...args));
  const schema={properties:{owner_requested:{type:'boolean'}},maxProperties:1};
  const entered=Promise.withResolvers<void>(),cancelled=Promise.withResolvers<void>();
  let calls=0;
  http.desktop=async()=>assert.fail('unexpected internal desktop access');
  http.desktop_mcp={tools:()=>[{name:'list_allowed_directories',inputSchema:schema}],
    async callTool(name,args,{signal,principal_id}){
      assert.equal(name,'list_allowed_directories');
      assert.deepEqual(args,{});
      assert.equal(principal_id,'owner');
      assert.equal(signal.aborted,false);
      if(++calls===1){entered.resolve();await cancelled.promise;}
      else{await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));cancelled.resolve();}
      return to_mcp_result(succeeded());
    }};
  const origin=(await submit('first')).processed_event.processed_event_id;
  await until(()=>!!runtime.admission.find(old.run_id));
  router.setRoutes({default:'acp',profiles:{coding:'hermes'}});
  for(const role of ['owner','guest','owner_uncertain']){
    const accepted=await submit(role,role==='owner'?undefined:role==='guest'?'speaker:guest':role);
    const session=accepted.admission!.session_id,id=accepted.processed_event.processed_event_id;
    const record=await until(()=>runtime.admission.getAsync('owner',session,id),r=>!!r?.run_id);
    const run_id=record!.run_id!,{url,token}=issued.get(run_id)!;
    const post=(path:string,key:string)=>fetch(new URL(path,url),{method:'POST',headers:{Authorization:'Bearer '+key},body:'{}'});
    if(role==='owner'){
      await entered.promise;
      assert.equal(server.bodyBudgetSnapshot().reserved_bytes,0);
      assert.equal((await post(url,internal_token)).status,401);
      const controller=new AbortController();
      const pending=fetch(url,{method:'POST',headers:{Authorization:'Bearer '+token},signal:controller.signal,
        body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'list_allowed_directories'}})});
      await until(()=>calls===2);
      controller.abort();
      await assert.rejects(pending,{name:'AbortError'});
      await cancelled.promise;
    }
    const final=await until(()=>acp.status(run_id),run=>run.status!=='running');
    assert.equal(final.status,'completed');
    const owner=role==='owner';
    assert.deepEqual(JSON.parse(final.output!),{isolated:[401,401,401],version:'2025-06-18',scoped:true,clean:true,visible:owner,early:403,listed:owner,blocked:true,
      desktop:owner?{properties:{},maxProperties:1}:null,state:owner?'succeeded':'blocked',
      ...(owner?{created:'succeeded',spoof:'succeeded',people:'succeeded',registry:'succeeded'}:{})});
    assert.equal((await post(url,token)).status,401);
    const all=await gateway.ledger.calls({principal_id:'owner',run_id});
    const desktop=all.filter(row=>row.tool==='mcp__desktop__list_allowed_directories');
    assert.ok(desktop.some(row=>row.receipt.status.state===(owner?'succeeded':'rejected')));
    const rows=all.filter(row=>!desktop.includes(row));
    assert.equal(rows[0]?.receipt.status.reason_code,'CAPABILITY_PRE_DISPATCH_BLOCKED');
    assert.deepEqual(rows.slice(1).map(row=>row.tool), (owner?['reminder','reminder','capability_registry','people']:['open_reply'])
      .map(name=>'mcp__platform_ts__paios_'+name));
    assert.ok(rows.slice(1).every(row=>row.receipt.status.state==='succeeded'));
    await until(async()=>(await runtime.admission.getAsync('owner',session,id))?.state==='completed');
    assert.equal((await runtime.result(source,session,id)).result.reply_phase,'sealed');
  }
  assert.ok(schema.properties.owner_requested);
  assert.equal(calls,2);
  assert.deepEqual(reminders.activeOnce('owner').map(r=>r.text),['water']);
  await runtime.tool('paios_open_reply',{context:{run_id:old.run_id,session_id:'first',tool_call_id:'open'},args:{reply_mode:'text'}});
  old.status='completed';
  await until(async()=>!(await storage.list('admission-inputs')).length);
  assert.equal((await runtime.result(source,'first',origin,{text_replay:'sealed'})).result.reply_text,'original');
});

test('ACP first send waits for owner approval, executes on platform and follows up on ACP',{timeout:60000},async t=>{
  const launches:unknown[]=[];
  const sky=new SkyHarnessController({desktopRelay:{
    async resolveTarget(){return {device_id:'mac'};},
    async invoke(_,name,args){
      launches.push([name,args.goal,args.authorized_send_recipients]);
      return {device_id:'mac',structured:args};
    }},grant:{async mint(){return {provider:'dashscope',model:'fixture',voice:'v',dialect:'nested-audio',
      realtime_url:'wss://fixture.invalid',ephemeral_token:'fixture',expires_at:new Date(Date.now()+600000).toISOString()};}}});
  const {runtime,storage,source,submit,issued,acp,router}=await setup(t,sky);
  const transport=t.mock.method(router,'capability');
  const accepted=await submit('send'),id=accepted.processed_event.processed_event_id,session=accepted.admission!.session_id;
  await until(async()=>(await runtime.admission.getAsync('owner',session,id))?.state==='completed');
  const [run]=issued.keys();
  assert.deepEqual(JSON.parse((await acp.status(run!)).output!),{error:false,state:'waiting'});
  assert.deepEqual(launches,[]);
  const cards=await runtime.voiceConfirmations(source);
  assert.equal(cards.length,1);
  const {confirmation_id,text}=cards[0]!;
  assert.match(text!,/首次联系人.*\n.*发一句你好/);
  await runtime.confirmVoice(source,{confirmation_id,choice:'approve',auth:'touch_id'});
  await until(async()=>issued.size===2&&!(await storage.list('admission-inputs')).length);
  const follow=await acp.status([...issued.keys()][1]!);
  assert.equal(follow.status,'completed');
  assert.equal(follow.output,'done');
  assert.deepEqual(launches,[['sky_harness_start','发一句你好',[{channel:'wechat',recipient:'首次联系人'}]]]);
  const rows=await runtime.capabilityGateway.ledger.current({principal_id:'owner',run_id:run!});
  assert.equal(rows[0]?.receipt.status.state,'accepted');
  const key=digest({principal_id:'owner',kind:'send',recipient:'wechat:name:首次联系人',task_type:'message.text'});
  assert.equal(JSON.parse(Buffer.from(await storage.read(SEND_CONSENTS,key)).toString()).confirmation_id,confirmation_id);
  assert.ok(!transport.mock.calls.some(c=>c.arguments[0]==='execute'));
});
