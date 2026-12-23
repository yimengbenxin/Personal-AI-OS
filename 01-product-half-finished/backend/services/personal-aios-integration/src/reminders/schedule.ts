import {Cron} from 'croner';
import {check,ContractError,sha256} from '../contracts.ts';
import {deploymentTimeZone} from '../deployment-time.ts';

export const iso=(ms:number)=>new Date(ms).toISOString();
export function validateZone(zone:string,invalid:string) {
  check(!/^[+-]/u.test(zone),invalid);
  try{return deploymentTimeZone(zone);}catch{throw new ContractError(invalid);}
}
export function parseFireAt(at:string,invalid:string) {
  check(/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/u.test(at)
    &&Number.isFinite(Date.parse(at))&&iso(Date.parse(at.slice(0,10))).startsWith(at.slice(0,10)),invalid);
  return Date.parse(at);
}
export function nextCron(expr:string,timezone:string,after:number,invalid:string) {
  // Exclude Croner's aliases and Quartz extensions while retaining named months and weekdays.
  check(expr.split(/\s+/u).length===5&&!/[?#@+lw]/iu.test(expr.replace(/jul|wed/giu,'')),invalid);
  return advanceCron(expr,timezone,after,invalid);
}
// An existing reminder may predate stricter input validation. Keep advancing its stored expression.
export function advanceCron(expr:string,timezone:string,after:number,invalid:string) {
  let next;
  try{next=new Cron(expr,{timezone,paused:true,mode:'5-part'}).nextRun(new Date(after));}
  catch{throw new ContractError(invalid);}
  check(next,invalid);
  return next.getTime();
}

export function occurrenceId(id:string,once:boolean,scheduledMs:number) {
  return once?id:id+':'+sha256(iso(scheduledMs)).slice(0,16);
}

export type ScheduleRow={
  schedule_kind:'once'|'cron'; fire_at:string|null; cron_expr:string|null; time_zone:string;
  repeat_max:number|null; fire_count:number; state:'scheduled'|'paused'|'completed'; next_fire_ms:number|null;
  created_ms:number; updated_ms:number; create_fingerprint:string|null;
};
export type ScheduleInput={fire_at?:string;cron?:string;time_zone?:string;repeat?:number};
export function scheduleValues(args:ScheduleInput&{action:string;paused?:boolean},old:ScheduleRow|undefined,
  defaultZone:string,now:number,invalid:string,past:string) {
  const {action}=args;
  const zone=args.time_zone??old?.time_zone??defaultZone;
  validateZone(zone,invalid);
  const changed=args.fire_at!==undefined||args.cron!==undefined;
  const once=changed?args.fire_at!==undefined:old?.schedule_kind==='once';
  const repeat=once?null:args.repeat??old?.repeat_max??null;
  check(old||changed,invalid);
  const fires=changed?0:old!.fire_count;
  check(args.repeat===undefined||!once&&Number.isInteger(args.repeat)&&args.repeat>fires&&args.repeat<=1000,invalid);
  const paused=action==='pause'||action==='create'&&args.paused||action==='update'&&old?.state==='paused';
  let fire:string|null=null,cron:string|null=null,next:number;
  if(once){
    const at=args.fire_at??old!.fire_at!;
    check(args.cron===undefined,invalid);
    next=parseFireAt(at,invalid);
    if(action!=='pause')check(next>now,past);
    fire=iso(next);
  }else{
    cron=(args.cron??old?.cron_expr)?.trim()??'';
    if(action==='update'&&!changed&&zone===old?.time_zone&&old.next_fire_ms!==null)next=old.next_fire_ms;
    else next=args.cron===undefined?advanceCron(cron,zone,now,invalid):nextCron(cron,zone,now,invalid);
  }
  return [once?'once':'cron',fire,cron,zone,repeat,fires,paused?'paused':'scheduled',paused?null:next];
}
