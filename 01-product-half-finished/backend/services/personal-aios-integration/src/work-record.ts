import {pathToFileURL} from 'node:url';
import {lstatSync,readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {ActivityReference} from './activity-journal.ts';
import type {ChildArchiveOutcome,ChildRoot,HookChildFact,WorkerEvidence} from './admission-hooks.ts';
import type {HarnessRunBinding} from './harness-port.ts';
import type {NativeRun} from './hermes-client.ts';
import type {StoragePort} from './memory/storage-entry.ts';
import type {ScopeRunBinding} from '../../../../../capability/sdk/ts/receipt.ts';
import {canonical,check,ContractError,digest,id,isIdentifier,type ProcessedEvent} from './contracts.ts';
import {inTransaction,openReadOnlySnapshot,resetOwnerDatabase,resetRowCounts} from './memory/owner-db-entry.ts';

export type WorkKind='phone'|'camera'|'worker'|'session'|'request'|'run'|'amendment';
const RESETTABLE_KINDS=new Set<WorkKind>(['request','run','amendment']);
export interface ChildStopIntentRecord {
  stop_id:string;principal_id:string;run_id:string;session_id:string;processed_event_id:string;
  child_id:string;native_session_id:string;profile:HarnessRunBinding['profile'];
}
export interface AmendmentIntentRecord {
  native_binding:HarnessRunBinding;amendment_id:string;principal_id:string;session_id:string;target_session_id:string;
  target_processed_event_id?:string;run_id:string;processed_event_id:string;target?:'main';child_id?:string;seq?:number;text:string;
}
export interface AmendmentReceiptRecord {
  amendment_id:string;run_id:string;processed_event_id:string;status:'pending'|'queued'|'processed'|'missed'|'unknown';
  target?:'main';child_id?:string;seq?:number;target_native_session_id?:string;
  principal_id?:string;session_id?:string;task_id?:string;turn_id?:string;api_request_id?:string|null;tool_call_id?:string;
}
export interface AmendmentImportSummary {complete:boolean;skipped_corrupt:number;failed_transient:number}
export interface WorkOrigin {
  principal_id:string;job_id:string;origin_processed_event_id?:string;run_id?:string;session_id?:string;
  native_child_id?:string|null;call_id?:string;effect?:string;confirmation_id?:string;doer?:WorkActor;
}
export interface WorkActor {kind:'run'|'native_child'|'phone'|'camera';id:string}
/** Omitted evidence is unknown. null identifies a verified root dispatcher, never an unknown worker. */
export interface WorkRecord extends WorkOrigin {
  kind:WorkKind;parent_work_id?:string|null;dispatcher?:WorkActor|null;
  worker_state?:WorkerEvidence['state'];stop_requested_ref?:string;end_ref?:string;end_refs?:string[];child_session_id?:string;parent_child_id?:string;started_at?:string;
  stop_requested_at?:string;stop_attempted_at?:string;ended_at?:string;result_ref?:ActivityReference;result_revision?:number;finished_at?:string;
  completion_owner?:WorkActor;recipient?:WorkActor;offered_ref?:string;processed_ref?:string;served_to?:string;served_revision?:number;payment_result?:true;
  publication_ref?:string|null;ack_ref?:string|null;
  delivery?:'offered'|'processed'|'published'|'acknowledged';
  report_ref?:{processed_event_id:string;session_id:string;run_id:string;reply_epoch:number};
  prior_owner_ref?:{publication_ref?:string;ack_ref?:string};voice_delivery_ref?:string|null;
  report_failure?:{code:string;status:number;stage?:string;reason?:string}|null;
  event_id?:string;raw_ref?:string;
  output_target?:{device_id:string;device_type:string;route_version:string;output_modes:string[]};
  output_target_meta?:{d_sha256:string;source:ProcessedEvent['source']};
  handoff?:{event_id:string;final_processed_event_id:string;handoff_processed_event_id?:string;different_input?:boolean};
  admission_id?:string;state?:string;native_session_id?:string;scope_session_id?:string;
  cancel_requested_at_ms?:number;terminal_status?:string;
  payload_sha256?:string;arrival_seq?:number;run_order?:number;idempotency_key?:string;
  created_at_ms?:number;deadline_ms?:number;policy_version?:string;retry_reason?:string;
  conversation_released?:true;native_binding?:HarnessRunBinding;seal_order?:number;
  admission_reason?:string;terminal_native?:NativeRun;scope_binding?:ScopeRunBinding;
  child_stop_intent?:ChildStopIntentRecord;amendment_intent?:AmendmentIntentRecord;
  amendment_queued?:AmendmentReceiptRecord;amendment_receipt?:AmendmentReceiptRecord;amendment_disposed?:true;
  amendment_id?:string;target?:'main'|'child';seq?:number;
  hook_profile?:string;child_root?:ChildRoot;hook_root_run_id?:string;hook_root_terminal?:string;
  hook_owner?:string;parent_known?:true;child_archive?:ChildArchiveOutcome;hook_facts?:Record<string,HookChildFact>;
}

export type CallHandoffCompletion={processed_event_id:string;handoff_processed_event_id?:string;different_input?:boolean};
export const sessionWorkId=(sessionId:string):string=>`session:${digest({session_id:sessionId})}`;
export const requestWorkId=(principalId:string,processedEventId:string):string=>`request:${digest({principal_id:principalId,processed_event_id:processedEventId})}`;
export const handoffWorkId=(principalId:string,eventId:string):string=>`handoff:${digest({principal_id:principalId,event_id:eventId})}`;
export const runWorkId=(key:string):string=>`run:${key}`;
export const workerWorkId=(principalId:string,originProcessedEventId:string,nativeChildId:string):string=>`worker:${digest({principal_id:principalId,origin_processed_event_id:originProcessedEventId,native_child_id:nativeChildId})}`;

export const amendmentWorkId=(amendmentId:string):string=>`amendment:${amendmentId}`;
export const amendmentQueuedReceiptKey=(amendmentId:string):string=>digest([amendmentId,'queued']);
export function collectAmendmentResetKeys(records:readonly {namespace:string;key:string;value:unknown}[],
  processedIds:ReadonlySet<string>,runIds:ReadonlyMap<string,string>):Set<string> {
  const keys=new Set<string>();
  for(const {namespace,key,value} of records){
    if(namespace!=='run-amendment-intents'&&namespace!=='run-amendment-receipts')continue;
    const v=value as {processed_event_id?:string;run_id?:string;principal_id?:string};
    const match=v?.processed_event_id!==undefined?processedIds.has(v.processed_event_id):
      v?.run_id&&runIds.has(v.run_id)&&(v.principal_id===undefined||runIds.get(v.run_id)===v.principal_id);
    if(!match)continue;
    keys.add(key);
    if(namespace==='run-amendment-intents')keys.add(amendmentQueuedReceiptKey(key));
  }
  return keys;
}
export function amendmentRecord(intent:AmendmentIntentRecord,queued?:AmendmentReceiptRecord,done?:AmendmentReceiptRecord):WorkRecord {
  return {principal_id:intent.principal_id,job_id:amendmentWorkId(intent.amendment_id),kind:'amendment',
    origin_processed_event_id:intent.processed_event_id,run_id:intent.run_id,amendment_intent:intent,
    ...(queued?{amendment_queued:queued}:{}),...(done?{amendment_receipt:done}:{}),
    ...(done?.status==='processed'?{amendment_disposed:true}:{})};
}
export function mainAmendmentReceipt(intent:AmendmentIntentRecord,queued?:AmendmentReceiptRecord,unread?:string[]):AmendmentReceiptRecord {
  const {amendment_id,run_id,processed_event_id,seq}=intent;
  return {amendment_id,run_id,processed_event_id,target:'main',...(seq!==undefined?{seq}:{}),
    status:unread?.includes(amendment_id)?'missed':queued?(unread?'processed':'queued'):'unknown'};
}
export function corruptAmendment(error:unknown):boolean {
  return error instanceof SyntaxError||error instanceof ContractError&&
    (error.code==='AMENDMENT_IDENTITY_INVALID'||error.code==='WORK_RECORD_ORIGIN_CONFLICT');
}
export async function readAmendmentRecord(storage:StoragePort,key:string,work?:WorkRecords,listed=false):Promise<WorkRecord|undefined> {
  const prior=work?.getByWorkId(amendmentWorkId(key));
  let source=prior?.amendment_intent;
  if(listed||!source){
    try{source=JSON.parse(Buffer.from(await storage.read('run-amendment-intents',key)).toString());}
    catch(error){if(!listed&&(error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    check(source?.amendment_id===key&&isIdentifier(amendmentWorkId(key))&&isIdentifier(source.principal_id)&&
      isIdentifier(source.processed_event_id)&&isIdentifier(source.run_id)&&
      (source.target!=='main'||source.target_session_id&&source.target_processed_event_id)&&
      (!source.child_id||source.native_binding?.requested_session_id),'AMENDMENT_IDENTITY_INVALID');
    check(!prior||prior.principal_id===source.principal_id,'WORK_RECORD_ORIGIN_CONFLICT',409);
  }
  const intent=source;
  const receipt=async(k:string)=>{
    try{
      const value=JSON.parse(Buffer.from(await storage.read('run-amendment-receipts',k)).toString()) as AmendmentReceiptRecord;
      check(value?.amendment_id===key&&value.processed_event_id===intent.processed_event_id&&value.run_id===intent.run_id&&
        (value.principal_id===undefined||value.principal_id===intent.principal_id),'AMENDMENT_IDENTITY_INVALID');
      return value;
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  };
  const queued=prior?.amendment_queued??await receipt(amendmentQueuedReceiptKey(key));
  let done=prior?.amendment_receipt??await receipt(key);
  if(work&&intent.target==='main'&&!done){
    const run=work.findByRun(intent.principal_id,intent.run_id,'run').find(r=>
      (!r.session_id||r.session_id===intent.target_session_id)&&(!r.origin_processed_event_id||r.origin_processed_event_id===intent.target_processed_event_id));
    const unread=run&&work.terminalNative(run.principal_id,run.job_id)?.unprocessed_amendment_ids;
    if(unread){
      const conclusion=mainAmendmentReceipt(intent,queued,unread);
      if(conclusion.status!=='unknown')done=conclusion;
    }
  }
  const row=amendmentRecord(intent,queued,done);
  if(!work||work.readOnly)return {...prior,...row};
  if(prior?.amendment_intent&&prior.origin_processed_event_id===intent.processed_event_id&&prior.run_id===intent.run_id&&
    queued===prior.amendment_queued&&done===prior.amendment_receipt&&(!row.amendment_disposed||prior.amendment_disposed))return prior;
  return work.put(row);
}

function toHandoffRecord(eventId:string,value:CallHandoffCompletion):NonNullable<WorkRecord['handoff']> {
  return {event_id:eventId,final_processed_event_id:value.processed_event_id,
    ...(value.handoff_processed_event_id?{handoff_processed_event_id:value.handoff_processed_event_id}:{}),
    ...(value.different_input?{different_input:true}:{})};
}
function fromHandoffRecord(record:NonNullable<WorkRecord['handoff']>):CallHandoffCompletion {
  return {processed_event_id:record.final_processed_event_id,
    ...(record.handoff_processed_event_id?{handoff_processed_event_id:record.handoff_processed_event_id}:{}),
    ...(record.different_input?{different_input:true}:{})};
}
export async function readSessionOwner(storage:StoragePort,session:string,work?:WorkRecords,backfill=true):Promise<string|undefined> {
  const recorded=work?.sessionOwner(session);
  if(recorded!==undefined)return recorded;
  try {
    const owner=(JSON.parse(new TextDecoder().decode(await storage.read('session-owners',digest({session_id:session})))) as {principal_id?:string}).principal_id;
    if(owner&&work&&backfill&&!work.readOnly)work.put({principal_id:owner,job_id:sessionWorkId(session),kind:'session',session_id:session});
    return owner;
  } catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
}
export async function writeSessionOwner(storage:StoragePort,principal:string,session:string,work?:WorkRecords):Promise<void> {
  id(session);
  const existing=await readSessionOwner(storage,session,work);
  check(existing===undefined||existing===principal,'SESSION_SCOPE_DENIED',403);
  if(work){
    const recorded=work.sessionOwner(session);
    check(recorded===undefined||recorded===principal,'SESSION_SCOPE_DENIED',403);
    work.put({principal_id:principal,job_id:sessionWorkId(session),kind:'session',session_id:session});
    return;
  }
  const owner=JSON.parse(new TextDecoder().decode(await storage.publish('session-owners',digest({session_id:session}),
    Buffer.from(canonical({principal_id:principal}))))) as {principal_id:string};
  check(owner.principal_id===principal,'SESSION_SCOPE_DENIED',403);
}
export async function readHandoffCompletion(storage:StoragePort,principal:string,eventId:string,work?:WorkRecords):Promise<CallHandoffCompletion|undefined> {
  const recorded=work?.handoff(principal,eventId);
  if(recorded)return recorded;
  let saved:CallHandoffCompletion;
  try {saved=JSON.parse(Buffer.from(await storage.read('call-handoff-completions',digest({principal_id:principal,event_id:eventId}))).toString('utf8'));}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  if(work&&!work.readOnly)work.put({principal_id:principal,job_id:handoffWorkId(principal,eventId),kind:'request',
    origin_processed_event_id:saved.handoff_processed_event_id??saved.processed_event_id,event_id:eventId,handoff:toHandoffRecord(eventId,saved)});
  return saved;
}
export async function writeHandoffCompletion(storage:StoragePort,principal:string,eventId:string,originProcessedEventId:string,
  value:CallHandoffCompletion,work?:WorkRecords):Promise<void> {
  if(work){
    const workId=handoffWorkId(principal,eventId);
    const prior=await readHandoffCompletion(storage,principal,eventId,work);
    if(prior)check(prior.processed_event_id===value.processed_event_id,'CALL_HANDOFF_CONFLICT',409);
    const recorded=work.get(principal,workId);
    if(recorded)check(recorded.handoff?.final_processed_event_id===value.processed_event_id&&
      (recorded.origin_processed_event_id===undefined||recorded.origin_processed_event_id===originProcessedEventId),'CALL_HANDOFF_CONFLICT',409);
    if(!recorded?.handoff||recorded.origin_processed_event_id===undefined)
      work.put({principal_id:principal,job_id:workId,kind:'request',origin_processed_event_id:originProcessedEventId,
        event_id:eventId,handoff:recorded?.handoff??toHandoffRecord(eventId,value)});
    return;
  }
  const completion=JSON.parse(new TextDecoder().decode(await storage.publish('call-handoff-completions',
    digest({principal_id:principal,event_id:eventId}),Buffer.from(canonical(value))))) as CallHandoffCompletion;
  check(completion.processed_event_id===value.processed_event_id,'CALL_HANDOFF_CONFLICT',409);
}

export interface RunBindingView {run_id: string; session_id: string; native_binding:HarnessRunBinding; run_order?: number}
export interface RunTerminalView {seal_order?:number; status: 'completed' | 'cancelled' | 'expired' | 'failed'; run_id: string | null; admission_reason?: string; native?: NativeRun}
export const WORK_RUN_RECORDS_SCHEMA_VERSION='paios.work-run-records.v1';
export type WorkRunRecordsMap={
  'run-bindings':Record<string,RunBindingView>;
  'run-terminals':Record<string,RunTerminalView>;
  'run-cancel-intents':Record<string,{at_ms:number}>;
  'run-conversation-releases':Record<string,{run_id?:string}>;
};
export type WorkRunDiagnosticError={code:string;field:string;cause:string;next_action:string};
export type WorkRunRecordsResponseV1={schema_version:typeof WORK_RUN_RECORDS_SCHEMA_VERSION}&
  ({ok:true;records:WorkRunRecordsMap}|{ok:false;error:WorkRunDiagnosticError});
export const runRecordKey=(principal_id:string,session_id:string,processed_event_id:string)=>digest({principal_id,session_id,processed_event_id});

export function projectRunBinding(row?:WorkRecord):RunBindingView|undefined {
  if(row?.run_id!==undefined&&row.session_id!==undefined&&row.native_binding!==undefined)
    return {run_id:row.run_id,session_id:row.session_id,native_binding:structuredClone(row.native_binding),
      ...(row.run_order!==undefined?{run_order:row.run_order}:{})};
}
export function projectRunTerminal(row?:WorkRecord,nativeSource?:WorkRecords):RunTerminalView|undefined {
  if(row?.terminal_status===undefined)return;
  const native=nativeSource?(row.terminal_native??nativeSource.terminalNative(row.principal_id,row.job_id,true)):undefined;
  return {status:row.terminal_status as RunTerminalView['status'],run_id:row.run_id??null,
    ...(row.seal_order!==undefined?{seal_order:row.seal_order}:{}),
    ...(row.admission_reason!==undefined?{admission_reason:row.admission_reason}:{}),
    ...(native!==undefined?{native:structuredClone(native)}:{})};
}
export function projectRunCancelIntent(row?:WorkRecord) {
  if(row?.cancel_requested_at_ms!==undefined)return {at_ms:row.cancel_requested_at_ms};
}
export function projectRunConversationRelease(row?:WorkRecord) {
  if(row?.conversation_released)return row.run_id===undefined?{}:{run_id:row.run_id};
}

function present(path:string,directory=false):boolean {
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if(!stat)return false;
  check(directory?stat.isDirectory():stat.isFile(),'WORK_RUN_PATH_UNSAFE');
  return true;
}
function legacyRun<N extends keyof WorkRunRecordsMap>(root:string,namespace:N,key:string):WorkRunRecordsMap[N][string]|undefined {
  const directory=join(root,namespace),path=join(directory,key);
  if(!present(directory,true)||!present(path))return;
  const record=JSON.parse(readFileSync(path,'utf8'));
  check(record&&typeof record==='object'&&!Array.isArray(record),'WORK_RUN_RECORD_INVALID');
  if(namespace==='run-terminals')delete record.native;
  return record;
}
export function readRunBinding(root:string,principal:string,session:string,event:string,work?:WorkRecords):RunBindingView|undefined {
  const opened=work?undefined:WorkRecords.openReadOnlyForStorage(root);
  try{return (work??opened?.work)?.runBinding(principal,session,event)??
    legacyRun(root,'run-bindings',runRecordKey(principal,session,event));}
  finally{opened?.close();}
}
export function readRunTerminal(root:string,principal:string,session:string,event:string,work?:WorkRecords):RunTerminalView|undefined {
  const opened=work?undefined:WorkRecords.openReadOnlyForStorage(root);
  try{return (work??opened?.work)?.runTerminal(principal,session,event)??
    legacyRun(root,'run-terminals',runRecordKey(principal,session,event));}
  finally{opened?.close();}
}

const journalDirectory=(root:string)=>join(root,'activity-journal');
type SchemaError='ACTIVITY_JOURNAL_SCHEMA_UNSUPPORTED'|'RESET_DATABASE_SCHEMA_UNSUPPORTED';
/** Identity and handoff evidence share the activity owner's database; receipts and output remain their authorities. */
export class WorkRecords {
  static openReadOnlyForStorage(root:string,schemaError?:SchemaError) {
    if(present(root,true))return WorkRecords.openReadOnly(journalDirectory(root),schemaError);
  }
  static openReadOnly(directory:string,schemaError:SchemaError='ACTIVITY_JOURNAL_SCHEMA_UNSUPPORTED') {
    const path=join(directory,'activity-journal.sqlite');
    if(!present(directory,true)||!present(path))return;
    return WorkRecords.checkedReader(openReadOnlySnapshot(path),schemaError);
  }
  private static checkedReader(snapshot:ReturnType<typeof openReadOnlySnapshot>,schemaError:SchemaError) {
    try {
      snapshot.db.exec('PRAGMA query_only=ON');
      const schema=snapshot.db.prepare("SELECT value FROM meta WHERE key='schema'").get() as {value:string}|undefined;
      check(schema?.value==='paios.activity-journal.v1',schemaError,schemaError==='RESET_DATABASE_SCHEMA_UNSUPPORTED'?400:503);
      if(!snapshot.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_records'").get()){
        snapshot.close();return undefined;
      }
      return {work:new WorkRecords(snapshot.db,true),close:snapshot.close};
    } catch(error){snapshot.close();throw error;}
  }
  private static openHot(root:string) {
    const directory=journalDirectory(root),path=join(directory,'activity-journal.sqlite');
    if(!present(root,true)||!present(directory,true)||!present(path))return;
    const wal=present(path+'-wal'),shm=present(path+'-shm');
    // A checkpointed WAL database must not acquire fresh sidecars during offline preview.
    const dbPath=wal?path:pathToFileURL(path).href+'?immutable=1';
    try{
      const db=new DatabaseSync(dbPath,{readOnly:true});
      return WorkRecords.checkedReader({db,close:()=>db.close()},'ACTIVITY_JOURNAL_SCHEMA_UNSUPPORTED');
    }catch(error){
      const code=(error as {errcode:number}).errcode&255;
      if(!wal||shm||(code!==8&&code!==14))throw error;
      return WorkRecords.openReadOnlyForStorage(root);
    }
  }
  runBinding(principal:string,session:string,event:string) {
    return projectRunBinding(this.get(principal,runWorkId(runRecordKey(principal,session,event))));
  }
  runTerminal(principal:string,session:string,event:string,includeNative=false) {
    return projectRunTerminal(this.get(principal,runWorkId(runRecordKey(principal,session,event))),includeNative?this:undefined);
  }
  static readRunSnapshot(root:string,{key,work}:{key?:string;work?:WorkRecords|null}={}):WorkRunRecordsResponseV1 {
    const schema_version=WORK_RUN_RECORDS_SCHEMA_VERSION;
    const records:WorkRunRecordsMap={'run-bindings':{},'run-terminals':{},'run-cancel-intents':{},'run-conversation-releases':{}};
    const valid=/^[a-f0-9]{64}$/u;
    let field='key';
    try{
      check(key===undefined||valid.test(key),'WORK_RUN_KEY_INVALID');
      field='work_records';
      const opened=work===undefined?WorkRecords.openHot(root):undefined;
      try{
        work=work??opened?.work;
        const rows=key===undefined?work?.listByKindAll('run')??[]:[work?.getByWorkId(runWorkId(key))];
        for(const row of rows){
          if(!row?.job_id.startsWith('run:'))continue;
          const id=row.job_id.slice(4);
          if(!valid.test(id))continue;
          const binding=projectRunBinding(row),terminal=projectRunTerminal(row);
          const cancel=projectRunCancelIntent(row),release=projectRunConversationRelease(row);
          if(binding)records['run-bindings'][id]=binding;
          if(terminal)records['run-terminals'][id]=terminal;
          if(cancel)records['run-cancel-intents'][id]=cancel;
          if(release)records['run-conversation-releases'][id]=release;
        }
      }finally{opened?.close();}
      for(const namespace of Object.keys(records) as (keyof WorkRunRecordsMap)[]){
        field=namespace;
        const directory=join(root,namespace);
        if(!present(directory,true))continue;
        for(const id of key===undefined?readdirSync(directory):[key]){
          if(!valid.test(id)||records[namespace][id])continue;
          const value=legacyRun(root,namespace,id);
          if(value)records[namespace][id]=value;
        }
      }
      return {schema_version,ok:true,records};
    }catch(error){
      const code=error instanceof ContractError?error.code:'WORK_RUN_READ_FAILED';
      const cause=error instanceof Error?(error as NodeJS.ErrnoException).code??error.name:'unknown';
      return {schema_version,ok:false,error:{code,field,cause,
        next_action:'Check the storage path, permissions and activity journal schema.'}};
    }
  }
  static resetConversation(target:string|{storage_root:string},removed:ReadonlyMap<string,{principal_id:string;processed_event_id:string}>,
    runIds:ReadonlyMap<string,string>,apply=false) {
    const directory=typeof target==='string'?target:journalDirectory(target.storage_root);
    return resetOwnerDatabase(join(directory,'activity-journal.sqlite'),['paios.activity-journal.v1'],apply,db=>{
      if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_records'").get())
        return resetRowCounts('work-records',[],()=>false);
      const hasPayloads=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_record_payloads'").get());
      const rawRows=hasPayloads
        ?db.prepare("SELECT w.principal,w.work_id,w.record,COALESCE(p.payload,'') AS payload FROM work_records w LEFT JOIN work_record_payloads p ON p.principal=w.principal AND p.work_id=w.work_id AND p.payload_kind='terminal_native'").all()
        :db.prepare('SELECT principal,work_id,record FROM work_records').all();
      const rows=rawRows.map(r=>{
        const item:Record<string,unknown>={principal:r.principal,work_id:r.work_id,record:r.record};
        if(typeof r.payload==='string'&&r.payload.length>0)item.payload=r.payload;
        return item;
      });
      const origins=new Set([...removed.values()].map(v=>JSON.stringify([v.principal_id,v.processed_event_id])));
      const matched=new Set<Record<string,unknown>>();
      for(const row of rows){
        const record=JSON.parse(String(row.record)) as WorkRecord;
        if(!RESETTABLE_KINDS.has(record.kind))continue;
        if(typeof record.origin_processed_event_id==='string'&&origins.has(JSON.stringify([record.principal_id,record.origin_processed_event_id]))
          ||(record.kind!=='amendment'||record.origin_processed_event_id===undefined)
            &&typeof record.run_id==='string'&&runIds.get(record.run_id)===record.principal_id)matched.add(row);
      }
      const result=resetRowCounts('work-records',rows,row=>matched.has(row));
      if(apply&&result.delete_count){
        const removePayloads=hasPayloads?db.prepare('DELETE FROM work_record_payloads WHERE principal=? AND work_id=?'):undefined;
        const remove=db.prepare('DELETE FROM work_records WHERE principal=? AND work_id=?');
        for(const row of matched){
          const principal=String(row.principal),workId=String(row.work_id);
          removePayloads?.run(principal,workId);
          remove.run(principal,workId);
        }
      }
      return result;
    });
  }
  private readonly db:DatabaseSync;
  readonly readOnly:boolean;
  private payloadsTableReady=false;
  constructor(db:DatabaseSync,readOnly=false) {this.db=db;this.readOnly=readOnly;}
  private hasPayloadsTable():boolean {
    if(this.payloadsTableReady)return true;
    const exists=Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_record_payloads'").get());
    if(exists)this.payloadsTableReady=true;
    return exists;
  }
  terminalNative(principal:string,workId:string,alreadyReadHot=false):NativeRun|undefined {
    if(this.hasPayloadsTable()){
      const row=this.db.prepare("SELECT payload FROM work_record_payloads WHERE principal=? AND work_id=? AND payload_kind='terminal_native'")
        .get(principal,workId) as {payload:string}|undefined;
      if(row)return JSON.parse(row.payload) as NativeRun;
    }
    return alreadyReadHot?undefined:this.get(principal,workId)?.terminal_native;
  }
  get(principal:string,workId:string):WorkRecord|undefined {
    const row=this.db.prepare('SELECT record FROM work_records WHERE principal=? AND work_id=?').get(principal,workId) as {record:string}|undefined;
    return row?JSON.parse(row.record) as WorkRecord:undefined;
  }
  getByWorkId(workId:string):WorkRecord|undefined {
    const rows=this.db.prepare('SELECT record FROM work_records WHERE work_id=? ORDER BY principal').all(workId) as {record:string}[];
    check(rows.length<=1,'WORK_RECORD_IDENTITY_CONFLICT',409);
    return rows[0]?JSON.parse(rows[0].record) as WorkRecord:undefined;
  }
  findChildStopIntent(stopId:string):ChildStopIntentRecord|undefined {
    const row=this.db.prepare("SELECT record FROM work_records WHERE json_extract(record,'$.kind')='worker' AND json_extract(record,'$.child_stop_intent.stop_id')=?").get(stopId);
    return row?(JSON.parse(String(row.record)) as WorkRecord).child_stop_intent:undefined;
  }
  listPendingAmendmentRecords():WorkRecord[] {
    return this.db.prepare(`SELECT record FROM work_records WHERE work_id>'' AND json_extract(record,'$.kind')='amendment'
      AND json_extract(record,'$.amendment_intent') IS NOT NULL AND json_extract(record,'$.amendment_disposed') IS NULL`)
      .all().map(row=>JSON.parse(String(row.record)) as WorkRecord);
  }
  async importAmendments(storage:StoragePort):Promise<AmendmentImportSummary> {
    check(!this.readOnly,'WORK_RECORDS_READ_ONLY',503);
    const summary={complete:true,skipped_corrupt:0,failed_transient:0};
    const deferred=()=>{console.error('AMENDMENT_IMPORT_DEFERRED');summary.failed_transient++;summary.complete=false;};
    try{
      for(const key of await storage.list('run-amendment-intents')){
        try{await readAmendmentRecord(storage,key,this,true);}
        catch(error){
          if(corruptAmendment(error)){console.error('AMENDMENT_IMPORT_SKIPPED',digest(key));summary.skipped_corrupt++;}
          else deferred();
        }
      }
    }catch{deferred();}
    return summary;
  }
  findRunByRunId(runId:string,sessionId?:string):WorkRecord|undefined {
    const rows=(this.db.prepare("SELECT record FROM work_records WHERE json_extract(record,'$.kind')='run' AND json_extract(record,'$.run_id')=?").all(runId) as {record:string}[])
      .map(row=>JSON.parse(row.record) as WorkRecord);
    const matched=sessionId===undefined?rows:rows.filter(row=>row.session_id===sessionId);
    return matched.length===1?matched[0]:undefined;
  }
  listByKindAll(kind:WorkKind):WorkRecord[] {
    return (this.db.prepare("SELECT record FROM work_records WHERE json_extract(record,'$.kind')=? ORDER BY principal,work_id").all(kind) as {record:string}[])
      .map(row=>JSON.parse(row.record) as WorkRecord);
  }
  listRunKeys(namespace:'admissions'|'run-bindings'|'run-cancel-intents'):string[] {
    const predicate=namespace==='admissions'
      ?"json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.payload_sha256') IS NOT NULL"
      :namespace==='run-bindings'
        ?"json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.run_id') IS NOT NULL AND json_extract(record, '$.native_binding') IS NOT NULL"
        :"json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.cancel_requested_at_ms') IS NOT NULL";
    return (this.db.prepare(`SELECT work_id FROM work_records WHERE ${predicate}`).all() as {work_id:string}[])
      .filter(row=>row.work_id.startsWith('run:')).map(row=>row.work_id.slice(4));
  }
  listRunBindingHomes():string[] {
    return (this.db.prepare("SELECT DISTINCT COALESCE(json_extract(record, '$.native_binding.profile_home'), 'default') AS home FROM work_records WHERE json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.run_id') IS NOT NULL AND json_extract(record, '$.native_binding') IS NOT NULL").all() as {home:string}[])
      .map(row=>row.home);
  }
  listRunBindingSummaries():{key:string;principal_id:string;session_id:string;processed_event_id:string;run_id:string}[] {
    return (this.db.prepare("SELECT work_id, principal, json_extract(record, '$.session_id') AS session_id, json_extract(record, '$.origin_processed_event_id') AS processed_event_id, json_extract(record, '$.run_id') AS run_id FROM work_records WHERE json_extract(record, '$.kind') = 'run' AND json_extract(record, '$.run_id') IS NOT NULL AND json_extract(record, '$.native_binding') IS NOT NULL").all() as
      {work_id:string;principal:string;session_id:string|null;processed_event_id:string|null;run_id:string|null}[])
      .filter(row=>row.work_id.startsWith('run:')&&typeof row.session_id==='string'&&typeof row.processed_event_id==='string'&&typeof row.run_id==='string')
      .map(row=>({key:row.work_id.slice(4),principal_id:row.principal,session_id:row.session_id!,processed_event_id:row.processed_event_id!,run_id:row.run_id!}));
  }
  listByHookProfile(profile:string,kind?:'run'|'worker'):WorkRecord[] {
    const sql=`SELECT record FROM work_records WHERE json_extract(record,'$.hook_profile')=?${kind===undefined?'':" AND json_extract(record,'$.kind')=?"} ORDER BY principal,work_id`;
    return (this.db.prepare(sql).all(...(kind===undefined?[profile]:[profile,kind])) as {record:string}[])
      .map(row=>JSON.parse(row.record) as WorkRecord);
  }
  handoff(principal:string,eventId:string):CallHandoffCompletion|undefined {
    const recorded=this.get(principal,handoffWorkId(principal,eventId))?.handoff;
    return recorded?fromHandoffRecord(recorded):undefined;
  }
  requestSession(principal:string,processedEventId:string):string|undefined {
    return this.get(principal,requestWorkId(principal,processedEventId))?.session_id;
  }
  principals(workId:string):string[] {
    return (this.db.prepare("SELECT principal FROM work_records WHERE work_id=? AND json_extract(record,'$.kind')='phone' AND json_type(record,'$.origin_processed_event_id')='text' ORDER BY principal").all(workId) as {principal:string}[])
      .map(row=>row.principal);
  }
  list(principal:string):WorkRecord[] {
    return (this.db.prepare('SELECT record FROM work_records WHERE principal=? ORDER BY work_id').all(principal) as {record:string}[])
      .map(row=>JSON.parse(row.record) as WorkRecord);
  }
  private byField(field:'kind'|'origin_processed_event_id'|'run_id'|'session_id'|'parent_work_id'|'scope_session_id',principal:string,value:string,kind?:WorkKind):WorkRecord[] {
    const sql=`SELECT record FROM work_records WHERE principal=? AND json_extract(record,'$.${field}')=?${kind===undefined?'':" AND +json_extract(record,'$.kind')=?"} ORDER BY +work_id`;
    return (this.db.prepare(sql).all(...(kind===undefined?[principal,value]:[principal,value,kind])) as {record:string}[])
      .map(row=>JSON.parse(row.record) as WorkRecord);
  }
  listByKind(principal:string,kind:WorkKind):WorkRecord[] {return this.byField('kind',principal,kind);}
  findByOrigin(principal:string,originProcessedEventId:string,kind?:WorkKind):WorkRecord[] {
    return this.byField('origin_processed_event_id',principal,originProcessedEventId,kind);
  }
  findByRun(principal:string,runId:string,kind?:WorkKind):WorkRecord[] {return this.byField('run_id',principal,runId,kind);}
  findBySession(principal:string,sessionId:string,kind?:WorkKind):WorkRecord[] {return this.byField('session_id',principal,sessionId,kind);}
  findByParent(principal:string,parentWorkId:string,kind?:WorkKind):WorkRecord[] {return this.byField('parent_work_id',principal,parentWorkId,kind);}
  findByScope(principal:string,scopeSessionId:string):WorkRecord[] {return this.byField('scope_session_id',principal,scopeSessionId);}
  sessionOwner(sessionId:string):string|undefined {
    const owners=(this.db.prepare("SELECT DISTINCT principal FROM work_records WHERE json_extract(record,'$.kind')='session' AND json_extract(record,'$.session_id')=?").all(sessionId) as {principal:string}[])
      .map(row=>row.principal);
    check(owners.length<=1,'SESSION_OWNER_CONFLICT',409);
    return owners[0];
  }
  put(record:WorkRecord):WorkRecord {
    check(!this.readOnly,'WORK_RECORDS_READ_ONLY',503);
    id(record.principal_id);id(record.job_id);
    return inTransaction(this.db,()=>{
      const prior=this.get(record.principal_id,record.job_id);
      for(const field of ['kind','origin_processed_event_id','run_id','session_id','native_child_id','call_id','effect','confirmation_id'] as const)
        check(prior?.[field]===undefined||record[field]===undefined||prior[field]===record[field],'WORK_RECORD_ORIGIN_CONFLICT',409);
      const {terminal_native:priorNative,...priorHot}=prior??{};
      const {terminal_native:nextNative,...recordHot}=record;
      const coldNative=nextNative??priorNative;
      const merged={...priorHot,...recordHot} as WorkRecord;
      if(coldNative!==undefined&&this.hasPayloadsTable()){
        this.db.prepare(`INSERT INTO work_record_payloads(principal,work_id,payload_kind,payload) VALUES(?,?,'terminal_native',?)
          ON CONFLICT(principal,work_id,payload_kind) DO UPDATE SET payload=excluded.payload`)
          .run(record.principal_id,record.job_id,canonical(coldNative));
      }else if(coldNative!==undefined){
        merged.terminal_native=coldNative;
      }
      this.db.prepare(`INSERT INTO work_records(principal,work_id,record) VALUES(?,?,?)
        ON CONFLICT(principal,work_id) DO UPDATE SET record=excluded.record`).run(record.principal_id,record.job_id,canonical(merged));
      return structuredClone(merged);
    });
  }
  update(principal:string,workId:string,patch:Partial<Omit<WorkRecord,'principal_id'|'job_id'|'kind'>>):WorkRecord {
    return inTransaction(this.db,()=>{
      const record=this.get(principal,workId);check(record,'WORK_RECORD_NOT_FOUND',404);
      return this.put({...record,...patch});
    });
  }
  bind(source:WorkOrigin):WorkRecord {
    const {principal_id,job_id,origin_processed_event_id,run_id,session_id,native_child_id,call_id,effect,confirmation_id,doer}=source;
    id(principal_id);id(job_id);id(origin_processed_event_id);
    const kind=job_id.startsWith('camera:')?'camera':'phone';
    const imported:WorkRecord={principal_id,job_id,kind,origin_processed_event_id,...(run_id===undefined?{}:{run_id}),
      ...(session_id===undefined?{}:{session_id}),...(call_id===undefined?{}:{call_id}),
      ...(effect===undefined?{}:{effect}),...(confirmation_id===undefined?{}:{confirmation_id}),...(doer===undefined?{}:{doer})};
    return inTransaction(this.db,()=>{
      if(native_child_id!==undefined){
        imported.native_child_id=native_child_id;
        if(native_child_id!==null){
          const worker_id=workerWorkId(principal_id,origin_processed_event_id,native_child_id);
          imported.parent_work_id=worker_id;imported.dispatcher={kind:'native_child',id:native_child_id};
          this.put({principal_id,job_id:worker_id,kind:'worker',origin_processed_event_id,
            ...(run_id===undefined?{}:{run_id}),...(session_id===undefined?{}:{session_id}),
            doer:{kind:'native_child',id:native_child_id}});
        }else {imported.parent_work_id=null;if(run_id)imported.dispatcher={kind:'run',id:run_id};}
      }
      return this.put(imported);
    });
  }
  bindWorkers(principal:string,runId:string,workers:WorkerEvidence[]):void {
    if(!runId||!workers.length)return;
    inTransaction(this.db,()=>{
      for(const record of this.findByRun(principal,runId,'worker')){
        if(!this.findByParent(principal,record.job_id,'phone').length)continue;
        const worker=workers.find(item=>item.child_id===record.doer?.id);
        if(!worker)continue;
        const {child_id,state,...evidence}=worker;
        this.put({...record,...evidence,worker_state:record.end_ref||record.end_refs?.length?'terminal':state});
      }
    });
  }
  /** Repeated startup/import only fills facts not already held by the record. Old stores remain rollback material. */
  async importOrigins(storage:StoragePort):Promise<void> {
    check(!this.readOnly,'WORK_RECORDS_READ_ONLY',503);
    const origins:WorkOrigin[]=[];
    for(const key of await storage.list('errand-origins')) {
      const source=JSON.parse(Buffer.from(await storage.read('errand-origins',key)).toString()) as WorkOrigin;
      check(key===digest({principal_id:source.principal_id,job_id:source.job_id}),'ERRAND_ORIGIN_BINDING_INVALID');
      if(source.origin_processed_event_id){
        const prior=this.get(source.principal_id,source.job_id);
        let session=source.session_id??prior?.session_id??this.get(source.principal_id,requestWorkId(source.principal_id,source.origin_processed_event_id))?.session_id;
        if(!session)try{
          session=JSON.parse(Buffer.from(await storage.read('d-session-bindings',digest({principal_id:source.principal_id,
            processed_event_id:source.origin_processed_event_id}))).toString()).session_id;
        }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
        if(session){
          source.session_id=session;
          if(!source.run_id&&!prior?.run_id){
            const runKey=runRecordKey(source.principal_id,session,source.origin_processed_event_id);
            const recorded=this.get(source.principal_id,runWorkId(runKey));
            if(recorded?.kind==='run'&&recorded.run_id)source.run_id=recorded.run_id;
            else try{
              source.run_id=JSON.parse(Buffer.from(await storage.read('run-bindings',runKey)).toString()).run_id;
            }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
          }
        }
      }
      origins.push(source);
    }
    inTransaction(this.db,()=>{
      for(const origin of origins)this.bind(origin);
    });
  }
}
