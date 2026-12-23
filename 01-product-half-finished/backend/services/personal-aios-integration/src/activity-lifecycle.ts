import {check,ContractError,digest,ownerActionGrant,runScope,type ProcessedEvent} from './contracts.ts';
import type {Admission,AdmissionEntry,RunAdmission} from './admission.ts';
import {decodeNativeRun,type NativeClient,type NativeRun,type NativeRunEvent} from './hermes-client.ts';
import type {NativeRunBinding} from './owner-authority.ts';
import type {ActivityMutationAction} from './activity.ts';
import type {ActivitySource} from './activity-journal.ts';
import {ActivityView,type ActivityHistory} from './activity-history.ts';
import {PENDING_RESULTS_ENDED,type ActivityReferences} from './activity-references.ts';
import type {VoiceConfirmations} from './voiceprint/confirmation.ts';
import type {ErrandProgress,ErrandResult} from './runtime.ts';
interface ActivityLifecyclePorts {
  history:ActivityHistory;references:ActivityReferences;admission:RunAdmission;native:NativeClient;confirmations:VoiceConfirmations;
  ownerOrigin:(event:ProcessedEvent)=>Promise<ProcessedEvent|undefined>;refreshErrands:()=>Promise<void>;
  ownerWork:(tool:string)=>boolean;
}
/** Owns activity lifecycle observations; admission, native execution and receipts remain authoritative. */
export class ActivityLifecycle {
  private readonly ports:ActivityLifecyclePorts;
  private readonly missed=new WeakSet<ActivityView>();
  private ready:Promise<void>|undefined;
  private recovery:Promise<void>|undefined;
  constructor(ports:ActivityLifecyclePorts){this.ports=ports;}
  private get activityHistory(){return this.ports.history;}
  private get activityReferences(){return this.ports.references;}
  private get admission(){return this.ports.admission;}
  private get native(){return this.ports.native;}
  private get confirmations(){return this.ports.confirmations;}
  private get activities(){return this.activityHistory.views;}
  initialize():Promise<void> {return this.ready??=(async()=>{
    console.info(JSON.stringify({event:'ACTIVITY_JOURNAL_RECOVERY_STARTED'}));
    await this.activityHistory.initialize();
    console.info(JSON.stringify({event:'ACTIVITY_JOURNAL_RECOVERY_COMPLETED'}));
    console.info(JSON.stringify({event:'ACTIVITY_REFERENCE_RECOVERY_STARTED'}));
    this.recovery=this.activityReferences.recover().then(()=>{console.info(JSON.stringify({event:'ACTIVITY_REFERENCE_RECOVERY_COMPLETED'}));},error=>{
      this.ready=undefined;
      if(error instanceof ContractError&&error.code==='ADMISSION_CLOSED')
        console.info(JSON.stringify({event:'ACTIVITY_REFERENCE_RECOVERY_STOPPED',reason:'shutdown'}));
      else console.error('ACTIVITY_REFERENCE_RECOVERY_FAILED',error instanceof ContractError?error.code:'unavailable');
    });
  })().catch(error=>{this.ready=undefined;throw error;});}
  async close():Promise<void> {await this.ready;await this.recovery;}
  async nativeEvent(entry:AdmissionEntry,event:NativeRunEvent):Promise<void> {
    const activity=await this.activityFor(entry);
    if(activity)try {await this.projectActivityEvent(activity,event,'native_event');}
    catch(error){this.missed.add(activity);throw error;}
    if(['completed','failed','cancelled','expired'].includes(entry.record.state)&&!(activity&&this.missed.has(activity)))await this.settleActivity(activity,entry.record,event.run?.updated_at);
  }
  async terminal(entry:AdmissionEntry,native?:NativeRun):Promise<void> {
    const activity=await this.activityFor(entry);
    await this.ports.refreshErrands();
    if(entry.record.run_id)await this.admission.pendingEvents?.(entry.record.run_id);
    if(activity&&this.missed.has(activity)&&native?.activity_events?.length){
      for(const fact of native.activity_events)await this.projectActivityEvent(activity,fact,'native_snapshot');
      this.missed.delete(activity);
    }
    await this.settleActivity(activity,entry.record,native?.updated_at,true);
  }
  async eligible(entry:AdmissionEntry):Promise<boolean> {
    return runScope(entry.d,this.admission.ownerConfirmation)==='owner'&&!!entry.record.run_id&&
      !!(await ownerActionGrant(entry.d,this.ports.ownerOrigin,undefined,this.admission.ownerConfirmation)).length;
  }
  async errand(principal:string,origin:string,job:ErrandProgress|ErrandResult):Promise<void> {
    await this.initialize();
    for(const projection of this.activities.values())if(projection.principal===principal&&projection.processed===origin){
      await this.activityMutation(projection,'errand','errand',[job],Date.parse('finished_at' in job?job.finished_at:job.started_at));
      const record=await this.admission.readOnly(principal,projection.session,origin);
      if(record?.run_id)await this.activityReferences.refresh(projection,record.run_id);
    }
  }
  async childStopped(entry:AdmissionEntry,child:string):Promise<void> {
    const record=entry.record;
    if(!record.run_id||!await this.admission.nativeChildStopped(record.principal_id,record.session_id,record.processed_event_id,child))return;
    await this.initialize();
    const projection=this.activities.get(digest([record.principal_id,record.session_id,record.processed_event_id]));
    if(projection?.subagentState(child)==='unknown'){
      const native=await this.runActivity(projection,record.run_id,entry.native_binding);
      for(const fact of native.activity_events??[])if(fact.event==='subagent.complete'&&fact.subagent_id===child&&fact.status==='interrupted')
        await this.projectActivityEvent(projection,fact,'native_snapshot');
    }
  }
  async reconcile():Promise<void> {
    await this.initialize();
    const skipped={missing_admission:0,not_eligible:0,waiting_confirmation:0,incomplete_source:0,missing_run:0};
    // A settled card changes only through a late fact, which reaches it through its references, never through maintenance.
    for(const projection of this.activities.values())if(!projection.inert)try {
      const record=await this.admission.readOnly(projection.principal,projection.session,projection.processed);
      if(!projection.card){
        const entry=record?.run_id&&await this.admission.hookEntry(digest({principal_id:projection.principal,
          session_id:projection.session,processed_event_id:projection.processed}));
        if(!entry){projection.events=[];projection.replay=undefined;projection.inert=true;skipped.missing_admission++;continue;}
        if(!await this.eligible(entry)){skipped.not_eligible++;continue;}
      }
      let saved=projection.snapshot();
      if(saved?.final&&!saved.packet.card.completed_at&&record?.run_id){
        await this.activityReferences.refresh(projection,record.run_id);saved=projection.snapshot();
      }
      if(saved?.final&&!saved.packet.card.completed_at&&saved.source_incomplete)skipped.incomplete_source++;
      if(saved?.final&&!saved.packet.card.completed_at&&!saved.source_incomplete&&
        (record?.run_id?saved.items.length>0&&saved.items.every(item=>item.state==='succeeded'):
          !saved.items.some(item=>item.state==='running'||item.state==='waiting'))){
        if(this.confirmations.list(projection.principal).some(card=>card.processed_event_id===projection.processed))skipped.waiting_confirmation++;
        else await this.activityMutation(projection,'reconciliation','settle',[saved.final,saved.final_at_ms]);
      }
      if(!record?.run_id){if(projection.card&&['running','waiting'].includes(projection.card.state))skipped.missing_run++;continue;}
      if(['completed','failed','cancelled','expired'].includes(record.state)){
        const native=await this.admission.readTerminal(projection.principal,projection.session,projection.processed);
        await this.reconcileActivity(projection,record.run_id).catch(async error=>{
          // Unreachable Hermes may still have a live child: retry next tick. Any answer we cannot use settles from the durable terminal.
          if(!(error instanceof ContractError)||/^HERMES_HTTP_5/u.test(error.code))throw error;
          console.error('ACTIVITY_RECONCILE_FAILED',error);await this.activityMutation(projection,'reconciliation','endRunningChildren',[native?.updated_at===undefined?undefined:native.updated_at*1000]);
        });
        await this.settleActivity(projection,record,native?.updated_at);
      }else {
        await this.reconcileActivity(projection,record.run_id);
        await this.activityReferences.refresh(projection,record.run_id);
      }
    }catch(error){console.error('ACTIVITY_RECONCILE_FAILED',error);}
    await this.activityHistory.writes;
    if(Object.values(skipped).some(Boolean))console.info(JSON.stringify({event:'ACTIVITY_RECOVERY_SKIPPED',...skipped}));
  }
  /** Hermes keeps a settled run's status only for a while; afterwards the admission's durable terminal snapshot is its record. */
  private async runActivity(projection:ActivityView,run:string,binding:NativeRunBinding):Promise<NativeRun> {
    let native:NativeRun;
    try {native=await this.native.status(run,this.native.consumerScope(binding));}
    catch(error){
      const ended=error instanceof ContractError&&error.status===404?
        await this.admission.readTerminal(projection.principal,projection.session,projection.processed):undefined;
      if(!ended){if(projection.card)await this.activityMutation(projection,'executor_status','sourceAvailability',[false]);throw error;}
      native=decodeNativeRun(ended,binding.profile_home,run,binding.requested_session_id);
    }
    return native;
  }
  private async reconcileActivity(projection:ActivityView,run:string):Promise<void> {
    if(projection.isResolved)return;
    const binding=(await this.admission.getNativeBinding(projection.principal,projection.session,projection.processed))!;
    const native=await this.runActivity(projection,run,binding);
    const ended:{id:string;at:number}[]=[],stopped=new Set((native.activity_events??[]).filter(event=>event.event==='subagent.complete').map(event=>event.subagent_id));
    for(const event of native.activity_events??[])if(event.event==='subagent.start'&&event.child_session_id&&!stopped.has(event.subagent_id)&&
      ['running','unknown'].includes(projection.subagentState(event.subagent_id!)??'running')){
      const child=await this.native.session(event.child_session_id,this.native.consumerScope(binding)).catch(async error=>{
        if(projection.card)await this.activityMutation(projection,'child_session','sourceAvailability',[false]);throw error;
      });
      if(child.ended_at!==null)ended.push({id:event.subagent_id!,at:child.ended_at*1000});
      else if(projection.subagentState(event.subagent_id!)==='unknown')await this.activityMutation(projection,'child_session','childRunning',[event.subagent_id!]);
    }
    if(projection.card)await this.activityMutation(projection,'executor_status','sourceAvailability',[true]);
    if(projection.hasIncompleteSource&&native.activity_events)await this.projectActivityEvent(projection,{event:'run.snapshot',run_id:run,
      timestamp:native.updated_at??Date.now()/1000,activity_events:native.activity_events},'native_snapshot');
    else for(const event of native.activity_events??[])await this.projectActivityEvent(projection,event,'native_snapshot');
    for(const child of ended)if(projection.subagentState(child.id)==='running')await this.activityMutation(projection,'child_session','childEnded',[child.id,child.at]);
  }
  private toolEventOwnerWork(event:NativeRunEvent):boolean {
    if(event.event!=='tool.started')return true;
    const tool=(event as NativeRunEvent&{tool?:unknown}).tool;
    return typeof tool!=='string'||this.ports.ownerWork(tool);
  }
  private async projectActivityEvent(projection:ActivityView,event:NativeRunEvent,source:'native_event'|'native_snapshot'|'stop_callback'):Promise<void> {
    if(!['run.snapshot','replay.truncated','tool.started','tool.completed','tool.progress','subagent.start','subagent.complete','subagent.progress'].includes(event.event))return;
    const ownerWork=event.event==='run.snapshot'?(event.activity_events??[]).map(item=>this.toolEventOwnerWork(item)):this.toolEventOwnerWork(event);
    const args=Array.isArray(ownerWork)?(ownerWork.includes(false)?[event,ownerWork]:[event]):(ownerWork?[event]:[event,false]);
    await this.activityMutation(projection,source,'event',args,event.timestamp*1000);
    for(const fact of [event,...event.activity_events??[]])if(fact.event==='subagent.complete'&&fact.subagent_id&&fact.status==='interrupted'&&
      await this.admission.nativeChildStopped(projection.principal,projection.session,projection.processed,fact.subagent_id))
      await this.activityMutation(projection,'admission','confirmChildStopped',[fact.subagent_id,fact.timestamp*1000],fact.timestamp*1000);
  }
  async stopped(body:unknown):Promise<void> {
    const fact=body as {run_id:string;child_session_id:string;status:string;duration_ms:number};
    check(fact&&(['run_id','child_session_id'] as const).every(key=>typeof fact[key]==='string'&&fact[key].length>0)&&
      ['completed','failed','error','timeout','timed_out','interrupted'].includes(fact.status)&&Number.isSafeInteger(fact.duration_ms)&&fact.duration_ms>=0,'ACTIVITY_STOP_INVALID');
    await this.initialize();
    let projection:ActivityView|undefined;
    for(const current of this.activities.values())if((await this.admission.readOnly(current.principal,current.session,current.processed))?.run_id===fact.run_id){
      projection=current;break;
    }
    if(!projection)return;
    const binding=(await this.admission.getNativeBinding(projection.principal,projection.session,projection.processed))!;
    const native=await this.runActivity(projection,fact.run_id,binding);
    const starts=(native.activity_events??[]).filter(event=>event.event==='subagent.start'&&event.child_session_id);
    let start=starts.find(event=>event.child_session_id===fact.child_session_id);
    if(!start)for(const candidate of starts)if(['running','unknown'].includes(projection.subagentState(candidate.subagent_id!)??'')){
      if((await this.native.session(candidate.child_session_id!,this.native.consumerScope(binding))).id===fact.child_session_id){start=candidate;break;}
    }
    check(start,'ACTIVITY_CHILD_BINDING_REQUIRED',403);
    if(['running','unknown'].includes(projection.subagentState(start.subagent_id!)??''))await this.projectActivityEvent(projection,
      {...start,event:'subagent.complete',timestamp:start.timestamp+fact.duration_ms/1000,status:fact.status},'stop_callback');
  }
  private makeActivity(principal:string,session:string,processed:string):ActivityView {
    return this.activityHistory.view(principal,session,processed);
  }
  private activityMutation(view:ActivityView,source:ActivitySource,action:ActivityMutationAction,args:unknown[],atMs=Date.now()):Promise<void> {
    if(action==='endRunningChildren'&&!view.saved?.items.some(item=>item.kind==='subagent'&&item.state==='running'))return Promise.resolve();
    if(action==='confirmChildStopped'&&!['running','unknown'].includes(view.subagentState(args[0] as string)??''))return Promise.resolve();
    return this.activityHistory.mutate(view,source,action,args,atMs);
  }
  /** Every terminal observer loads pending errands before deciding whether the activity ended. */
  async settleActivity(activity:ActivityView|undefined,record:Admission,updatedAt?:number,errandsRefreshed=false):Promise<void> {
    if(!errandsRefreshed)await this.ports.refreshErrands();
    if(!activity)return;
    const at=updatedAt===undefined?activity.snapshot()?.final_at_ms??Date.now():updatedAt*1000;
    await this.activityMutation(activity,'admission','settle',[record.state,at],at);
    if(!record.run_id)return;
    await this.activityReferences.refresh(activity,record.run_id);
    // The run that could have continued a plain pending result is over: that result ends unknown.
    if(await this.activityReferences.pendingResults(activity.principal,record.run_id))
      await this.activityMutation(activity,'admission','settle',[record.state,at,PENDING_RESULTS_ENDED],at);
  }
  private async activityFor(entry:AdmissionEntry):Promise<ActivityView|undefined> {
    if(!await this.eligible(entry))return;
    const {principal_id,session_id,processed_event_id}=entry.record,key=digest([principal_id,session_id,processed_event_id]);
    // Keep the projection owner even if local restore fails; maintenance replays its native journal.
    if(!this.activities.has(key))this.makeActivity(principal_id,session_id,processed_event_id);
    await this.initialize();return this.activities.get(key);
  }
}
