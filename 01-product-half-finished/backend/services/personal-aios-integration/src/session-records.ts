import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {configureSqlite,openReadOnlySnapshot} from './owner-db.ts';
import {gzipSync,gunzip,gunzipSync} from 'node:zlib';
import {promisify} from 'node:util';
import {canonical,check} from './contracts.ts';

export interface SessionRecordRef {namespace:string;key:string}
export interface CallAudioTrack {call_id:string;principal_id:string;track:'pre_call_ambient'|'microphone'|'assistant_reply'}
const validateCall=(call:CallAudioTrack)=>check(typeof call.call_id==='string'&&call.call_id.length>0&&typeof call.principal_id==='string'&&call.principal_id.length>0&&['pre_call_ambient','microphone','assistant_reply'].includes(call.track),'INVALID_CALL_AUDIO_TRACK');
export interface FinalSession {
  schema:'paios.session.final.v1';raw_ref:string;object_hash:string;bytes:number;
  records:(SessionRecordRef&{bytes:string})[];
  objects:{key:string;offset:number;bytes:number}[];
  retained_objects?:{key:string;format:string}[];
  ended_by:string;call?:CallAudioTrack;
}
export interface FoldedObject {object_hash:string;offset:number;bytes:number}
interface SessionRow {record:Uint8Array;object_hash:string;created:number}
interface RefRow {session:string;record_index:number|null;offset:number|null;bytes:number|null}
const keyPattern=/^[a-f0-9]{64}$/u,namespacePattern=/^[a-z][a-z0-9-]{0,40}$/u;
const sessionId=(rawRef:string)=>{check(/^l5:[a-f0-9]{64}$/u.test(rawRef),'INVALID_SESSION_REFERENCE');return rawRef.slice(3);};
export const readId=(rawRef:string)=>/^l5-quarantine:[a-f0-9]{64}$/u.test(rawRef)?rawRef:sessionId(rawRef);
const validateRef=(ref:SessionRecordRef)=>check(namespacePattern.test(ref.namespace)&&keyPattern.test(ref.key),'INVALID_SESSION_RECORD_REFERENCE');
const gunzipAsync=promisify(gunzip);
const unfinishedOwners=`SELECT session FROM inflight i WHERE namespace=? AND key=?
  AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.id=i.session)`;

/** The final session is the sole metadata authority; routes contain positions, never payload copies. */
export class SessionRecords {
  private readonly readOnly:boolean;
  private closeSnapshot:(()=>void)|undefined;
  private db:DatabaseSync|undefined;
  private opening:Promise<DatabaseSync|undefined>|undefined;
  private readonly root:string;private readonly prepareRoot:(create:boolean)=>Promise<void>;
  private readonly decoded=new Map<string,{record:FinalSession;size:number}>();private decodedBytes=0;private decodeVersion=0;
  private reads=new Map<string,number>();private readsTable:DatabaseSync|undefined;
  private readOwners=new Map<string,SessionRecordRef[]>();
  constructor(root:string,prepareRoot:(create:boolean)=>Promise<void>,readOnly=false){this.readOnly=readOnly;this.root=root;this.prepareRoot=prepareRoot;}
  /** The one L5 SQLite connection, shared with the storage owner's physical record layout. */
  database(create:boolean):Promise<DatabaseSync|undefined>{return this.index(create);}
  private async index(create=false,write=create):Promise<DatabaseSync|undefined>{
    check(!write||!this.readOnly,'STORAGE_READ_ONLY');
    if(this.db)return this.db;
    if(this.opening){await this.opening;return this.index(create,write);}
    this.opening=(async()=>{
      // A read never creates the storage root: an absent root holds no session records.
      try{await this.prepareRoot(create);}catch(error){if(create||(error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return undefined;}
      const path=join(this.root,'session-records.sqlite');
      for(const suffix of ['', '-wal', '-shm'])try{
        const stat=await fs.lstat(path+suffix);check(stat.isFile()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;if(!suffix&&!create)return undefined;}
      // Read-only access opens a private byte copy: a readOnly connection on the source can still create or touch WAL/SHM.
      if(this.readOnly){const snapshot=openReadOnlySnapshot(path);this.db=snapshot.db;this.closeSnapshot=snapshot.close;return this.db;}
      const db=new DatabaseSync(path);
      try{await fs.chmod(path,0o600);configureSqlite(db);db.exec(`
        CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,record BLOB NOT NULL,object_hash TEXT NOT NULL,created INTEGER NOT NULL,cleaned INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS refs(namespace TEXT NOT NULL,key TEXT NOT NULL,session TEXT NOT NULL,record_index INTEGER,offset INTEGER,bytes INTEGER,PRIMARY KEY(namespace,key));
        CREATE INDEX IF NOT EXISTS refs_session ON refs(session);
        CREATE TABLE IF NOT EXISTS inflight(session TEXT NOT NULL,namespace TEXT NOT NULL,key TEXT NOT NULL,PRIMARY KEY(session,namespace,key));
        CREATE INDEX IF NOT EXISTS inflight_record ON inflight(namespace,key,session);
        CREATE TABLE IF NOT EXISTS call_tracks(session TEXT PRIMARY KEY,call_id TEXT NOT NULL,principal_id TEXT NOT NULL,track TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS call_tracks_group ON call_tracks(call_id,principal_id);
        CREATE TABLE IF NOT EXISTS session_reads(session TEXT PRIMARY KEY,read_at INTEGER NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS read_owners(namespace TEXT NOT NULL,key TEXT NOT NULL,session TEXT NOT NULL,PRIMARY KEY(namespace,key,session)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS read_owners_session ON read_owners(session);
        CREATE INDEX IF NOT EXISTS sessions_object ON sessions(object_hash);`);
        this.db=db;return db;
      }catch(error){db.close();throw error;}
    })();
    try{return await this.opening;}finally{this.opening=undefined;}
  }
  private decode(row:SessionRow,id:string):FinalSession{
    const cached=this.decoded.get(id);if(cached){this.decoded.delete(id);this.decoded.set(id,cached);return cached.record;}
    return this.rememberDecoded(id,gunzipSync(row.record));
  }
  private rememberDecoded(id:string,bytes:Buffer,cache=true):FinalSession{
    const record=JSON.parse(bytes.toString('utf8')) as FinalSession,size=bytes.length*2;
    if(cache&&size<=64*1024*1024){const existing=this.decoded.get(id);if(existing){this.decodedBytes-=existing.size;this.decoded.delete(id);}
      while(this.decoded.size>=4||this.decodedBytes+size>64*1024*1024){const oldest=this.decoded.keys().next().value!;
      this.decodedBytes-=this.decoded.get(oldest)!.size;this.decoded.delete(oldest);}
      this.decoded.set(id,{record,size});this.decodedBytes+=size;}
    return record;
  }
  private async finalForRead(db:DatabaseSync,id:string):Promise<FinalSession|null>{
    const cached=this.decoded.get(id);if(cached){this.decoded.delete(id);this.decoded.set(id,cached);return cached.record;}
    const row=db.prepare('SELECT record FROM sessions WHERE id=?').get(id) as unknown as SessionRow|undefined;
    if(!row)return null;const version=this.decodeVersion,bytes=await gunzipAsync(row.record);
    return this.rememberDecoded(id,bytes,version===this.decodeVersion);
  }
  private final(db:DatabaseSync,id:string):FinalSession|null{
    const cached=this.decoded.get(id);if(cached){this.decoded.delete(id);this.decoded.set(id,cached);return cached.record;}
    const row=db.prepare('SELECT record FROM sessions WHERE id=?').get(id) as unknown as SessionRow|undefined;
    return row?this.decode(row,id):null;
  }
  async readFinal(rawRef:string):Promise<FinalSession|null>{
    const id=sessionId(rawRef),db=await this.index();if(!db)return null;
    const record=await this.finalForRead(db,id);return record?structuredClone(record):null;
  }
  async read(namespace:string,key:string):Promise<Uint8Array|FoldedObject|null>{
    validateRef({namespace,key});const db=await this.index();if(!db)return null;
    if(namespace==='session-finals'){
      const record=await this.finalForRead(db,key);return record?Buffer.from(canonical(record)):null;
    }
    const ref=db.prepare('SELECT session,record_index,offset,bytes FROM refs WHERE namespace=? AND key=?').get(namespace,key) as unknown as RefRow|undefined;
    if(!ref)return null;
    if(ref.record_index!==null)return Buffer.from((await this.finalForRead(db,ref.session))!.records[ref.record_index]!.bytes,'base64');
    const row=db.prepare('SELECT object_hash FROM sessions WHERE id=?').get(ref.session) as unknown as SessionRow;
    return {object_hash:row.object_hash,offset:ref.offset!,bytes:ref.bytes!};
  }
  /** Bind before admission; the lookup becomes immutable final metadata at the fold commit. */
  async bindCallTrack(rawRef:string,group:CallAudioTrack):Promise<void>{
    const id=sessionId(rawRef);validateCall(group);const db=(await this.index(true))!;
    db.exec('BEGIN IMMEDIATE');try{
      const prior=this.callTrackIn(db,id);
      if(prior)check(canonical(prior)===canonical(group),'CALL_TRACK_CONFLICT',409);
      else{
        check(!this.final(db,id),'CALL_TRACK_ALREADY_FINAL',409);
        db.prepare('INSERT INTO call_tracks(session,call_id,principal_id,track) VALUES(?,?,?,?)').run(id,group.call_id,group.principal_id,group.track);
      }
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  private callTrackIn(db:DatabaseSync,id:string):CallAudioTrack|null{
    const row=db.prepare('SELECT call_id,principal_id,track FROM call_tracks WHERE session=?').get(id) as unknown as CallAudioTrack|undefined;
    return row?{...row}:null;
  }
  async callTrack(rawRef:string):Promise<CallAudioTrack|null>{
    const id=sessionId(rawRef),db=await this.index();if(!db)return null;
    const final=this.final(db,id);return final?(final.call?{...final.call}:null):this.callTrackIn(db,id);
  }
  async callTracks(callId:string,principalId:string):Promise<{raw_ref:string;track:CallAudioTrack['track'];finalized:boolean}[]>{
    check(typeof callId==='string'&&callId.length>0&&typeof principalId==='string'&&principalId.length>0,'INVALID_CALL_AUDIO_TRACK');
    const db=await this.index();if(!db)return [];
    return db.prepare(`SELECT c.session,c.track,EXISTS(SELECT 1 FROM sessions s WHERE s.id=c.session) AS finalized
      FROM call_tracks c WHERE call_id=? AND principal_id=? ORDER BY c.rowid`).all(callId,principalId).map(row=>({
        raw_ref:`l5:${row.session}`,track:row.track as CallAudioTrack['track'],finalized:Boolean(row.finalized)}));
  }
  async publishFinal(record:FinalSession):Promise<FinalSession>{
    const id=sessionId(record.raw_ref);
    check(record.schema==='paios.session.final.v1'&&keyPattern.test(record.object_hash)&&Number.isSafeInteger(record.bytes)&&record.bytes>=0&&typeof record.ended_by==='string','INVALID_FINAL_SESSION');
    const routes=new Set<string>();
    for(const ref of record.records){validateRef(ref);check(ref.namespace!=='session-finals'&&ref.namespace!=='objects'&&typeof ref.bytes==='string'&&Buffer.from(ref.bytes,'base64').toString('base64')===ref.bytes,'INVALID_FINAL_RECORD');
      const route=`${ref.namespace}/${ref.key}`;check(!routes.has(route),'DUPLICATE_FINAL_RECORD');routes.add(route);}
    for(const object of record.objects){check(keyPattern.test(object.key)&&Number.isSafeInteger(object.offset)&&object.offset>=0&&Number.isSafeInteger(object.bytes)&&object.bytes>=0&&object.offset+object.bytes<=record.bytes&&
      (object.key!==record.object_hash||object.offset===0&&object.bytes===record.bytes),'INVALID_FINAL_OBJECT');
      check(!routes.has(`objects/${object.key}`),'DUPLICATE_FINAL_OBJECT');routes.add(`objects/${object.key}`);}
    for(const object of record.retained_objects??[])check(keyPattern.test(object.key)&&typeof object.format==='string','INVALID_RETAINED_OBJECT');
    if(record.call)validateCall(record.call);
    const bytes=Buffer.from(canonical(record)),db=(await this.index(true))!;
    const prior=db.prepare('SELECT record FROM sessions WHERE id=?').get(id) as unknown as SessionRow|undefined;
    if(prior){check(Buffer.from(canonical(this.decode(prior,id))).equals(bytes),'FINAL_SESSION_CONFLICT',409);return structuredClone(this.decode(prior,id));}
    const insert=db.prepare('INSERT INTO refs(namespace,key,session,record_index,offset,bytes) VALUES(?,?,?,?,?,?) ON CONFLICT(namespace,key) DO NOTHING');
    db.exec('BEGIN IMMEDIATE');
    try{
      const call=this.callTrackIn(db,id);
      check(canonical(call)===canonical(record.call??null),'CALL_TRACK_FINAL_CONFLICT',409);
      db.prepare('INSERT INTO sessions(id,record,object_hash,created) VALUES(?,?,?,?)').run(id,gzipSync(bytes),record.object_hash,Date.now());
      for(let i=0;i<record.records.length;i++){const ref=record.records[i]!;
        const existing=db.prepare('SELECT session,record_index FROM refs WHERE namespace=? AND key=?').get(ref.namespace,ref.key) as unknown as RefRow|undefined;
        if(existing){const row=db.prepare('SELECT record FROM sessions WHERE id=?').get(existing.session) as unknown as SessionRow;
          check(existing.record_index!==null&&this.decode(row,existing.session).records[existing.record_index]!.bytes===ref.bytes,'FINAL_RECORD_CONFLICT',409);}
        insert.run(ref.namespace,ref.key,id,i,null,null);}
      for(const object of record.objects)if(object.key!==record.object_hash)insert.run('objects',object.key,id,null,object.offset,object.bytes);
      const readOwner=db.prepare('INSERT OR IGNORE INTO read_owners(namespace,key,session) VALUES(?,?,?)');
      for(const object of record.retained_objects??[])readOwner.run('objects',object.key,id);
      db.exec('COMMIT');return record;
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  async *finalKeys():AsyncGenerator<string>{
    const db=await this.index();if(!db)return;let cursor='';
    const page=db.prepare('SELECT id FROM sessions WHERE id>? ORDER BY id LIMIT 128');
    for(;;){const rows=page.all(cursor);if(!rows.length)return;
      for(const row of rows){cursor=row.id as string;yield cursor;}}
  }
  async keys(namespace:string,maxKeys?:number):Promise<string[]>{
    check(namespacePattern.test(namespace),'INVALID_STORAGE_NAMESPACE');const db=await this.index();if(!db)return [];
    const limit=maxKeys===undefined?-1:maxKeys+1;
    const rows=namespace==='session-finals'?db.prepare('SELECT id AS key FROM sessions ORDER BY id LIMIT ?').all(limit):db.prepare('SELECT key FROM refs WHERE namespace=? ORDER BY key LIMIT ?').all(namespace,limit);
    check(maxKeys===undefined||rows.length<=maxKeys,'STORAGE_READ_BUDGET_EXCEEDED',413);
    return rows.map(row=>row.key as string);
  }
  async details(key:string):Promise<{size:number;modified:number}|null>{
    check(keyPattern.test(key),'INVALID_STORAGE_KEY');const db=await this.index();if(!db)return null;
    const row=db.prepare('SELECT record,created FROM sessions WHERE id=?').get(key) as unknown as SessionRow|undefined;
    return row?{size:Buffer.byteLength(canonical(this.decode(row,key))),modified:row.created}:null;
  }
  async trackSessionRecords(rawRef:string,records:SessionRecordRef[]):Promise<void>{
    const id=sessionId(rawRef);for(const record of records)validateRef(record);if(!records.length)return;
    const db=(await this.index(true))!,insert=db.prepare('INSERT OR IGNORE INTO inflight(session,namespace,key) VALUES(?,?,?)');
    const final=this.final(db,id);
    const frozen=new Set(final?[...final.records,...[final.object_hash,...final.objects.map(o=>o.key),...final.retained_objects?.map(o=>o.key)??[]].map(key=>({namespace:'objects',key}))].map(ref=>`${ref.namespace}:${ref.key}`):[]);
    db.exec('BEGIN IMMEDIATE');try{for(const record of records)if(!frozen.has(`${record.namespace}:${record.key}`))insert.run(id,record.namespace,record.key);db.exec('COMMIT');}
    catch(error){db.exec('ROLLBACK');throw error;}
  }
  async sessionRecords(rawRef:string,publicationOrder=false):Promise<SessionRecordRef[]>{
    const id=sessionId(rawRef),db=await this.index();if(!db)return [];
    // Adjacent capture proofs share cold blocks; hash order would make sequential replay repeatedly decode unrelated blocks.
    return db.prepare(`SELECT namespace,key FROM inflight WHERE session=? ORDER BY ${publicationOrder?'rowid':'namespace,key'}`).all(id) as unknown as SessionRecordRef[];
  }
  async sessionRecordCount(rawRef:string):Promise<number>{
    const id=sessionId(rawRef),db=await this.index();
    return db?Number(db.prepare('SELECT count(*) AS n FROM inflight WHERE session=?').get(id)!.n):0;
  }
  async activeSessionRefs():Promise<string[]>{
    const db=await this.index();if(!db)return [];
    return db.prepare(`SELECT DISTINCT session FROM inflight i WHERE namespace='objects'
      AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.id=i.session) ORDER BY session`).all().map(row=>`l5:${row.session}`);
  }
  async hasSessionRecord(record:SessionRecordRef):Promise<boolean>{
    validateRef(record);const db=await this.index();if(!db)return false;
    return !!db.prepare('SELECT 1 FROM refs WHERE namespace=? AND key=? UNION ALL SELECT 1 FROM inflight WHERE namespace=? AND key=? LIMIT 1')
      .get(record.namespace,record.key,record.namespace,record.key);
  }
  async hasLiveSessionOwner(record:SessionRecordRef):Promise<boolean>{
    validateRef(record);const db=await this.index();if(!db)return false;
    return !!db.prepare(`${unfinishedOwners} LIMIT 1`).get(record.namespace,record.key);
  }
  async unfinishedSessionOwners(record:SessionRecordRef):Promise<string[]>{
    validateRef(record);const db=await this.index();if(!db)return [];
    return db.prepare(unfinishedOwners).all(record.namespace,record.key).map(row=>`l5:${row.session}`);
  }
  async pendingFinals():Promise<string[]>{const db=await this.index();return db?db.prepare('SELECT id FROM sessions WHERE cleaned=0 ORDER BY created,id').all().map(row=>`l5:${row.id}`):[];}
  async resumeFinalCleanup(rawRef:string):Promise<void>{const db=await this.index(false,true);
    db?.prepare('UPDATE sessions SET cleaned=0 WHERE id=?').run(sessionId(rawRef));}
  async completeFinal(rawRef:string):Promise<void>{
    const id=sessionId(rawRef),db=await this.index(false,true);check(db,'FINAL_SESSION_MISSING',404);
    db.exec('BEGIN IMMEDIATE');try{const result=db.prepare('UPDATE sessions SET cleaned=1 WHERE id=?').run(id);check(result.changes===1,'FINAL_SESSION_MISSING',404);
      const final=this.final(db,id)!;
      const remove=db.prepare('DELETE FROM inflight WHERE session=? AND namespace=? AND key=?');
      // A shared folded route can belong to another session. Preserve the producer edge before removing it,
      // including when a successful read has staged ownership but has not yet committed its clock.
      db.prepare(`INSERT OR IGNORE INTO read_owners(namespace,key,session)
        SELECT i.namespace,i.key,i.session FROM inflight i JOIN refs r ON r.namespace=i.namespace AND r.key=i.key
        WHERE i.session=? AND i.namespace='stream-revisions' AND r.session<>i.session`).run(id);
      for(const ref of [...final.records,...[final.object_hash,...final.objects.map(o=>o.key),...final.retained_objects?.map(o=>o.key)??[]].map(key=>({namespace:'objects',key}))]){
        remove.run(id,ref.namespace,ref.key);
      }
      db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
  }
  async remove(rawRefs:string[]):Promise<void>{
    check(!this.readOnly,'STORAGE_READ_ONLY');const db=await this.index();if(!db)return;
    const ids=rawRefs.map(readId),selected=new Set(ids);
    db.exec('BEGIN IMMEDIATE');try{
      // Routes may point into a shared session: rebind them before deleting its metadata.
      const replacements=new Map<string,{session:string;index:number|null;offset:number|null;bytes:number|null}>();
      for(const row of ids.some(id=>!id.startsWith('l5-quarantine:'))?db.prepare('SELECT id,record FROM sessions').all():[])if(!selected.has(row.id as string)){
        const final=this.decode(row as unknown as SessionRow,row.id as string);
        final.records.forEach((ref,index)=>replacements.set(`${ref.namespace}:${ref.key}`,{session:row.id as string,index,offset:null,bytes:null}));
        for(const ref of final.objects)if(ref.key!==final.object_hash)replacements.set(`objects:${ref.key}`,{session:row.id as string,index:null,offset:ref.offset,bytes:ref.bytes});
      }
      for(const id of ids){
        for(const ref of db.prepare('SELECT namespace,key FROM refs WHERE session=?').all(id) as unknown as SessionRecordRef[]){
          const replacement=replacements.get(`${ref.namespace}:${ref.key}`);
          if(replacement)db.prepare('UPDATE refs SET session=?,record_index=?,offset=?,bytes=? WHERE namespace=? AND key=?').run(replacement.session,replacement.index,replacement.offset,replacement.bytes,ref.namespace,ref.key);
        }
        for(const table of ['refs','inflight','call_tracks','session_reads','read_owners'])db.prepare(`DELETE FROM ${table} WHERE session=?`).run(id);this.reads.delete(id);this.readOwners.delete(id);
        db.prepare('DELETE FROM sessions WHERE id=?').run(id);
      }
      db.exec('COMMIT');this.decodeVersion++;this.decoded.clear();this.decodedBytes=0;
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  /** A normal-use read of the session's archive. Verification, folding, tiering and backup reads never call this. */
  async noteRead(rawRef:string,at=Date.now(),records:SessionRecordRef[]=[]){
    const id=readId(rawRef);if(this.readOnly)return;
    for(const record of records)validateRef(record);if(records.length)this.readOwners.set(id,records);
    if((this.reads.get(id)??0)<at)this.reads.set(id,at);
    // A successful user read establishes its unread deadline before returning, including immediate power loss.
    await this.flushReads();
  }
  /** Stage a successful read's ownership while its active read lease still protects every referenced original. */
  async registerReadOwners(rawRef:string,records:SessionRecordRef[]){
    const id=readId(rawRef);if(this.readOnly||!records.length)return;
    for(const record of records)validateRef(record);
    const db=(await this.index(true))!;db.exec('BEGIN IMMEDIATE');try{
      this.insertReadOwners(db,id,records);db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  /** Producer-owned journal aliases survive final cleanup; owner deletion revokes the active read lease. */
  async unregisteredReadOwners(rawRef:string,records:SessionRecordRef[]):Promise<SessionRecordRef[]>{
    const id=readId(rawRef),db=await this.index();if(!db)return records;
    const revisions=records.filter(record=>record.namespace==='stream-revisions'),needed=new Set<string>();
    const query=db.prepare(`SELECT j.value AS key FROM json_each(?) j
      WHERE NOT EXISTS(SELECT 1 FROM inflight WHERE session=? AND namespace='stream-revisions' AND key=j.value)
      AND NOT EXISTS(SELECT 1 FROM refs WHERE namespace='stream-revisions' AND key=j.value AND session=?)`);
    for(let offset=0;offset<revisions.length;offset+=2048){
      for(const row of query.all(JSON.stringify(revisions.slice(offset,offset+2048).map(record=>record.key)),id,id))needed.add(String(row.key));
      if(offset+2048<revisions.length)await new Promise<void>(resolve=>setImmediate(resolve));
    }
    return records.filter(record=>record.namespace!=='stream-revisions'||needed.has(record.key));
  }
  private insertReadOwners(db:DatabaseSync,id:string,records:SessionRecordRef[]){
    const insert=db.prepare('INSERT OR IGNORE INTO read_owners(namespace,key,session) VALUES(?,?,?)');
    const revision=db.prepare(`INSERT OR IGNORE INTO read_owners(namespace,key,session)
      SELECT 'stream-revisions',?,? WHERE NOT EXISTS(SELECT 1 FROM inflight WHERE session=? AND namespace='stream-revisions' AND key=?)
      AND NOT EXISTS(SELECT 1 FROM refs WHERE namespace='stream-revisions' AND key=? AND session=?)`);
    for(const record of records)if(record.namespace==='stream-revisions')revision.run(record.key,id,id,record.key,record.key,id);
    else insert.run(record.namespace,record.key,id);
  }
  private readClock(db:DatabaseSync|undefined){
    if(db&&this.readsTable!==db&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_reads'").get())this.readsTable=db;
    return db&&this.readsTable===db?db:undefined;
  }
  /** Last normal-use read of any session that owns this record (live ledger, folded route, final audio or final record),
   *  or of the session itself; 0 when never read. Read ownership also covers finite originals and retained fold overflow. */
  async lastRead(target:string|SessionRecordRef):Promise<number>{
    const db=this.readClock(await this.index());
    const ids=typeof target==='string'?[readId(target)]:await this.recordOwners(target,db);
    let latest=0;for(const id of ids){latest=Math.max(latest,this.reads.get(id)??0,
      Number(db?.prepare('SELECT read_at FROM session_reads WHERE session=?').get(id)?.read_at??0));}
    return latest;
  }
  async recordOwners(target:SessionRecordRef,db?:DatabaseSync):Promise<string[]>{
    db??=this.readClock(await this.index());
    validateRef(target);return db?(db.prepare(`SELECT session FROM inflight WHERE namespace=? AND key=?
      UNION SELECT session FROM refs WHERE namespace=? AND key=?
      UNION SELECT session FROM read_owners WHERE namespace=? AND key=?
      UNION SELECT id FROM sessions WHERE ?='objects' AND object_hash=? UNION SELECT id FROM sessions WHERE ?='session-finals' AND id=?`)
      .all(target.namespace,target.key,target.namespace,target.key,target.namespace,target.key,target.namespace,target.key,target.namespace,target.key).map(row=>String(row.session??row.id))):[];
  }
  async flushReads(){
    if(this.readOnly||!this.reads.size)return;const db=await this.index(true),reads=this.reads,owners=this.readOwners;this.reads=new Map();this.readOwners=new Map();
    db!.exec('BEGIN IMMEDIATE');try{
      const upsert=db!.prepare('INSERT INTO session_reads(session,read_at) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET read_at=max(read_at,excluded.read_at)');
      for(const [id,at] of reads){upsert.run(id,at);this.insertReadOwners(db!,id,owners.get(id)??[]);}db!.exec('COMMIT');
    }catch(error){db!.exec('ROLLBACK');for(const [id,at] of reads){if((this.reads.get(id)??0)<at)this.reads.set(id,at);
      if(owners.has(id))this.readOwners.set(id,[...owners.get(id)!,...this.readOwners.get(id)??[]]);}throw error;}
  }
  async close(){await this.flushReads();await this.opening;if(this.closeSnapshot){this.closeSnapshot();this.closeSnapshot=undefined;}else this.db?.close();this.db=undefined;this.decodeVersion++;this.decoded.clear();this.decodedBytes=0;}
}
