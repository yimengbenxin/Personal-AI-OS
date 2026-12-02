import type {DatabaseSync} from 'node:sqlite';
import {pendingIngress} from './capture-ref.ts';

/** A source-maintained lookup of still-pending inputs. The original input remains the authority. */
export class TierIngress {
  constructor(privateDb:DatabaseSync){
    this.db=privateDb;
    const migrating=!this.db.prepare('PRAGMA table_info(l5_names)').all().some(column=>column.name==='ingress_ref');
    if(migrating)this.db.exec('ALTER TABLE l5_names ADD COLUMN ingress_ref TEXT; ALTER TABLE l5_names ADD COLUMN ingress_object TEXT');
    this.db.exec(`CREATE TABLE IF NOT EXISTS l5_ingress_index(layout TEXT NOT NULL,key TEXT NOT NULL,raw_ref TEXT NOT NULL,
      object_hash TEXT NOT NULL,version INTEGER NOT NULL,confirmed INTEGER NOT NULL,PRIMARY KEY(layout,key)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS l5_ingress_ref ON l5_ingress_index(raw_ref);
      CREATE INDEX IF NOT EXISTS l5_ingress_object ON l5_ingress_index(object_hash);
      CREATE INDEX IF NOT EXISTS l5_ingress_key ON l5_ingress_index(key);
      CREATE INDEX IF NOT EXISTS l5_ingress_intent ON l5_ingress_index(key) WHERE layout='files' AND confirmed=0;
      CREATE TABLE IF NOT EXISTS l5_ingress_bootstrap(layout TEXT PRIMARY KEY,after TEXT,high TEXT,done INTEGER NOT NULL) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS l5_ingress_source_ref ON l5_names(ingress_ref) WHERE ingress_ref IS NOT NULL;
      CREATE INDEX IF NOT EXISTS l5_ingress_source_object ON l5_names(ingress_object) WHERE ingress_object IS NOT NULL;`);
    if(migrating)this.db.exec("DELETE FROM l5_ingress_bootstrap WHERE layout='records'; DROP TRIGGER IF EXISTS l5_ingress_record_delete");
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS l5_ingress_record_delete AFTER DELETE ON l5_names WHEN OLD.namespace='raw-ingress' AND OLD.ingress_ref IS NULL BEGIN
        DELETE FROM l5_ingress_index WHERE layout='records' AND key=OLD.key; END;
      CREATE TRIGGER IF NOT EXISTS l5_ingress_record_migrate AFTER UPDATE OF ingress_ref ON l5_names
        WHEN OLD.namespace='raw-ingress' AND OLD.ingress_ref IS NULL AND NEW.ingress_ref IS NOT NULL BEGIN
        DELETE FROM l5_ingress_index WHERE layout='records' AND key=OLD.key; END;`);
  }
  private readonly db:DatabaseSync;
  /** Caller owns the source transaction; unconfirmed file intents precede file visibility. */
  add(layout:'files',key:string,bytes:Uint8Array,confirmed:boolean){
    const value=pendingIngress(key,bytes);
    this.db.prepare(`INSERT INTO l5_ingress_index(layout,key,raw_ref,object_hash,version,confirmed) VALUES(?,?,?,?,1,?)
      ON CONFLICT(layout,key) DO UPDATE SET raw_ref=excluded.raw_ref,object_hash=excluded.object_hash,
      version=version+1,confirmed=excluded.confirmed`).run(layout,key,value.ref,value.object,confirmed?1:0);
  }
  removeFile(key:string){this.db.prepare("DELETE FROM l5_ingress_index WHERE layout='files' AND key=?").run(key);}
  recordsDone(){return !!this.db.prepare("SELECT 1 FROM l5_ingress_bootstrap WHERE layout='records' AND done=1").get();}
  filesDone(){return !!this.db.prepare("SELECT 1 FROM l5_ingress_bootstrap WHERE layout='files' AND done=1").get();}
  finishFiles(){this.db.prepare("INSERT INTO l5_ingress_bootstrap(layout,after,high,done) VALUES('files',NULL,NULL,1) ON CONFLICT(layout) DO UPDATE SET done=1").run();}
  /** A high-water keyset is durable; new names are indexed at their source transaction. */
  bootstrapRecords(limit:number,gate:()=>void):{done:boolean;deferred?:unknown}{
    let state=this.db.prepare("SELECT after,high,done FROM l5_ingress_bootstrap WHERE layout='records'").get() as {after:string|null;high:string|null;done:number}|undefined;
    if(!state){const high=this.db.prepare("SELECT key FROM l5_names WHERE namespace='raw-ingress' ORDER BY key DESC LIMIT 1").get()?.key;
      state={after:null,high:high===undefined?null:String(high),done:high===undefined?1:0};
      this.db.prepare("INSERT INTO l5_ingress_bootstrap(layout,after,high,done) VALUES('records',NULL,?,?)").run(state.high,state.done);}
    if(state.done)return {done:true};
    const rows=this.db.prepare(`SELECT n.key,b.bytes FROM l5_names n JOIN l5_blobs b ON b.id=n.blob
      WHERE n.namespace='raw-ingress' AND n.key>? AND n.key<=? ORDER BY n.key LIMIT ?`).all(state.after??'',state.high,limit);
    const update=this.db.prepare("UPDATE l5_names SET ingress_ref=?,ingress_object=? WHERE namespace='raw-ingress' AND key=? AND ingress_ref IS NULL");
    let processed=0,deferred:unknown;
    for(const row of rows){try{gate();}catch(error){deferred=error;break;}
      const value=pendingIngress(String(row.key),row.bytes as Uint8Array);update.run(value.ref,value.object,row.key!);processed++;}
    const after=processed?String(rows[processed-1]!.key):state.after,done=deferred===undefined&&rows.length<limit;
    this.db.prepare("UPDATE l5_ingress_bootstrap SET after=?,done=? WHERE layout='records'").run(after,done?1:0);
    return deferred===undefined?{done}:{done,deferred};
  }
  hasRef(ref:string){return !!this.db.prepare("SELECT 1 FROM l5_names WHERE namespace='raw-ingress' AND ingress_ref=? LIMIT 1").get(ref)||
    !!this.db.prepare('SELECT 1 FROM l5_ingress_index WHERE raw_ref=? LIMIT 1').get(ref);}
  hasObject(hash:string){return !!this.db.prepare("SELECT 1 FROM l5_names WHERE namespace='raw-ingress' AND ingress_object=? LIMIT 1").get(hash)||
    !!this.db.prepare('SELECT 1 FROM l5_ingress_index WHERE object_hash=? LIMIT 1').get(hash);}
  hasKey(key:string){return !!this.db.prepare("SELECT 1 FROM l5_names WHERE namespace='raw-ingress' AND key=?").get(key)||
    !!this.db.prepare('SELECT 1 FROM l5_ingress_index WHERE key=? LIMIT 1').get(key);}
  hasFile(key:string){return !!this.db.prepare("SELECT 1 FROM l5_ingress_index WHERE layout='files' AND key=?").get(key);}
  subjectsForKey(key:string){return [...this.db.prepare("SELECT ingress_ref AS raw_ref,ingress_object AS object_hash FROM l5_names WHERE namespace='raw-ingress' AND key=? AND ingress_ref IS NOT NULL").all(key),
    ...this.db.prepare('SELECT raw_ref,object_hash FROM l5_ingress_index WHERE key=?').all(key)]
    .flatMap(row=>[`ref:${row.raw_ref}`,`object:${row.object_hash}`]);}
  fileIntentPage(limit:number){return this.db.prepare("SELECT key,version FROM l5_ingress_index INDEXED BY l5_ingress_intent WHERE layout='files' AND confirmed=0 ORDER BY key LIMIT ?")
    .all(limit) as unknown as {key:string;version:number}[];}
  confirmFile(key:string,version:number,present:boolean){return Number((present?
    this.db.prepare("UPDATE l5_ingress_index SET confirmed=1 WHERE layout='files' AND key=? AND version=?"):
    this.db.prepare("DELETE FROM l5_ingress_index WHERE layout='files' AND key=? AND version=?")).run(key,version).changes)===1;}
}
