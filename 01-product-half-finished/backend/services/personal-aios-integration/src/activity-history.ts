import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {ActivityJournal,type ActivityJournalEvent,type ActivityJournalInput,type ActivitySource} from './activity-journal.ts';
import {WorkRecords} from './work-record.ts';
import {ActivityJournalReplay,type ActivityMutationAction,type ActivitySaved,type ActivityUpdate} from './activity.ts';
import {ActivityReferences} from './activity-references.ts';
import {CapabilityGateway} from './capability/gateway.ts';
import type {ReceiptRecord} from './capability/ledger.ts';
import {VoiceConfirmations} from './voiceprint/confirmation.ts';
import {canonical,check,digest} from './contracts.ts';
import {PosixStorage,type StoragePort} from './memory/storage-entry.ts';

/** A stable handle onto derived display state. All mutations go through ActivityHistory. */
export class ActivityView {
  readonly principal:string;readonly session:string;readonly processed:string;
  saved:ActivitySaved|undefined;
  /** The card's facts while it can still change; a settled card keeps only its snapshot (inert) until a late fact. */
  events:ActivityJournalEvent[]=[];
  inert=false;
  /** The last journal sequence applied to `saved`. */
  seq:number|undefined;
  /** Replay state after the first `applied` events, so a new event projects only itself. */
  replay:{facts:ActivityFacts;projection?:ActivityJournalReplay;applied:number}|undefined;
  constructor(principal:string,session:string,processed:string) {this.principal=principal;this.session=session;this.processed=processed;}
  get id():string {return `a:${digest([this.principal,this.session,this.processed])}`;}
  get card(){return this.saved?.packet.card;}
  get isSettled():boolean {return !!this.saved?.final;}
  get hasIncompleteSource():boolean {return !!this.saved?.source_incomplete;}
  get hasUnavailableSource():boolean {return !!this.saved?.source_unavailable;}
  get hasUnresolvedSubagents():boolean {return !!this.saved?.items.some(item=>item.kind==='subagent'&&
    (['running','unknown'].includes(item.state)||item.failure_reason==='子任务已结束，完成情况待核对'));}
  /** Nothing left to reconcile: the card ended and every part of it is known. */
  get isResolved():boolean {return !!this.card&&!['running','waiting'].includes(this.card.state)&&!this.hasUnresolvedSubagents&&
    !this.hasIncompleteSource&&!this.hasUnavailableSource;}
  subagentState(id:string) {return this.saved?.items.find(item=>item.id===`i:${digest([this.principal,this.session,this.processed,'subagent',id])}`)?.state;}
  snapshot():ActivitySaved|undefined {return this.saved?structuredClone(this.saved):undefined;}
}

/** Facts for one card's events, fed in journal order. */
export type ActivityFacts=(event:ActivityJournalEvent)=>Promise<readonly ReceiptRecord[]|undefined>;

/** One durable activity owner; in-memory views and packets are disposable pure projections. */
export class ActivityHistory {
  readonly views=new Map<string,ActivityView>();
  writes:Promise<void>=Promise.resolve();
  private journal:ActivityJournal|undefined;
  private ready:Promise<void>|undefined;
  private workReady:Promise<void>|undefined;
  private readOnlyWork:{work:WorkRecords;close:()=>void}|undefined;
  private readOnlyWorkOpened=false;
  private readonly storage:StoragePort;
  private readonly facts:()=>ActivityFacts;
  private readonly published:(view:ActivityView,previous:ActivitySaved|undefined)=>void;
  constructor(storage:StoragePort,facts:()=>ActivityFacts,
    published:(view:ActivityView,previous:ActivitySaved|undefined)=>void) {this.storage=storage;this.facts=facts;this.published=published;}
  private openJournal():ActivityJournal {
    check(this.storage instanceof PosixStorage&&!this.storage.readOnly,'ACTIVITY_JOURNAL_STORAGE_REQUIRED',503);
    return this.journal??=new ActivityJournal({directory:join(this.storage.root,'activity-journal'),storage:this.storage});
  }
  has(principal:string,session:string,processed:string):boolean {return this.views.has(digest([principal,session,processed]));}
  view(principal:string,session:string,processed:string):ActivityView {
    const key=digest([principal,session,processed]);let view=this.views.get(key);
    if(!view){view=new ActivityView(principal,session,processed);this.views.set(key,view);}return view;
  }
  initialize():Promise<void> {
    return this.ready??=(async()=>{
      const journal=this.openJournal();
      await journal.initialize();
      let cursor=0;
      for(;;){const page=journal.allEvents(cursor);if(!page.length)break;
        for(const event of page)this.accept(event);cursor=page.at(-1)!.seq;}
      for(const view of this.views.values())await this.rebuild(view,false);
    })().catch(error=>{this.ready=undefined;throw error;});
  }
  async workRecords() {
    const journal=this.openJournal();
    await (this.workReady??=journal.initializeWork().catch(error=>{this.workReady=undefined;throw error;}));
    return journal.work;
  }
  async optionalWorkRecords(create=true):Promise<WorkRecords|undefined> {
    if(!(this.storage instanceof PosixStorage))return undefined;
    if(this.storage.readOnly){
      if(!this.readOnlyWorkOpened){
        this.readOnlyWork=WorkRecords.openReadOnly(join(this.storage.root,'activity-journal'));
        this.readOnlyWorkOpened=true;
      }
      return this.readOnlyWork?.work;
    }
    if(!create&&!existsSync(join(this.storage.root,'activity-journal','activity-journal.sqlite')))return undefined;
    return this.workRecords();
  }
  private accept(event:ActivityJournalEvent):ActivityView {
    let view:ActivityView|undefined;
    if(event.kind==='activity')view=this.view(event.principal,event.payload.session_id,event.payload.processed_event_id);
    else if(event.kind==='legacy_import')view=this.view(event.principal,event.saved.packet.session_id,event.saved.packet.processed_event_id);
    else if(event.session_id&&event.processed_event_id)view=this.view(event.principal,event.session_id,event.processed_event_id);
    else view=[...this.views.values()].find(current=>current.principal===event.principal&&current.id===event.card_id);
    check(view,'ACTIVITY_JOURNAL_REFERENCE_IDENTITY_REQUIRED');
    // A late fact for a settled card replays that card from its journal: the same result as a full replay.
    if(view.inert){view.events=this.journal!.cardEvents(view.id);view.inert=false;}
    if(!view.events.some(prior=>prior.seq===event.seq))view.events.push(event);
    return view;
  }
  /** `whole`: a replay of the card's whole journal (startup, or a late fact for a settled card), which yields per event. */
  private async rebuild(view:ActivityView,publish:boolean,whole=!publish):Promise<void> {
    const previous=view.saved,replay=view.replay??={facts:this.facts(),applied:0};
    try {
      for(;replay.applied<view.events.length;replay.applied++){
        // Replaying whole journals starved 4 s bootstraps on 11-08. A write to a live card applies only its own new event and
        // must not let a decision read a stale card; a settled card being replayed shows its settled snapshot until it publishes.
        if(whole)await new Promise(resolve=>setImmediate(resolve));
        const event=view.events[replay.applied]!;
        (replay.projection??=new ActivityJournalReplay(view.events)).apply(event,await replay.facts(event));
      }
    }catch(error){
      // A half-applied event cannot be resumed: the next rebuild replays from the start.
      view.replay=undefined;throw error;
    }
    view.saved=replay.projection?.saved;view.seq=view.events.at(-1)?.seq;
    if(view.isSettled&&view.isResolved){view.events=[];view.replay=undefined;view.inert=true;}
    if(publish)this.published(view,previous);
  }
  private enqueue(work:()=>Promise<void>):Promise<void> {
    const next=this.writes.then(work);
    this.writes=next.catch(()=>{});
    return next;
  }
  mutate(view:ActivityView,source:ActivitySource,action:ActivityMutationAction,args:unknown[],atMs=Date.now()):Promise<void> {
    const values=structuredClone(args);while(values.length&&values.at(-1)===undefined)values.pop();
    return this.enqueue(async()=>{
      await this.initialize();check(this.journal,'ACTIVITY_JOURNAL_STORAGE_REQUIRED',503);
      // Native events and errands include their source time/revision. Child recovery is a transition observation.
      if(action==='sourceAvailability'&&view.hasUnavailableSource===!values[0])return;
      const basis=action==='childRunning'||action==='endRunningChildren'||action==='sourceAvailability'?view.events.at(-1)?.seq??view.seq:undefined;
      const eventId=`activity:${digest([view.principal,view.id,action,values,basis??null])}`;
      // The journal decides duplicates: a recorded event at or before the applied sequence is already in the card.
      const prior=this.journal.get(eventId);
      if(prior&&prior.seq<=(view.seq??0))return;
      const event=prior??await this.journal.appendActivity({event_id:eventId,principal:view.principal,card_id:view.id,
        occurred_at:new Date(atMs).toISOString(),payload:{session_id:view.session,processed_event_id:view.processed,
          source,action,args:values,at_ms:atMs}});
      const whole=view.inert;this.accept(event);await this.rebuild(view,true,whole);
    });
  }
  reference(view:ActivityView,input:Extract<ActivityJournalInput,{kind:'receipt_ref'|'confirmation_ref'}>):Promise<void> {
    return this.enqueue(async()=>{
      await this.initialize();check(this.journal,'ACTIVITY_JOURNAL_STORAGE_REQUIRED',503);
      const event=await this.journal.appendReference(input);
      // Already projected: a reference that changed nothing must not rebuild the card again.
      if(event.seq<=(view.seq??0))return;
      const whole=view.inert;this.accept(event);await this.rebuild(view,true,whole);
    });
  }
  /** Each card changed after the cursor, at its newest revision. A card whose newest fact lies beyond this page comes in a later one. */
  async page(principal:string,afterSeq:number):Promise<{cursor:number;updates:{seq:number;packet:ActivityUpdate}[];more:boolean}> {
    await this.initialize();await this.drain();
    const events=this.journal?.events(principal,afterSeq)??[],cursor=events.at(-1)?.seq??afterSeq;
    const changed=new Set(events.map(event=>event.card_id));
    return {cursor,more:events.length===1000,
      updates:[...this.views.values()].flatMap(view=>view.principal===principal&&changed.has(view.id)&&view.saved&&
        view.saved.packet.ledger_seq!<=cursor?[{seq:view.saved.packet.ledger_seq!,packet:structuredClone(view.saved.packet)}]:[])
        .sort((a,b)=>a.seq-b.seq)};
  }
  /** Whether the journal already holds this fact. */
  recorded(eventId:string):boolean {return !!this.journal?.get(eventId);}
  async drain():Promise<void> {for(;;){const pending=this.writes;await pending;if(pending===this.writes)return;}}
  /** Export the derived cards for an offline rollback; a later upgrade imports only old-version changes. */
  async exportLegacy():Promise<{cards:number}> {
    await this.initialize();await this.drain();
    const journal=this.journal!,storage=this.storage as PosixStorage,versions:Record<string,number>={};
    journal.beginLegacyExport();
    for(const view of this.views.values())if(view.saved){
      const saved=structuredClone(view.saved),key=digest([view.principal,view.session,view.processed]);delete saved.packet.ledger_seq;delete saved.source_unavailable;
      await storage.replace('activity-cards',key,Buffer.from(canonical({...saved,principal:view.principal})));
      versions[key]=saved.packet.card.revision;
    }
    journal.finishLegacyExport(versions);return {cards:Object.keys(versions).length};
  }
  async close():Promise<void> {
    try{await this.workReady;await this.ready;await this.drain();}
    finally{try{const journal=this.journal;this.journal=undefined;journal?.close();}finally{this.readOnlyWork?.close();this.readOnlyWork=undefined;this.readOnlyWorkOpened=false;}}
  }
}

/** What the live gateway holds for each card (`key`: one card id without `a:`), for a separate process on the live storage.
 *  It writes nothing: read-only storage, a private copy of the journal, and the replay startup uses with the same facts. */
export async function readActivityCards(root:string,key?:string) {
  const storage=new PosixStorage(root,{read_only:true}),gateway=new CapabilityGateway(storage,undefined as never);
  // Facts read only the ledger, the owner filter and confirmation decisions.
  const references=new ActivityReferences({storage,ledger:gateway.ledger,confirmations:new VoiceConfirmations(storage),
    ownerRecords:(rows:ReceiptRecord[],results?:boolean)=>gateway.ownerRecords(rows,results)} as unknown as ConstructorParameters<typeof ActivityReferences>[0]);
  const journal=new ActivityJournal({directory:join(root,'activity-journal'),storage,read_only:true});
  const events:ActivityJournalEvent[]=key?journal.cardEvents(`a:${key}`):[];
  const cards:Record<string,{state:string;started_at:string;observed_at:string;incomplete:boolean;subagents:{id:string;state:string}[]}>={};
  try {
    if(!key)for(let page=journal.allEvents();page.length;page=journal.allEvents(page.at(-1)!.seq))events.push(...page);
    for(const [id,card] of Map.groupBy(events,event=>event.card_id)){
      const replay=new ActivityJournalReplay(card),facts=references.facts();
      for(const event of card)replay.apply(event,await facts(event));
      const saved=replay.saved;
      if(saved)cards[id.slice(2)]={state:saved.packet.card.state,started_at:saved.packet.card.started_at,
        observed_at:saved.packet.card.observed_at,incomplete:!!saved.source_incomplete,
        subagents:saved.items.filter(item=>item.kind==='subagent').map(({id,state})=>({id,state}))};
    }
  } finally {journal.close();await storage.close();}
  return cards;
}
