import type {DatabaseSync,SQLOutputValue} from 'node:sqlite';
import {ContractError} from '../contracts.ts';
import {advanceCron,occurrenceId,type ScheduleRow} from './schedule.ts';

export type Transaction=<T>(db:DatabaseSync,work:()=>T)=>T;
type Key={principal_id:string;occurrence_id:string};
export interface OutboxDriver<TPayload> {
  db:DatabaseSync;
  inTransaction:Transaction;
  now:()=>number;
  tickErrorCode:string;
  nextDueMs():number|null;
  enqueueDue(now:number):string[];
  afterEnqueue?(keys:string[]):Promise<void>;
  pendingKeys(now:number):Key[];
  loadOccurrence(principal:string,id:string):{scheduled_at_ms:number;attempts:number;payload:TPayload}|undefined;
  dispatch(payload:TPayload):Promise<void>;
  markDispatched(principal:string,id:string,at:number):void;
  markFailed(principal:string,id:string,status:'pending'|'expired',retry:number,error:string):void;
}

export class OutboxScheduler<TPayload> {
  private readonly driver:OutboxDriver<TPayload>;
  private stopped=true;
  private timer:NodeJS.Timeout|undefined;
  private tickWork:Promise<number>|undefined;

  constructor(driver:OutboxDriver<TPayload>){this.driver=driver;}

  static sqlite<R extends ScheduleRow & {principal_id:string},T>(options:
    Pick<OutboxDriver<T>,'db'|'inTransaction'|'now'|'tickErrorCode'|'afterEnqueue'|'dispatch'> & {
      table:string;id:keyof R & string;occurrences:string;success:'delivered'|'admitted';invalid:string;
      enqueue(row:R,id:string,scheduled:number,once:boolean,now:number):void;
      payload(row:Record<string,SQLOutputValue>):T;
    }) {
    const {db,table,id,occurrences,success}=options;
    return new OutboxScheduler<T>({
      ...options,
      nextDueMs:()=>db.prepare(`SELECT min(ms) AS ms FROM (
        SELECT min(next_fire_ms) AS ms FROM ${table} WHERE state='scheduled' UNION ALL
        SELECT min(retry_after_ms) FROM ${occurrences} WHERE status='pending')`).get()!.ms as number|null,
      enqueueDue(now){
        const changed=new Set<string>();
        const due=db.prepare(`SELECT * FROM ${table} WHERE state='scheduled' AND next_fire_ms<=? ORDER BY next_fire_ms`).all(now) as R[];
        for(const r of due){
          const scheduled=r.next_fire_ms!,once=r.schedule_kind==='once',fires=r.fire_count+1,key=String(r[id]);
          options.enqueue(r,occurrenceId(key,once,scheduled),scheduled,once,now);
          const next=once||r.repeat_max!==null&&fires>=r.repeat_max?null:advanceCron(r.cron_expr!,r.time_zone,now,options.invalid);
          db.prepare(`UPDATE ${table} SET state=?,next_fire_ms=?,fire_count=?,last_fire_ms=?,updated_ms=?
            WHERE principal_id=? AND ${id}=?`).run(next===null?'completed':'scheduled',next,fires,scheduled,now,r.principal_id,key);
          if(once&&options.afterEnqueue)changed.add(r.principal_id);
        }
        return [...changed];
      },
      pendingKeys:now=>db.prepare(`SELECT principal_id,occurrence_id FROM ${occurrences}
        WHERE status='pending' AND retry_after_ms<=? ORDER BY scheduled_at_ms`).all(now) as Key[],
      loadOccurrence(principal,key){
        const row=db.prepare(`SELECT * FROM ${occurrences} WHERE principal_id=? AND occurrence_id=?`).get(principal,key);
        if(row)return {scheduled_at_ms:Number(row.scheduled_at_ms),attempts:Number(row.attempts),payload:options.payload(row)};
      },
      markDispatched(principal,key,at){
        db.prepare(`UPDATE ${occurrences} SET status='${success}',${success}_ms=? WHERE principal_id=? AND occurrence_id=?`)
          .run(at,principal,key);
      },
      markFailed(principal,key,status,retry,error){
        db.prepare(`UPDATE ${occurrences} SET status=?,attempts=attempts+1,retry_after_ms=?,last_error=?
          WHERE principal_id=? AND occurrence_id=?`).run(status,retry,error,principal,key);
      }
    });
  }

  start(){
    this.stopped=false;
    this.wake();
  }
  private wake=()=>{void this.tick().catch(e=>console.error(this.driver.tickErrorCode,e instanceof ContractError?e.code:'unknown'));};
  arm(){
    clearTimeout(this.timer);
    if(this.stopped||this.tickWork)return;
    const due=this.driver.nextDueMs();
    if(due!==null)this.timer=setTimeout(this.wake,Math.max(0,Math.min(due-this.driver.now(),60_000))).unref();
  }
  tick():Promise<number> {
    if(this.tickWork)return this.tickWork;
    if(this.stopped)return Promise.resolve(0);
    clearTimeout(this.timer);
    this.tickWork=Promise.resolve().then(async()=>{
      const d=this.driver,now=d.now();
      const changed=d.inTransaction(d.db,()=>d.enqueueDue(now));
      await d.afterEnqueue?.(changed);
      let delivered=0;
      for(const {principal_id,occurrence_id} of d.pendingKeys(now)){
        // A remove may have cancelled this retry while another delivery was in flight.
        const row=d.loadOccurrence(principal_id,occurrence_id);
        if(!row)continue;
        try{await d.dispatch(row.payload);}
        catch(e){
          const failed=d.now(),expired=failed-row.scheduled_at_ms>=86_400_000;
          const backoff=Math.min(60_000*2**row.attempts,15*60_000);
          d.markFailed(principal_id,occurrence_id,expired?'expired':'pending',failed+backoff,e instanceof ContractError?e.code:'unknown');
          continue;
        }
        d.markDispatched(principal_id,occurrence_id,d.now());
        delivered++;
      }
      return delivered;
    }).finally(()=>{this.tickWork=undefined;this.arm();});
    return this.tickWork;
  }
  async stop(){
    this.stopped=true;
    clearTimeout(this.timer);
    await this.tickWork;
  }
  close(){
    this.stopped=true;
    clearTimeout(this.timer);
    if(this.driver.db.isOpen)this.driver.db.close();
  }
}
