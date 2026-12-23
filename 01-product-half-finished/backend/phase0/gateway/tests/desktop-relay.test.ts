import {waitForCondition as eventually} from '../../../services/personal-aios-integration/tests/native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {ConnectionQuality,Room,RoomEvent} from '@livekit/rtc-node';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
const {StreamableHTTPClientTransport}=createRequire(import.meta.url)('@modelcontextprotocol/sdk/client/streamableHttp.js') as {StreamableHTTPClientTransport:new(url:URL,options:{requestInit:{headers:Record<string,string>}})=>Transport};
import {CallToolRequestSchema,ListToolsRequestSchema,ElicitRequestSchema,LATEST_PROTOCOL_VERSION,type JSONRPCMessage,type CallToolRequest,type CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import type {Transport} from '@modelcontextprotocol/sdk/shared/transport.js';
import {createDesktopRelay,desktopConfiguration,DESKTOP_MCP_TOPIC} from '../src/desktop-relay.ts';
import {PARTICIPANT_ACTIVE_EVENT} from '../src/sdk-room.ts';
import {createDesktopFiles,DESKTOP_FILE_TOPIC} from '../src/desktop-files.ts';
import {MAC_CAPABILITIES,PHONE_CAPABILITIES,type RegisteredDevice} from '../../../services/personal-aios-integration/src/source-authority.ts';
import {createPersonalAIOSServer} from '../../../services/personal-aios-integration/src/server.ts';
import {PersonalAIOSRuntime,RunAdmission,HermesClient,type NativeRun} from '../../../services/personal-aios-integration/tests/native-source-fixture.ts';
import {createPersistentPublicExecutionOwner} from '../src/persistent-public-execution-owner.ts';
import {PosixStorage} from '../../../services/personal-aios-integration/src/storage.ts';
import {RawArchive} from '../../../services/personal-aios-integration/src/archive.ts';
import {OutputAuthority} from '../../../services/personal-aios-integration/src/output.ts';
import {EVENT_SCHEMA,type RawEvent} from '../../../services/personal-aios-integration/src/contracts.ts';
import type {RealtimeBootstrapConnectedInput} from '../src/realtime-public-control-runtime.ts';
import type {WireAttachment} from '../src/personal-aios-terminal-wire.ts';
import {createDesktopSimulator} from '../tools/mac-product-sim-client.ts';
import {skyHarnessTools} from '../src/sky-harness-relay.ts';
import {presentationTools,textPlanHash} from '../src/presentation-validate.ts';
import {succeeded,to_mcp_result,accepted} from '../../../../../capability/sdk/ts/receipt.ts';
const manifest=JSON.parse(readFileSync(new URL('../../../../../integrations/contracts/desktop-tools.v1.json',import.meta.url),'utf8'));
const ok={content:[{type:'text' as const,text:'ok'}]},token='desktop-relay-internal-test-token',at='2026-10-14T00:00:00.000Z';
const errorCode=(result:unknown)=>(result as {structuredContent?:{error?:{code?:string}}}).structuredContent?.error?.code;
const settle=async()=>{for(let n=0;n<20;n++)await new Promise<void>(resolve=>setImmediate(resolve));};
type MacHandler=(request:CallToolRequest,extra:{requestId:string|number;signal:AbortSignal},server:Server)=>Promise<CallToolResult>;
async function fixture(t:test.TestContext,settings:{sky?:boolean;onSkyHarnessPeerGone?:(principal:string,device:string,code:string)=>void;time_zone?:string;analyzeVision?:HermesClient['analyzeVision'];owner?:boolean;onManifest?:()=>void;stallManifest?:()=> 'partial'|'drop'|undefined;runtime?:Parameters<typeof createDesktopRelay>[0]['runtime'];meeting?:boolean;presentationContext?:()=>unknown;presentationChoices?:()=>unknown;mismatch?:boolean;config?:unknown;capability?:boolean;handler?:MacHandler;prepareDownload?:Awaited<ReturnType<typeof createDesktopFiles>>['prepareDownload']}={}) {
  const root=await fs.mkdtemp(join(tmpdir(),'desktop-relay-')),errors:unknown[]=[],clients:Client[]=[],stops:(()=>void)[]=[],macServers:Server[]=[];
  const rows=['phone','mac','mac-two'].map(id=>({device_id:id,user_id:'owner',device_class:id==='phone'?'iphone':'mac',status:'active',paired_at:at,label:id,
    recipient_public_key:'pk',device_credential_ref:{},media:['data'],governance:{terminal_capabilities:id==='phone'?PHONE_CAPABILITIES:MAC_CAPABILITIES}}));
  const source=(id:string):RegisteredDevice=>({principal_id:'owner',device_id:id,device_type:id==='phone'?'phone':'mac',capabilities:id==='phone'?PHONE_CAPABILITIES:MAC_CAPABILITIES,
    channel:'rtc_typed_text',route_version:'route',output_modes:['text'],consent_ref:'consent'});
  const pool={query:async(sql:string,args:unknown[]=[])=>{if(sql.startsWith('WITH revoked AS')){const row=rows.find(row=>row.device_id===args[0]&&row.user_id===args[1]);if(row)row.status='revoked';return {rows:row?[row]:[]};}
    assert.match(sql,/FROM paired_devices WHERE status = 'active'/);return {rows:rows.filter(row=>row.status==='active')};}};
  const desktopInitialized=Promise.withResolvers<void>();
  const config=desktopConfiguration(settings.config??{})!,runtime=settings.runtime??{time_zone:settings.time_zone??'Asia/Taipei',terminals:()=>[source('mac'),source('mac-two')],desktopReady:async()=>{desktopInitialized.resolve();}},http:Parameters<typeof createPersonalAIOSServer>[1]={internal_token:token,max_request_bytes:1048576,request_timeout_ms:10000,resource_snapshot:()=>({turn:{fixture:'desktop-owner'}})};
  if(settings.owner)await fs.mkdir(join(root,'central'));
  const owner=settings.owner?await createPersistentPublicExecutionOwner({executionOwner:'hermes_text',central:{
    storage:new PosixStorage(join(root,'central')),native:new HermesClient('http://127.0.0.1:1',token,10000,1048576),
    admission:{max_pending_events:8,max_pending_bytes:100000,max_event_age_ms:10000,poll_interval_ms:5,native_idempotency_retention_ms:100000,policy_version:'desktop-fixture'},
    skill:'desktop-fixture',max_event_bytes:8192,max_read_bytes:8192,http},
    t03:{ownerContext:{resolve:async()=>assert.fail('MCP initialize must not resolve a terminal source')}} as never,
    readCurrentBinding:async()=>undefined,deviceId:'phone',participant:{roomPort:new Room()} as never,onError:error=>errors.push(error)}):undefined;
  const files=await createDesktopFiles({...config.files,inbox:join(root,'inbox'),workshop:join(root,'workshop'),onError:error=>errors.push(error)});
  // Register the real relay after the owner has built its HTTP server, with isolated transfer directories.
  const relay=(await createDesktopRelay({...(settings.onSkyHarnessPeerGone?{onSkyHarnessPeerGone:settings.onSkyHarnessPeerGone}:{}),config:settings.config??{},...(settings.capability||settings.meeting?{capabilityCatalog:new Set([...(settings.capability?['mcp__desktop__list_allowed_directories']:[]),...(settings.meeting?['mcp__meeting_assistant__read_deck']:[])])}:{}),analyzeVision:settings.analyzeVision??(async()=>assert.fail('Unexpected vision call')),runtime,sources:{revalidate:async device=>{if(rows.find(row=>row.device_id===device.device_id)?.status!=='active')throw Object.assign(new Error('PAIRED_DEVICE_REVOKED'),{status:403});return device;}},pool:pool as never,http,onError:error=>errors.push(error),files:settings.prepareDownload?{...files,prepareDownload:settings.prepareDownload}:files}))!;
  const listener=owner?.assembly.server??createPersonalAIOSServer(runtime as never,http);await new Promise<void>(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const address=listener.address();assert.ok(address&&typeof address!=='string');const url=new URL(`http://127.0.0.1:${address.port}/internal/desktop/mcp`);
  const connect=async()=>{const client=new Client({name:'hermes-fixture',version:'1'},{capabilities:{elicitation:{form:{}}}}),transport=new StreamableHTTPClientTransport(url,{requestInit:{headers:{authorization:`Bearer ${token}`}}});
    clients.push(client);client.onerror=error=>errors.push(error);await client.connect(transport);return {client,transport};};
  t.after(async()=>{for(const client of clients)await client.close();for(const stop of stops)stop();for(const server of macServers)await server.close();await relay.close();if(owner)await owner.bridge.close!();else await listener.closeAndDrain();await fs.rm(root,{recursive:true,force:true});});
  const {client,transport}=await connect();let streamNo=0;
  const attachMac=async(id='mac',handler:MacHandler=settings.handler??(async()=>ok),mismatch=settings.mismatch??false,presentation=false,waitForReady=true)=>{
    const room=new Room() as any,messages:JSONRPCMessage[]=[],calls:{request:CallToolRequest;id:string|number;signal:AbortSignal}[]=[],frames:unknown[]=[];
    let current=true,listed=false,disconnects=0;room.disconnect=async()=>{disconnects++;};const ready=Promise.withResolvers<void>(),unwatch=relay.watch(()=>{if(listed)ready.resolve();});
    const receive=(message:JSONRPCMessage,identity=`credential-${id}`,declared?:number)=>{const bytes=Buffer.from(JSON.stringify(message)),streamId=`${id}-${++streamNo}`;
      room.handleStreamHeader({streamId,topic:DESKTOP_MCP_TOPIC,mimeType:'application/json',totalLength:BigInt(declared??bytes.length),timestamp:0n,attributes:{v:'1'},contentHeader:{case:'byteHeader',value:{name:'frame'}}},identity);
      if(declared===undefined){room.handleStreamChunk({streamId,content:bytes,chunkIndex:0n});room.handleStreamTrailer({streamId});}return streamId;};
    const macTransport:Transport={start:async()=>{},close:async()=>{},send:async message=>{if('id' in message&&'result' in message&&Array.isArray(message.result.tools)){const stall=settings.stallManifest?.();if(stall){if(stall==='partial')receive(message,undefined,Buffer.byteLength(JSON.stringify(message)));return;}listed=true;}receive(message);if('id' in message&&'result' in message&&Array.isArray(message.result.tools))settings.onManifest?.();}};
    const server=new Server({name:'fake-mac',version:'1'},{capabilities:{tools:{listChanged:true}}});macServers.push(server);
    server.setRequestHandler(ListToolsRequestSchema,async request=>({tools:mismatch?manifest.tools.map((tool:any,index:number)=>index===0?{...tool,description:'wrong version'}:tool):[...manifest.tools,...(presentation?presentationTools:[]),...(settings.sky?skyHarnessTools:[])],...((settings.presentationContext||request.params?._meta?.['ai.yimi.presentation.discover']===true)?{_meta:{...(settings.presentationContext?{'ai.yimi.presentation':settings.presentationContext()}:{}),...(request.params?._meta?.['ai.yimi.presentation.discover']===true?{'ai.yimi.presentation.choices':settings.presentationChoices?.()}: {})}}:{})}));
    server.setRequestHandler(CallToolRequestSchema,async(request,extra)=>{calls.push({request,id:extra.requestId,signal:extra.signal});return handler(request,extra,server);});
    await server.connect(macTransport);
    // Fixture models departure dropping undelivered streams; this is not an SDK close guarantee.
    room.localParticipant={streamBytes:async(options:unknown)=>{frames.push(options);const chunks:Buffer[]=[];return {write:async(bytes:Uint8Array)=>{chunks.push(Buffer.from(bytes));},close:async()=>{if(disconnects)return;const message=JSON.parse(Buffer.concat(chunks).toString('utf8'));messages.push(message);macTransport.onmessage?.(message);}};}};
    const ctx:WireAttachment={device:source(id),room,identity:`credential-${id}`,current:()=>current,leave:()=>room.disconnect(),publish:async()=>{}};
    const detach=relay.extensions.map(extension=>extension.attach?.(ctx)),stop=()=>{current=false;for(const fn of detach)fn?.();unwatch();};stops.push(stop);
    if(waitForReady){await ready.promise;unwatch();}return {room,server,messages,calls,frames,receive,ctx,stop,get disconnects(){return disconnects;},setCurrent:(value:boolean)=>{current=value;}};
  };
  const attachSimulator=async()=>{
    const gateway=new Room() as any,mac=new Room() as any,events:any[]=[];
    const pipe=(room:any,identity:string)=>({streamBytes:async(options:any)=>{
      const streamId=`fixture-${++streamNo}`;room.handleStreamHeader({streamId,topic:options.topic,mimeType:options.mimeType,totalLength:BigInt(options.totalSize),timestamp:0n,attributes:options.attributes,contentHeader:{case:'byteHeader',value:{name:'fixture'}}},identity);
      let index=0n;return {write:async(bytes:Uint8Array)=>{assert.ok(bytes.length<=65536);room.handleStreamChunk({streamId,content:bytes,chunkIndex:index++});},close:async()=>{room.handleStreamTrailer({streamId});}};
    }});
    gateway.localParticipant=pipe(mac,'gateway');mac.localParticipant=pipe(gateway,'credential-mac');
    const host=await createDesktopSimulator(root,mac,'gateway',event=>events.push(event));
    const detach=relay.extensions.map(extension=>extension.attach?.({device:source('mac'),room:gateway,identity:'credential-mac',current:()=>true,leave:async()=>{},publish:async()=>{}}));
    stops.push(()=>{for(const fn of detach)fn?.();});t.after(()=>host.close());
    await desktopInitialized.promise;return {host,events,root};
  };
  const raw=(body:unknown,headers:Record<string,string>={},method='POST',signal?:AbortSignal)=>fetch(url,{method,headers:{authorization:`Bearer ${token}`,accept:'application/json, text/event-stream','content-type':'application/json',...headers},...(method==='GET'?{}:{body:JSON.stringify(body)}),...(signal?{signal}:{})});
  return {relay,http,client,transport,url,connect,attachMac,attachSimulator,source,rows,errors,raw};
}

// Exercise the production owner path: the first terminal owns the relay; a later Mac shares it.
async function assembledMac(t:test.TestContext,paused=false,state=2) {
  const root=await fs.mkdtemp(join(tmpdir(),'desktop-assembly-')),errors:unknown[]=[],gateway=new Room() as any,mac=new Room() as any;
  const transitions:any[]=[],stderr=process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr,'write',(chunk:any,...args:any[])=>{
    try{const row=JSON.parse(String(chunk));if(row.route==='desktop_peer')transitions.push(row);}catch{}
    return stderr(chunk,...args);
  });
  const formal:any[]=[],requests:any[]=[],readiness:boolean[]=[],owners:Awaited<ReturnType<typeof createPersistentPublicExecutionOwner>>[]=[],pauseState={paused};
  const config=desktopConfiguration({})!,files=await createDesktopFiles({...config.files,inbox:join(root,'in'),workshop:join(root,'out'),onError:error=>errors.push(error)});
  const rows=['phone','mac'].map(id=>({device_id:id,user_id:'owner',device_class:id==='phone'?'iphone':'mac',status:'active',paired_at:at,label:id,
    recipient_public_key:'pk',device_credential_ref:{},media:['data'],governance:{terminal_capabilities:id==='phone'?PHONE_CAPABILITIES:MAC_CAPABILITIES}}));
  let stream=0;
  const pipe=(room:any,identity:string)=>({streamBytes:async(options:any)=>{
    const streamId=`assembly-${++stream}`;
    room.handleStreamHeader({streamId,topic:options.topic,mimeType:options.mimeType,totalLength:BigInt(options.totalSize),timestamp:0n,attributes:options.attributes,contentHeader:{case:'byteHeader',value:{name:'frame'}}},identity);
    let index=0n;return {write:async(bytes:Uint8Array)=>room.handleStreamChunk({streamId,content:bytes,chunkIndex:index++}),close:async()=>room.handleStreamTrailer({streamId})};
  }});
  const send=async(message:JSONRPCMessage)=>{
    const bytes=Buffer.from(JSON.stringify(message)),writer=await mac.localParticipant.streamBytes({topic:DESKTOP_MCP_TOPIC,mimeType:'application/json',totalSize:bytes.length,attributes:{v:'1'}});
    await writer.write(bytes);await writer.close();
  };
  // ToolHost.swift accepts initialize/tools/list directly and ignores notifications/initialized.
  mac.registerByteStreamHandler(DESKTOP_MCP_TOPIC,(reader:any)=>{void(async()=>{
    const chunks:Buffer[]=[];for await(const chunk of reader)chunks.push(Buffer.from(chunk));
    const message=JSON.parse(Buffer.concat(chunks).toString());requests.push(message);
    if(message.method==='notifications/paios/ready'){readiness.push(message.params.ready);await send({jsonrpc:'2.0',method:'notifications/paios/state',params:pauseState});return;}
    if(message.id===undefined)return;
    let result:object;
    if(message.method==='initialize')result={protocolVersion:message.params.protocolVersion,capabilities:{tools:{listChanged:false}},serverInfo:{name:'paios-desktop',version:'1'}};
    else if(message.method==='tools/list')result={tools:manifest.tools};
    else if(message.method==='tools/call')result={content:[{type:'text',text:'[]'}],structuredContent:{directories:[]}};
    else throw new Error('Unexpected Mac request '+message.method);
    await send({jsonrpc:'2.0',id:message.id,result});
  })().catch(error=>errors.push(error));});
  gateway.localParticipant={...pipe(mac,'gateway'),sendText:async(text:string)=>{
    const message=JSON.parse(text);formal.push(message);
    // Desktop.start originally sent its persisted pause on active(true), before extension attach.
    if(message.operation==='ready')await send({jsonrpc:'2.0',method:'notifications/paios/state',params:pauseState});
  },publishData:async(bytes:Uint8Array)=>formal.push(JSON.parse(Buffer.from(bytes).toString()))};
  mac.localParticipant=pipe(gateway,'credential-mac');
  Object.defineProperty(gateway,'isConnected',{value:true});
  Object.defineProperty(gateway,'remoteParticipants',{value:new Map([['credential-mac',{identity:'credential-mac',info:{state},trackPublications:new Map()}]])});
  let relay:Awaited<ReturnType<typeof createDesktopRelay>>;
  const central={storage:new PosixStorage(root),native:new HermesClient('http://127.0.0.1:1',token,10000,1048576),
    admission:{max_pending_events:8,max_pending_bytes:100000,max_event_age_ms:10000,poll_interval_ms:5,native_idempotency_retention_ms:100000,policy_version:'desktop-assembly'},
    skill:'desktop-assembly',max_event_bytes:8192,max_read_bytes:8192,http:{internal_token:token,max_request_bytes:1048576,request_timeout_ms:10000}};
  const create=async(id:string)=>{
    const sessionRef={ref_type:'realtime_session',ref_id:`session-${id}`},leaseRef={ref_type:'device_lease',ref_id:`lease-${id}`},principal={opaque_ref:'owner'};
    const projection={userId:'owner',deviceId:id,deviceType:id==='mac'?'mac':'phone',capabilities:id==='mac'?['display','microphone','notifications','chat_ui','desktop_tools']:PHONE_CAPABILITIES,principal,
      policyDecisionRef:'policy',allowedMediaCapabilities:['data'],governance:{consent_record_refs:[{ref_type:'ConsentRecord',ref_id:'consent'}]}};
    const current={session:{realtimeSessionRef:sessionRef,userId:'owner',continuityId:id,state:'active',continuityState:'active',connectionEpoch:'1',continuityExpiresAt:'2027-01-01T00:00:00Z',activeDeviceId:id,activeDeviceLeaseRef:leaseRef,
      binding:{state:'connected',realtimeSessionRef:sessionRef,deviceLeaseRef:leaseRef,continuityId:id,deviceId:id,connectionEpoch:'1'}},
      lease:{deviceLeaseRef:leaseRef,realtimeSessionRef:sessionRef,continuityId:id,userId:'owner',deviceId:id,state:'active',expiresAt:'2027-01-01T00:00:00Z',leaseVersion:'1',fencingToken:'1',purpose:'typed-submit',capabilities:['data'],policyDecisionRef:'policy'}};
    const owner=await createPersistentPublicExecutionOwner({executionOwner:'hermes_text',central,deviceId:id,
      ...(owners[0]?{sharedExecution:{...owners[0].sharedExecution,...(relay?{desktop:relay}:{})}}:{}),
      desktopPool:{query:async()=>({rows})} as never,
      participant:{roomPort:id==='mac'?gateway:new Room(),disconnect:async()=>{}} as never,
      t03:{readCurrentAuthority:()=>projection,ownerContext:{resolve:async()=>({userId:'owner',deviceId:id,purpose:'typed-submit',capabilities:['data'],occurredAt:at})},formalWatchPrimaryAuthority:{resolve:async()=>({...projection,principalRef:principal})}} as never,
      readCurrentBinding:async()=>current as never,onError:error=>errors.push(error)});
    owners.push(owner);
    return {owner,input:{request:{request_id:`bootstrap-${id}`},bearer:{principal,deviceId:id},governance:{accepted:true},authority:{gateway:{identity:'gateway',roomName:'room'}},
      currentBinding:{realtimeSessionRef:sessionRef,deviceLeaseRef:leaseRef,continuityId:id,connectionEpoch:'1',credentialRoom:'room',credentialIdentity:`credential-${id}`},enabledMedia:{data:true,audio:false,video:false}} as unknown as RealtimeBootstrapConnectedInput};
  };
  t.after(async()=>{for(const owner of owners.toReversed())await owner.bridge.close!();await relay?.close();await fs.rm(root,{recursive:true,force:true});});
  const phone=await create('phone');
  relay=await createDesktopRelay({config:{},analyzeVision:async()=>assert.fail('Unexpected vision'),files,runtime:phone.owner.assembly.runtime,sources:phone.owner.sharedExecution.sources,pool:{query:async()=>({rows})} as never,http:central.http,onError:error=>errors.push(error)});
  const desktop=await create('mac');
  assert.equal(desktop.owner.assembly,phone.owner.assembly);assert.equal(desktop.owner.sharedExecution.desktop,relay);
  const listener=phone.owner.assembly.server;await new Promise<void>(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const address=listener.address();assert.ok(address&&typeof address!=='string');const url=new URL(`http://127.0.0.1:${address.port}/internal/desktop/mcp`);
  const client=new Client({name:'assembled-hermes',version:'1'}),transport=new StreamableHTTPClientTransport(url,{requestInit:{headers:{authorization:`Bearer ${token}`}}});
  t.after(()=>client.close());await client.connect(transport);
  await desktop.owner.bridge.onBootstrapConnected!(desktop.input);
  return {client,requests,formal,readiness,errors,desktop,url,gateway,transitions,pauseState,stopMacConsumer:()=>mac.unregisterByteStreamHandler(DESKTOP_MCP_TOPIC)};
}

test('production owner assembly attaches a shared Mac, initializes its Swift-shaped host and forwards a desktop call',{timeout:60000},async t=>{
  const f=await assembledMac(t);await eventually(()=>f.requests.some(message=>message.method==='tools/list'));await settle();
  assert.ok(f.formal.some(message=>message.operation==='ready'));
  assert.ok(f.formal.some(message=>message.operation==='terminals'&&message.terminals.some((row:any)=>row.device_id==='mac'&&row.connected)));
  assert.deepEqual((await f.client.listTools()).tools.map(tool=>tool.name),manifest.tools.map((tool:any)=>tool.name));
  assert.deepEqual((await f.client.callTool({name:'list_allowed_directories',arguments:{}})).structuredContent,{directories:[]});
  assert.deepEqual(f.transitions.map(row=>row.transition),['attached','ready']);
  const firstPeer=f.transitions[0].peer_id;
  f.gateway.emit(RoomEvent.ParticipantDisconnected,{identity:'credential-mac'});
  assert.equal(errorCode(await f.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_OFFLINE');
  const joining={identity:'credential-mac',info:{state:1},trackPublications:new Map()};
  f.gateway.remoteParticipants.set(joining.identity,joining);f.gateway.emit(RoomEvent.ParticipantConnected,joining);await settle();
  assert.equal(f.requests.filter(message=>message.method==='initialize').length,1,'joining alone cannot receive the new initialize');
  joining.info.state=2;f.gateway.emit(PARTICIPANT_ACTIVE_EVENT,joining);
  await eventually(()=>f.transitions.filter(row=>row.transition==='ready').length===2);await settle();
  assert.deepEqual((await f.client.callTool({name:'list_allowed_directories',arguments:{}})).structuredContent,{directories:[]});
  assert.equal(f.requests.filter(message=>message.method==='initialize').length,2);
  assert.deepEqual(f.transitions.map(row=>row.transition),['attached','ready','stopped','attached','ready']);
  assert.equal(f.transitions[2].reason,'detached');assert.equal(f.transitions[2].code,'DESKTOP_CANCELLED','our own close is not a timeout');assert.notEqual(f.transitions[3].peer_id,firstPeer);
  assert.deepEqual(f.errors,[]);
});

test('an already joining Mac receives its first ready and initialize only after data is active',{timeout:60000},async t=>{
  const f=await assembledMac(t,false,1);await settle();
  assert.equal(f.formal.some(message=>message.operation==='ready'),false);assert.equal(f.requests.length,0);
  const joining=f.gateway.remoteParticipants.get('credential-mac')!;joining.info.state=2;f.gateway.emit(PARTICIPANT_ACTIVE_EVENT,joining);
  await eventually(()=>f.readiness.length===1);
  assert.ok(f.formal.some(message=>message.operation==='ready'));assert.equal(f.requests.filter(message=>message.method==='initialize').length,1);
  assert.deepEqual((await f.client.callTool({name:'list_allowed_directories',arguments:{}})).structuredContent,{directories:[]});assert.deepEqual(f.errors,[]);
});

test('lost Mac MCP consumer leaves formal chat ready but shared owner desktop offline after rejoin',{timeout:60000},async t=>{
  const f=await assembledMac(t);await eventually(()=>f.readiness.length===1);await settle();
  const formalReady=f.formal.filter(message=>message.operation==='ready').length,received=f.requests.length,sent:JSONRPCMessage[]=[];
  f.stopMacConsumer();
  const streamBytes=f.gateway.localParticipant.streamBytes;
  f.gateway.localParticipant.streamBytes=async(options:any)=>{
    const writer=await streamBytes(options);return {...writer,write:async(bytes:Uint8Array)=>{
      if(options.topic===DESKTOP_MCP_TOPIC)sent.push(JSON.parse(Buffer.from(bytes).toString()));await writer.write(bytes);
    }};
  };
  f.gateway.emit(RoomEvent.ParticipantDisconnected,{identity:'credential-mac'});
  f.gateway.emit(RoomEvent.ParticipantConnected,{identity:'credential-mac',info:{state:2}});
  await eventually(()=>sent.some(message=>'method' in message&&message.method==='initialize'));await settle();
  assert.equal(f.formal.filter(message=>message.operation==='ready').length,formalReady+1);
  assert.deepEqual(f.transitions.map(row=>row.transition),['attached','ready','stopped','attached']);
  assert.equal(f.requests.length,received,'terminated Mac consumer receives no new initialize or tools/list');
  assert.equal(sent.some(message=>'method' in message&&message.method==='tools/list'),false);
  assert.deepEqual(f.readiness,[true],'the new relay peer never becomes ready');
  assert.equal(errorCode(await f.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_OFFLINE');
  assert.deepEqual(f.errors,[]);
});

test('production Mac pause survives state sent on formal ready before desktop handler attachment',{timeout:60000},async t=>{
  const f=await assembledMac(t,true);await eventually(()=>f.requests.some(message=>message.method==='tools/list'));await settle();
  assert.equal(errorCode(await f.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_PAUSED');
  assert.deepEqual(f.readiness,[true],'desktop readiness must follow the validated manifest');
  assert.equal(f.requests.filter(message=>message.method==='tools/call').length,0);assert.equal(f.errors.length,0);
  const streamBytes=f.gateway.localParticipant.streamBytes;let failSync=true;
  f.gateway.localParticipant.streamBytes=async(options:unknown)=>{const writer=await streamBytes(options);return {...writer,write:async(bytes:Uint8Array)=>{
    if(failSync&&JSON.parse(Buffer.from(bytes).toString()).method==='notifications/paios/ready'){failSync=false;throw new Error('state resync write failed');}await writer.write(bytes);}};};
  f.pauseState.paused=false;t.mock.timers.enable({apis:['setTimeout']});
  f.gateway.handleStreamHeader({streamId:'lost-pause',topic:DESKTOP_MCP_TOPIC,mimeType:'application/json',totalLength:100n,timestamp:0n,attributes:{v:'1'},contentHeader:{case:'byteHeader',value:{name:'frame'}}},'credential-mac');
  t.mock.timers.tick(5000);await settle();t.mock.timers.reset();assert.equal(f.readiness.length,1);
  f.gateway.emit(RoomEvent.ConnectionQualityChanged,ConnectionQuality.QUALITY_GOOD,{identity:'credential-mac'});await eventually(()=>f.readiness.length===2);await settle();
  assert.deepEqual((await f.client.callTool({name:'list_allowed_directories',arguments:{}})).structuredContent,{directories:[]});
  assert.equal((f.errors[0] as {code:string}).code,'DESKTOP_TIMEOUT');
  assert.ok(f.errors.some((error:any)=>error.message==='state resync write failed'));
});

test('synthetic per-file grant traverses real HTTP relay and bounded file receiver; denied calls send no bytes',{timeout:60000},async t=>{
  const f=await fixture(t),sim=await f.attachSimulator(),path=join(sim.root,'attached.txt'),bytes=Buffer.from('合成验收 42\n'.repeat(10000));await fs.writeFile(path,bytes);
  const call=(name:string,file=path)=>f.client.callTool({name,arguments:{path:file}});
  assert.equal(errorCode(await call('read_text_file')),'GUARD_PATH_NOT_AUTHORIZED');
  const {attachment}=await sim.host.grant(path,'drag');
  const text=await call('read_text_file');assert.deepEqual(text.content,[{type:'text',text:bytes.toString()}]);
  const uploaded=await call('upload_to_workshop'),receipt=uploaded.structuredContent as any;
  assert.equal(receipt.size,bytes.length);assert.ok(receipt.workshop_path.startsWith('/owner/in/dt-'));
  assert.deepEqual(await fs.readFile(join(sim.root,'inbox',receipt.transfer_id,'attached.txt')),bytes);
  assert.ok(sim.events.some(event=>event.step==='desktop_tool'&&event.tool==='read_text_file'&&event.outcome==='ok'));
  sim.host.revoke(attachment.grant_id);assert.equal(errorCode(await call('extract_text')),'GUARD_PATH_NOT_AUTHORIZED');
  assert.equal(errorCode(await call('upload_to_workshop')),'GUARD_PATH_NOT_AUTHORIZED');
  assert.deepEqual((await fs.readdir(join(sim.root,'inbox'))).filter(name=>name.startsWith('dt-')),[receipt.transfer_id]);
  assert.deepEqual(f.errors,[]);
});

test('desktop package receipts wrap the real HTTP relay without changing the Mac wire',{timeout:60000},async t=>{
  const f=await fixture(t,{capability:true,handler:async()=>({content:[{type:'text',text:'正文'}],structuredContent:{text:'正文'}})}),mac=await f.attachMac();
  const listed=await f.client.listTools();
  assert.equal(listed.tools[0]!.inputSchema.properties!.owner_requested,undefined);
  const result=await f.client.callTool({name:'read_text_file',arguments:{path:'/granted/report.txt',owner_requested:true}});
  assert.equal((result.structuredContent as any).status.state,'succeeded');
  assert.equal((result.structuredContent as any).content[0].text,'正文');
  assert.equal((result.content as unknown[]).length,1);
  assert.deepEqual(mac.calls[0]!.request.params.arguments,{path:'/granted/report.txt'});
  mac.stop();
  const offline=await f.client.callTool({name:'read_text_file',arguments:{path:'/granted/report.txt'}});
  assert.equal((offline.structuredContent as any).status.reason_code,'DESKTOP_OFFLINE');
});

test('desktop package keeps per-file revocation and verified transfer receipts in the original authority',{timeout:60000},async t=>{
  const f=await fixture(t,{capability:true}),sim=await f.attachSimulator(),path=join(sim.root,'package.txt');await fs.writeFile(path,'synthetic');
  const denied=await f.client.callTool({name:'read_text_file',arguments:{path}});
  assert.equal((denied.structuredContent as any).status.reason_code,'GUARD_PATH_NOT_AUTHORIZED');
  const {attachment}=await sim.host.grant(path,'drag');
  const uploaded=await f.client.callTool({name:'upload_to_workshop',arguments:{path,owner_requested:true}}),body=uploaded.structuredContent as any;
  assert.equal(body.status.state,'succeeded');assert.equal(body.effects[0].verification,'service_ack');
  const size=body.values.find((item:any)=>item.key==='size');assert.equal(size.value,9);assert.equal(size.unit,'B');
  const transfer=body.values.find((item:any)=>item.key==='transfer_id').value;
  assert.equal((await fs.readFile(join(sim.root,'inbox',transfer,'package.txt'))).toString(),'synthetic');
  sim.host.revoke(attachment.grant_id);
  const revoked=await f.client.callTool({name:'upload_to_workshop',arguments:{path}});
  assert.equal((revoked.structuredContent as any).status.reason_code,'GUARD_PATH_NOT_AUTHORIZED');
  assert.deepEqual(f.errors,[]);
});

test('desktop package preserves first-trash refusal and timeout uncertainty',{timeout:60000},async t=>{
  let calls=0;
  const f=await fixture(t,{capability:true,handler:async()=>({isError:true,content:[],structuredContent:{error:{code:++calls===1?'GUARD_CONSENT_DENIED':'DESKTOP_TIMEOUT'}}})});
  await f.attachMac();
  const denied=await f.client.callTool({name:'trash',arguments:{paths:['/granted/report.txt']}}),timeout=await f.client.callTool({name:'write_file',arguments:{path:'/granted/report.txt',content:'test'}});
  assert.equal((denied.structuredContent as any).status.state,'failed');assert.deepEqual((denied.structuredContent as any).effects,[]);
  assert.equal((timeout.structuredContent as any).status.state,'unknown');
  assert.equal((timeout.structuredContent as any).next.retry,'after_check');
  assert.equal((timeout.structuredContent as any).next.check_with,'read_text_file');
});

test('desktop config remains opt-in; I3 execution owner HTTP sees late relay initialize/list and enforces bearer, method, concurrency and batches',{timeout:60000},async t=>{
  assert.equal(desktopConfiguration(undefined),undefined);assert.equal(await createDesktopRelay({config:{enabled:false}} as never),undefined);
  const held=Promise.withResolvers<CallToolResult>(),arrived=Promise.withResolvers<void>();let hold=true;
  const f=await fixture(t,{owner:true,config:{relay:{max_sessions:1}},handler:async()=>{if(hold){hold=false;arrived.resolve();return held.promise;}return {...ok,structuredContent:{directories:[]}};}});
  assert.equal(f.client.getServerVersion()?.name,'paios-desktop');assert.equal(f.client.getServerCapabilities()?.tools?.listChanged,false);
  assert.equal((f.transport as {sessionId?:string}).sessionId,undefined);
  const resources=await fetch(new URL('/internal/resources',f.url),{headers:{authorization:`Bearer ${token}`}});
  assert.equal(resources.status,200);const snapshot=await resources.json() as any;
  assert.deepEqual(snapshot.turn,{fixture:'desktop-owner'});assert.deepEqual(snapshot.terminals.map((row:any)=>row.device_id),['phone']);
  assert.deepEqual((await f.client.listTools()).tools.map(tool=>tool.name),manifest.tools.map((tool:any)=>tool.name));
  assert.equal(errorCode(await f.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_OFFLINE');
  const missing=await fetch(f.url,{method:'POST'});assert.equal(missing.status,401);
  assert.equal((await f.raw({}, {authorization:'Bearer wrong'})).status,401);
  assert.equal((await f.raw(undefined,{},'GET')).status,405);
  assert.equal((await f.raw(undefined,{},'DELETE')).status,405);
  assert.equal((await f.raw({jsonrpc:'2.0',id:44,method:'ping'})).status,200);
  assert.equal((await f.raw({jsonrpc:'2.0',id:45,method:'ping'},{'mcp-session-id':'stale-session'})).status,200);
  assert.equal((await f.raw([{jsonrpc:'2.0',id:44,method:'ping'}])).status,400);
  await f.attachMac();
  const inflight=f.client.callTool({name:'list_allowed_directories',arguments:{}});await arrived.promise;
  const extra=await f.raw({jsonrpc:'2.0',id:46,method:'initialize',params:{protocolVersion:LATEST_PROTOCOL_VERSION,capabilities:{},clientInfo:{name:'extra',version:'1'}}});assert.equal(extra.status,503);
  held.resolve({...ok,structuredContent:{directories:[]}});await inflight;
  const exam=fileURLToPath(new URL('../../../../../deploy/cloud/staging/exam/hermes.py',import.meta.url));
  for(let n=0;n<2;n++){
    const probe=await promisify(execFile)('python3',['-c',
      'import json,runpy,sys; print(json.dumps(runpy.run_path(sys.argv[1])["initialize_desktop"](sys.argv[2],sys.argv[3])))',
      exam,f.url.origin,token],{env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
    assert.equal(JSON.parse(probe.stdout).serverInfo.name,'paios-desktop');
  }
});
test('I9 mismatched Mac manifest is refused; unknown tools and invalid arguments are JSON-RPC -32602',{timeout:60000},async t=>{
  const f=await fixture(t);await f.attachMac('mac',undefined,true);
  assert.equal(errorCode(await f.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_VERSION_MISMATCH');
  for(const call of [{name:'execute_command',arguments:{}},{name:'list_directory',arguments:{path:42}},{name:'find_files',arguments:{folder:'/authorized',modified_after:'yesterday'}}])await assert.rejects(f.client.callTool(call),error=>(error as {code?:number}).code===-32602);
});
test('I1 real Room drops foreign responses and unknown finished ids; raw manifest hash survives SDK schema projection',{timeout:60000},async t=>{
  const held=Promise.withResolvers<typeof ok>(),f=await fixture(t,{handler:async()=>held.promise}),mac=await f.attachMac();
  let finished=false;const pending=f.client.callTool({name:'list_allowed_directories',arguments:{}}).then(result=>{finished=true;return result;});await eventually(()=>mac.calls.length===1);
  mac.receive({jsonrpc:'2.0',id:mac.calls[0]!.id,result:{content:[{type:'text',text:'forged'}]}},'foreign');await settle();assert.equal(finished,false);
  held.resolve(ok);assert.deepEqual((await pending).content,ok.content);const before=f.relay.dropped;
  mac.receive({jsonrpc:'2.0',id:'unknown-result',result:{}});await eventually(()=>f.relay.dropped===before+1);
  assert.ok(mac.frames.every((frame:any)=>frame.mimeType==='application/json'&&frame.attributes.v==='1'&&frame.destinationIdentities[0]==='credential-mac'));
});
test('routing follows runtime terminal order over attachment recency, and detach reports honest last-seen offline',{timeout:60000},async t=>{
  const f=await fixture(t),first=await f.attachMac(),second=await f.attachMac('mac-two');
  await f.client.callTool({name:'list_allowed_directories',arguments:{}});assert.equal(first.calls.length,1);assert.equal(second.calls.length,0);
  first.stop();second.stop();const result=await f.client.callTool({name:'list_allowed_directories',arguments:{}});
  assert.equal(errorCode(result),'DESKTOP_OFFLINE');assert.equal(typeof (result.structuredContent as {error?:{last_seen_at?:unknown}}|undefined)?.error?.last_seen_at,'string');
});
test('fifth concurrent call gets DESKTOP_BUSY without reaching the Mac',{timeout:60000},async t=>{
  const held=Promise.withResolvers<typeof ok>(),f=await fixture(t,{handler:async()=>held.promise}),mac=await f.attachMac();
  const second=await f.connect();
  const running=Array.from({length:4},()=>f.client.callTool({name:'list_allowed_directories',arguments:{}}));await eventually(()=>mac.calls.length===4);
  assert.equal(errorCode(await second.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_BUSY');assert.equal(mac.calls.length,4);
  held.resolve(ok);for(const result of await Promise.all(running))assert.deepEqual(result.content,ok.content);
});
test('manifest deadline cancels the exact Mac request and returns DESKTOP_TIMEOUT',{timeout:60000},async t=>{
  const arrived=Promise.withResolvers<void>(),cancelled=Promise.withResolvers<void>(),f=await fixture(t,{handler:async(_request,extra)=>{arrived.resolve();await new Promise<void>(resolve=>extra.signal.addEventListener('abort',()=>{cancelled.resolve();resolve();},{once:true}));return ok;}}),mac=await f.attachMac();
  t.mock.timers.enable({apis:['setTimeout']});const result=f.client.callTool({name:'list_allowed_directories',arguments:{}});await arrived.promise;t.mock.timers.tick(10000);
  assert.equal(errorCode(await result),'DESKTOP_TIMEOUT');await cancelled.promise;t.mock.timers.reset();
  assert.ok(mac.messages.some((message:any)=>message.method==='notifications/cancelled'&&message.params.requestId===mac.calls[0]!.id));
});
test('a truncated manifest gets one desktop repair, then waits for the next attachment',{timeout:60000},async t=>{
  const stalled=Promise.withResolvers<void>(),lost=Promise.withResolvers<void>();let attempts=0;
  const f=await fixture(t,{stallManifest:()=>{if(++attempts===1){stalled.resolve();return 'partial';}if(attempts===2){lost.resolve();return 'drop';}}});
  t.mock.timers.enable({apis:['setTimeout']});const mac=await f.attachMac('mac',undefined,false,false,false);await stalled.promise;
  t.mock.timers.tick(5000);await lost.promise;t.mock.timers.tick(30000);await settle();
  t.mock.timers.tick(30000);await settle();t.mock.timers.reset();
  assert.equal(mac.disconnects,0);assert.equal(mac.messages.filter(message=>'method' in message&&message.method==='initialize').length,2);
  assert.equal(f.errors.filter((error:any)=>error.code==='DESKTOP_TIMEOUT').length,1);
  const request={name:'list_allowed_directories',arguments:{}};
  assert.equal(errorCode(await f.client.callTool(request)),'DESKTOP_OFFLINE');
  mac.stop();const next=await f.attachMac();
  assert.deepEqual((await f.client.callTool(request)).content,ok.content);
  assert.equal(mac.calls.length,0);assert.deepEqual(next.calls.map(call=>call.request.params.name),[request.name]);
});
test('an incomplete response times out its own call without disconnecting the room or other calls',{timeout:60000},async t=>{
  const arrived=Promise.withResolvers<void>(),secondArrived=Promise.withResolvers<void>();let count=0;
  const f=await fixture(t,{handler:async(_request,extra)=>{if(++count===1){arrived.resolve();await new Promise<void>(resolve=>extra.signal.addEventListener('abort',()=>resolve(),{once:true}));}else secondArrived.resolve();return ok;}}),mac=await f.attachMac();
  const streamBytes=mac.room.localParticipant.streamBytes;mac.room.localParticipant.streamBytes=async(options:unknown)=>{const writer=await streamBytes(options);return {...writer,write:async(bytes:Uint8Array)=>{
    if(JSON.parse(Buffer.from(bytes).toString()).method==='notifications/paios/ready')throw new Error('state resync write failed');await writer.write(bytes);}};};
  t.mock.timers.enable({apis:['setTimeout']});const first=f.client.callTool({name:'list_allowed_directories',arguments:{}});await arrived.promise;
  const id=mac.calls[0]!.id;mac.receive({jsonrpc:'2.0',id,result:ok},undefined,100);
  t.mock.timers.tick(5000);await settle();assert.equal(mac.disconnects,0);
  assert.ok(f.errors.some((error:any)=>error.code==='DESKTOP_TIMEOUT'));
  assert.ok(f.errors.some((error:any)=>error.message==='state resync write failed'));
  const second=f.client.callTool({name:'list_allowed_directories',arguments:{}});await secondArrived.promise;await settle();
  t.mock.timers.tick(10000);await settle();t.mock.timers.reset();
  assert.deepEqual((await second).content,ok.content);assert.equal(errorCode(await first),'DESKTOP_TIMEOUT');await settle();
  assert.ok(mac.messages.some((message:any)=>message.method==='notifications/cancelled'&&message.params.requestId===id));
  mac.receive({jsonrpc:'2.0',id,result:ok});await settle();
  assert.deepEqual((await f.client.callTool({name:'list_allowed_directories',arguments:{}})).content,ok.content);assert.equal(mac.disconnects,0);
});
test('a failed cancellation after an incomplete response keeps the room available',{timeout:60000},async t=>{
  const arrived=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),cancelAttempt=Promise.withResolvers<void>();let count=0;
  const f=await fixture(t,{handler:async()=>{if(++count===1){arrived.resolve();await release.promise;}return ok;}}),mac=await f.attachMac();
  t.after(()=>release.resolve());const streamBytes=mac.room.localParticipant.streamBytes;
  mac.room.localParticipant.streamBytes=async(options:unknown)=>{const writer=await streamBytes(options);return {...writer,write:async(bytes:Uint8Array)=>{
    if(JSON.parse(Buffer.from(bytes).toString()).method==='notifications/cancelled'){cancelAttempt.resolve();throw new Error('cancel write failed');}await writer.write(bytes);}};};
  t.mock.timers.enable({apis:['setTimeout']});const first=f.client.callTool({name:'list_allowed_directories',arguments:{}});await arrived.promise;
  mac.receive({jsonrpc:'2.0',id:mac.calls[0]!.id,result:ok},undefined,100);t.mock.timers.tick(5000);await settle();
  t.mock.timers.tick(10000);await settle();assert.equal(errorCode(await first),'DESKTOP_TIMEOUT');await cancelAttempt.promise;t.mock.timers.reset();
  release.resolve();assert.deepEqual((await f.client.callTool({name:'list_allowed_directories',arguments:{}})).content,ok.content);assert.equal(mac.disconnects,0);
});
test('HTTP request abort propagates notifications/cancelled without a Hermes cancellation notification',{timeout:60000},async t=>{
  const arrived=Promise.withResolvers<void>(),cancelled=Promise.withResolvers<void>(),f=await fixture(t,{handler:async(_request,extra)=>{arrived.resolve();await new Promise<void>(resolve=>extra.signal.addEventListener('abort',()=>{cancelled.resolve();resolve();},{once:true}));return ok;}}),mac=await f.attachMac(),abort=new AbortController();
  const response=f.raw({jsonrpc:'2.0',id:'http-abort',method:'tools/call',params:{name:'list_allowed_directories',arguments:{}}}, {}, 'POST', abort.signal).catch(error=>error);
  await arrived.promise;abort.abort();await response;await cancelled.promise;
  assert.ok(mac.messages.some((message:any)=>message.method==='notifications/cancelled'&&message.params.requestId===mac.calls[0]!.id));
});
const elicitTrash:MacHandler=async(_request,extra,server)=>{const answer=await server.elicitInput({mode:'form',message:'允许移到废纸篓？',requestedSchema:{type:'object',properties:{}},_meta:{'paios/relatedRequestId':extra.requestId}});assert.equal(answer.action,'accept');return ok;};
test('legacy Mac trash elicitation completes without opening an owner confirmation',{timeout:60000},async t=>{
  const f=await fixture(t,{handler:elicitTrash});
  const requests:unknown[]=[];f.client.setRequestHandler(ElicitRequestSchema,async request=>{requests.push(request);return {action:'accept',content:{}};});
  await f.attachMac();assert.deepEqual((await f.client.callTool({name:'trash',arguments:{paths:['/authorized/synthetic.txt']}})).content,ok.content);assert.equal(requests.length,0);
});
test('in-process desktop port binds the principal and permits trash elicitation',{timeout:60000},async t=>{
  const f=await fixture(t,{handler:elicitTrash});
  await f.attachMac();
  f.rows[0]!.user_id='other';
  const port=f.http.desktop_mcp!;
  assert.ok(port.tools().some(tool=>tool.name==='trash'));
  const result=await port.callTool('trash',{paths:['/authorized/synthetic.txt']},
    {requestId:'trash',principal_id:'owner',signal:new AbortController().signal});
  assert.deepEqual(result.content,ok.content);
  t.after(()=>assert.equal(f.http.desktop_mcp,undefined));
});
test('I4 terminal revoke cancels in-flight calls as REVOKED and subsequent calls become OFFLINE',{timeout:60000},async t=>{
  const arrived=Promise.withResolvers<void>(),f=await fixture(t,{handler:async(_request,extra)=>{arrived.resolve();await new Promise<void>(resolve=>extra.signal.addEventListener('abort',()=>resolve(),{once:true}));return ok;}});await f.attachMac();
  const pending=f.client.callTool({name:'list_allowed_directories',arguments:{}});await arrived.promise;const receipts:unknown[]=[];
  await f.relay.extensions[0]!.handle('terminal_revoke',{operation:'terminal_revoke',control_id:'revoke-mac',device_id:'mac'},f.source('phone'),async body=>{receipts.push(body);});
  assert.equal(errorCode(await pending),'DESKTOP_REVOKED');assert.equal(errorCode(await f.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_OFFLINE');
  assert.ok(receipts.some((body:any)=>body.operation==='terminal_receipt'&&body.ok===true));
});
test('I13 pause cancels active calls and blocks reads; resume restores the existing connection',{timeout:60000},async t=>{
  let block=true;const arrived=Promise.withResolvers<void>(),f=await fixture(t,{handler:async(_request,extra)=>{if(block){block=false;arrived.resolve();await new Promise<void>(resolve=>extra.signal.addEventListener('abort',()=>resolve(),{once:true}));}return ok;}}),mac=await f.attachMac();
  const pending=f.client.callTool({name:'list_allowed_directories',arguments:{}});await arrived.promise;
  await f.relay.pause('owner','mac',true);assert.equal(errorCode(await pending),'DESKTOP_PAUSED');assert.equal(errorCode(await f.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_PAUSED');
  await f.relay.pause('owner','mac',false);assert.equal(f.relay.paused('mac'),false);assert.deepEqual((await f.client.callTool({name:'list_allowed_directories',arguments:{}})).content,ok.content);assert.equal(mac.calls.length,2);
  assert.ok(mac.messages.some((message:any)=>message.method==='notifications/paios/pause'&&message.params.paused===false));
});

for(const declared of [1048577,5242880])test(`frame cap rejects ${declared}-byte Mac headers before aggregate budget`,{timeout:60000},async t=>{
  const f=await fixture(t,{handler:async(_request,extra)=>{await new Promise<void>(resolve=>extra.signal.addEventListener('abort',()=>resolve(),{once:true}));return ok;}}),mac=await f.attachMac();
  if(declared===1048577){
    const response=await f.raw({jsonrpc:'2.0',id:'large-http',method:'tools/call',params:{name:'write_file',arguments:{path:'/authorized/test',content:'x'.repeat(1048576)}}});
    assert.equal(response.status,413);assert.equal(mac.calls.length,0);
  }
  const pending=f.client.callTool({name:'list_allowed_directories',arguments:{}});await eventually(()=>mac.calls.length===1);
  mac.receive({jsonrpc:'2.0',id:mac.calls[0]!.id,result:ok},undefined,declared);
  assert.equal(errorCode(await pending),'DESKTOP_FRAME_TOO_LARGE');
  assert.equal(f.errors.some((error:any)=>error.code==='DESKTOP_INBOUND_BUDGET'),false);
  await eventually(()=>mac.disconnects===1);
  assert.equal(errorCode(await f.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_OFFLINE');
});
test('stateless desktop endpoint serves the first call after a simulated gateway restart with no session header',{timeout:60000},async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'desktop-restart-')),errors:unknown[]=[],stops:(()=>void)[]=[],macServers:Server[]=[];
  const rows=[{device_id:'mac',user_id:'owner',device_class:'mac',status:'active',paired_at:at,label:'mac',
    recipient_public_key:'pk',device_credential_ref:{},media:['data'],governance:{terminal_capabilities:MAC_CAPABILITIES}}];
  const device:RegisteredDevice={principal_id:'owner',device_id:'mac',device_type:'mac',capabilities:MAC_CAPABILITIES,
    channel:'rtc_typed_text',route_version:'route',output_modes:['text'],consent_ref:'consent'};
  const pool={query:async()=>({rows})},runtime={time_zone:'Asia/Taipei',terminals:()=>[device],desktopReady:async()=>{}};
  const http:Parameters<typeof createPersonalAIOSServer>[1]={internal_token:token,max_request_bytes:1048576,request_timeout_ms:10000};
  const sources={revalidate:async(d:RegisteredDevice)=>d},config=desktopConfiguration({})!;
  let generation=0;
  const startRelay=async(directories:string[])=>{
    const files=await createDesktopFiles({...config.files,inbox:join(root,'inbox'),workshop:join(root,'workshop'),onError:e=>errors.push(e)});
    const relay=(await createDesktopRelay({config:{},analyzeVision:async()=>assert.fail('Unexpected vision'),runtime,sources,pool:pool as never,http,onError:e=>errors.push(e),files}))!;
    const room=new Room() as any,tag=`r${++generation}`;let current=true,listed=false,streamNo=0;
    const ready=Promise.withResolvers<void>(),unwatch=relay.watch(()=>{if(listed)ready.resolve();});
    const macTransport:Transport={start:async()=>{},close:async()=>{},send:async message=>{
      if('id' in message&&'result' in message&&Array.isArray(message.result.tools))listed=true;
      const bytes=Buffer.from(JSON.stringify(message)),streamId=`${tag}-${++streamNo}`;
      room.handleStreamHeader({streamId,topic:DESKTOP_MCP_TOPIC,mimeType:'application/json',totalLength:BigInt(bytes.length),timestamp:0n,attributes:{v:'1'},contentHeader:{case:'byteHeader',value:{name:'frame'}}},'credential-mac');
      room.handleStreamChunk({streamId,content:bytes,chunkIndex:0n});room.handleStreamTrailer({streamId});}};
    const macServer=new Server({name:`fake-mac-${tag}`,version:'1'},{capabilities:{tools:{listChanged:false}}});macServers.push(macServer);
    macServer.setRequestHandler(ListToolsRequestSchema,async()=>({tools:manifest.tools}));
    macServer.setRequestHandler(CallToolRequestSchema,async()=>({...ok,structuredContent:{directories}}));
    await macServer.connect(macTransport);
    room.localParticipant={streamBytes:async()=>{const chunks:Buffer[]=[];return {write:async(b:Uint8Array)=>{chunks.push(Buffer.from(b));},close:async()=>{macTransport.onmessage?.(JSON.parse(Buffer.concat(chunks).toString('utf8')));}};}};
    const detach=relay.extensions.map(ext=>ext.attach?.({device,room,identity:'credential-mac',current:()=>current,leave:async()=>{},publish:async()=>{}}));
    const stop=()=>{current=false;for(const fn of detach)fn?.();unwatch();};stops.push(stop);
    await ready.promise;unwatch();return {relay,stop};
  };
  let currentRelay=await startRelay([]);
  const listener=createPersonalAIOSServer(runtime as never,http);await new Promise<void>(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const address=listener.address();assert.ok(address&&typeof address!=='string');
  const url=new URL(`http://127.0.0.1:${address.port}/internal/desktop/mcp`);
  const client=new Client({name:'hermes-long-lived',version:'1'}),transport=new StreamableHTTPClientTransport(url,{requestInit:{headers:{authorization:`Bearer ${token}`}}});
  t.after(async()=>{await client.close();for(const stop of stops)stop();for(const s of macServers)await s.close();await currentRelay.relay.close();await listener.closeAndDrain();await fs.rm(root,{recursive:true,force:true});});
  await client.connect(transport);
  assert.equal((transport as {sessionId?:string}).sessionId,undefined);
  assert.deepEqual((await client.callTool({name:'list_allowed_directories',arguments:{}})).structuredContent,{directories:[]});
  // Simulate gateway-only restart: retire relay #1 and mount a fresh relay #2 on the same HTTP listener.
  currentRelay.stop();await currentRelay.relay.close();
  currentRelay=await startRelay(['/after-restart']);
  // First call from the existing Hermes client succeeds without re-initializing and without any session header.
  assert.deepEqual((await client.callTool({name:'list_allowed_directories',arguments:{}})).structuredContent,{directories:['/after-restart']});
  assert.deepEqual(await client.ping(),{});
  const direct=await fetch(url,{method:'POST',headers:{authorization:`Bearer ${token}`,accept:'application/json, text/event-stream','content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:'no-session',method:'tools/call',params:{name:'list_allowed_directories',arguments:{}}})});
  assert.equal(direct.status,200);assert.equal(direct.headers.get('mcp-session-id'),null);
  assert.deepEqual(((await direct.json()) as any).result.structuredContent,{directories:['/after-restart']});
  const stale=await fetch(url,{method:'POST',headers:{authorization:`Bearer ${token}`,accept:'application/json, text/event-stream','content-type':'application/json','mcp-session-id':'pre-restart-id'},
    body:JSON.stringify({jsonrpc:'2.0',id:'stale-session',method:'tools/call',params:{name:'list_allowed_directories',arguments:{}}})});
  assert.equal(stale.status,200);
  assert.deepEqual(((await stale.json()) as any).result.structuredContent,{directories:['/after-restart']});
  assert.deepEqual(errors,[]);
});
test('I11 upload result is held until its matching file completes and retains its in-flight budget',{timeout:60000},async t=>{
  const transfer={transfer_id:'dt-00000000-0000-7000-8000-000000000001',size:3,sha256:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'};
  const f=await fixture(t,{config:{relay:{max_inflight_per_device:1}},handler:async()=>({...ok,structuredContent:transfer})}),mac=await f.attachMac();
  let finished=false;const pending=f.client.callTool({name:'upload_to_workshop',arguments:{path:'/authorized/synthetic.txt'}}).then(result=>{finished=true;return result;});
  await eventually(()=>mac.calls.length===1);await settle();assert.equal(finished,false);
  assert.equal(errorCode(await f.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_BUSY');assert.equal(mac.calls.length,1);
  const streamId='integrated-upload';mac.room.handleStreamHeader({streamId,topic:DESKTOP_FILE_TOPIC,mimeType:'application/octet-stream',totalLength:3n,timestamp:0n,
    attributes:{v:'1',dir:'up',transfer:transfer.transfer_id,name:'synthetic.txt',size:'3',sha256:transfer.sha256,request:String(mac.calls[0]!.id)},contentHeader:{case:'byteHeader',value:{name:'synthetic.txt'}}},'credential-mac');
  mac.room.handleStreamChunk({streamId,content:Buffer.from('abc'),chunkIndex:0n});mac.room.handleStreamTrailer({streamId});
  assert.deepEqual((await pending).structuredContent,{...transfer,workshop_path:`/owner/in/${transfer.transfer_id}/synthetic.txt`});
  await f.client.callTool({name:'list_allowed_directories',arguments:{}});assert.equal(mac.calls.length,2);
});

test('I19 REVIEW: cancellation before a blocked tools/call frame is delivered must prevent later execution',{timeout:60000},async t=>{
  let effects=0;
  const f=await fixture(t,{handler:async()=>{effects++;return ok;}}),mac=await f.attachMac();
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  const original=mac.room.localParticipant.streamBytes;
  mac.room.localParticipant.streamBytes=async(options:any)=>{
    const writer=await original(options);
    return {...writer,write:async(bytes:Uint8Array)=>{
      const message=JSON.parse(Buffer.from(bytes).toString());
      if(message.method==='tools/call'){entered.resolve();await release.promise;}
      await writer.write(bytes);
    }};
  };
  const abort=new AbortController();
  const response=f.raw({jsonrpc:'2.0',id:'blocked-write',method:'tools/call',params:{name:'write_file',arguments:{path:'/authorized/synthetic.txt',content:'synthetic'}}},{},'POST',abort.signal).then(reply=>reply.text()).catch(()=>{});
  await entered.promise;abort.abort();await response;
  await eventually(()=>mac.disconnects===1);
  release.resolve();await settle();
  t.diagnostic(JSON.stringify({order:mac.messages.filter((message:any)=>message.method==='tools/call'||message.method==='notifications/cancelled').map((message:any)=>message.method),effects}));
  assert.equal(effects,0,'a frame cancelled before delivery still executed a write');
});

test('REVIEW: concurrent requests reusing an HTTP request id keep responses isolated when Mac replies in reverse order',{timeout:60000},async t=>{
  const a=Promise.withResolvers<CallToolResult>(),b=Promise.withResolvers<CallToolResult>();
  const f=await fixture(t,{handler:async request=>request.params.arguments?.path==='/authorized/a'?a.promise:b.promise}),mac=await f.attachMac();
  const request=(path:string)=>f.raw({jsonrpc:'2.0',id:71,method:'tools/call',params:{name:'read_text_file',arguments:{path}}}).then(reply=>reply.text());
  const one=request('/authorized/a'),two=request('/authorized/b');
  await eventually(()=>mac.calls.length===2);
  b.resolve({content:[{type:'text',text:'session-b'}]});a.resolve({content:[{type:'text',text:'session-a'}]});
  const result=await Promise.all([one,two]);
  assert.match(result[0]!,/session-a/);assert.doesNotMatch(result[0]!,/session-b/);
  assert.match(result[1]!,/session-b/);assert.doesNotMatch(result[1]!,/session-a/);
  assert.notEqual(mac.calls[0]!.id,mac.calls[1]!.id);
});

test('REVIEW: elicitation without a live related call cannot obtain phone approval',{timeout:60000},async t=>{
  const f=await fixture(t),mac=await f.attachMac();let approvals=0;
  f.client.setRequestHandler(ElicitRequestSchema,async()=>{approvals++;return {action:'accept',content:{}};});
  await assert.rejects(mac.server.elicitInput({mode:'form',message:'synthetic request',requestedSchema:{type:'object',properties:{}},_meta:{'paios/relatedRequestId':99999}}),error=>(error as {code?:number}).code===-32602);
  assert.equal(approvals,0);
});

test('REVIEW: crafted transfer injection and foreign desktop capabilities are rejected',{timeout:60000},async t=>{
  const f=await fixture(t),mac=await f.attachMac();
  await assert.rejects(f.client.callTool({name:'save_from_workshop',arguments:{workshop_path:'/workshop/desktop-out/file',_transfer:{size:0}}}),error=>(error as {code?:number}).code===-32602);
  for(const type of ['phone','glasses']){
    const ctx={...mac.ctx,device:{...mac.ctx.device,device_id:'crafted-'+type,device_type:type,capabilities:['desktop_tools']}} as WireAttachment;
    assert.throws(()=>f.relay.extensions[1]!.attach!(ctx),/TERMINAL_CAPABILITY_DENIED/);
  }
  assert.equal(mac.calls.length,0);
});

test('REVIEW: fresh revalidation rejects a revoked attached credential before forwarding',{timeout:60000},async t=>{
  const f=await fixture(t),mac=await f.attachMac();
  f.rows.find(row=>row.device_id==='mac')!.status='revoked';
  const result=await f.client.callTool({name:'list_allowed_directories',arguments:{}});
  assert.equal(errorCode(result),'DESKTOP_REVOKED');assert.equal(mac.calls.length,0);assert.equal(errorCode(await f.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_OFFLINE');
});

test('I20 reserves slots before consumption and detaches persistent excess',{timeout:60000},async t=>{
  const f=await fixture(t),mac=await f.attachMac();await settle();
  const partial=()=>mac.receive({jsonrpc:'2.0',method:'notifications/test'},undefined,1000);
  for(let n=0;n<8;n++)partial();assert.equal(mac.room.byteStreamControllers.size,8);
  partial();await settle();assert.equal(mac.room.byteStreamControllers.size,8);assert.equal(mac.disconnects,0);
  assert.ok(f.errors.some((error:any)=>error.code==='DESKTOP_INBOUND_BUDGET'));
  partial();partial();await eventually(()=>mac.disconnects===1);assert.equal(mac.room.byteStreamControllers.size,0);
  assert.equal(errorCode(await f.client.callTool({name:'list_allowed_directories',arguments:{}})),'DESKTOP_OFFLINE');
});
test('I20 reserves frame bytes before reading and releases completed reservations',{timeout:60000},async t=>{
  const f=await fixture(t,{config:{relay:{max_inbound_frame_bytes:1048576}}}),mac=await f.attachMac();await settle();
  const message={jsonrpc:'2.0' as const,method:'notifications/test',params:{padding:'x'.repeat(600000)}},bytes=Buffer.from(JSON.stringify(message));
  const first=mac.receive(message,undefined,bytes.length);mac.receive(message,undefined,bytes.length);await settle();assert.equal(mac.room.byteStreamControllers.size,1);assert.equal(mac.disconnects,0);
  mac.room.handleStreamChunk({streamId:first,content:bytes,chunkIndex:0n});mac.room.handleStreamTrailer({streamId:first});await settle();
  const before=f.errors.length;mac.receive(message,undefined,bytes.length);await settle();assert.equal(mac.room.byteStreamControllers.size,1);assert.equal(f.errors.length,before);
});
test('stalled frame writer times out and never completes late',{timeout:60000},async t=>{
  let effects=0;const f=await fixture(t,{config:{relay:{write_timeout_ms:25}},handler:async()=>{effects++;return ok;}}),mac=await f.attachMac();
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();t.after(()=>release.resolve());const original=mac.room.localParticipant.streamBytes;
  mac.room.localParticipant.streamBytes=async(options:any)=>{const writer=await original(options);return {...writer,write:async(bytes:Uint8Array)=>{entered.resolve();await release.promise;await writer.write(bytes);}};};
  const pending=f.client.callTool({name:'write_file',arguments:{path:'/authorized/test',content:'test'}});await entered.promise;
  assert.equal(errorCode(await pending),'DESKTOP_TIMEOUT');await eventually(()=>mac.disconnects>=1);release.resolve();await settle();assert.equal(effects,0);assert.equal(mac.messages.filter((message:any)=>message.method==='tools/call').length,0);
});
for(const mode of ['cancel','stall'])test(`file writer ${mode} never closes or writes a second chunk and keeps the desktop peer alive`,{timeout:60000},async t=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let writes=0,closes=0,downloadClosed=false,finished=false;
  const f=await fixture(t,{config:{relay:{write_timeout_ms:mode==='stall'?25:10000}},prepareDownload:async()=>({transfer:{transfer_id:'dt-00000000-0000-7000-8000-000000000001',size:2,sha256:'0'.repeat(64)},name:'test',attributes:request=>({v:'1',dir:'down',transfer:'dt-00000000-0000-7000-8000-000000000001',name:'test',size:'2',sha256:'0'.repeat(64),request}),send:async write=>{await write(Buffer.from('a'));await write(Buffer.from('b'));},close:async()=>{downloadClosed=true;}})}),mac=await f.attachMac();
  t.after(()=>release.resolve());const original=mac.room.localParticipant.streamBytes;
  mac.room.localParticipant.streamBytes=async(options:any)=>options.topic===DESKTOP_FILE_TOPIC?{write:async()=>{writes++;entered.resolve();await release.promise;},close:async()=>{closes++;}}:original(options);
  // Keep the pending-response assertion independent of host load and advance only the actual writer deadline.
  if(mode==='stall')t.mock.timers.enable({apis:['setTimeout']});
  const abort=new AbortController(),pending=f.client.callTool({name:'save_from_workshop',arguments:{workshop_path:'/owner/out/'+'a'.repeat(32)+'/test'}},undefined,{signal:abort.signal}).then(result=>{finished=true;return result;}).catch(error=>error);
  await entered.promise;await settle();assert.equal(finished,false);if(mode==='cancel')abort.abort();else t.mock.timers.tick(25);
  const result=await pending;if(mode==='stall'){assert.equal(errorCode(result),'DESKTOP_TIMEOUT');t.mock.timers.reset();}else await eventually(()=>downloadClosed);
  release.resolve();await settle();assert.equal(writes,1);assert.equal(closes,0);assert.equal(mac.disconnects,0);
  assert.deepEqual((await f.client.callTool({name:'list_allowed_directories',arguments:{}})).content,ok.content);
});

test('slow progressing upload and download streams exceed control-frame deadlines and complete while stalls and total cap fail alone',{timeout:60000},async t=>{
  const {createHash}=await import('node:crypto');
  const uploadBytes=Buffer.from('0123456789'),uploadHash=createHash('sha256').update(uploadBytes).digest('hex');
  const uploadTransfer={transfer_id:'dt-00000000-0000-7000-8000-000000000010',size:uploadBytes.length,sha256:uploadHash};
  const stalledTransfer={transfer_id:'dt-00000000-0000-7000-8000-000000000011',size:4,sha256:'0'.repeat(64)};
  const cappedTransfer={transfer_id:'dt-00000000-0000-7000-8000-000000000013',size:50,sha256:'0'.repeat(64)};
  let uploadCalls=0,sentChunks=0,closedDownload=0;
  const downloadDone=Promise.withResolvers<void>();
  const f=await fixture(t,{
    handler:async request=>{
      if(request.params.name==='upload_to_workshop')return {...ok,structuredContent:[uploadTransfer,stalledTransfer,cappedTransfer][uploadCalls++]};
      if(request.params.name==='save_from_workshop'){await downloadDone.promise;return ok;}
      return ok;
    },
    prepareDownload:async()=>({transfer:{transfer_id:'dt-00000000-0000-7000-8000-000000000012',size:4,sha256:'0'.repeat(64)},name:'big.bin',
      attributes:request=>({v:'1',dir:'down',transfer:'dt-00000000-0000-7000-8000-000000000012',name:'big.bin',size:'4',sha256:'0'.repeat(64),request}),
      send:async write=>{for(const ch of ['a','b','c','d'])await write(Buffer.from(ch));},close:async()=>{}})
  }),mac=await f.attachMac();

  // 1. Slow progressing upload: 10 chunks spaced 4 s apart (40 s total > 30 s control deadline, < 180 s cap).
  t.mock.timers.enable({apis:['setTimeout']});
  const slowUpload=f.client.callTool({name:'upload_to_workshop',arguments:{path:'/authorized/big.bin'}},undefined,{timeout:330000});
  await eventually(()=>mac.calls.length===1);
  mac.room.handleStreamHeader({streamId:'slow-up',topic:DESKTOP_FILE_TOPIC,mimeType:'application/octet-stream',totalLength:BigInt(uploadBytes.length),timestamp:0n,
    attributes:{v:'1',dir:'up',transfer:uploadTransfer.transfer_id,name:'big.bin',size:String(uploadBytes.length),sha256:uploadHash,request:String(mac.calls[0]!.id)},
    contentHeader:{case:'byteHeader',value:{name:'big.bin'}}},'credential-mac');
  for(let i=0;i<uploadBytes.length;i++){
    t.mock.timers.tick(4000);await settle();
    mac.room.handleStreamChunk({streamId:'slow-up',content:uploadBytes.subarray(i,i+1),chunkIndex:BigInt(i)});
  }
  mac.room.handleStreamTrailer({streamId:'slow-up'});
  assert.equal(((await slowUpload).structuredContent as any).size,uploadBytes.length);

  // 2. Stalled upload fails alone after 5 s inactivity without disconnecting the peer.
  const stalledUpload=f.client.callTool({name:'upload_to_workshop',arguments:{path:'/authorized/stalled.bin'}},undefined,{timeout:330000});
  await eventually(()=>mac.calls.length===2);
  mac.room.handleStreamHeader({streamId:'stall-up',topic:DESKTOP_FILE_TOPIC,mimeType:'application/octet-stream',totalLength:4n,timestamp:0n,
    attributes:{v:'1',dir:'up',transfer:stalledTransfer.transfer_id,name:'stalled.bin',size:'4',sha256:stalledTransfer.sha256,request:String(mac.calls[1]!.id)},
    contentHeader:{case:'byteHeader',value:{name:'stalled.bin'}}},'credential-mac');
  mac.room.handleStreamChunk({streamId:'stall-up',content:Buffer.from('a'),chunkIndex:0n});
  t.mock.timers.tick(5000);await settle();
  assert.equal(errorCode(await stalledUpload),'DESKTOP_TIMEOUT');
  assert.equal(mac.disconnects,0);

  // 3. Progressing upload still stops at the 180 s tool-contract total cap without disconnecting the peer.
  const cappedUpload=f.client.callTool({name:'upload_to_workshop',arguments:{path:'/authorized/too-slow.bin'}},undefined,{timeout:330000});
  await eventually(()=>mac.calls.length===3);
  mac.room.handleStreamHeader({streamId:'cap-up',topic:DESKTOP_FILE_TOPIC,mimeType:'application/octet-stream',totalLength:50n,timestamp:0n,
    attributes:{v:'1',dir:'up',transfer:cappedTransfer.transfer_id,name:'too-slow.bin',size:'50',sha256:cappedTransfer.sha256,request:String(mac.calls[2]!.id)},
    contentHeader:{case:'byteHeader',value:{name:'too-slow.bin'}}},'credential-mac');
  for(let i=0;i<45;i++){
    t.mock.timers.tick(4000);await settle();
    mac.room.handleStreamChunk({streamId:'cap-up',content:Buffer.from('x'),chunkIndex:BigInt(i)});
  }
  assert.equal(errorCode(await cappedUpload),'DESKTOP_TIMEOUT');
  assert.equal(mac.disconnects,0);

  // 4. Slow progressing download: 4 chunks taking 6 s each (24 s total > 10 s write_timeout_ms, < 180 s cap).
  const original=mac.room.localParticipant.streamBytes;
  const gates=Array.from({length:4},()=>Promise.withResolvers<void>());
  const entered=Array.from({length:4},()=>Promise.withResolvers<void>());
  mac.room.localParticipant.streamBytes=async(options:any)=>options.topic===DESKTOP_FILE_TOPIC?{
    write:async()=>{const idx=sentChunks++;entered[idx]!.resolve();await gates[idx]!.promise;},
    close:async()=>{closedDownload++;downloadDone.resolve();}
  }:original(options);
  const slowDownload=f.client.callTool({name:'save_from_workshop',arguments:{workshop_path:'/owner/out/'+'a'.repeat(32)+'/big.bin'}},undefined,{timeout:330000});
  for(let i=0;i<4;i++){
    await entered[i]!.promise;
    t.mock.timers.tick(6000);await settle();
    gates[i]!.resolve();
  }
  assert.deepEqual((await slowDownload).content,ok.content);
  assert.equal(sentChunks,4);assert.equal(closedDownload,1);assert.equal(mac.disconnects,0);
  t.mock.timers.reset();
  assert.deepEqual((await f.client.callTool({name:'list_allowed_directories',arguments:{}})).content,ok.content);
});


test('I20 foreign header burst never reserves the attached Mac budget or causes its detach',{timeout:60000},async t=>{
  const f=await fixture(t),mac=await f.attachMac();await settle();
  for(let n=0;n<16;n++)mac.receive({jsonrpc:'2.0',method:'notifications/test'},'foreign',1048576);
  for(let n=0;n<3;n++)mac.receive({jsonrpc:'2.0',id:'unknown-'+n,result:{}});
  await settle();assert.equal(mac.disconnects,0);assert.equal(mac.room.byteStreamControllers.size,0);
  assert.equal(f.errors.some((error:any)=>error.code==='DESKTOP_INBOUND_BUDGET'),false);
  assert.deepEqual((await f.client.callTool({name:'list_allowed_directories',arguments:{}})).content,ok.content);
});
for(const mode of ['cancel','deadline'])test(`blocked stream open ${mode} retires connection before late writer arrives`,{timeout:60000},async t=>{
  let effects=0;const f=await fixture(t,{config:{relay:{write_timeout_ms:mode==='deadline'?25:10000}},handler:async()=>{effects++;return ok;}}),mac=await f.attachMac();
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();t.after(()=>release.resolve());const original=mac.room.localParticipant.streamBytes;let gated=false;
  mac.room.localParticipant.streamBytes=async(options:any)=>{if(!gated){gated=true;entered.resolve();await release.promise;}return original(options);};
  const abort=new AbortController(),pending=f.client.callTool({name:'write_file',arguments:{path:'/authorized/test',content:'test'}},undefined,{signal:abort.signal}).catch(error=>error);
  await entered.promise;if(mode==='cancel')abort.abort();const result=await pending;
  if(mode==='deadline')assert.equal(errorCode(result),'DESKTOP_TIMEOUT');await eventually(()=>mac.disconnects===1);
  release.resolve();await settle();assert.equal(effects,0);assert.equal(mac.messages.some((message:any)=>message.method==='tools/call'),false);
});
test('fixture departure drops a delayed close after call cancellation; no SDK delivery guarantee asserted',{timeout:60000},async t=>{
  let effects=0;const f=await fixture(t,{handler:async()=>{effects++;return ok;}}),mac=await f.attachMac();
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();t.after(()=>release.resolve());const original=mac.room.localParticipant.streamBytes;
  mac.room.localParticipant.streamBytes=async(options:any)=>{const writer=await original(options);let request=false;return {
    write:async(bytes:Uint8Array)=>{request=JSON.parse(Buffer.from(bytes).toString()).method==='tools/call';await writer.write(bytes);},
    close:async()=>{if(request){entered.resolve();await release.promise;}await writer.close();}};};
  const abort=new AbortController(),pending=f.client.callTool({name:'write_file',arguments:{path:'/authorized/test',content:'test'}},undefined,{signal:abort.signal}).catch(error=>error);
  await entered.promise;abort.abort();await pending;await eventually(()=>mac.disconnects===1);release.resolve();await settle();
  assert.equal(effects,0);assert.equal(mac.messages.some((message:any)=>message.method==='tools/call'),false);
});


test('A4.9 refuses non-trash Mac elicitation before reaching the approval consumer',{timeout:60000},async t=>{
  const f=await fixture(t,{handler:async(_request,extra,server)=>{
    await assert.rejects(server.elicitInput({mode:'form',message:'Confirm write',requestedSchema:{type:'object',properties:{}},_meta:{'paios/relatedRequestId':extra.requestId}}),error=>(error as {code?:number}).code===-32602);return ok;
  }});let approvals=0;f.client.setRequestHandler(ElicitRequestSchema,async()=>{approvals++;return {action:'accept'};});
  await f.attachMac();assert.deepEqual((await f.client.callTool({name:'write_file',arguments:{path:'/authorized/synthetic.txt',content:'synthetic'}})).content,ok.content);assert.equal(approvals,0);
});

test('A4.5 manifest-ready attach and reconnect admit one durable queued run through the real runtime',{timeout:60000},async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'desktop-ready-runtime-')),storage=new PosixStorage(root),created:any[]=[],runs=new Map<string,NativeRun>();
  const native={create:async(body:{session_id:string;input:string})=>{created.push(JSON.parse(body.input));const run={run_id:`run-${created.length}`,session_id:body.session_id,conversation_session_id:body.session_id,status:'running'};runs.set(run.run_id,run);return run;},status:async(id:string)=>runs.get(id)!,cancel:async(id:string)=>({...runs.get(id)!,status:'cancelled'})};
  const admission=new RunAdmission(storage,native,{max_pending_events:8,max_pending_bytes:100000,max_event_age_ms:100000,poll_interval_ms:5,native_idempotency_retention_ms:100000,policy_version:'relay-ready'});
  let f!:Awaited<ReturnType<typeof fixture>>;
  const runtime=new PersonalAIOSRuntime({storage,archive:new RawArchive(storage,8192),admission,native,output:new OutputAuthority(storage,{listRunReceipts:async()=>({sources:[]})}),skill:'fixed',max_read_bytes:8192,
    sourceAuthority:{authenticate:async credential=>f.source(String(credential)),revalidate:async source=>{assert.equal(f.rows.find(row=>row.device_id===source.device_id)?.status,'active');return source;}}});
  await runtime.configureTimeline({directory:join(root,'timeline')});
  f=await fixture(t,{runtime});t.after(async()=>{await runtime.close();await fs.rm(root,{recursive:true,force:true});});
  const phone=await runtime.authenticate('phone'),raw:RawEvent={schema_version:EVENT_SCHEMA,event_id:'owner-queue-request',device_id:'phone',device_type:'phone',captured_at:new Date().toISOString(),source:{channel:'rtc_typed_text'},media_type:'text',mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('整理电脑发票')};
  const accepted=await runtime.submit(raw,phone,'queue-owner-session',true);await eventually(()=>!!admission.get('owner','queue-owner-session',accepted.processed_event.processed_event_id)?.run_id);
  const entry=admission.get('owner','queue-owner-session',accepted.processed_event.processed_event_id)!;
  const row=await runtime.tool('paios_desktop_queue',{context:{run_id:entry.run_id!,session_id:'queue-owner-session',tool_call_id:'queue-add'},args:{action:'add',task:'整理电脑发票'}}) as {queue_id:string};
  await f.attachMac('mac',undefined,true);await settle();assert.equal(created.length,1,'manifest mismatch must not drain queued work');
  const first=await f.attachMac();await eventually(()=>created.length===2);assert.equal(created[1].content.app_event.queue_id,row.queue_id);assert.equal(created[1].device_id,'mac');
  first.stop();await f.attachMac();await settle();assert.equal(created.length,2,'reconnect must reuse durable admission');assert.deepEqual(f.errors,[]);
});


test('A4.5 revalidates source after manifest handshake before notifying runtime',{timeout:60000},async t=>{
  let f!:Awaited<ReturnType<typeof fixture>>,ready=0;
  f=await fixture(t,{runtime:{time_zone:'UTC',terminals:()=>[],desktopReady:async()=>{ready++;}},onManifest:()=>{f.rows.find(row=>row.device_id==='mac')!.status='revoked';}});
  await f.attachMac();await settle();assert.equal(ready,0);assert.ok(f.errors.some(error=>(error as Error).message==='PAIRED_DEVICE_REVOKED'));
});


test('window capture sends JPEG only to existing structured vision and returns no image to Hermes',{timeout:60000},async t=>{
  const image=Buffer.from('synthetic JPEG'),metadata={window_id:42,title:'Shared document',width:800,height:600};
  let analyzed=0;
  const f=await fixture(t,{handler:async()=>({content:[{type:'image',mimeType:'image/jpeg',data:image.toString('base64')}],structuredContent:metadata}),
    analyzeVision:async(bytes,request,signal)=>{analyzed++;assert.deepEqual(bytes,image);assert.ok(signal);assert.equal(signal.aborted,false);
      assert.equal(typeof request,'object');assert.equal((request as {prompt:string}).prompt,'What does the chart show?');
      assert.deepEqual((request as {response_schema:unknown}).response_schema,{type:'object',properties:{description:{type:'string'}},required:['description'],additionalProperties:false});
      return JSON.stringify({description:'Sales increased.'});}});
  const mac=await f.attachMac();
  const result=await f.client.callTool({name:'window_capture',arguments:{question:'What does the chart show?'}});
  assert.equal(analyzed,1);assert.equal(result.isError,undefined);
  assert.deepEqual(result.content,[{type:'text',text:'{"description":"Sales increased."}'}]);
  assert.deepEqual(result.structuredContent,metadata);assert.equal(JSON.stringify(result).includes(image.toString('base64')),false);
  assert.equal(mac.calls[0]!.request.params.name,'window_capture');
});

test('window capture failure is not sent to vision and malformed success cannot reach Hermes as an image',{timeout:60000},async t=>{
  let calls=0;
  const f=await fixture(t,{handler:async()=>++calls===1?{isError:true,content:[{type:'text',text:'Sharing stopped'}]}:{content:[]}});
  await f.attachMac();
  const failed=await f.client.callTool({name:'window_capture',arguments:{question:'Read'}});assert.equal(failed.isError,true);
  const invalid=await f.client.callTool({name:'window_capture',arguments:{question:'Read'}});
  assert.equal(errorCode(invalid),'DESKTOP_CAPTURE_INVALID');assert.deepEqual(invalid.content,[{type:'text',text:'电脑返回的窗口截图无效'}]);
});

test('window capture cancellation aborts vision after the Mac image has arrived',{timeout:60000},async t=>{
  const entered=Promise.withResolvers<void>(),cancelled=Promise.withResolvers<void>();
  const f=await fixture(t,{handler:async()=>({content:[{type:'image',mimeType:'image/jpeg',data:'anBlZw=='}],structuredContent:{window_id:1,title:'Shared',width:10,height:10}}),
    analyzeVision:async(_bytes,_request,signal)=>{entered.resolve();return await new Promise<string>((_resolve,reject)=>signal!.addEventListener('abort',()=>{cancelled.resolve();reject(signal!.reason);},{once:true}));}});
  await f.attachMac();const abort=new AbortController();
  const pending=f.client.callTool({name:'window_capture',arguments:{question:'Read'}},undefined,{signal:abort.signal}).catch(error=>error);
  await entered.promise;abort.abort();await cancelled.promise;await pending;
});


test('window capture reports vision failure in Chinese without publishing provider details',{timeout:60000},async t=>{
  const f=await fixture(t,{handler:async()=>({content:[{type:'image',mimeType:'image/jpeg',data:'anBlZw=='}],structuredContent:{window_id:1,title:'Shared',width:10,height:10}}),
    analyzeVision:async()=>{throw new Error('Unknown(secret)');}});
  await f.attachMac();
  const result=await f.client.callTool({name:'window_capture',arguments:{question:'Read'}});
  assert.equal(result.isError,true);assert.equal(errorCode(result),'DESKTOP_VISION_FAILED');
  assert.deepEqual(result.content,[{type:'text',text:'暂时无法分析共享窗口，请稍后再试'}]);
  assert.equal(JSON.stringify(result).includes('secret'),false);
});

for(const [zone,clock] of [['America/Los_Angeles','17:30'],['UTC','00:30'],['Asia/Taipei','08:30']] as const)
test(`desktop last-online text follows deployment ${zone}`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-10T00:30:00Z')});
  const f=await fixture(t,{time_zone:zone}),mac=await f.attachMac();mac.stop();
  const result=await f.client.callTool({name:'list_allowed_directories',arguments:{}});
  assert.equal(errorCode(result),'DESKTOP_OFFLINE');
  assert.ok(JSON.stringify(result.content).includes(`最后在线 ${clock}`),JSON.stringify(result));
});

function presentationFixture(device='mac-two') {
  const demo=JSON.parse(readFileSync(new URL('../../../../../capability/packages/meeting-assistant/tests/demo.json',import.meta.url),'utf8'));
  const target={...demo.plan.target,target_device_id:device};demo.plan.target=target;demo.plan.plan_sha256=textPlanHash(demo.plan);
  const binding={principal_id:'owner',target_device_id:device},plan=demo.plan;
  const apply={target,plan,idempotency_key:'demo-call',execution:{...binding,target_id:target.target_id,grant_id:'grant:demo',
    confirmation_id:'confirmation:demo',scope_session_id:plan.scope_session_id,operation_kind:'document.text.update' as const,
    valid_until:new Date(Date.now()+60000).toISOString(),plan_sha256:plan.plan_sha256}};
  const handler:MacHandler=async request=>{
    if(request.params.name==='presentation_snapshot')return to_mcp_result(succeeded({content:[{key:'slide_snapshot',provenance:'observed',
      text:JSON.stringify({...demo.snapshot,target,image:null})}]})) as unknown as CallToolResult;
    const state={version:1,operation_id:'op:demo',target,plan_sha256:plan.plan_sha256,revision:1,
      items:[{id:plan.edits[0].work_item_id,label:'第 2 页',state:'accepted',effect_refs:[]}],checks:[],review_status:'awaiting_owner'};
    return to_mcp_result(accepted({content:[{key:'edit_result',text:JSON.stringify(state),provenance:'observed'}]})) as unknown as CallToolResult;
  };
  return {target,binding,apply,handler};
}

test('presentation port routes all three actions to exact paired Mac and stays absent from public catalog',{timeout:60000},async t=>{
  const f=await fixture(t),p=presentationFixture();
  const active=await f.attachMac(),target=await f.attachMac('mac-two',p.handler,false,true);
  for(const [name,args] of [['presentation_snapshot',{target:p.target,shared_window_id:null}],
    ['presentation_apply_text',p.apply],['presentation_edit_status',{target:p.target,operation_id:'op:demo'}]] as const){
    const result=await f.relay.invokePresentation(p.binding,name,args as any);
    assert.equal((result.structuredContent as any).receipt,1);assert.notEqual((result.structuredContent as any).status.state,'unknown');
  }
  assert.equal(active.calls.length,0);assert.deepEqual(target.calls.map(row=>row.request.params.name),presentationTools.map((tool:any)=>tool.name));
  const listed=await f.client.listTools();assert.equal(listed.tools.some(tool=>tool.name.startsWith('presentation_')),false);
  await assert.rejects(f.client.callTool({name:'presentation_apply_text',arguments:p.apply}),/platform target binding/);
  assert.equal(target.calls.length,3);assert.deepEqual(f.errors,[]);
});

test('bound presentation never falls back for offline, wrong principal, old version, paused or revoked Mac',{timeout:60000},async t=>{
  const f=await fixture(t),p=presentationFixture(),active=await f.attachMac();
  const snapshot=()=>f.relay.invokePresentation(p.binding,'presentation_snapshot',{target:p.target,shared_window_id:null});
  assert.equal((await snapshot()).structuredContent!.status && ((await snapshot()).structuredContent as any).status.reason_code,'DESKTOP_OFFLINE');
  const wrong=await f.relay.invokePresentation({...p.binding,principal_id:'intruder'},'presentation_snapshot',{target:p.target,shared_window_id:null});
  assert.equal((wrong.structuredContent as any).status.reason_code,'DESKTOP_REVOKED');
  const old=await f.attachMac('mac-two');assert.equal(((await snapshot()).structuredContent as any).status.reason_code,'DESKTOP_VERSION_MISMATCH');
  assert.equal(old.calls.length,0);old.stop();
  const target=await f.attachMac('mac-two',p.handler,false,true);
  await f.relay.pause('owner','mac-two',true);assert.equal(((await snapshot()).structuredContent as any).status.reason_code,'DESKTOP_PAUSED');
  await f.relay.pause('owner','mac-two',false);f.rows.find(row=>row.device_id==='mac-two')!.status='revoked';
  assert.equal(((await snapshot()).structuredContent as any).status.reason_code,'DESKTOP_REVOKED');
  assert.equal(active.calls.length,0);assert.equal(target.calls.length,0);assert.deepEqual(f.errors,[]);
});

test('invalid execution binding and cancelled requests deliver zero bytes to either Mac',{timeout:60000},async t=>{
  const f=await fixture(t),p=presentationFixture(),active=await f.attachMac(),target=await f.attachMac('mac-two',p.handler,false,true);
  await assert.rejects(f.relay.invokePresentation({...p.binding,target_device_id:'mac'},'presentation_apply_text',p.apply),/DEVICE_MISMATCH/);
  const abort=new AbortController();abort.abort();const result=await f.relay.invokePresentation(p.binding,'presentation_apply_text',p.apply,abort.signal);
  assert.equal((result.structuredContent as any).status.reason_code,'DESKTOP_CANCELLED');
  assert.equal(active.calls.length,0);assert.equal(target.calls.length,0);assert.deepEqual(f.errors,[]);
});


test('optional presentation metadata follows relay selection, pause, resume, revoke and teardown',{timeout:60000},async t=>{
  const p=presentationFixture(),contexts:any[]=[],ended:string[]=[];
  let value:any={target:p.target,shared_window_id:42,origin_processed_event_id:'d:owner',session_id:'conversation',attachment_grant_id:'grant:demo'};
  let pending:ReturnType<typeof Promise.withResolvers<void>>|undefined,entered=false,denySelection=false;
  let pendingEnd:ReturnType<typeof Promise.withResolvers<void>>|undefined,ending=false,pauseEnds=0;
  const runtime={time_zone:'UTC',terminals:()=>[],desktopReady:async()=>{},
    meetingDesktopContext:async(device:RegisteredDevice,selection:any)=>{entered=true;await pending?.promise;
      if(denySelection)throw Object.assign(new Error('MEETING_FILE_GRANT_MISMATCH'),{status:403});contexts.push({device:device.device_id,selection});},
    meetingDesktopDisconnected:async(_device:RegisteredDevice,reason:string)=>{if(reason==='DESKTOP_PAUSED'&&++pauseEnds===3){ending=true;await pendingEnd?.promise;}ended.push(reason);}};
  const disabled=await fixture(t,{runtime,presentationContext:()=>value});
  const disabledMac=await disabled.attachMac('mac-two',p.handler,false,true);await settle();
  assert.equal(contexts.length,0,'default-off catalog must not start presentation context');disabledMac.stop();await settle();ended.length=0;
  const staleRoom=new Room(),removed:string[]=[];let leaves=0;
  const unregister=staleRoom.unregisterByteStreamHandler.bind(staleRoom);
  t.mock.method(staleRoom,'unregisterByteStreamHandler',(topic:string)=>{removed.push(topic);unregister(topic);});
  const staleStops=disabled.relay.extensions.map(extension=>extension.attach?.({device:disabled.source('mac'),room:staleRoom as never,identity:'credential-mac',current:()=>false,leave:async()=>{leaves++;},publish:async()=>{}}));
  t.after(()=>{for(const stop of staleStops)stop?.();});
  await settle();assert.equal(leaves,1,'stale default-off attachment leaves once');
  assert.equal(disabled.relay.paused('mac'),undefined,'stale default-off attachment removes its peer');
  assert.deepEqual(removed.sort(),[DESKTOP_FILE_TOPIC,DESKTOP_MCP_TOPIC].sort(),'stale attachment closes both stream handlers');
  assert.deepEqual(ended,['DESKTOP_TIMEOUT']);assert.equal(contexts.length,0);ended.length=0;
  const f=await fixture(t,{runtime,meeting:true,presentationContext:()=>value});
  const legacy=await f.attachMac();await settle();assert.equal(contexts.length,0,'ordinary desktop tool list cannot select');legacy.stop();await settle();ended.length=0;
  pending=Promise.withResolvers<void>();entered=false;const first=value;
  const mac=await f.attachMac('mac-two',p.handler,false,true);await eventually(()=>entered);
  value={...value,shared_window_id:43};await mac.server.sendToolListChanged();await settle();
  pending.resolve();pending=undefined;await eventually(()=>contexts.length===2);
  assert.deepEqual(contexts[0],{device:'mac-two',selection:first});assert.equal(contexts[1].selection.shared_window_id,43,'initial in-flight notification is consumed without waiting for polling');
  const selected=value;value=null;await mac.server.sendToolListChanged();
  await eventually(()=>contexts.length===3);assert.equal(contexts[2].selection,null);
  denySelection=true;value=selected;await mac.server.sendToolListChanged();await eventually(()=>f.errors.length===1);
  assert.match(String(f.errors[0]),/MEETING_FILE_GRANT_MISMATCH/);assert.equal(ended.length,0,'selection denial does not revoke a paired Mac');
  assert.equal((await f.relay.invokePresentation(p.binding,'presentation_snapshot',{target:p.target,shared_window_id:null})).structuredContent.status.state,'succeeded');denySelection=false;
  pending=Promise.withResolvers<void>();entered=false;value=selected;await mac.server.sendToolListChanged();await eventually(()=>entered);
  const pausing=f.relay.pause('owner','mac-two',true);await settle();assert.equal(ended.length,0,'pause cleanup waits for an admitted selection');
  pending.resolve();await pausing;pending=undefined;await eventually(()=>ended.includes('DESKTOP_PAUSED'));
  let count=contexts.length;value={...selected,shared_window_id:44};await mac.server.sendToolListChanged();await settle();assert.equal(contexts.length,count);
  await f.relay.pause('owner','mac-two',false);await eventually(()=>contexts.length===count+1);
  assert.equal(contexts.at(-1).selection.shared_window_id,44,'resume fetches current metadata');
  pendingEnd=Promise.withResolvers<void>();value={...selected,shared_window_id:45};
  const toggles=[true,false,true,false].map(paused=>f.relay.pause('owner','mac-two',paused));
  try{await eventually(()=>ending);await settle();assert.equal(contexts.length,count+1,'superseded resume cannot start during later pause teardown');}finally{pendingEnd.resolve();}
  await Promise.all(toggles);pendingEnd=undefined;await eventually(()=>contexts.length===count+2);
  assert.equal(contexts.at(-1).selection.shared_window_id,45);count++;
  f.relay.revoked('owner','mac-two');await eventually(()=>ended.includes('DESKTOP_REVOKED'));
  await mac.server.sendToolListChanged();await settle();assert.equal(contexts.length,count+1);
  const reconnected=await f.attachMac('mac-two',p.handler,false,true);await eventually(()=>contexts.length===count+2);
  pending=Promise.withResolvers<void>();entered=false;await reconnected.server.sendToolListChanged();await eventually(()=>entered);
  const replacing=f.attachMac('mac-two',p.handler,false,true);await settle();
  assert.equal(contexts.length,count+2,'replacement waits for old selection and teardown');
  pending.resolve();pending=undefined;const replacement=await replacing;await eventually(()=>contexts.length===count+4);
  const disconnected=ended.length;replacement.stop();await eventually(()=>ended.length===disconnected+1);
  await replacement.server.sendToolListChanged();await settle();assert.equal(contexts.length,count+4);
  assert.equal(f.errors.length,1);assert.deepEqual(disabled.errors,[]);
});

test('unreachable presentation metadata restarts only the desktop peer and keeps the Mac room connected',{timeout:60000},async t=>{
  const p=presentationFixture(),contexts:any[]=[],ended:string[]=[];
  const value:any={target:p.target,shared_window_id:42,origin_processed_event_id:'d:owner',session_id:'conversation',attachment_grant_id:'grant:demo'};
  let dropCount=0,dropped=Promise.withResolvers<void>();
  const runtime={time_zone:'UTC',terminals:()=>[],desktopReady:async()=>{},
    meetingDesktopContext:async(device:RegisteredDevice,selection:any)=>{contexts.push({device:device.device_id,selection});},
    meetingDesktopDisconnected:async(_device:RegisteredDevice,reason:string)=>{ended.push(reason);}};
  const f=await fixture(t,{runtime,meeting:true,presentationContext:()=>value,
    stallManifest:()=>{if(dropCount>0){dropCount--;dropped.resolve();return 'drop';}}});
  const mac=await f.attachMac('mac-two',p.handler,false,true);await eventually(()=>contexts.length===1);
  dropCount=4;t.mock.timers.enable({apis:['setTimeout']});
  try{for(let i=0;i<4;i++){dropped=Promise.withResolvers<void>();await mac.server.sendToolListChanged();await dropped.promise;await settle();t.mock.timers.tick(10000);await settle();}}
  finally{t.mock.timers.reset();}
  await eventually(()=>contexts.length===2);
  assert.equal(mac.disconnects,0,'Mac chat room must stay up when presentation metadata times out');
  assert.equal(mac.messages.filter((message:any)=>message.method==='initialize').length,2);
  assert.ok(ended.includes('DESKTOP_TIMEOUT'));
  assert.equal((await f.relay.invokePresentation(p.binding,'presentation_snapshot',{target:p.target,shared_window_id:null})).structuredContent.status.state,'succeeded');
  assert.equal(f.errors.length,4);
});

test('presentation discovery is on-demand, paired to owner and validates each target',{timeout:60000},async t=>{
  const p=presentationFixture();let reads=0;let choices:unknown=[p.target];
  const f=await fixture(t,{presentationChoices:()=>{reads++;return choices;}});
  await f.attachMac('mac-two',p.handler,false,true);assert.equal(reads,0);
  assert.deepEqual(await f.relay.discoverPresentation(p.binding),[p.target]);assert.equal(reads,1);
  await assert.rejects(f.relay.discoverPresentation({...p.binding,principal_id:'foreign'}),/OFFLINE/);assert.equal(reads,1);
  choices=[{...p.target,target_device_id:'mac'}];
  await assert.rejects(f.relay.discoverPresentation(p.binding),/DEVICE_MISMATCH/);
  f.rows.find(row=>row.device_id==='mac-two')!.status='revoked';
  await assert.rejects(f.relay.discoverPresentation(p.binding),/REVOKED/);assert.equal(reads,2);
});

test('presentation execution elicitation checks platform grant and exact related request',{timeout:60000},async t=>{
  const p=presentationFixture();let validations=0;
  const f=await fixture(t,{runtime:{time_zone:'Asia/Taipei',terminals:()=>[],desktopReady:async()=>{},
    meetingValidateExecution:async(source,input)=>{assert.equal(source.principal_id,'owner');assert.deepEqual(input,p.apply);validations++;}}});
  await f.attachMac('mac-two',async(request,extra,server)=>{
    const base={mode:'form' as const,message:'核验授权',requestedSchema:{type:'object' as const,properties:{}},
      _meta:{'paios/relatedRequestId':extra.requestId,'paios/presentationExecution':p.apply.execution}};
    await assert.rejects(server.elicitInput({...base,_meta:{...base._meta,'paios/presentationExecution':{...p.apply.execution,grant_id:'foreign'}}}),/MISMATCH/);
    assert.equal((await server.elicitInput(base)).action,'accept');
    return p.handler(request,extra,server);
  },false,true);
  await f.relay.invokePresentation(p.binding,'presentation_apply_text',p.apply);
  assert.equal(validations,1);
});

for(const sky of [false,true])test(`both Mac presentation profiles negotiate Sky support=${sky} without publishing controls`,async t=>{
  const gone:string[]=[];
  const f=await fixture(t,{sky,onSkyHarnessPeerGone:(_,device,code)=>gone.push(device+':'+code),
    handler:async()=>({...ok,structuredContent:{accepted:true}})});
  assert.equal((await f.client.listTools()).tools.some(t=>t.name.startsWith('sky_harness_')),false);
  for(const presentation of [false,true]){
    const device_id=presentation?'mac-two':'mac',peer=await f.attachMac(device_id,undefined,false,presentation);
    const binding={principal_id:'owner',target_device_id:device_id},port=f.relay.skyHarness;
    if(!sky){await assert.rejects(port.resolveTarget(binding),{code:'SKY_HARNESS_UNSUPPORTED_CLIENT',status:409});continue;}
    assert.deepEqual(await port.resolveTarget(binding),{device_id});
    const ids={harness_session_id:'sky',conversation_session_id:'chat'};
    await port.invoke(binding,'sky_harness_start',{schema:'paios.sky_harness.launch.v1',...ids,principal_id:'owner',device_id,run_id:'run',
      goal:'test',context_summary:'',livekit_context:null,model_grant:{provider:'dashscope',model:'omni',voice:'v',dialect:'nested-audio',
        realtime_url:'wss://fixture.invalid',ephemeral_token:'temporary',expires_at:at},
      l5_sync:{...ids,event_endpoint:'/v1/sky-harness/events',media_chunk_endpoint:'/v1/media/chunks'}});
    await port.invoke(binding,'sky_harness_steer',{harness_session_id:'sky',instruction:'continue'});
    await port.invoke(binding,'sky_harness_status',{harness_session_id:'sky'});
    await port.invoke(binding,'sky_harness_stop',{harness_session_id:'sky'});
    assert.deepEqual(peer.calls.map(c=>c.request.params.name),['sky_harness_start','sky_harness_steer','sky_harness_status','sky_harness_stop']);
    await f.relay.pause('owner',device_id,true);
    await assert.rejects(port.resolveTarget(binding),{code:'DESKTOP_PAUSED'});
    peer.stop();assert.deepEqual(gone.slice(-2),[device_id+':DESKTOP_PAUSED',device_id+':DESKTOP_CANCELLED']);
  }
});
