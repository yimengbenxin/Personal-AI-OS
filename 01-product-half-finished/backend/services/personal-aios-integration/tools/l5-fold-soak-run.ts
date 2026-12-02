import {promises as fs} from 'node:fs';
import {join,relative} from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {check} from '../src/contracts.ts';
import type {ColdConfig} from '../src/memory/cold-entry.ts';
import {countTree} from './l5-production-sample.ts';
import {guardSample,cgroupSample,productionScale} from './l5-fold-soak-scale.ts';
import {openOwner} from './l5-fold-soak-owner.ts';
import {observe} from './l5-fold-soak-observe.ts';
import type {Seed} from './l5-fold-soak-seed.ts';

export async function soak(root:string,seed:Seed,cold:ColdConfig,options:{seconds:number;formal:boolean;openlist:boolean;host_guard?:string;twin_root?:string;cold_data_root?:string;openlist_pid?:number}){
  check(Number.isSafeInteger(options.seconds)&&options.seconds>0&&options.seconds<=28800,'SOAK_DURATION_REQUIRED');
  check(options.formal||options.seconds<=600,'SOAK_LONG_RUN_REQUIRES_FORMAL_FLAG');
  const source_commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  check(source_commit===seed.source_commit,'SOAK_CANDIDATE_CHANGED_AFTER_SEED');
  let twinVerified=false,coldVerified=false,cgroup=await cgroupSample(),coldCgroup=options.openlist_pid?await cgroupSample(options.openlist_pid):null;
  const initialOom=cgroup.events.oom_kill??0,initialColdOom=coldCgroup?.events.oom_kill??0;
  if(options.formal){
    const current=await productionScale(seed.scale.evidence.layout_file,seed.scale.evidence.capacity_file);
    check(current.evidence.layout_sha256===seed.scale.evidence.layout_sha256&&current.evidence.capacity_sha256===seed.scale.evidence.capacity_sha256,'SOAK_SCALE_CHANGED_AFTER_SEED');
    check(options.seconds===28800&&!seed.smoke&&options.openlist&&options.host_guard&&options.twin_root&&options.cold_data_root&&options.openlist_pid,'SOAK_FORMAL_PREREQUISITES');
    const path=relative(await fs.realpath(options.twin_root!),await fs.realpath(root)),disk=await fs.statfs(join(root,'archive'));
    check(path!==''&&!path.startsWith('..')&&!path.startsWith('/'),'SOAK_OUTSIDE_TWIN');
    check(disk.files===seed.scale.main.inodes&&disk.blocks*disk.bsize===seed.scale.main.bytes,'SOAK_WRONG_FILESYSTEM_GEOMETRY');
    check(cgroup.memory_bytes===seed.scale.gateway.memory_bytes&&cgroup.cpu_cores===seed.scale.gateway.cpu_cores,'SOAK_WRONG_CGROUP_CAPS');
    const coldPath=relative(await fs.realpath(options.twin_root!),await fs.realpath(options.cold_data_root!));
    check(coldPath!==''&&!coldPath.startsWith('..')&&!coldPath.startsWith('/'),'SOAK_COLD_OUTSIDE_TWIN');
    check((await fs.readdir(options.cold_data_root!)).length===0,'SOAK_COLD_MUST_START_EMPTY');
    check(coldCgroup?.memory_bytes===seed.scale.cold.memory_bytes&&coldCgroup?.cpu_cores===seed.scale.cold.cpu_cores,'SOAK_WRONG_OPENLIST_CAPS');
    check((await fs.readFile(`/proc/${options.openlist_pid}/comm`,'utf8')).trim()==='openlist','SOAK_REAL_OPENLIST_REQUIRED');
    check(seed.logical_names>=seed.scale.logical_names&&seed.lanes.every(l=>l.chunks===6000),'SOAK_UNDERSIZED_SEED');twinVerified=true;coldVerified=true;
  }
  const runFile=join(root,'run.json');try{await fs.access(runFile);throw Error('SOAK_RUN_ALREADY_EXISTS');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  let paused=false,stopping=false,callBusy=false,pauseStarted=0,pauseMs=0,error:string|null=null,guardWork=Promise.resolve();
  const busy=()=>paused||stopping||callBusy,owner=await openOwner(root,cold,busy),observation=observe(owner,()=>paused||callBusy);
  const start=performance.now(),abort=new AbortController(),samples:any[]=[],windows:any[]=[],latencies:any[]=[],producerErrors:string[]=[],live=new Map<number,{ref:string;chunks:number;at:string}>();
  const ingest={chunks:0,sessions:0},rate=seed.scale.stress_logical_names_per_day/seed.names_per_chunk/86400;
  const baselineSeconds=options.formal?60:Math.min(2,options.seconds/10),callWindows=options.formal?[[67,247],[7207,8107],[18007,19207]]:[[options.seconds*.3,options.seconds*.5]];
  const timers:ReturnType<typeof setTimeout>[]=[],startedAt=Date.now();let sampler=Promise.resolve(),producers:Promise<void>[]=[];
  const elapsed=()=> (performance.now()-start)/1000;
  const stop=(reason:string)=>{error??=reason;stopping=true;abort.abort();};
  const interrupt=()=>stop('SOAK_STOPPED_BY_OPERATOR');process.once('SIGTERM',interrupt);process.once('SIGINT',interrupt);
  async function guard(){
    const sample=await guardSample(options.host_guard);await fs.appendFile(join(root,'guards.jsonl'),JSON.stringify(sample)+'\n');
    if(sample.brake&&!paused){paused=true;pauseStarted=performance.now();}
    if(!sample.brake&&paused){pauseMs+=performance.now()-pauseStarted;paused=false;}
    if(paused&&performance.now()-pauseStarted>600000)stop('SOAK_PAUSE_EXCEEDS_TEN_MINUTES');
  }
  async function sample(label:string){
    const physical=await countTree(owner.storage.root),disk=await fs.statfs(owner.storage.root);
    let folded=0,early=await owner.storage.readFinal(seed.read_canary.raw_ref)?1:0;
    for(const lane of seed.lanes)if(await owner.storage.readFinal(lane.raw_ref))folded++;
    for(const lane of live.values())if(await owner.storage.readFinal(lane.ref))early++;
    const budget=JSON.parse(await fs.readFile(join(owner.storage.root,'storage-budget.json'),'utf8')),row={label,at_ms:Date.now(),elapsed_s:elapsed(),memory:{...process.memoryUsage(),rss_peak:process.resourceUsage().maxRSS*1024},seed_folded:folded,
      early_folds:early,names:physical.names,free_inodes:disk.ffree,hot_allocated_bytes:physical.allocated_bytes,budget:budget?.verdict??'missing',
      packing:owner.archive.packingSnapshot(),ingest:{...ingest},writes:structuredClone(observation.counts)};
    samples.push(row);await fs.appendFile(join(root,'samples.jsonl'),JSON.stringify(row)+'\n');
    if(early)stop('SOAK_FOLDED_BEFORE_UNREAD_DEADLINE');
    if(disk.ffree<500000||physical.names>300000||budget?.verdict==='red')stop('SOAK_STORAGE_BUDGET_RED');
    if(row.memory.rss_peak>seed.scale.gateway.memory_bytes*.8)stop('SOAK_RSS_OVER_EIGHTY_PERCENT');
  }
  const queueSample=(label:string)=>{sampler=sampler.then(()=>sample(label));return sampler;};
  async function producer(producer:number){
    let index=Math.max(...seed.lanes.map(l=>l.index))+1+producer,seq=0,appends=0,at=new Date().toISOString(),due=start;
    while(!abort.signal.aborted){
      if(paused){await sleep(100);due=performance.now();continue;}
      const wait=due-performance.now();if(wait>0)try{await sleep(wait,undefined,{signal:abort.signal});}catch(e){if((e as Error).name==='AbortError')break;throw e;}
      if(abort.signal.aborted)break;
      const count=Math.min(++appends%3===0?1:5,owner.maxChunks-seq),before=performance.now(),active=observation.active,generation=observation.generation,baseline=elapsed()<baselineSeconds;
      const saved=await owner.append(index,seq,count,at);seq+=count;ingest.chunks+=count;
      live.set(index,{ref:saved.event.raw_ref,chunks:seq,at});latencies.push({elapsed_s:elapsed(),ms:performance.now()-before,baseline,
        maintenance:active>0||observation.active>0||observation.generation!==generation});
      if(seq===owner.maxChunks){await owner.end(saved.event.raw_ref,index);ingest.sessions++;index+=2;seq=0;at=new Date().toISOString();}
      due+=count*2/rate*1000;
    }
    if(seq){const lane=live.get(index)!;await owner.end(lane.ref,index);ingest.sessions++;}
  }
  try{
    await guard();await queueSample('start');
    const reserve=owner.storage.reserveBytes,actual=await fs.statfs(owner.storage.root),statfs=fs.statfs.bind(fs),reserveCases=[];
    try{for(const [available,pending] of [[reserve+1,1],[reserve,0],[reserve,1],[reserve-1,0]]){
      fs.statfs=(async(path:Parameters<typeof fs.statfs>[0])=>String(path)===owner.storage.root?{...actual,bavail:available!,bsize:1,ffree:500000}:statfs(path)) as typeof fs.statfs;
      reserveCases.push(await owner.storage.reserveFits(pending!));}}
    finally{fs.statfs=statfs;}
    check(JSON.stringify(reserveCases)==='[true,true,false,false]','SOAK_RESERVE_BOUNDARY_FAILED');
    producers=[0,1].map(n=>producer(n).catch(e=>{producerErrors.push((e as Error).message);stop('SOAK_PRODUCER_FAILED');}));
    timers.push(setInterval(()=>{guardWork=guardWork.then(guard).catch(e=>stop((e as Error).message));},1000));
    timers.push(setInterval(()=>{void queueSample('minute').catch(e=>stop((e as Error).message));},options.formal?60000:1000));
    for(const [from,to] of callWindows){timers.push(setTimeout(()=>{callBusy=true;windows.push({kind:'start',elapsed_s:elapsed()});},from!*1000));
      timers.push(setTimeout(()=>{callBusy=false;windows.push({kind:'end',elapsed_s:elapsed()});},to!*1000));}
    timers.push(setTimeout(()=>{owner.assembly.server.emit('listening');},baselineSeconds*1000));
    try{await sleep(options.seconds*1000,undefined,{signal:abort.signal});}catch(e){if((e as Error).name!=='AbortError')throw e;}
  }catch(e){stop((e as Error).message);}
  finally{
    stopping=true;abort.abort();for(const timer of timers)clearTimeout(timer);await guardWork;await Promise.allSettled(producers);await sampler.catch(e=>{error??=(e as Error).message;});
    try{await owner.close();await queueSampleAfterClose();}catch(e){error??=(e as Error).message;}observation.close();
    process.removeListener('SIGTERM',interrupt);process.removeListener('SIGINT',interrupt);
  }
  async function queueSampleAfterClose(){
    // No live handles after close: sample final disk/cgroup facts without reopening the product database.
    cgroup=await cgroupSample();
    if(options.openlist_pid)coldCgroup=await cgroupSample(options.openlist_pid);
  }
  const result={schema:'paios.l5-fold-run.v1',run_id:randomUUID(),source_commit,seed,formal:options.formal,requested_s:options.seconds,elapsed_s:elapsed(),started_at_ms:startedAt,
    twin_verified:twinVerified,openlist:options.openlist,cold_caps_verified:coldVerified,cold_started_empty:coldVerified,host_guard:!!options.host_guard,complete:!error,error,producer_errors:producerErrors,
    pause_seconds:(pauseMs+(paused?performance.now()-pauseStarted:0))/1000,windows,ingest,target_chunks:rate*options.seconds,live:[...live].map(([index,lane])=>({index,...lane})),
    writes:observation.counts,samples,latencies,oom_kills:(cgroup.events.oom_kill??0)-initialOom+(coldCgroup?.events.oom_kill??0)-initialColdOom};
  await fs.writeFile(runFile,JSON.stringify(result,null,2)+'\n');return result;
}
