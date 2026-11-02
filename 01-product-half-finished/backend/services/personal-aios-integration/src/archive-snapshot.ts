import {constants,lstatSync,statSync,promises as fs} from 'node:fs';
import {dirname,join} from 'node:path';
import {DatabaseSync,backup} from 'node:sqlite';

export const SEGMENT_DIRECTORY='l5_segments';
export const DELETION_SEAL='.owner-deletions.sqlite';
export const DEFAULT_MIN_FREE_INODES=10000;
export const SNAPSHOT_CONSUMERS=['resources','state'] as const;
type Check=(condition:unknown,code:string,status:number)=>void;
type Copy={target:string;reserve:(bytes:number)=>Promise<void>};

/** Open the same inputs and use the same SQLite backup size in census and copy mode. */
async function snapshotTree(root:string,source:string,check:Check,copy?:Copy):Promise<{bytes:number;inodes:number}>{
  if(copy)await fs.mkdir(copy.target,{recursive:true,mode:0o700});
  let bytes=0,inodes=1;
  for await(const entry of await fs.opendir(source)){
    const from=join(source,entry.name),to=copy?join(copy.target,entry.name):undefined;
    if(entry.name==='.snapshots'||entry.name==='.raw-ingress-reserve'||
      source===root&&['snapshot.json','voiceprints',DELETION_SEAL].includes(entry.name)||
      entry.name.startsWith('.pending-')||['-wal','-shm','-journal'].some(suffix=>entry.name.endsWith(suffix)))continue;
    check(!entry.isSymbolicLink(),'UNSAFE_ARCHIVE_SNAPSHOT',500);
    if(entry.isDirectory()){
      const nested=await snapshotTree(root,from,check,copy?{target:to!,reserve:copy.reserve}:undefined);
      bytes+=nested.bytes;
      inodes+=nested.inodes;
      continue;
    }
    check(entry.isFile(),'UNSAFE_ARCHIVE_SNAPSHOT',500);
    await using input=await fs.open(from,constants.O_RDONLY|constants.O_NOFOLLOW);
    const before=await input.stat();
    const header=Buffer.alloc(16);
    await input.read(header,0,16,0);
    let size=before.size;
    const original=source===join(root,'objects')||source===join(root,SEGMENT_DIRECTORY);
    using db=!original&&header.equals(Buffer.from('SQLite format 3\0'))?new DatabaseSync(from,{readOnly:true}):null;
    if(db){
      size=db.prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()').get()!.bytes as number;
    }
    if(copy){
      await copy.reserve(size);
      if(db)await backup(db,to!);
      else{
        await fs.copyFile(from,to!);
        const after=await fs.stat(from);
        check(before.ino===after.ino&&before.size===after.size&&before.mtimeMs===after.mtimeMs,'ARCHIVE_SNAPSHOT_CONSUMER_CHANGED',409);
      }
      await using output=await fs.open(to!,constants.O_RDONLY|constants.O_NOFOLLOW);
      await output.sync();
      size=(await output.stat()).size;
    }
    bytes+=size;
    inodes++;
  }
  if(copy){
    await using directory=await fs.open(copy.target,'r');
    await directory.sync();
  }
  return {bytes,inodes};
}

/** The snapshot owner defines both the live copy and release capacity census. */
export async function snapshotCharge(root:string,consumers:boolean,check:Check,copy?:Copy){
  const target=join(root,'.snapshots');
  // The receipt and consumer wrapper are new names outside the copied source trees.
  let bytes=4096,inodes=1+(consumers?1:0),hot_bytes=0,consumer_bytes=0;
  // statSync is where Node types and documents throwIfNoEntry; the result is the same Stats or undefined.
  if(!statSync(target,{throwIfNoEntry:false}))inodes++;
  if(copy&&consumers)await fs.mkdir(join(copy.target,'.consumer-state'),{recursive:true,mode:0o700});
  for(const name of consumers?[...SNAPSHOT_CONSUMERS,'']:['']){
    const source=name?join(dirname(root),name):root;
    if(name){
      const entry=lstatSync(source,{throwIfNoEntry:false});
      if(!entry)continue;
      check(entry.isDirectory(),'UNSAFE_ARCHIVE_SNAPSHOT',500);
    }
    const relative=name?join('.consumer-state',name):'';
    const charge=await snapshotTree(root,source,check,copy?{target:join(copy.target,relative),reserve:copy.reserve}:undefined);
    bytes+=charge.bytes;
    inodes+=charge.inodes;
    if(name)consumer_bytes+=charge.bytes;
    else hot_bytes=charge.bytes;
  }
  return {target,bytes,inodes,reserve_inodes:DEFAULT_MIN_FREE_INODES,hot_bytes,consumer_bytes};
}
