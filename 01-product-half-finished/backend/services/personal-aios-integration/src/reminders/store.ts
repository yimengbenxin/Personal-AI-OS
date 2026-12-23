import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {OutboxScheduler,type Transaction} from './engine.ts';
import {iso,scheduleValues,type ScheduleInput,type ScheduleRow} from './schedule.ts';
import {check,ContractError,digest,isIdentifier} from '../contracts.ts';
import {DEFAULT_TIME_ZONE,deploymentTimeZone} from '../deployment-time.ts';
import type {PlatformOperation} from '../platform-operation.ts';

const ddl = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS reminders(
  principal_id TEXT, reminder_id TEXT, device_id TEXT NOT NULL, text TEXT NOT NULL, schedule_kind TEXT NOT NULL,
  fire_at TEXT, cron_expr TEXT, time_zone TEXT NOT NULL, repeat_max INTEGER, fire_count INTEGER NOT NULL,
  state TEXT NOT NULL, next_fire_ms INTEGER, last_fire_ms INTEGER, create_key TEXT, create_fingerprint TEXT,
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, PRIMARY KEY(principal_id,reminder_id)
) STRICT;
CREATE INDEX IF NOT EXISTS reminders_due ON reminders(state,next_fire_ms);
CREATE UNIQUE INDEX IF NOT EXISTS reminders_create_key ON reminders(principal_id,create_key) WHERE create_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS reminder_occurrences(
  principal_id TEXT, occurrence_id TEXT, reminder_id TEXT NOT NULL, device_id TEXT NOT NULL, text TEXT NOT NULL,
  is_once INTEGER NOT NULL, scheduled_at_ms INTEGER NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL,
  retry_after_ms INTEGER NOT NULL, last_error TEXT, created_ms INTEGER NOT NULL, delivered_ms INTEGER,
  PRIMARY KEY(principal_id,occurrence_id)
) STRICT;
CREATE INDEX IF NOT EXISTS reminder_occurrences_pending ON reminder_occurrences(status,retry_after_ms,scheduled_at_ms);`;

export interface ReminderManageInput extends ScheduleInput {
  action:'list'|'create'|'update'|'pause'|'resume'|'remove'; reminder_id?:string; include_completed?:boolean;
  text?:string;
}
type Row = ScheduleRow & {principal_id:string; reminder_id:string; device_id:string; text:string};
function view(r:Row) {
  return {id:r.reminder_id,text:r.text,schedule_kind:r.schedule_kind,fire_at:r.fire_at,cron:r.cron_expr,time_zone:r.time_zone,
    repeat:r.repeat_max,fire_count:r.fire_count,state:r.state,next_fire_at:r.next_fire_ms===null?null:iso(r.next_fire_ms),
    created_at:iso(r.created_ms),updated_at:iso(r.updated_ms)};
}
export type ReminderView=ReturnType<typeof view>;
export type ReminderManageResult={active_once_count:number;limit:64}&(
  {action:'list';reminders:ReminderView[]}|{action:'remove';reminder_id:string;removed:true}|
  {action:'create'|'update'|'pause'|'resume';reminder:ReminderView});
export type ScheduledReminderDelivery={principal_id:string;device_id:string;id:string;text:string;captured_at:string;reminder_id?:string};
type Ports={deliver:(event:ScheduledReminderDelivery)=>Promise<void>;onChanged:(principal:string)=>Promise<void>};
const active="schedule_kind='once' AND state='scheduled' AND next_fire_ms IS NOT NULL";
const invalid='REMINDER_SCHEDULE_INVALID';
async function sync(onChanged:Ports['onChanged'],principal:string) {
  try{await onChanged(principal);}
  catch(e){console.error('REMINDER_SYNC_FAILED',e instanceof ContractError?e.code:'unknown');}
}

export class ReminderScheduler {
  private readonly inTransaction:Transaction;
  private readonly db:DatabaseSync;
  private readonly zone:string;
  private readonly now:()=>number;
  private ports!:Ports;
  private readonly engine:OutboxScheduler<ScheduledReminderDelivery>;

  static using(openOwnerDatabase:(directory:string,file:string,ddl:string,schema:string,code:string)=>DatabaseSync,inTransaction:Transaction) {
    return {open(directory:string,options:{time_zone?:string;now?:()=>number}={}) {
      const zone=deploymentTimeZone(options.time_zone??DEFAULT_TIME_ZONE);
      return new ReminderScheduler(openOwnerDatabase(directory,'reminders.sqlite',ddl,'paios.reminders.v1','REMINDER_STORE'),
        inTransaction,zone,options.now??Date.now);
    }};
  }
  private constructor(db:DatabaseSync,inTransaction:Transaction,zone:string,now:()=>number) {
    this.db=db;
    this.inTransaction=inTransaction;
    this.zone=zone;
    this.now=now;
    this.engine=OutboxScheduler.sqlite<Row,ScheduledReminderDelivery>({
      db,inTransaction,now,tickErrorCode:'REMINDER_TICK_FAILED',invalid,table:'reminders',id:'reminder_id',
      occurrences:'reminder_occurrences',success:'delivered',
      enqueue(r,id,scheduled,once,at){
        db.prepare(`INSERT INTO reminder_occurrences VALUES(?,?,?,?,?,?,?,'pending',0,?,NULL,?,NULL)`)
          .run(r.principal_id,id,r.reminder_id,r.device_id,r.text,Number(once),scheduled,at,at);
      },
      afterEnqueue:async principals=>{for(const principal of principals)await sync(this.ports.onChanged,principal);},
      payload:row=>({principal_id:String(row.principal_id),device_id:String(row.device_id),id:String(row.occurrence_id),
        text:String(row.text),captured_at:iso(Number(row.scheduled_at_ms)),...(row.is_once?{reminder_id:String(row.reminder_id)}:{})}),
      dispatch:event=>this.ports.deliver(event)
    });
  }
  activeOnce(principal:string) {
    const rows=this.db.prepare(`SELECT reminder_id AS id,text,fire_at FROM reminders WHERE principal_id=? AND ${active}
      ORDER BY next_fire_ms,reminder_id`).all(principal) as {id:string;text:string;fire_at:string}[];
    return rows.map(row=>({...row}));
  }
  manage(principal:string,device:string,args:ReminderManageInput,call_key?:string):ReminderManageResult {
    const {action,reminder_id}=args,now=this.now(),db=this.db;
    check(isIdentifier(principal)&&isIdentifier(device),'REMINDER_TOOL_INVALID');
    const result=this.inTransaction<ReminderManageResult>(db,()=>{
      const count=()=>Number(db.prepare(`SELECT count(*) AS n FROM reminders WHERE principal_id=? AND ${active}`).get(principal)!.n);
      const limit=64;
      if(action==='list'){
        const rows=db.prepare(`SELECT * FROM reminders WHERE principal_id=? AND (? OR state!='completed')
          ORDER BY created_ms,reminder_id`).all(principal,Number(!!args.include_completed)) as Row[];
        return {action,reminders:rows.map(view),active_once_count:count(),limit};
      }
      const key=action==='create'&&call_key!==undefined?digest(call_key):null;
      const fingerprint=key?digest(args):null;
      let old:Row|undefined;
      if(action==='create'){
        if(key){
          const prior=db.prepare('SELECT * FROM reminders WHERE principal_id=? AND create_key=?').get(principal,key) as Row|undefined;
          if(prior){
            check(prior.create_fingerprint===fingerprint,'REMINDER_CALL_CONFLICT',409);
            return {action,reminder:view(prior),active_once_count:count(),limit};
          }
        }
      }else{
        check(isIdentifier(reminder_id),'REMINDER_TOOL_INVALID');
        old=db.prepare('SELECT * FROM reminders WHERE principal_id=? AND reminder_id=?').get(principal,reminder_id) as Row|undefined;
        check(old,'REMINDER_NOT_FOUND',404);
        if(action==='remove'){
          db.prepare("DELETE FROM reminder_occurrences WHERE principal_id=? AND reminder_id=? AND status='pending'").run(principal,reminder_id);
          db.prepare('DELETE FROM reminders WHERE principal_id=? AND reminder_id=?').run(principal,reminder_id);
          return {action,reminder_id,removed:true,active_once_count:count(),limit};
        }
        check(old.state!=='completed'||action==='update'&&(args.fire_at!==undefined||args.cron!==undefined),'REMINDER_STATE_INVALID',409);
      }
      const raw=args.text??old?.text;
      const text=typeof raw==='string'&&raw.trim();
      check(text&&!text.includes('\0')&&Array.from(text).length<=2000,'REMINDER_TEXT_INVALID');
      const schedule=scheduleValues(args,old,this.zone,now,invalid,'REMINDER_TIME_IN_PAST');
      // A fired one-shot already owns its delivery id forever, including after a restart.
      const id=!old||old.state==='completed'&&old.schedule_kind==='once'?randomUUID():old.reminder_id;
      const values=[text,...schedule];
      const row=old?db.prepare(`UPDATE reminders SET reminder_id=?,text=?,schedule_kind=?,fire_at=?,cron_expr=?,time_zone=?,repeat_max=?,
        fire_count=?,state=?,next_fire_ms=?,updated_ms=? WHERE principal_id=? AND reminder_id=? RETURNING *`)
        .get(id,...values,now,principal,old.reminder_id):
        db.prepare('INSERT INTO reminders VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?) RETURNING *')
          .get(principal,id,device,...values,key,fingerprint,now,now);
      const active_once_count=count();
      check(active_once_count<=limit,'REMINDER_LIMIT_EXCEEDED',409);
      return {action,reminder:view(row as Row),active_once_count,limit};
    });
    if(action!=='list')this.engine.arm();
    return result;
  }

  start(ports:Ports) {
    this.ports=ports;
    this.engine.start();
  }
  tick(){return this.engine.tick();}
  stop(){return this.engine.stop();}
  close(){this.engine.close();}
}

export function operations({reminders,onChanged}:{reminders:ReminderScheduler|undefined;onChanged:Ports['onChanged']}):PlatformOperation[] {
  return [{id:'platform:reminder_manage',invalid_code:'REMINDER_TOOL_INVALID',
    owner_request:args=>args.action!=='list',gesture_denied:args=>args.action!=='list',
    async run(args,ctx){
      check(reminders,'REMINDER_NOT_CONFIGURED',503);
      if(args.action!=='list')check(await ctx.owner_access(),'REMINDER_OWNER_REQUIRED',403);
      const result=reminders.manage(ctx.principal_id,ctx.device_id,args as unknown as ReminderManageInput,ctx.call_key);
      if(args.action!=='list')await sync(onChanged,ctx.principal_id);
      return result;
    }}];
}
