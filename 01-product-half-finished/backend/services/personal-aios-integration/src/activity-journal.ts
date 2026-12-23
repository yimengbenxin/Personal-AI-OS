import {join} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import type {ActivitySaved} from './activity.ts';
import type {StoragePort} from './memory/storage-entry.ts';
import {canonical,check} from './contracts.ts';
import {inTransaction,openOwnerDatabase,openReadOnlySnapshot} from './memory/owner-db-entry.ts';
import {WorkRecords} from './activity-journal-entry.ts';

export interface ActivityReference {run_id?:string;receipt_id?:string;confirmation_id?:string;via_run_id?:string;via_receipt_id?:string}
export interface ActivityJournalIdentity {event_id:string;principal:string;card_id:string;occurred_at?:string}
export type ActivitySource='native_event'|'native_snapshot'|'executor_status'|'stop_callback'|'admission'|'errand'|'child_session'|'reconciliation';
export interface ActivityMutation {session_id:string;processed_event_id:string;source:ActivitySource;action:string;args:unknown[];at_ms:number}
export type ActivityJournalInput = ActivityJournalIdentity & (
  {kind:'activity';payload:ActivityMutation} | {kind:'legacy_import';saved:ActivitySaved} |
  {kind:'receipt_ref'|'confirmation_ref';ref:ActivityReference;session_id?:string;processed_event_id?:string}
);
export type ActivityJournalEvent = ActivityJournalInput & {seq:number;recorded_at:string};
const DDL=`
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
INSERT OR IGNORE INTO meta VALUES('sequence','0');
CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY,event_id TEXT NOT NULL UNIQUE,principal TEXT NOT NULL,
  card_id TEXT NOT NULL,kind TEXT NOT NULL,event TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS activity_principal_sequence ON events(principal,seq);
CREATE INDEX IF NOT EXISTS activity_card_sequence ON events(card_id,seq);
CREATE TABLE IF NOT EXISTS work_records(
  principal TEXT NOT NULL,work_id TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(principal,work_id));
CREATE INDEX IF NOT EXISTS work_record_identity ON work_records(work_id);
CREATE INDEX IF NOT EXISTS work_record_kind ON work_records(principal, json_extract(record, '$.kind'));
CREATE INDEX IF NOT EXISTS work_record_origin ON work_records(principal, json_extract(record, '$.origin_processed_event_id')) WHERE json_extract(record, '$.origin_processed_event_id') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_run ON work_records(principal, json_extract(record, '$.run_id')) WHERE json_extract(record, '$.run_id') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_session ON work_records(principal, json_extract(record, '$.session_id')) WHERE json_extract(record, '$.session_id') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_parent ON work_records(principal, json_extract(record, '$.parent_work_id')) WHERE json_extract(record, '$.parent_work_id') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_session_owner ON work_records(json_extract(record, '$.session_id')) WHERE json_extract(record, '$.kind') = 'session' AND json_extract(record, '$.session_id') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_run_global ON work_records(json_extract(record, '$.run_id')) WHERE json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.run_id') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_scope ON work_records(principal, json_extract(record, '$.scope_session_id')) WHERE json_extract(record, '$.scope_session_id') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_hook_profile ON work_records(json_extract(record, '$.hook_profile'), json_extract(record, '$.kind')) WHERE json_extract(record, '$.hook_profile') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_run_admission ON work_records(json_extract(record, '$.kind'), work_id) WHERE json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.payload_sha256') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_run_summary ON work_records(json_extract(record, '$.kind'), work_id, principal, json_extract(record, '$.session_id'), json_extract(record, '$.origin_processed_event_id'), json_extract(record, '$.run_id'), COALESCE(json_extract(record, '$.native_binding.profile_home'), 'default')) WHERE json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.run_id') IS NOT NULL AND json_extract(record, '$.native_binding') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_run_cancel ON work_records(json_extract(record, '$.kind'), work_id) WHERE json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.cancel_requested_at_ms') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_child_stop ON work_records(json_extract(record, '$.child_stop_intent.stop_id'))
  WHERE json_extract(record, '$.kind') = 'worker' AND json_extract(record, '$.child_stop_intent.stop_id') IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_record_amendment_pending ON work_records(work_id)
  WHERE json_extract(record, '$.kind') = 'amendment' AND json_extract(record, '$.amendment_intent') IS NOT NULL AND json_extract(record, '$.amendment_disposed') IS NULL;
CREATE TABLE IF NOT EXISTS work_record_payloads(
  principal TEXT NOT NULL,work_id TEXT NOT NULL,payload_kind TEXT NOT NULL,payload TEXT NOT NULL,
  PRIMARY KEY(principal,work_id,payload_kind));
INSERT OR IGNORE INTO meta VALUES('work_records_schema','1');
`;

/** Activity mutations own the history. Receipt and confirmation facts stay in their existing authorities. */
export class ActivityJournal {
  readonly work:WorkRecords;
  private readonly db:DatabaseSync;
  private readonly storage:StoragePort;
  private readonly now:()=>number;
  private ready:Promise<void>|undefined;
  private workReady:Promise<void>|undefined;
  private readonly copy:ReturnType<typeof openReadOnlySnapshot>|undefined;
  /** `read_only`: a reader beside the live gateway queries a private copy; it never runs DDL or touches the journal's files. */
  constructor(options:{directory:string;storage:StoragePort;now?:()=>number;read_only?:boolean}) {
    this.storage=options.storage;this.now=options.now??Date.now;
    this.copy=options.read_only?openReadOnlySnapshot(join(options.directory,'activity-journal.sqlite')):undefined;
    this.db=this.copy?.db??openOwnerDatabase(options.directory,'activity-journal.sqlite',DDL,'paios.activity-journal.v1','ACTIVITY_JOURNAL');
    this.work=new WorkRecords(this.db,options.read_only??false);
  }
  /** Import legacy work-record origins without coupling work_records callers to legacy activity-cards reads. */
  initializeWork():Promise<void> {
    return this.workReady??=this.work.importOrigins(this.storage).catch(error=>{this.workReady=undefined;throw error;});
  }
  /** Read legacy files before entering a synchronous transaction. No new writes pass this gate. */
  initialize():Promise<void> {
    return this.ready??=(async()=>{
      await this.initializeWork();
      const imported=!!this.db.prepare("SELECT 1 FROM meta WHERE key='legacy_import'").get();
      const exported=this.db.prepare("SELECT value FROM meta WHERE key='legacy_export'").get() as {value:string}|undefined;
      const seen=this.db.prepare("SELECT value FROM meta WHERE key='legacy_seen'").get() as {value:string}|undefined;
      const exporting=!!this.db.prepare("SELECT 1 FROM meta WHERE key='legacy_export_pending'").get();
      const versions:Record<string,number>=exported?JSON.parse(exported.value):seen?JSON.parse(seen.value):{};
      if(imported&&!exported&&!seen)for(const row of this.db.prepare("SELECT event FROM events WHERE kind='legacy_import' ORDER BY seq").all() as {event:string}[]){
        const event=JSON.parse(row.event) as Extract<ActivityJournalEvent,{kind:'legacy_import'}>;
        versions[event.event_id.slice('legacy:'.length).split(':')[0]!]=event.saved.packet.card.revision;
      }
      const legacy:{key:string;principal:string;saved:ActivitySaved}[]=[];
      const current:Record<string,number>={};
      for(const key of (await this.storage.list('activity-cards')).sort()) {
        const raw=JSON.parse(Buffer.from(await this.storage.read('activity-cards',key)).toString()) as ActivitySaved&{principal:string};
        const {principal,...saved}=raw;
        current[key]=saved.packet.card.revision;
        if(imported&&(exporting||versions[key]===saved.packet.card.revision))continue;
        const event_id=imported?`legacy:${key}:${saved.packet.card.revision}`:`legacy:${key}`;
        this.validate({event_id,principal,card_id:saved.packet.card.id,
          occurred_at:saved.packet.card.observed_at,kind:'legacy_import',saved});
        legacy.push({key,principal,saved});
      }
      inTransaction(this.db,()=>{
        const maximum=legacy.reduce((maximum,row)=>Math.max(maximum,row.saved.packet.card.revision),this.highWater());
        this.db.prepare("UPDATE meta SET value=? WHERE key='sequence'").run(String(maximum));
        for(const row of legacy)this.insert({event_id:imported?`legacy:${row.key}:${row.saved.packet.card.revision}`:`legacy:${row.key}`,principal:row.principal,
          card_id:row.saved.packet.card.id,occurred_at:row.saved.packet.card.observed_at,kind:'legacy_import',saved:row.saved});
        this.db.prepare("INSERT OR IGNORE INTO meta VALUES('legacy_import','1')").run();
        this.db.prepare("INSERT OR REPLACE INTO meta VALUES('legacy_seen',?)").run(canonical(current));
        this.db.prepare("DELETE FROM meta WHERE key IN ('legacy_export','legacy_export_pending')").run();
      });
    })().catch(error=>{this.ready=undefined;throw error;});
  }
  private validate(input:ActivityJournalInput):void {
    check([input.event_id,input.principal,input.card_id].every(value=>typeof value==='string'&&value.length>0)&&
      (input.occurred_at===undefined||typeof input.occurred_at==='string'&&Number.isFinite(Date.parse(input.occurred_at))),'ACTIVITY_JOURNAL_EVENT_INVALID');
    if(input.kind==='legacy_import') {
      check(input.saved.packet.card.id===input.card_id&&Number.isSafeInteger(input.saved.packet.card.revision)&&
        input.saved.packet.card.revision>=0,'ACTIVITY_JOURNAL_CARD_INVALID');
    } else if(input.kind==='activity') {
      check(typeof input.payload.session_id==='string'&&input.payload.session_id.length>0&&
        typeof input.payload.processed_event_id==='string'&&input.payload.processed_event_id.length>0&&
        typeof input.payload.action==='string'&&input.payload.action.length>0&&Array.isArray(input.payload.args)&&
        Number.isFinite(input.payload.at_ms),'ACTIVITY_JOURNAL_MUTATION_INVALID');
    } else {
      check(['receipt_ref','confirmation_ref'].includes(input.kind)&&
        Object.keys(input).every(key=>['event_id','principal','card_id','occurred_at','kind','ref','session_id','processed_event_id'].includes(key))&&
        Object.keys(input.ref).every(key=>['run_id','receipt_id','confirmation_id','via_run_id','via_receipt_id'].includes(key))&&
        (input.ref.via_run_id===undefined&&input.ref.via_receipt_id===undefined||
          input.kind==='receipt_ref'&&typeof input.ref.via_run_id==='string'&&input.ref.via_run_id.length>0&&
          typeof input.ref.via_receipt_id==='string'&&input.ref.via_receipt_id.length>0)&&
        (input.kind==='receipt_ref'?typeof input.ref.run_id==='string'&&input.ref.run_id.length>0&&typeof input.ref.receipt_id==='string'&&input.ref.receipt_id.length>0:
          typeof input.ref.confirmation_id==='string'&&input.ref.confirmation_id.length>0),'ACTIVITY_JOURNAL_REFERENCE_INVALID');
    }
  }
  private insert(input:ActivityJournalInput):ActivityJournalEvent {
    const serialized=canonical(input);
    const prior=this.db.prepare('SELECT event FROM events WHERE event_id=?').get(input.event_id) as {event:string}|undefined;
    if(prior) {
      const event=JSON.parse(prior.event) as ActivityJournalEvent;
      const {seq:_seq,recorded_at:_recorded,...original}=event;
      check(canonical(original)===serialized,'ACTIVITY_JOURNAL_EVENT_CONFLICT',409);
      return event;
    }
    const seq=this.highWater()+1;
    check(Number.isSafeInteger(seq),'ACTIVITY_JOURNAL_SEQUENCE_EXHAUSTED',503);
    const event:ActivityJournalEvent={...structuredClone(input),seq,recorded_at:new Date(this.now()).toISOString()};
    this.db.prepare('INSERT INTO events(seq,event_id,principal,card_id,kind,event) VALUES(?,?,?,?,?,?)')
      .run(seq,event.event_id,event.principal,event.card_id,event.kind,canonical(event));
    this.db.prepare("UPDATE meta SET value=? WHERE key='sequence'").run(String(seq));
    return event;
  }
  async append(input:Exclude<ActivityJournalInput,{kind:'legacy_import'}>):Promise<ActivityJournalEvent> {
    // Freeze at the call boundary before initialize() yields to other producers.
    const copy=structuredClone(input);this.validate(copy);await this.initialize();
    return inTransaction(this.db,()=>this.insert(copy));
  }
  async appendActivity(input:ActivityJournalIdentity&{payload:ActivityMutation}):Promise<ActivityJournalEvent> {
    return this.append({...input,kind:'activity'});
  }
  async appendReference(input:Extract<ActivityJournalInput,{kind:'receipt_ref'|'confirmation_ref'}>):Promise<ActivityJournalEvent> {
    // Explicitly select fields: references never acquire receipt or confirmation contents.
    const ref:ActivityReference={...(input.ref.run_id===undefined?{}:{run_id:input.ref.run_id}),
      ...(input.ref.receipt_id===undefined?{}:{receipt_id:input.ref.receipt_id}),
      ...(input.ref.via_run_id===undefined?{}:{via_run_id:input.ref.via_run_id}),
      ...(input.ref.via_receipt_id===undefined?{}:{via_receipt_id:input.ref.via_receipt_id}),
      ...(input.ref.confirmation_id===undefined?{}:{confirmation_id:input.ref.confirmation_id})};
    return this.append({event_id:input.event_id,principal:input.principal,card_id:input.card_id,
      ...(input.occurred_at===undefined?{}:{occurred_at:input.occurred_at}),kind:input.kind,ref,
      ...(input.session_id===undefined?{}:{session_id:input.session_id}),
      ...(input.processed_event_id===undefined?{}:{processed_event_id:input.processed_event_id})});
  }
  events(principal:string,afterSeq=0,limit=1000):ActivityJournalEvent[] {
    check(Number.isSafeInteger(afterSeq)&&afterSeq>=0&&Number.isSafeInteger(limit)&&limit>0&&limit<=1000,
      'ACTIVITY_JOURNAL_CURSOR_INVALID');
    const rows=this.db.prepare('SELECT event FROM events WHERE principal=? AND seq>? ORDER BY seq LIMIT ?')
      .all(principal,afterSeq,limit) as {event:string}[];
    return rows.map(row=>JSON.parse(row.event) as ActivityJournalEvent);
  }
  allEvents(afterSeq=0,limit=1000):ActivityJournalEvent[] {
    return (this.db.prepare('SELECT event FROM events WHERE seq>? ORDER BY seq LIMIT ?').all(afterSeq,limit) as {event:string}[])
      .map(row=>JSON.parse(row.event) as ActivityJournalEvent);
  }
  /** One card's facts in order: a settled card holds none in memory until a late fact arrives. */
  cardEvents(cardId:string):ActivityJournalEvent[] {
    return (this.db.prepare('SELECT event FROM events WHERE card_id=? ORDER BY seq').all(cardId) as {event:string}[])
      .map(row=>JSON.parse(row.event) as ActivityJournalEvent);
  }
  get(eventId:string):ActivityJournalEvent|undefined {
    const row=this.db.prepare('SELECT event FROM events WHERE event_id=?').get(eventId) as {event:string}|undefined;
    return row?JSON.parse(row.event) as ActivityJournalEvent:undefined;
  }
  beginLegacyExport():void {inTransaction(this.db,()=>{
    this.db.prepare("DELETE FROM meta WHERE key='legacy_export'").run();
    this.db.prepare("INSERT OR REPLACE INTO meta VALUES('legacy_export_pending','1')").run();
  });}
  finishLegacyExport(versions:Record<string,number>):void {
    inTransaction(this.db,()=>{
      this.db.prepare("INSERT OR REPLACE INTO meta VALUES('legacy_export',?)").run(canonical(versions));
      this.db.prepare("DELETE FROM meta WHERE key='legacy_export_pending'").run();
    });
  }
  highWater():number {return Number((this.db.prepare("SELECT value FROM meta WHERE key='sequence'").get() as {value:string}).value);}
  close():void {if(this.copy)this.copy.close();else this.db.close();}
}
