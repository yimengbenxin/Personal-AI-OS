import type {DatabaseSync} from 'node:sqlite';
import type {ActivityReference} from './activity-journal.ts';
import type {WorkerEvidence} from './admission-hooks.ts';
import type {StoragePort} from './memory/storage-entry.ts';
import {canonical,check,digest,id} from './contracts.ts';
import {inTransaction} from './memory/owner-db-entry.ts';

export interface WorkOrigin {
  principal_id:string;job_id:string;origin_processed_event_id?:string;run_id?:string;session_id?:string;
  native_child_id?:string|null;call_id?:string;effect?:string;confirmation_id?:string;doer?:WorkActor;
}
export interface WorkActor {kind:'run'|'native_child'|'phone'|'camera';id:string}
/** Omitted evidence is unknown. null identifies a verified root dispatcher, never an unknown worker. */
export interface WorkRecord extends WorkOrigin {
  kind:'phone'|'camera'|'worker';parent_work_id?:string|null;dispatcher?:WorkActor|null;
  worker_state?:WorkerEvidence['state'];stop_requested_ref?:string;end_ref?:string;end_refs?:string[];child_session_id?:string;parent_child_id?:string;
  stop_requested_at?:string;ended_at?:string;result_ref?:ActivityReference;result_revision?:number;finished_at?:string;
  completion_owner?:WorkActor;recipient?:WorkActor;offered_ref?:string;processed_ref?:string;served_to?:string;served_revision?:number;payment_result?:true;
  publication_ref?:string|null;ack_ref?:string|null;
  delivery?:'offered'|'processed'|'published'|'acknowledged';
  report_ref?:{processed_event_id:string;session_id:string;run_id:string;reply_epoch:number};
  prior_owner_ref?:{publication_ref?:string;ack_ref?:string};voice_delivery_ref?:string|null;
  report_failure?:{code:string;status:number;stage?:string;reason?:string}|null;
}

/** Identity and handoff evidence share the activity owner's database; receipts and output remain their authorities. */
export class WorkRecords {
  private readonly db:DatabaseSync;
  constructor(db:DatabaseSync) {this.db=db;}
  get(principal:string,workId:string):WorkRecord|undefined {
    const row=this.db.prepare('SELECT record FROM work_records WHERE principal=? AND work_id=?').get(principal,workId) as {record:string}|undefined;
    return row?JSON.parse(row.record) as WorkRecord:undefined;
  }
  principals(workId:string):string[] {
    return (this.db.prepare("SELECT principal FROM work_records WHERE work_id=? AND json_extract(record,'$.kind')='phone' AND json_type(record,'$.origin_processed_event_id')='text' ORDER BY principal").all(workId) as {principal:string}[])
      .map(row=>row.principal);
  }
  list(principal:string):WorkRecord[] {
    return (this.db.prepare('SELECT record FROM work_records WHERE principal=? ORDER BY work_id').all(principal) as {record:string}[])
      .map(row=>JSON.parse(row.record) as WorkRecord);
  }
  put(record:WorkRecord):WorkRecord {
    id(record.principal_id);id(record.job_id);
    return inTransaction(this.db,()=>{
      const prior=this.get(record.principal_id,record.job_id);
      for(const field of ['kind','origin_processed_event_id','run_id','session_id','native_child_id','call_id','effect','confirmation_id'] as const)
        check(prior?.[field]===undefined||record[field]===undefined||prior[field]===record[field],'WORK_RECORD_ORIGIN_CONFLICT',409);
      const merged={...prior,...record};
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
          const worker_id=`worker:${digest({principal_id,origin_processed_event_id,native_child_id})}`;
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
    inTransaction(this.db,()=>{
      const records=this.list(principal);
      for(const record of records){
        if(record.kind!=='worker'||record.run_id!==runId||!records.some(job=>job.kind==='phone'&&job.parent_work_id===record.job_id))continue;
        const worker=workers.find(item=>item.child_id===record.doer?.id);
        if(!worker)continue;
        const {child_id,state,...evidence}=worker;
        this.put({...record,...evidence,worker_state:record.end_ref||record.end_refs?.length?'terminal':state});
      }
    });
  }
  /** Repeated startup/import only fills facts not already held by the record. Old stores remain rollback material. */
  async importOrigins(storage:StoragePort):Promise<void> {
    const origins:WorkOrigin[]=[];
    for(const key of await storage.list('errand-origins')) {
      const source=JSON.parse(Buffer.from(await storage.read('errand-origins',key)).toString()) as WorkOrigin;
      check(key===digest({principal_id:source.principal_id,job_id:source.job_id}),'ERRAND_ORIGIN_BINDING_INVALID');
      if(source.origin_processed_event_id){
        const prior=this.get(source.principal_id,source.job_id);
        let session=source.session_id??prior?.session_id;
        if(!session)try{
          session=JSON.parse(Buffer.from(await storage.read('d-session-bindings',digest({principal_id:source.principal_id,
            processed_event_id:source.origin_processed_event_id}))).toString()).session_id;
        }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
        if(session){
          source.session_id=session;
          if(!source.run_id&&!prior?.run_id)try{
            source.run_id=JSON.parse(Buffer.from(await storage.read('run-bindings',digest({principal_id:source.principal_id,
              session_id:session,processed_event_id:source.origin_processed_event_id}))).toString()).run_id;
          }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
        }
      }
      origins.push(source);
    }
    inTransaction(this.db,()=>{
      for(const origin of origins)this.bind(origin);
    });
  }
}
