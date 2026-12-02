import type {DatabaseSync,StatementSync} from 'node:sqlite';

export type TierWorkLayout='files'|'records';
export type TierWorkKind='time'|'age'|'wake'|'read'|'input'|'producer';
export interface TierWorkSignals {read:number;ingress:number;producer:number;pendingInputs?:readonly string[];blockedProducers?:readonly string[]}
export interface TierWorkItem {id:number;namespace:string;layout:TierWorkLayout;key:string;version:number;ready_at:number;ready_kind:TierWorkKind;wait_token:string;wait_subject:string}
export interface TierWorkPage {namespace:string;layout:TierWorkLayout;entries:TierWorkItem[];more:boolean;wakeToken:string}
export interface TierWorkOutcome {item:TierWorkItem;readyAt:number|null;kind?:TierWorkKind;waitSubject?:string;absent?:boolean}
interface Source {from:string;key:string;modified:string;where:string;args:(string|number)[]}
/** Shared session-records owner connection. Triggers commit with their source transaction.
 *  Callers retain the owner's durability fence; this primitive never changes PRAGMA synchronous or owns the connection. */
export class TierWork {
  private readonly db:DatabaseSync;
  private readonly pendingWork:StatementSync;
  private readonly pendingNames:StatementSync;
  private finalsReady=false;
  readonly runEpoch:number;
  private preferred=0;
  private readonly commit:(<T>(action:()=>T)=>T)|undefined;
  constructor(db:DatabaseSync,commit?:<T>(action:()=>T)=>T){
    this.db=db;this.commit=commit;
    db.exec(`CREATE TABLE IF NOT EXISTS l5_tier_work(id INTEGER PRIMARY KEY AUTOINCREMENT,namespace TEXT NOT NULL,
      layout TEXT NOT NULL,key TEXT NOT NULL,version INTEGER NOT NULL,ready_at INTEGER NOT NULL,ready_kind TEXT NOT NULL DEFAULT 'time',wait_token TEXT NOT NULL DEFAULT '',UNIQUE(namespace,layout,key));
      CREATE TABLE IF NOT EXISTS l5_tier_work_run(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS l5_tier_wait_walk(namespace TEXT NOT NULL,layout TEXT NOT NULL,kind TEXT NOT NULL,after TEXT NOT NULL,high TEXT NOT NULL,
        PRIMARY KEY(namespace,layout,kind)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS l5_tier_work_bootstrap(namespace TEXT NOT NULL,layout TEXT NOT NULL,after TEXT,high TEXT,
        done INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(namespace,layout)) WITHOUT ROWID;`);
    const migrating=!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='l5_tier_projection_state'").get();
    if(!db.prepare('PRAGMA table_info(l5_names)').all().some(column=>column.name==='tier_pending')){
      db.exec('ALTER TABLE l5_names ADD COLUMN tier_pending INTEGER NOT NULL DEFAULT 0; DROP TRIGGER IF EXISTS l5_work_name_insert');
    }
    db.exec('CREATE INDEX IF NOT EXISTS l5_names_tier_pending ON l5_names(namespace,key) WHERE tier_pending=1');
    db.exec(`CREATE TABLE IF NOT EXISTS l5_tier_projection_state(id INTEGER PRIMARY KEY CHECK(id=1),replaying INTEGER NOT NULL);
      INSERT OR IGNORE INTO l5_tier_projection_state(id,replaying) VALUES(1,0);`);
    if(!db.prepare('PRAGMA table_info(l5_tier_wait_walk)').all().some(column=>column.name==='preferred'))
      db.exec('ALTER TABLE l5_tier_wait_walk ADD COLUMN preferred INTEGER NOT NULL DEFAULT 0');
    if(!db.prepare('PRAGMA table_info(l5_tier_work_bootstrap)').all().some(column=>column.name==='pending'))
      db.exec('ALTER TABLE l5_tier_work_bootstrap ADD COLUMN pending TEXT');
    if(migrating){
      for(const name of ['name_insert','name_update','name_delete','blob_modified','file_insert','file_update','file_delete','final_insert','final_delete'])
        db.exec(`DROP TRIGGER IF EXISTS l5_work_${name}`);
      for(const name of ['name_insert','name_update','name_delete','blob_update','file_insert','file_update','file_delete'])
        db.exec(`DROP TRIGGER IF EXISTS tier_inventory_${name}`);
    }
    if(!db.prepare('PRAGMA table_info(l5_tier_work)').all().some(column=>column.name==='projection_deleted'))
      db.exec('ALTER TABLE l5_tier_work ADD COLUMN projection_deleted INTEGER NOT NULL DEFAULT 0');
    if(!db.prepare('PRAGMA table_info(l5_tier_work)').all().some(column=>column.name==='ready_kind')){
      db.exec("ALTER TABLE l5_tier_work ADD COLUMN ready_kind TEXT NOT NULL DEFAULT 'time'");
      for(const name of ['name_insert','name_update','name_delete','blob_modified','file_insert','file_update','file_delete','final_insert','final_delete'])
        db.exec(`DROP TRIGGER IF EXISTS l5_work_${name}`);
    }
    if(!db.prepare('PRAGMA table_info(l5_tier_work)').all().some(column=>column.name==='wait_token'))
      db.exec("ALTER TABLE l5_tier_work ADD COLUMN wait_token TEXT NOT NULL DEFAULT ''");
    if(!db.prepare('PRAGMA table_info(l5_tier_work)').all().some(column=>column.name==='wait_subject'))
      db.exec("ALTER TABLE l5_tier_work ADD COLUMN wait_subject TEXT NOT NULL DEFAULT ''");
    this.pendingWork=db.prepare("SELECT 1 FROM l5_tier_work WHERE namespace=? AND layout=? AND ready_kind='project' LIMIT 1");
    this.pendingNames=db.prepare('SELECT 1 FROM l5_names WHERE namespace=? AND tier_pending=1 LIMIT 1');
    this.runEpoch=Number(db.prepare(`INSERT INTO l5_tier_work_run(id,epoch) VALUES(1,1)
      ON CONFLICT(id) DO UPDATE SET epoch=epoch+1 RETURNING epoch`).get()!.epoch);
    db.exec('CREATE INDEX IF NOT EXISTS l5_tier_work_due ON l5_tier_work(namespace,layout,ready_kind,ready_at,id)');
    db.exec("CREATE INDEX IF NOT EXISTS l5_tier_work_wake ON l5_tier_work(namespace,layout,ready_kind,wait_token,id) WHERE ready_kind='wake'");
    db.exec("CREATE INDEX IF NOT EXISTS l5_tier_work_read ON l5_tier_work(namespace,layout,ready_kind,wait_subject,id) WHERE ready_kind IN ('read','input','producer')");
    const replay="(SELECT replaying FROM l5_tier_projection_state WHERE id=1)=1";
    const enqueue=(namespace:string,layout:string,key:string,ready:string,deleted=0,condition='1',kind="'project'")=>`INSERT INTO l5_tier_work(namespace,layout,key,version,ready_at,ready_kind,projection_deleted)
      SELECT ${namespace},'${layout}',${key},1,${ready},${kind},${deleted}
      WHERE ${namespace}<>'raw-ingress' AND (${condition})
      ON CONFLICT(namespace,layout,key) DO UPDATE SET version=version+1,ready_at=excluded.ready_at,ready_kind=excluded.ready_kind,
        projection_deleted=max(projection_deleted,excluded.projection_deleted);`;
    const kind=`CASE WHEN ${replay} THEN 'time' ELSE 'project' END`;
    const name="(SELECT modified FROM l5_blobs WHERE id=NEW.blob)";
    // Pending names and project rows are refreshed from the latest blob before selection.
    db.exec(`CREATE TRIGGER IF NOT EXISTS l5_work_name_update AFTER UPDATE ON l5_names BEGIN
        ${enqueue('OLD.namespace','records','OLD.key','(SELECT modified FROM l5_blobs WHERE id=OLD.blob)',1,'OLD.namespace<>NEW.namespace OR OLD.key<>NEW.key')}
        ${enqueue('NEW.namespace','records','NEW.key',name,0,'1',kind)} END;
      CREATE TRIGGER IF NOT EXISTS l5_work_name_delete AFTER DELETE ON l5_names BEGIN
        ${enqueue('OLD.namespace','records','OLD.key','(SELECT modified FROM l5_blobs WHERE id=OLD.blob)',1)} END;
      CREATE TRIGGER IF NOT EXISTS l5_work_blob_modified AFTER UPDATE OF modified ON l5_blobs BEGIN
        INSERT INTO l5_tier_work(namespace,layout,key,version,ready_at,ready_kind)
        SELECT namespace,'records',key,1,NEW.modified,'project'
          FROM l5_names WHERE blob=NEW.id AND namespace<>'raw-ingress' AND tier_pending=0
        ON CONFLICT(namespace,layout,key) DO UPDATE SET version=version+1,ready_at=excluded.ready_at,ready_kind=excluded.ready_kind
          WHERE l5_tier_work.ready_kind<>'project'; END;
      CREATE TRIGGER IF NOT EXISTS l5_work_file_insert AFTER INSERT ON l5_tier_files BEGIN
        ${enqueue('NEW.namespace','files','NEW.key','NEW.modified')} END;
      CREATE TRIGGER IF NOT EXISTS l5_work_file_update AFTER UPDATE ON l5_tier_files BEGIN
        ${enqueue('OLD.namespace','files','OLD.key','OLD.modified',1,'OLD.namespace<>NEW.namespace OR OLD.key<>NEW.key')}
        ${enqueue('NEW.namespace','files','NEW.key','NEW.modified',0,'1',kind)} END;
      CREATE TRIGGER IF NOT EXISTS l5_work_file_delete AFTER DELETE ON l5_tier_files BEGIN
        ${enqueue('OLD.namespace','files','OLD.key','OLD.modified',1)} END;
      `);
    this.ensureFinals();
  }
  /** SessionRecords creates this source before production L5 opens. Bare L5 readers may add it later. */
  private ensureFinals():boolean{
    if(this.finalsReady)return true;
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get())return false;
    const replay="(SELECT replaying FROM l5_tier_projection_state WHERE id=1)=1";
    const enqueue=(ref:string,deleted:number,kind="'project'")=>`INSERT INTO l5_tier_work(namespace,layout,key,version,ready_at,ready_kind,projection_deleted)
      VALUES('session-finals','records',${ref}.id,1,${ref}.created,${kind},${deleted})
      ON CONFLICT(namespace,layout,key) DO UPDATE SET version=version+1,ready_at=excluded.ready_at,ready_kind=excluded.ready_kind,
        projection_deleted=max(projection_deleted,excluded.projection_deleted);`;
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS l5_work_final_insert AFTER INSERT ON sessions BEGIN ${enqueue('NEW',0)} END;
      CREATE TRIGGER IF NOT EXISTS l5_work_final_update AFTER UPDATE OF created ON sessions WHEN ${replay} BEGIN ${enqueue('NEW',0,"'time'")} END;
      CREATE TRIGGER IF NOT EXISTS l5_work_final_delete AFTER DELETE ON sessions BEGIN ${enqueue('OLD',1)} END;`);
    this.finalsReady=true;return true;
  }
  limit(limit:number){if(!Number.isSafeInteger(limit)||limit<1||limit>1024)throw new Error('TIER_WORK_LIMIT');}
  private atomic<T>(action:()=>T):T{
    if(this.db.isTransaction)return action();
    this.db.exec('BEGIN IMMEDIATE');try{const result=action();this.db.exec('COMMIT');return result;}
    catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
  }
  private checkpoint<T>(action:()=>T):T{return this.db.isTransaction?action():this.commit?this.commit(action):this.atomic(action);}
  private project(namespace:string,layout:TierWorkLayout,limit:number,gate:()=>void){
    if(!this.hasIntents(namespace,layout))return;
    let deferred:unknown;
    this.checkpoint(()=>{
      const names=layout==='records'&&namespace!=='session-finals'&&namespace!=='raw-ingress';
      const pending=names&&!!this.pendingNames.get(namespace);
      const get=this.db.prepare("SELECT after,high,preferred FROM l5_tier_wait_walk WHERE namespace=? AND layout='records' AND kind='project'"),
        removeWalk=this.db.prepare("DELETE FROM l5_tier_wait_walk WHERE namespace=? AND layout='records' AND kind='project'"),
        save=this.db.prepare(`INSERT INTO l5_tier_wait_walk(namespace,layout,kind,after,high,preferred) VALUES(?,'records','project',?,?,?)
          ON CONFLICT(namespace,layout,kind) DO UPDATE SET after=excluded.after,high=excluded.high,preferred=excluded.preferred`),
        high=this.db.prepare('SELECT key FROM l5_names WHERE namespace=? AND tier_pending=1 ORDER BY key DESC LIMIT 1');
      let state=pending?get.get(namespace) as {after:string;high:string;preferred:number}|undefined:undefined;
      if(pending&&!state)state={after:'',high:String(high.get(namespace)!.key),preferred:0};
      const queueLimit=state?(limit===1?(state.preferred?0:1):Math.ceil(limit/2)):limit;
      if(state)state.preferred=1-state.preferred;
      const rows=this.db.prepare(`SELECT id,key,projection_deleted FROM l5_tier_work
        WHERE namespace=? AND layout=? AND ready_kind='project' ORDER BY ready_at,id LIMIT ?`).all(namespace,layout,queueLimit) as unknown as
        {id:number;key:string;projection_deleted:number}[];
      const replay=this.db.prepare('UPDATE l5_tier_projection_state SET replaying=? WHERE id=1');replay.run(1);
      const changed=namespace==='session-finals'&&layout==='records'?
        this.db.prepare('UPDATE sessions SET created=created WHERE id=?'):
        layout==='records'?this.db.prepare('UPDATE l5_names SET tier_pending=0 WHERE namespace=? AND key=?'):
          this.db.prepare('UPDATE l5_tier_files SET modified=modified WHERE namespace=? AND key=?');
      const remove=this.db.prepare('DELETE FROM l5_tier_work WHERE id=?');
      let processed=0;
      for(const row of rows){
        try{gate();}catch(error){deferred=error;break;}
        if(row.projection_deleted)remove.run(row.id);
        if(namespace==='session-finals'&&layout==='records')changed.run(row.key);else changed.run(namespace,row.key);
        processed++;
      }
      if(deferred===undefined&&state&&processed<limit&&this.pendingNames.get(namespace)){
        const page=this.db.prepare('SELECT key FROM l5_names WHERE namespace=? AND tier_pending=1 AND key>? AND key<=? ORDER BY key LIMIT ?');
        let selected=page.all(namespace,state.after,state.high,limit-processed);
        if(!selected.length){state.after='';state.high=String(high.get(namespace)!.key);
          selected=page.all(namespace,state.after,state.high,limit-processed);}
        for(const row of selected){try{gate();}catch(error){deferred=error;break;}
          changed.run(namespace,row.key!);state.after=String(row.key);}
      }
      if(state){if(this.pendingNames.get(namespace))
        save.run(namespace,state.after,state.high,state.preferred);else removeWalk.run(namespace);}
      replay.run(0);
    });
    if(deferred!==undefined)throw deferred;
  }
  hasIntents(namespace:string,layout:TierWorkLayout){return !!this.pendingWork.get(namespace,layout)||
    layout==='records'&&namespace!=='session-finals'&&namespace!=='raw-ingress'&&!!this.pendingNames.get(namespace);}
  private source(namespace:string,layout:TierWorkLayout):Source{
    if(namespace==='session-finals'&&layout==='records')return {from:'sessions',key:'id',modified:'created',where:'1=?',args:[1]};
    return layout==='records'?{from:'l5_names n JOIN l5_blobs b ON b.id=n.blob',key:'n.key',modified:'b.modified',where:'n.namespace=? AND n.tier_pending=0',args:[namespace]}:
      {from:'l5_tier_files',key:'key',modified:'modified',where:'namespace=?',args:[namespace]};
  }
  /** One durable bootstrap per scope. Its keyset/high-water progress commits atomically with INSERT OR IGNORE.
   *  Source intents preserve names inserted behind the bootstrap cursor. */
  bootstrap(namespace:string,layout:TierWorkLayout,limit:number):{keys:string[];after:string|null;done:boolean}{
    this.limit(limit);if(namespace==='session-finals'&&layout==='records'&&!this.ensureFinals())return {keys:[],after:null,done:true};
    if(namespace==='raw-ingress')return {keys:[],after:null,done:true};
    return this.atomic(()=>{
      const source=this.source(namespace,layout);
      let state=this.db.prepare('SELECT after,high,done FROM l5_tier_work_bootstrap WHERE namespace=? AND layout=?')
        .get(namespace,layout) as {after:string|null;high:string|null;done:number}|undefined;
      if(!state){const high=this.db.prepare(`SELECT ${source.key} AS key FROM ${source.from} WHERE ${source.where} ORDER BY ${source.key} DESC LIMIT 1`)
        .get(...source.args)?.key as string|undefined;
        state={after:null,high:high??null,done:high===undefined?1:0};
        this.db.prepare('INSERT INTO l5_tier_work_bootstrap(namespace,layout,after,high,done) VALUES(?,?,NULL,?,?)').run(namespace,layout,state.high,state.done);}
      if(state.done)return {keys:[],after:state.after,done:true};
      const after=state.after===null?'':` AND ${source.key}>?`,args=state.after===null?source.args:[...source.args,state.after];
      const rows=this.db.prepare(`SELECT ${source.key} AS key,${source.modified} AS modified FROM ${source.from}
        WHERE ${source.where}${after} AND ${source.key}<=? ORDER BY ${source.key} LIMIT ?`).all(...args,state.high,limit);
      const insert=this.db.prepare('INSERT OR IGNORE INTO l5_tier_work(namespace,layout,key,version,ready_at) VALUES(?,?,?,1,?)');
      for(const row of rows)insert.run(namespace,layout,row.key!,row.modified!);
      const cursor=rows.length?String(rows.at(-1)!.key):state.after,done=rows.length<limit;
      this.db.prepare('UPDATE l5_tier_work_bootstrap SET after=?,done=? WHERE namespace=? AND layout=?').run(cursor,done?1:0,namespace,layout);
      return {keys:rows.map(row=>String(row.key)),after:cursor,done};
    });
  }
  wakeToken(signals:TierWorkSignals={read:0,ingress:0,producer:0}):string{
    const order=(n:number)=>n.toString(16).padStart(16,'0');
    const sequence=signals.read+signals.ingress+signals.producer;
    if(![this.runEpoch,signals.read,signals.ingress,signals.producer,sequence].every(n=>Number.isSafeInteger(n)&&n>=0))
      throw new Error('TIER_WORK_SIGNAL_INVALID');
    return `${order(this.runEpoch)}:${order(sequence)}`;
  }
  page(namespace:string,layout:TierWorkLayout,now:number,hotWindowMs:number,limit:number,wakeToken=this.wakeToken(),activeReads:readonly string[]=[],pendingInputs:readonly string[]=[],gate:()=>void=()=>{},blockedProducers:readonly string[]=[]):TierWorkItem[]{
    this.limit(limit);if(namespace==='session-finals'&&layout==='records'&&!this.ensureFinals())return [];
    this.project(namespace,layout,limit,gate);
    const columns='id,namespace,layout,key,version,ready_at,ready_kind,wait_token,wait_subject';
    const query=this.db.prepare(`SELECT ${columns} FROM l5_tier_work
      WHERE namespace=? AND layout=? AND ready_kind=? AND ready_at<=? ORDER BY ready_at,id LIMIT ?`);
    const wake=(comparison:'<'|'>')=>this.db.prepare(`SELECT ${columns} FROM l5_tier_work
      WHERE namespace=? AND layout=? AND ready_kind='wake' AND wait_token${comparison}? ORDER BY wait_token,id LIMIT ?`)
      .all(namespace,layout,wakeToken,limit);
    const regular=[...query.all(namespace,layout,'time',now,limit),...query.all(namespace,layout,'age',now-hotWindowMs,limit)] as unknown as TierWorkItem[];
    const waiting=[...wake('<'),...wake('>')] as unknown as TierWorkItem[];
    const readWaiting=this.waitPage(namespace,layout,limit,'read',activeReads,columns,gate),inputWaiting=this.waitPage(namespace,layout,limit,'input',pendingInputs,columns,gate),
      producerWaiting=this.waitPage(namespace,layout,limit,'producer',blockedProducers,columns,gate);
    const due=(item:TierWorkItem)=>item.ready_at+(item.ready_kind==='age'?hotWindowMs:0);
    regular.sort((a,b)=>due(a)-due(b)||a.id-b.id);
    waiting.sort((a,b)=>a.wait_token<b.wait_token?-1:a.wait_token>b.wait_token?1:a.id-b.id);
    const rows:TierWorkItem[]=[],groups=[regular,waiting,readWaiting,inputWaiting,producerWaiting],offsets=[0,0,0,0,0];
    while(rows.length<limit){let chosen=-1;
      for(let n=0;n<groups.length;n++){const i=(this.preferred+n)%groups.length;if(offsets[i]!<groups[i]!.length){chosen=i;break;}}
      if(chosen<0)break;rows.push({...groups[chosen]![offsets[chosen]!]!});offsets[chosen]!++;this.preferred=(chosen+1)%groups.length;
    }
    return rows;
  }
  /** One current blocker is sufficient to park work; its disappearance triggers a full fresh safety check.
   *  Indexed gaps exclude current blockers without walking their records. Bound the number of gaps per page. */
  private waitPage(namespace:string,layout:TierWorkLayout,limit:number,kind:'read'|'input'|'producer',subjects:readonly string[],columns:string,gate:()=>void):TierWorkItem[]{
    const get=this.db.prepare('SELECT after,high FROM l5_tier_wait_walk WHERE namespace=? AND layout=? AND kind=?'),
      remove=this.db.prepare('DELETE FROM l5_tier_wait_walk WHERE namespace=? AND layout=? AND kind=?'),
      save=this.db.prepare(`INSERT INTO l5_tier_wait_walk(namespace,layout,kind,after,high) VALUES(?,?,?,?,?)
        ON CONFLICT(namespace,layout,kind) DO UPDATE SET after=excluded.after,high=excluded.high`);
    let state=get.get(namespace,layout,kind) as {after:string;high:string}|undefined;const persisted=!!state;
    if(!state){const high=this.db.prepare(`SELECT wait_subject FROM l5_tier_work WHERE namespace=? AND layout=? AND ready_kind=?
      AND ready_kind IN ('read','input','producer')
      ORDER BY wait_subject DESC LIMIT 1`).get(namespace,layout,kind)?.wait_subject;
      if(high===undefined)return [];state={after:'',high:String(high)};}
    const active=subjects,result:TierWorkItem[]=[];
    let after=state.after,steps=0;
    let low=0,high=active.length;while(low<high){const mid=(low+high)>>>1;if(active[mid]!<=after)low=mid+1;else high=mid;}
    let next=low;
    while(steps++<64&&result.length<limit){
      try{gate();}catch(error){if(after!==state.after)this.checkpoint(()=>save.run(namespace,layout,kind,after,state.high));throw error;}
      const upper=next<active.length&&active[next]!<=state.high?active[next]:undefined;
      const rows=this.db.prepare(`SELECT ${columns} FROM l5_tier_work WHERE namespace=? AND layout=? AND ready_kind=?
        AND ready_kind IN ('read','input','producer')
        AND wait_subject>? AND wait_subject<=?${upper===undefined?'':' AND wait_subject<?'} ORDER BY wait_subject,id LIMIT ?`)
        .all(...(upper===undefined?[namespace,layout,kind,after,state.high,limit-result.length]:
          [namespace,layout,kind,after,state.high,upper,limit-result.length])) as unknown as TierWorkItem[];
      result.push(...rows);
      // Do not checkpoint beyond candidates that the fair merge may leave for the next page.
      if(result.length){this.checkpoint(()=>save.run(namespace,layout,kind,after,state.high));return result;}
      if(upper===undefined){if(persisted)this.checkpoint(()=>remove.run(namespace,layout,kind));return result;}
      after=upper;next++;
    }
    this.checkpoint(()=>save.run(namespace,layout,kind,after,state.high));return result;
  }
  waitScanMore(namespace:string,layout:TierWorkLayout){return !!this.db.prepare("SELECT 1 FROM l5_tier_wait_walk WHERE namespace=? AND layout=? AND kind<>'project' LIMIT 1").get(namespace,layout);}
  complete(item:TierWorkItem):boolean{
    const boot=this.db.prepare('SELECT done FROM l5_tier_work_bootstrap WHERE namespace=? AND layout=?').get(item.namespace,item.layout);
    // A completed source can still lie ahead of the one-time bootstrap cursor. Keep its identity until that
    // cursor passes it, so bootstrap cannot recreate and process the same work for a second time.
    if(boot&&boot.done===0)return Number(this.db.prepare("UPDATE l5_tier_work SET ready_kind='done',version=version+1 WHERE id=? AND version=?")
      .run(item.id,item.version).changes)===1;
    return Number(this.db.prepare('DELETE FROM l5_tier_work WHERE id=? AND version=?').run(item.id,item.version).changes)===1;
  }
  hasDone(namespace:string,layout:TierWorkLayout):boolean{
    return !!this.db.prepare("SELECT 1 FROM l5_tier_work WHERE namespace=? AND layout=? AND ready_kind='done' LIMIT 1").get(namespace,layout);
  }
  purgeDone(namespace:string,layout:TierWorkLayout,limit:number):number{
    this.limit(limit);return Number(this.db.prepare(`DELETE FROM l5_tier_work WHERE id IN (SELECT id FROM l5_tier_work
      WHERE namespace=? AND layout=? AND ready_kind='done' ORDER BY ready_at,id LIMIT ?)`)
      .run(namespace,layout,limit).changes);
  }
  defer(item:TierWorkItem,readyAt:number,kind:TierWorkKind='time',waitToken=this.wakeToken(),waitSubject=''):boolean{
    if((kind==='read'||kind==='input'||kind==='producer')&&!waitSubject)throw new Error('TIER_WAIT_SUBJECT_REQUIRED');
    return Number(this.db.prepare('UPDATE l5_tier_work SET ready_at=?,ready_kind=?,wait_token=?,wait_subject=?,version=version+1 WHERE id=? AND version=?')
      .run(readyAt,kind,kind==='wake'?waitToken:'',kind==='read'||kind==='input'||kind==='producer'?waitSubject:'',item.id,item.version).changes)===1;
  }
}
