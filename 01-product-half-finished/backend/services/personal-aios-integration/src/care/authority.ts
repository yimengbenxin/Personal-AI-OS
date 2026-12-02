import {DEFAULT_TIME_ZONE} from '../deployment-time.ts';
import type {DatabaseSync} from 'node:sqlite';
import {digest,principalAttribution,DeliveryStageError,type CaptureLocation,type ProcessedEvent} from '../contracts.ts';
import {inTransaction,openOwnerDatabase,resetOwnerDatabase,resetRowCounts} from '../memory/owner-db-entry.ts';
import {join} from 'node:path';
import type {StoredSample} from '../health/store.ts';
import type {RegisteredDevice} from '../source-authority.ts';

/** The display name explicitly designated by the owner's native memory. */
export function ownerMemoryName(entries: readonly string[]): string | undefined {
  return entries.map(e=>/(?:称呼|名字)[:：]\s*([^\s，。,;；]{1,16})/u.exec(e)?.[1]).find(Boolean);
}
/** Host services used by the deterministic fall safety flow. */
export interface CarePorts {
  reach(principal:string,device:string,id:string,text:string,at_ms?:number):Promise<{spoken:string}|void>;
  memory():Promise<string[]>;
}
/** Older signals are history (a health backlog, reprocessed audio), never a check-in. */
const FRESH_MS=15*60_000,RECENT_MS=72*3600_000;
const SCHEMA='paios.care-store.v1';
const DDL=`
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS events(care_id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,device_id TEXT NOT NULL,at_ms INTEGER NOT NULL,
  reached INTEGER NOT NULL DEFAULT 0,answered INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX IF NOT EXISTS events_time ON events(principal_id,at_ms);
CREATE TABLE IF NOT EXISTS escalations(care_id TEXT PRIMARY KEY REFERENCES events(care_id),principal_id TEXT NOT NULL,device_id TEXT NOT NULL,
  at_ms INTEGER NOT NULL,due_ms INTEGER NOT NULL,location TEXT,state TEXT NOT NULL CHECK(state IN ('armed','cancelled','firing','fired')),outcome TEXT) STRICT;
CREATE TABLE IF NOT EXISTS timeline(principal_id TEXT NOT NULL,at_ms INTEGER NOT NULL,line TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS timeline_time ON timeline(principal_id,at_ms);
CREATE TABLE IF NOT EXISTS decisions(care_id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,input TEXT NOT NULL,payload TEXT) STRICT;
INSERT INTO meta(key,value) VALUES('fall-outbound-policy','disabled') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`;
/** Deployment-local time for the owner and their contacts. */
const stamp=(ms:number,timeZone:string)=>new Intl.DateTimeFormat('zh-CN',{timeZone,month:'numeric',day:'numeric',weekday:'short',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',timeZoneName:'shortOffset'}).format(ms);
const failed=(code:string)=>(error:unknown)=>console.error(code,error instanceof Error?error.message:'unknown');

/** Fall observations can prompt a check-in; they never send an external alert. */
export class CareAuthority {
  static resetConversation(directory:string,cutoff:number,apply=false) {
    return resetOwnerDatabase(join(directory,'care.sqlite'),[SCHEMA],apply,db=>{
      const rows=db.prepare('SELECT rowid,* FROM timeline').all();
      const selected=(r:Record<string,unknown>)=>Number(r.at_ms)<cutoff&&/^(主人：|依米[：（]|关心未送达[：（]|关心送达未确认：)/u.test(String(r.line));
      const result=resetRowCounts('care-conversation',rows,selected);
      if(apply)for(const row of rows.filter(selected))db.prepare('DELETE FROM timeline WHERE rowid=?').run(Number(row.rowid));
      return result;
    });
  }
  private readonly time_zone:string;
  private readonly db:DatabaseSync;private readonly now:()=>number;
  private ports:CarePorts|undefined;
  private constructor(db:DatabaseSync,now:()=>number,time_zone:string){this.db=db;this.now=now;this.time_zone=time_zone;}
  static open(directory:string,now:()=>number=Date.now,time_zone=DEFAULT_TIME_ZONE):CareAuthority {
    return new CareAuthority(openOwnerDatabase(directory,'care.sqlite',DDL,SCHEMA,'CARE_STORE'),now,time_zone);
  }
  attach(ports:CarePorts):void {
    this.ports=ports;
    this.db.prepare("UPDATE timeline SET line=replace(line,'依米（送达中）：','关心送达未确认：') WHERE line LIKE '依米（送达中）：%'").run();
  }
  close():void {
    this.ports=undefined;if(this.db.isOpen)this.db.close();
  }
  /** A fresh positive Watch fall sample gets one check-in. Other health observations belong to the main timeline. */
  synced(source:RegisteredDevice,_session:string,metric:string,samples:StoredSample[]):void {
    if(metric!=='numberOfTimesFallen')return;
    for(const sample of samples)if(sample.value!==null&&sample.value>0)
      void this.fall(source,sample).catch(failed('CARE_SIGNAL_FAILED'));
  }
  private async fall(source:RegisteredDevice,sample:StoredSample):Promise<void> {
    const ports=this.ports,{principal_id:principal,device_id:device}=source,at=sample.end_ms;
    if(!ports||at>this.now()||this.now()-at>FRESH_MS)return;
    const care_id=`care:${digest([principal,`fall:${sample.sample_id}`]).slice(0,24)}`;
    const fresh=inTransaction(this.db,()=>{
      if(!this.db.prepare('INSERT INTO events(care_id,principal_id,device_id,at_ms) VALUES(?,?,?,?) ON CONFLICT DO NOTHING').run(care_id,principal,device,at).changes)return false;
      this.note(principal,at,'手表检测到摔倒');
      if(this.db.prepare('SELECT 1 FROM meta WHERE key=? AND CAST(value AS INTEGER)>=?').get(`owner-response:${principal}`,at)){
        this.db.prepare('UPDATE events SET answered=1 WHERE care_id=?').run(care_id);
        this.note(principal,at,'主人已在摔倒后回应，没有通知紧急联系人');return false;
      }
      return true;
    });
    if(fresh)await this.checkin(care_id);
  }
  private async checkin(care_id:string):Promise<void> {
    const e=this.db.prepare('SELECT principal_id,device_id FROM events WHERE care_id=?').get(care_id) as
      {principal_id:string;device_id:string};
    if(this.db.prepare('SELECT 1 FROM meta WHERE key=?').get(`${care_id}:checkin`))return;
    const call=ownerMemoryName(await this.ports!.memory().catch(()=>[] as string[]));
    if(!this.db.isOpen)return;
    await this.say(care_id,e.principal_id,e.device_id,`${care_id}:checkin`,`${call?`${call}，`:''}你还好吗？手表说你可能摔倒了。需要帮助请使用手表或手机联系紧急服务。`);
  }
  /** Only an attributed owner response can answer a check-in; use the capture's authoritative event time. */
  admitted(d:ProcessedEvent):void {
    if(principalAttribution(d)===null)return;
    const r=d.time_range,at=r.timebase_id==='utc_epoch_ms'||r.timebase_id==='utc_unix_ms'?
      r.kind==='instant'?r.at_ms:r.end_ms:Date.parse(d.captured_at);
    const c=d.content as {text?:unknown;transcript?:unknown;wake_request?:{text?:unknown};app_event?:{kind?:unknown;user?:unknown;request_text?:unknown}};
    if(c.app_event?.kind==='voice_turn'&&(typeof c.app_event.user!=='string'||!c.app_event.user.trim()))return;
    const words=[c.text,c.transcript,c.wake_request?.text,c.app_event?.user,c.app_event?.request_text].find(v=>typeof v==='string') as string|undefined;
    this.respond(d.principal_id,at,words);
  }
  /** The owner's words answer recent reach-outs without changing legacy escalation outcomes. */
  respond(principal:string,at:number,words?:string):{cancelled:number} {
    this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value '+
      'WHERE CAST(excluded.value AS INTEGER)>CAST(meta.value AS INTEGER)').run(`owner-response:${principal}`,String(at));
    if(words?.trim()&&this.db.prepare('SELECT 1 FROM events WHERE principal_id=? AND at_ms BETWEEN ? AND ?').get(principal,at-RECENT_MS,at)){
      this.db.prepare('UPDATE events SET answered=1 WHERE principal_id=? AND at_ms BETWEEN ? AND ?').run(principal,at-RECENT_MS,at);
      this.note(principal,at,`主人：${words.trim()}`);
    }
    return {cancelled:0};
  }
  /** 依米 reaches the owner through the host's outreach rule; the owner's next words answer it. */
  private async say(care_id:string,principal:string,device:string,id:string,text:string):Promise<void> {
    const event=this.db.prepare('SELECT at_ms FROM events WHERE care_id=? AND principal_id=?').get(care_id,principal) as {at_ms:number};
    const row=this.db.prepare('INSERT INTO timeline(principal_id,at_ms,line) VALUES(?,?,?)').run(principal,this.now(),`依米（送达中）：${text}`).lastInsertRowid;
    try {
      const context=await this.ports!.reach(principal,device,id,text,event.at_ms);
      if(!this.db.isOpen)return;
      this.db.prepare('UPDATE events SET reached=1 WHERE care_id=?').run(care_id);
      if(id===`${care_id}:checkin`)this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(id,String(this.now()));
      this.db.prepare('UPDATE timeline SET at_ms=?,line=? WHERE rowid=?').run(this.now(),`依米：${context?context.spoken:text}`,row);
    } catch(error) {if(this.db.isOpen){const detail=error instanceof DeliveryStageError&&error.code==='CARE_OUTREACH_UNAVAILABLE'?`（${error.reason}）`:'';
      this.db.prepare('UPDATE timeline SET line=? WHERE rowid=?').run(`关心未送达${detail}：${text}`,row);}failed('CARE_OUTREACH_FAILED')(error);}
  }
  recent(principal:string):string[] {
    return (this.db.prepare("SELECT at_ms,line FROM timeline WHERE principal_id=? AND at_ms>=? AND line!='依米没有打扰' ORDER BY at_ms DESC,rowid DESC")
      .all(principal,this.now()-RECENT_MS) as {at_ms:number;line:string}[]).reverse().map(r=>`${stamp(r.at_ms,this.time_zone)} ${r.line}`);
  }
  private note(principal:string,at:number,line:string):void {
    this.db.prepare('INSERT INTO timeline(principal_id,at_ms,line) VALUES(?,?,?)').run(principal,at,line);
  }
}
