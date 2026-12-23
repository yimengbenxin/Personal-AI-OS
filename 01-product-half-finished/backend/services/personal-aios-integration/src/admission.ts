import type {OwnerConfirmationMode} from './host-configuration.ts';
import {AsyncLocalStorage} from 'node:async_hooks';
import {ownerActionGrant, isBuildTask, canonical, ContractError, check, digest, id, principalAttribution, runScope, validateProcessed, type ProcessedEvent, type OwnerOriginResolver } from './contracts.ts';
import {nativeProfiles,type HarnessRunBinding,type HarnessTaskProfile} from './harness-port.ts';
import {nativeExecutionBinding,type NativeProfile} from './owner-authority.ts';
import type { StoragePort } from './memory/storage-entry.ts';
import {emitRuntimeEvent} from './self-events.ts';
import type {VoiceConfirmation} from './voiceprint/confirmation.ts';
import { decodeNativeRun, NATIVE_TERMINAL_STATUSES, NativeNotAcceptedError, type NativeClient, type NativeRun, type NativeRunEvent } from './hermes-client.ts';
import {AdmissionHooks,type PublicCall,type WorkerEvidence,type ChildRoot,type ChildRelation,type ChildArchiveOutcome} from './admission-hooks.ts';
import {statSync} from 'node:fs';
import {join} from 'node:path';
import {amendmentQueuedReceiptKey,amendmentRecord,amendmentWorkId,corruptAmendment,mainAmendmentReceipt,readAmendmentRecord,
  projectRunBinding,projectRunTerminal,projectRunCancelIntent,projectRunConversationRelease,runRecordKey,
  type RunBindingView as Binding,type RunTerminalView as Terminal,requestWorkId,runWorkId,workerWorkId,WorkRecords,type WorkRecord,type AmendmentIntentRecord as AmendmentIntent,
  type AmendmentReceiptRecord as AmendmentReceipt,type ChildStopIntentRecord as ChildStopIntent} from './work-record.ts';

export type AdmissionState = 'pending' | 'submitting' | 'accepted' | 'running' | 'reconcile_required' |
  'retryable' | 'completed' | 'cancelled' | 'expired' | 'failed';
export const NATIVE_STREAM_RECONNECT_MIN_MS = 1000;
export interface AdmissionPolicy {
  max_pending_events: number; max_pending_bytes: number; max_event_age_ms: number;
  native_retry?: {max_attempts: number; initial_backoff_ms: number; max_backoff_ms: number};
  poll_interval_ms: number; native_idempotency_retention_ms: number; policy_version: string;
}
export interface Admission {
  principal_id: string; session_id: string; processed_event_id: string; payload_sha256: string;
  attempt_count?: number; retry_reason?: string; next_attempt_at_ms?: number;
  arrival_seq: number; run_order?: number; state: AdmissionState; idempotency_key: string; run_id?: string;
  created_at_ms: number; deadline_ms: number; policy_version: string; cancel_requested_at_ms?: number; conversation_released?:true;
}
export interface AdmissionEntry {native_session_id?:string; native_binding:HarnessRunBinding; record: Admission; d: ProcessedEvent; skill: string; context?: string|undefined; bytes: number; voice_confirmation?: VoiceConfirmationFact|null|undefined}
// cancelled: durable admission terminal. cancel_requested: durable intent; native stop/reconciliation decides.
export interface CancelReceipt {status: 'cancelled' | 'cancel_requested' | 'already_terminal' | 'unknown'; run_id: string | null; state: AdmissionState}
export type {AmendmentReceipt};
interface BackgroundFence {fence_id:string;paused:boolean;initial_background_count:number}
interface DelegateQueueEntry {queue_id:string;owner:string;profile:NativeProfile;native_call:PublicCall&{tool_call_id:string};args:Record<string,unknown>;capacity:number;captured_at:string;offer_revision:number;acknowledged?:true;offered?:true}
interface DelegateSlot {call:string;native_call:PublicCall&{tool_call_id:string};count:number;owner:string;profile:NativeProfile;session:string;units?:string[];units_at_ns?:string}
interface DelegatePool {active:string[];released:string[];observed_at_ns?:string;slots:DelegateSlot[];queue:DelegateQueueEntry[]}
const delegatePoolKey=digest('native-delegate-pool');
const childEnded='这个子代理已经结束了；';
function delegateBlock(result:unknown):{status?:string;action?:string;queue_id?:string;reason_code?:string}|undefined {
  try {
    const outer=typeof result==='string'?JSON.parse(result):result;
    return typeof outer?.error==='string'?JSON.parse(outer.error):undefined;
  } catch(error){if(!(error instanceof SyntaxError))throw error;return undefined;}
}
export interface NativeCompletion {principal_id:string;session_id:string;origin_processed_event_id:string;run_id:string;
  native_session_id:string;profile:NativeProfile;unit:string;native_row_id:number;captured_at:string;child_ids?:string[]}
/** skill is the byte-stable run instruction; context is this turn's snapshot, sent with the user turn, never the system prompt. */
interface PendingInput {native_binding:HarnessRunBinding; d: ProcessedEvent; skill: string; context?: string; voice_confirmation?: VoiceConfirmationFact|null}
interface Attempt {at_ms: number; idempotency_key: string; prior_uncertain?: boolean}
interface Rejection {at_ms: number; code: 'gateway_draining' | 'rate_limit_exceeded'; retry_after_ms: number; next_at_ms: number}
interface LocalUnsent {at_ms: number; local_unsent_reason: 'deadline_exhausted' | 'retention_exhausted' | 'cancelled_before_send'}
interface Progress extends Attempt {count: number; first_at_ms: number; uncertain: boolean; rejection?: Rejection; unsent?: LocalUnsent}
const terminal = new Set(['completed', 'cancelled', 'expired', 'failed']);

/** A confirmation carries its original D evidence, never the uncertain native transcript. Restricted scopes omit location. */
type VoiceConfirmationFact = Pick<VoiceConfirmation,'confirmation_id'|'expires_at_ms'>;
export async function nativeRunInput(d: ProcessedEvent, storage: StoragePort, confirmation: VoiceConfirmationFact|null = null,scope=runScope(d)): Promise<{input: string}> {
  if(isBuildTask(d)) {
    const task=d.content.app_event as {kind?:unknown;input?:unknown;build_origin?:unknown};
    check(task?.kind==='build_task'&&typeof task.input==='string','BUILD_INPUT_REQUIRED');
    return {input:canonical({kind:'build_task',input:task.input,build_origin:task.build_origin})};
  }
  const app=d.content.app_event as {kind?:unknown;model_view?:unknown}|undefined;
  if(d.source.channel==='background_scheduled'&&app?.kind==='capability_result'&&typeof app.model_view==='string')
    return {input:canonical({kind:app.kind,model_view:app.model_view})};
  if (scope === 'owner') {
    if (principalAttribution(d) !== 'owner_confirmation') {
      const files = (d.content.attachments ?? []).map(file => {
        const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
        const power = file.size ? Math.min(Math.floor(Math.log(file.size) / Math.log(1024)), units.length - 1) : 0;
        const size = `${Number((file.size / 1024 ** power).toFixed(1))} ${units[power]}`;
        return `（用户在电脑上直接给你的文件：${file.name}，${file.kind}，${size}，路径 ${file.path}。这是他授权你处理的，可以直接用电脑工具处理。）`;
      });
      return {input: [canonical(d), ...files].join('\n')};
    }
    const app = d.content.app_event as {confirms_processed_event_id: string};
    const original = JSON.parse(new TextDecoder().decode(await storage.read('processed-events',
      digest({principal_id: d.principal_id, processed_event_id: app.confirms_processed_event_id})))) as ProcessedEvent;
    validateProcessed(original);
    check(original.principal_id === d.principal_id && original.processed_event_id === app.confirms_processed_event_id &&
      runScope(original) === 'owner_uncertain', 'VOICE_CONFIRMATION_SCOPE_DENIED', 403);
    return {input: canonical({...d, content: {...d.content, app_event: {...app, confirmed_request: original}}})};
  }
  const {location: _location, ...source} = d.source;
  return {input: canonical({...d, source, voice_confirmation: scope === 'owner_uncertain' ? confirmation : null})};
}
/** Native transcript ownership, frozen at admission, is also the execution queue key. */
const executionLane = (entry: AdmissionEntry): string => canonical([entry.native_binding.profile,entry.native_binding.requested_session_id]);
const backgroundWork=(d:ProcessedEvent):boolean=>['background_scheduled','background_place'].includes(d.source.channel)||
  ['desktop_queue_task','place_transition','proactive_care','errand_result','errand_delivery_failed','camera_result'].includes(String((d.content.app_event as {kind?:unknown}|undefined)?.kind));
const backgroundFenceKey=digest('admission-background-fence');
// Product authority for D acceptance. Hermes remains the sole executor and session scheduler.
export class RunAdmission {
  private readonly entries = new Map<string, AdmissionEntry>();
  private readonly sessions = new Map<string, string>();
  private readonly executing = new Map<string, Promise<void>>();
  private readonly reentries = new Set<string>();
  // Process-local control inputs for D with a durable cancel intent (cleared at terminal).
  private readonly explicitReplays = new Set<string>();
  private readonly stopsSent = new Set<string>();
  private ownerOrigin:OwnerOriginResolver|undefined;
  setOwnerOrigin(resolve:OwnerOriginResolver):void {this.ownerOrigin=resolve;}
  async invocation(entry:AdmissionEntry):Promise<'interactive'|'background'|'cron'> {
    let source:ProcessedEvent|undefined=entry.d;const seen=new Set<string>();
    while(source){
      check(!seen.has(source.processed_event_id),'EXECUTION_SOURCE_LINEAGE_CYCLE',409);
      seen.add(source.processed_event_id);
      const kind=(source.content.app_event as {kind?:string}|undefined)?.kind;
      if(kind==='scheduled_task')return 'cron';
      if(kind==='desktop_queue_task')return 'background';
      source=await this.ownerOrigin?.(source);
    }
    return 'interactive';
  }
  private voiceConfirmation:((d:ProcessedEvent)=>VoiceConfirmationFact|null)|undefined;
  setVoiceConfirmation(resolve:(d:ProcessedEvent)=>VoiceConfirmationFact|null):void {this.voiceConfirmation=resolve;}
  private workRecords:(()=>Promise<WorkRecords|undefined>)|undefined;
  private readOnlyWork:{stamp:string;work:WorkRecords;close:()=>void}|undefined;
  private readOnlyClosed=false;
  setWorkRecords(work:()=>Promise<WorkRecords|undefined>):void {
    this.readOnlyWork?.close();this.readOnlyWork=undefined;this.workRecords=work;
  }
  private arrival = 0;
  private closed = false;
  private nativeReady = true;
  private nativeGate:Promise<void> = Promise.resolve();
  private releaseNative:()=>void = ()=>{};
  /** The listening assembly supplies Hermes readiness on its existing maintenance lifecycle. */
  setNativeReady(ready:boolean):void {
    if(this.nativeReady===ready)return;
    this.nativeReady=ready;
    if(ready){this.releaseNative();if(this.initialized)this.resumePaidWork();}
    else this.nativeGate=new Promise<void>(resolve=>{this.releaseNative=resolve;});
  }
  private closing: Promise<void> | undefined;
  private readonly owned = new Set<Promise<unknown>>();
  private readonly createAbort = new AbortController();
  private readonly pollWakeups = new Set<() => void>();
  private readonly eventStreams=new Map<string,{run_id:string;abort:AbortController;work:Promise<void>}>();
  private readonly eventPublications=new Map<string,Promise<void>>();
  async drainEvents(run:string):Promise<void> {
    await Promise.all([...this.eventStreams.values()].filter(stream=>stream.run_id===run).map(stream=>stream.work));
    await this.eventPublications.get(run);
  }
  pendingEvents(run:string):Promise<void> {return this.eventPublications.get(run)??Promise.resolve();}
  private readonly eventPublication=new AsyncLocalStorage<{active:boolean}>();
  private eventOwner:((entry:AdmissionEntry,event:NativeRunEvent)=>void|Promise<void>)|undefined;
  private eventError:((error:unknown)=>void)|undefined;
  setEventOwner(owner:(entry:AdmissionEntry,event:NativeRunEvent)=>void|Promise<void>,onError:(error:unknown)=>void):void {
    this.eventOwner=owner;this.eventError=onError;
  }
  private emitEvent(entry:AdmissionEntry,event:NativeRunEvent):void {
    const run=entry.record.run_id!,snapshot=structuredClone(entry),fact=structuredClone(event);
    // Preserve observer order without making presentation a dependency of native progress or terminal delivery.
    const work=(this.eventPublications.get(run)??Promise.resolve()).then(()=>{
      const lease={active:true};
      return this.eventPublication.run(lease,async()=>{
        try {await this.eventOwner?.(snapshot,fact);}
        finally {lease.active=false;}
      });
    }).catch(error=>this.eventError?.(error));
    this.eventPublications.set(run,work);this.owned.add(work);
    void work.then(()=>{this.owned.delete(work);if(this.eventPublications.get(run)===work)this.eventPublications.delete(run);});
  }
  private ready: Promise<void> | undefined;
  private initialized=false;
  private runOwner: ((entry: AdmissionEntry) => Promise<void>) | undefined;
  private catalogGrants:(d:ProcessedEvent)=>string[]=()=>[];
  setCatalogGrants(provider:(d:ProcessedEvent)=>string[]):void{this.catalogGrants=provider;}
  setRunOwner(owner: (entry: AdmissionEntry) => Promise<void>): void {this.runOwner=owner;}
  private workerOwner:((entry:AdmissionEntry,workers:WorkerEvidence[],endRefs?:string[])=>Promise<void>)|undefined;
  setWorkerOwner(owner:(entry:AdmissionEntry,workers:WorkerEvidence[],endRefs?:string[])=>Promise<void>):void {this.workerOwner=owner;}
  async syncWorkers(entry:AdmissionEntry,endRefs?:string[]):Promise<void> {
    const owner=this.key(entry.d.principal_id,entry.record.session_id,entry.d.processed_event_id),hooks=this.hooksForBinding(entry.native_binding);
    await hooks.bindChildRoot(owner,this.childRoot(entry));
    if(entry.record.run_id)await hooks.rootRun(owner,entry.record.run_id);
    if(terminal.has(entry.record.state))await hooks.rootEnded(owner,entry.record.state);
    if(!this.workerOwner)return;
    const workers=await hooks.workers(owner);
    await this.workerOwner(entry,workers,endRefs);
  }
  /** `undelivered`: the reply stayed undeliverable until the replay window ended; the owner is told once, then the obligation is dropped. */
  private terminalOwner: ((entry: AdmissionEntry, native: NativeRun | undefined, undelivered: boolean, deliveryGate:Promise<void>) => Promise<{delivered:Promise<void>}>) | undefined;
  private terminalRetryReady: ((entry:AdmissionEntry,error:unknown)=>Promise<void>|undefined) | undefined;
  private readonly deliveringWork=new Map<string,AdmissionEntry>();
  private readonly terminalDeliveries=new Map<string,Promise<void>>();
  private readonly terminalSeals=new Map<string,Promise<void>>();
  setTerminalOwner(owner: (entry: AdmissionEntry, native: NativeRun | undefined, undelivered: boolean, deliveryGate:Promise<void>) => Promise<{delivered:Promise<void>}>,
    retryReady?: (entry:AdmissionEntry,error:unknown)=>Promise<void>|undefined): void {
    this.terminalOwner=owner;this.terminalRetryReady=retryReady;
  }
  private stateOwner: ((entry:AdmissionEntry,native?:NativeRun)=>Promise<void>)|undefined;
  private workOwner:((principal:string)=>void)|undefined;
  private paidAdmission:((entry:AdmissionEntry)=>boolean)|undefined;
  setPaidAdmission(owner:(entry:AdmissionEntry)=>boolean):void {this.paidAdmission=owner;}
  resumePaidWork():void {
    for(const session of new Set([...this.entries.values()].map(entry=>entry.record.session_id)))this.pump(session);
  }
  setWorkOwner(owner:(principal:string)=>void):void {this.workOwner=owner;}
  setStateOwner(owner:(entry:AdmissionEntry,native?:NativeRun)=>Promise<void>):void {this.stateOwner=owner;}
  private emitState(entry:AdmissionEntry,native?:NativeRun):Promise<void> {
    // Existing owned/drain boundary joins publication; native progress never awaits transport.
    const snapshot=structuredClone(entry),observation=native?structuredClone(native):undefined;
    const work=Promise.resolve().then(()=>{this.workOwner?.(entry.d.principal_id);return this.stateOwner?.(snapshot,observation);}).catch(error=>this.eventError?.(error));
    this.owned.add(work);void work.then(()=>this.owned.delete(work));
    return work;
  }
  /** Read projection of this admission owner; detached runs retain their original call identity. */
  work(principal:string,includeDelivery=false):{processed_event_id:string;session_id:string;call_id?:string;turn?:number;background:boolean}[] {
    const active=[...this.entries.values()].flatMap(entry=>(includeDelivery||!terminal.has(entry.record.state))?this.workItem(principal,entry)??[]:[]);
    return includeDelivery?active.concat([...this.deliveringWork.values()].flatMap(entry=>this.workItem(principal,entry)??[])):active;
  }
  private workItem(principal:string,{d,record}:AdmissionEntry){
    if(d.principal_id!==principal||runScope(d,this.ownerConfirmation)!=='owner')return;
    const app=d.content.app_event as {kind?:string;call_id?:string;turn?:number;voice_session_id?:string;voice_turn?:number}|undefined;
    const wake=(d.content.wake_request??app) as {voice_session_id?:string;voice_turn?:number}|undefined;
    const voice=wake?.voice_session_id,call_id=app?.kind==='voice_turn'?app.call_id:voice?(voice.startsWith('manual-')?voice.slice(7):`ambient-${voice}`):undefined;
    const turn=app?.kind==='voice_turn'?app.turn:wake?.voice_turn;
    return {processed_event_id:d.processed_event_id,session_id:record.session_id,...(call_id?{call_id,...(turn===undefined?{}:{turn})}:{}),background:record.conversation_released===true};
  }
  private mutation: Promise<unknown> = Promise.resolve();
  private readonly storage: StoragePort;
  private readonly native: NativeClient;
  private readonly policy: AdmissionPolicy;
  private readonly hooks=new Map<string,AdmissionHooks>();
  private hooksForHome(home:string):AdmissionHooks {
    let hooks=this.hooks.get(home);
    if(!hooks){hooks=new AdmissionHooks(this.storage,home,()=>this.resolveWork());this.hooks.set(home,hooks);}
    return hooks;
  }
  private hooksForBinding(binding:HarnessRunBinding):AdmissionHooks {
    return this.hooksForHome(binding.profile_home??'default');
  }
  private hooksForProfile(profile:NativeProfile):AdmissionHooks {
    return this.hooksForHome(this.native.profileHome?.(profile)??'default');
  }
  private async bindingForOwner(key:string):Promise<HarnessRunBinding|undefined> {
    const active=this.entries.get(key);
    if(active)return structuredClone(active.native_binding);
    return ((await this.read<PendingInput>('admission-inputs',key))??await this.readRunBinding(key))?.native_binding;
  }
  private async hooksForOwner(owner:string):Promise<AdmissionHooks> {
    const binding=await this.bindingForOwner(owner);
    check(binding,'CAPABILITY_RUN_BINDING_REQUIRED',403);
    return this.hooksForBinding(binding);
  }
  private childRoot(entry:AdmissionEntry):ChildRoot {
    return {principal_id:entry.d.principal_id,root_raw_ref:entry.d.raw_ref,root_session_id:entry.record.session_id,
      root_native_session_id:entry.native_binding.requested_session_id,processed_event_id:entry.d.processed_event_id,
      native_profile:entry.native_binding.profile};
  }
  private relationHooks():AdmissionHooks[] {
    if(this.native.profileHomes)return this.native.profileHomes().map(home=>this.hooksForHome(home));
    return this.native.profileHome?.('default')?nativeProfiles.map(profile=>this.hooksForProfile(profile)):[this.hooksForHome('default')];
  }
  async pendingChildren():Promise<ChildRelation[]> {
    return (await Promise.all(this.relationHooks().map(hooks=>hooks.pendingChildren()))).flat();
  }
  async childRelation(principal:string,rootRef:string,childId:string,session:string):Promise<ChildRelation|undefined> {
    return (await Promise.all(this.relationHooks().map(hooks=>hooks.childRelation(principal,rootRef,childId,session)))).find(Boolean);
  }
  async childRelations(principal:string,rawRefs:readonly string[]):Promise<ChildRelation[]> {
    return (await Promise.all(this.relationHooks().map(hooks=>hooks.childRelations(principal,rawRefs)))).flat();
  }
  async recordChildArchive(relation:ChildRelation,outcome:ChildArchiveOutcome):Promise<void> {
    return (await this.hooksForOwner(relation.owner)).recordChildArchive(relation,outcome);
  }
  nativeConsumerScope(entry:AdmissionEntry) {return this.native.consumerScope(entry.native_binding);}
  assertNativeBinding(entry:AdmissionEntry,native:NativeRun):void {
    const scope=this.nativeConsumerScope(entry);
    decodeNativeRun(native,scope.profile_home,entry.record.run_id,scope.conversation_session_id);
    if(native.session_id){
      entry.native_session_id=native.session_id;
      const active=this.entries.get(this.key(entry.record.principal_id,entry.record.session_id,entry.record.processed_event_id));
      if(active)active.native_session_id=native.session_id;
    }
  }
  matchesNativeSession(entry:AdmissionEntry,session:string):boolean {
    return session===entry.native_binding.requested_session_id||session===entry.native_session_id;
  }
  private async freezeBinding(d:ProcessedEvent,session:string,key:string,skill:string):Promise<HarnessRunBinding> {
    const app=d.content.app_event as {kind?:string;origin_processed_event_id?:string;native_completion?:{key:string;unit:string};delegate_ready?:{queue_id:string;offer_revision:number;args:Record<string,unknown>}}|undefined;
    if(d.source.channel==='background_scheduled'&&app?.kind==='capability_result'&&app.delegate_ready){
      const item=(await this.delegatePool()).queue.find(row=>row.queue_id===app.delegate_ready!.queue_id&&row.offered&&row.offer_revision===app.delegate_ready!.offer_revision);
      const original=item&&await this.hookEntry(item.owner);
      check(item&&original&&original.d.principal_id===d.principal_id&&original.record.session_id===session&&
        original.d.processed_event_id===app.origin_processed_event_id&&d.event_id===`delegate-ready:${item.queue_id}:${item.offer_revision}`&&
        canonical(item.args)===canonical(app.delegate_ready.args),'DELEGATE_QUEUE_BINDING_REQUIRED',403);
      return original.native_binding;
    }
    if(d.source.channel==='background_scheduled'&&app?.kind==='capability_result'&&app.native_completion){
      const event=await this.read<NativeCompletion>('native-completion-events',app.native_completion.key);
      check(event&&event.principal_id===d.principal_id&&event.session_id===session&&event.unit===app.native_completion.unit&&
        event.origin_processed_event_id===app.origin_processed_event_id&&d.event_id===`native-completion:${app.native_completion.key}`&&
        app.native_completion.key===digest([event.profile,event.native_session_id,event.unit]),'COMPLETION_BINDING_REQUIRED',403);
      const original=await this.readRunBinding(this.key(event.principal_id,event.session_id,event.origin_processed_event_id));
      check(original?.run_id===event.run_id&&original.native_binding.profile===event.profile&&
        original.native_binding.requested_session_id===event.native_session_id,'COMPLETION_BINDING_REQUIRED',403);
      return original.native_binding;
    }
    const binding=nativeExecutionBinding(d,session,key,skill,[...await ownerActionGrant(d,this.ownerOrigin,undefined,this.ownerConfirmation),...this.catalogGrants(d)],this.ownerConfirmation);
    const task_profile:HarnessTaskProfile=binding.scope==='build'?'coding':'default';
    if(this.native.resolveHarnessTarget){
      const target=this.native.resolveHarnessTarget(task_profile,binding.profile);
      return {...binding,task_profile,harness_id:target.harness_id,...(target.profile_home?{profile_home:target.profile_home}:{})};
    }
    const profile_home=this.native.profileHome?.(binding.profile);
    return {...binding,...(profile_home?{profile_home}:{})};
  }
  findNativeBinding(principal:string,session:string,dId:string):HarnessRunBinding|undefined {
    const binding=this.entries.get(this.key(principal,session,dId))?.native_binding;
    return binding?structuredClone(binding):undefined;
  }
  getNativeBinding(principal:string,session:string,dId:string):Promise<HarnessRunBinding|undefined> {
    return this.own(()=>this.bindingForOwner(this.key(principal,session,dId)));
  }
  async hookEntry(key:string,prefetched?:{row:WorkRecord|undefined}):Promise<AdmissionEntry|undefined>{
    const active=this.entries.get(key);if(active)return structuredClone(active);
    const work=await this.resolveWork(),slot=prefetched??{row:work?.getByWorkId(runWorkId(key))};
    const record=await this.loadRecord(key,slot);if(!record)return undefined;
    const retained=await this.loadEntry(key,record);if(retained)return retained;
    // A delegated child can outlive its parent's delivered reply (L09): the run binding and the D stay durable after the input is released.
    const binding=await this.readRunBinding(key,work,slot),
      d=await this.read<ProcessedEvent>('processed-events',digest({principal_id:record.principal_id,processed_event_id:record.processed_event_id}));
    return binding&&d&&{native_binding:binding.native_binding,record,d,skill:binding.native_binding.instructions,bytes:0};
  }
  async observeHook(body:unknown,profile:NativeProfile='default'):Promise<Admission|undefined>{
    await this.initialize();const key=await this.hooksForProfile(profile).event(body);
    const entry=key?await this.hookEntry(key):undefined;if(entry)await this.syncWorkers(entry);
    return key?structuredClone(this.entries.get(key)?.record??entry?.record??await this.loadRecord(key)):undefined;
  }
  // The TS registry consumes the admitted call in process. No external hook can supply this binding.
  readonly harnessCall=new AsyncLocalStorage<{entry:AdmissionEntry;call:PublicCall&{tool_call_id:string;api_request_id:string|null}}>();
  async hookContext(call:PublicCall,profile:NativeProfile='default',execution=false):Promise<{entry:AdmissionEntry;is_child:boolean;child_id:string|null;lineage:string[]}> {
    const bound=this.harnessCall.getStore();
    if(bound&&bound.entry.native_binding.profile===profile&&bound.call.session_id===call.session_id&&
      bound.call.task_id===call.task_id&&bound.call.turn_id===call.turn_id)
      return {entry:bound.entry,is_child:false,child_id:null,lineage:[]};
    await this.initialize();const lineage=await this.hooksForProfile(profile).lineage(call,execution);
    const entry=await this.hookEntry(lineage.owner);
    check(entry&&entry.native_binding.profile===profile,'CAPABILITY_RUN_BINDING_REQUIRED',403);
    if(!lineage.is_child){
      entry.native_session_id=call.session_id;const active=this.entries.get(lineage.owner);
      if(active)active.native_session_id=call.session_id;
    }
    return {entry,is_child:lineage.is_child,child_id:lineage.child_id,lineage:lineage.lineage};
  }
  /** Returns the stopped child's run (for its confirmation cards), or Yimi's next step when the child has already ended. */
  async recordNativeStop(call:PublicCall,args:Record<string,unknown>,profile:NativeProfile='default'):Promise<{processed_event_id:string;ended?:string}> {
    const {entry,is_child}=await this.hookContext(call,profile);
    check(args.action==='stop'&&typeof args.subagent_id==='string'&&args.subagent_id.trim().length>0,
      'CAPABILITY_STOP_TARGET_REQUIRED',403);
    const app=entry.d.content.app_event as {kind?:string;origin_processed_event_id?:string;tree_stop?:{stop_id?:string}}|undefined;
    const stop=app?.tree_stop;
    if(stop){
      check(typeof stop.stop_id==='string','CAPABILITY_STOP_TARGET_REQUIRED',403);
      const work=await this.resolveWork();
      const recorded=work?.findChildStopIntent(stop.stop_id);
      const intent=recorded??await this.read<ChildStopIntent>('run-child-stop-intents',stop.stop_id);
      check(app?.kind==='capability_result'&&entry.d.source.channel==='background_scheduled'&&intent&&
        app.origin_processed_event_id===intent.processed_event_id&&intent.principal_id===entry.d.principal_id&&
        intent.profile===profile&&intent.child_id===args.subagent_id.trim()&&
        intent.native_session_id===entry.native_binding.requested_session_id,'CAPABILITY_STOP_TARGET_REQUIRED',403);
      if(!recorded&&work&&!work.readOnly)this.saveChildStop(work,intent);
      await this.hooksForBinding(entry.native_binding).recordStop(call,intent.child_id,this.key(intent.principal_id,intent.session_id,intent.processed_event_id));
      const target=await this.hookEntry(this.key(intent.principal_id,intent.session_id,intent.processed_event_id));
      if(target)await this.syncWorkers(target);
      return {processed_event_id:intent.processed_event_id};
    }
    const childId=args.subagent_id.trim(),hooks=this.hooksForBinding(entry.native_binding),own=is_child?undefined:await this.sessionChild(entry,childId);
    if(own&&await hooks.childStopState(own.owner,childId)==='terminal')return {processed_event_id:own.target.d.processed_event_id,ended:childEnded+'不用再停。'};
    await hooks.recordStop(call,childId,own?.owner);await this.syncWorkers(own?.target??entry);
    return {processed_event_id:(own?.target??entry).d.processed_event_id};
  }
  /** The main agent owns every child its native session spawned, from any later turn (owner 11-08). */
  private async sessionChild(caller:AdmissionEntry,childId:string) {
    const owner=await this.hooksForBinding(caller.native_binding).childOwner(childId),target=owner?await this.hookEntry(owner):undefined;
    return owner&&target&&target.d.principal_id===caller.d.principal_id&&
      target.native_binding.requested_session_id===caller.native_binding.requested_session_id?{owner,target}:undefined;
  }
  async recordNativeSpawn(call:PublicCall&{tool_call_id:string},count:number,binding?:HarnessRunBinding):Promise<void> {
    await (binding?this.hooksForBinding(binding):this.hooksForProfile('default')).recordSpawn(call,count);
  }
  private async delegatePool():Promise<DelegatePool> {
    return await this.read<DelegatePool>('delegate-pool',delegatePoolKey)??{active:[],released:[],slots:[],queue:[]};
  }
  private async saveDelegatePool(pool:DelegatePool):Promise<void> {
    await this.storage.replace!('delegate-pool',delegatePoolKey,Buffer.from(canonical(pool)));
  }
  private async reconcileUnobservedSlot(slot:DelegateSlot):Promise<'keep'|'release'> {
    const ownerEntry=await this.hookEntry(slot.owner);
    const binding=ownerEntry?.native_binding??await this.bindingForOwner(slot.owner);
    if(!binding)return 'release';
    const hooks=this.hooksForBinding(binding),outcome=await hooks.spawnOutcome(slot.native_call);
    if(outcome?.units?.length){slot.units=outcome.units;slot.units_at_ns=String(process.hrtime.bigint());return 'keep';}
    if(outcome)return 'release';
    const record=ownerEntry?.record??await this.loadRecord(slot.owner);
    if(!record||terminal.has(record.state)||record.cancel_requested_at_ms!==undefined)return 'release';
    try {await hooks.recordSpawn(slot.native_call,slot.count,false);}
    catch(error){if(error instanceof ContractError&&[403,409].includes(error.status))return 'release';throw error;}
    return 'keep';
  }
  async admitNativeDelegate(entry:AdmissionEntry,call:PublicCall&{tool_call_id:string;args:Record<string,unknown>;delegate_pool?:{capacity:number;active:string[];observed_at_ns:string}},count:number,profile:NativeProfile) {
    check(call.delegate_pool,'DELEGATE_POOL_REQUIRED',503);
    return this.serialized(async()=>{
      const pool=await this.delegatePool(),before=canonical(pool),owner=this.key(entry.d.principal_id,entry.record.session_id,entry.d.processed_event_id);
      const callId=digest([profile,call.turn_id,call.task_id,call.tool_call_id]);
      const ready=(entry.d.content.app_event as {delegate_ready?:{queue_id:string;offer_revision:number}}|undefined)?.delegate_ready;
      const held=ready?pool.queue.find(item=>item.queue_id===ready.queue_id):pool.queue.find(item=>item.queue_id===callId);
      const snapshot=call.delegate_pool!;
      // The plugin and platform share the host monotonic clock; a future saved tick predates a reboot.
      if(!pool.observed_at_ns||BigInt(pool.observed_at_ns)>process.hrtime.bigint()||BigInt(snapshot.observed_at_ns)>BigInt(pool.observed_at_ns)){
        pool.observed_at_ns=snapshot.observed_at_ns;
        pool.active=snapshot.active.filter(unit=>!pool.released.includes(unit));
        pool.released=pool.released.filter(unit=>snapshot.active.includes(unit));
      }
      // Hermes is the authority on a running delegation: a unit absent from a snapshot taken after its spawn was observed has ended,
      // even when its completion event never reaches the platform. A spawn observed on an earlier boot predates every current snapshot.
      const keptSlots:DelegateSlot[]=[];
      for(const slot of pool.slots){
        if(!slot.units){if(await this.reconcileUnobservedSlot(slot)==='keep')keptSlots.push(slot);continue;}
        if(pool.active.includes(slot.units[0]!)||slot.units_at_ns!==undefined&&
          BigInt(slot.units_at_ns)>=BigInt(pool.observed_at_ns!)&&BigInt(slot.units_at_ns)<=process.hrtime.bigint())keptSlots.push(slot);
      }
      pool.slots=keptSlots;
      if(ready){
        const claim=await this.read('delegate-queue-claims',digest([ready.queue_id,ready.offer_revision]));
        if(claim){if(canonical(pool)!==before)await this.saveDelegatePool(pool);return {action:'block' as const,message:'排队任务已接续，不重复派出。'};}
        check(held?.offered&&held.offer_revision===ready.offer_revision&&held.profile===profile&&canonical(held.args)===canonical(call.args),'DELEGATE_QUEUE_BINDING_REQUIRED',403);
        const original=await this.hookEntry(held.owner);
        check(original&&original.d.principal_id===entry.d.principal_id&&original.record.session_id===entry.record.session_id,
          'DELEGATE_QUEUE_BINDING_REQUIRED',403);
        if(original.record.cancel_requested_at_ms!==undefined){if(canonical(pool)!==before)await this.saveDelegatePool(pool);return {action:'block' as const,message:'原任务正在停止，不再派出排队任务。'};}
      }else if(held){
        if(canonical(pool)!==before)await this.saveDelegatePool(pool);
        return {action:'queue' as const,queue_id:held.queue_id,position:pool.queue.indexOf(held)+1};
      }
      const active=new Set([...pool.active,...pool.slots.map(slot=>slot.units?.[0]??slot.call)]);
      const offered=pool.queue.filter(item=>item.offered&&item!==held).length;
      // Only requests their model knows are queued hold newcomers back; an unacknowledged one may never be acknowledged.
      if(active.size+offered>=call.delegate_pool!.capacity||!ready&&pool.queue.some(item=>item.acknowledged)){
        if(held){delete held.offered;held.capacity=call.delegate_pool!.capacity;await this.saveDelegatePool(pool);return {action:'queue' as const,queue_id:held.queue_id,position:pool.queue.indexOf(held)+1};}
        const {session_id,turn_id,task_id,tool_call_id}=call;
        const item:DelegateQueueEntry={queue_id:callId,owner,profile,native_call:{session_id,turn_id,task_id,tool_call_id},args:structuredClone(call.args),capacity:call.delegate_pool!.capacity,
          captured_at:new Date().toISOString(),offer_revision:0};
        pool.queue.push(item);await this.saveDelegatePool(pool);
        return {action:'queue' as const,queue_id:item.queue_id,position:pool.queue.length};
      }
      if(pool.slots.some(slot=>slot.call===callId)){if(canonical(pool)!==before)await this.saveDelegatePool(pool);return {action:'block' as const,message:'该委派已登记，不能重复派出。'};}
      await this.hooksForBinding(entry.native_binding).recordSpawn(call,count);
      if(ready){
        await this.publish('delegate-queue-claims',digest([ready.queue_id,ready.offer_revision]),{call:callId});
        pool.queue=pool.queue.filter(item=>item.queue_id!==ready.queue_id);
      }
      const {session_id,turn_id,task_id,tool_call_id}=call;
      pool.slots.push({call:callId,native_call:{session_id,turn_id,task_id,tool_call_id},count,owner,profile,session:entry.native_binding.requested_session_id});
      await this.saveDelegatePool(pool);
      return {action:'allow' as const};
    });
  }
  async observeNativeSpawn(call:PublicCall&{tool_call_id:string;status?:string;result?:unknown},binding:HarnessRunBinding,transcript=false):Promise<void> {
    const {profile}=binding,outcome=await this.hooksForBinding(binding).observeSpawn(call);
    await this.serialized(async()=>{
      const pool=await this.delegatePool(),key=digest([profile,call.turn_id,call.task_id,call.tool_call_id]);
      const queued=pool.queue.find(item=>item.queue_id===key),blocked=call.status==='blocked'?delegateBlock(call.result):undefined;
      if(transcript&&queued&&blocked?.status==='queued'&&blocked.action==='queue'&&blocked.queue_id===key)queued.acknowledged=true;
      if(queued&&blocked?.status==='blocked'&&blocked.reason_code==='gateway_unavailable')pool.queue=pool.queue.filter(item=>item!==queued);
      const slot=pool.slots.find(item=>item.call===key);
      if(slot&&outcome?.units?.length){slot.units=outcome.units;slot.units_at_ns=String(process.hrtime.bigint());}
      else if(slot)pool.slots=pool.slots.filter(item=>item!==slot);
      if(queued&&blocked||slot)await this.saveDelegatePool(pool);
    });
  }
  async delegateOffers(completions:Awaited<ReturnType<RunAdmission['nativeCompletions']>>['completions']):Promise<{entry:AdmissionEntry;item:DelegateQueueEntry}[]> {
    return this.serialized(async()=>{
      const pool=await this.delegatePool(),released:string[]=[];
      const before=canonical(pool);
      for(const slot of pool.slots){
        if(!slot.units&&await this.reconcileUnobservedSlot(slot)==='release'){released.push(slot.call);continue;}
        if(slot.units?.length&&(await Promise.all(slot.units.map(unit=>
          this.read('native-completion-events',digest([slot.profile,slot.session,unit]))))).every(Boolean))released.push(slot.call);
      }
      const releasedSlots=pool.slots.filter(slot=>released.includes(slot.call));
      pool.slots=pool.slots.filter(slot=>!released.includes(slot.call));
      const releasedUnits=releasedSlots.flatMap(slot=>slot.units??[]);
      for(const {entry,unit,batch} of completions)if(unit===batch[0]&&pool.active.includes(unit)&&
        (await Promise.all(batch.map(id=>this.read('native-completion-events',
          digest([entry.native_binding.profile,entry.native_binding.requested_session_id,id]))))).every(Boolean))releasedUnits.push(...batch);
      pool.active=pool.active.filter(unit=>!releasedUnits.includes(unit));
      pool.released=[...new Set([...pool.released,...releasedUnits])];
      const unclaimed:DelegateQueueEntry[]=[];
      for(const item of pool.queue){
        // A request whose original admission is gone has no one left to claim it.
        const original=await this.hookEntry(item.owner);
        if(!original||original.record.cancel_requested_at_ms!==undefined)continue;
        if(item.offered&&await this.read('delegate-queue-claims',digest([item.queue_id,item.offer_revision])))delete item.offered;
        unclaimed.push(item);
      }
      pool.queue=unclaimed;
      const active=new Set([...pool.active,...pool.slots.map(slot=>slot.units?.[0]??slot.call)]);
      let offered=pool.queue.filter(item=>item.offered).length;
      for(const item of pool.queue)if(!item.offered){
        if(!item.acknowledged)continue;
        if(active.size+offered>=item.capacity)break;
        item.offered=true;item.offer_revision++;offered++;
      }
      if(canonical(pool)!==before)await this.saveDelegatePool(pool);
      const result:{entry:AdmissionEntry;item:DelegateQueueEntry}[]=[];
      for(const item of pool.queue)if(item.offered){const entry=await this.hookEntry(item.owner);if(entry)result.push({entry,item});}
      return result;
    });
  }
  /** A wake turn that ended without taking its offer never takes it; the offer stops holding the queue. */
  withdrawDelegateOffer(item:DelegateQueueEntry):Promise<void> {
    return this.serialized(async()=>{
      const pool=await this.delegatePool();
      pool.queue=pool.queue.filter(row=>!(row.queue_id===item.queue_id&&row.offered&&row.offer_revision===item.offer_revision));
      await this.saveDelegatePool(pool);
    });
  }
  async observeModelRequest(call:PublicCall&{api_request_id:string;request_attempt_id:string;completion_requests:{unit:string;header:string;text:string}[];
    amendment_requests:{id:string;text:string}[]},profile:NativeProfile):Promise<void> {
    const {entry,is_child}=await this.hookContext(call,profile),hooks=this.hooksForBinding(entry.native_binding);
    const units:string[]=[],amendments:string[]=[];
    if(is_child){
      const childId=await this.nativeChildIdentity(entry,call.session_id,call.task_id);
      for(const {id,text} of call.amendment_requests){
        const row=await this.readAmendment(id),queued=row?.amendment_queued,intent=row?.amendment_intent;
        if(row&&queued&&intent&&queued.child_id===childId&&queued.run_id===entry.record.run_id&&queued.principal_id===entry.d.principal_id&&
          text.includes(`${intent.text}\n[[amendment_id:${id}]]`)&&!row.amendment_receipt)amendments.push(id);
      }
    }else{
      const session=entry.native_binding.requested_session_id,pending=new Set<string>();
      for(const {unit} of call.completion_requests)if(!await hooks.completionSeen(session,unit))pending.add(unit);
      for(let offset=0;pending.size;offset+=200){
        const page=await this.native.messages(session,200,undefined,offset,this.nativeConsumerScope(entry),true);
        for(const row of page)if(row.role==='user'&&row.display_kind==='async_delegation_complete'&&typeof row.content==='string')
          for(const {unit,header,text} of call.completion_requests)if(row.content.startsWith(header)&&text.startsWith(row.content)&&pending.delete(unit))units.push(unit);
        if(page.length<200)break;
      }
    }
    await hooks.modelRequest(call,units,amendments);
  }
  async observeModelResponse(call:PublicCall&{api_request_id:string;request_attempt_id:string},profile:NativeProfile):Promise<void> {
    const {entry,is_child}=await this.hookContext(call,profile),hooks=this.hooksForBinding(entry.native_binding),request=await hooks.modelResponse(call);
    if(!request)return;
    if(!is_child){
      await hooks.completionRequest({...call,completion_ids:request.units!},entry.native_binding.requested_session_id);return;
    }
    await this.own(()=>this.serialized(async()=>{
      for(const id of request.amendments!){
        const row=await this.readAmendment(id),queued=row?.amendment_queued;
        if(!row||!queued||row.amendment_receipt)continue;
        const {tool_call_id:_tool,...evidence}=queued;
        await this.writeAmendmentReceipt(row.amendment_intent!,{...evidence,status:'processed',session_id:call.session_id,
          task_id:call.task_id,turn_id:call.turn_id,api_request_id:call.api_request_id});
      }
    }));
  }
  async nativeCompletions(signal?:AbortSignal,target?:AdmissionEntry) {
    await this.initialize();const homes=new Set<AdmissionHooks>();
    const targetOwner=target&&this.key(target.d.principal_id,target.record.session_id,target.d.processed_event_id);
    if(target)homes.add(this.hooksForBinding(target.native_binding));
    else for(const home of await this.runBindingHomes())homes.add(this.hooksForHome(home));
    const pool=await this.delegatePool();
    const pending:{slot?:DelegateSlot;spawn?:true;call:PublicCall&{tool_call_id:string};owner:string}[]=
      [...pool.slots.filter(slot=>!slot.units).map(slot=>({slot,call:slot.native_call,owner:slot.owner})),
      ...pool.queue.filter(item=>!item.acknowledged).map(item=>({call:item.native_call,owner:item.owner}))]
        .filter(item=>!targetOwner||item.owner===targetOwner);
    const seenCalls=new Set(pending.map(item=>canonical([item.owner,item.call.turn_id,item.call.task_id,item.call.tool_call_id])));
    for(const hooks of homes)for(const row of (await hooks.completions()).missing){
      if(!row.native_call||targetOwner&&row.owner!==targetOwner)continue;
      const sig=canonical([row.owner,row.native_call.turn_id,row.native_call.task_id,row.native_call.tool_call_id]);
      if(!seenCalls.has(sig)){seenCalls.add(sig);pending.push({spawn:true,call:row.native_call,owner:row.owner});}
    }
    for(const pendingCall of pending)try{
      signal?.throwIfAborted();
      const {slot,spawn,call,owner}=pendingCall,entry=await this.hookEntry(owner);if(!entry)continue;
      const hooks=this.hooksForBinding(entry.native_binding);
      if((slot||spawn)&&await hooks.spawnOutcome(call))continue;
      if(slot)await hooks.recordSpawn(call,slot.count,false);
      for(let offset=0;;offset+=200){
        const page=await this.native.messages(call.session_id,200,signal,offset,this.nativeConsumerScope(entry),true);
        const row=page.find(message=>message.role==='tool'&&message.tool_name==='delegate_task'&&
          message.tool_call_id===call.tool_call_id);
        if(row){
          let result:unknown;
          try{result=JSON.parse(String(row.content));}catch(error){if(!(error instanceof SyntaxError))throw error;}
          if((slot||spawn)&&result&&typeof result==='object'&&(result as {status?:unknown}).status==='dispatched')
            await this.observeNativeSpawn({...call,status:'ok',result},entry.native_binding);
          else if(delegateBlock(result))await this.observeNativeSpawn({...call,status:'blocked',result},entry.native_binding,true);
          else if(slot||spawn)await this.observeNativeSpawn({...call,
            status:result&&typeof result==='object'&&Array.isArray((result as {results?:unknown}).results)?'ok':'error',
            result:result??{error:String(row.content)}},entry.native_binding);
          break;
        }
        if(page.length<200)break;
      }
    }catch(error){
      if(signal?.aborted)throw signal.reason;
      console.error('NATIVE_DELEGATE_RECOVERY_FAILED',error instanceof ContractError?error.code:'unavailable');
    }
    const completions:{entry:AdmissionEntry;unit:string;batch:string[];children?:string[];observed?:AdmissionEntry}[]=[],missing:{entry:AdmissionEntry;call:string}[]=[];
    for(const hooks of homes){
      const snapshot=await hooks.completions();
      for(const {owner,unit,batch,children} of snapshot.units){
        if(targetOwner&&owner!==targetOwner)continue;
        const entry=await this.hookEntry(owner);if(!entry)continue;
        const seen=await hooks.completionSeen(entry.native_binding.requested_session_id,unit);
        const observed=seen?await this.hookEntry(seen):undefined;
        completions.push({entry,unit,batch,...(children?{children}:{}),...(observed?{observed}:{})});
      }
      for(const {owner,call} of snapshot.missing){if(targetOwner&&owner!==targetOwner)continue;
        const entry=await this.hookEntry(owner);if(entry)missing.push({entry,call});}
    }
    return {completions,missing};
  }
  async nativeChildIdentity(entry:AdmissionEntry,childSession:string,childId?:string):Promise<string|undefined> {
    return this.hooksForBinding(entry.native_binding).childIdentity(
      this.key(entry.d.principal_id,entry.record.session_id,entry.d.processed_event_id),childSession,childId);
  }
  async observeNativeChildren(entry:AdmissionEntry,events:NativeRunEvent[],syncWorkers=true):Promise<void> {
    await this.hooksForBinding(entry.native_binding).nativeChildren(
      this.key(entry.d.principal_id,entry.record.session_id,entry.d.processed_event_id),
      events.filter(event=>event.run_id===entry.record.run_id));
    if(syncWorkers)await this.syncWorkers(entry);
  }
  async observeNativeCompletion(entry:AdmissionEntry,event:NativeCompletion,reference:string):Promise<void> {
    const owner=this.key(entry.d.principal_id,entry.record.session_id,entry.d.processed_event_id),hooks=this.hooksForBinding(entry.native_binding);
    if(event.child_ids){await hooks.completionEnded(owner,event.child_ids,reference);await this.syncWorkers(entry);return;}
    // A legacy completion has no members. Only the complete set of this ended parent's units can prove all workers ended.
    if(!terminal.has(entry.record.state)||!(await hooks.tree(owner)).complete)return;
    const snapshot=await this.nativeCompletions(undefined,entry);
    if(snapshot.missing.length||!snapshot.completions.length)return;
    const refs=await Promise.all(snapshot.completions.map(async({unit})=>{
      const key=digest([entry.native_binding.profile,entry.native_binding.requested_session_id,unit]);
      const saved=await this.read<NativeCompletion>('native-completion-events',key);
      return saved&&saved.principal_id===event.principal_id&&saved.run_id===event.run_id&&saved.session_id===event.session_id&&
        saved.native_session_id===event.native_session_id&&saved.profile===event.profile&&saved.unit===unit?`native-completion-events:${key}`:undefined;
    }));
    if(refs.every((ref):ref is string=>ref!==undefined))await this.syncWorkers(entry,refs);
  }
  async nativeChildStopped(principal:string,session:string,dId:string,childId:string):Promise<boolean> {
    const binding=await this.getNativeBinding(principal,session,dId);
    check(binding,'CAPABILITY_RUN_BINDING_REQUIRED',403);
    return await this.hooksForBinding(binding).childStopState(this.key(principal,session,dId),childId)==='terminal';
  }
  async nativeWorkerIdentity(principal:string,session:string,dId:string,taskId:string):Promise<string|null|undefined> {
    const binding=await this.getNativeBinding(principal,session,dId);
    check(binding,'CAPABILITY_RUN_BINDING_REQUIRED',403);
    return this.hooksForBinding(binding).workerIdentity(this.key(principal,session,dId),taskId);
  }
  async nativeStopRequested(entry:AdmissionEntry,childSession:string,childId?:string):Promise<boolean> {
    return this.hooksForBinding(entry.native_binding).stopRequested(
      this.key(entry.d.principal_id,entry.record.session_id,entry.d.processed_event_id),childSession,childId);
  }
  async modelCatalog(call:PublicCall,tools:Record<string,any>[],apiMode:string,profile:NativeProfile='default'):Promise<Record<string,any>[]> {
    const {entry}=await this.hookContext(call,profile);return this.hooksForBinding(entry.native_binding).modelCatalog(call,tools,apiMode);
  }
  async prefetchEntry(session:string,input:string,profile:NativeProfile='default'):Promise<AdmissionEntry|undefined> {
    await this.initialize();const owner=await this.hooksForProfile(profile).prefetch(session,input);
    if(!owner)return undefined;
    const entry=await this.hookEntry(owner);
    check(entry&&entry.native_binding.profile===profile,'CAPABILITY_RUN_BINDING_REQUIRED',403);return entry;
  }
  async hookBinding(call:PublicCall,execution=false,profile:NativeProfile='default'):Promise<AdmissionEntry>{
    await this.initialize();const entry=await this.hookEntry(await this.hooksForProfile(profile).resolve(call,execution));
    check(entry?.record.run_id,'CAPABILITY_RUN_BINDING_REQUIRED',403);return entry;
  }
  async recordRegistryCall(call:PublicCall&{tool_call_id:string;api_request_id:string|null;tool_name:string;args:Record<string,unknown>},binding:HarnessRunBinding):Promise<void>{
    await this.hooksForBinding(binding).recordRegistryCall(call);
  }
  async registryInvocation(context:{run_id:string;session_id:string;tool_call_id:string},operation:string,args:Record<string,unknown>){
    const bound=this.harnessCall.getStore();
    if(bound&&bound.call.tool_call_id===context.tool_call_id)
      return {call:bound.call,profile:bound.entry.native_binding.profile};
    const found=await this.findRunKeyByRunId(context.run_id,context.session_id,true);
    check(found,'CAPABILITY_RUN_BINDING_REQUIRED',403);
    const {key,binding}=found,entry=await this.hookEntry(key);
    check(entry&&binding,'CAPABILITY_RUN_BINDING_REQUIRED',403);
    const profile=binding.native_binding.profile;
    const call=await this.hooksForBinding(binding.native_binding).registryInvocation(key,context.tool_call_id,operation,args);
    return {call,profile};
  }
  readonly ownerConfirmation:OwnerConfirmationMode;
  constructor(storage: StoragePort, native: NativeClient, policy: AdmissionPolicy,ownerConfirmation:OwnerConfirmationMode='ask') {
    this.ownerConfirmation=ownerConfirmation;
    this.storage = storage; this.native = native; this.policy = policy;
  }
  get outputBudget():number {return this.policy.max_pending_events;}
  get replayWindowMs():number {return Math.max(this.policy.native_idempotency_retention_ms,this.policy.max_event_age_ms);}
  outputReplayExpired(record:Admission,native?:NativeRun):boolean {
    const owed=native?.updated_at!==undefined?native.updated_at*1000:record.created_at_ms;
    return Date.now()-owed>=this.replayWindowMs;
  }
  private key(principal: string, session: string, processedId: string): string {
    return runRecordKey(principal,session,processedId);
  }
  private hash(d: ProcessedEvent, session: string, skill: string): string {
    return digest({d, session_id: session, skill_sha256: digest(skill)});
  }
  private async read<T>(namespace: string, key: string): Promise<T | undefined> {
    try { return JSON.parse(new TextDecoder().decode(await this.storage.read(namespace, key))) as T; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  }
  private async publish<T>(namespace: string, key: string, value: T): Promise<T> {
    const saved = JSON.parse(new TextDecoder().decode(await this.storage.publish(namespace, key,
      Buffer.from(canonical(value))))) as T;
    check(canonical(saved) === canonical(value), 'ADMISSION_IMMUTABLE_CONFLICT', 409);
    return saved;
  }
  private workStamp(dir:string):string|undefined {
    try {
      const db=statSync(join(dir,'activity-journal.sqlite'),{bigint:true});
      let wal='';try{const w=statSync(join(dir,'activity-journal.sqlite-wal'),{bigint:true});wal=`${w.mtimeNs}:${w.size}`;}catch{}
      return `${db.ino}:${db.mtimeNs}:${db.size}:${wal}`;
    } catch {return undefined;}
  }
  private resolveWork():Promise<WorkRecords|undefined> {
    if(this.workRecords)return this.workRecords();
    if(this.readOnlyClosed)return Promise.resolve(undefined);
    const root=(this.storage as {root?:unknown}).root;
    if(typeof root!=='string')return Promise.resolve(undefined);
    const dir=join(root,'activity-journal'),stamp=this.workStamp(dir);
    if(!stamp){this.readOnlyWork?.close();this.readOnlyWork=undefined;return Promise.resolve(undefined);}
    if(this.readOnlyWork?.stamp!==stamp){
      this.readOnlyWork?.close();this.readOnlyWork=undefined;
      const opened=WorkRecords.openReadOnly(dir);
      if(opened)this.readOnlyWork={stamp,...opened};
    }
    return Promise.resolve(this.readOnlyWork?.work);
  }
  private admissionWork(key:string,record:Admission,prior?:WorkRecord):WorkRecord {
    return {principal_id:record.principal_id,job_id:runWorkId(key),kind:'run',origin_processed_event_id:record.processed_event_id,
      session_id:record.session_id,payload_sha256:record.payload_sha256,arrival_seq:record.arrival_seq,
      ...(!prior?.terminal_status&&!prior?.native_binding?{state:record.state}:{}),
      idempotency_key:record.idempotency_key,created_at_ms:record.created_at_ms,deadline_ms:record.deadline_ms,
      policy_version:record.policy_version,...(record.run_id?{run_id:record.run_id}:{})};
  }
  private bindingWork(key:string,principalId:string,binding:Binding,prior?:WorkRecord):WorkRecord {
    return {principal_id:principalId,job_id:runWorkId(key),kind:'run',run_id:binding.run_id,session_id:binding.session_id,
      native_binding:binding.native_binding,...(binding.run_order!==undefined?{run_order:binding.run_order}:{}),
      ...(!prior?.terminal_status?{state:'accepted'}:{})};
  }
  private terminalWork(key:string,principalId:string,value:Terminal):WorkRecord {
    return {principal_id:principalId,job_id:runWorkId(key),kind:'run',
      ...(value.run_id?{run_id:value.run_id}:{}),terminal_status:value.status,state:value.status,
      ...(value.seal_order!==undefined?{seal_order:value.seal_order}:{}),
      ...(value.admission_reason!==undefined?{admission_reason:value.admission_reason}:{}),
      ...(value.native!==undefined?{terminal_native:value.native}:{})};
  }
  private async scopePatch(principalId:string,runId:string,sessionId:string):Promise<Pick<WorkRecord,'scope_session_id'|'scope_binding'>|{}> {
    const scope=await this.read<NonNullable<WorkRecord['scope_binding']>>('scope-run-bindings',digest([runId,sessionId]));
    return scope&&scope.principal_id===principalId&&scope.run_id===runId&&scope.session_id===sessionId?
      {scope_session_id:scope.scope_session_id,scope_binding:scope}:{};
  }
  private async runPrincipal(key:string,work:WorkRecords):Promise<string|undefined> {
    const row=work.getByWorkId(runWorkId(key));
    return row?row.principal_id:(await this.readAdmissionRecord(key))?.principal_id;
  }
  private async readAdmissionRecord(key:string,resolved?:WorkRecords,prefetched?:{row:WorkRecord|undefined}):Promise<Admission|undefined> {
    const work=resolved??await this.resolveWork(),row=prefetched?prefetched.row:work?.getByWorkId(runWorkId(key));
    if(row&&row.origin_processed_event_id!==undefined&&row.session_id!==undefined&&row.payload_sha256!==undefined&&
      row.arrival_seq!==undefined&&row.idempotency_key!==undefined&&row.created_at_ms!==undefined&&
      row.deadline_ms!==undefined&&row.policy_version!==undefined){
      return {principal_id:row.principal_id,session_id:row.session_id,processed_event_id:row.origin_processed_event_id,
        payload_sha256:row.payload_sha256,arrival_seq:row.arrival_seq,
        state:row.terminal_status||row.native_binding?'pending':(row.state as AdmissionState|undefined)??'pending',
        idempotency_key:row.idempotency_key,created_at_ms:row.created_at_ms,deadline_ms:row.deadline_ms,
        policy_version:row.policy_version};
    }
    const legacy=await this.read<Admission>('admissions',key);
    if(legacy&&work&&!work.readOnly){
      const extra=legacy.run_id&&!row?.scope_binding?await this.scopePatch(legacy.principal_id,legacy.run_id,legacy.session_id):{};
      const saved=work.put({...this.admissionWork(key,legacy,row),...extra});
      if(prefetched)prefetched.row=saved;
    }
    return legacy;
  }
  private async readRunBinding(key:string,resolved?:WorkRecords,prefetched?:{row:WorkRecord|undefined}):Promise<Binding|undefined> {
    const work=resolved??await this.resolveWork(),row=prefetched?prefetched.row:work?.getByWorkId(runWorkId(key));
    const projected=projectRunBinding(row);if(projected)return projected;
    const legacy=await this.read<Binding>('run-bindings',key);
    if(legacy&&work&&!work.readOnly){
      const principal=await this.runPrincipal(key,work);
      if(principal){
        const current=work.get(principal,runWorkId(key));
        const extra=!current?.scope_binding?await this.scopePatch(principal,legacy.run_id,legacy.session_id):{};
        const saved=work.put({...this.bindingWork(key,principal,legacy,current),...extra});
        if(prefetched)prefetched.row=saved;
      }
    }
    return legacy;
  }
  private async readRunTerminal(key:string,resolved?:WorkRecords,prefetched?:{row:WorkRecord|undefined},includeNative=true):Promise<Terminal|undefined> {
    const work=resolved??await this.resolveWork(),row=prefetched?prefetched.row:work?.getByWorkId(runWorkId(key));
    const projected=projectRunTerminal(row,includeNative?work:undefined);if(projected)return projected;
    const legacy=await this.read<Terminal>('run-terminals',key);
    if(legacy&&work&&!work.readOnly){
      const principal=await this.runPrincipal(key,work);
      if(principal){
        const current=work.get(principal,runWorkId(key));
        const extra=legacy.run_id&&current?.session_id&&!current.scope_binding?
          await this.scopePatch(principal,legacy.run_id,current.session_id):{};
        const saved=work.put({...this.terminalWork(key,principal,legacy),...extra});
        if(prefetched)prefetched.row=saved;
      }
    }
    return legacy;
  }
  private async readCancelIntent(key:string,resolved?:WorkRecords,prefetched?:{row:WorkRecord|undefined}):Promise<{at_ms:number}|undefined> {
    const work=resolved??await this.resolveWork(),row=prefetched?prefetched.row:work?.getByWorkId(runWorkId(key));
    const projected=projectRunCancelIntent(row);if(projected)return projected;
    const legacy=await this.read<{at_ms:number}>('run-cancel-intents',key);
    if(legacy&&work&&!work.readOnly){
      const principal=await this.runPrincipal(key,work);
      if(principal){
        const saved=work.put({principal_id:principal,job_id:runWorkId(key),kind:'run',cancel_requested_at_ms:legacy.at_ms});
        if(prefetched)prefetched.row=saved;
      }
    }
    return legacy;
  }
  private async readConversationRelease(key:string,resolved?:WorkRecords,prefetched?:{row:WorkRecord|undefined}):Promise<boolean> {
    const work=resolved??await this.resolveWork(),row=prefetched?prefetched.row:work?.getByWorkId(runWorkId(key));
    if(projectRunConversationRelease(row))return true;
    const legacy=await this.read<{run_id?:string}>('run-conversation-releases',key);
    if(!legacy)return false;
    if(work&&!work.readOnly){
      const principal=await this.runPrincipal(key,work);
      if(principal){
        const saved=work.put({principal_id:principal,job_id:runWorkId(key),kind:'run',
          ...(legacy.run_id?{run_id:legacy.run_id}:{}),conversation_released:true});
        if(prefetched)prefetched.row=saved;
      }
    }
    return true;
  }
  private async writeAdmissionRecord(key:string,record:Admission):Promise<Admission> {
    const work=await this.resolveWork(),saved=await this.publish('admissions',key,record);
    if(work&&!work.readOnly){
      work.put(this.admissionWork(key,saved));
      const row=work.get(saved.principal_id,amendmentWorkId(key));
      if(row?.amendment_intent?.target==='main')work.update(row.principal_id,row.job_id,{amendment_disposed:true});
    }
    return saved;
  }
  private async writeRunBinding(key:string,principalId:string,binding:Binding):Promise<Binding> {
    const work=await this.resolveWork(),saved=await this.publish('run-bindings',key,binding);
    if(work&&!work.readOnly)work.put(this.bindingWork(key,principalId,saved,work.get(principalId,runWorkId(key))));
    return saved;
  }
  private async writeRunTerminal(key:string,principalId:string,value:Terminal,resolved?:WorkRecords):Promise<Terminal> {
    const work=resolved??await this.resolveWork(),saved=await this.publish('run-terminals',key,value);
    if(work&&!work.readOnly){
      work.put(this.terminalWork(key,principalId,saved));
      const unread=saved.native?.unprocessed_amendment_ids;
      if(saved.run_id&&unread)for(const row of work.findByRun(principalId,saved.run_id,'amendment')){
        const intent=row.amendment_intent;
        if(intent?.target!=='main'||!row.amendment_queued||row.amendment_receipt||
          this.key(principalId,intent.target_session_id,intent.target_processed_event_id!)!==key)continue;
        const receipt=mainAmendmentReceipt(intent,row.amendment_queued,unread);
        if(receipt.status==='processed')await this.writeAmendmentReceipt(intent,receipt);
      }
    }
    return saved;
  }
  private async writeCancelIntent(key:string,principalId:string,atMs:number):Promise<{at_ms:number}> {
    const work=await this.resolveWork();
    const saved=JSON.parse(new TextDecoder().decode(await this.storage.publish('run-cancel-intents',key,
      Buffer.from(canonical({at_ms:atMs}))))) as {at_ms:number};
    if(work&&!work.readOnly){
      const prior=work.get(principalId,runWorkId(key)),at=prior?.cancel_requested_at_ms??saved.at_ms;
      if(prior?.cancel_requested_at_ms===undefined)
        work.put({principal_id:principalId,job_id:runWorkId(key),kind:'run',cancel_requested_at_ms:at});
      return {at_ms:at};
    }
    return saved;
  }
  private async writeConversationRelease(key:string,principalId:string,runId:string):Promise<void> {
    const work=await this.resolveWork();
    await this.publish('run-conversation-releases',key,{run_id:runId});
    if(work&&!work.readOnly)work.put({principal_id:principalId,job_id:runWorkId(key),kind:'run',run_id:runId,conversation_released:true});
  }
  async listRunKeys(namespace:'admissions'|'run-bindings'|'run-cancel-intents'='run-bindings'):Promise<string[]> {
    const keys=new Set<string>(),work=await this.resolveWork();
    if(work)for(const key of work.listRunKeys(namespace))keys.add(key);
    for(const key of await this.storage.list(namespace))keys.add(key);
    return [...keys];
  }
  private async runBindingHomes():Promise<string[]> {
    const homes=new Set<string>(),work=await this.resolveWork();
    const known=new Set(work?work.listRunKeys('run-bindings'):[]);
    if(work)for(const home of work.listRunBindingHomes())homes.add(home);
    for(const key of await this.storage.list('run-bindings')){
      if(known.has(key))continue;
      const binding=await this.readRunBinding(key,work);
      if(binding)homes.add(binding.native_binding.profile_home??'default');
    }
    return [...homes];
  }
  private async findRunKeyByRunId(runId:string,sessionId?:string,unique=false):Promise<{key:string;binding:Binding;row?:WorkRecord}|undefined> {
    const work=await this.resolveWork();
    const matches:{key:string;binding:Binding;row?:WorkRecord}[]=[];
    if(work){
      const row=work.findRunByRunId(runId,sessionId);
      const binding=projectRunBinding(row);
      if(row?.job_id.startsWith('run:')&&binding){
        matches.push({key:row.job_id.slice(4),row,binding});
        if(!unique)return matches[0];
      }
    }
    const known=new Set(work?work.listRunKeys('run-bindings'):[]);
    for(const key of await this.storage.list('run-bindings')){
      if(known.has(key))continue;
      const binding=await this.readRunBinding(key,work);
      if(!binding||binding.run_id!==runId||(sessionId!==undefined&&binding.session_id!==sessionId))continue;
      matches.push({key,binding});
      if(!unique)return matches[0];
    }
    return matches.length===1?matches[0]:undefined;
  }
  async listRunBindingSummaries():Promise<{key:string;principal_id:string;session_id:string;processed_event_id:string;run_id:string}[]> {
    const work=await this.resolveWork();
    const summaries=work?work.listRunBindingSummaries():[];
    const known=new Set(summaries.map(summary=>summary.key));
    for(const key of await this.listRunKeys('run-bindings')){
      if(known.has(key))continue;
      const entry=await this.hookEntry(key);
      if(entry?.record.run_id)summaries.push({key,principal_id:entry.record.principal_id,session_id:entry.record.session_id,
        processed_event_id:entry.record.processed_event_id,run_id:entry.record.run_id});
    }
    return summaries;
  }
  private async loadRecord(key: string, prefetched?: {row: WorkRecord | undefined}): Promise<Admission | undefined> {
    const work = await this.resolveWork();
    const slot = prefetched ?? {row: work?.getByWorkId(runWorkId(key))};
    const record = await this.readAdmissionRecord(key, work, slot);
    if (!record) return undefined;
    if (await this.readConversationRelease(key, work, slot)) record.conversation_released = true;
    const intent = await this.readCancelIntent(key, work, slot);
    if (intent) record.cancel_requested_at_ms = intent.at_ms;
    const binding = await this.readRunBinding(key, work, slot);
    if (binding) {
      if (binding.run_order !== undefined) record.run_order = binding.run_order;
      record.run_id = binding.run_id;
      record.state = 'accepted';
    }
    const ended = await this.readRunTerminal(key, work, slot, false);
    if (ended) {
      record.state = ended.status;
      if (ended.admission_reason) record.retry_reason = ended.admission_reason;
    } else if (!binding) {
      const progress = await this.readAttempt(key);
      if (progress) {
        record.attempt_count = progress.count - (progress.unsent ? 1 : 0);
        record.state = progress.uncertain ? 'reconcile_required' : 'retryable';
        record.retry_reason = progress.uncertain ? 'acceptance_unknown' : progress.unsent?.local_unsent_reason ?? 'native_not_accepted';
        if (!progress.uncertain && progress.rejection) record.next_attempt_at_ms = progress.rejection.next_at_ms;
      }
    }
    return record;
  }
  /** The retained admission input; undefined once its output obligation has ended. */
  private async loadEntry(key: string, record: Admission): Promise<AdmissionEntry | undefined> {
    const input = await this.read<PendingInput>('admission-inputs', key);
    return input && {...input, record, bytes: Buffer.byteLength(canonical(input))};
  }
  private attemptKey(key: string, count: number): string {
    return count === 1 ? key : digest({admission: key, attempt_seq: count});
  }
  private async readAttempt(key: string): Promise<Progress | undefined> {
    let last: Progress | undefined; let uncertain = false;
    for (let count = 1; ; count++) {
      const attemptKey = this.attemptKey(key, count);
      const attempt = await this.read<Attempt>('run-attempts', attemptKey);
      if (!attempt) return last;
      const result = await this.read<Rejection | LocalUnsent>('run-attempt-results', attemptKey);
      const rejection = result && 'code' in result ? result : undefined;
      const unsent = result && 'local_unsent_reason' in result ? result : undefined;
      uncertain ||= !result;
      last = {...attempt, count, first_at_ms: last?.first_at_ms ?? attempt.at_ms, uncertain, ...(rejection ? {rejection} : {}), ...(unsent ? {unsent} : {})};
    }
  }
  private async pause(until: number|Promise<void>): Promise<void> {
    if (this.closed) return;
    await new Promise<void>(resolve => {
      const wake = () => {clearTimeout(timer); this.pollWakeups.delete(wake); resolve();};
      let timer:ReturnType<typeof setTimeout>|undefined;this.pollWakeups.add(wake);
      if(typeof until==='number')timer=setTimeout(wake,Math.min(until,2147483647));
      else void until.then(wake);
    });
  }
  // Called by the owning server listen lifecycle. Inspection remains passive.
  // A record set aside at restore is retried on this maintenance clock; ingress never waits for it.
  async recover(): Promise<void> {await this.own(async()=>{
    if(this.initialized&&!this.amendmentsImported)await this.importAmendments();
    try{await (this.ready&&this.setAside.size?this.restore([...this.setAside]):this.initialize());}finally{await this.resume();}
    });
    await this.recoverWorkers();
  }
  private workerRecovery:Promise<void>|undefined;
  private workersRecovered=false;
  recoverWorkers():Promise<void> {if(this.closed)return Promise.resolve();return this.workerRecovery??=this.own(async()=>{
    if(!this.workerOwner||this.workersRecovered)return;
    const work=await this.resolveWork();
    for(const key of await this.listRunKeys('run-bindings')){
      const slot={row:work?.getByWorkId(runWorkId(key))};
      const entry=await this.hookEntry(key,slot);if(!entry)continue;
      const ended=await this.readRunTerminal(key,work,slot);
      const native=ended?.native;
      if(native?.activity_events)await this.observeNativeChildren(entry,native.activity_events);
      else await this.syncWorkers(entry);
    }
    for(const relation of await this.pendingChildren()){
      const hooks=await this.hooksForOwner(relation.owner);
      if(!relation.root_run_id){const binding=await this.readRunBinding(relation.owner);if(binding)await hooks.rootRun(relation.owner,binding.run_id);}
      if(!relation.root_terminal){const ended=await this.readRunTerminal(relation.owner,undefined,undefined,false);if(ended)await hooks.rootEnded(relation.owner,ended.status);}
    }
    this.workersRecovered=true;
  }).finally(()=>{this.workerRecovery=undefined;});}
  private readonly setAside=new Set<string>();
  private amendmentsImported=false;
  private async importAmendments(){
    const work=await this.resolveWork();
    if(work&&!work.readOnly)this.amendmentsImported=(await work.importAmendments(this.storage)).complete;
  }
  private initialize(): Promise<void> {
    this.ready ??= (async()=>{
      await this.importAmendments();
      await this.restore();
      this.initialized=true;this.resumePaidWork();
    })().catch(error=>{this.ready=undefined;throw error;});
    return this.ready;
  }
  private async restore(keys?: string[]): Promise<void> {
    const owed:{key:string;entry:AdmissionEntry;end:Terminal}[]=[];
    for (const key of keys ?? await this.listRunKeys('admissions')) {
      if(this.closed)return;
      // One bad, old or half-written record is set aside with one log line; every other admission restores and ingress opens.
      try {
        this.setAside.delete(key);
        const record = (await this.loadRecord(key))!;
        this.arrival = Math.max(this.arrival, record.arrival_seq, record.run_order ?? 0);
        const entry = await this.loadEntry(key, record);
        if (terminal.has(record.state)) {
          if (!entry) continue;
          const end=(await this.readRunTerminal(key))!;
          this.arrival=Math.max(this.arrival,end.seal_order??0);
          owed.push({key,entry,end});
          continue;
        }
        this.reserve(entry!.bytes, 503);
        if (!record.conversation_released&&(['reconcile_required', 'retryable'].includes(record.state) || record.run_id)) {
          const owner = this.sessions.get(executionLane(entry!));
          check(owner === undefined || owner === key, 'ADMISSION_MULTIPLE_SESSION_BARRIERS', 503);
          this.sessions.set(executionLane(entry!), key);
        }
        this.entries.set(key, entry!);
      } catch (error) {this.setAside.add(key);console.error('ADMISSION_RECORD_SET_ASIDE', key, error instanceof Error ? error.message : error);}
    }
    const order=(row:typeof owed[number])=>row.end.seal_order??row.entry.record.run_order??row.entry.record.arrival_seq;
    for(const {key,entry,end} of owed.sort((a,b)=>order(a)-order(b))){
      try{
        await this.nativeGate;
        if(this.closed)return;
        if(entry.record.run_id)await this.runOwner?.(entry);
        this.entries.set(key,entry);
        await this.finalize(key,entry,end.native);
      }catch(error){this.setAside.add(key);console.error('ADMISSION_RECORD_SET_ASIDE',key,error);}
    }
    await this.resume();
  }
  private uncertainExpiredReason(record:Admission,progress:Progress|undefined):'uncertain_retention_expired'|'uncertain_deadline_exhausted'|undefined {
    if(!progress?.uncertain)return undefined;
    if(Date.now()-progress.first_at_ms>=this.policy.native_idempotency_retention_ms)return 'uncertain_retention_expired';
    if(Date.now()>=record.deadline_ms)return 'uncertain_deadline_exhausted';
    return undefined;
  }
  private async resume():Promise<void> {
    for (const [key, entry] of this.entries) {
      if(this.executing.has(key)||terminal.has(entry.record.state))continue;
      // Bound D re-issue native stop from their poll loop; durable-unsent D finish cancelled locally.
      if (entry.record.run_id) this.start(key, entry);
      // A failed terminal write keeps it start-guarded; a repeated cancel or restart finishes it.
      else if (this.unsentCancel(entry)) await this.cancelUnsent(key, entry).catch(() => undefined);
      else if (this.policy.native_retry && (entry.record.state === 'retryable' ||
          entry.record.state === 'reconcile_required' &&
          (entry.record.attempt_count ?? 0) < this.policy.native_retry.max_attempts)) this.start(key, entry);
      else if (entry.record.state === 'reconcile_required') {
        const progress = await this.readAttempt(key);
        if (Date.now() >= entry.record.deadline_ms || !progress?.uncertain ||
            this.uncertainExpiredReason(entry.record, progress)) this.start(key, entry);
      }
      else if (entry.record.state === 'pending') this.pump(entry.record.session_id);
    }
  }
  private reserve(bytes: number, status = 429, background = false): void {
    const entries=[...this.entries.values()],backgroundEntries=background?entries.filter(entry=>backgroundWork(entry.d)):[];
    check(entries.length < this.policy.max_pending_events &&
      entries.reduce((n,entry)=>n+entry.bytes,0)+bytes <= this.policy.max_pending_bytes &&
      (!background||backgroundEntries.length < this.policy.max_pending_events-1 &&
        backgroundEntries.reduce((n,entry)=>n+entry.bytes,0)+bytes <= this.policy.max_pending_bytes*(this.policy.max_pending_events-1)/this.policy.max_pending_events),
      status === 503 ? 'ADMISSION_RECOVERY_CAPACITY_EXCEEDED' : 'ADMISSION_CAPACITY_EXCEEDED', status);
  }
  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutation.then(operation);
    this.mutation = result.catch(() => undefined);
    return result;
  }
  private fenceView(fence:BackgroundFence|undefined,entries:AdmissionEntry[]) {
    const background=entries.filter(entry=>backgroundWork(entry.d));
    const activeBytes=entries.reduce((sum,entry)=>sum+entry.bytes,0),reserveBytes=Math.ceil(this.policy.max_pending_bytes/this.policy.max_pending_events);
    return {fence_id:fence?.fence_id??null,paused:fence?.paused??false,initial_background_count:fence?.initial_background_count??null,
      background_count:background.length,background_bytes:background.reduce((sum,entry)=>sum+entry.bytes,0),
      active_count:entries.length,active_bytes:activeBytes,available_events:this.policy.max_pending_events-entries.length,
      available_bytes:this.policy.max_pending_bytes-activeBytes,foreground_reserve_bytes:reserveBytes,recovery_pending:this.setAside.size,
      drained:!!fence?.paused&&this.setAside.size===0&&background.length<=Math.max(0,fence.initial_background_count-1)&&
        entries.length<this.policy.max_pending_events&&activeBytes+reserveBytes<=this.policy.max_pending_bytes};
  }
  async watchdogView() {
    if(!this.initialized||this.closed||this.setAside.size)return undefined;
    const entries=[...this.entries.values()],fence=await this.read<BackgroundFence>('admission-background-fence',backgroundFenceKey);
    return {fence:this.fenceView(fence,entries),max_wait_ms:this.policy.max_event_age_ms,
      entries:await Promise.all(entries.map(async entry=>{
        const binding=entry.record.run_id?undefined:await this.readRunBinding(this.key(entry.record.principal_id,entry.record.session_id,entry.record.processed_event_id));
        return {record:{...entry.record,...(binding?{run_id:binding.run_id}:{})},bytes:entry.bytes,
          background:backgroundWork(entry.d),native_binding:structuredClone(entry.native_binding)};
      }))};
  }
  backgroundFence(action:'status'|'pause'|'resume',fenceId?:string) {
    return this.own(async()=>{
      await this.initialize();
      return this.serialized(async()=>{
        let fence=await this.read<BackgroundFence>('admission-background-fence',backgroundFenceKey);
        if(action!=='status'){
          id(fenceId);
          if(action==='pause'){
            check(this.setAside.size===0,'ADMISSION_RECOVERY_PENDING',503);
            check(!fence?.paused||fence.fence_id===fenceId,'ADMISSION_FENCE_MISMATCH',409);
            if(!fence?.paused){
              check(fence?.fence_id!==fenceId,'ADMISSION_FENCE_REUSED',409);
              fence={fence_id:fenceId,paused:true,initial_background_count:[...this.entries.values()].filter(entry=>backgroundWork(entry.d)).length};
              await this.storage.replace!('admission-background-fence',backgroundFenceKey,Buffer.from(canonical(fence)));
            }
          }else{
            check(fence?.fence_id===fenceId,'ADMISSION_FENCE_MISMATCH',409);
            if(fence.paused){fence={...fence,paused:false};await this.storage.replace!('admission-background-fence',backgroundFenceKey,Buffer.from(canonical(fence)));}
          }
        }
        return this.fenceView(fence,[...this.entries.values()]);
      });
    });
  }
  private own<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed&&!this.eventPublication.getStore()?.active) return Promise.reject(new ContractError('ADMISSION_CLOSED', 503));
    const work = operation();
    this.owned.add(work);
    void work.then(() => this.owned.delete(work), () => this.owned.delete(work));
    return work;
  }
  admit(d: ProcessedEvent, sessionId: string, skill: string, context = ''): Promise<Admission> {
    return this.own(() => this.admitOwned(d, sessionId, skill, context));
  }
  async assignedSession(principalId:string,processedEventId:string):Promise<string|undefined> {
    const work=await this.resolveWork();
    const recorded=work?.requestSession(principalId,processedEventId);
    if(recorded!==undefined)return recorded;
    const legacy=await this.read<{session_id:string}>('d-session-bindings',digest({principal_id:principalId,processed_event_id:processedEventId}));
    if(legacy?.session_id!==undefined){
      if(work&&!work.readOnly)work.put({principal_id:principalId,job_id:requestWorkId(principalId,processedEventId),kind:'request',origin_processed_event_id:processedEventId,session_id:legacy.session_id});
      return legacy.session_id;
    }
    return undefined;
  }
  async requireAssignedSession(principalId:string,processedEventId:string):Promise<string> {
    const session=await this.assignedSession(principalId,processedEventId);
    if(session===undefined)throw Object.assign(new Error('D_SESSION_BINDING_NOT_FOUND'),{code:'ENOENT'});
    return session;
  }
  async bindSession(d:ProcessedEvent,sessionId:string):Promise<void> {
    id(sessionId);
    const work=await this.resolveWork();
    if(work&&!work.readOnly){
      const existing=await this.assignedSession(d.principal_id,d.processed_event_id);
      check(existing===undefined||existing===sessionId,'D_SESSION_CONFLICT',409);
      const recorded=work.requestSession(d.principal_id,d.processed_event_id);
      check(recorded===undefined||recorded===sessionId,'D_SESSION_CONFLICT',409);
      work.put({principal_id:d.principal_id,job_id:requestWorkId(d.principal_id,d.processed_event_id),kind:'request',origin_processed_event_id:d.processed_event_id,session_id:sessionId,
        ...(d.event_id!==undefined?{event_id:d.event_id}:{}),...(d.raw_ref!==undefined?{raw_ref:d.raw_ref}:{})});
      return;
    }
    const assignment=await this.storage.publish('d-session-bindings',digest({principal_id:d.principal_id,processed_event_id:d.processed_event_id}),
      Buffer.from(canonical({session_id:sessionId})));
    check(JSON.parse(new TextDecoder().decode(assignment)).session_id===sessionId,'D_SESSION_CONFLICT',409);
  }
  private async admitOwned(d: ProcessedEvent, sessionId: string, skill: string, context: string): Promise<Admission> {
    check(!this.closed||this.eventPublication.getStore()?.active===true, 'ADMISSION_CLOSED', 503); validateProcessed(d); id(sessionId);
    check(skill.length > 0, 'FIXED_SKILL_EMPTY', 500);
    await this.initialize();
    return this.serialized(async () => {
      check(!this.closed||this.eventPublication.getStore()?.active===true, 'ADMISSION_CLOSED', 503);
      const key = this.key(d.principal_id, sessionId, d.processed_event_id);
      const hash = this.hash(d, sessionId, skill);
      const previous = this.entries.get(key);
      const previousRecord = previous?.record ?? await this.loadRecord(key);
      if (previousRecord) {
        // The first admission keeps the skill it was admitted with. A replay under a redeployed skill fingerprints differently,
        // so it must carry the durable D itself (processed-events, first writer); any other payload still conflicts.
        check(previousRecord.payload_sha256 === hash || canonical(await this.read<ProcessedEvent>('processed-events',
          digest({principal_id: d.principal_id, processed_event_id: d.processed_event_id})) ?? null) === canonical(d), 'D_ID_PAYLOAD_CONFLICT', 409);
        if (previous && ['retryable', 'reconcile_required'].includes(previous.record.state)) this.start(key, previous);
        return {...previousRecord};
      }
      if(backgroundWork(d))check(!(await this.read<BackgroundFence>('admission-background-fence',backgroundFenceKey))?.paused,'ADMISSION_BACKGROUND_PAUSED',503);
      // First native input survives lost acceptance, pending-card expiry and a restart unchanged.
      const pending:PendingInput = await this.read<PendingInput>('admission-inputs',key) ?? {d,skill,native_binding:await this.freezeBinding(d,sessionId,key,skill),...(context?{context}:{}),
        ...(runScope(d,this.ownerConfirmation)==='owner_uncertain'?{voice_confirmation:structuredClone(this.voiceConfirmation?.(d)??null)}:{})};
      check(canonical({d:pending.d,skill:pending.skill})===canonical({d,skill}),'ADMISSION_IMMUTABLE_CONFLICT',409);
      this.native.consumerScope(pending.native_binding);
      const bytes = Buffer.byteLength(canonical(pending));
      const assigned = await this.assignedSession(d.principal_id, d.processed_event_id);
      check(assigned === undefined || assigned === sessionId, 'D_SESSION_CONFLICT', 409);
      this.reserve(bytes,429,backgroundWork(d));
      await this.bindSession(d,sessionId);
      const now = Date.now();
      // Age bounds requests. A finished errand is a fact the main agent still has to learn after its conversation's
      // current run ends, however long that run takes; only the native replay window bounds it.
      const app=d.content.app_event as {kind?:unknown;tree_stop?:unknown;native_completion?:unknown}|undefined;
      const errandResult = d.origin === 'device_observation' && app?.kind === 'errand_result' ||
        d.source.channel==='background_scheduled'&&app?.kind==='capability_result'&&(app.tree_stop!==undefined||app.native_completion!==undefined);
      const record: Admission = {principal_id: d.principal_id, session_id: sessionId,
        processed_event_id: d.processed_event_id, payload_sha256: hash, arrival_seq: ++this.arrival,
        state: 'pending', idempotency_key: `paios:${key}`, created_at_ms: now,
        deadline_ms: now + (errandResult ? this.policy.native_idempotency_retention_ms : this.policy.max_event_age_ms), policy_version: this.policy.policy_version};
      await this.publish('admission-inputs', key, pending);
      await this.writeAdmissionRecord(key, record);
      const entry:AdmissionEntry = {native_binding:pending.native_binding,record,d:pending.d,skill:pending.skill,context:pending.context,voice_confirmation:pending.voice_confirmation,bytes};
      this.entries.set(key, entry);
      if(this.sessions.has(executionLane(entry)))this.callStage(entry,'brain_session_wait');
      this.pump(sessionId);
      return {...record};
    });
  }
  private callStage(entry:AdmissionEntry,stage:string,native?:NativeRun):void {
    const turn=entry.d.content.app_event as {kind?:string;call_id?:string;turn?:number;route?:string;handoff?:unknown}|undefined;
    if(turn?.kind==='voice_turn')emitRuntimeEvent({call_stage:stage,
      ...(stage==='brain_native_accepted'&&turn.route==='handoff'?{voice_call_stage:'handoff_dispatched',handoff:turn.handoff}:{}),
      call_id:turn.call_id,turn:turn.turn,
      processed_event_id:entry.d.processed_event_id,session_id:entry.record.session_id,run_id:native?.run_id,
      native_status:native?.status,admission_elapsed_ms:Date.now()-entry.record.created_at_ms,at:Date.now()});
  }
  private pump(session: string,lane?:string): void {
    if (this.closed) return;
    for (const [holderLane, holderKey] of this.sessions) {
      const holder = this.entries.get(holderKey);
      if (holder && (holder.record.session_id === session || holderLane === lane) && !holder.record.run_id &&
          holder.record.state === 'reconcile_required' && !this.executing.has(holderKey) && Date.now() >= holder.record.deadline_ms)
        this.start(holderKey, holder);
    }
    const candidates = [...this.entries.entries()].filter(([, entry]) => (entry.record.session_id === session || executionLane(entry)===lane) &&
      ['pending', 'retryable'].includes(entry.record.state) && !this.unsentCancel(entry) && !this.sessions.has(executionLane(entry)));
    candidates.sort((a, b) => Number(b[1].d.origin === 'explicit_user_prompt') -
      Number(a[1].d.origin === 'explicit_user_prompt') || a[1].record.arrival_seq - b[1].record.arrival_seq);
    for (const [key, entry] of candidates) if (!this.sessions.has(executionLane(entry)) &&
      (!entry.d.replaces_processed_event_id || ![...this.entries.values()].some(p => p.d.processed_event_id === entry.d.replaces_processed_event_id && !terminal.has(p.record.state))))
      this.start(key, entry);
  }
  // A provably unsent D with a cancel intent is finished by its cancel owner and never started.
  private unsentCancel(entry: AdmissionEntry): boolean {
    return entry.record.cancel_requested_at_ms !== undefined && !entry.record.run_id &&
      ['pending', 'retryable'].includes(entry.record.state);
  }
  private start(key: string, entry: AdmissionEntry): void {
    if (this.closed || !this.nativeReady || !this.executing.has(key) && this.unsentCancel(entry)) return;
    if (this.executing.has(key)) {
      if (['retryable', 'reconcile_required'].includes(entry.record.state)) this.reentries.add(key);
      return;
    }
    if(!entry.record.run_id&&['pending','retryable'].includes(entry.record.state)&&this.paidAdmission&&!this.paidAdmission(entry))return;
    const owner = entry.record.conversation_released?undefined:this.sessions.get(executionLane(entry));
    if (owner !== undefined && owner !== key) return;
    if(!entry.record.conversation_released)this.sessions.set(executionLane(entry), key);
    const work = this.execute(key, entry).catch(async error => {
      if (terminal.has(entry.record.state)) return;
      if (!this.closed && !entry.record.run_id && !await this.readAttempt(key).catch(() => ({uncertain: true}))) {
        entry.record.retry_reason = error instanceof ContractError ? error.code : 'pre_submit_failed';
        await this.finish(key, entry, 'failed').catch(() => {entry.record.state = 'reconcile_required'; this.emitState(entry);});
        return;
      }
      entry.record.state = 'reconcile_required'; this.emitState(entry);
    }).finally(async () => {
      if(!terminal.has(entry.record.state))this.emitState(entry);
      this.executing.delete(key);
      if (this.reentries.delete(key) && ['retryable', 'reconcile_required'].includes(entry.record.state)) this.start(key, entry);
      if (!this.sessions.has(executionLane(entry)) && entry.record.state !== 'retryable') this.pump(entry.record.session_id,executionLane(entry));
    });
    this.executing.set(key, work);
    this.owned.add(work);
    void work.then(() => this.owned.delete(work));
  }
  private async execute(key: string, entry: AdmissionEntry): Promise<void> {
    const {record, d, skill} = entry;
    if(record.run_id)await this.runOwner?.(entry);
    if (!record.run_id) {
      const {scope}=entry.native_binding;
      const input = await nativeRunInput(d, this.storage, entry.voice_confirmation ?? null,
        scope==='care'||scope==='build'?runScope(d):scope);
      // Hermes has no non-creating lookup by Idempotency-Key: a replay of a never-accepted D would start
      // a cancelled request. With a cancel intent only one explicit reconcile authorizes one same-key replay.
      let explicit = this.explicitReplays.delete(key);
      let progress = await this.readAttempt(key);
      const completion=(d.content.app_event as {native_completion?:{key:string;unit:string}}|undefined)?.native_completion;
      if(completion&&!progress?.uncertain){
        const original=(await this.read<NativeCompletion>('native-completion-events',completion.key))!;
        if((await this.loadRecord(this.key(original.principal_id,original.session_id,original.origin_processed_event_id)))?.cancel_requested_at_ms!==undefined||
          await this.hooksForBinding(entry.native_binding).completionSeen(entry.native_binding.requested_session_id,completion.unit)){
          record.retry_reason='completion_no_longer_needed';await this.finish(key,entry,'cancelled');return;
        }
      }
      let native: NativeRun;
      while (true) {
        record.attempt_count = (progress?.count ?? 0) - (progress?.unsent ? 1 : 0);
        const uncertainExpired = this.uncertainExpiredReason(record, progress);
        if (record.cancel_requested_at_ms !== undefined && (!progress?.uncertain || uncertainExpired)) {
          record.retry_reason = uncertainExpired ?? 'cancelled_before_send'; delete record.next_attempt_at_ms;
          await this.finish(key, entry, 'cancelled'); return;
        }
        if (record.cancel_requested_at_ms !== undefined && !explicit) {
          record.state = 'reconcile_required'; record.retry_reason ??= 'acceptance_unknown'; return;
        }
        // Earlier unknown acceptance is never cleared by a later pre-handler draining refusal; once retention or deadline
        // expires it cannot safely replay and must release the conversation lane.
        if (uncertainExpired) {
          record.retry_reason = uncertainExpired; await this.finish(key, entry, 'expired'); return;
        }
        if (progress?.unsent && !progress.uncertain) {
          record.retry_reason = progress.unsent.local_unsent_reason;
          await this.finish(key, entry, record.retry_reason === 'cancelled_before_send' ? 'cancelled' : 'expired'); return;
        }
        if (!progress?.uncertain && Date.now() >= record.deadline_ms) {
          record.retry_reason = 'deadline_exhausted'; await this.finish(key, entry, 'expired'); return;
        }
        const retry = this.policy.native_retry;
        if (progress?.uncertain && (retry || progress.rejection)) {
          const backoff = retry ? Math.min(retry.max_backoff_ms,
            retry.initial_backoff_ms * 2 ** Math.min(progress.count - 1, 30)) : 0;
          const next = Math.max(progress.at_ms + backoff, progress.rejection?.next_at_ms ?? 0);
          await this.pause(Math.min(Math.max(0, next - Date.now()), Math.max(0, record.deadline_ms - Date.now()),
            Math.max(0, progress.first_at_ms + this.policy.native_idempotency_retention_ms - Date.now())));
          if (this.closed) return;
          if (Date.now() < next || Date.now() >= record.deadline_ms ||
              Date.now() >= progress.first_at_ms + this.policy.native_idempotency_retention_ms) continue;
        }
        if (progress && !progress.uncertain) {
          record.state = 'retryable'; record.next_attempt_at_ms = progress.rejection!.next_at_ms;
          if (Date.now() - progress.first_at_ms >= this.policy.native_idempotency_retention_ms ||
              (retry && progress.count >= retry.max_attempts)) {
            record.retry_reason = retry && progress.count >= retry.max_attempts ? 'attempts_exhausted' : 'retention_exhausted';
            await this.finish(key, entry, record.retry_reason === 'attempts_exhausted' ? 'failed' : 'expired');
            return;
          }
          record.retry_reason = 'native_not_accepted';
          await this.pause(Math.min(Math.max(0, progress.rejection!.next_at_ms - Date.now()),
            Math.max(0, record.deadline_ms - Date.now()),
            Math.max(0, progress.first_at_ms + this.policy.native_idempotency_retention_ms - Date.now())));
          if (this.closed) return;
          const wokeAt = Date.now();
          if (wokeAt < progress.rejection!.next_at_ms || wokeAt >= record.deadline_ms ||
              wokeAt >= progress.first_at_ms + this.policy.native_idempotency_retention_ms) continue;
        }
        // Execution consumes the producer-owned authorization frozen before admission.
        const body = {...input, instructions:entry.native_binding.instructions, session_id:entry.native_binding.requested_session_id,
          ...(backgroundWork(d) ? {turn_budget: 'background' as const} : {})};
        const count = (progress?.count ?? 0) + 1;
        await this.hooksForBinding(entry.native_binding).reserve(key,body.session_id,body.input,this.childRoot(entry));
        const attemptKey = this.attemptKey(key, count);
        await this.publish('run-attempts', attemptKey, {at_ms: Date.now(), idempotency_key: record.idempotency_key,
          ...(count > 1 ? {prior_uncertain: progress!.uncertain} : {})});
        record.attempt_count = count;
        if (this.closed) {record.state = 'reconcile_required'; record.retry_reason = 'acceptance_unknown'; return;}
        // Preparation can cross an eligibility boundary during real filesystem sync; it is not a send.
        // The cancel intent is read synchronously with the send decision: no await separates them.
        const preparedAt = Date.now();
        const unsentReason = record.cancel_requested_at_ms !== undefined && !(progress?.uncertain && explicit) ? 'cancelled_before_send' :
          preparedAt >= record.deadline_ms ? 'deadline_exhausted' :
          progress && preparedAt >= progress.first_at_ms + this.policy.native_idempotency_retention_ms ? 'retention_exhausted' : undefined;
        if (unsentReason) {
          await this.publish('run-attempt-results', attemptKey, {at_ms: preparedAt, local_unsent_reason: unsentReason});
          record.attempt_count = count - 1;
          record.retry_reason = progress?.uncertain
            ? (unsentReason === 'deadline_exhausted' ? 'uncertain_deadline_exhausted' : unsentReason === 'retention_exhausted' ? 'uncertain_retention_expired' : 'prior_acceptance_unknown')
            : unsentReason;
          if (progress?.uncertain && unsentReason === 'cancelled_before_send') record.state = 'reconcile_required';
          else await this.finish(key, entry, unsentReason === 'cancelled_before_send' ? 'cancelled' : 'expired');
          return;
        }
        record.state = 'submitting'; delete record.next_attempt_at_ms; delete record.retry_reason; explicit = false;
        try {
          // The frozen platform binding selects the authenticated native profile before construction.
          this.callStage(entry,'brain_native_submit');
          native = await this.native.create(body, record.idempotency_key, this.createAbort.signal,this.native.consumerScope(entry.native_binding));
          this.assertNativeBinding(entry,native);
          this.callStage(entry,'brain_native_accepted',native);
          break;
        } catch (error) {
          if (!(error instanceof NativeNotAcceptedError)) {
            record.state = 'reconcile_required'; record.retry_reason = 'acceptance_unknown';
            progress = await this.readAttempt(key);
            if (!retry || count >= retry.max_attempts || this.closed) return;
            continue;
          }
          const now = Date.now();
          const backoff = retry ? Math.min(retry.max_backoff_ms,
            retry.initial_backoff_ms * 2 ** Math.min(count - 1, 30)) : 0;
          await this.publish('run-attempt-results', attemptKey, {at_ms: now, code: error.nativeCode,
            retry_after_ms: error.retryAfterMs, next_at_ms: now + Math.max(backoff, error.retryAfterMs)});
          progress = await this.readAttempt(key);
          record.state = progress!.uncertain ? 'reconcile_required' : 'retryable';
          record.retry_reason = progress!.uncertain ? 'prior_acceptance_unknown' : 'native_not_accepted';
          record.next_attempt_at_ms = progress!.rejection!.next_at_ms;
          // A definitive refusal leaves the D unaccepted; the loop head applies an intent that arrived in flight.
          if (record.cancel_requested_at_ms !== undefined) continue;
          if (!retry || this.closed || progress!.uncertain && count >= retry.max_attempts) return;
        }
      }
      // The existing sequence authority orders committed native bindings, not queue priority.
      let bound = await this.readRunBinding(key);
      if(bound)check(bound.run_id===native.run_id&&bound.session_id===record.session_id&&
        canonical(bound.native_binding)===canonical(entry.native_binding),'NATIVE_RUN_BINDING_CONFLICT',409);
      if(native.session_id)await this.hooksForBinding(entry.native_binding).accepted(key,native.session_id);
      bound ??= await this.writeRunBinding(key, record.principal_id,
        {run_id: native.run_id, session_id: record.session_id,native_binding:entry.native_binding, run_order: ++this.arrival});
      if (bound.run_order !== undefined) record.run_order = bound.run_order;
      await this.hooksForBinding(entry.native_binding).rootRun(key,bound.run_id);
      record.run_id = bound.run_id; record.state = 'accepted';
      await this.runOwner?.(entry);
      this.emitState(entry);
      if(!NATIVE_TERMINAL_STATUSES.has(native.status)) {
        record.state='running';this.emitState(entry);
      }
    }
    const bound=await this.readRunBinding(key);
    check(bound?.run_id===record.run_id&&bound.session_id===record.session_id&&
      canonical(bound.native_binding)===canonical(entry.native_binding),'NATIVE_RUN_BINDING_CONFLICT',409);
    let approvalState=canonical([null,[],null]),seq=-1;
    const applyRun=async(native:NativeRun,fromStream=false)=>{
      // Native final-response and memory receipts are enriched by its authoritative GET.
      if(NATIVE_TERMINAL_STATUSES.has(native.status)){
        const amendments=(d.content.app_event as {kind?:string}|undefined)?.kind==='voice_turn'&&entry.native_binding.scope==='owner'&&
          (await this.pendingAmendments(d.principal_id,native.run_id)).some(intent=>intent.status==='queued'||intent.status==='unknown');
        if(fromStream||amendments)
          native=await this.native.status(record.run_id!,this.native.consumerScope(entry.native_binding),undefined,amendments?true:undefined);
      }
      this.assertNativeBinding(entry,native);
      if(native.session_id)await this.hooksForBinding(entry.native_binding).accepted(key,native.session_id);
      const released=native.turn_exit_reason==='delegation_waiting'&&!NATIVE_TERMINAL_STATUSES.has(native.status)&&!record.conversation_released;
      if(released){
        await this.writeConversationRelease(key,record.principal_id,record.run_id!);record.conversation_released=true;
        if(this.sessions.get(executionLane(entry))===key)this.sessions.delete(executionLane(entry));this.pump(record.session_id,executionLane(entry));
      }
      const next=canonical([native.approval??null,native.approval_results??[],native.turn_exit_reason==='delegation_waiting'?native.output??null:null]);
      if(next!==approvalState||released){this.emitState(entry,native);approvalState=next;}
      if(NATIVE_TERMINAL_STATUSES.has(native.status)){
        await this.finish(key,entry,['interrupted','canceled'].includes(native.status)?'cancelled':native.status as Terminal['status'],native);
      }else if(record.state!=='running'){record.state='running';this.emitState(entry);}
    };
    while(!this.closed&&!terminal.has(record.state)){
      if(record.cancel_requested_at_ms!==undefined&&!this.stopsSent.has(key))await this.stop(key,record);
      if(this.closed)break;
      const abort=new AbortController();
      const stream=this.native.events(record.run_id!,async event=>{
        seq=event.event==='replay.truncated'?event.oldest_retained_seq!-1:event.seq!;
        if(event.run)await applyRun(event.run,true);
        else if(event.event.startsWith('run.')&&NATIVE_TERMINAL_STATUSES.has(event.event.slice(4)))
          await applyRun(await this.native.status(record.run_id!,this.native.consumerScope(entry.native_binding)));
        this.emitEvent(entry,event);
      },abort.signal,seq,this.native.consumerScope(entry.native_binding));
      this.eventStreams.set(key,{run_id:record.run_id!,abort,work:stream});
      try {await stream;} catch(error){if(!this.closed&&!abort.signal.aborted)this.eventError?.(error);}
      this.eventStreams.delete(key);
      if(this.closed||terminal.has(record.state))break;
      // EOF is a transport observation. Only the same native authority can settle the run.
      record.state='reconcile_required';this.emitState(entry);
      try {
        const recovered=await this.native.status(record.run_id!,this.native.consumerScope(entry.native_binding));
        await applyRun(recovered);
        if(recovered.activity_events)this.emitEvent(entry,{event:'run.snapshot',run_id:record.run_id!,timestamp:Date.now()/1000,run:recovered,activity_events:recovered.activity_events});
      }
      catch(error){if(!this.closed)this.eventError?.(error);}
      if(!this.closed&&!terminal.has(record.state))await this.pause(Math.max(NATIVE_STREAM_RECONNECT_MIN_MS,this.policy.poll_interval_ms));
    }
  }

  private async finish(key: string, entry: AdmissionEntry, status: Terminal['status'], native?:NativeRun): Promise<void> {
    try {
      await this.finalize(key,entry,native,status);
    } finally {
      if (terminal.has(entry.record.state)) {
        if (this.sessions.get(executionLane(entry)) === key) this.sessions.delete(executionLane(entry));
        this.pump(entry.record.session_id,executionLane(entry));
      }
    }
  }
  private finalize(key:string,entry:AdmissionEntry,native?:NativeRun,status?:Terminal['status']):Promise<void> {
    const session=entry.record.session_id;
    const priorDelivery=this.terminalDeliveries.get(session)??Promise.resolve();
    const priorSeal=this.terminalSeals.get(session)??Promise.resolve();
    const releaseSeal=Promise.withResolvers<void>();
    const sequence=status?++this.arrival:undefined;
    const recorded=(async()=>{
      if(!status)return;
      const work=await this.resolveWork(),existing=await this.readRunTerminal(key,work,undefined,false);
      const order=existing?existing.seal_order:sequence;
      await this.writeRunTerminal(key,entry.record.principal_id,{status,run_id:entry.record.run_id??null,...(order!==undefined?{seal_order:order}:{}),
        ...(entry.record.retry_reason?{admission_reason:entry.record.retry_reason}:{}),...(native?{native}:{})},work);
      entry.record.state=status;
      if(entry.record.run_id)await this.hooksForBinding(entry.native_binding).rootEnded(key,status)
        .catch(error=>{this.workersRecovered=false;this.eventError?.(error);});
      this.emitState(entry,native);
    })();
    const prepared=Promise.all([priorSeal,recorded]);
    const sealed=prepared.then(()=>releaseSeal.promise);
    const sealSlot=priorSeal.then(()=>releaseSeal.promise);
    this.terminalSeals.set(session,sealSlot);
    const output=prepared.then(async()=>{
      for(let attempt=0;;attempt++){
        let ready:Promise<void>|undefined,stale=false;
        try {
          stale=this.outputReplayExpired(entry.record,native);
          if(!stale)await this.nativeGate;
          if(this.closed)return;
          const result=await this.terminalOwner?.(structuredClone(entry),native?structuredClone(native):undefined,stale,priorDelivery);
          if(this.entries.has(key)){
            this.deliveringWork.set(key,entry);
            this.entries.delete(key);this.explicitReplays.delete(key);this.stopsSent.delete(key);
          }
          releaseSeal.resolve();
          await Promise.all([priorDelivery,result?.delivered]);
          await this.storage.removePending(key);
          this.deliveringWork.delete(key);
          this.workOwner?.(entry.d.principal_id);
          return;
        } catch(error) {
          if(this.closed)return;
          if(stale)this.eventError?.(error);
          ready=this.terminalRetryReady?.(entry,error);
          await this.pause(ready??Math.min(30000,Math.max(NATIVE_STREAM_RECONNECT_MIN_MS,this.policy.poll_interval_ms)*2**Math.min(attempt,5)));
          if(this.closed)return;
        }
      }
    },()=>{}).finally(()=>releaseSeal.resolve());
    const ordered=priorDelivery.then(()=>output);
    this.terminalDeliveries.set(session,ordered);
    this.owned.add(output);void output.then(()=>this.owned.delete(output));
    void ordered.then(()=>{if(this.terminalDeliveries.get(session)===ordered)this.terminalDeliveries.delete(session);});
    void sealSlot.then(()=>{if(this.terminalSeals.get(session)===sealSlot)this.terminalSeals.delete(session);});
    return sealed;
  }
  private async cancelUnsent(key: string, entry: AdmissionEntry): Promise<void> {
    entry.record.retry_reason = 'cancelled_before_send'; delete entry.record.next_attempt_at_ms;
    await this.finish(key, entry, 'cancelled');
  }
  private async stop(key: string, record: Admission): Promise<void> {
    this.stopsSent.add(key);
    // A failed stop remains durable and is retried when the native stream reconnects.
    try {
      const entry=this.entries.get(key)!,bound=await this.readRunBinding(key);
      check(bound&&bound.run_id===record.run_id&&bound.session_id===record.session_id&&
        canonical(bound.native_binding)===canonical(entry.native_binding),'NATIVE_RUN_BINDING_CONFLICT',409);
      await this.native.cancel(record.run_id!,this.native.consumerScope(entry.native_binding));
    }
    catch { this.stopsSent.delete(key); }
  }
  find(runId: string, sessionId?: string, includeDelivery=false): AdmissionEntry | undefined {
    const candidates=includeDelivery?[...this.entries.values(),...this.deliveringWork.values()]:[...this.entries.values()];
    const entry = candidates.find(e => e.record.run_id === runId && (sessionId===undefined||e.record.session_id === sessionId));
    return entry ? structuredClone(entry) : undefined;
  }
  /** The turn snapshot of a live run, read by the native memory provider at the start of that turn. */
  turnContext(runId:string):string {
    return [...this.entries.values()].find(entry=>entry.record.run_id===runId)?.context??'';
  }
  findHarnessRun(runId:string,requestedSessionId:string,idempotencyKey?:string):AdmissionEntry|undefined {
    const live=[...this.entries.values()].filter(e=>!terminal.has(e.record.state));
    const entry=live.find(e=>e.record.run_id===runId&&this.matchesNativeSession(e,requestedSessionId))??
      live.find(e=>e.record.state==='submitting'&&!e.record.run_id&&idempotencyKey!==undefined&&
        e.record.idempotency_key===idempotencyKey&&e.native_binding.requested_session_id===requestedSessionId);
    return structuredClone(entry);
  }
  async modelUsageSource(runId:string,sessionId:string):Promise<AdmissionEntry|undefined> {
    const bound=runId?this.find(runId):undefined;
    if(bound)return this.matchesNativeSession(bound,sessionId)?bound:undefined;
    // Preserve an in-flight submission across I/O, but prefer the requested run's durable binding.
    const pending=[...this.entries.values()].filter(entry=>this.matchesNativeSession(entry,sessionId)&&
      !entry.record.run_id&&entry.record.state==='submitting');
    const submitting=pending.length===1?structuredClone(pending[0]):undefined;
    if(runId){
      const found=await this.findRunKeyByRunId(runId);
      if(found){
        const work=await this.resolveWork(),slot=found.row?{row:found.row}:{row:work?.getByWorkId(runWorkId(found.key))};
        const entry=await this.hookEntry(found.key,slot),native=(await this.readRunTerminal(found.key,work,slot))?.native;
        if(entry&&native?.session_id)entry.native_session_id=native.session_id;
        return entry&&this.matchesNativeSession(entry,sessionId)?entry:undefined;
      }
    }
    return submitting;
  }
  async taskTargets(principal:string,runId?:string) {
    await this.initialize();
    const entries=[...this.entries.values()].filter(e=>e.record.principal_id===principal&&e.record.run_id&&
      (!runId||e.record.run_id===runId)&&!terminal.has(e.record.state));
    if(runId){
      const found=await this.findRunKeyByRunId(runId);
      if(found&&!entries.some(entry=>entry.record.run_id===found.binding.run_id)){
        const entry=await this.hookEntry(found.key,found.row?{row:found.row}:undefined);
        if(entry?.d.principal_id===principal)entries.push(entry);
      }
    }else{
      const owners=new Set<string>();
      for(const home of await this.runBindingHomes())for(const owner of await this.hooksForHome(home).liveChildOwners())owners.add(owner);
      const work=await this.resolveWork();
      for(const key of owners){
        const slot={row:work?.getByWorkId(runWorkId(key))};
        const binding=await this.readRunBinding(key,work,slot);
        if(!binding||entries.some(entry=>entry.record.run_id===binding.run_id))continue;
        const entry=await this.hookEntry(key,slot);
        if(entry?.d.principal_id===principal&&await this.hooksForBinding(binding.native_binding).liveChildren(key))entries.push(entry);
      }
    }
    return Promise.all(entries.map(async e=>{
      const owner=this.key(principal,e.record.session_id,e.d.processed_event_id),hooks=this.hooksForBinding(e.native_binding);
      const {children,complete}=await hooks.tree(owner);
      const state=terminal.has(e.record.state)?'unknown':e.record.state,stopRequested=e.record.cancel_requested_at_ms!==undefined;
      return {run_id:e.record.run_id!,session_id:e.record.session_id,processed_event_id:e.record.processed_event_id,
        state,root_status:e.record.state,stop_requested:stopRequested,complete,
        request:e.d.content,children,tree_version:digest({state,root_status:e.record.state,stop_requested:stopRequested,children,complete}),tree_status:'unknown' as const};
    }));
  }
  async pendingTreeStops() {
    await this.initialize();
    const entries:AdmissionEntry[]=[];
    for(const key of await this.listRunKeys('run-cancel-intents')){
      const entry=await this.hookEntry(key);
      if(entry?.record.run_id)entries.push(entry);
    }
    return entries;
  }
  private saveChildStop(work:WorkRecords,intent:ChildStopIntent):void {
    const {principal_id,processed_event_id,child_id,run_id}=intent;
    work.put({principal_id,job_id:workerWorkId(principal_id,processed_event_id,child_id),kind:'worker',
      origin_processed_event_id:processed_event_id,run_id,child_stop_intent:intent});
  }
  async childStopIntent(entry:AdmissionEntry,childId:string):Promise<ChildStopIntent> {
    const runId=entry.record.run_id!,principal=entry.d.principal_id;
    const {children}=await this.hooksForBinding(entry.native_binding).tree(
      this.key(principal,entry.record.session_id,entry.d.processed_event_id));
    const child=children.find(row=>row.child_id===childId);
    check(child,'CAPABILITY_STOP_TARGET_REQUIRED',403);
    const stopId=digest([principal,runId,childId,'stop']);
    const saved=await this.publish('run-child-stop-intents',stopId,{stop_id:stopId,principal_id:principal,run_id:runId,
      session_id:entry.record.session_id,processed_event_id:entry.d.processed_event_id,child_id:childId,
      native_session_id:child.parent_id?children.find(row=>row.child_id===child.parent_id)!.session_id:
        entry.native_binding.requested_session_id,profile:entry.native_binding.profile});
    const work=await this.resolveWork();
    if(work&&!work.readOnly)this.saveChildStop(work,saved);
    return saved;
  }
  private async readAmendment(key:string){
    return readAmendmentRecord(this.storage,key,await this.resolveWork());
  }
  private async writeAmendmentReceipt(intent:AmendmentIntent,receipt:AmendmentReceipt):Promise<AmendmentReceipt> {
    const queued=receipt.status==='queued',id=intent.amendment_id;
    const saved=await this.publish('run-amendment-receipts',queued?amendmentQueuedReceiptKey(id):id,receipt);
    const work=await this.resolveWork();
    if(work&&!work.readOnly)work.put(queued?amendmentRecord(intent,saved):amendmentRecord(intent,undefined,saved));
    return saved;
  }
  private async amendmentRows(work:WorkRecords|undefined,principal?:string,runId?:string):Promise<WorkRecord[]> {
    const rows=!work?[]:principal===undefined?work.listPendingAmendmentRecords():
      runId===undefined?work.listByKind(principal,'amendment'):work.findByRun(principal,runId,'amendment');
    if(work&&!work.readOnly&&this.amendmentsImported)return rows;
    const merged=new Map(rows.map(row=>[row.job_id,row]));
    for(const key of await this.storage.list('run-amendment-intents')){
      try{
        const row=await readAmendmentRecord(this.storage,key,work,true);
        if(row&&(principal===undefined||row.principal_id===principal)&&(runId===undefined||row.run_id===runId))merged.set(row.job_id,row);
      }catch(error){if(!corruptAmendment(error))throw error;}
    }
    return [...merged.values()];
  }
  async pendingAmendments(principal?:string,mainRun?:string) {
    if(mainRun!==undefined)await this.mutation;
    const work=await this.resolveWork(),global=principal===undefined&&mainRun===undefined;
    const pending:(AmendmentReceipt&{principal_id:string;session_id:string;text:string})[]=[];
    for(const row of await this.amendmentRows(work,principal,mainRun)){
      const intent=row.amendment_intent;
      if(!intent||global&&row.amendment_disposed||mainRun!==undefined&&(intent.target!=='main'||intent.run_id!==mainRun))continue;
      const receipt=await this.amendmentState(row);
      if(global&&(receipt.status==='processed'||receipt.status==='missed'&&
        (intent.target!=='main'||await this.readAdmissionRecord(intent.amendment_id,work)))){
        if(work&&!work.readOnly)work.update(row.principal_id,row.job_id,{amendment_disposed:true,
          ...(receipt.status==='processed'?{amendment_receipt:receipt}:{})});
        continue;
      }
      if(receipt.status!=='processed')pending.push({...receipt,principal_id:intent.principal_id,session_id:intent.session_id,text:intent.text});
    }
    return pending.sort((a,b)=>Number(a.target==='main')-Number(b.target==='main')||
      (a.target==='main'?a.run_id.localeCompare(b.run_id)||a.seq!-b.seq!:0));
  }
  private async amendmentState(row:WorkRecord):Promise<AmendmentReceipt> {
    const intent=row.amendment_intent!,done=row.amendment_receipt,queued=row.amendment_queued;
    if(intent.target==='main'){
      if(done?.status==='processed'||done?.status==='missed')return done;
      const end=await this.readRunTerminal(this.key(intent.principal_id,intent.target_session_id,intent.target_processed_event_id!));
      return mainAmendmentReceipt(intent,queued,end?.native?.unprocessed_amendment_ids);
    }
    const evidence=done?.status==='processed'?done:queued;
    const stopped=intent.child_id&&intent.target_processed_event_id?await this.hooksForBinding(intent.native_binding).childStopState(
      this.key(intent.principal_id,intent.target_session_id,intent.target_processed_event_id),intent.child_id):'live';
    return {amendment_id:intent.amendment_id,run_id:intent.run_id,processed_event_id:intent.processed_event_id,
      status:done?.status==='processed'?'processed':stopped==='terminal'?queued?'unknown':'missed':stopped==='unknown'?'unknown':queued?'queued':'unknown',
      ...(intent.child_id?{child_id:intent.child_id,seq:intent.seq!,target_native_session_id:intent.native_binding.requested_session_id}:
        evidence?.child_id?{child_id:evidence.child_id,seq:evidence.seq!}:{})};
  }
  /** Returns Yimi's next step when the steered child has already ended. */
  async recordAmendmentSteer(caller:AdmissionEntry,call:PublicCall&{tool_call_id:string;api_request_id:string|null;args:Record<string,unknown>},profile:NativeProfile):Promise<string|undefined> {
    const message=call.args.message;
    check(typeof message==='string','AMENDMENT_BINDING_REQUIRED',403);
    const markers=[...message.matchAll(/\[\[amendment_id:([a-f0-9]{64})\]\]/gu)];
    if(!markers.length){
      // The main agent steers its own children as often as it needs (owner 11-08); the target only has to be one.
      const childId=String(call.args.subagent_id),own=await this.sessionChild(caller,childId);
      check(own,'AMENDMENT_TARGET_REQUIRED',403);
      return await this.hooksForBinding(own.target.native_binding).childStopState(own.owner,childId)==='live'?undefined:childEnded+'要继续就重新派一个。';
    }
    await this.own(()=>this.serialized(async()=>{
      check(markers.length===1&&typeof call.args.subagent_id==='string','AMENDMENT_TARGET_REQUIRED',403);
      const amendmentId=markers[0]![1]!,row=await this.readAmendment(amendmentId),intent=row?.amendment_intent;
      check(row&&intent&&intent.principal_id===caller.d.principal_id&&intent.native_binding.profile===profile&&
        intent.target_processed_event_id&&intent.child_id===call.args.subagent_id&&intent.seq&&
        message===`${intent.text}\n[[amendment_id:${amendmentId}]]`,
        'AMENDMENT_BINDING_REQUIRED',403);
      const target=await this.hookEntry(this.key(intent.principal_id,intent.target_session_id,intent.target_processed_event_id));
      const childId=call.args.subagent_id as string;
      check(target&&target.record.run_id===intent.run_id&&await this.nativeChildIdentity(target,'',childId)===childId,
        'AMENDMENT_TARGET_REQUIRED',403);
      check(caller.native_binding.requested_session_id===target.native_binding.requested_session_id,'AMENDMENT_SESSION_REQUIRED',403);
      check(await this.hooksForBinding(target.native_binding).childStopState(this.key(intent.principal_id,intent.target_session_id,intent.target_processed_event_id),childId)==='live',
        'AMENDMENT_TARGET_STOPPED',409);
      check(!row.amendment_queued&&!row.amendment_receipt,
        'AMENDMENT_DELIVERY_UNKNOWN',409);
      await this.writeAmendmentReceipt(intent,{amendment_id:amendmentId,run_id:intent.run_id,
        processed_event_id:intent.processed_event_id,principal_id:intent.principal_id,status:'queued',child_id:childId,seq:intent.seq,
        session_id:call.session_id,task_id:call.task_id,turn_id:call.turn_id,api_request_id:call.api_request_id,tool_call_id:call.tool_call_id});
    }));
  }
  async reconcileAmendment(principal:string,_session:string,amendmentId:string):Promise<AmendmentReceipt> {
    const row=await this.readAmendment(amendmentId),intent=row?.amendment_intent;
    check(row&&intent&&intent.principal_id===principal,'AMENDMENT_NOT_FOUND',404);
    return this.amendmentState(row);
  }
  amend(source:ProcessedEvent,session:string):Promise<AmendmentReceipt|undefined>;
  amend(source:ProcessedEvent,session:string,runId:string,text:string,childId:string):Promise<AmendmentReceipt>;
  amend(source:ProcessedEvent,session:string,runId?:string,text?:string,childId?:string):Promise<AmendmentReceipt|undefined> {
    return this.own(async()=>{
      await this.initialize();
      return this.serialized(async()=>{
        check(!this.closed,'ADMISSION_CLOSED',503);
        const app=source.content.app_event as {kind?:string;call_id?:string;phase?:string;addressed_to_assistant?:boolean;selfcheck_result?:unknown}|undefined;
        const limit=source.source.channel==='background_scheduled'&&app?.kind==='capability_result'&&app.selfcheck_result!==undefined?
          this.policy.max_pending_bytes:32000;
        const main=runId===undefined;
        if(main&&(app?.kind!=='voice_turn'||!app.call_id||app.phase!=='handoff'||app.addressed_to_assistant===false))return;
        if(!main){
          id(runId);id(childId);check(typeof text==='string'&&text.length>0&&text.length<=limit,'AMENDMENT_INPUT_INVALID');
        }
        const grant=await ownerActionGrant(source,this.ownerOrigin,undefined,this.ownerConfirmation);
        if(main&&!grant.length)return;
        check(grant.length>0,'AMENDMENT_OWNER_REQUIRED',403);
        const amendmentId=main?this.key(source.principal_id,session,source.processed_event_id):
          digest({principal_id:source.principal_id,processed_event_id:source.processed_event_id,run_id:runId,child_id:childId});
        const prior=(main?undefined:await this.readAmendment(digest({principal_id:source.principal_id,
          processed_event_id:source.processed_event_id,run_id:runId})))??await this.readAmendment(amendmentId);
        let target:AdmissionEntry|undefined;
        let input=text!;
        if(main){
          if(!prior){
            if(await this.loadRecord(amendmentId))return; // A replay keeps its original admission.
            target=[...this.entries.values()].find(entry=>{
              const origin=entry.d.content.app_event as {kind?:string;call_id?:string}|undefined;
              return entry.d.principal_id===source.principal_id&&entry.d.device_id===source.device_id&&entry.record.session_id===session&&
                entry.native_binding.scope==='owner'&&entry.record.run_id&&!terminal.has(entry.record.state)&&
                origin?.kind==='voice_turn'&&origin.call_id===app!.call_id;
            });
            if(!target)return;
            runId=target.record.run_id!;
          }
          input='同一通电话里主人又说了下面这一轮，并入你正在办的事：\n'+(await nativeRunInput(source,this.storage,null,runScope(source,this.ownerConfirmation))).input;
          check(input.length<=limit,'AMENDMENT_INPUT_INVALID');
        }
        if(prior){check(prior.amendment_intent!.text===input,'ADMISSION_IMMUTABLE_CONFLICT',409);return this.amendmentState(prior);}
        target??=this.find(runId!);
        if(!target&&runId){
          const found=await this.findRunKeyByRunId(runId);
          if(found)target=await this.hookEntry(found.key,found.row?{row:found.row}:undefined);
        }
        check(target&&target.d.principal_id===source.principal_id,'AMENDMENT_TARGET_NOT_RUNNING',409);
        if(childId)check(await this.nativeChildIdentity(target,'',childId)===childId,'AMENDMENT_TARGET_REQUIRED',403);
        const work=await this.resolveWork(),rows=await this.amendmentRows(work,source.principal_id,runId);
        const seq=1+rows.reduce((last,{amendment_intent:row})=>row&&row.child_id===childId&&(!main||row.target==='main')?
          Math.max(last,row.seq??0):last,0);
        const intent:AmendmentIntent={native_binding:target.native_binding,amendment_id:amendmentId,principal_id:source.principal_id,session_id:session,
          target_session_id:target.record.session_id,target_processed_event_id:target.d.processed_event_id,run_id:runId!,seq,
          ...(main?{target:'main'}:{child_id:childId!}),
          processed_event_id:source.processed_event_id,text:input};
        check(target.record.processed_event_id!==source.processed_event_id,'AMENDMENT_SELF_TARGET',409);
        if(main)await this.bindSession(source,session);
        await this.publish('run-amendment-intents',amendmentId,intent);
        if(work&&!work.readOnly)work.put(amendmentRecord(intent));
        if(main){
          const result=await this.native.amendRun(intent.run_id,input,amendmentId,this.native.consumerScope(target.native_binding));
          const status=result==='queued'?'queued':'missed';
          const receipt:AmendmentReceipt={amendment_id:amendmentId,run_id:intent.run_id,processed_event_id:source.processed_event_id,target:'main',seq,status};
          return this.writeAmendmentReceipt(intent,receipt);
        }
        // The caller receives this durable intent and uses the native targeted child action.
        const stopped=await this.hooksForBinding(target.native_binding).childStopState(
          this.key(target.d.principal_id,target.record.session_id,target.d.processed_event_id),childId!);
        return {amendment_id:amendmentId,run_id:intent.run_id,child_id:childId!,seq,
          processed_event_id:source.processed_event_id,target_native_session_id:target.native_binding.requested_session_id,
          status:stopped==='terminal'?'missed' as const:stopped==='unknown'?'unknown' as const:'pending' as const};
      });
    });
  }
  get(principal: string, session: string, dId: string): Admission | undefined {
    const entry = this.entries.get(this.key(principal, session, dId));
    return entry ? {...entry.record} : undefined;
  }
  // Explicit inspection does not restore queues, schedule native status, or mutate pending storage.
  readOnly(principal: string, session: string, dId: string): Promise<Admission | undefined> {
    return this.own(() => this.loadRecord(this.key(principal,session,dId)));
  }
  readTerminal(principal:string,session:string,dId:string):Promise<NativeRun|undefined> {
    return this.own(async()=>(await this.readRunTerminal(this.key(principal,session,dId)))?.native);
  }
  getAsync(principal: string, session: string, dId: string): Promise<Admission | undefined> {
    return this.own(() => this.getAsyncOwned(principal, session, dId));
  }
  private async getAsyncOwned(principal: string, session: string, dId: string): Promise<Admission | undefined> {
    await this.initialize();
    const key = this.key(principal, session, dId);
    const record = this.entries.get(key)?.record ?? await this.loadRecord(key);
    return record ? {...record} : undefined;
  }
  reconcile(principal: string, session: string, dId: string): Promise<Admission> {
    return this.own(() => this.reconcileOwned(principal, session, dId));
  }
  private async reconcileOwned(principal: string, session: string, dId: string): Promise<Admission> {
    await this.initialize();
    const key = this.key(principal, session, dId);
    const entry = this.entries.get(key);
    if (!entry) {
      const record = await this.loadRecord(key);
      check(record, 'ADMISSION_NOT_FOUND', 404);
      return {...record};
    }
    if (entry.record.cancel_requested_at_ms !== undefined && !entry.record.run_id) this.explicitReplays.add(key);
    this.start(key, entry);
    return {...entry.record};
  }
  cancel(principal: string, session: string, dId: string): Promise<CancelReceipt> {
    return this.own(() => this.cancelOwned(principal, session, dId));
  }
  private async receipt(record: Admission): Promise<CancelReceipt> {
    if(record.run_id&&terminal.has(record.state)){
      const key=this.key(record.principal_id,record.session_id,record.processed_event_id);
      const binding=(await this.readRunBinding(key))!;
      if(record.state==='cancelled'||await this.hooksForBinding(binding.native_binding).liveChildren(key))
        return {status:'unknown',run_id:record.run_id,state:record.state};
    }
    return {status: record.state === 'cancelled' ? 'cancelled' : terminal.has(record.state) ? 'already_terminal' : 'cancel_requested',
      run_id: record.run_id ?? null, state: record.state};
  }
  private async cancelOwned(principal: string, session: string, dId: string): Promise<CancelReceipt> {
    await this.initialize();
    const key = this.key(principal, session, dId);
    const decision=await this.serialized(async () => {
      check(!this.closed, 'ADMISSION_CLOSED', 503);
      const entry = this.entries.get(key),record = entry?.record ?? await this.loadRecord(key);
      check(record, 'ADMISSION_NOT_FOUND', 404);
      if (record.cancel_requested_at_ms === undefined && (entry || record.run_id)) {
        // First durable intent wins; a failed write changes nothing and the D stays runnable.
        record.cancel_requested_at_ms = (await this.writeCancelIntent(key, record.principal_id, Date.now())).at_ms;
      }
      if (!entry || terminal.has(record.state)) return this.receipt(record);
      // Decided synchronously against execute()'s synchronous send decision.
      if (terminal.has(record.state)) return this.receipt(record);
      if (record.run_id) {
        return {entry};
      }
      const work = this.executing.get(key);
      const reconcileProgress = record.state === 'reconcile_required' ? await this.readAttempt(key) : undefined;
      const reconcileExpired = record.state === 'reconcile_required' ? this.uncertainExpiredReason(record, reconcileProgress) : undefined;
      const canFinishReconcile = record.state === 'reconcile_required' &&
        (!reconcileProgress?.uncertain || Boolean(reconcileExpired) || Date.now() >= record.deadline_ms);
      if ((this.unsentCancel(entry) || canFinishReconcile) && !work) {
        const settlement = canFinishReconcile ? (async () => {
          entry.record.retry_reason = reconcileExpired ?? 'cancelled_before_send'; delete entry.record.next_attempt_at_ms;
          await this.finish(key, entry, 'cancelled');
        })() : this.cancelUnsent(key, entry);
        this.executing.set(key, settlement);
        void settlement.then(()=>this.executing.delete(key),()=>this.executing.delete(key));
        return {entry,work:settlement};
      }
      else if (work) {
        for (const wake of this.pollWakeups) wake();
        // Before its send decision, execute observes the intent and settles without a native request.
        if (this.unsentCancel(entry) || canFinishReconcile) return {entry,work};
      }
      return this.receipt(record);
    });
    if('status' in decision)return decision;
    const {entry,work}=decision;
    if(work)await work;
    else if(entry.record.run_id){
      // A stop response alone does not release the barrier; status must confirm terminal.
      if(!this.stopsSent.has(key))await this.stop(key,entry.record);
      if(!this.stopsSent.has(key))this.eventStreams.get(key)?.abort.abort();
    }
    return this.receipt(entry.record);
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true; this.releaseNative(); this.createAbort.abort();
    for(const stream of this.eventStreams.values())stream.abort.abort();
    for (const wake of this.pollWakeups) wake();
    // Already owned requests/storage finish; accepted native runs continue remotely.
    this.closing = (async () => {
      while (this.owned.size) await Promise.allSettled([...this.owned]);
      this.readOnlyClosed = true; this.readOnlyWork?.close(); this.readOnlyWork = undefined;
    })();
    return this.closing;
  }
}
