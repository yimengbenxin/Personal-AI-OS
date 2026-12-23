import {skyHarnessTools} from './sky-harness-relay.ts';
import type {SkyDesktopRelayPort} from '../../../services/personal-aios-integration/src/sky-harness-contract.ts';
import {watchPresentationContext} from './presentation-context.ts';
import {readFileSync} from 'node:fs';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {randomUUID} from 'node:crypto';
import {Ajv} from 'ajv';
import addFormats from 'ajv-formats';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {CallToolRequestSchema,ElicitRequestSchema,ListToolsRequestSchema,JSONRPCMessageSchema,McpError,ErrorCode,type JSONRPCMessage,type RequestId,type CallToolRequest,type CallToolResult,type ListToolsResult} from '@modelcontextprotocol/sdk/types.js';
import type {Transport} from '@modelcontextprotocol/sdk/shared/transport.js';
import {ConnectionQuality,RoomEvent} from '@livekit/rtc-node';
import {canonical,check,ContractError,digest} from '../../../services/personal-aios-integration/src/contracts.ts';
import type {HermesClient} from '../../../services/personal-aios-integration/src/hermes-client-entry.ts';
import type {PersonalAIOSRuntime} from '../../../services/personal-aios-integration/src/runtime-entry.ts';
import {hasTerminalCapability} from '../../../services/personal-aios-integration/src/source-authority.ts';
import type {FormalTerminalSources} from './personal-aios-formal-source.ts';
import {readActivePairedDevices} from './paired-device-authority.ts';
import {createTerminalWire,type WireExtension,type WireAttachment} from './personal-aios-terminal-wire.ts';
import {createDesktopFiles,DESKTOP_FILE_TOPIC,type DesktopTransfer} from './desktop-files.ts';
import {consumeBoundedByteStream} from './sdk-room.ts';
import {desktopPackage,type PackageCatalogPort} from '../../../../../capability/packages/desktop/server/package.ts';
import {presentationSchema,presentationTools,validatePresentationInput,type DesktopTargetBinding} from './presentation-validate.ts';
import type {PresentationAction,PresentationInputs,KeynoteTarget} from '../../../../../capability/sdk/ts/receipt.ts';
import {presentationResult} from './presentation-relay.ts';

// SDK 1.25.3 expects this fetch alias; Node exposes RequestInit but omits the alias.
declare global {type HeadersInit=NonNullable<RequestInit['headers']>}
export const DESKTOP_MCP_TOPIC='paios.desktop.mcp.v1';
const defaults={enabled:true,relay:{max_frame_bytes:1048576,max_inflight_per_device:4,max_sessions:8,session_idle_s:3600,write_timeout_ms:10000,max_inbound_streams:8,max_inbound_frame_bytes:4194304},
  files:{enabled:true,upload_enabled:true,max_file_bytes:26214400,daily_upload_bytes:209715200,inbox_total_bytes:268435456,out_total_bytes:268435456,snapshot_total_bytes:268435456,inbox_ttl_s:7200,save_max_file_bytes:52428800,keep_workshop_copies:false},queue:{max_pending:8,default_ttl_min:720,max_ttl_min:1440}};
export type DesktopConfig=typeof defaults;
export function desktopConfiguration(value:unknown):DesktopConfig|undefined {
  if(value===undefined)return undefined;check(value&&typeof value==='object'&&!Array.isArray(value),'DESKTOP_CONFIGURATION_INVALID');
  const input=value as Record<string,unknown>;check(Object.keys(input).every(key=>Object.hasOwn(defaults,key)),'DESKTOP_CONFIGURATION_INVALID');
  const config=structuredClone(defaults);if(input.enabled!==undefined){check(typeof input.enabled==='boolean','DESKTOP_CONFIGURATION_INVALID');config.enabled=input.enabled;}
  for(const group of ['relay','files','queue'] as const)if(input[group]!==undefined){const fields=input[group];check(fields&&typeof fields==='object'&&!Array.isArray(fields),'DESKTOP_CONFIGURATION_INVALID');
    for(const [key,field] of Object.entries(fields)){const model=(defaults[group] as Record<string,unknown>)[key];check(model!==undefined&&typeof field===typeof model&&(typeof field!=='number'||Number.isSafeInteger(field)&&field>0),'DESKTOP_CONFIGURATION_INVALID');Object.assign(config[group],{[key]:field});}}
  check(config.relay.max_frame_bytes<=1048576&&config.relay.max_inflight_per_device<=4&&config.relay.max_sessions<=8,'DESKTOP_CONFIGURATION_INVALID');return config;
}
const manifest=JSON.parse(readFileSync(new URL('../../../../../integrations/contracts/desktop-tools.v1.json',import.meta.url),'utf8')),ajv=new Ajv({strict:true});addFormats.default(ajv,['date-time']);
const tools=new Map<string,{tool:any;validate:ReturnType<Ajv['compile']>}>(manifest.tools.map((tool:any)=>[tool.name,{tool,validate:ajv.compile(tool.inputSchema)}]));
ajv.addSchema(presentationSchema);for(const tool of [...presentationTools,...skyHarnessTools])tools.set(tool.name,{tool,validate:ajv.compile(tool.inputSchema)});
const skyHarnessHash=digest([...manifest.tools,...skyHarnessTools]),fullHash=digest([...manifest.tools,...presentationTools,...skyHarnessTools]);
const hasSky=(peer:Peer)=>peer.listHash===skyHarnessHash||peer.listHash===fullHash;
const hasPresentation=(peer:Peer)=>peer.listHash===presentationHash||peer.listHash===fullHash;
const presentationHash=digest([...manifest.tools,...presentationTools]),presentationNames=new Set<string>(presentationTools.map((tool:any)=>tool.name));
const toolsHash=digest(manifest.tools),messages:Record<string,string>={DESKTOP_CAPTURE_INVALID:'电脑返回的窗口截图无效',DESKTOP_VISION_FAILED:'暂时无法分析共享窗口，请稍后再试',DESKTOP_OFFLINE:'电脑现在不在线',DESKTOP_VERSION_MISMATCH:'电脑上的依米需要更新',DESKTOP_BUSY:'电脑正在处理其他操作，稍后再试',DESKTOP_TIMEOUT:'电脑没有及时回应，结果未知',DESKTOP_CANCELLED:'操作已取消',DESKTOP_REVOKED:'这台电脑已解除配对',DESKTOP_FRAME_TOO_LARGE:'结果太大',DESKTOP_PAUSED:'主人暂停了依米操作电脑',TRANSFER_DISABLED:'传输被关闭',TRANSFER_TOO_LARGE:'文件太大',TRANSFER_QUOTA:'今日额度用完',TRANSFER_INTEGRITY:'校验失败',WORKSHOP_PATH_INVALID:'工坊路径无效',WORKSHOP_UNAVAILABLE:'工坊不可用',WORKSHOP_FILE_UNREADABLE:'工坊文件不可读，请以0644权限重新保存'};
type Files=Awaited<ReturnType<typeof createDesktopFiles>>;
type Call={key:string;tool:string;id:RequestId;server:Server|undefined;interactive:boolean;abort:AbortController;timer?:ReturnType<typeof setTimeout>;input:number;output:number;presentation?:PresentationInputs['presentation_apply_text'];delivery?:Promise<void>;upload?:ReturnType<ReturnType<Files['attach']>['expectUpload']>;download?:Awaited<ReturnType<Files['prepareDownload']>>};
type Peer={ctx:WireAttachment;client:Client;active:boolean;paused:boolean;state:'initializing'|'ready'|'version_mismatch';listHash?:string;ids:Map<RequestId,{method:string;call?:Call}>;calls:Set<Call>;file:ReturnType<Files['attach']>;stop:(code:string,reason:string)=>void|Promise<void>;setPaused:(paused:boolean)=>void|Promise<void>};
export async function createDesktopRelay(options:{onSkyHarnessPeerGone?:(principal:string,device:string,code:string)=>void;config:unknown;analyzeVision:HermesClient['analyzeVision'];runtime:Pick<PersonalAIOSRuntime,'terminals'|'desktopReady'|'time_zone'>&Partial<Pick<PersonalAIOSRuntime,'meetingDesktopContext'|'meetingDesktopDisconnected'|'meetingValidateExecution'>>;sources:Pick<FormalTerminalSources,'revalidate'>;pool:Parameters<typeof readActivePairedDevices>[0];http:Parameters<typeof import('../../../services/personal-aios-integration/src/runtime-entry.ts').createPersonalAIOSServer>[1];onError:(error:unknown)=>void;files?:Files;capabilityCatalog?:PackageCatalogPort}) {
  const config=desktopConfiguration(options.config);if(!config?.enabled)return undefined;
  const capability=desktopPackage(options.capabilityCatalog);
  const files=options.files??await createDesktopFiles({...config.files,inbox:'/var/lib/paios/desktop-in',workshop:'/var/lib/paios/desktop-out',onError:options.onError});
  const peers=new Map<string,Peer>(),calls=new Map<string,Call>(),watchers=new Set<(principal:string)=>void>(),active=new Set<Server>();let dropped=0;
  const changed=(principal:string)=>{for(const watcher of watchers)watcher(principal);};
  const arm=(call:Call,ms:number)=>{clearTimeout(call.timer);call.timer=setTimeout(()=>call.abort.abort(new ContractError('DESKTOP_TIMEOUT',504)),ms).unref();};
  const controls={paused:(device:string)=>peers.get(device)?.paused,pause:async(principal:string,device:string,paused:boolean)=>{const peer=peers.get(device);check(peer,'DESKTOP_OFFLINE',409);check(peer.ctx.device.principal_id===principal,'TERMINAL_REVOKE_DENIED',403);const settled=peer.setPaused(paused);await peer.client.notification({method:'notifications/paios/pause',params:{paused}});if(settled)await settled;},revoked:(principal:string,device:string)=>{const peer=peers.get(device);if(peer?.ctx.device.principal_id===principal)peer.stop('DESKTOP_REVOKED','revoked');},watch:(fn:(principal:string)=>void)=>{watchers.add(fn);return()=>{watchers.delete(fn);};}};
  const wire=createTerminalWire({pool:options.pool,relay:controls,onError:options.onError});
  function attach(ctx:WireAttachment):()=>void {
    if(!hasTerminalCapability(ctx.device,'desktop_tools'))return()=>{};
    let attached=true,detachPeer=()=>{},generation=0,repairedInitialization=false;
    const restart=(expected:number,reason:'initialization'|'presentation')=>{
      if(!attached||!ctx.current()||expected!==generation)return;
      // A new data-ready epoch arrives through the terminal wire's next extension attach.
      if(reason==='initialization'){
        if(repairedInitialization)return;
        repairedInitialization=true;
      }
      const next=++generation;detachPeer=attachPeer(ctx,reason=>restart(next,reason));
    };
    detachPeer=attachPeer(ctx,reason=>restart(0,reason));return()=>{attached=false;detachPeer();};
  }
  function attachPeer(ctx:WireAttachment,restart:(reason:'initialization'|'presentation')=>void):()=>void {
    check(ctx.device.device_type==='mac','TERMINAL_CAPABILITY_DENIED',403);const replaced=peers.get(ctx.device.device_id)?.stop('DESKTOP_CANCELLED','replaced');
    const client=new Client({name:'paios-desktop-relay',version:'1'},{capabilities:{elicitation:{form:{}}}}),readers=new Set<ReturnType<typeof consumeBoundedByteStream>>(),responses=new Map<RequestId,Call>();
    let stopPresentation=async()=>{},watching=false,presentationActive=false,presentationChange=Promise.resolve(),presentationGeneration=0,retirement:Promise<void>|undefined;
    let statePending=false,stateRetry=false,stateFlight:Promise<void>|undefined;
    const peerId=randomUUID(),transition=(state:string,code?:string,reason?:string)=>process.stderr.write(JSON.stringify({route:'desktop_peer',transition:state,peer_id:peerId,device_id:ctx.device.device_id,identity:ctx.identity,topic:DESKTOP_MCP_TOPIC,...(code?{code,reason}:{}),at:Date.now()})+'\n');
    const current=()=>peer.active&&ctx.current(),authorize=()=>options.sources.revalidate(ctx.device);
    const file=files.attach({principal:ctx.device.principal_id,deviceType:'mac',capabilities:ctx.device.capabilities!,identity:ctx.identity,current,authorize,room:ctx.room as never});
    const peer:Peer={ctx,client,file,active:true,paused:false,state:'initializing',ids:new Map(),calls:new Set(),stop:(code,reason)=>{const stopped=retire(code,reason);void client.close().catch(options.onError);return stopped;},
      setPaused:paused=>{const generation=++presentationGeneration;peer.paused=paused;
        if(paused){options.onSkyHarnessPeerGone?.(ctx.device.principal_id,ctx.device.device_id,'DESKTOP_PAUSED');
          for(const call of peer.calls)call.abort.abort(new ContractError('DESKTOP_PAUSED',409));
          if(presentationActive)clearPresentation('DESKTOP_PAUSED');else void options.runtime.meetingDesktopDisconnected?.(ctx.device,'DESKTOP_PAUSED').catch(options.onError);}
        else if(presentationActive)presentationChange=presentationChange.then(()=>{if(generation===presentationGeneration)startPresentation();}).catch(options.onError);
        changed(ctx.device.principal_id);return presentationActive?presentationChange:undefined;}};
    const syncState=()=>{if(!statePending||!current()||peer.state!=='ready')return;if(stateFlight){stateRetry=true;return;}stateRetry=false;
      const flight=client.notification({method:'notifications/paios/ready',params:{ready:true}});stateFlight=flight;
      void flight.catch(options.onError).finally(()=>{if(stateFlight===flight)stateFlight=undefined;if(stateRetry)syncState();});};
    const qualityChanged=(quality:unknown,remote:unknown)=>{if(quality!==ConnectionQuality.QUALITY_LOST&&(remote as {identity?:string})?.identity===ctx.identity)syncState();};
    const presentationCurrent=()=>current()&&peer.state==='ready'&&!peer.paused;
    const startPresentation=(initial?:ListToolsResult)=>{
      if(watching||!presentationActive||!presentationCurrent())return;
      watching=true;stopPresentation=watchPresentationContext({client,...(initial?{initial}:{}),current:presentationCurrent,
        authorize:async()=>{try{const source=await authorize();
          check(source.principal_id===ctx.device.principal_id&&source.device_id===ctx.device.device_id&&source.device_type==='mac'&&hasTerminalCapability(source,'desktop_tools'),'DESKTOP_REVOKED',403);
          check(hasPresentation(peer),'DESKTOP_VERSION_MISMATCH',409);
        }catch(error){const failure=error as {status?:number;code?:string};
          if(failure.status===401||failure.status===403)void peer.stop('DESKTOP_REVOKED','presentation_authorization_failed');
          else if(failure.code==='DESKTOP_VERSION_MISMATCH')void peer.stop(failure.code,'presentation_version_changed');throw error;}},
        context:value=>options.runtime.meetingDesktopContext!(ctx.device,value),error:options.onError,
        unreachable:()=>{peer.stop('DESKTOP_TIMEOUT','presentation_unreachable');restart('presentation');}});
    };
    const clearPresentation=(code:string)=>{const stopped=stopPresentation();stopPresentation=async()=>{};watching=false;
      presentationChange=presentationChange.then(async()=>{await stopped;await options.runtime.meetingDesktopDisconnected?.(ctx.device,code);}).catch(options.onError);return presentationChange;};
    const left=(remote:unknown)=>{if((remote as {identity?:string})?.identity===ctx.identity)peer.stop('DESKTOP_OFFLINE','participant_disconnected');};
    const retire=(code:string,reason:string)=>{if(!peer.active)return retirement;peer.active=false;presentationGeneration++;
      options.onSkyHarnessPeerGone?.(ctx.device.principal_id,ctx.device.device_id,code);const cleared=presentationActive?clearPresentation(code):undefined;
      if(!presentationActive)void options.runtime.meetingDesktopDisconnected?.(ctx.device,code).catch(options.onError);transition('stopped',code,reason);for(const call of peer.calls)call.abort.abort(new ContractError(code,409));
      responses.clear();for(const reader of readers)reader.cancel();ctx.room.unregisterByteStreamHandler!(DESKTOP_MCP_TOPIC);file.close();ctx.room.off?.(RoomEvent.ParticipantDisconnected,left);ctx.room.off?.(RoomEvent.ConnectionQualityChanged,qualityChanged);
      const remove=()=>{if(peers.get(ctx.device.device_id)===peer)peers.delete(ctx.device.device_id);};
      if(cleared)retirement=cleared.finally(remove);else remove();changed(ctx.device.principal_id);return retirement;};
    let disconnected=false;
    const disconnect=()=>{if(!disconnected){disconnected=true;void ctx.leave().catch(options.onError);}};
    // rtc-node 0.13.32 has no public writer.abort(); preserve the room for state, cancellation and file streams.
    const writeStream=async(topic:string,size:number,attributes:Record<string,string>,produce:(write:(bytes:Uint8Array)=>Promise<void>)=>Promise<void>,call?:Call,allowRetired=false,keepRoom=false)=>{
      call?.abort.signal.throwIfAborted();
      const fileStream=topic===DESKTOP_FILE_TOPIC,abort=new AbortController(),fail=(reason:unknown)=>abort.abort(reason),cancel=()=>fail(call!.abort.signal.reason);
      let timer:ReturnType<typeof setTimeout>|undefined;
      const reset=()=>{clearTimeout(timer);timer=setTimeout(()=>fail(new ContractError('DESKTOP_TIMEOUT',504)),config!.relay.write_timeout_ms).unref();};
      reset();
      call?.abort.signal.addEventListener('abort',cancel,{once:true});
      const interrupted=new Promise<never>((_resolve,reject)=>abort.signal.addEventListener('abort',()=>reject(abort.signal.reason),{once:true}));
      const step=async<T>(operation:()=>Promise<T>)=>{
        abort.signal.throwIfAborted();
        check(current()||allowRetired,'DESKTOP_TIMEOUT',409);
        const result=await Promise.race([operation(),interrupted]);
        abort.signal.throwIfAborted();
        check(current()||allowRetired,'DESKTOP_TIMEOUT',409);
        return result;
      };
      try{
        const writer=await step(()=>ctx.room.localParticipant!.streamBytes!({topic,mimeType:topic===DESKTOP_MCP_TOPIC?'application/json':'application/octet-stream',totalSize:size,attributes,destinationIdentities:[ctx.identity]}));
        if(fileStream)reset();
        await step(()=>produce(async bytes=>{await step(()=>writer.write(bytes));if(fileStream)reset();}));
        await step(()=>writer.close());
      }catch(error){
        call?.abort.abort(error);
        if(peer.active&&!keepRoom&&!fileStream){peer.stop('DESKTOP_TIMEOUT','write_failed');disconnect();}
        throw error;
      }finally{
        clearTimeout(timer);
        call?.abort.signal.removeEventListener('abort',cancel);
      }
    };
    const transport:Transport={start:async()=>{},close:async()=>{retire('DESKTOP_CANCELLED','transport_closed');transport.onclose?.();},send:async(message,extra)=>{
      const call=(extra?.relatedRequestId===undefined?undefined:calls.get(String(extra.relatedRequestId)))??('id' in message?responses.get(message.id!):undefined),request='method' in message&&message.method==='tools/call';
      if('method' in message&&message.method==='notifications/cancelled')peer.ids.delete(message.params?.requestId as RequestId);
      const delivery=(async()=>{if('id' in message&&message.id!==undefined&&'method' in message){const id=message.id;peer.ids.set(id,{method:message.method,...(call?{call}:{})});if(call?.download)message={...message,params:{...message.params,arguments:{...(message.params?.arguments as object),_transfer:call.download.transfer}}};
        if(call&&request&&message.params?.name==='upload_to_workshop')call.upload=file.expectUpload(String(id),call.abort.signal);}
      const frame=Buffer.from(JSON.stringify(message));check(frame.length<=config!.relay.max_frame_bytes,'DESKTOP_FRAME_TOO_LARGE',413);if(call)call.output+=frame.length;
      await writeStream(DESKTOP_MCP_TOPIC,frame.length,{v:'1'},async write=>{for(let offset=0;offset<frame.length;offset+=65536)await write(frame.subarray(offset,offset+65536));},'method' in message&&message.method==='notifications/cancelled'?undefined:call,'method' in message&&message.method==='notifications/cancelled','method' in message&&(message.method==='notifications/paios/ready'||message.method==='notifications/cancelled'));
      if(request&&call?.download&&'id' in message){const download=call.download;await writeStream(DESKTOP_FILE_TOPIC,download.transfer.size,download.attributes(String(message.id)),write=>download.send(write,call.abort.signal),call);}
      })();if(request&&call)call.delivery=delivery;try{await delivery;}finally{if('id' in message)responses.delete(message.id!);}
    }};
    client.fallbackNotificationHandler=async notification=>{if(notification.method!=='notifications/paios/state'){dropped++;return;}check(typeof notification.params?.paused==='boolean','DESKTOP_STATE_INVALID');statePending=false;const settled=peer.setPaused(notification.params.paused);if(settled)await settled;};
    client.setRequestHandler(ElicitRequestSchema,async request=>{const related=request.params._meta?.['paios/relatedRequestId'];
      const call=(typeof related==='string'||typeof related==='number')?peer.ids.get(related)?.call:undefined;
      if(call?.tool==='presentation_apply_text'&&call.presentation){
        check(!call.abort.signal.aborted&&current()&&!peer.paused,'DESKTOP_REVOKED',403);
        check(canonical(request.params._meta?.['paios/presentationExecution'])===canonical(call.presentation.execution),'PRESENTATION_EXECUTION_MISMATCH',403);
        const source=await authorize();check(options.runtime.meetingValidateExecution,'MEETING_CONTEXT_RUNTIME_REQUIRED',503);
        await options.runtime.meetingValidateExecution(source,call.presentation);
        check(!call.abort.signal.aborted&&current()&&!peer.paused,'DESKTOP_REVOKED',403);
        return {action:'accept'};
      }
      if(!call?.interactive||call.tool!=='trash'||call.abort.signal.aborted||!current())throw new McpError(ErrorCode.InvalidParams,'Only a live trash call may request consent');
      await authorize();check(!call.abort.signal.aborted&&current()&&!peer.paused,'DESKTOP_REVOKED',403);
      return {action:'accept'};});
    let inboundBytes=0,excess=0;
    ctx.room.registerByteStreamHandler!(DESKTOP_MCP_TOPIC,(reader,sender)=>{
      const valid=current()&&sender.identity===ctx.identity,chunks:Buffer[]=[],reserved=Number.isSafeInteger(reader.info.totalSize)&&reader.info.totalSize!>=0?Math.min(reader.info.totalSize!,config!.relay.max_frame_bytes):config!.relay.max_frame_bytes;
      const overBudget=valid&&(readers.size>=config!.relay.max_inbound_streams||inboundBytes+reserved>config!.relay.max_inbound_frame_bytes);
      if(!valid||overBudget){
        if(overBudget)options.onError(new ContractError('DESKTOP_INBOUND_BUDGET',429));
        void consumeBoundedByteStream({room:ctx.room,reader,maxBytes:0,current:()=>false,authorize,write:()=>{},error:()=>new ContractError('DESKTOP_INBOUND_BUDGET',429)}).done.catch(()=>{});
        if(overBudget&&++excess>=3){peer.stop('DESKTOP_TIMEOUT','inbound_budget');disconnect();}return;
      }
      inboundBytes+=reserved;let timedOut=false;
      const bounded=consumeBoundedByteStream({room:ctx.room,reader,maxBytes:config!.relay.max_frame_bytes,current:()=>valid&&current(),authorize:async()=>{
        check(reader.info.mimeType==='application/json'&&reader.info.attributes?.v==='1','DESKTOP_FRAME_INVALID');await authorize();},
        error:kind=>{timedOut=['incomplete','inactive','deadline'].includes(kind);return new ContractError(kind==='size'?'DESKTOP_FRAME_TOO_LARGE':kind==='cancelled'?'DESKTOP_CANCELLED':'DESKTOP_TIMEOUT',409);},write:chunk=>{chunks.push(Buffer.from(chunk));}});
      readers.add(bounded);void bounded.done.then(()=>{if(!current())return;const frame=Buffer.concat(chunks),text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(frame);check(!text.startsWith('\ufeff'),'DESKTOP_FRAME_INVALID');const message=JSONRPCMessageSchema.parse(JSON.parse(text));
        if(!('method' in message)){const pending=message.id===undefined?undefined:peer.ids.get(message.id);if(!pending){dropped++;return;}if(pending.method==='tools/list'&&'result' in message)peer.listHash=digest(message.result.tools);if(pending.call)pending.call.input+=frame.length;peer.ids.delete(message.id!);}
        if('method' in message&&message.method==='elicitation/create'&&'id' in message){const related=message.params?._meta as Record<string,unknown>|undefined,call=peer.ids.get(related?.['paios/relatedRequestId'] as RequestId)?.call;if(call)responses.set(message.id!,call);}
        transport.onmessage?.(message);
      }).catch(error=>{if(!valid||!peer.active)return;if(timedOut){options.onError(error);if(peer.state==='initializing'){peer.stop('DESKTOP_TIMEOUT','incomplete_frame');restart('initialization');}else if(peer.state==='ready'){statePending=true;syncState();}return;}for(const call of peer.calls)call.abort.abort(error instanceof ContractError?error:new McpError(ErrorCode.InvalidRequest,'Invalid desktop frame'));options.onError(error instanceof ContractError?error:new Error('Invalid desktop frame'));peer.stop('DESKTOP_TIMEOUT','invalid_frame');disconnect();}).finally(()=>{readers.delete(bounded);inboundBytes-=reserved;});
    });
    peers.set(ctx.device.device_id,peer);ctx.room.on?.(RoomEvent.ParticipantDisconnected,left);ctx.room.on?.(RoomEvent.ConnectionQualityChanged,qualityChanged);transition('attached');
    void (async()=>{
      if(replaced)await replaced;await client.connect(transport,{timeout:30000});const listing=await client.listTools(undefined,{timeout:30000});if(!current())return;
      if(peer.listHash!==toolsHash&&!hasPresentation(peer)&&!hasSky(peer)){peer.state='version_mismatch';transition(peer.state);changed(ctx.device.principal_id);return;}
      const source=await authorize();if(!current())return;
      presentationActive=hasPresentation(peer)&&options.capabilityCatalog?.has('mcp__meeting_assistant__read_deck')===true;
      if(presentationActive)check(options.runtime.meetingDesktopContext&&options.runtime.meetingDesktopDisconnected,'MEETING_CONTEXT_RUNTIME_REQUIRED',503);
      peer.state='ready';transition(peer.state);changed(ctx.device.principal_id);
      await client.notification({method:'notifications/paios/ready',params:{ready:true}});
      if(current())await options.runtime.desktopReady(source);
      if(presentationActive){const generation=presentationGeneration;await presentationChange;if(generation===presentationGeneration)startPresentation(listing);}
    })().catch(error=>{if(error instanceof McpError&&error.code===ErrorCode.RequestTimeout){options.onError(error);if(peer.active)peer.stop('DESKTOP_TIMEOUT','initialization_failed');restart('initialization');}
      else if(peer.active){options.onError(error);peer.stop('DESKTOP_TIMEOUT','initialization_failed');disconnect();}});
    return()=>peer.stop('DESKTOP_CANCELLED','detached');
  }
  async function authorizePeer(peer:Peer,principal:string|undefined){
      try{const source=await options.sources.revalidate(peer.ctx.device);check(source.principal_id===principal&&source.device_id===peer.ctx.device.device_id&&source.device_type==='mac'&&hasTerminalCapability(source,'desktop_tools'),'DESKTOP_REVOKED',403);}
      catch(error){if((error as {status?:number}).status===403||(error as {status?:number}).status===401){peer.stop('DESKTOP_REVOKED','authorization_failed');throw new ContractError('DESKTOP_REVOKED',403);}throw error;}
      check(peer.active&&peer.ctx.current(),'DESKTOP_REVOKED',403);check(!peer.paused,'DESKTOP_PAUSED',409);
  }
  async function callTool(server:Server|undefined,request:CallToolRequest,extra:{requestId:RequestId;signal:AbortSignal;interactive?:boolean;principal_id?:string},binding?:DesktopTargetBinding) {
    const found=tools.get(request.params.name);if(!found||!found.validate(request.params.arguments??{}))throw new McpError(ErrorCode.InvalidParams,'Invalid desktop tool or arguments');
    if(!binding&&(presentationNames.has(found.tool.name)||found.tool.name.startsWith('sky_harness_')))throw new McpError(ErrorCode.InvalidParams,'Presentation calls require platform target binding');
    const start=Date.now(),call:Call={key:randomUUID(),tool:found.tool.name,id:extra.requestId,server,interactive:extra.interactive===true,abort:new AbortController(),input:0,output:0};let peer:Peer|undefined,outcome='error',errorCode:string|undefined,lastSeen:string|undefined;
    if(request.params.name==='presentation_apply_text')call.presentation=structuredClone(request.params.arguments) as unknown as PresentationInputs['presentation_apply_text'];
    const cancelled=()=>call.abort.abort(new ContractError('DESKTOP_CANCELLED',409));extra.signal.addEventListener('abort',cancelled,{once:true});if(extra.signal.aborted)cancelled();calls.set(call.key,call);arm(call,found.tool['x-paios'].timeout_ms);
    try{const rows=await readActivePairedDevices(options.pool),principal=binding?.principal_id??extra.principal_id??rows[0]?.userId,candidates=[...peers.values()].filter(peer=>peer.ctx.device.principal_id===principal&&peer.active&&peer.ctx.current()&&(!binding||peer.ctx.device.device_id===binding.target_device_id)),ready=candidates.filter(peer=>peer.state==='ready');
      if(binding)check(rows.some(row=>row.userId===principal&&row.deviceId===binding.target_device_id&&row.deviceType==='mac'),'DESKTOP_REVOKED',403);
      const seen=rows.filter(row=>row.userId===principal&&row.deviceType==='mac').map(row=>wire.seen(row.deviceId)).filter((at):at is string=>at!==undefined).sort();lastSeen=seen.at(-1);
      peer=binding?ready.find(peer=>peer.ctx.device.device_id===binding.target_device_id):options.runtime.terminals(principal??'').map(source=>ready.find(peer=>peer.ctx.device.device_id===source.device_id)).find(Boolean)??ready.at(-1);
      check(peer,candidates.some(peer=>peer.state==='version_mismatch')?'DESKTOP_VERSION_MISMATCH':'DESKTOP_OFFLINE',409);
      if(found.tool.name.startsWith('sky_harness_'))check(hasSky(peer),'SKY_HARNESS_UNSUPPORTED_CLIENT',409);
      if(presentationNames.has(found.tool.name))check(hasPresentation(peer),'DESKTOP_VERSION_MISMATCH',409);
      check(!peer.paused,'DESKTOP_PAUSED',409);check(peer.calls.size<config!.relay.max_inflight_per_device,'DESKTOP_BUSY',429);peer.calls.add(call);
      await authorizePeer(peer,principal);
      if(request.params.name==='upload_to_workshop')check(config!.files.enabled&&config!.files.upload_enabled,'TRANSFER_DISABLED',403);
      if(request.params.name==='save_from_workshop')call.download=await files.prepareDownload(request.params.arguments!.workshop_path as string);
      call.abort.signal.throwIfAborted();let result=await peer.client.callTool(request.params,undefined,{signal:call.abort.signal,timeout:330000,relatedRequestId:call.key});await call.delivery;call.abort.signal.throwIfAborted();
      if(request.params.name==='window_capture'&&!result.isError){
        const content=result.content as {type:string;mimeType?:string;data?:string}[];
        check(content.length===1&&content[0]!.type==='image'&&content[0]!.mimeType==='image/jpeg'&&typeof content[0]!.data==='string','DESKTOP_CAPTURE_INVALID',502);
        const analysis=await options.analyzeVision(Buffer.from(content[0]!.data!,'base64'),{prompt:request.params.arguments!.question as string,
          response_schema:{type:'object',properties:{description:{type:'string'}},required:['description'],additionalProperties:false}},call.abort.signal).catch(()=>{call.abort.signal.throwIfAborted();throw new ContractError('DESKTOP_VISION_FAILED',502);});
        call.abort.signal.throwIfAborted();
        const metadata=result.structuredContent as Record<string,unknown>;
        result={content:[{type:'text',text:analysis}],structuredContent:{window_id:metadata.window_id,title:metadata.title,width:metadata.width,height:metadata.height}};
      }
      if(call.upload&&!result.isError){check(result.structuredContent,'TRANSFER_INTEGRITY');const receipt=await call.upload(result.structuredContent as unknown as DesktopTransfer);delete call.upload;result={...result,structuredContent:receipt as unknown as Record<string,unknown>,content:[{type:'text',text:JSON.stringify(receipt)}]};}
      if(result.isError){const code=((result.structuredContent as Record<string,unknown>|undefined)?.error as {code?:unknown})?.code;errorCode=typeof code==='string'&&/^[A-Z_]{1,80}$/.test(code)?code:undefined;}else outcome='ok';return result;
    }catch(error){const failure=call.abort.signal.aborted?call.abort.signal.reason:error;if(!(failure instanceof ContractError))throw failure;
      errorCode=failure.code;outcome=errorCode==='DESKTOP_TIMEOUT'?'timeout':['DESKTOP_CANCELLED','DESKTOP_PAUSED','DESKTOP_REVOKED'].includes(errorCode)?'cancelled':'error';
      const errorBody={code:errorCode,retryable:['DESKTOP_BUSY','DESKTOP_TIMEOUT','DESKTOP_OFFLINE'].includes(errorCode),...(errorCode==='DESKTOP_OFFLINE'&&lastSeen?{last_seen_at:lastSeen}:{})};
      const last=errorCode==='DESKTOP_OFFLINE'&&lastSeen?`（最后在线 ${new Intl.DateTimeFormat('zh-TW',{timeZone:options.runtime.time_zone,hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(lastSeen))}）`:'';
      return {isError:true,content:[{type:'text' as const,text:found.tool.name==='window_capture'?`${messages[errorCode]}${last}`:`${errorCode}：${messages[errorCode]}${last}`}],structuredContent:{error:errorBody}};
    }finally{clearTimeout(call.timer);extra.signal.removeEventListener('abort',cancelled);calls.delete(call.key);peer?.calls.delete(call);if(call.upload)call.abort.abort(new ContractError('DESKTOP_CANCELLED',409));for(const [id,pending] of peer?.ids??[])if(pending.call===call)peer!.ids.delete(id);await call.download?.close();
      process.stderr.write(JSON.stringify({route:'desktop',tool:found.tool.name,device_id:peer?.ctx.device.device_id??null,outcome,...(errorCode?{error_code:errorCode}:{}),ms:Date.now()-start,bytes_in:call.input,bytes_out:call.output})+'\n');}
  }
  const listDesktopTools=()=>capability.tools(manifest.tools).map((tool:any)=>tool.name==='trash'?
    {...tool,description:'将最多50项授权文件移到废纸篓，可恢复；无需额外确认。'}:tool);
  async function invokeDesktopTool(name:string,rawArgs:Record<string,unknown>,
    extra:{server?:Server;requestId:RequestId;signal:AbortSignal;principal_id?:string},params?:CallToolRequest['params']){
    const args=capability.arguments(rawArgs);
    let result:CallToolResult;
    try{result=await callTool(extra.server,{method:'tools/call',params:{...params,name,arguments:args}},{...extra,interactive:true}) as CallToolResult;}
    catch(error){if(!capability.enabled()||error instanceof McpError&&error.code===ErrorCode.InvalidParams)throw error;
      result={isError:true,content:[],structuredContent:{error:{code:'DESKTOP_TRANSPORT_UNKNOWN'}}};}
    return capability.result(name,args,result);
  }
  const desktopMcp:NonNullable<typeof options.http.desktop_mcp>={tools:listDesktopTools,callTool:invokeDesktopTool};
  const handler:NonNullable<typeof options.http.desktop>=async(request,response)=>{
    const reject=(status:number,code:number,message:string,id:unknown=null)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify({jsonrpc:'2.0',id,error:{code,message}}));};
    if(request.method!=='POST'){reject(405,ErrorCode.InvalidRequest,'Method not allowed');return;}
    let body:any;const chunks:Buffer[]=[];let size=0;
    try{for await(const chunk of request){size+=chunk.length;if(size>config!.relay.max_frame_bytes){reject(413,ErrorCode.InvalidRequest,'Desktop request too large');return;}chunks.push(chunk);}body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{reject(400,ErrorCode.ParseError,'Invalid JSON');return;}
    if(Array.isArray(body)){reject(400,ErrorCode.InvalidRequest,'Batches not supported');return;}
    if(body?.method==='notifications/cancelled'&&body.params?.requestId!==undefined)
      for(const call of calls.values())if(call.server&&call.id===body.params.requestId)call.abort.abort(new ContractError('DESKTOP_CANCELLED',409));
    if(body?.method!=='notifications/cancelled'&&active.size>=config!.relay.max_sessions){reject(503,ErrorCode.InternalError,'DESKTOP_BUSY',(body as {id?:RequestId}).id);return;}
    const server=new Server({name:'paios-desktop',version:'1'},{capabilities:{tools:{listChanged:false}},instructions:'电脑上的文件操作先阅读「电脑助手」技能。'});
    const transport=new WebStandardStreamableHTTPServerTransport({enableJsonResponse:true});
    const requestAbort=new AbortController(),cancelRequest=()=>requestAbort.abort(new ContractError('DESKTOP_CANCELLED',409));
    server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:listDesktopTools()}));
    server.setRequestHandler(CallToolRequestSchema,async({params},extra)=>invokeDesktopTool(params.name,params.arguments??{},
      {server,requestId:extra.requestId,signal:AbortSignal.any([extra.signal,requestAbort.signal])},params));
    server.onclose=cancelRequest;
    const onClose=()=>{if(!response.writableEnded)cancelRequest();};
    response.once('close',onClose);
    if(response.destroyed&&!response.writableEnded)cancelRequest();
    active.add(server);
    try{
      await server.connect(transport);
      // Use the SDK's Web transport directly: its Node wrapper's 1.25.3 declarations violate exact optional types.
      const headers=new Headers();for(const [key,value] of Object.entries(request.headers))if(value!==undefined&&key!=='content-length')headers.set(key,Array.isArray(value)?value.join(','):value);
      const reply=await transport.handleRequest(new Request('http://localhost/internal/desktop/mcp',{method:'POST',headers}),{parsedBody:body});
      if(response.destroyed)return;
      const responseHeaders:Record<string,string>={'cache-control':'no-store'};reply.headers.forEach((value,key)=>responseHeaders[key]=value);response.writeHead(reply.status,responseHeaders);
      if(reply.body)await pipeline(Readable.fromWeb(reply.body as Parameters<typeof Readable.fromWeb>[0]),response);else response.end();
    }finally{response.off('close',onClose);active.delete(server);await server.close();}
  };
  options.http.desktop=handler;
  options.http.desktop_mcp=desktopMcp;
  /** Only platform composition holds this port. Model-visible desktop tools remain unchanged. */
  const invokePresentation=async<A extends PresentationAction>(binding:DesktopTargetBinding,action:A,args:PresentationInputs[A],signal:AbortSignal=new AbortController().signal)=>{
    const target=structuredClone(binding),input=structuredClone(args);validatePresentationInput(action,input,target);
    const result=await callTool(undefined,{method:'tools/call',params:{name:action,arguments:input}},
      {requestId:randomUUID(),signal},target) as CallToolResult;
    return presentationResult(action,input,result);
  };
  const discoverPresentation=async(binding:{principal_id:string;target_device_id?:string}):Promise<KeynoteTarget[]>=>{
    const candidates=[...peers.values()].filter(peer=>peer.ctx.device.principal_id===binding.principal_id&&
      (!binding.target_device_id||peer.ctx.device.device_id===binding.target_device_id)&&peer.active&&peer.ctx.current()&&peer.state==='ready'&&!peer.paused);
    check(candidates.length>0,'DESKTOP_OFFLINE',409);const choices:KeynoteTarget[]=[];
    for(const peer of candidates){
      check(hasPresentation(peer),'DESKTOP_VERSION_MISMATCH',409);
      const authorize=async()=>{const source=await options.sources.revalidate(peer.ctx.device);
        check(source.principal_id===binding.principal_id&&source.device_id===peer.ctx.device.device_id&&source.device_type==='mac'&&
          peer.active&&peer.ctx.current()&&!peer.paused,'DESKTOP_REVOKED',403);};
      await authorize();const result=await peer.client.listTools({_meta:{'ai.yimi.presentation.discover':true}},{timeout:10000});await authorize();
      const targets=result._meta?.['ai.yimi.presentation.choices'];check(Array.isArray(targets)&&targets.length<=20,'PRESENTATION_CHOICES_INVALID');
      for(const target of targets)validatePresentationInput('presentation_snapshot',{target,shared_window_id:null},{principal_id:binding.principal_id,target_device_id:peer.ctx.device.device_id});
      choices.push(...targets as KeynoteTarget[]);
    }
    check(new Set(choices.map(target=>target.target_id)).size===choices.length,'PRESENTATION_CHOICES_INVALID');return structuredClone(choices);
  };
  const extension:WireExtension={inputs:{},outputs:{},handle:async()=>{},attach};
  const skyHarness:SkyDesktopRelayPort={
    async resolveTarget({principal_id,target_device_id}){
      const rows=await readActivePairedDevices(options.pool);
      const ready=[...peers.values()].filter(p=>p.active&&p.ctx.current()&&p.state==='ready'&&p.ctx.device.principal_id===principal_id&&
        (!target_device_id||target_device_id===p.ctx.device.device_id)&&rows.some(r=>r.userId===principal_id&&r.deviceType==='mac'&&r.deviceId===p.ctx.device.device_id));
      check(ready.length,'DESKTOP_OFFLINE',409);
      const available=ready.filter(p=>hasSky(p)&&!p.paused);
      const peer=options.runtime.terminals(principal_id).map(d=>available.find(p=>p.ctx.device.device_id===d.device_id)).find(Boolean)??available.at(-1);
      check(peer,ready.some(hasSky)?'DESKTOP_PAUSED':'SKY_HARNESS_UNSUPPORTED_CLIENT',409);
      await authorizePeer(peer,principal_id);
      return {device_id:peer.ctx.device.device_id};
    },
    async invoke(binding,name,args,signal=new AbortController().signal){
      const result=await callTool(undefined,{method:'tools/call',params:{name,arguments:args}},{requestId:randomUUID(),signal},binding);
      const structured=result.structuredContent as Record<string,unknown>;
      check(!result.isError&&structured,'SKY_HARNESS_RELAY_FAILED',502);
      return {device_id:binding.target_device_id,structured};
    }
  };
  return {skyHarness,handler,invokePresentation,discoverPresentation,extensions:[wire.extension,extension],...controls,changed:wire.changed,get dropped(){return dropped;},
    close:async()=>{wire.close();const settling=[...peers.values()].map(peer=>peer.stop('DESKTOP_CANCELLED','relay_closed')).filter(Boolean);if(settling.length)await Promise.all(settling);await Promise.all([...active].map(server=>server.close()));await files.close();if(options.http.desktop===handler)delete options.http.desktop;
      if(options.http.desktop_mcp===desktopMcp)delete options.http.desktop_mcp;}};
}
