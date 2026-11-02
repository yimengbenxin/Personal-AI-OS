import type {DatabaseSync} from 'node:sqlite';
import type {StorageLayout} from './l5-layout.ts';
import type {TierWorkItem} from './tier-work.ts';

export interface TierInventorySnapshot {
  hot_records:number;hot_bytes:number;old_records:number;old_bytes:number;oversized_records:number;unconfirmed:number;
  oldest:{namespace:string;layout:StorageLayout;key:string;modified:number}|null;agesCurrent:boolean;complete:boolean;
}

/** Same-connection physical-name projection. Caller owns transactions and durability.
 * Source tables must exist before installation. No source scan occurs at installation. */
export class TierInventory {
  private readonly db:DatabaseSync;
  constructor(db:DatabaseSync,namespaces:readonly string[]){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS tier_inventory_namespaces(namespace TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS tier_inventory_state(id INTEGER PRIMARY KEY CHECK(id=1),before REAL NOT NULL,
        hot_records INTEGER NOT NULL DEFAULT 0,hot_bytes INTEGER NOT NULL DEFAULT 0,
        old_records INTEGER NOT NULL DEFAULT 0,old_bytes INTEGER NOT NULL DEFAULT 0,
        oversized_records INTEGER NOT NULL DEFAULT 0,unconfirmed INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO tier_inventory_state(id,before) VALUES(1,0);
      CREATE TABLE IF NOT EXISTS tier_inventory(namespace TEXT NOT NULL,layout TEXT NOT NULL,key TEXT NOT NULL,
        size INTEGER NOT NULL,modified REAL NOT NULL,confirmed INTEGER NOT NULL,old INTEGER NOT NULL,
        PRIMARY KEY(namespace,layout,key)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS tier_inventory_age ON tier_inventory(confirmed,old,modified);`);
    const insert=db.prepare('INSERT OR IGNORE INTO tier_inventory_namespaces VALUES(?)');
    for(const namespace of namespaces)if(namespace!=='raw-ingress'&&namespace!=='session-finals')insert.run(namespace);
    const delta=(ref:string,sign:string)=>`UPDATE tier_inventory_state SET
      hot_records=hot_records${sign}(${ref}.confirmed=1),hot_bytes=hot_bytes${sign}(${ref}.confirmed=1)*${ref}.size,
      old_records=old_records${sign}(${ref}.confirmed=1)*${ref}.old,
      old_bytes=old_bytes${sign}(${ref}.confirmed=1)*${ref}.old*${ref}.size,
      oversized_records=oversized_records${sign}(${ref}.confirmed=1 AND ${ref}.size>67108864),
      unconfirmed=unconfirmed${sign}(${ref}.confirmed=0) WHERE id=1;`;
    db.exec(`CREATE TRIGGER IF NOT EXISTS tier_inventory_add AFTER INSERT ON tier_inventory BEGIN ${delta('NEW','+')} END;
      CREATE TRIGGER IF NOT EXISTS tier_inventory_remove AFTER DELETE ON tier_inventory BEGIN ${delta('OLD','-')} END;
      CREATE TRIGGER IF NOT EXISTS tier_inventory_change AFTER UPDATE ON tier_inventory BEGIN
        UPDATE tier_inventory_state SET
          hot_records=hot_records+(NEW.confirmed=1)-(OLD.confirmed=1),
          hot_bytes=hot_bytes+(NEW.confirmed=1)*NEW.size-(OLD.confirmed=1)*OLD.size,
          old_records=old_records+(NEW.confirmed=1)*NEW.old-(OLD.confirmed=1)*OLD.old,
          old_bytes=old_bytes+(NEW.confirmed=1)*NEW.old*NEW.size-(OLD.confirmed=1)*OLD.old*OLD.size,
          oversized_records=oversized_records+(NEW.confirmed=1 AND NEW.size>67108864)-(OLD.confirmed=1 AND OLD.size>67108864),
          unconfirmed=unconfirmed+(NEW.confirmed=0)-(OLD.confirmed=0) WHERE id=1; END;`);
    const allowed=(ref:string)=>`EXISTS(SELECT 1 FROM tier_inventory_namespaces WHERE namespace=${ref}.namespace)`;
    const record=(ref:string,condition='1')=>`INSERT INTO tier_inventory(namespace,layout,key,size,modified,confirmed,old)
      SELECT ${ref}.namespace,'records',${ref}.key,b.size,b.modified,1,b.modified<(SELECT before FROM tier_inventory_state WHERE id=1)
      FROM l5_blobs b WHERE b.id=${ref}.blob AND ${condition}
      ON CONFLICT(namespace,layout,key) DO UPDATE SET size=excluded.size,modified=excluded.modified,confirmed=1,old=excluded.old
      WHERE size<>excluded.size OR modified<>excluded.modified OR confirmed<>1 OR old<>excluded.old;`;
    const file=(ref:string)=>`INSERT INTO tier_inventory(namespace,layout,key,size,modified,confirmed,old)
      VALUES(${ref}.namespace,'files',${ref}.key,${ref}.size,${ref}.modified,0,0)
      ON CONFLICT(namespace,layout,key) DO UPDATE SET size=excluded.size,modified=excluded.modified,confirmed=0,old=0;`;
    db.exec(`CREATE TRIGGER IF NOT EXISTS tier_inventory_name_insert AFTER INSERT ON l5_names WHEN ${allowed('NEW')} BEGIN ${record('NEW')} END;
      CREATE TRIGGER IF NOT EXISTS tier_inventory_name_update AFTER UPDATE ON l5_names BEGIN
        DELETE FROM tier_inventory WHERE namespace=OLD.namespace AND layout='records' AND key=OLD.key
          AND (OLD.namespace<>NEW.namespace OR OLD.key<>NEW.key OR NOT ${allowed('NEW')});
        ${record('NEW',allowed('NEW'))} END;
      CREATE TRIGGER IF NOT EXISTS tier_inventory_name_delete AFTER DELETE ON l5_names BEGIN
        DELETE FROM tier_inventory WHERE namespace=OLD.namespace AND layout='records' AND key=OLD.key; END;
      CREATE TRIGGER IF NOT EXISTS tier_inventory_blob_update AFTER UPDATE OF modified,size ON l5_blobs
        WHEN OLD.modified<>NEW.modified OR OLD.size<>NEW.size BEGIN
        UPDATE tier_inventory SET size=NEW.size,modified=NEW.modified,
          old=NEW.modified<(SELECT before FROM tier_inventory_state WHERE id=1)
          WHERE layout='records' AND (namespace,key) IN
            (SELECT namespace,key FROM l5_names WHERE blob=NEW.id); END;
      CREATE TRIGGER IF NOT EXISTS tier_inventory_file_insert AFTER INSERT ON l5_tier_files WHEN ${allowed('NEW')} BEGIN ${file('NEW')} END;
      CREATE TRIGGER IF NOT EXISTS tier_inventory_file_update AFTER UPDATE ON l5_tier_files BEGIN
        DELETE FROM tier_inventory WHERE namespace=OLD.namespace AND layout='files' AND key=OLD.key;
        INSERT INTO tier_inventory(namespace,layout,key,size,modified,confirmed,old)
          SELECT NEW.namespace,'files',NEW.key,NEW.size,NEW.modified,0,0 WHERE ${allowed('NEW')}; END;
      CREATE TRIGGER IF NOT EXISTS tier_inventory_file_delete AFTER DELETE ON l5_tier_files BEGIN
        DELETE FROM tier_inventory WHERE namespace=OLD.namespace AND layout='files' AND key=OLD.key; END;`);
  }
  /** Bounded keys from the caller's durable bootstrap page; replay never overwrites live projection changes. */
  bootstrap(namespace:string,layout:StorageLayout,keys:readonly string[]):number{
    let added=0;
    const source=layout==='records'?`SELECT n.namespace,'records',n.key,b.size,b.modified,1,
      b.modified<(SELECT before FROM tier_inventory_state WHERE id=1) FROM l5_names n JOIN l5_blobs b ON b.id=n.blob
      WHERE n.namespace=? AND n.key=?`:`SELECT namespace,'files',key,size,modified,0,0 FROM l5_tier_files WHERE namespace=? AND key=?`;
    const statement=this.db.prepare(`INSERT OR IGNORE INTO tier_inventory(namespace,layout,key,size,modified,confirmed,old)
      ${source} AND EXISTS(SELECT 1 FROM tier_inventory_namespaces WHERE namespace=?)`);
    for(const key of keys)added+=Number(statement.run(namespace,key,namespace).changes);
    return added;
  }
  /** Call only with actual stat metadata, not catalog values copied without inspecting the file. */
  confirmFile(namespace:string,key:string,size:number,modified:number):boolean{
    return Number(this.db.prepare(`UPDATE tier_inventory SET confirmed=1,
      old=modified<(SELECT before FROM tier_inventory_state WHERE id=1)
      WHERE namespace=? AND layout='files' AND key=? AND size=? AND modified=?
      AND EXISTS(SELECT 1 FROM l5_tier_files f WHERE f.namespace=tier_inventory.namespace
        AND f.key=tier_inventory.key AND f.size=? AND f.modified=?)`).run(namespace,key,size,modified,size,modified).changes)>0;
  }
  /** A publication reserves and invalidates this status before its name becomes visible. */
  confirmAbsent(item:TierWorkItem):boolean{
    return Number(this.db.prepare(`UPDATE tier_inventory SET confirmed=2,old=0
      WHERE namespace=? AND layout='files' AND key=? AND EXISTS(SELECT 1 FROM l5_tier_work w
        WHERE w.id=? AND w.version=? AND w.namespace=tier_inventory.namespace AND w.layout='files' AND w.key=tier_inventory.key)
      AND EXISTS(SELECT 1 FROM l5_tier_files f WHERE f.namespace=tier_inventory.namespace AND f.key=tier_inventory.key)`)
      .run(item.namespace,item.key,item.id,item.version).changes)>0;
  }
  /** At most limit rows transition, even if the policy moves the threshold backwards. */
  advance(before:number,limit:number){
    if(!Number.isFinite(before)||!Number.isSafeInteger(limit)||limit<1)throw new Error('TIER_INVENTORY_ADVANCE_INVALID');
    this.db.prepare('UPDATE tier_inventory_state SET before=? WHERE id=1').run(before);
    let changed=0;
    for(const [old,comparison] of [[0,'<'],[1,'>=']] as const){
      const rows=this.db.prepare(`SELECT namespace,layout,key FROM tier_inventory WHERE confirmed=1 AND old=? AND modified${comparison}? ORDER BY modified LIMIT ?`)
        .all(old,before,limit-changed);
      const update=this.db.prepare('UPDATE tier_inventory SET old=? WHERE namespace=? AND layout=? AND key=?');
      for(const row of rows){update.run(1-old,row.namespace!,row.layout!,row.key!);changed++;}
    }
    return {changed,agesCurrent:this.agesCurrent()};
  }
  private agesCurrent(){
    const before=this.db.prepare('SELECT before FROM tier_inventory_state WHERE id=1').get()!.before!;
    return !this.db.prepare('SELECT 1 FROM tier_inventory WHERE confirmed=1 AND old=0 AND modified<? LIMIT 1').get(before)&&
      !this.db.prepare('SELECT 1 FROM tier_inventory WHERE confirmed=1 AND old=1 AND modified>=? LIMIT 1').get(before);
  }
  snapshot(bootstrapComplete=false):TierInventorySnapshot{
    const row=this.db.prepare('SELECT hot_records,hot_bytes,old_records,old_bytes,oversized_records,unconfirmed FROM tier_inventory_state WHERE id=1').get()! as unknown as Omit<TierInventorySnapshot,'oldest'|'agesCurrent'|'complete'>;
    const select=this.db.prepare(`SELECT namespace,layout,key,modified FROM tier_inventory WHERE confirmed=1 AND old=?
      ORDER BY modified,namespace,layout,key LIMIT 1`);
    const candidates=[select.get(0),select.get(1)].filter(Boolean) as unknown as NonNullable<TierInventorySnapshot['oldest']>[];
    const cmp=(a:string,b:string)=>a<b?-1:a>b?1:0;
    candidates.sort((a,b)=>a.modified-b.modified||cmp(a.namespace,b.namespace)||cmp(a.layout,b.layout)||cmp(a.key,b.key));
    const oldest=candidates[0];
    const agesCurrent=this.agesCurrent();
    return {...row,oldest:oldest??null,agesCurrent,complete:bootstrapComplete&&row.unconfirmed===0&&agesCurrent};
  }
}
