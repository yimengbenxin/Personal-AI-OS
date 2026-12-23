import {randomUUID} from 'node:crypto';
import {check} from '../contracts.ts';
import type {PlatformOperationContext} from '../platform-operation.ts';
import {SKY_HARNESS_LAUNCH_SCHEMA, type SkyCallContextPort, type SkyDesktopRelayPort, type SkyRealtimeGrantPort,
  type SkyAuthorizedSendRecipient,type SkyHarnessLaunchContract,type SkyHarnessEvent,type SkyHarnessRefs,type SkyHarnessToolInput,type SkyHarnessToolOutput} from '../sky-harness-contract.ts';

type Session={
  principal_id:string;device_id:string;harness_session_id:string;conversation_session_id:string;origin_processed_event_id:string;
  call_id?:string;callContext?:SkyCallContextPort;status:string;last_seq:number;recent_events:SkyHarnessEvent[];refs:SkyHarnessRefs;writes:Promise<void>;
};
type Ports={desktopRelay:SkyDesktopRelayPort;grant:SkyRealtimeGrantPort;callContext?:SkyCallContextPort|((device:string)=>SkyCallContextPort|undefined)};
const refs=():SkyHarnessRefs=>({l5_event_refs:[],l5_audio_refs:[],l5_video_refs:[]});
const binding=(s:Session)=>({principal_id:s.principal_id,target_device_id:s.device_id});

export class SkyHarnessController {
  private readonly ports:Ports;
  private readonly active=new Map<string,Session>();
  private readonly history=new Map<string,Session[]>();
  constructor(ports:Ports){this.ports=ports;}

  async run(input:SkyHarnessToolInput,ctx:PlatformOperationContext):Promise<SkyHarnessToolOutput>{
    const {principal_id}=ctx;
    if(input.action==='status'){
      const sessions=[this.active.get(principal_id),...this.history.get(principal_id)??[]];
      const s=sessions.find(row=>row&&(!input.harness_session_id||row.harness_session_id===input.harness_session_id));
      check(s||!input.harness_session_id,'SKY_HARNESS_SESSION_NOT_FOUND',404);
      return structuredClone({active:!!s&&this.active.get(principal_id)===s,session:s?{device_id:s.device_id,
        harness_session_id:s.harness_session_id,status:s.status}:null,recent_events:s?.recent_events??[],...s?.refs??refs()});
    }
    const owner=await ctx.owner_action_context?.();
    check(owner?.granted===true,'OWNER_REQUEST_REQUIRED',403);
    if(input.action==='start')return this.startSession(input,ctx,owner.origin_processed_event_id);
    let authorized:SkyAuthorizedSendRecipient|undefined;
    if(input.action==='send'){
      authorized={channel:input.channel,recipient:input.recipient};
      if(!input.harness_session_id)return this.startSession({...input,action:'start',goal:input.instruction,
        target_app:input.target_app??'com.tencent.xinWeChat'},ctx,owner.origin_processed_event_id,authorized);
    }
    const {desktopRelay}=this.ports;
    const s=this.session(principal_id,input.harness_session_id!);
    check(s.status==='active','SKY_HARNESS_ALREADY_ACTIVE',409);
    if(input.action!=='stop'){
      await desktopRelay.invoke(binding(s),'sky_harness_steer',{harness_session_id:s.harness_session_id,
        instruction:input.instruction,...(authorized?{authorized_send_recipient:authorized}:{})});
      return {status:'steered',harness_session_id:s.harness_session_id};
    }
    const {action,...args}=input;
    s.status='stopping';
    await desktopRelay.invoke(binding(s),'sky_harness_stop',args).catch(()=>undefined);
    await s.writes;
    await this.finish(s,'stopped',input.summary);
    return {status:'stopped',harness_session_id:s.harness_session_id,...structuredClone(s.refs)};
  }

  private async startSession(input:Extract<SkyHarnessToolInput,{action:'start'}>,ctx:PlatformOperationContext,
    origin_processed_event_id:string,authorized?:SkyAuthorizedSendRecipient):Promise<SkyHarnessToolOutput>{
    const {principal_id}=ctx,{desktopRelay,grant}=this.ports;
    check(!this.active.has(principal_id),'SKY_HARNESS_ALREADY_ACTIVE',409);
    const {device_id}=await desktopRelay.resolveTarget({principal_id,...(input.device_id?{target_device_id:input.device_id}:{})});
    check(!this.active.has(principal_id),'SKY_HARNESS_ALREADY_ACTIVE',409);
    const port=this.ports.callContext,callContext=typeof port==='function'?port(device_id):port;
    const livekit_context=callContext?.snapshot(principal_id,device_id)??null;
    const harness_session_id=randomUUID(),conversation_session_id=ctx.session_id;
    const sync={harness_session_id,conversation_session_id,...(livekit_context?{call_id:livekit_context.call_id}:{})};
    const s:Session={...sync,principal_id,device_id,origin_processed_event_id,
      status:'starting',last_seq:-1,recent_events:[],refs:refs(),writes:Promise.resolve()};
    this.active.set(principal_id,s);
    try{
      const model_grant=await grant.mint();
      check(this.active.get(principal_id)===s,'DESKTOP_OFFLINE',409);
      if(s.call_id){
        s.callContext=callContext!;
        check(await s.callContext.yieldCallFloor(s.call_id,harness_session_id),'SKY_HARNESS_CALL_CHANGED',409);
      }
      const launch:SkyHarnessLaunchContract={schema:SKY_HARNESS_LAUNCH_SCHEMA,harness_session_id,conversation_session_id,
        principal_id,device_id,run_id:ctx.run_id,goal:input.goal,context_summary:input.context_summary??'',
        ...(authorized?{authorized_send_recipients:[authorized]}:{}),
        ...(input.target_app?{target_app:input.target_app}:{}),livekit_context,model_grant,
        l5_sync:{...sync,event_endpoint:'/v1/sky-harness/events',media_chunk_endpoint:'/v1/media/chunks'}};
      check(this.active.get(principal_id)===s,'DESKTOP_OFFLINE',409);
      await desktopRelay.invoke(binding(s),'sky_harness_start',launch);
      if(this.active.get(principal_id)===s)s.status='active';
      return {status:'started',harness_session_id};
    }catch(error){
      if(this.active.get(principal_id)===s){
        this.active.delete(principal_id);
        if(s.call_id)await s.callContext?.resumeCallFloor(s.call_id,harness_session_id);
      }
      throw error;
    }
  }

  private session(principal:string,id:string,device?:string){
    const s=this.active.get(principal);
    check(s&&s.harness_session_id===id,'SKY_HARNESS_SESSION_NOT_FOUND',404);
    check(device===undefined||s.device_id===device,'SKY_HARNESS_DEVICE_MISMATCH',403);
    return s;
  }

  authorizeMedia(principal:string,device:string,id:string):void {
    this.session(principal,id,device);
  }

  eventOrigin(principal:string,device:string,app:{kind?:unknown;harness_session_id?:unknown}){
    return [this.active.get(principal),...this.history.get(principal)??[]].find(s=>
      s?.device_id===device&&s.harness_session_id===app.harness_session_id)?.origin_processed_event_id;
  }

  prepareEvent(principal:string,device:string,event:SkyHarnessEvent){
    const s=this.session(principal,event.harness_session_id,device);
    check(event.seq>s.last_seq,'SKY_HARNESS_EVENT_INVALID');
    return {session_id:s.conversation_session_id,origin_processed_event_id:s.origin_processed_event_id,
      notify_main:['user_utterance','user_text','assistant_utterance','screen_checkpoint','session_ended'].includes(event.kind)};
  }

  // Serialize validation and publication together so concurrent uploads cannot both accept the same sequence.
  async recordEvent(principal:string,device:string,event:SkyHarnessEvent,
    archive:string|((meta:ReturnType<SkyHarnessController['prepareEvent']>)=>Promise<string>)){
    const s=this.session(principal,event.harness_session_id,device);
    const work=s.writes.then(async()=>{
      const meta=this.prepareEvent(principal,device,event);
      const raw_ref=typeof archive==='string'?archive:await archive(meta);
      s.last_seq=event.seq;s.recent_events.push(event);
      if(s.recent_events.length>20)s.recent_events.shift();
      s.refs.l5_event_refs.push(raw_ref);
      if(event.l5_video_ref)s.refs.l5_video_refs.push(event.l5_video_ref);
      if(event.l5_audio_ref)s.refs.l5_audio_refs.push(event.l5_audio_ref);
      if(event.kind==='session_ended')await this.finish(s,event.final_status??'completed',event.summary);
      return {raw_ref,notify_main:meta.notify_main};
    });
    s.writes=work.then(()=>{},()=>{});
    return work;
  }

  private async finish(s:Session,status:string,summary?:string){
    if(this.active.get(s.principal_id)!==s)return;
    this.active.delete(s.principal_id);s.status=status;
    this.history.set(s.principal_id,[s,...this.history.get(s.principal_id)??[]].slice(0,8));
    const port=s.callContext;delete s.callContext;
    if(s.call_id)await port?.resumeCallFloor(s.call_id,s.harness_session_id,summary);
  }

  async onDesktopDisconnected(principal:string,device:string,code:string){
    const s=this.active.get(principal);
    if(s?.device_id===device)await this.finish(s,code==='DESKTOP_PAUSED'?'paused':'disconnected');
  }

  async onCallClosed(callId:string,id:string){
    for(const s of this.active.values())if(s.call_id===callId&&s.harness_session_id===id){
      await this.finish(s,'cancelled');
      await this.ports.desktopRelay.invoke(binding(s),'sky_harness_stop',{harness_session_id:id,reason:'call_closed'}).catch(()=>undefined);
    }
  }
}
