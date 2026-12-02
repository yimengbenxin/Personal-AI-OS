import {promises as fs} from 'node:fs';
import {join,dirname,relative,resolve,basename} from 'node:path';
import {execFileSync} from 'node:child_process';
import {PosixStorage} from '../src/memory/storage-entry.ts';
import {RawArchive} from '../src/memory/archive-entry.ts';
import {sha256,check} from '../src/contracts.ts';
import {generate,countTree,layoutNames,SEVEN} from './l5-production-sample.ts';
import {guardSample,cgroupSample,PRODUCTION_RESERVE,type Scale} from './l5-fold-soak-scale.ts';

export type Lane=Awaited<ReturnType<typeof generate>>['lanes'][number];
export interface Seed {schema:'paios.l5-fold-seed.v1';source_commit:string;scale:Scale;smoke:boolean;lanes:Lane[];read_canary:Lane;
  logical_names:number;chunks:number;original_bytes:number;physical:Awaited<ReturnType<typeof countTree>>;segments:string[];
  metadata:{namespace:string;key:string;sha256:string}[];names_per_chunk:number;created_at:string}
export async function seed(root:string,scale:Scale,options:{smoke:boolean;chunks:number;legacy_lanes:number;target?:number;host_guard?:string;twin_root?:string}){
  if(!options.smoke){
    check(options.twin_root&&options.host_guard,'SOAK_FORMAL_SEED_REQUIRES_TWIN_AND_HOST_GUARD');
    const parent=await fs.realpath(dirname(root)),path=relative(await fs.realpath(options.twin_root!),resolve(parent,basename(root))),disk=await fs.statfs(parent),caps=await cgroupSample();
    check(path!==''&&!path.startsWith('..')&&!path.startsWith('/'),'SOAK_SEED_OUTSIDE_TWIN');
    check(disk.files===scale.main.inodes&&disk.blocks*disk.bsize===scale.main.bytes,'SOAK_SEED_WRONG_GEOMETRY');
    check(caps.memory_bytes===scale.gateway.memory_bytes&&caps.cpu_cores===scale.gateway.cpu_cores,'SOAK_SEED_WRONG_CAPS');
  }
  await fs.mkdir(root,{recursive:true});check((await fs.readdir(root)).length===0,'SOAK_SEED_ROOT_NOT_EMPTY');
  const results:Awaited<ReturnType<typeof generate>>[]=[],chunks=options.chunks,target=options.target??scale.logical_names;
  let lastGuard=0;
  const checkpoint=async()=>{if(Date.now()-lastGuard<1000)return;lastGuard=Date.now();
    while((await guardSample(options.host_guard)).brake)await new Promise(resolve=>setTimeout(resolve,1000));};
  const common={data:root,chunks,batch:5,singleEvery:3,receivedDaysAgo:3,checkpoint,minFreeBytes:PRODUCTION_RESERVE.min_free_bytes,minFreeInodes:PRODUCTION_RESERVE.min_free_inodes,
    progress:(row:unknown)=>{console.log(JSON.stringify(row));}};
  if(options.legacy_lanes)results.push(await generate({...common,layout:'files',sessions:options.legacy_lanes}));
  const legacyNames=results[0]?.names.record_layout_namespaces??0;
  const legacyChunks=results[0]?.chunks??0;
  results.push(await generate({...common,layout:'records',sessions:1,sessionOffset:options.legacy_lanes,untilNames:Math.max(1,target-legacyNames),
    ...(!options.smoke?{minChunks:Math.max(1,scale.min_chunks-legacyChunks),minOriginalBytes:Math.max(1,scale.original_bytes-legacyChunks*3200)}:{})}));
  const lanes=results.flatMap(r=>r.lanes),last=results.at(-1)!;
  // An old ended source read normally at seed time must stay unfolded throughout an eight-hour run.
  const canary=(await generate({...common,layout:'records',sessions:1,chunks:Math.min(chunks,32),sessionOffset:1000000})).lanes[0]!;
  const storage=new PosixStorage(join(root,'archive'),{layout:'records'}),archive=new RawArchive(storage,6000*3200);
  const metadata:Seed['metadata']=[];
  try{
    for(const namespace of SEVEN.filter(n=>n!=='objects')){const keys:string[]=[];for await(const key of storage.hotKeys(namespace)){keys.push(key);if(keys.length===2)break;}
      for(const key of keys)metadata.push({namespace,key,sha256:sha256(await storage.read(namespace,key))});}
    const head=(await archive.streams.head(canary.raw_ref))!;
    await archive.readRecord(canary.raw_ref,'rehearsal-owner',(await archive.locate(canary.raw_ref,'rehearsal-owner')).archive_revision);await storage.flushStats();
    check(await storage.lastSessionRead(canary.raw_ref)>Date.now()-60000,'SOAK_READ_CANARY_NOT_CLOCKED');
  }finally{await archive.close();await storage.close();}
  const rows=layoutNames(join(root,'archive')),logical=Object.values(rows).reduce((a,b)=>a+b,0)+legacyNames;
  const manifest:Seed={schema:'paios.l5-fold-seed.v1',source_commit:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),scale,smoke:options.smoke,
    lanes,read_canary:canary,logical_names:logical,chunks:lanes.reduce((n,l)=>n+l.chunks,0),original_bytes:lanes.reduce((n,l)=>n+l.chunks*3200,0),physical:await countTree(join(root,'archive')),
    segments:await fs.readdir(join(root,'archive','l5_segments')),metadata,
    names_per_chunk:(last.logical_rows_total+legacyNames)/lanes.reduce((n,l)=>n+l.chunks,0),created_at:new Date().toISOString()};
  check(logical>=target,'SOAK_SEED_BELOW_TARGET');
  await fs.writeFile(join(root,'seed.json'),JSON.stringify(manifest,null,2)+'\n');return manifest;
}
