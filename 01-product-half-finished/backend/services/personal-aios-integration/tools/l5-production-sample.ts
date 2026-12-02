/** RQ-128 production-shaped L5 input through the real producers, measured on disk.
 *  node tools/l5-production-sample.ts --data DIR --layout files|records [--sessions N] [--chunks N] [--batch N] [--single-every K]
 *    [--frame-v1-every K] [--until-names N] [--received-days-ago D] [--out FILE]
 *  Every chunk is a 100 ms 16 kHz PCM frame through PersonalAIOSRuntime.appendMediaBatch → StreamArchive → ContinuousMediaSource
 *  → AudioConsumption with the production interval_v2 contract (deploy/cloud/cloud.json), the gateway's ~500 ms batches,
 *  and every K-th append a single frame. Every K-th session uses the earlier frame_v1 contract (one fact file per frame, no
 *  aliases), which production still holds from before interval_v2. Payloads are deterministic AES-CTR noise, so both layouts
 *  receive identical input.
 *  --until-names keeps adding sessions until the storage root holds that many file names, or, for records, logical names.
 *  The formal soak derives its target from the current prod-layout and capacity-summary evidence, never historic constants. */
import {promises as fs} from 'node:fs';
import {join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {PosixStorage} from '../src/memory/storage-entry.ts';
import {RECORD_LAYOUT_NAMESPACES,type StorageLayout} from '../src/l5-layout.ts';
import {EVENT_SCHEMA,digest,type RawEvent} from '../src/contracts.ts';
import {fixtureArchive,fixtureChunk,productWriter,pcm,trusted,type FixtureOptions} from './l5-fold-proof-seed.ts';

export const SEVEN=['stream-revisions','media-source-progress','audio-consumer-attempts','audio-consumer-accepted','audio-consumer-results','objects','media-postarchive-admissions'];
export interface TreeCount {names:number;distinct_inodes:number;multi_link_names:number;bytes:number;allocated_bytes:number;directories:number;
  namespaces:Record<string,{names:number;distinct_inodes:number}>}
/** Regular file names and distinct inodes under root, grouped by first path component. Never follows links. */
export async function countTree(root:string):Promise<TreeCount>{
  const result:TreeCount={names:0,distinct_inodes:0,multi_link_names:0,bytes:0,allocated_bytes:0,directories:0,namespaces:{}},seen=new Set<string>(),perNamespace=new Map<string,Set<string>>();
  const stack:[string,string][]=[[root,'']];
  while(stack.length){const [directory,namespace]=stack.pop()!;let entries;
    try{entries=await fs.opendir(directory,{bufferSize:1024});}
    catch(error){if(directory!==root&&(error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
    result.directories++;
    for await(const entry of entries){const path=join(directory,entry.name),group=namespace||entry.name;
      if(entry.isDirectory()){stack.push([path,group]);continue;}if(!entry.isFile())continue;
      let stat;try{stat=await fs.lstat(path,{bigint:true});}
      catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
      const inode=`${stat.dev}:${stat.ino}`,bucket=result.namespaces[namespace||'(root)']??={names:0,distinct_inodes:0};
      result.names++;bucket.names++;if(stat.nlink>1n)result.multi_link_names++;
      let inodes=perNamespace.get(namespace||'(root)');if(!inodes)perNamespace.set(namespace||'(root)',inodes=new Set());
      if(!inodes.has(inode)){inodes.add(inode);bucket.distinct_inodes++;}
      if(!seen.has(inode)){seen.add(inode);result.distinct_inodes++;result.bytes+=Number(stat.size);result.allocated_bytes+=Number(stat.blocks)*512;}
      void group;}
  }
  return result;
}
/** Logical names per namespace in the records layout (rows), read from a closed store. */
export function layoutNames(root:string):Record<string,number>{
  const path=join(root,'session-records.sqlite');let db:DatabaseSync;try{db=new DatabaseSync(path,{readOnly:true});}catch{return {};}
  try{if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='l5_names'").get())return {};
    return Object.fromEntries(db.prepare('SELECT namespace,count(*) AS n FROM l5_names GROUP BY namespace').all().map(row=>[String(row.namespace),Number(row.n)]));}
  finally{db.close();}
}
export async function generate(options:{data:string;layout:StorageLayout;sessions:number;chunks:number;batch:number;singleEvery:number;frameV1Every?:number;untilNames?:number;receivedDaysAgo?:number;at?:string;
  minChunks?:number;minOriginalBytes?:number;minFreeBytes?:number;minFreeInodes?:number;
  /** First session index, so a later call continues a lane set instead of reopening ended lanes. */
  sessionOffset?:number;
  checkpoint?:()=>Promise<void>;progress?:(value:unknown)=>void|Promise<void>}){
  const at=options.at??new Date(Date.now()-(options.receivedDaysAgo??0)*86400000).toISOString();
  const o:FixtureOptions={sessions:options.sessions,chunks:options.chunks,longSessions:0,longChunks:options.chunks,chunkMs:100,data:options.data,out:options.data,at,noise:true,interval:true};
  const storage=new PosixStorage(join(options.data,'archive'),{layout:options.layout,...(options.minFreeBytes?{min_free_bytes:options.minFreeBytes}:{}),
    ...(options.minFreeInodes?{min_free_inodes:options.minFreeInodes}:{})}),archive=fixtureArchive(storage,o);
  archive.setSessionFolding(false);await storage.recoverPending();
  const writer=await productWriter(storage,archive,o),started=performance.now();let chunks=0,sessions=0,appends=0;
  const lanes:{index:number;raw_ref:string;epoch:string;chunks:number;audio_sha256:string;contract:'interval_v2'|'frame_v1'}[]=[],first=options.sessionOffset??0;
  try{
    const targeted=options.untilNames!==undefined||options.minChunks!==undefined||options.minOriginalBytes!==undefined;
    for(let s=first;targeted||s<first+options.sessions;s++){
      const epoch=`sample-epoch-${s}`,eventId=`l5-production-sample-${s}`,hash=createHash('sha256');let raw_ref='';
      o.interval=!options.frameV1Every||s%options.frameV1Every!==0;
      for(let seq=0;seq<options.chunks;){
        await options.checkpoint?.();
        const size=++appends%options.singleEvery===0?1:Math.min(options.batch,options.chunks-seq);
        const inputs=Array.from({length:size},(_,n)=>({raw:{schema_version:EVENT_SCHEMA,event_id:eventId,device_id:trusted.device_id,device_type:trusted.device_type,
          captured_at:at,source:{channel:trusted.channel},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',
          payload:pcm(s,seq+n,3200,true)} satisfies RawEvent,device:writer.device,chunk:fixtureChunk(seq+n,epoch,100)}));
        for(const input of inputs)hash.update(input.raw.payload);
        const saved=await writer.runtime.appendMediaBatch(inputs,{max_chunks:64,max_bytes:64*3200});await writer.runtime.continuousMedia().drain();
        raw_ref=saved[0]!.event.raw_ref;seq+=size;chunks+=size;
      }
      await writer.runtime.continuousMedia().finish(digest([raw_ref,'mic',epoch]));await writer.runtime.continuousMedia().drain();
      await archive.endSession(raw_ref,'capture_stopped');sessions++;
      lanes.push({index:s,raw_ref,epoch,chunks:options.chunks,audio_sha256:hash.digest('hex'),contract:o.interval?'interval_v2':'frame_v1'});
      await options.progress?.({sessions,chunks,elapsed_s:(performance.now()-started)/1000});
      if(targeted){const names=options.untilNames===undefined?0:options.layout==='files'?(await countTree(storage.root)).names:Object.values(layoutNames(storage.root)).reduce((a,b)=>a+b,0);
        if(names>=(options.untilNames??0)&&chunks>=(options.minChunks??0)&&chunks*3200>=(options.minOriginalBytes??0))break;}
    }
  }finally{await writer.close();await archive.close();await storage.close();}
  // Fixture aging only. Real producers still use their normal durable writes. End mtime and layout blob age, rather than
  // captured_at alone, control unread folding and eviction; both must represent the seed's three-day backlog.
  if((options.receivedDaysAgo??0)>0){
    const root=join(options.data,'archive'),db=new DatabaseSync(join(root,'session-records.sqlite'));
    try{if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='l5_blobs'").get())db.prepare('UPDATE l5_blobs SET modified=?').run(Date.parse(at));
      db.prepare('UPDATE session_reads SET read_at=?').run(Date.parse(at));}finally{db.close();}
    for(const namespace of [...RECORD_LAYOUT_NAMESPACES,'session-ends']){
      let directory;try{directory=await fs.opendir(join(root,namespace));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
      for await(const entry of directory)if(entry.isFile())await fs.utimes(join(root,namespace,entry.name),new Date(at),new Date(at));
    }
  }
  const elapsed=(performance.now()-started)/1000,tree=await countTree(join(options.data,'archive')),rows=layoutNames(join(options.data,'archive'));
  const seven=Object.fromEntries(SEVEN.map(ns=>[ns,tree.namespaces[ns]?.names??0]));
  return {schema:'paios.l5-production-sample.v1',layout:options.layout,sessions,chunks,batch:options.batch,single_every:options.singleEvery,frame_v1_every:options.frameV1Every??null,
    elapsed_s:elapsed,chunks_per_second:chunks/elapsed,original_bytes:chunks*3200,
    names:{total:tree.names,seven:Object.values(seven).reduce((a,b)=>a+b,0),seven_by_namespace:seven,
      record_layout_namespaces:Object.entries(tree.namespaces).filter(([ns])=>RECORD_LAYOUT_NAMESPACES.has(ns)).reduce((n,[,v])=>n+v.names,0),
      segments:tree.namespaces.l5_segments?.names??0,by_directory:tree.namespaces},
    inodes:{distinct:tree.distinct_inodes,alias_names:tree.names-tree.distinct_inodes,multi_link_names:tree.multi_link_names},bytes:{content:tree.bytes,allocated:tree.allocated_bytes},
    logical_rows:rows,logical_rows_total:Object.values(rows).reduce((a,b)=>a+b,0),at,lanes};
}
if(import.meta.url===`file://${process.argv[1]}`){
  const {values}=parseArgs({options:{data:{type:'string'},layout:{type:'string'},sessions:{type:'string',default:'4'},chunks:{type:'string',default:'600'},
    batch:{type:'string',default:'5'},'single-every':{type:'string',default:'3'},'frame-v1-every':{type:'string'},'until-names':{type:'string'},'received-days-ago':{type:'string',default:'0'},out:{type:'string'}}});
  if(!values.data||!['files','records'].includes(values.layout??'')){console.error('Usage: --data DIR --layout files|records [...]');process.exit(2);}
  const data=resolve(values.data);await fs.mkdir(data,{recursive:true});
  if((await fs.readdir(data)).length){console.error(`Refusing a non-empty data directory: ${data}`);process.exit(2);}
  const result={...await generate({data,layout:values.layout as StorageLayout,sessions:Number(values.sessions),chunks:Number(values.chunks),batch:Number(values.batch),
    singleEvery:Number(values['single-every']),...(values['frame-v1-every']?{frameV1Every:Number(values['frame-v1-every'])}:{}),...(values['until-names']?{untilNames:Number(values['until-names'])}:{}),receivedDaysAgo:Number(values['received-days-ago']),
    progress:value=>console.error(JSON.stringify(value))}),
    source_commit:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()};
  const text=JSON.stringify(result,null,2);if(values.out)await fs.writeFile(values.out,text+'\n');console.log(text);
}
