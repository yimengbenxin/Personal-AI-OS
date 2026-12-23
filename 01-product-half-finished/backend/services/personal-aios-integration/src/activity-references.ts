import type {ActivityJournalEvent} from './activity-journal.ts';
import type {ActivityFacts,ActivityHistory,ActivityView} from './activity-history.ts';
import type {ReceiptLedger,ReceiptRecord,RunBinding} from './capability/ledger.ts';
import type {VoiceConfirmations} from './voiceprint/confirmation.ts';
import type {AdmissionEntry,RunAdmission} from './admission.ts';
import {PosixStorage,type StoragePort} from './memory/storage-entry.ts';
import {check,digest} from './contracts.ts';
import {coalescedPublication} from './publication.ts';
interface ActivityReferencePorts {
  history:ActivityHistory;storage:StoragePort;ledger:ReceiptLedger;confirmations:VoiceConfirmations;admission:RunAdmission;
  ownerRecords(records:ReceiptRecord[],includeResults?:boolean):ReceiptRecord[];
  errandRun(principal:string,job:string):Promise<RunBinding>;
  eligible(entry:AdmissionEntry):Promise<boolean>;
}
const pending=['accepted','running','waiting'];
/** Third settle argument: this settlement also ended the run's plain pending results. Older projections ignore it. */
export const PENDING_RESULTS_ENDED='pending_results_ended';
/** A plain tool result changes only through a later row of its own call; none follows once its run has ended. */
const pendingResult=(record:ReceiptRecord)=>!record.phase&&!record.receipt.job&&
  pending.includes(record.receipt.status.state);
/** Resolve ordered identifier references through the existing receipt and confirmation authorities. */
export class ActivityReferences {
  private readonly ports:ActivityReferencePorts;
  private readonly sweeps=new Map<string,{runs:Set<string>;waiting:PromiseWithResolvers<void>[];push:()=>void}>();
  /** run → the cards whose facts read it: its own card, and cards polling a job that run executes. Filled by refresh. */
  private readonly readers=new Map<string,Set<ActivityView>>();
  constructor(ports:ActivityReferencePorts){this.ports=ports;}
  private reads(run:string,view:ActivityView):void {let views=this.readers.get(run);if(!views)this.readers.set(run,views=new Set());views.add(view);}
  async recover():Promise<void> {
    const {history,storage,admission,ledger,confirmations}=this.ports;
    if(admission.listRunBindingSummaries){
      for(const summary of await admission.listRunBindingSummaries()){
        if(history.has(summary.principal_id,summary.session_id,summary.processed_event_id))continue;
        if(!(await ledger.records({principal_id:summary.principal_id,run_id:summary.run_id})).length)continue;
        const entry=await admission.hookEntry(summary.key);
        if(entry?.record.run_id&&await this.ports.eligible(entry))history.view(summary.principal_id,summary.session_id,summary.processed_event_id);
      }
    }else for(const key of await (admission.listRunKeys?.('run-bindings')??storage.list('run-bindings'))){
      const entry=await admission.hookEntry(key);if(!entry?.record.run_id)continue;
      const {principal_id,session_id,processed_event_id}=entry.record;
      // Eligibility re-verifies the request's evidence, which may live in cold storage: only a new card with receipts needs it.
      if(!history.has(principal_id,session_id,processed_event_id)&&(await ledger.records({principal_id,run_id:entry.record.run_id})).length&&
        await this.ports.eligible(entry))history.view(principal_id,session_id,processed_event_id);
    }
    for(const view of history.views.values()){
      if(view.inert)continue;
      const bound=await admission.readOnly(view.principal,view.session,view.processed);
      if(bound?.run_id)await this.refresh(view,bound.run_id);
    }
    for(const reference of await confirmations.decisionReferences())await this.confirmationChanged(reference);
  }
  private async receipts(principal:string,run:string,settled:boolean,known:ReceiptRecord[],decisions:Set<string>,ended:boolean):Promise<ReceiptRecord[]> {
    const records=await this.ports.ledger.current({principal_id:principal,run_id:run},known);
    const owner=new Set(this.ports.ownerRecords(records,true));
    return Promise.all(records.filter(record=>owner.has(record)||record.receipt.status.state==='waiting'&&record.receipt.next.waiting_on==='owner').map(async record=>{
      if(ended&&pendingResult(record))return {...record,receipt:{...record.receipt,status:{...record.receipt.status,state:'unknown' as const},
        next:{...record.receipt.next,waiting_on:'none' as const},
        ...(record.receipt.work_items?{work_items:record.receipt.work_items.map(item=>pending.includes(item.state)?{...item,state:'unknown' as const}:item)}:{})}};
      const confirmation=record.receipt.next.needs_confirmation;
      const decision=record.receipt.status.state==='waiting'&&confirmation&&decisions.has(confirmation)&&await this.ports.confirmations.decision(confirmation);
      if(!decision)return record;
      const state=settled?'unknown':'running';
      return {...record,observed_at_ms:Date.parse(decision.confirmed_at),receipt:{...record.receipt,status:{...record.receipt.status,state},
        next:{...record.receipt.next,waiting_on:'none' as const},
        ...(record.receipt.work_items?{work_items:record.receipt.work_items.map(item=>item.state==='waiting'?{...item,state}:item)}:{})}};
    }));
  }
  /** One card's facts, fed its events in journal order: each call continues from the previous event's state. */
  facts():ActivityFacts {
    const records=new Map<string,ReceiptRecord>(),decisions=new Set<string>();
    // A source's rows only grow, so its current view is reused until a row is added: a long run replays thousands of events.
    const sources=new Map<string,{run:string;rows:ReceiptRecord[];current?:{size:number;rows:ReceiptRecord[]}}>();
    const currentRecords=async(principal:string)=>Promise.all([...records].map(async([key,caller])=>{
      const source=sources.get(key),job=caller.receipt.job;
      if(!source||!job||!['accepted','running','waiting'].includes(caller.receipt.status.state))return caller;
      if(source.current?.size!==source.rows.length)
        source.current={size:source.rows.length,rows:await this.ports.ledger.current({principal_id:principal,run_id:source.run},source.rows)};
      const newer=source.current.rows.find(row=>row.receipt.job?.id===job.id);
      return newer&&newer.receipt.job!.revision>job.revision?{...caller,receipt:newer.receipt}:caller;
    }));
    const runs=new Map<string,ReceiptRecord[]>();let settled=false,ended=false,lastRun='';
    return async event=>{
      if(event.kind==='legacy_import'){settled=!!event.saved.final;return undefined;}
      if(event.kind==='activity'){
        if(event.payload.action==='settle'){settled=true;ended||=event.payload.args[2]===PENDING_RESULTS_ENDED;}
        return lastRun?this.receipts(event.principal,lastRun,settled,await currentRecords(event.principal),decisions,ended):undefined;
      }
      const run=event.ref.via_run_id??event.ref.run_id??lastRun;
      lastRun=run;
      if(event.kind==='receipt_ref'){
        const source=event.ref.run_id!;
        const reader=this.ports.history?.views.get(event.card_id.slice(2));
        if(reader){this.reads(source,reader);if(run)this.reads(run,reader);}
        // Rows only grow: a reference newer than the rows read so far reads its run again.
        let row=runs.get(source)?.find(record=>record.id===event.ref.receipt_id);
        if(!row){runs.set(source,await this.ports.ledger.records({principal_id:event.principal,run_id:source}));
          row=runs.get(source)!.find(record=>record.id===event.ref.receipt_id);}
        check(row,'ACTIVITY_JOURNAL_RECEIPT_MISSING',503);
        if(event.ref.via_receipt_id){
          const key=`${run}:${event.ref.via_receipt_id}`,caller=records.get(key);
          check(caller,'ACTIVITY_JOURNAL_RECEIPT_CALLER_MISSING',503);
          let known=sources.get(key);if(!known){known={run:source,rows:[]};sources.set(key,known);}
          known.rows.push(row);
        }else records.set(`${run}:${row.id}`,row);
      }else{
        check(await this.ports.confirmations.decision(event.ref.confirmation_id!),'ACTIVITY_JOURNAL_CONFIRMATION_MISSING',503);
        decisions.add(event.ref.confirmation_id!);
      }
      return run?this.receipts(event.principal,run,settled,await currentRecords(event.principal),decisions,ended):[];
    };
  }
  async pendingResults(principal:string,run:string):Promise<boolean> {
    return (await this.ports.ledger.current({principal_id:principal,run_id:run})).some(pendingResult);
  }
  async refresh(view:ActivityView,run:string):Promise<void> {
    if(!(this.ports.storage instanceof PosixStorage))return;
    if(!view.card){
      const entry=this.ports.admission.find(run)??await this.ports.admission.hookEntry(
        digest({principal_id:view.principal,session_id:view.session,processed_event_id:view.processed}));
      if(!entry||!await this.ports.eligible(entry))return;
    }
    this.reads(run,view);
    const rows=await this.ports.ledger.records({principal_id:view.principal,run_id:run});
    const referenced:{row:ReceiptRecord;origin:string;via?:ReceiptRecord}[]=rows.map(row=>({row,origin:run}));
    // A card shows each job at its newest row: reference only the newest source row of a job, through its newest pending poll
    // (11-09: 357 polls x 3 jobs wrote 22,089 references), and read each source run once per refresh.
    const polls=new Map<string,ReceiptRecord>(),sources=new Map<string,Promise<ReceiptRecord[]>>();
    for(const caller of rows){const job=caller.receipt.job;
      if(job&&pending.includes(caller.receipt.status.state)&&job.revision>=(polls.get(job.id)?.receipt.job?.revision??-1))polls.set(job.id,caller);}
    for(const [job,caller] of polls){
      const source=await this.ports.errandRun(view.principal,job).catch(error=>{
        if(['ENOENT','CAPABILITY_JOB_NOT_FOUND'].includes((error as NodeJS.ErrnoException).code??''))return undefined;throw error;});
      if(!source||source.run_id===run)continue;
      this.reads(source.run_id,view);
      if(!sources.has(source.run_id))sources.set(source.run_id,this.ports.ledger.records(source));
      let newest:ReceiptRecord|undefined;
      for(const row of await sources.get(source.run_id)!)if(row.receipt.job?.id===job&&row.receipt.job.revision>(newest?.receipt.job?.revision??caller.receipt.job!.revision))newest=row;
      if(newest)referenced.push({row:newest,origin:source.run_id,via:caller});
    }
    // A reference the journal already holds changes nothing; only new ones go through it.
    const {history}=this.ports;
    for(const {row,origin,via} of referenced){
      const observed=row.observed_at_ms,id=`receipt:${digest([view.principal,view.id,origin,row.id,...(via?[run,via.id]:[])])}`;
      if(!history.recorded(id))await history.reference(view,{event_id:id,
        principal:view.principal,card_id:view.id,session_id:view.session,processed_event_id:view.processed,
        ...(observed===undefined?{}:{occurred_at:new Date(observed).toISOString()}),kind:'receipt_ref',
        ref:{run_id:origin,receipt_id:row.id,...(via?{via_run_id:run,via_receipt_id:via.id}:{})}});
      const confirmation=row.receipt.next.needs_confirmation,confirmationId=confirmation&&`confirmation:${digest([view.principal,view.id,confirmation])}`;
      if(confirmation&&!history.recorded(confirmationId!)){const decision=await this.ports.confirmations.decision(confirmation);if(decision)
        await history.reference(view,{event_id:confirmationId!,
          principal:view.principal,card_id:view.id,session_id:view.session,processed_event_id:view.processed,
          occurred_at:decision.confirmed_at,kind:'confirmation_ref',ref:{confirmation_id:confirmation}});}
    }
  }
  /** One sweep per owner at a time: notifications arriving during one join the next (11-09: 374 carried receipts ran 374 at once). */
  receiptChanged(reference:{principal_id:string;run_id:string;receipt_id:string}):Promise<void> {
    const principal=reference.principal_id;let sweep=this.sweeps.get(principal);
    if(!sweep){
      const made={runs:new Set<string>(),waiting:[] as PromiseWithResolvers<void>[],push:()=>{}};
      made.push=coalescedPublication(async()=>{
        const runs=[...made.runs],waiting=made.waiting.splice(0);made.runs.clear();
        try {await this.sweep(principal,runs);for(const waiter of waiting)waiter.resolve();}
        catch(error){for(const waiter of waiting)waiter.reject(error);}
      },()=>{}).push;
      this.sweeps.set(principal,sweep=made);
    }
    const waiter=Promise.withResolvers<void>();sweep.runs.add(reference.run_id);sweep.waiting.push(waiter);sweep.push();
    return waiter.promise;
  }
  /** Only the cards that read a notified run: its own card and the cards polling a job it executes. */
  private async sweep(principal:string,runs:string[]):Promise<void> {
    for(const run of runs){const entry=this.ports.admission.find(run);
      if(entry&&entry.record.principal_id===principal&&await this.ports.eligible(entry))
        this.reads(run,this.ports.history.view(entry.record.principal_id,entry.record.session_id,entry.record.processed_event_id));}
    for(const view of new Set(runs.flatMap(run=>[...this.readers.get(run)??[]])))if(view.principal===principal){
      const binding=await this.ports.admission.readOnly(view.principal,view.session,view.processed);
      if(binding?.run_id)await this.refresh(view,binding.run_id);
    }
  }
  async confirmationChanged(reference:{principal_id:string;session_id:string;processed_event_id:string;confirmation_id:string;run_id?:string}):Promise<void> {
    const bound=await this.ports.admission.readOnly(reference.principal_id,reference.session_id,reference.processed_event_id);
    if(!this.ports.history.has(reference.principal_id,reference.session_id,reference.processed_event_id)&&!bound?.run_id)return;
    const view=this.ports.history.view(reference.principal_id,reference.session_id,reference.processed_event_id);
    if(bound?.run_id)await this.refresh(view,bound.run_id);
    const decision=await this.ports.confirmations.decision(reference.confirmation_id);
    check(decision,'ACTIVITY_JOURNAL_CONFIRMATION_MISSING',503);
    await this.ports.history.reference(view,{event_id:`confirmation:${digest([view.principal,view.id,reference.confirmation_id])}`,
      principal:view.principal,card_id:view.id,session_id:view.session,processed_event_id:view.processed,
      occurred_at:decision.confirmed_at,kind:'confirmation_ref',ref:{confirmation_id:reference.confirmation_id}});
  }
}
