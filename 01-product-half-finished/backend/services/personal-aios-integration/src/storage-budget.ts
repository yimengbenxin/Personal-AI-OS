import {promises as fs} from 'node:fs';
import {join,resolve} from 'node:path';
import {check} from './contracts.ts';
import type {StorageCounts} from './l5-layout.ts';

/** One filesystem's inode and file-name budget (RQ-128 §8). Thresholds are counts of inodes or names, never ratios of names. */
export interface FilesystemBudget {
  label:string;
  /** Paths that must share one device; statfs runs on the first. */
  paths:string[];
  /** Directory entries on this filesystem are counted, stopping at max_names+1. */
  names_root?:string;max_names?:number;
  /** The inode floor no stage may cross, including the capture reserve on the deployment disk. */
  floor_free_inodes:number;
  red_free_inodes:number;yellow_used_ratio:number;red_days:number;yellow_days:number;
  min_free_bytes?:number;
}
export interface BudgetPolicy {schema:'paios.storage-budget-policy.v1';filesystems:FilesystemBudget[]}
export type Verdict='green'|'yellow'|'red';
export interface Growth {net_inodes_per_day:number;net_names_per_day:number;window_hours:number;basis:string}
export interface FilesystemReport {
  label:string;device:number;inodes:{total:number;used:number;free:number;used_ratio:number};
  bytes:{total:number;free:number};names:{counted:number;limit:number|null;complete:boolean;elapsed_ms:number}|null;
  /** A planned peak (inodes and bytes) the caller will add, e.g. a release stage. The floor must hold after it. */
  planned:{inodes:number;bytes:number};growth:Growth|null;days_to_floor:number|null;verdict:Verdict;reasons:string[];
}
export interface BudgetReport {schema:'paios.storage-budget.v1';at:string;verdict:Verdict;filesystems:FilesystemReport[]}

/** The default deployment-disk budget: use the supplied inode floor, red below the larger of 1M or that floor
 *  or within 7 days of the floor, yellow from
 *  65 % used or 14 days to the floor, and at most 300k file names of new product data under the storage root. */
export function defaultStorageBudget(storageRoot:string,floor:number):BudgetPolicy {
  return {schema:'paios.storage-budget-policy.v1',filesystems:[{label:'storage-root',paths:[storageRoot],names_root:storageRoot,max_names:300000,
    floor_free_inodes:floor,red_free_inodes:Math.max(1000000,floor),yellow_used_ratio:0.65,red_days:7,yellow_days:14}]};
}
export function validateBudgetPolicy(value:unknown):BudgetPolicy {
  const policy=value as BudgetPolicy,count=(n:unknown)=>Number.isSafeInteger(n)&&(n as number)>=0;
  check(!!policy&&policy.schema==='paios.storage-budget-policy.v1'&&Array.isArray(policy.filesystems)&&policy.filesystems.length>0&&
    new Set(policy.filesystems.map(f=>f.label)).size===policy.filesystems.length&&
    policy.filesystems.every(f=>typeof f.label==='string'&&f.label.length>0&&Array.isArray(f.paths)&&f.paths.length>0&&f.paths.every(p=>typeof p==='string'&&p.startsWith('/'))&&
      (f.names_root===undefined||typeof f.names_root==='string'&&f.names_root.startsWith('/'))&&(f.max_names===undefined||count(f.max_names))&&
      [f.floor_free_inodes,f.red_free_inodes,f.red_days,f.yellow_days].every(count)&&(f.min_free_bytes===undefined||count(f.min_free_bytes))&&
      typeof f.yellow_used_ratio==='number'&&f.yellow_used_ratio>0&&f.yellow_used_ratio<=1),'INVALID_STORAGE_BUDGET_POLICY');
  return policy;
}

/** Counts directory entries without following links or crossing filesystems. */
export async function countNames(root:string,limit:number){
  const started=performance.now(),device=(await fs.stat(root)).dev,stack=[root],mounted:string[]=[];let counted=0;
  while(stack.length){const directory=stack.pop()!;let entries;
    try{if((await fs.stat(directory)).dev!==device){mounted.push(directory);continue;}entries=await fs.opendir(directory,{bufferSize:1024});}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
    for await(const entry of entries){
      // Leaving the loop closes the directory handle.
      if(++counted>limit)return {counted,complete:false,elapsed_ms:performance.now()-started,mounted};
      if(entry.isDirectory())stack.push(join(directory,entry.name));
    }
  }
  return {counted,complete:true,elapsed_ms:performance.now()-started,mounted};
}

/** Net daily growth from the write counters (created minus removed), over the newest complete window of at most 7 days. */
export function growthFromCounters(rows:{hour:string;counts:StorageCounts}[],now=Date.now()):Growth|null {
  if(!rows.length)return null;
  const first=Math.min(...rows.map(r=>Date.parse(`${r.hour}:00:00Z`))),hours=Math.min(168,Math.max(1,Math.floor((now-first)/3600000)));
  if(hours<24)return null;
  const since=now-hours*3600000;let inodes=0,names=0;
  for(const row of rows)if(Date.parse(`${row.hour}:00:00Z`)>=since){inodes+=row.counts.created_inodes-row.counts.freed_inodes;names+=row.counts.created_names-row.counts.removed_names;}
  return {net_inodes_per_day:inodes*24/hours,net_names_per_day:names*24/hours,window_hours:hours,basis:'storage write counters (l5_counters)'};
}

export async function measureFilesystem(budget:FilesystemBudget,options:{growth?:Growth|null;planned_inodes?:number;planned_bytes?:number;covered_roots?:Set<string>}={}):Promise<FilesystemReport>{
  const devices=new Set<number>();for(const path of [...budget.paths,...(budget.names_root?[budget.names_root]:[])])devices.add((await fs.stat(path)).dev);
  check(devices.size===1,'STORAGE_BUDGET_PATHS_SPAN_DEVICES');
  const stat=await fs.statfs(budget.paths[0]!),planned={inodes:options.planned_inodes??0,bytes:options.planned_bytes??0};
  const inodes={total:stat.files,free:stat.ffree,used:stat.files-stat.ffree,used_ratio:stat.files?(stat.files-stat.ffree)/stat.files:0};
  const bytes={total:stat.blocks*stat.bsize,free:stat.bavail*stat.bsize};
  const census=budget.names_root?await countNames(budget.names_root,budget.max_names??Number.MAX_SAFE_INTEGER):null;
  const names=census?{counted:census.counted,complete:census.complete,elapsed_ms:census.elapsed_ms,limit:budget.max_names??null}:null;
  const growth=options.growth??null,headroom=inodes.free-planned.inodes-budget.floor_free_inodes;
  const days=growth&&growth.net_inodes_per_day>0?Math.max(0,headroom)/growth.net_inodes_per_day:null;
  const red:string[]=[],yellow:string[]=[];
  if(headroom<0)red.push('INODE_FLOOR_CROSSED');
  if(inodes.free-planned.inodes<budget.red_free_inodes)red.push('FREE_INODES_BELOW_RED');
  if(days!==null&&days<=budget.red_days)red.push('INODE_FLOOR_WITHIN_RED_DAYS');
  if(budget.min_free_bytes!==undefined&&bytes.free-planned.bytes<budget.min_free_bytes)red.push('FREE_BYTES_BELOW_FLOOR');
  if(census?.mounted.some(path=>!options.covered_roots?.has(resolve(path))))red.push('FILESYSTEM_BUDGET_MISSING');
  if(names&&names.limit!==null&&!names.complete)red.push('FILE_NAMES_OVER_BUDGET');
  if(inodes.used_ratio>=budget.yellow_used_ratio)yellow.push('INODE_USE_AT_YELLOW');
  if(days!==null&&days<=budget.yellow_days)yellow.push('INODE_FLOOR_WITHIN_YELLOW_DAYS');
  if(names&&names.limit!==null&&names.complete&&names.counted>0.8*names.limit)yellow.push('FILE_NAMES_NEAR_BUDGET');
  return {label:budget.label,device:[...devices][0]!,inodes,bytes,names,planned,growth,days_to_floor:days,
    verdict:red.length?'red':yellow.length?'yellow':'green',reasons:[...red,...yellow]};
}
export async function measureStorageBudget(policy:BudgetPolicy,options:{growth?:Record<string,Growth|null>;planned?:Record<string,{inodes?:number;bytes?:number}>}={}):Promise<BudgetReport>{
  validateBudgetPolicy(policy);const filesystems:FilesystemReport[]=[];
  const covered_roots=new Set(policy.filesystems.flatMap(budget=>budget.names_root?[resolve(budget.names_root)]:[]));
  for(const [label,peak] of Object.entries(options.planned??{}))check(policy.filesystems.some(f=>f.label===label)&&
    [peak.inodes??0,peak.bytes??0].every(n=>Number.isSafeInteger(n)&&n>=0),'INVALID_STORAGE_BUDGET_PLANNED_PEAK');
  for(const budget of policy.filesystems)filesystems.push(await measureFilesystem(budget,{growth:options.growth?.[budget.label]??null,
    planned_inodes:options.planned?.[budget.label]?.inodes??0,planned_bytes:options.planned?.[budget.label]?.bytes??0,covered_roots}));
  const verdict=filesystems.some(f=>f.verdict==='red')?'red':filesystems.some(f=>f.verdict==='yellow')?'yellow':'green';
  return {schema:'paios.storage-budget.v1',at:new Date().toISOString(),verdict,filesystems};
}
