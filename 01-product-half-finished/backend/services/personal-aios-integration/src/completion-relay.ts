import {setTimeout as delay} from 'node:timers/promises';
import {canonical,check,ContractError,digest,EVENT_SCHEMA,type ProcessedEvent,type RawEvent} from './contracts.ts';
import type {Admission,AdmissionEntry,NativeCompletion,RunAdmission} from './admission.ts';
import type {NativeClient} from './hermes-client.ts';
import type {RawArchive} from './memory/archive-entry.ts';
import type {UnifiedIngress} from './ingress.ts';
import type {StoragePort} from './memory/storage-entry.ts';
import type {OutputAuthority,OutputContext} from './output.ts';
import type {OutputTargetAuthority} from './routing.ts';
import type {RegisteredDevice,SourceDeviceAuthority} from './source-authority.ts';

type Snapshot=Awaited<ReturnType<RunAdmission['nativeCompletions']>>;
type Signal={entry:AdmissionEntry;child:string;work?:Promise<void>;afterTurn:boolean};
type Ports={admission:RunAdmission;native:NativeClient;storage:StoragePort;archive:RawArchive;
  ingress:UnifiedIngress;output:OutputAuthority;routes:OutputTargetAuthority;sourceAuthority:SourceDeviceAuthority;
  publish:<T>(namespace:string,key:string,value:T)=>Promise<T>;
  submit:(raw:RawEvent,source:RegisteredDevice,session:string,explicit:boolean)=>Promise<unknown>;
  admit:(d:ProcessedEvent,source:RegisteredDevice,session:string)=>Promise<unknown>;
  context:(d:ProcessedEvent,session:string,run:string)=>Promise<OutputContext>;
  watchers:(principal:string)=>Promise<{source:RegisteredDevice;cards?:{
    session:string;event?:(value:{processed_event:ProcessedEvent;admission:Admission})=>Promise<void>}}[]>};

/** Completion signals and maintenance share the same relay and durable admission authority. */
export class CompletionRelay {
  private sweepWork:Promise<Snapshot>|undefined;
  private readonly signals=new Map<string,Signal>();
  private readonly sessions=new Map<string,Promise<void>>();
  private readonly abort=new AbortController();
  private readonly offers=new WeakMap<object,{ids:Set<string>;tail:Promise<void>}>();
  private readonly ports:Ports;
  constructor(ports:Ports){this.ports=ports;}

  sweep():Promise<Snapshot> {
    return this.sweepWork??=this.reconcile().finally(()=>{this.sweepWork=undefined;});
  }
  private expired(entry:AdmissionEntry):boolean {
    return Date.now()-entry.record.created_at_ms>=this.ports.admission.replayWindowMs;
  }
  private retireSignals(event:NativeCompletion):void {
    for(const child of event.child_ids??[])
      this.signals.delete(digest([event.profile,event.session_id,event.origin_processed_event_id,child]));
  }
  signal(entry:AdmissionEntry,child:string):void {
    const key=digest([entry.native_binding.profile,entry.record.session_id,entry.d.processed_event_id,child]);
    if(this.expired(entry)){this.signals.delete(key);return;}
    let signal=this.signals.get(key);
    if(!signal){signal={entry,child,afterTurn:false};this.signals.set(key,signal);}
    if(signal.work)return;
    const current=signal;
    current.work=(async()=>{
      const deadline=Date.now()+10000;
      const readSignal=AbortSignal.any([this.abort.signal,AbortSignal.timeout(10000)]);
      while(!this.abort.signal.aborted){
        const snapshot=await this.ports.admission.nativeCompletions(readSignal,entry);
        const matches=snapshot.completions.filter(row=>!row.children||row.children.includes(child));
        if(matches.length&&matches.every(row=>row.observed)){this.signals.delete(key);return;}
        for(const match of matches.filter(row=>!row.observed)){
          const binding=match.entry.native_binding;
          if(await this.ports.native.completion(binding.requested_session_id,match.unit,this.ports.native.consumerScope(binding),readSignal)){
            current.afterTurn=false;
            await this.reconcile({completions:[match],missing:[]});
            return;
          }
        }
        const remaining=deadline-Date.now();
        // Hermes stores a completion only once the session is free: keep the signal across busy turns within the replay
        // window so every ended turn on that session re-checks right away instead of waiting for the 60 s maintenance sweep.
        if(remaining<=0){console.warn('NATIVE_COMPLETION_SIGNAL_TIMEOUT');if(this.expired(entry))this.signals.delete(key);return;}
        await delay(Math.min(250,remaining),undefined,{signal:this.abort.signal});
      }
    })().catch(error=>{
      if(this.abort.signal.aborted)return;
      if(error instanceof DOMException&&error.name==='TimeoutError')console.warn('NATIVE_COMPLETION_SIGNAL_TIMEOUT');
      else console.error('NATIVE_COMPLETION_SIGNAL_FAILED',error instanceof ContractError?error.code:'unavailable');
      if(this.expired(entry))this.signals.delete(key);
    }).finally(()=>{
      delete current.work;
      if(!this.abort.signal.aborted&&this.signals.get(key)===current){
        if(this.expired(entry))this.signals.delete(key);
        else if(current.afterTurn){current.afterTurn=false;this.signal(entry,child);}
      }
    });
  }
  resume(entry:AdmissionEntry):void {
    for(const [key,signal] of [...this.signals]){
      if(this.expired(signal.entry)){this.signals.delete(key);continue;}
      if(signal.entry.d.principal_id===entry.d.principal_id&&
        signal.entry.record.session_id===entry.record.session_id&&signal.entry.native_binding.profile===entry.native_binding.profile){
        if(signal.work)signal.afterTurn=true;
        else this.signal(signal.entry,signal.child);
      }
    }
  }
  async close():Promise<void> {
    this.abort.abort();
    await Promise.allSettled([...this.signals.values()].flatMap(signal=>signal.work?[signal.work]:[]));
    await this.sweepWork;
  }
  private async reconcile(snapshot?:Snapshot):Promise<Snapshot> {
    const {admission,native,storage,archive,ingress,publish}=this.ports;
    const pending:{entry:AdmissionEntry;event:NativeCompletion;key:string;observed?:AdmissionEntry;wake?:{d:ProcessedEvent;record?:Admission}}[]=[];
    snapshot??=await admission.nativeCompletions();
    for(const {entry,call} of snapshot.missing)if(['completed','failed','cancelled','expired'].includes(entry.record.state))try{
      const tree=(await admission.taskTargets(entry.d.principal_id,entry.record.run_id))[0];
      if(tree?.children.some(child=>child.status==='unknown'))continue;
      await publish('native-completion-unknown',call,{principal_id:entry.d.principal_id,call});
    }catch(error){console.error('NATIVE_COMPLETION_DELIVERY_FAILED',error instanceof ContractError?error.code:'unavailable');}
    for(const {entry,unit,children,observed} of snapshot.completions)try{
      const binding=entry.native_binding,key=digest([binding.profile,binding.requested_session_id,unit]);
      let event:NativeCompletion|undefined;
      try{event=JSON.parse(Buffer.from(await storage.read('native-completion-events',key)).toString()) as NativeCompletion;}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      if(!event){
        const row=await native.completion(binding.requested_session_id,unit,native.consumerScope(binding));
        if(!row){
          if(Date.now()>=entry.record.deadline_ms&&['completed','failed','cancelled','expired'].includes(entry.record.state)){
            const tree=(await admission.taskTargets(entry.d.principal_id,entry.record.run_id))[0];
            if(!tree?.children.some(child=>child.status==='unknown'))
              await publish('native-completion-missing',key,{principal_id:entry.d.principal_id,unit});
          }
          continue;
        }
        event=await publish('native-completion-events',key,{principal_id:entry.d.principal_id,session_id:entry.record.session_id,
          origin_processed_event_id:entry.d.processed_event_id,run_id:entry.record.run_id!,native_session_id:binding.requested_session_id,
          profile:binding.profile,unit,native_row_id:row.id,captured_at:new Date(row.timestamp*1000).toISOString(),
          ...(children?{child_ids:children}:{})});
      }
      check(event.principal_id===entry.d.principal_id&&event.run_id===entry.record.run_id&&event.unit===unit&&
        event.session_id===entry.record.session_id&&event.native_session_id===binding.requested_session_id&&event.profile===binding.profile,
        'COMPLETION_BINDING_REQUIRED',403);
      await admission.observeNativeCompletion(entry,event,key);
      let wake:{d:ProcessedEvent;record?:Admission}|undefined;
      if(!observed)try{
        const archived=await archive.locate(`l5:${digest({principal_id:event.principal_id,event_id:`native-completion:${key}`})}`,event.principal_id);
        const d=await ingress.replayApp(archived);
        const record=await admission.readOnly(event.principal_id,event.session_id,d.processed_event_id);
        wake={d,...(record?{record}:{})};
      }catch(error){if(!(error instanceof ContractError&&error.code==='RAW_REF_NOT_FOUND'))throw error;}
      pending.push({entry,event,key,...(observed?{observed}:{}),...(wake?{wake}:{})});
    }catch(error){console.error('NATIVE_COMPLETION_RECONCILE_FAILED',error instanceof ContractError?error.code:'unavailable');}
    const sessions=new Map<string,typeof pending>();
    for(const row of pending){
      const session=canonical([row.event.profile,row.event.native_session_id]);
      const group=sessions.get(session)??[];group.push(row);sessions.set(session,group);
    }
    await Promise.all([...sessions].map(async([session,group])=>{
      const work=(this.sessions.get(session)??Promise.resolve()).then(async()=>{try{
        let active=false;
        for(const outstanding of group.filter(row=>!row.observed&&row.wake)){
          const {event,key,wake}=outstanding;
          if(wake!.record&&(['completed','failed','cancelled','expired'].includes(wake!.record.state)||
            Date.now()>=wake!.record.deadline_ms)){
            await publish('native-completion-unknown',key,{principal_id:event.principal_id,unit:event.unit});
            this.retireSignals(event);
          }else if(!wake!.record){
            const source=await this.source(outstanding.entry);
            await this.ports.admit(wake!.d,source,event.session_id);active=true;
          }else active=true;
        }
        if(active)return;
        const next=group.find(row=>!row.observed&&!row.wake);
        if(!next)return;
        const {entry,event,key}=next;
        if(entry.record.cancel_requested_at_ms!==undefined){
          await publish('native-completion-unknown',key,{principal_id:event.principal_id,unit:event.unit});
          this.retireSignals(event);return;
        }
        const source=await this.source(entry);
        await this.ports.submit({schema_version:EVENT_SCHEMA,event_id:`native-completion:${key}`,captured_at:event.captured_at,
          device_id:source.device_id,device_type:source.device_type,source:{channel:source.channel},media_type:'app_event',
          mime:'application/json',representation:'uploaded_original',payload:Buffer.from(canonical({kind:'capability_result',
            origin_processed_event_id:event.origin_processed_event_id,native_completion:{key,unit:event.unit}}))},source,event.session_id,false);
      }catch(error){console.error('NATIVE_COMPLETION_DELIVERY_FAILED',error instanceof ContractError?error.code:'unavailable');}});
      this.sessions.set(session,work);
      try{await work;}finally{if(this.sessions.get(session)===work)this.sessions.delete(session);}
      for(const {event,observed} of group)if(observed)try{
        this.retireSignals(event);
        const {output,routes}=this.ports;
        check(observed.d.principal_id===event.principal_id&&observed.native_binding.requested_session_id===event.native_session_id,
          'COMPLETION_BINDING_REQUIRED',403);
        const record=await admission.readOnly(event.principal_id,observed.record.session_id,observed.d.processed_event_id);
        if(!record?.run_id)continue;
        const target=await routes.read(observed.d),watcher=(await this.ports.watchers(event.principal_id)).find(item=>
          item.source.device_id===target.device_id&&item.source.device_type===target.device_type&&item.cards?.event&&
          (observed.d.event_id.startsWith('native-completion:')||item.cards.session===record.session_id));
        const show=watcher?.cards?.event,id=observed.d.processed_event_id,run=record.run_id;
        if(!watcher||!show)continue;
        const offers=this.offers.get(watcher)??{ids:new Set<string>(),tail:Promise.resolve()};this.offers.set(watcher,offers);
        if(offers.ids.has(id))continue;offers.ids.add(id);
        // A terminal's offers run in order behind the sweep: they read evidence that may be in cold storage and wait for the device.
        offers.tail=offers.tail.then(async()=>{
          if(admission.outputReplayExpired(record,await admission.readTerminal(event.principal_id,record.session_id,id)))return;
          const ctx=await this.ports.context(observed.d,record.session_id,run);
          try{if(['rendered','played'].includes((await output.inspectFinalized(ctx)).result.delivery_status))return;}
          catch(error){if(!(error instanceof ContractError&&error.code==='SEALED_TEXT_NOT_AVAILABLE'))throw error;}
          await show({processed_event:observed.d,admission:record});
        }).catch(error=>{offers.ids.delete(id);
          if(!this.abort.signal.aborted)console.error('NATIVE_COMPLETION_DELIVERY_FAILED',error instanceof ContractError?error.code:'unavailable');});
      }catch(error){console.error('NATIVE_COMPLETION_DELIVERY_FAILED',error instanceof ContractError?error.code:'unavailable');}
    }));
    return snapshot;
  }
  private async source(entry:AdmissionEntry):Promise<RegisteredDevice> {
    const {sourceAuthority,routes}=this.ports;
    check(sourceAuthority.scheduled,'SCHEDULE_SOURCE_REQUIRED',503);
    return sourceAuthority.scheduled(entry.d.principal_id,(await routes.read(entry.d)).device_id);
  }
}
