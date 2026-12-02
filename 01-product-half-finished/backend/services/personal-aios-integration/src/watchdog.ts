import {digest} from './contracts.ts';
import {NATIVE_TERMINAL_STATUSES} from './hermes-client.ts';
import {createHmac} from 'node:crypto';

export interface WatchdogRun {
  principal_id:string;processed_event_id:string;run_id?:string;state:string;created_at_ms:number;
  cancel_requested_at_ms?:number;
  native:{status:string;progress_at_ms?:number;waiting_for_owner:boolean}|null;
  calls:{task_id:string;invocation:string}[]|null;
}
export interface WatchdogChild {
  principal_id:string;run_id?:string;root_raw_ref?:string;child_id:string;state:'active'|'queued'|'terminal'|'missing'|'unknown';
}
export interface WatchdogSnapshot {
  observed_at_ms:number;
  known_owners:string[];
  admission:{max_wait_ms:number;fence:{paused:boolean;background_count:number;active_count:number;available_events:number;available_bytes:number;foreground_reserve_bytes:number};runs:WatchdogRun[];children?:WatchdogChild[]}|null;
  phone?:{observed_at_ms:number;jobs:{principal_id:string;job_id:string;status:string;at_ms:number;deadline_at_ms?:number}[]}|null;
  usage:{owner:string;local_date:string;known_cny:number;estimated_cny:number;unknown_attempts:number;foreign_currency_attempts:number;threshold_cny:number}[]|null;
}
export type WatchdogKind='stuck'|'stop_pending'|'release_pending'|'repeat'|'backlog'|'child_missing'|'phone_timeout'|'phone_interrupted'|'cost'|'unknown';
export interface WatchdogAlert {
  principal_id:string;id:string;kind:WatchdogKind;at_ms:number;scope:string;suggestion:'check'|'stop'|'release'|'none';
}
const FRESH_MS=120_000;
export const watchdogKey=(root:string)=>createHmac('sha256',root).update('paios.watchdog.v1').digest('hex');
export const watchdogSuggestion=(kind:WatchdogKind):WatchdogAlert['suggestion']=>kind==='unknown'?'none':kind==='stop_pending'?'stop':kind==='release_pending'?'release':'check';
const issue=(principal_id:string,kind:WatchdogKind,identity:unknown,at_ms:number,scope:string):WatchdogAlert=>({
  principal_id,id:`watchdog:${digest([principal_id,kind,identity])}`,kind,at_ms,scope,suggestion:watchdogSuggestion(kind)});
export const watchdogPhoneAlert=(principal:string,job:string,at:number,kind:'phone_timeout'|'phone_interrupted')=>issue(principal,kind,job,at,'phone');

/** Classify source facts only. The caller owns observation and notification, never execution. */
export function watchdogAlerts(snapshot:WatchdogSnapshot,now:number,knownOwners:Iterable<string>=[]):WatchdogAlert[] {
  const alerts:WatchdogAlert[]=[],runs=snapshot.admission?.runs??[],children=snapshot.admission?.children??[];
  const principals=new Set([...knownOwners,...runs.map(run=>run.principal_id),...children.map(child=>child.principal_id),...(snapshot.usage??[]).map(usage=>usage.owner),
    ...(snapshot.phone?.jobs??[]).map(job=>job.principal_id)]);
  if(now-snapshot.observed_at_ms>FRESH_MS){
    for(const principal of principals)alerts.push(issue(principal,'unknown','all',now,'all'));
    return alerts;
  }
  for(const run of runs){
    const {principal_id:principal,processed_event_id:task,run_id}=run;
    const scope=run_id?`run:${run_id}`:`task:${task}`;
    if((!run_id&&['pending','submitting','retryable','reconcile_required'].includes(run.state)||run.native?.status==='queued')&&
       now-run.created_at_ms>=Math.max(60_000,snapshot.admission!.max_wait_ms/2))
      alerts.push(issue(principal,'backlog',task,now,scope));
    if(!run_id)continue;
    if(!run.native||!run.calls){
      alerts.push(issue(principal,'unknown',scope,now,scope));continue;
    }
    if(NATIVE_TERMINAL_STATUSES.has(run.native.status)){
      const progress=run.native.progress_at_ms;
      if(progress===undefined)alerts.push(issue(principal,'unknown',scope,now,scope));
      else if(now-Math.max(progress,run.created_at_ms)>=snapshot.admission!.max_wait_ms)
        alerts.push(issue(principal,'release_pending',[run_id,progress],now,scope));
      continue;
    }
    if(['running','stopping'].includes(run.native.status)&&!run.native.waiting_for_owner){
      const progress=run.native.progress_at_ms,cancel=run.cancel_requested_at_ms;
      if(cancel!==undefined&&now-cancel>=snapshot.admission!.max_wait_ms)alerts.push(issue(principal,'stop_pending',[run_id,cancel],now,scope));
      else if(progress===undefined)alerts.push(issue(principal,'unknown',scope,now,scope));
      else if(now-Math.max(progress,cancel??progress)>=snapshot.admission!.max_wait_ms)
        alerts.push(issue(principal,'stuck',[run_id,progress],now,scope));
    }
    if(!['queued','running','stopping','waiting_for_approval'].includes(run.native.status)||
      run.native.status==='waiting_for_approval'&&!run.native.waiting_for_owner)alerts.push(issue(principal,'unknown',scope,now,scope));
    const calls=new Map<string,number>();
    for(const call of run.calls){const key=JSON.stringify([call.task_id,call.invocation]);calls.set(key,(calls.get(key)??0)+1);}
    for(const [key,count] of calls)if(count>=3)alerts.push(issue(principal,'repeat',[run_id,key],now,scope));
  }
  for(const child of children){
    const identity=[child.root_raw_ref??child.run_id,child.child_id],scope=`child:${digest(identity)}`;
    if(child.state==='missing'||child.state==='unknown')
      alerts.push(issue(child.principal_id,child.state==='missing'?'child_missing':'unknown',identity,now,scope));
  }
  if(snapshot.phone&&now-snapshot.phone.observed_at_ms<=FRESH_MS){
    for(const job of snapshot.phone.jobs)if(job.status==='timed_out'||job.deadline_at_ms!==undefined&&now>=job.deadline_at_ms&&
      ['accepted','running','waiting','stopping'].includes(job.status))
      alerts.push(watchdogPhoneAlert(job.principal_id,job.job_id,now,'phone_timeout'));
    else if(job.status==='unknown')
      alerts.push(issue(job.principal_id,'unknown','phone',now,'phone'));
  }else if(snapshot.phone!==undefined)for(const principal of principals)alerts.push(issue(principal,'unknown','phone',now,'phone'));
  for(const usage of snapshot.usage??[]){
    if(usage.known_cny+usage.estimated_cny>usage.threshold_cny)alerts.push(issue(usage.owner,'cost',usage.local_date,now,'usage'));
    if(usage.unknown_attempts||usage.foreign_currency_attempts)alerts.push(issue(usage.owner,'unknown','usage',now,'usage'));
  }
  for(const scope of ['admission','usage'] as const)if(!snapshot[scope])for(const principal of principals)
    alerts.push(issue(principal,'unknown',scope,now,scope));
  return alerts;
}

export const watchdogText:Record<WatchdogKind,string>={
  stuck:'有一件任务很久没有新进展，可能卡住了。建议先检查；我不会自动停止它。',
  stop_pending:'你要求停止的任务还没有停止确认。建议先检查；我不会自动再发停止请求。',
  release_pending:'任务执行端已结束，准入仍保留较久。请先核对终态和输出，再决定是否释放；我不会自动释放。',
  repeat:'有一件任务反复进行了相同调用。建议先检查；我没有更改任务。',
  backlog:'有一件任务排队较久。建议先检查积压情况；我不会更改已派发的任务。',
  child_missing:'子任务的父任务已结束，活动和排队登记及会话都未找到。建议先检查；我不会自动重做。',
  phone_timeout:'云手机任务报告了超时或超过了时限，结果可能还不清楚。建议先核查；我不会自动重做或停止它。',
  phone_interrupted:'云手机执行器重启，任务被中断，结果可能还不清楚。建议先核查；我不会自动重做它。',
  cost:'今天已知和估算的模型费用超过了既有提醒线。建议查看用量；估算不是账单。',
  unknown:'有一部分状态暂时读不到或已经过期，现在无法判断是否正常。',
};
