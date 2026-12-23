import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {check,digest,isIdentifier,type Json} from '../contracts.ts';
import {DEFAULT_TIME_ZONE,deploymentTimeZone} from '../deployment-time.ts';
import type {PlatformOperation,ScheduleOwnerContext,ScheduleSelfCheckInput} from '../platform-operation.ts';
import {OutboxScheduler,type Transaction} from './engine.ts';
import {iso,scheduleValues,type ScheduleInput,type ScheduleRow} from './schedule.ts';

const fields=`device_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT, prompt TEXT NOT NULL, skills_json TEXT NOT NULL,
  origin_processed_event_id TEXT, build_input_ref TEXT, build_origin_json TEXT`;
const ddl=`
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS scheduled_tasks(
  principal_id TEXT, task_id TEXT, ${fields}, schedule_kind TEXT NOT NULL, fire_at TEXT, cron_expr TEXT,
  time_zone TEXT NOT NULL, repeat_max INTEGER, fire_count INTEGER NOT NULL, state TEXT NOT NULL,
  next_fire_ms INTEGER, last_fire_ms INTEGER, create_key TEXT, create_fingerprint TEXT,
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, PRIMARY KEY(principal_id,task_id)
) STRICT;
CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON scheduled_tasks(state,next_fire_ms);
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_tasks_create_key ON scheduled_tasks(principal_id,create_key) WHERE create_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS scheduled_task_occurrences(
  principal_id TEXT, occurrence_id TEXT, task_id TEXT NOT NULL, ${fields}, scheduled_at_ms INTEGER NOT NULL,
  status TEXT NOT NULL, attempts INTEGER NOT NULL, retry_after_ms INTEGER NOT NULL, last_error TEXT,
  created_ms INTEGER NOT NULL, admitted_ms INTEGER, PRIMARY KEY(principal_id,occurrence_id)
) STRICT;
CREATE INDEX IF NOT EXISTS scheduled_task_occurrences_pending ON scheduled_task_occurrences(status,retry_after_ms,scheduled_at_ms);`;

export interface ScheduledTaskManageInput extends ScheduleInput {
  action:'list'|'create'|'update'|'pause'|'resume'|'run'|'remove'; task_id?:string; include_completed?:boolean;
  prompt?:string; title?:string; skills?:string[]; paused?:boolean; build?:boolean; self_check?:ScheduleSelfCheckInput;
}
type Content={
  principal_id:string;task_id:string;device_id:string;kind:'reasoning'|'build';title:string|null;prompt:string;skills_json:string;
  origin_processed_event_id:string|null;build_input_ref:string|null;build_origin_json:string|null;
};
type Row=ScheduleRow & Content;
function view(r:Row){
  return {id:r.task_id,kind:r.kind,title:r.title,prompt:r.prompt,skills:JSON.parse(r.skills_json) as string[],
    schedule_kind:r.schedule_kind,fire_at:r.fire_at,cron:r.cron_expr,time_zone:r.time_zone,repeat:r.repeat_max,
    fire_count:r.fire_count,state:r.state,enabled:r.state==='scheduled',next_fire_at:r.next_fire_ms===null?null:iso(r.next_fire_ms),
    created_at:iso(r.created_ms),updated_at:iso(r.updated_ms)};
}
export type ScheduledTaskView=ReturnType<typeof view>;
export type ScheduledTaskManageResult={action:'list';tasks:ScheduledTaskView[]}|
  {action:'create'|'update'|'pause'|'resume';task:ScheduledTaskView}|
  {action:'run';task_id:string;occurrence_id:string;status:'queued'}|{action:'remove';task_id:string;removed:true};
export type ScheduledTaskEvent={
  principal_id:string;device_id:string;job_id:string;occurrence_id:string;captured_at:string;prompt:string;skills:string[];
  title?:string;origin_processed_event_id?:string;build_input_ref?:string;build_origin?:Json;
};
type Ports={admit:(event:ScheduledTaskEvent)=>Promise<unknown>};
const invalid='SCHEDULE_INVALID';

export class ScheduledTaskScheduler {
  private readonly db:DatabaseSync;
  private readonly inTransaction:Transaction;
  private readonly zone:string;
  private readonly now:()=>number;
  private readonly engine:OutboxScheduler<ScheduledTaskEvent>;
  private ports!:Ports;

  static using(openOwnerDatabase:(directory:string,file:string,ddl:string,schema:string,code:string)=>DatabaseSync,inTransaction:Transaction) {
    return {open(directory:string,options:{time_zone?:string;now?:()=>number}={}) {
      const zone=deploymentTimeZone(options.time_zone??DEFAULT_TIME_ZONE);
      return new ScheduledTaskScheduler(openOwnerDatabase(directory,'scheduled-tasks.sqlite',ddl,'paios.scheduled-tasks.v1','SCHEDULE_STORE'),
        inTransaction,zone,options.now??Date.now);
    }};
  }
  private constructor(db:DatabaseSync,inTransaction:Transaction,zone:string,now:()=>number){
    this.db=db;
    this.inTransaction=inTransaction;
    this.zone=zone;
    this.now=now;
    this.engine=OutboxScheduler.sqlite<Row,ScheduledTaskEvent>({
      db,inTransaction,now,tickErrorCode:'SCHEDULE_TICK_FAILED',invalid,table:'scheduled_tasks',id:'task_id',
      occurrences:'scheduled_task_occurrences',success:'admitted',
      enqueue:(r,id,scheduled,_once,at)=>this.enqueue(r,id,scheduled,at),
      payload(row){
        const r=row as Content & {occurrence_id:string;scheduled_at_ms:number};
        return {principal_id:r.principal_id,device_id:r.device_id,job_id:r.task_id,occurrence_id:r.occurrence_id,
          captured_at:iso(r.scheduled_at_ms),prompt:r.prompt,skills:JSON.parse(r.skills_json),...(r.title?{title:r.title}:{}),
          ...(r.origin_processed_event_id?{origin_processed_event_id:r.origin_processed_event_id}:{}),
          ...(r.build_input_ref?{build_input_ref:r.build_input_ref,build_origin:JSON.parse(r.build_origin_json!)}:{})};
      },
      dispatch:async event=>{await this.ports.admit(event);}
    });
  }
  private enqueue(r:Row,id:string,scheduled:number,now:number){
    this.db.prepare(`INSERT INTO scheduled_task_occurrences VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,?,NULL,?,NULL)`)
      .run(r.principal_id,id,r.task_id,r.device_id,r.kind,r.title,r.prompt,r.skills_json,r.origin_processed_event_id,
        r.build_input_ref,r.build_origin_json,scheduled,now,now);
  }
  manage(owner:ScheduleOwnerContext,args:ScheduledTaskManageInput,call_key?:string):ScheduledTaskManageResult {
    const {action,task_id}=args,{principal_id:principal,device_id}=owner,now=this.now(),db=this.db;
    const result=this.inTransaction<ScheduledTaskManageResult>(db,()=>{
      if(action==='list'){
        const rows=db.prepare(`SELECT * FROM scheduled_tasks WHERE principal_id=? AND (? OR state!='completed')
          ORDER BY created_ms,task_id`).all(principal,Number(!!args.include_completed)) as Row[];
        return {action,tasks:rows.map(view)};
      }
      check(owner.allow_owner_mutation===true,'SCHEDULE_OWNER_REQUIRED',403);
      let old:Row|undefined,key:string|null=null,fingerprint:string|null=null;
      if(action==='create'){
        check(owner.allow_reasoning_create===true,'SCHEDULE_REASONING_OWNER_REQUIRED',403);
        if(args.build){
          check(owner.build_input_ref&&owner.build_origin,'BUILD_TASK_OWNER_REQUIRED',403);
          check(args.fire_at!==undefined&&args.cron===undefined&&args.repeat===undefined&&args.skills===undefined,invalid);
          key=digest(['personal_aios','build',principal,owner.build_input_ref,owner.build_origin.failed_card??null]);
        }else if(call_key!==undefined){
          key=digest(call_key);
          fingerprint=digest(args);
        }
        if(key){
          const prior=db.prepare('SELECT * FROM scheduled_tasks WHERE principal_id=? AND create_key=?').get(principal,key) as Row|undefined;
          if(prior){
            check(prior.create_fingerprint===fingerprint,'SCHEDULE_CALL_CONFLICT',409);
            return {action,task:view(prior)};
          }
        }
      }else{
        check(isIdentifier(task_id),'SCHEDULE_TOOL_INVALID');
        old=db.prepare('SELECT * FROM scheduled_tasks WHERE principal_id=? AND task_id=?').get(principal,task_id) as Row|undefined;
        check(old,'SCHEDULE_NOT_FOUND',404);
        if(action==='remove'){
          db.prepare("DELETE FROM scheduled_task_occurrences WHERE principal_id=? AND task_id=? AND status='pending'").run(principal,task_id);
          db.prepare('DELETE FROM scheduled_tasks WHERE principal_id=? AND task_id=?').run(principal,task_id);
          return {action,task_id,removed:true};
        }
        if(action==='run'){
          check(args.prompt===undefined,invalid);
          check(old.state!=='completed'||old.kind!=='build','SCHEDULE_STATE_INVALID',409);
          const occurrence_id='manual:'+randomUUID();
          this.enqueue(old,occurrence_id,now,now);
          return {action,task_id,occurrence_id,status:'queued'};
        }
        check(old.state!=='completed'||action==='update'&&(args.fire_at!==undefined||args.cron!==undefined),'SCHEDULE_STATE_INVALID',409);
        if(old.kind==='build')check(args.cron===undefined&&args.skills===undefined&&args.repeat===undefined,invalid);
      }
      const prompt=args.prompt??old?.prompt;
      check(prompt&&prompt.trim(),invalid);
      const schedule=scheduleValues(args,old,this.zone,now,invalid,'SCHEDULE_TIME_IN_PAST');
      const id=!old||old.state==='completed'&&old.schedule_kind==='once'?randomUUID():old.task_id;
      const content=[args.title??old?.title??null,prompt,args.skills?JSON.stringify(args.skills):old?.skills_json??'[]'];
      const row=old?db.prepare(`UPDATE scheduled_tasks SET task_id=?,title=?,prompt=?,skills_json=?,schedule_kind=?,fire_at=?,
        cron_expr=?,time_zone=?,repeat_max=?,fire_count=?,state=?,next_fire_ms=?,updated_ms=? WHERE principal_id=? AND task_id=? RETURNING *`)
        .get(id,...content,...schedule,now,principal,old.task_id):
        db.prepare('INSERT INTO scheduled_tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?) RETURNING *')
          .get(principal,id,device_id,args.build?'build':'reasoning',...content,owner.origin_processed_event_id??null,
            args.build?owner.build_input_ref!:null,args.build?JSON.stringify(owner.build_origin):null,...schedule,key,fingerprint,now,now);
      return {action,task:view(row as Row)};
    });
    if(action!=='list')this.engine.arm();
    return result;
  }
  start(ports:Ports){
    this.ports=ports;
    this.engine.start();
  }
  tick(){return this.engine.tick();}
  stop(){return this.engine.stop();}
  close(){this.engine.close();}
}

export function taskOperations({tasks}:{tasks:ScheduledTaskScheduler|undefined}):PlatformOperation[]{
  return [{id:'platform:scheduled_task_manage',invalid_code:'SCHEDULE_TOOL_INVALID',
    async run(args,ctx){
      check(tasks&&ctx.schedule_context,'SCHEDULE_NOT_CONFIGURED',503);
      const owner=await ctx.schedule_context(args.self_check as ScheduleSelfCheckInput|undefined);
      return tasks.manage(owner,args as unknown as ScheduledTaskManageInput,ctx.call_key);
    }}];
}
