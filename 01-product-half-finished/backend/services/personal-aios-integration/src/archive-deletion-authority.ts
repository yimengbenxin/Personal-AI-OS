import {promises as fs} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {canonical,check} from './contracts.ts';
import {PosixStorage} from './storage.ts';

import {DELETION_SEAL} from './archive-snapshot.ts';
export {DELETION_SEAL} from './archive-snapshot.ts';
export interface DeletionCut {schema:'paios.owner-deletions.v1';id:string;device:string;inode:string;generation:number}
interface Seal extends DeletionCut {keys:string[];fingerprint:string}
const required=()=>check(false,'ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_REQUIRED',503);
// Stream core identities; recovery does not retain every deletion payload in memory.
async function log(storage:PosixStorage,previous?:Seal){
  const keys=(await storage.list('owner-deletions')).sort(),all=createHash('sha256'),prior=createHash('sha256');let matched=0;
  for(const key of keys){
    const bytes=await storage.read('owner-deletions',key),intent=JSON.parse(Buffer.from(bytes).toString());
    const raw_ref=intent.raw_ref??`l5:${key}`;
    check(typeof intent.principal_id==='string'&&intent.principal_id.length>0&&typeof raw_ref==='string'&&
      /^(l5|l5-quarantine):[a-f0-9]{64}$/u.test(raw_ref)&&raw_ref.endsWith(`:${key}`)&&Array.isArray(intent.objects),
      'ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_INVALID',503);
    const core=canonical({key,principal_id:intent.principal_id,raw_ref})+'\n';all.update(core);
    if(key===previous?.keys[matched]){prior.update(core);matched++;}
  }
  // Cleanup may enrich object lists after a crash, but cannot change or lose a sealed erasure identity.
  if(previous)check(matched===previous.keys.length&&prior.digest('hex')===previous.fingerprint,'ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_INCOMPLETE',503);
  return {keys,fingerprint:all.digest('hex')};
}
async function identity(root:string){
  const stat=await fs.lstat(root,{bigint:true});
  check(stat.isDirectory()&&!stat.isSymbolicLink(),'ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_INVALID',503);
  return {device:String(stat.dev),inode:String(stat.ino)};
}
function bound(seal:Seal,physical:{device:string;inode:string}){
  check(seal.schema==='paios.owner-deletions.v1'&&typeof seal.id==='string'&&Number.isSafeInteger(seal.generation)&&seal.generation>0&&
    seal.device===physical.device&&seal.inode===physical.inode&&Array.isArray(seal.keys),
    'ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_INVALID',503);
}
async function open(storage:PosixStorage,readOnly:boolean){
  if(!readOnly)await fs.mkdir(storage.root,{recursive:true,mode:0o700});
  const physical=await identity(storage.root),path=join(storage.root,DELETION_SEAL);
  try{const stat=await fs.lstat(path);check(stat.isFile()&&!stat.isSymbolicLink(),'ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_INVALID',503);}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;if(readOnly)required();}
  return {physical,db:new DatabaseSync(path,{readOnly})};
}
/** The deletion owner alone advances the cut. An interrupted erasure may add intents, never lose sealed identities. */
export async function sealOwnerDeletions<T>(storage:PosixStorage,work:(cut:DeletionCut)=>Promise<T>):Promise<T>{
  check(!storage.readOnly,'STORAGE_READ_ONLY');
  const {physical,db}=await open(storage,false);
  try{
    check(db.prepare('PRAGMA journal_mode').get()!.journal_mode==='delete','ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_INVALID',503);
    db.exec('PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1), seal TEXT NOT NULL)');
    const row=db.prepare('SELECT seal FROM authority WHERE singleton=1').get();
    const previous:Seal|undefined=row?JSON.parse(row.seal as string):undefined;
    if(previous){bound(previous,physical);await log(storage,previous);}
    const cut:DeletionCut={schema:'paios.owner-deletions.v1',id:previous?.id??randomUUID(),...physical,generation:(previous?.generation??0)+1};
    const result=await work(cut),seal:Seal={...cut,...await log(storage,previous)};
    db.prepare('INSERT OR REPLACE INTO authority VALUES (1,?)').run(canonical(seal));db.exec('COMMIT');
    const directory=await fs.open(storage.root,'r');try{await directory.sync();}finally{await directory.close();}
    return result;
  }finally{db.close();}
}
/** A read transaction freezes the original authority across aliases and container bind mounts. A copy is not that owner. */
export async function withCurrentOwnerDeletions<T>(storage:PosixStorage,expected:DeletionCut|undefined,work:(keys:readonly string[])=>Promise<T>):Promise<T>{
  if(!expected)required();
  const {physical,db}=await open(storage,true);
  try{
    check(db.prepare('PRAGMA journal_mode').get()!.journal_mode==='delete','ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_INVALID',503);
    db.exec('BEGIN');const row=db.prepare('SELECT seal FROM authority WHERE singleton=1').get();if(!row)required();
    const seal:Seal=JSON.parse(row!.seal as string);bound(seal,physical);
    check(seal.id===expected!.id&&seal.device===expected!.device&&seal.inode===expected!.inode&&seal.generation>=expected!.generation,
      'ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_STALE',503);
    const current=await log(storage,seal);
    check(current.keys.length===seal.keys.length&&current.fingerprint===seal.fingerprint,
      'ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_INCOMPLETE',503);
    const result=await work(current.keys);db.exec('COMMIT');return result;
  }finally{db.close();}
}
// The migration preflight uses this same owner, before creating or extracting any target volume.
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const manifest=JSON.parse(await fs.readFile(process.argv[3]!,'utf8')),storage=new PosixStorage(process.argv[2]!,{read_only:true});
  try{await withCurrentOwnerDeletions(storage,(manifest.raw_archive_snapshot??manifest).deletion_authority,async()=>{
    console.log('CURRENT_OWNER_DELETIONS_FROZEN');
    if(process.argv[4]==='--hold')await new Promise<void>(done=>{process.stdin.once('end',done);process.stdin.resume();});
  });}
  finally{await storage.close();}
}
