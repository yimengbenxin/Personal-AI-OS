import {projectWorkItems} from './capability/activity-entry.ts';
import {check,digest} from './contracts.ts';
import type {ActivityJournalEvent} from './activity-journal-entry.ts';
import {safe} from './memory/timeline-entry.ts';
import type {NativeRunEvent} from './hermes-client-entry.ts';
import type {ErrandProgress,ErrandResult} from './runtime-entry.ts';
import {activityTitle} from './activity-title.ts';
import {aggregateReceipts} from './capability/capability-entry.ts';
import {activitySentence} from './capability/activity-entry.ts';
import {admitReceipt} from './capability/receipt.ts';
import type {ReceiptRecord} from './capability/capability-entry.ts';

export type ItemState='running'|'succeeded'|'failed'|'partial'|'cancelled'|'unknown'|'waiting';
export interface ActivityProgress {version:1;value:number;total:number}
export interface ActivityItem {
  id:string;kind:'subagent'|'errand'|'task';state:ItemState;summary:string;step_summary?:string;progress?:ActivityProgress;
  started_at:string;elapsed_ms:number;completed_at?:string;failure_reason?:string;
}
export interface ActivityCard {
  id:string;revision:number;state:ItemState|'partial';summary:string;step_summary?:string;progress?:ActivityProgress;
  summary_source:'agent_intent'|'subagent_goal'|'tool_status'|'generic';started_at:string;observed_at:string;
  last_progress_at:string;elapsed_ms:number;completed_at?:string;counts:Record<'total'|'running'|'succeeded'|'failed'|'cancelled',number>&{partial?:number;unknown?:number;waiting?:number};
  items:ActivityItem[];omitted_items:number;failure_reason?:string;
}
export interface ActivityUpdate {operation:'activity_update';session_id:string;processed_event_id:string;card:ActivityCard;ledger_seq?:number}
export const ACTIVITY_REPLAY_MS=10*60_000;
export type ActivityMutationAction='event'|'errand'|'settle'|'childRunning'|'childEnded'|'confirmChildStopped'|'endRunningChildren'|'sourceAvailability';
export interface ActivitySaved {packet:ActivityUpdate;items:ActivityItem[];final?:string;final_at_ms?:number;source_incomplete?:true;source_unavailable?:true;replay_at_ms?:number}
const publicLine=(text:string,limit:number)=>{
  const line=text.split(/[\r\n]/u)[0]!.trim();
  return safe(line)&&!/[\/\\`*\[\]<>]/u.test(line)?activityTitle(line,limit):'';
};
const failure=(status:string,state?:ItemState)=>['timeout','timed_out','expired'].includes(status)?'超时，结果未知':status==='partial'||state==='partial'?'有一步没成功':'这件事未办成';
const missingOutcome='子任务已结束，完成情况待核对';
/** Display projection only. Admission settles the run; the errand authority settles its jobs. */
export class ActivityProjection {
  card:ActivityCard|undefined;
  readonly items=new Map<string,ActivityItem>();
  readonly principal:string;readonly session:string;readonly processed:string;
  private readonly publish:(packet:ActivityUpdate)=>void;private readonly now:()=>number;private readonly passive:boolean;
  private final:string|undefined;private finalAt:number|undefined;private intent='';
  private sourceIncomplete=false;private sourceUnavailable=false;private replayingSnapshot=false;
  private readonly tools=new Map<string,{intent:string;progress?:ActivityProgress}>();private activeTool:string|undefined;
  private timer:ReturnType<typeof setTimeout>|undefined;private lastSent=0;
  private receiptRecords:ReceiptRecord[]=[];
  constructor(principal:string,session:string,processed:string,
    publish:(packet:ActivityUpdate)=>void,now:()=>number=Date.now,saved?:ActivitySaved,options:{passive?:boolean}={}){
    this.principal=principal;this.session=session;this.processed=processed;this.publish=publish;this.now=now;this.passive=options.passive===true;
    if(saved){this.card=structuredClone(saved.packet.card);this.final=saved.final;this.finalAt=saved.final_at_ms;this.sourceIncomplete=!!saved.source_incomplete;this.sourceUnavailable=!!saved.source_unavailable;
      for(const item of saved.items)this.items.set(item.id,structuredClone(item));
      if(this.card.summary_source==='agent_intent')this.intent=this.card.summary;}
  }
  private itemId(kind:string,source:string){return `i:${digest([this.principal,this.session,this.processed,kind,source])}`;}
  sourceAvailability(available:boolean):void {
    this.sourceUnavailable=!available;if(this.card)this.changed(new Date(this.now()).toISOString(),false);
  }
  event(event:NativeRunEvent,ownerWork:boolean|readonly boolean[]=true):void {
    if(this.card?.completed_at&&!this.receiptRecords.length&&!this.replayingSnapshot&&event.event!=='replay.truncated'&&
      !(event.event==='run.snapshot'&&this.sourceIncomplete)&&!(event.event==='subagent.complete'&&
      (this.subagentState(event.subagent_id!)==='unknown'||this.items.get(this.itemId('subagent',event.subagent_id!))?.failure_reason===missingOutcome)))return;
    if(event.event==='replay.truncated'){
      const at=new Date(event.timestamp*1000).toISOString();this.sourceIncomplete=true;
      this.card??={id:`a:${digest([this.principal,this.session,this.processed])}`,revision:0,state:'running',
        summary:'正在处理这件事',summary_source:'generic',started_at:at,observed_at:at,last_progress_at:at,elapsed_ms:0,
        counts:{total:1,running:1,succeeded:0,failed:0,cancelled:0},items:[],omitted_items:0};
      this.changed(at,true);return;
    }
    if(event.event==='run.snapshot'){
      const progressAt=this.card?.last_progress_at;
      this.sourceIncomplete=false;this.replayingSnapshot=true;
      for(const [key,item] of this.items)if(item.kind==='subagent')this.items.delete(key);
      this.intent='';this.tools.clear();this.activeTool=undefined;
      for(const [index,current] of (event.activity_events??[]).entries())
        this.event(current,Array.isArray(ownerWork)?ownerWork[index]??true:ownerWork);
      this.replayingSnapshot=false;
      if(this.card){
        const latest=Math.max(...(progressAt?[Date.parse(progressAt)]:[]),...(event.activity_events??[]).map(current=>current.timestamp*1000),
          ...[...this.items.values()].filter(item=>item.kind==='errand').map(item=>Date.parse(item.completed_at??item.started_at)));
        this.changed(new Date(this.now()).toISOString(),false,Number.isFinite(latest)?new Date(latest).toISOString():this.card.last_progress_at);
      }
      return;
    }
    if(!['tool.started','tool.completed','tool.progress','subagent.start','subagent.complete','subagent.progress'].includes(event.event))return;
    const at=new Date(event.timestamp*1000).toISOString(),
      started=!this.card&&(event.event==='subagent.start'||event.event==='tool.started'&&ownerWork!==false);
    if(event.event==='tool.started'&&event.tool_call_id){
      const tool={intent:publicLine(event.public_intent??'',48)};
      this.tools.set(event.tool_call_id,tool);this.activeTool=event.tool_call_id;this.intent=tool.intent;
    }
    if(event.event==='tool.progress'&&event.tool_call_id){
      const tool=this.tools.get(event.tool_call_id);
      if(tool){
        if(event.progress!==undefined&&event.total!==undefined&&event.total>0)tool.progress={version:1,value:event.progress,total:event.total};
        else delete tool.progress;
        this.activeTool=event.tool_call_id;this.intent=tool.intent;}
    }
    if(event.event==='tool.completed'&&event.tool_call_id){
      this.tools.delete(event.tool_call_id);
      if(this.activeTool===event.tool_call_id){this.activeTool=[...this.tools.keys()].at(-1);this.intent=this.tools.get(this.activeTool!)?.intent??this.intent;}
    }
    if(started)this.card={id:`a:${digest([this.principal,this.session,this.processed])}`,revision:0,state:'running',
      summary:'正在处理这件事',summary_source:'generic',started_at:at,observed_at:at,last_progress_at:at,elapsed_ms:0,
      counts:{total:1,running:1,succeeded:0,failed:0,cancelled:0},items:[],omitted_items:0};
    if(!this.card)return;
    if(event.event.startsWith('subagent.')){
      const key=this.itemId('subagent',event.subagent_id!);
      if(event.event==='subagent.start'&&!this.items.has(key))this.items.set(key,{id:key,kind:'subagent',state:'running',
        summary:publicLine(event.goal!,48)||'正在处理这件事',started_at:at,elapsed_ms:0});
      else if(event.event==='subagent.progress'){
        const item=this.items.get(key);
        if(item?.state==='running'){
          if(event.progress!==undefined&&event.total!==undefined&&event.total>0)item.progress={version:1,value:event.progress,total:event.total};
          else delete item.progress;
        }
      }
      else if(event.event==='subagent.complete'&&this.items.has(key))this.complete(this.items.get(key)!,
        ['interrupted','timeout','timed_out','unknown'].includes(event.status!)?'unknown':event.outcome??
          (event.status==='completed'?(event.exit_reason==='max_iterations'?'partial':'succeeded'):'failed'),
        at,event.exit_reason??event.status!,event.outcome_reason??(event.exit_reason==='max_iterations'?'达到工具调用上限，任务未完成':undefined));
    }
    if(!this.replayingSnapshot)this.changed(at,started);
  }
  errand(job:ErrandProgress|ErrandResult):void {
    if(!this.card||this.card.completed_at)return;
    const key=this.itemId('errand',job.job_id),at=new Date(this.now()).toISOString();
    if(!('finished_at' in job)){
      const item=this.items.get(key)??{id:key,kind:'errand' as const,state:'running' as const,
        summary:publicLine(job.title,48)||'正在处理这件事',started_at:job.started_at,elapsed_ms:0};
      if(item.state!=='running')return;
      const summary=publicLine(job.title,48)||'正在处理这件事';
      const step=`${summary} · ${job.state==='waiting'?'等待处理':job.state==='stopping'?'正在停止':'正在处理'}`;
      if(item.step_summary===step&&item.summary===summary)return;item.summary=summary;item.step_summary=step;
      this.items.set(key,item);
    }else{
      const item=this.items.get(key)??{id:key,kind:'errand' as const,state:'running' as const,
        summary:publicLine(job.title??'',48)||'正在处理这件事',started_at:job.finished_at,elapsed_ms:0};
      if(item.state!=='running')return;this.items.set(key,item);
      const status=admitReceipt(job.capability_receipt).status;
      this.complete(item,status.state as ItemState,job.finished_at,status.reason_code??status.state);
    }
    this.changed(at,false);
  }
  settle(status:string,atMs=this.finalAt??this.now()):void {
    if(this.card?.completed_at&&!this.receiptRecords.length)return;this.final=status;this.finalAt=atMs;
    if(this.card){
      const at=new Date(atMs).toISOString();
      for(const item of this.items.values())if(status!=='completed'&&item.kind==='task'&&item.state==='running')
        this.complete(item,['cancelled','canceled','interrupted'].includes(status)?'cancelled':'failed',at,status);
      this.changed(new Date(this.now()).toISOString(),false);
    }
  }
  subagentState(id:string):ItemState|undefined {return this.items.get(this.itemId('subagent',id))?.state;}
  get isSettled():boolean {return !!this.final;}
  get hasUnresolvedSubagents():boolean {return [...this.items.values()].some(item=>item.kind==='subagent'&&
    (['running','unknown'].includes(item.state)||item.failure_reason===missingOutcome));}
  get hasIncompleteSource():boolean {return this.sourceIncomplete;}
  childRunning(id:string):void {
    const item=this.items.get(this.itemId('subagent',id));
    if(item?.state!=='unknown')return;
    item.state='running';delete item.completed_at;this.changed(new Date(this.now()).toISOString(),true);
  }
  childEnded(id:string,atMs:number):void {
    if(this.subagentState(id)!=='running')return;
    this.complete(this.items.get(this.itemId('subagent',id))!,'unknown',new Date(atMs).toISOString(),'ended');
    this.changed(new Date(this.now()).toISOString(),true);
  }
  confirmChildStopped(id:string,atMs=this.now()):void {
    const item=this.items.get(this.itemId('subagent',id));
    if(!item||!['running','unknown'].includes(item.state))return;
    this.complete(item,'cancelled',new Date(atMs).toISOString(),'interrupted');
    this.changed(new Date(this.now()).toISOString(),true);
  }
  /** The run is over and no native record says how these children did: they ended with it, outcome unknown. */
  endRunningChildren(atMs=this.now()):void {
    const running=[...this.items.values()].filter(item=>item.kind==='subagent'&&item.state==='running');
    if(!running.length)return;
    for(const item of running)this.complete(item,'unknown',new Date(atMs).toISOString(),'ended');
    this.changed(new Date(this.now()).toISOString(),true);
  }
  /** A reloaded card regains its ledger view without settling: reload time is not when any item ended. */
  restoreReceipts(records:ReceiptRecord[]):void {this.receiptRecords=records;}
  receipts(records:ReceiptRecord[]):void {
    if(!records.length&&!this.receiptRecords.length)return;
    this.receiptRecords=records;
    const at=new Date(this.now()).toISOString(),rows=projectWorkItems(records);
    for(const row of rows){const key=this.itemId('task',row.id),prior=this.items.get(key);
      const state=row.state==='accepted'?'running':row.state;
      const recorded=this.final?new Date(Math.max(this.finalAt??Date.parse(this.card?.completed_at??at),
        ...records.filter(record=>record.receipt.work_items?.some(item=>item.id===row.id)).map(record=>record.observed_at_ms??0))).toISOString():at;
      const item:ActivityItem=prior??{id:key,kind:'task',state,summary:publicLine(row.label,48)||'正在处理这件事',started_at:recorded,elapsed_ms:0};
      item.state=state;if(['running','waiting'].includes(state))delete item.completed_at;else item.completed_at??=recorded;
      this.items.set(key,item);}
    if(!this.card&&rows.length)this.card={id:`a:${digest([this.principal,this.session,this.processed])}`,revision:0,state:'running',
      summary:'正在处理这件事',summary_source:'tool_status',started_at:at,observed_at:at,last_progress_at:at,elapsed_ms:0,
      counts:{total:rows.length,running:0,succeeded:0,failed:0,cancelled:0},items:[],omitted_items:0};
    if(this.card)this.changed(at,true);
  }
  private complete(item:ActivityItem,state:ItemState,at:string,status:string,reason?:string):void {
    item.state=state;if(['running','waiting'].includes(state))delete item.completed_at;else item.completed_at=at;delete item.step_summary;delete item.progress;
    if(state==='failed'||state==='partial')item.failure_reason=publicLine(reason??'',96)||failure(status,state);else delete item.failure_reason;
  }
  private changed(at:string,immediate:boolean,progressAt=at):void {
    const card=this.card!,items=structuredClone([...this.items.values()]),counts:ActivityCard['counts']={total:items.length||1,running:0,succeeded:0,failed:0,cancelled:0};
    for(const item of items){
      const own=item.kind==='subagent'?this.receiptRecords.filter(record=>this.itemId('subagent',record.task_id)===item.id):[];
      if(own.length){
        const receiptState=own.some(record=>record.receipt.status.state==='waiting'&&record.receipt.next.waiting_on==='owner')?'waiting':aggregateReceipts(own);
        item.state=['running','waiting'].includes(item.state)&&!['running','waiting','unknown'].includes(receiptState)?
          item.state==='waiting'?'running':item.state:
          receiptState==='succeeded'&&['failed','partial','cancelled'].includes(item.state)&&item.failure_reason!==missingOutcome?item.state:receiptState;
        item.summary=activitySentence(own.map(record=>record.receipt),item.state);
        if(['failed','partial'].includes(item.state))item.failure_reason??=failure(item.state);else delete item.failure_reason;
        delete item.progress;delete item.step_summary;
        if(['running','waiting'].includes(item.state))delete item.completed_at;else item.completed_at??=at;
      }
      if(['partial','unknown','waiting'].includes(item.state))counts[item.state]=(counts[item.state]??0)+1;else counts[item.state]++;
      item.elapsed_ms=Math.max(0,Date.parse(item.completed_at??at)-Date.parse(item.started_at));
      const source=this.items.get(item.id)!;
      source.elapsed_ms=Math.max(0,Date.parse(source.completed_at??at)-Date.parse(source.started_at));}
    if(!items.length)counts[this.final&&this.sourceIncomplete?'unknown':this.receiptRecords.length?aggregateReceipts(this.receiptRecords):this.final?(this.final==='completed'?'succeeded':['cancelled','canceled','interrupted'].includes(this.final)?'cancelled':'failed'):'running']=1;
    const terminal=!!this.final&&!counts.running&&!counts.waiting;
    card.state=!terminal?'running':counts.unknown?'unknown':counts.partial?'partial':counts.failed?(counts.failed===counts.total?'failed':'partial'):counts.cancelled?(counts.cancelled===counts.total?'cancelled':'partial'):'succeeded';
    if(terminal){card.completed_at=new Date(Math.max(this.finalAt??Date.parse(at),...items.map(item=>Date.parse(item.completed_at!)))).toISOString();immediate=true;}
    else delete card.completed_at;
    card.observed_at=at;card.last_progress_at=progressAt;card.elapsed_ms=Math.max(0,Date.parse(card.completed_at??at)-Date.parse(card.started_at));
    card.revision=Math.max(this.now(),card.revision+1);card.counts=counts;card.items=items.slice(0,8);card.omitted_items=Math.max(0,items.length-8);
    const delegates=items.filter(item=>item.kind==='subagent');
    card.summary=this.intent||(delegates.length?`${delegates.length} 件事一起办`:items[0]?.summary)||'正在处理这件事';
    card.summary_source=this.intent?'agent_intent':delegates.length?'subagent_goal':items.length?'tool_status':'generic';
    if(this.receiptRecords.length){
      const receiptState=aggregateReceipts(this.receiptRecords);
      card.state=this.receiptRecords.some(record=>record.receipt.status.state==='waiting'&&record.receipt.next.waiting_on==='owner')?'waiting':
        delegates.some(item=>item.state==='running')||receiptState==='running'?'running':
        delegates.some(item=>item.state==='waiting')||receiptState==='waiting'?'waiting':
        delegates.some(item=>item.state==='unknown')||receiptState==='unknown'?'unknown':
        terminal&&['partial','failed','cancelled'].includes(card.state)?card.state:receiptState;
      card.summary=activitySentence(this.receiptRecords.map(record=>record.receipt),card.state);card.summary_source='tool_status';
      if(['running','waiting'].includes(card.state))delete card.completed_at;
      else card.completed_at??=at;
    }
    if(this.final&&this.sourceIncomplete&&!['running','waiting'].includes(card.state)){
      card.state='unknown';card.summary='任务状态尚未核清';card.summary_source='generic';
    }
    if(this.sourceUnavailable&&(!this.final||counts.running||counts.waiting)){
      card.state='unknown';card.summary='任务状态尚未核清';card.summary_source='generic';delete card.completed_at;
    }
    const tool=!this.final?this.tools.get(this.activeTool!):undefined;
    const running=items.find(item=>item.state==='running'&&item.progress)??items.find(item=>item.state==='running'&&item.step_summary);
    const progress=!this.receiptRecords.length&&!terminal?(tool?.progress??running?.progress):undefined;
    const step=this.receiptRecords.length||tool?.progress?undefined:running?.step_summary;
    if(progress){
      card.progress=progress;card.summary=tool?.progress?(tool.intent||'正在处理这件事'):running!.summary;
      card.summary_source=tool?.progress?(tool.intent?'agent_intent':'generic'):running!.kind==='subagent'?'subagent_goal':'tool_status';
    }else delete card.progress;
    if(step)card.step_summary=step;else delete card.step_summary;
    const work=projectWorkItems(this.receiptRecords);
    if(work.length&&!(this.final&&this.sourceIncomplete))card.progress={version:1,value:work.filter(item=>item.state==='succeeded').length,total:work.length};
    if(['failed','partial'].includes(card.state))card.failure_reason=items.find(item=>item.failure_reason)?.failure_reason??failure(card.state==='partial'?card.state:this.final!);else delete card.failure_reason;
    if(this.passive)return;
    if(immediate)this.flush();else if(!this.timer)this.timer=setTimeout(()=>this.flush(),Math.max(0,500-(this.now()-this.lastSent)));
  }
  snapshot():ActivitySaved|undefined {return this.card?{packet:{operation:'activity_update',session_id:this.session,processed_event_id:this.processed,card:structuredClone(this.card)},
    items:structuredClone([...this.items.values()]),...(this.final?{final:this.final}:{}),...(this.finalAt!==undefined?{final_at_ms:this.finalAt}:{}),
    ...(this.sourceIncomplete?{source_incomplete:true as const}:{}),...(this.sourceUnavailable?{source_unavailable:true as const}:{})}:undefined;}
  private flush():void {clearTimeout(this.timer);this.timer=undefined;this.lastSent=this.now();this.publish(this.snapshot()!.packet);}
  flushPending():void {if(this.timer)this.flush();}
  close():void {this.flushPending();}
}


/** Rebuild one card from its ordered facts, one event at a time: a long card costs each new event the same.
 *  Reference contents stay in their existing authorities. */
export class ActivityJournalReplay {
  saved:ActivitySaved|undefined;
  private readonly principal:string;private readonly cardId:string;private readonly identity:{session_id:string;processed_event_id:string};
  private atMs=0;private previous=0;private replayAt:number|undefined;private lateUnknownImportAt:number|undefined;
  private projection:ActivityProjection;
  /** The card's identity comes from its first identified event. */
  constructor(events:readonly ActivityJournalEvent[]) {
    const origin=events.find(event=>event.kind==='legacy_import'||event.kind==='activity'||
      (event.session_id!==undefined&&event.processed_event_id!==undefined));
    check(origin,'ACTIVITY_JOURNAL_IDENTITY_REQUIRED');
    this.principal=origin.principal;this.cardId=origin.card_id;
    const identity=origin.kind==='legacy_import'?origin.saved.packet:origin.kind==='activity'?origin.payload:origin;
    check(typeof identity.session_id==='string'&&typeof identity.processed_event_id==='string','ACTIVITY_JOURNAL_IDENTITY_REQUIRED');
    this.identity={session_id:identity.session_id,processed_event_id:identity.processed_event_id};
    this.projection=new ActivityProjection(this.principal,identity.session_id,identity.processed_event_id,()=>{},()=>this.atMs,undefined,{passive:true});
  }
  apply(event:ActivityJournalEvent,facts:readonly ReceiptRecord[]|undefined):void {
    const identity=this.identity;
    check(event.principal===this.principal&&event.card_id===this.cardId&&Number.isSafeInteger(event.seq)&&event.seq>this.previous,
      'ACTIVITY_JOURNAL_PROJECTION_ORDER_INVALID');
    this.previous=event.seq;this.atMs=event.kind==='activity'?event.payload.at_ms:Date.parse(event.occurred_at??event.recorded_at);
    if(event.kind==='legacy_import'){
      this.replayAt=event.saved.replay_at_ms;
      const card=event.saved.packet.card;
      if(this.replayAt===undefined&&event.saved.final&&card.completed_at&&
        Date.parse(card.observed_at)-Date.parse(card.completed_at)>=ACTIVITY_REPLAY_MS&&
        !event.saved.items.some(item=>item.kind==='subagent'&&item.state==='unknown')){
        if(card.state==='unknown')this.lateUnknownImportAt=Date.parse(event.recorded_at);
        else this.replayAt=Date.parse(event.recorded_at);
      }
      check(event.saved.packet.session_id===identity.session_id&&event.saved.packet.processed_event_id===identity.processed_event_id,
        'ACTIVITY_JOURNAL_IDENTITY_INVALID');
      this.projection=new ActivityProjection(this.principal,identity.session_id,identity.processed_event_id,()=>{},()=>this.atMs,event.saved,{passive:true});
    }else if(event.kind==='activity'){
      const {action,args,session_id,processed_event_id}=event.payload,projection=this.projection;
      check(session_id===identity.session_id&&processed_event_id===identity.processed_event_id,'ACTIVITY_JOURNAL_IDENTITY_INVALID');
      switch(action as ActivityMutationAction){
        case 'event':projection.event(args[0] as NativeRunEvent,args[1] as boolean|readonly boolean[]|undefined);break;
        case 'errand':projection.errand(args[0] as ErrandProgress|ErrandResult);break;
        case 'settle':projection.settle(args[0] as string,args[1] as number|undefined);break;
        case 'childRunning':projection.childRunning(args[0] as string);break;
        case 'childEnded':projection.childEnded(args[0] as string,args[1] as number);break;
        case 'confirmChildStopped':projection.confirmChildStopped(args[0] as string,args[1] as number|undefined);break;
        case 'endRunningChildren':projection.endRunningChildren(args[0] as number|undefined);break;
        case 'sourceAvailability':projection.sourceAvailability(args[0] as boolean);break;
        default:check(false,'ACTIVITY_JOURNAL_ACTION_INVALID');
      }
      if(facts)projection.receipts([...facts]);
    }else{
      check((event.session_id===undefined&&event.processed_event_id===undefined)||
        (event.session_id===identity.session_id&&event.processed_event_id===identity.processed_event_id),'ACTIVITY_JOURNAL_IDENTITY_INVALID');
      check(facts,'ACTIVITY_JOURNAL_REFERENCE_FACTS_REQUIRED');
      this.projection.receipts([...facts]);
    }
    const card=this.projection.card;
    if(card){
      check(card.id===this.cardId,'ACTIVITY_JOURNAL_CARD_INVALID');
      card.revision=event.seq;
      const prior=this.saved,saved=this.projection.snapshot()!;
      saved.packet.ledger_seq=event.seq;this.saved=saved;
      const recoveredConfirmation=this.lateUnknownImportAt!==undefined&&(facts??[]).some(record=>
        record.receipt.status.state==='unknown'&&record.receipt.next.needs_confirmation&&record.receipt.next.waiting_on==='none');
      if(recoveredConfirmation){if(this.replayAt===undefined)this.replayAt=this.lateUnknownImportAt;this.lateUnknownImportAt=undefined;}
      if(!recoveredConfirmation&&event.kind!=='legacy_import'&&prior&&['running','waiting'].includes(prior.packet.card.state)&&saved.packet.card.completed_at&&
        Date.parse(event.recorded_at)-Date.parse(saved.packet.card.completed_at)>=ACTIVITY_REPLAY_MS)this.replayAt=Date.parse(event.recorded_at);
      if(this.replayAt!==undefined)saved.replay_at_ms=this.replayAt;
    }
  }
}
