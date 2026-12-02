import {constants,promises as fs} from 'node:fs';
import type {FileHandle} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {DatabaseSync,StatementSync} from 'node:sqlite';
import {check} from './contracts.ts';
import {TierWork,type TierWorkPage,type TierWorkOutcome,type TierWorkSignals} from './tier-work.ts';
import {TierInventory} from './tier-inventory.ts';
import {TierIngress} from './tier-ingress.ts';
import {pendingIngress} from './capture-ref.ts';
export type {TierWorkPage,TierWorkOutcome} from './tier-work.ts';

// Immutable archive records. They keep their namespace/key through hot, folded and cold placement.
export const TIER_NAMESPACES=['objects','stream-revisions','manifests','quarantine-manifests',
  'derived-manifests','derivation-attempts','derivation-settlements','original-source-metadata',
  'media-source-progress','media-source-failures','media-capture-gaps','media-postarchive-admissions',
  'media-views','media-vad-selections','processed-media','processed-media-inputs',
  'media-continuous-candidates','media-continuous-attempts','media-continuous-admitted','media-continuous-dispositions',
  'media-continuous-selection','media-detection-epochs','media-detection-finished',
  'audio-consumer-attempts','audio-consumer-accepted','audio-consumer-not-accepted','audio-consumer-results',
  'audio-consumer-d','audio-consumer-routes','audio-consumer-spans','voice-transcripts'] as const;
/** The records layout writes these namespaces as rows of session-records.sqlite; `objects` go to bounded segments.
 *  Every other namespace (registries, consents, settings, intents) keeps one file per record. */
export const RECORD_LAYOUT_NAMESPACES:ReadonlySet<string>=new Set([...TIER_NAMESPACES,'raw-ingress']);
export type StorageLayout='files'|'records';
export interface TierScope {namespace:string;layout:StorageLayout}
export const TIER_SCOPES:readonly TierScope[]=['session-finals',...TIER_NAMESPACES]
  .flatMap(namespace=>(['files','records'] as const).map(layout=>({namespace,layout})));
export interface TierScanEntry {key:string;size:number;modified:number}
export interface TierScanPage {namespace:string;layout:StorageLayout;revision:number;after:string|null;entries:TierScanEntry[];idle?:true}
interface TierCursor {revision:number;after:string|null;high:string|null;pending:string|null}

import {SEGMENT_DIRECTORY} from './memory/snapshot-entry.ts';
export {SEGMENT_DIRECTORY} from './memory/snapshot-entry.ts';
/** One segment stays within the cold pack's 16 MiB batch target; a larger single original gets its own segment. */
export const SEGMENT_TARGET_BYTES=16*1024*1024;
export interface StorageCounts {created_records:number;created_names:number;created_inodes:number;created_bytes:number;
  removed_records:number;removed_names:number;freed_inodes:number}
export const emptyCounts=():StorageCounts=>({created_records:0,created_names:0,created_inodes:0,created_bytes:0,removed_records:0,removed_names:0,freed_inodes:0});
interface Located {blob:number;bytes:Uint8Array|null;segment:number|null;position:number|null;size:number;modified:number}
/** Readers get the same Buffer type as a file read, viewing the row's bytes without a copy. */
const view=(bytes:Uint8Array)=>Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
const DDL=`CREATE TABLE IF NOT EXISTS l5_tier_files(namespace TEXT NOT NULL,key TEXT NOT NULL,size INTEGER NOT NULL,modified INTEGER NOT NULL,confirmed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(namespace,key)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS l5_tier_discovered(namespace TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS l5_tier_cursors(namespace TEXT NOT NULL,layout TEXT NOT NULL,revision INTEGER NOT NULL,
    after TEXT,high TEXT,pending TEXT,PRIMARY KEY(namespace,layout)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS l5_tier_walk(id INTEGER PRIMARY KEY CHECK(id=1),namespace TEXT NOT NULL,layout TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS l5_blobs(id INTEGER PRIMARY KEY,bytes BLOB,segment INTEGER,position INTEGER,size INTEGER NOT NULL,modified INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS l5_blobs_segment ON l5_blobs(segment) WHERE segment IS NOT NULL;
  CREATE TABLE IF NOT EXISTS l5_names(namespace TEXT NOT NULL,key TEXT NOT NULL,blob INTEGER NOT NULL,ingress_ref TEXT,ingress_object TEXT,PRIMARY KEY(namespace,key)) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS l5_names_blob ON l5_names(blob);
  CREATE TABLE IF NOT EXISTS l5_segments(id INTEGER PRIMARY KEY AUTOINCREMENT,size INTEGER NOT NULL,sealed INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS l5_erasures(segment INTEGER NOT NULL,position INTEGER NOT NULL,size INTEGER NOT NULL,PRIMARY KEY(segment,position)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS l5_counters(hour TEXT NOT NULL,namespace TEXT NOT NULL,layout TEXT NOT NULL,created_records INTEGER NOT NULL,
    created_names INTEGER NOT NULL,created_inodes INTEGER NOT NULL,created_bytes INTEGER NOT NULL,removed_records INTEGER NOT NULL,
    removed_names INTEGER NOT NULL,freed_inodes INTEGER NOT NULL,PRIMARY KEY(hour,namespace,layout)) WITHOUT ROWID;`;
const COUNTER_RETENTION_MS=35*86400000;

/** Physical placement only: one home per (namespace,key), names share a blob like hard links share an inode.
 *  Rows commit with synchronous=NORMAL on the shared session-records connection; `durable()` fsyncs the WAL off the
 *  event loop before any durable receipt. Segment bytes are fdatasync'ed before the row that references them commits. */
export class L5Layout {
  private readonly segmentRoot:string;private readonly walPath:string;private readonly readOnly:boolean;
  private readonly database:(create:boolean)=>Promise<DatabaseSync|undefined>;
  private readonly statements=new WeakMap<DatabaseSync,Map<string,StatementSync>>();
  private readonly ready=new WeakMap<DatabaseSync,boolean>();
  private readonly writable=new WeakSet<DatabaseSync>();
  private readonly tierWork=new WeakMap<DatabaseSync,TierWork>();
  private readonly tierInventory=new WeakMap<DatabaseSync,TierInventory>();
  private readonly tierIngress=new WeakMap<DatabaseSync,TierIngress>();
  private current:{id:number;handle:FileHandle;size:number}|undefined;
  private tail:Promise<unknown>=Promise.resolve();
  private readonly pins=new Map<number,number>();
  private readonly erasing=new Set<number>();
  private counts=new Map<string,StorageCounts>();private flushedAt=Date.now();
  private syncTail:Promise<void>=Promise.resolve();private waiting:Promise<void>|undefined;private commits=0;private synced=0;
  constructor(root:string,options:{segment_root?:string;read_only?:boolean;database:(create:boolean)=>Promise<DatabaseSync|undefined>}){
    this.segmentRoot=join(options.segment_root??root,SEGMENT_DIRECTORY);this.walPath=join(root,'session-records.sqlite-wal');
    this.readOnly=options.read_only??false;this.database=options.database;
  }
  private statement(db:DatabaseSync,sql:string){let cache=this.statements.get(db);if(!cache)this.statements.set(db,cache=new Map());
    let statement=cache.get(sql);if(!statement)cache.set(sql,statement=db.prepare(sql));return statement;}
  /** A reader of an older index has no layout rows; a writer creates the tables once per connection. */
  private async open(create:boolean):Promise<DatabaseSync|undefined>{
    check(!create||!this.readOnly,'STORAGE_READ_ONLY');
    const db=await this.database(create);if(!db)return undefined;
    if(create&&!this.writable.has(db)){db.exec(DDL);let work!:TierWork,inventory!:TierInventory,ingress!:TierIngress;
      this.transaction(db,()=>{
        if(!db.prepare('PRAGMA table_info(l5_tier_files)').all().some(column=>column.name==='confirmed'))
          db.exec('ALTER TABLE l5_tier_files ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0');
        work=new TierWork(db,<T>(action:()=>T)=>this.transaction(db,action));inventory=new TierInventory(db,TIER_NAMESPACES);ingress=new TierIngress(db);
      });
      this.tierWork.set(db,work);this.tierInventory.set(db,inventory);this.tierIngress.set(db,ingress);this.writable.add(db);this.ready.set(db,true);}
    let ready=this.ready.get(db);
    if(ready===undefined){
      // Statistics are optional. Their absence must never make recovery discard committed record segments.
      ready=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='l5_names'").get();
      this.ready.set(db,ready);
    }
    return ready?db:undefined;
  }
  /** NORMAL inside, FULL restored before any other owner of the shared connection runs. */
  private transaction<T>(db:DatabaseSync,work:()=>T):T{
    db.exec('PRAGMA synchronous=NORMAL');
    try{db.exec('BEGIN IMMEDIATE');
      try{const value=work();db.exec('COMMIT');this.commits++;return value;}
      catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
    }finally{db.exec('PRAGMA synchronous=FULL');}
  }
  /** Coalesced WAL fsync: a sync that has not started yet covers every commit made before it starts. */
  durable():Promise<void>{
    if(this.synced>=this.commits)return Promise.resolve();
    if(this.waiting)return this.waiting;
    const next=this.syncTail.then(async()=>{this.waiting=undefined;const covered=this.commits;if(this.synced>=covered)return;
      const handle=await fs.open(this.walPath,constants.O_RDONLY|constants.O_NOFOLLOW);
      try{await handle.sync();}finally{await handle.close();}
      this.synced=Math.max(this.synced,covered);});
    this.waiting=next;this.syncTail=next.catch(()=>{});return next;
  }
  private serial<T>(work:()=>Promise<T>):Promise<T>{const run=this.tail.then(work);this.tail=run.catch(()=>{});return run;}
  count(namespace:string,layout:StorageLayout,delta:Partial<StorageCounts>){
    if(this.readOnly)return;const id=`${new Date().toISOString().slice(0,13)}|${namespace}|${layout}`;
    const counts=this.counts.get(id)??emptyCounts();for(const [field,value] of Object.entries(delta))counts[field as keyof StorageCounts]+=value;
    this.counts.set(id,counts);
  }
  private locate(db:DatabaseSync,namespace:string,key:string):Located|undefined{
    return this.statement(db,`SELECT b.id AS blob,b.bytes,b.segment,b.position,b.size,b.modified FROM l5_names n JOIN l5_blobs b ON b.id=n.blob
      WHERE n.namespace=? AND n.key=?`).get(namespace,key) as unknown as Located|undefined;
  }
  async stat(namespace:string,key:string):Promise<{size:number;modified:number}|null>{
    const db=await this.open(false);const row=db&&this.locate(db,namespace,key);return row?{size:row.size,modified:row.modified}:null;
  }
  async read(namespace:string,key:string):Promise<Uint8Array|null>{
    const db=await this.open(false),row=db&&this.locate(db,namespace,key);if(!row)return null;
    if(row.segment===null)return view(row.bytes!);
    const bytes=Buffer.allocUnsafe(row.size);let offset=0;
    for await(const block of this.segmentRange(row.segment,row.position!,row.size)){bytes.set(block,offset);offset+=block.length;}
    return bytes;
  }
  /** A range of one original. Readers pin the segment so erasure never zeroes bytes under an active read. */
  async *range(key:string,offset:number,bytes:number):AsyncGenerator<Uint8Array>{
    const db=await this.open(false),row=db&&this.locate(db,'objects',key);
    if(!row)throw Object.assign(new Error('storage object absent'),{code:'ENOENT'});
    check(row.segment!==null&&offset+bytes<=row.size,'FINAL_OBJECT_INTEGRITY',500);
    yield* this.segmentRange(row.segment!,row.position!+offset,bytes);
  }
  private segmentPath(id:number){return join(this.segmentRoot,`${String(id).padStart(12,'0')}.l5seg`);}
  private async *segmentRange(segment:number,position:number,bytes:number):AsyncGenerator<Uint8Array>{
    this.pins.set(segment,(this.pins.get(segment)??0)+1);
    try{const handle=await fs.open(this.segmentPath(segment),constants.O_RDONLY|constants.O_NOFOLLOW);
      try{for(let at=position;at<position+bytes;){const buffer=Buffer.allocUnsafe(Math.min(65536,position+bytes-at));
        const {bytesRead}=await handle.read(buffer,0,buffer.length,at);check(bytesRead>0,'L5_SEGMENT_INTEGRITY',500);at+=bytesRead;yield buffer.subarray(0,bytesRead);}}
      finally{await handle.close();}
    }finally{const left=this.pins.get(segment)!-1;if(left)this.pins.set(segment,left);else{
      this.pins.delete(segment);
      if(!this.readOnly&&this.erasing.has(segment))await this.serial(async()=>{const db=await this.open(false);if(db)await this.settle(db,segment);});
    }}
  }
  /** Keyset pages: concurrent publication and removal behave like directory iteration. */
  async *entries(namespace:string):AsyncGenerator<{key:string;size:number;modified:number}>{
    let cursor='';
    for(;;){const db=await this.open(false);if(!db)return;
      const rows=this.statement(db,`SELECT n.key,b.size,b.modified FROM l5_names n JOIN l5_blobs b ON b.id=n.blob
        WHERE n.namespace=? AND n.key>? ORDER BY n.key LIMIT 256`).all(namespace,cursor) as unknown as {key:string;size:number;modified:number}[];
      if(!rows.length)return;for(const row of rows)yield {...row};cursor=rows.at(-1)!.key;}
  }
  /** Derived legacy catalog. Publish the file durably before registration, under the publication fence.
   *  Existing directories require an idempotent opendir bootstrap; there is no portable durable directory cookie.
   *  A bootstrap restarted mid-directory must rediscover its prefix. This API does not claim that discovery is complete. */
  async registerTierFile(namespace:string,key:string,size:number,modified:number,force=false,confirmed=false){
    const db=(await this.open(true))!;
    this.transaction(db,()=>this.statement(db,`INSERT INTO l5_tier_files(namespace,key,size,modified,confirmed) VALUES(?,?,?,?,?)
      ON CONFLICT(namespace,key) DO UPDATE SET size=excluded.size,modified=excluded.modified,confirmed=excluded.confirmed
      WHERE ? OR size<>excluded.size OR modified<>excluded.modified OR confirmed<>excluded.confirmed`)
      .run(namespace,key,size,modified,confirmed?1:0,force?1:0));
  }
  async tierFilesDiscovered(namespace:string){const db=(await this.open(true))!;
    return !!this.statement(db,'SELECT 1 FROM l5_tier_discovered WHERE namespace=?').get(namespace);}
  async finishTierFileDiscovery(namespace:string){const db=(await this.open(true))!;
    this.transaction(db,()=>this.statement(db,'INSERT OR IGNORE INTO l5_tier_discovered(namespace) VALUES(?)').run(namespace));await this.durable();}
  /** Unpublish/evict the file before dropping its catalog name, under the same publication fence. */
  unregisterTierFile(namespace:string,key:string){return this.unregisterTierFiles([{namespace,key}]);}
  async unregisterTierFiles(records:{namespace:string;key:string}[]){
    const db=(await this.open(true))!,known=records.filter(record=>
      this.statement(db,'SELECT 1 FROM l5_tier_files WHERE namespace=? AND key=?').get(record.namespace,record.key));
    if(known.length)this.transaction(db,()=>{for(const record of known)
      this.statement(db,'DELETE FROM l5_tier_files WHERE namespace=? AND key=?').run(record.namespace,record.key);});
  }
  /** Bounded ordered scan with a persistent sweep high water and a replayable pending page.
   *  Empty pages end a sweep. Acknowledge them too, then the next request wraps to find young/new/changed keys.
   *  Registration is required for files. Row scans use authoritative l5_names directly.
   *  The pending page fixes its budget until acknowledged; reducing the budget requires finishing that page first. */
  async tierScanPage(namespace:string,layout:StorageLayout,limit:number):Promise<TierScanPage>{
    check(Number.isSafeInteger(limit)&&limit>0&&limit<=1024,'TIER_CURSOR_LIMIT');
    const db=(await this.open(true))!;
    const finals=namespace==='session-finals'&&layout==='records';
    const table=finals?'(SELECT id AS key FROM sessions)':layout==='records'?'l5_names':'l5_tier_files';
    const scope=finals?'1=?':'namespace=?',scopeArg=finals?1:namespace;
    const prior=this.statement(db,'SELECT revision,after,high,pending FROM l5_tier_cursors WHERE namespace=? AND layout=?')
      .get(namespace,layout) as unknown as TierCursor|undefined;
    // No sweep exists to checkpoint. Recheck source presence on every request, including after publication/restart.
    // A concurrent publisher may appear after this read; this idle acknowledgement cannot advance its cursor.
    if((!prior||prior.after===null&&prior.high===null&&prior.pending===null)&&
      !this.statement(db,`SELECT key FROM ${table} WHERE ${scope} LIMIT 1`).get(scopeArg))
      return {namespace,layout,revision:prior?.revision??0,after:null,entries:[],idle:true};
    const entries=this.transaction(db,()=>{
      let cursor=this.statement(db,'SELECT revision,after,high,pending FROM l5_tier_cursors WHERE namespace=? AND layout=?')
        .get(namespace,layout) as unknown as TierCursor|undefined;
      if(!cursor){
        this.statement(db,'INSERT INTO l5_tier_cursors(namespace,layout,revision) VALUES(?,?,0)').run(namespace,layout);
        cursor={revision:0,after:null,high:null,pending:null};
      }
      if(cursor.pending!==null){const pending=JSON.parse(cursor.pending) as TierScanEntry[];
        check(pending.length<=limit,'TIER_CURSOR_PENDING_LIMIT');return {revision:cursor.revision,after:cursor.after,entries:pending};}
      const high=cursor.high??(this.statement(db,`SELECT key FROM ${table} WHERE ${scope} ORDER BY key DESC LIMIT 1`)
        .get(scopeArg)?.key as string|undefined)??null;
      let rows:TierScanEntry[]=[];
      if(high!==null){
        const from=finals?'(SELECT id AS key,length(record) AS size,created AS modified FROM sessions) n':layout==='records'?'l5_names n JOIN l5_blobs b ON b.id=n.blob':'l5_tier_files n';
        const columns=layout==='records'&&!finals?'n.key,b.size,b.modified':'n.key,n.size,n.modified';
        const after=cursor.after===null?'':' AND n.key>?';
        const args=cursor.after===null?[scopeArg,high,limit]:[scopeArg,cursor.after,high,limit];
        rows=this.statement(db,`SELECT ${columns} FROM ${from} WHERE ${finals?'1=?':'n.namespace=?'}${after} AND n.key<=? ORDER BY n.key LIMIT ?`)
          .all(...args).map(row=>({...row})) as unknown as TierScanEntry[];
      }
      this.statement(db,'UPDATE l5_tier_cursors SET high=?,pending=? WHERE namespace=? AND layout=?')
        .run(high,JSON.stringify(rows),namespace,layout);
      return {revision:cursor.revision,after:cursor.after,entries:rows};
    });
    await this.durable();return {namespace,layout,...entries};
  }
  /** Resume the ordered walk at the first scope not completed in the current sweep. */
  async tierWalkStart():Promise<number>{
    const db=(await this.open(true))!,row=this.statement(db,'SELECT namespace,layout FROM l5_tier_walk WHERE id=1').get();
    if(!row)return 0;
    const index=TIER_SCOPES.findIndex(scope=>scope.namespace===row.namespace&&scope.layout===row.layout);
    check(index>=0,'TIER_CURSOR_SCOPE_INVALID',500);return index;
  }
  /** Caller MUST finish and durably publish every page effect before acknowledging it. Partial pages stay pending.
   *  Ending a populated scope and advancing the walk are one transaction. Empty idle scopes need no individual
   *  checkpoint: after a crash they can be skipped again without recounting records. */
  async commitTierScanPage(page:TierScanPage,next?:TierScope):Promise<void>{
    const wrap=next?.namespace===TIER_SCOPES[0]!.namespace&&next.layout===TIER_SCOPES[0]!.layout;
    if(page.idle&&(!wrap||await this.tierWalkStart()===0))return;
    await this.durable();const db=(await this.open(true))!;
    this.transaction(db,()=>{
      if(!page.idle){const after=page.entries.at(-1)?.key??null;
        const changed=this.statement(db,`UPDATE l5_tier_cursors SET revision=revision+1,after=?,
          high=CASE WHEN ? IS NULL THEN NULL ELSE high END,pending=NULL
          WHERE namespace=? AND layout=? AND revision=? AND pending=?`)
          .run(after,after,page.namespace,page.layout,page.revision,JSON.stringify(page.entries));
        check(Number(changed.changes)===1,'TIER_CURSOR_STALE');}
      if(next)this.statement(db,`INSERT INTO l5_tier_walk(id,namespace,layout) VALUES(1,?,?)
        ON CONFLICT(id) DO UPDATE SET namespace=excluded.namespace,layout=excluded.layout`).run(next.namespace,next.layout);
    });
    await this.durable();
  }
  /** Bootstrap advances at most one old-source page. Trigger work is selected by current age policy. */
  async tierWorkPage(namespace:string,layout:StorageLayout,limit:number,now:number,hotWindowMs=0,signals?:TierWorkSignals,activeReads:readonly string[]=[],gate:()=>void=()=>{}):Promise<TierWorkPage>{
    const db=(await this.open(true))!,work=this.tierWork.get(db)!;work.limit(limit);
    const state=this.statement(db,'SELECT done,pending FROM l5_tier_work_bootstrap WHERE namespace=? AND layout=?').get(namespace,layout);
    if(state?.pending){const saved=JSON.parse(String(state.pending)) as {entries:ReturnType<TierWork['page']>;wakeToken:string};
      await this.durable();return {namespace,layout,entries:saved.entries.slice(0,limit),wakeToken:saved.wakeToken,
        more:saved.entries.length>limit||!state.done||work.hasDone(namespace,layout)||work.hasIntents(namespace,layout)||work.waitScanMore(namespace,layout)};}
    const done=state?.done;
    const boot=done?{done:true}:this.transaction(db,()=>{const result=work.bootstrap(namespace,layout,limit);
      this.tierInventory.get(db)!.bootstrap(namespace,layout,result.keys);return result;});
    if(boot.done&&work.hasDone(namespace,layout))this.transaction(db,()=>work.purgeDone(namespace,layout,limit));
    const wakeToken=work.wakeToken(signals);let entries:ReturnType<TierWork['page']>;
    try{entries=work.page(namespace,layout,now,hotWindowMs,limit,wakeToken,activeReads,signals?.pendingInputs,gate,signals?.blockedProducers);
      if(entries.length)this.transaction(db,()=>this.statement(db,'UPDATE l5_tier_work_bootstrap SET pending=? WHERE namespace=? AND layout=?')
        .run(JSON.stringify({entries,wakeToken}),namespace,layout));}
    finally{await this.durable();}
    return {namespace,layout,entries,more:!boot.done||work.hasDone(namespace,layout)||work.hasIntents(namespace,layout)||work.waitScanMore(namespace,layout),wakeToken};
  }
  /** Effects are durable before acknowledgement; stale source versions remain queued without raising an error. */
  async commitTierWorkPage(page:TierWorkPage,outcomes:TierWorkOutcome[],next?:TierScope):Promise<void>{
    const selected=new Set(page.entries.map(item=>`${item.id}:${item.version}`));
    check(outcomes.every(({item})=>item.namespace===page.namespace&&item.layout===page.layout&&selected.has(`${item.id}:${item.version}`)),'TIER_WORK_PAGE_INVALID');
    await this.durable();if(!outcomes.length&&!next)return;
    const db=(await this.open(true))!,work=this.tierWork.get(db)!;
    this.transaction(db,()=>{
      for(const {item,readyAt,kind,waitSubject,absent} of outcomes){
        check(!absent||item.layout==='files'&&readyAt===null,'TIER_WORK_PAGE_INVALID');
        if(absent&&!this.tierInventory.get(db)!.confirmAbsent(item))continue;
        if(readyAt===null)work.complete(item);else work.defer(item,readyAt,kind,page.wakeToken,waitSubject);
      }
      const pending=this.statement(db,'SELECT pending FROM l5_tier_work_bootstrap WHERE namespace=? AND layout=?').get(page.namespace,page.layout)?.pending;
      if(pending){const saved=JSON.parse(String(pending)) as {entries:ReturnType<TierWork['page']>;wakeToken:string};
        if(saved.wakeToken===page.wakeToken&&page.entries.every((item,index)=>saved.entries[index]?.id===item.id&&saved.entries[index]?.version===item.version)){
          const finished=new Set(outcomes.map(({item})=>`${item.id}:${item.version}`)),remaining=saved.entries.filter(item=>!finished.has(`${item.id}:${item.version}`));
          this.statement(db,'UPDATE l5_tier_work_bootstrap SET pending=? WHERE namespace=? AND layout=? AND pending=?')
            .run(remaining.length?JSON.stringify({entries:remaining,wakeToken:saved.wakeToken}):null,page.namespace,page.layout,pending);
        }}
      if(next)this.statement(db,`INSERT INTO l5_tier_walk(id,namespace,layout) VALUES(1,?,?)
        ON CONFLICT(id) DO UPDATE SET namespace=excluded.namespace,layout=excluded.layout`).run(next.namespace,next.layout);
    });await this.durable();
  }
  async advanceTierInventory(before:number,limit:number){
    const db=(await this.open(true))!,inventory=this.tierInventory.get(db)!;
    const result=this.transaction(db,()=>inventory.advance(before,limit));await this.durable();return result;
  }
  async tierInventorySnapshot(){
    const db=(await this.open(true))!,complete=this.statement(db,'SELECT 1 FROM l5_tier_work_bootstrap WHERE namespace=? AND layout=? AND done=1'),
      work=this.tierWork.get(db)!,
      discovered=this.statement(db,'SELECT 1 FROM l5_tier_discovered WHERE namespace=?');
    const ready=TIER_SCOPES.every(scope=>!work.hasIntents(scope.namespace,scope.layout)&&!!complete.get(scope.namespace,scope.layout)&&
      (scope.layout!=='files'||!!discovered.get(scope.namespace)));
    return this.tierInventory.get(db)!.snapshot(ready);
  }
  async bootstrapTierIngress(limit:number,gate:()=>void){const db=(await this.open(true))!,ingress=this.tierIngress.get(db)!;
    if(ingress.recordsDone())return true;
    const result=this.transaction(db,()=>ingress.bootstrapRecords(limit,gate));await this.durable();
    if(result.deferred!==undefined)throw result.deferred;return result.done;}
  async tierIngressFilesDone(){const db=(await this.open(true))!;return this.tierIngress.get(db)!.filesDone();}
  async finishTierIngressFiles(){const db=(await this.open(true))!;this.transaction(db,()=>this.tierIngress.get(db)!.finishFiles());await this.durable();}
  async stageTierIngressFile(key:string,bytes:Uint8Array,confirmed:boolean){const db=(await this.open(true))!;
    this.transaction(db,()=>this.tierIngress.get(db)!.add('files',key,bytes,confirmed));}
  /** The caller holds the original-write fence shared with file publication. */
  async removeTierIngressFile(key:string){const db=(await this.open(true))!,ingress=this.tierIngress.get(db)!;
    if(!ingress.hasFile(key))return;
    this.transaction(db,()=>ingress.removeFile(key));await this.durable();}
  async tierIngressHas(kind:'ref'|'object'|'key',value:string){const db=(await this.open(true))!,ingress=this.tierIngress.get(db)!;
    return kind==='ref'?ingress.hasRef(value):kind==='object'?ingress.hasObject(value):ingress.hasKey(value);}
  async tierIngressSubjectsForKey(key:string){const db=(await this.open(true))!;return this.tierIngress.get(db)!.subjectsForKey(key);}
  async tierIngressFileIntents(limit:number){const db=(await this.open(true))!;return this.tierIngress.get(db)!.fileIntentPage(limit);}
  async confirmTierIngressFile(key:string,version:number,present:boolean){const db=(await this.open(true))!;
    return this.transaction(db,()=>this.tierIngress.get(db)!.confirmFile(key,version,present));}
  /** First writer wins per name. Returns each name's winning bytes; the caller awaits durable() for a receipt. */
  async put(namespace:string,records:{key:string;bytes:Uint8Array}[]):Promise<Uint8Array[]>{
    check(namespace!=='objects','L5_ORIGINALS_USE_SEGMENTS');
    const db=(await this.open(true))!,now=Date.now();let created=0,bytes=0;
    const winners=this.transaction(db,()=>records.map(record=>{
      const prior=this.locate(db,namespace,record.key);if(prior){const winner=view(prior.bytes!);
        if(namespace==='raw-ingress'){const value=pendingIngress(record.key,winner);
          this.statement(db,"UPDATE l5_names SET ingress_ref=?,ingress_object=? WHERE namespace='raw-ingress' AND key=? AND ingress_ref IS NULL")
            .run(value.ref,value.object,record.key);}return winner;}
      const blob=Number(this.statement(db,'INSERT INTO l5_blobs(bytes,size,modified) VALUES(?,?,?)').run(record.bytes,record.bytes.length,now).lastInsertRowid);
      const value=namespace==='raw-ingress'?pendingIngress(record.key,record.bytes):undefined;
      this.statement(db,'INSERT INTO l5_names(namespace,key,blob,ingress_ref,ingress_object,tier_pending) VALUES(?,?,?,?,?,?)')
        .run(namespace,record.key,blob,value?.ref??null,value?.object??null,namespace==='raw-ingress'?0:1);
      created++;bytes+=record.bytes.length;return record.bytes;}));
    if(created)this.count(namespace,'records',{created_records:created,created_bytes:bytes});
    return winners;
  }
  /** Atomic rename semantics for a metadata name: other aliases retain the former blob. */
  async replace(namespace:string,key:string,bytes:Uint8Array){
    check(namespace!=='objects','L5_ORIGINALS_USE_SEGMENTS');const db=(await this.open(true))!;
    this.transaction(db,()=>{const prior=this.locate(db,namespace,key),blob=Number(this.statement(db,
      'INSERT INTO l5_blobs(bytes,size,modified) VALUES(?,?,?)').run(bytes,bytes.length,Date.now()).lastInsertRowid);
      const value=namespace==='raw-ingress'?pendingIngress(key,bytes):undefined;
      this.statement(db,`INSERT INTO l5_names(namespace,key,blob,ingress_ref,ingress_object,tier_pending) VALUES(?,?,?,?,?,?)
        ON CONFLICT(namespace,key) DO UPDATE SET blob=excluded.blob,ingress_ref=excluded.ingress_ref,ingress_object=excluded.ingress_object`)
        .run(namespace,key,blob,value?.ref??null,value?.object??null,namespace==='raw-ingress'?0:1);
      if(prior&&!this.statement(db,'SELECT 1 FROM l5_names WHERE blob=? LIMIT 1').get(prior.blob))this.statement(db,'DELETE FROM l5_blobs WHERE id=?').run(prior.blob);
    });
    this.count(namespace,'records',{created_records:1,created_bytes:bytes.length});
  }
  /** A second name for the same blob. A target outside this layout (legacy file, fold, cold) is copied once. */
  async alias(namespace:string,key:string,alias:string,bytes:Uint8Array):Promise<Uint8Array>{
    const db=(await this.open(true))!,now=Date.now();let created=false;
    const winner=this.transaction(db,()=>{
      const prior=this.locate(db,namespace,alias);if(prior)return prior.segment===null?view(prior.bytes!):undefined;
      const target=this.locate(db,namespace,key);created=true;
      const blob=target?.blob??Number(this.statement(db,'INSERT INTO l5_blobs(bytes,size,modified) VALUES(?,?,?)').run(bytes,bytes.length,now).lastInsertRowid);
      this.statement(db,'INSERT INTO l5_names(namespace,key,blob,tier_pending) VALUES(?,?,?,?)').run(namespace,alias,blob,namespace==='raw-ingress'?0:1);
      return target?(target.segment===null?view(target.bytes!):undefined):bytes;});
    if(created)this.count(namespace,'records',{created_records:1});
    return winner??(await this.read(namespace,alias))!;
  }
  /** Bumps the age clock of originals that a new reference reuses, as the file layout refreshes mtime. */
  async touch(keys:string[]){
    if(!keys.length)return;const db=(await this.open(true))!,now=Date.now();
    this.transaction(db,()=>{for(const key of keys)this.statement(db,`UPDATE l5_blobs SET modified=? WHERE id=(SELECT blob FROM l5_names WHERE namespace='objects' AND key=?)`).run(now,key);});
  }
  async has(namespace:string,key:string){const db=await this.open(false);return !!db&&!!this.statement(db,'SELECT 1 FROM l5_names WHERE namespace=? AND key=?').get(namespace,key);}
  async namespaces():Promise<string[]>{const db=await this.open(false);return db?this.statement(db,'SELECT DISTINCT namespace FROM l5_names').all().map(row=>String(row.namespace)):[];}
  async hasRecords():Promise<boolean>{const db=await this.database(false);return !!db&&
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='l5_names'").get()&&!!db.prepare('SELECT 1 FROM l5_names LIMIT 1').get();}
  /** Appends new originals to the open segment, fdatasyncs, then commits their rows. Existing names are only touched. */
  appendObjects(records:{key:string;bytes:Uint8Array}[]):Promise<void>{return this.serial(async()=>{
    const db=(await this.open(true))!,fresh=new Map<string,Uint8Array>(),existing:string[]=[];
    for(const record of records){if(fresh.has(record.key))continue;
      if(this.statement(db,"SELECT 1 FROM l5_names WHERE namespace='objects' AND key=?").get(record.key))existing.push(record.key);else fresh.set(record.key,record.bytes);}
    await this.touch(existing);if(!fresh.size)return;
    const commit=async(group:[string,Uint8Array][])=>{
      if(!group.length)return;
      const segment=this.current??=await this.createSegment(db),data=Buffer.concat(group.map(([,bytes])=>bytes));
      for(let written=0;written<data.length;){const {bytesWritten}=await segment.handle.write(data,written,data.length-written,segment.size+written);written+=bytesWritten;}
      await segment.handle.datasync();
      const now=Date.now();let position=segment.size,adopted=0;
      this.transaction(db,()=>{
        for(const [key,bytes] of group){
          // Independent publishers allocate separate segments. Recheck the name inside the SQLite transaction.
          if(this.locate(db,'objects',key)){
            this.statement(db,'INSERT OR IGNORE INTO l5_erasures(segment,position,size) VALUES(?,?,?)').run(segment.id,position,bytes.length);this.erasing.add(segment.id);position+=bytes.length;continue;}
          const blob=Number(this.statement(db,'INSERT INTO l5_blobs(segment,position,size,modified) VALUES(?,?,?,?)').run(segment.id,position,bytes.length,now).lastInsertRowid);
          this.statement(db,"INSERT INTO l5_names(namespace,key,blob,tier_pending) VALUES('objects',?,?,1)").run(key,blob);position+=bytes.length;adopted++;}
        this.statement(db,'UPDATE l5_segments SET size=? WHERE id=?').run(position,segment.id);
      });
      segment.size=position;this.count('objects','records',{created_records:adopted,created_bytes:adopted===group.length?data.length:group.filter(([key])=>this.locate(db,'objects',key)?.segment===segment.id).reduce((n,[,b])=>n+b.length,0)});
      if(segment.size>=SEGMENT_TARGET_BYTES||!adopted)await this.sealCurrent(db);
      if(adopted!==group.length){await this.durable();await this.settle(db,segment.id);}
    };
    let group:[string,Uint8Array][]=[],bytes=0;
    for(const item of fresh){
      if(group.length&&(this.current?.size??0)+bytes+item[1].length>SEGMENT_TARGET_BYTES){await commit(group);group=[];bytes=0;}
      if(!group.length&&this.current&&this.current.size+item[1].length>SEGMENT_TARGET_BYTES)await this.sealCurrent(db);
      group.push(item);bytes+=item[1].length;
    }
    await commit(group);
  });}
  async segmentDirectory(){
    const created=await fs.mkdir(this.segmentRoot,{recursive:true,mode:0o700});const stat=await fs.lstat(this.segmentRoot);
    if(created){const parent=await fs.open(dirname(this.segmentRoot),constants.O_RDONLY|constants.O_NOFOLLOW);try{await parent.sync();}finally{await parent.close();}}
    check(stat.isDirectory()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_NAMESPACE');return this.segmentRoot;
  }
  private async syncSegmentDirectory(){const handle=await fs.open(this.segmentRoot,constants.O_RDONLY|constants.O_NOFOLLOW);try{await handle.sync();}finally{await handle.close();}}
  /** The row is durable before its file exists, so recovery never meets an unregistered segment with committed rows. */
  private async createSegment(db:DatabaseSync){
    const id=Number(this.transaction(db,()=>this.statement(db,'INSERT INTO l5_segments(size,sealed) VALUES(0,0)').run().lastInsertRowid));
    await this.durable();await this.segmentDirectory();
    const handle=await fs.open(this.segmentPath(id),constants.O_CREAT|constants.O_EXCL|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
    await this.syncSegmentDirectory();this.count(SEGMENT_DIRECTORY,'records',{created_names:1,created_inodes:1});
    return {id,handle,size:0};
  }
  private async sealCurrent(db:DatabaseSync){
    const segment=this.current;if(!segment)return;this.current=undefined;
    this.transaction(db,()=>this.statement(db,'UPDATE l5_segments SET sealed=1 WHERE id=?').run(segment.id));await segment.handle.close();
  }
  /** Snapshot cut: seal the current segment before taking an independent copy. Owner erasure may still change live bytes. */
  seal():Promise<void>{return this.serial(async()=>{const db=await this.open(false);if(db)await this.sealCurrent(db);});}
  /** A finished original streams into a pending file of the segment directory; commitObject publishes it whole. */
  async pendingObject(){const directory=await this.segmentDirectory(),path=join(directory,`.pending-${randomUUID()}`);
    return {path,handle:await fs.open(path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600)};}
  /** The caller holds its original-write fence. The pending file becomes one sealed segment, or is dropped for a known original. */
  commitObject(path:string,key:string,bytes:number,replace=false):Promise<void>{return this.serial(async()=>{
    const db=(await this.open(true))!;
    if(!replace&&this.statement(db,"SELECT 1 FROM l5_names WHERE namespace='objects' AND key=?").get(key)){await this.touch([key]);return;}
    const id=Number(this.transaction(db,()=>this.statement(db,'INSERT INTO l5_segments(size,sealed) VALUES(?,1)').run(bytes).lastInsertRowid));
    await this.durable();await fs.rename(path,this.segmentPath(id));await this.syncSegmentDirectory();
    let adopted=false,oldSegment:number|null=null;
    this.transaction(db,()=>{const prior=this.locate(db,'objects',key);if(prior&&!replace)return;
      const blob=Number(this.statement(db,'INSERT INTO l5_blobs(segment,position,size,modified) VALUES(?,0,?,?)').run(id,bytes,Date.now()).lastInsertRowid);
      this.statement(db,"INSERT INTO l5_names(namespace,key,blob,tier_pending) VALUES('objects',?,?,1) ON CONFLICT(namespace,key) DO UPDATE SET blob=excluded.blob").run(key,blob);adopted=true;
      if(prior&&!this.statement(db,'SELECT 1 FROM l5_names WHERE blob=? LIMIT 1').get(prior.blob)){
        this.statement(db,'DELETE FROM l5_blobs WHERE id=?').run(prior.blob);oldSegment=prior.segment;
        if(oldSegment!==null){this.statement(db,'INSERT OR IGNORE INTO l5_erasures(segment,position,size) VALUES(?,?,?)').run(oldSegment,prior.position,prior.size);this.erasing.add(oldSegment);}}});
    if(adopted)this.count('objects','records',{created_records:1,created_bytes:bytes});this.count(SEGMENT_DIRECTORY,'records',{created_names:1,created_inodes:1});
    if(!adopted||oldSegment!==null){await this.durable();if(!adopted)await this.settle(db,id);if(oldSegment!==null)await this.settle(db,oldSegment);}
  });}
  /** Removes names. A blob dies with its last name; `erase` zeroes its segment bytes (owner deletion), otherwise
   *  segment bytes go only when the whole segment is dead (eviction after a verified cold copy, folds). */
  remove(records:{namespace:string;key:string}[],erase:boolean):Promise<number>{return this.serial(async()=>{
    const db=await this.open(false);if(!db||!records.length)return 0;const segments=new Set<number>();const removed=new Map<string,number>();
    this.transaction(db,()=>{for(const record of records){
      const row=this.locate(db,record.namespace,record.key);if(!row)continue;
      this.statement(db,'DELETE FROM l5_names WHERE namespace=? AND key=?').run(record.namespace,record.key);
      removed.set(record.namespace,(removed.get(record.namespace)??0)+1);
      if(this.statement(db,'SELECT 1 FROM l5_names WHERE blob=? LIMIT 1').get(row.blob))continue;
      this.statement(db,'DELETE FROM l5_blobs WHERE id=?').run(row.blob);
      if(row.segment===null)continue;segments.add(row.segment);
      if(erase){this.statement(db,'INSERT OR IGNORE INTO l5_erasures(segment,position,size) VALUES(?,?,?)').run(row.segment,row.position,row.size);this.erasing.add(row.segment);}
    }});
    for(const [namespace,count] of removed)this.count(namespace,'records',{removed_records:count});
    // A lost NORMAL commit must never resurrect a row whose segment was erased or unlinked.
    await this.durable();
    for(const segment of segments)await this.settle(db,segment);
    return [...removed.values()].reduce((a,b)=>a+b,0);
  });}
  /** Dead segments are unlinked; live ones get their erased ranges zeroed unless a reader holds them (retried later). */
  private async settle(db:DatabaseSync,segment:number){
    if(this.pins.has(segment)){this.erasing.add(segment);return;}
    const live=this.statement(db,'SELECT 1 FROM l5_blobs WHERE segment=? LIMIT 1').get(segment);
    if(!live){
      if(this.current?.id===segment)await this.sealCurrent(db);
      this.transaction(db,()=>{this.statement(db,'DELETE FROM l5_erasures WHERE segment=?').run(segment);this.statement(db,'DELETE FROM l5_segments WHERE id=?').run(segment);});
      await this.durable();
      this.erasing.delete(segment);
      await fs.unlink(this.segmentPath(segment)).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});
      await this.syncSegmentDirectory();this.count(SEGMENT_DIRECTORY,'records',{removed_names:1,freed_inodes:1});return;
    }
    const ranges=this.statement(db,'SELECT position,size FROM l5_erasures WHERE segment=?').all(segment) as unknown as {position:number;size:number}[];
    if(!ranges.length){this.erasing.delete(segment);return;}
    const handle=this.current?.id===segment?this.current.handle:await fs.open(this.segmentPath(segment),constants.O_WRONLY|constants.O_NOFOLLOW);
    try{for(const range of ranges){const zeros=Buffer.alloc(Math.min(range.size,1024*1024));
      for(let at=0;at<range.size;){const {bytesWritten}=await handle.write(zeros,0,Math.min(zeros.length,range.size-at),range.position+at);at+=bytesWritten;}}
      await handle.datasync();
    }finally{if(this.current?.id!==segment)await handle.close();}
    this.transaction(db,()=>this.statement(db,'DELETE FROM l5_erasures WHERE segment=?').run(segment));
    this.erasing.delete(segment);
  }
  /** Startup only, under the product process lock: drop uncommitted tails and strays, finish erasures, reopen the tail segment. */
  recover():Promise<void>{return this.serial(async()=>{
    const db=await this.open(false);
    let names:string[]=[];try{names=await fs.readdir(this.segmentRoot);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    const rows=db?this.statement(db,'SELECT id,size,sealed FROM l5_segments ORDER BY id').all() as unknown as {id:number;size:number;sealed:number}[]:[];
    if(db)for(const row of this.statement(db,'SELECT DISTINCT segment FROM l5_erasures').all())this.erasing.add(Number(row.segment));
    const known=new Set(rows.map(row=>`${String(row.id).padStart(12,'0')}.l5seg`));
    for(const name of names)if(!known.has(name)){await fs.unlink(join(this.segmentRoot,name));await this.syncSegmentDirectory();}
    const tail=rows.filter(row=>!row.sealed).at(-1);
    for(const row of rows){
      const referenced=!!this.statement(db!,'SELECT 1 FROM l5_blobs WHERE segment=? LIMIT 1').get(row.id);
      let stat;try{stat=await fs.lstat(this.segmentPath(row.id));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      if(!stat){check(!referenced,'L5_SEGMENT_MISSING',500);
        this.transaction(db!,()=>{this.statement(db!,'DELETE FROM l5_erasures WHERE segment=?').run(row.id);this.statement(db!,'DELETE FROM l5_segments WHERE id=?').run(row.id);});continue;}
      check(stat.isFile()&&stat.size>=row.size,'L5_SEGMENT_INTEGRITY',500);
      if(stat.size>row.size)await fs.truncate(this.segmentPath(row.id),row.size);
      if(row.id===tail?.id){const handle=await fs.open(this.segmentPath(row.id),constants.O_RDWR|constants.O_NOFOLLOW);await handle.datasync();this.current={id:row.id,handle,size:row.size};}
      else if(!row.sealed)this.transaction(db!,()=>this.statement(db!,'UPDATE l5_segments SET sealed=1 WHERE id=?').run(row.id));
      await this.settle(db!,row.id);
    }
    await this.durable();
  });}
  /** Counters are statistics: they ride the next WAL fsync and never delay a producer. */
  async flush(){
    if(this.readOnly||!this.counts.size)return;const db=await this.open(true);if(!db)return;
    const counts=this.counts;this.counts=new Map();this.flushedAt=Date.now();
    this.transaction(db,()=>{
      const upsert=this.statement(db,`INSERT INTO l5_counters(hour,namespace,layout,created_records,created_names,created_inodes,created_bytes,removed_records,removed_names,freed_inodes)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(hour,namespace,layout) DO UPDATE SET created_records=created_records+excluded.created_records,
        created_names=created_names+excluded.created_names,created_inodes=created_inodes+excluded.created_inodes,created_bytes=created_bytes+excluded.created_bytes,
        removed_records=removed_records+excluded.removed_records,removed_names=removed_names+excluded.removed_names,freed_inodes=freed_inodes+excluded.freed_inodes`);
      for(const [id,c] of counts){const [hour,namespace,layout]=id.split('|');
        upsert.run(hour!,namespace!,layout!,c.created_records,c.created_names,c.created_inodes,c.created_bytes,c.removed_records,c.removed_names,c.freed_inodes);}
      this.statement(db,'DELETE FROM l5_counters WHERE hour<?').run(new Date(Date.now()-COUNTER_RETENTION_MS).toISOString().slice(0,13));
    });
  }
  flushDue(){return this.counts.size>0&&Date.now()-this.flushedAt>=60000;}
  /** Hourly per-class rows since `since` (ISO hour), including counts not yet flushed. */
  async counters(since:string):Promise<{hour:string;namespace:string;layout:StorageLayout;counts:StorageCounts}[]>{
    const db=await this.open(false),rows=db&&this.statement(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='l5_counters'").get()?this.statement(db,`SELECT hour,namespace,layout,created_records,created_names,created_inodes,created_bytes,
      removed_records,removed_names,freed_inodes FROM l5_counters WHERE hour>=? ORDER BY hour,namespace,layout`).all(since) as unknown as (StorageCounts&{hour:string;namespace:string;layout:StorageLayout})[]:[];
    const result=rows.map(({hour,namespace,layout,...counts})=>({hour,namespace,layout,counts}));
    for(const [id,counts] of this.counts){const [hour,namespace,layout]=id.split('|') as [string,string,StorageLayout];if(hour>=since)result.push({hour,namespace,layout,counts:{...counts}});}
    return result;
  }
  async close(){await this.tail;await this.flush();if(this.waiting)await this.waiting;await this.current?.handle.close();this.current=undefined;}
}
