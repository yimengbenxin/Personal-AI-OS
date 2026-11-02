import {promises as fs} from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname} from 'node:path';
import {check} from '../src/contracts.ts';

export const PRODUCTION_RESERVE={min_free_bytes:12884901888,min_free_inodes:500000};
export async function productionScale(layoutFile:string,capacityFile:string){
  const layoutBytes=await fs.readFile(layoutFile),capacityBytes=await fs.readFile(capacityFile);
  const layout=JSON.parse(layoutBytes.toString()),capacity=JSON.parse(capacityBytes.toString());
  check(layout.schema==='n16-twin-prod-layout/v1','SOAK_PRODUCTION_LAYOUT_REQUIRED');
  const main=layout.filesystems.find((f:{mounts:{mount:string}[]})=>f.mounts.some(m=>m.mount==='/'));
  const gateway=layout.containers.find((c:{service:string})=>c.service==='gateway');
  const cold=layout.containers.find((c:{service:string})=>c.service==='cold-webdav');
  const target=Math.max(layout.walks.owner.names,capacity.local_delete_set_reset_roots.clear_names);
  const originals=layout.walks.owner.buckets['central-storage/objects'];
  check(Number.isSafeInteger(target)&&target>0&&main&&gateway&&cold,'SOAK_SCALE_EVIDENCE_INCOMPLETE');
  check(Number.isSafeInteger(originals.names)&&Number.isSafeInteger(originals.unique_bytes),'SOAK_RAW_VOLUME_EVIDENCE_REQUIRED');
  return {logical_names:target,originals:originals.names,original_bytes:originals.unique_bytes,min_chunks:Math.max(originals.names,Math.ceil(originals.unique_bytes/3200)),
    owner_names:layout.walks.owner.names,reset_names:capacity.local_delete_set_reset_roots.clear_names,
    main:{bytes:main.statvfs.total_bytes,inodes:main.statvfs.files},gateway:{memory_bytes:gateway.memory,cpu_cores:gateway.nano_cpus/1e9},
    cold:{memory_bytes:cold.memory,cpu_cores:cold.nano_cpus/1e9,starts_empty:true},chunks_per_lane:6000,chunk_ms:100,
    // A declared stress scenario, not an arrival rate inferred from the census's file mtimes.
    stress_logical_names_per_day:1100000,
    evidence:{layout_file:layoutFile,layout_sha256:createHash('sha256').update(layoutBytes).digest('hex'),layout_at:layout.finished.taiwan,
      capacity_file:capacityFile,capacity_sha256:createHash('sha256').update(capacityBytes).digest('hex')},
    reason:'Cold starts empty after reset. Cover the larger owner/reset logical-name count AND the fresh original count/bytes. Fixed 100 ms 16 kHz PCM requires extra chunks to cover the raw-byte floor; this deliberately stresses metadata above the historical name count.'};
}
export type Scale=Awaited<ReturnType<typeof productionScale>>;

export function memoryBrake(m:{committed_bytes:number;commit_limit_bytes:number;available_bytes:number;ssh_ms?:number}){
  return m.commit_limit_bytes-m.committed_bytes<=4*1024**3?'COMMIT_HEADROOM':m.available_bytes<1500000000?'PHYSICAL_MEMORY':
    (m.ssh_ms??0)>30000?'SSH_LATENCY':null;
}
/** Formal runs consume a fresh host sample from the twin operator. Linux Committed_AS is also recorded, but does not
 * substitute for Windows' live commit limit. The sample contains numbers only, never environment or credentials. */
export async function guardSample(hostFile?:string){
  const text=await fs.readFile('/proc/meminfo','utf8'),get=(name:string)=>Number(new RegExp(`^${name}:\\s+(\\d+)`,'m').exec(text)?.[1])*1024;
  const linux={committed_bytes:get('Committed_AS'),commit_limit_bytes:get('CommitLimit'),available_bytes:get('MemAvailable')};
  const host=hostFile?JSON.parse(await fs.readFile(hostFile,'utf8')):null;
  if(host){check(Number.isFinite(host.at_ms)&&Math.abs(Date.now()-host.at_ms)<90000&&
    ['committed_bytes','commit_limit_bytes','available_bytes'].every(k=>Number.isFinite(host[k])&&host[k]>=0)&&host.commit_limit_bytes>0,'SOAK_HOST_GUARD_STALE_OR_INVALID');}
  const h=await fs.statfs('/mnt/h'),h_free_bytes=h.bavail*h.bsize;
  check(h_free_bytes>=62*1024**3,'SOAK_H_DRIVE_FLOOR');
  return {at_ms:Date.now(),linux,host,h_free_bytes,brake:memoryBrake(host??linux)};
}
export async function cgroupSample(pid=process.pid){
  check(Number.isSafeInteger(pid)&&pid>0,'SOAK_INVALID_PROCESS_ID');
  const membership=(await fs.readFile(`/proc/${pid}/cgroup`,'utf8')).trim().split('\n').find(l=>l.startsWith('0::'))?.slice(3);
  check(membership!==undefined,'SOAK_CGROUP_V2_REQUIRED');
  const root='/sys/fs/cgroup'+membership;
  const read=async(path:string)=>fs.readFile(path,'utf8').then(v=>v.trim(),e=>{if(e.code==='ENOENT')return null;throw e;});
  let memory_bytes:number|null=null,cpu_cores:number|null=null;
  // A controller may only be enabled on an ancestor. Its limit still caps this process; absence means no local limit.
  for(let path=root;path.startsWith('/sys/fs/cgroup');path=dirname(path)){
    const memory=await read(path+'/memory.max'),cpu=(await read(path+'/cpu.max'))?.split(' ');
    if(memory&&memory!=='max')memory_bytes=Math.min(memory_bytes??Infinity,Number(memory));
    if(cpu&&cpu[0]!=='max')cpu_cores=Math.min(cpu_cores??Infinity,Number(cpu[0])/Number(cpu[1]));
    if(path==='/sys/fs/cgroup')break;
  }
  const events=await read(root+'/memory.events');check(events!==null,'SOAK_MEMORY_EVENTS_REQUIRED');
  return {root,memory_bytes,cpu_cores,events:Object.fromEntries(events.split('\n').map(line=>{const [k,v]=line.split(' ');return [k,Number(v)];}))};
}
