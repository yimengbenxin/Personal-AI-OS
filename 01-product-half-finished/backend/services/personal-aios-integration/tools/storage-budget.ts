/** RQ-128 release-gate measurement: per-filesystem inodes, file names and growth against an approved budget.
 *  node tools/storage-budget.ts --policy POLICY.json [--status <storage_root>/storage-budget.json] [--planned LABEL=INODES,BYTES]...
 *  Prints one paios.storage-budget.v1 report. Exit 0 green, 10 yellow, 20 red. Growth comes only from the runtime's
 *  counter-based status (fresh within 2 h); without it days_to_floor is null rather than guessed. */
import {promises as fs} from 'node:fs';
import {parseArgs} from 'node:util';
import {measureStorageBudget,validateBudgetPolicy,type BudgetReport,type Growth} from '../src/storage-budget.ts';

const {values}=parseArgs({options:{policy:{type:'string'},status:{type:'string'},planned:{type:'string',multiple:true}}});
if(!values.policy){console.error('Usage: node tools/storage-budget.ts --policy FILE [--status FILE] [--planned LABEL=INODES,BYTES]');process.exit(2);}
const policy=validateBudgetPolicy(JSON.parse(await fs.readFile(values.policy,'utf8')));
const growth:Record<string,Growth|null>={};
if(values.status){const status=JSON.parse(await fs.readFile(values.status,'utf8')) as BudgetReport;
  if(status.schema==='paios.storage-budget.v1'&&Date.now()-Date.parse(status.at)<=2*3600000)
    for(const filesystem of status.filesystems)growth[filesystem.label]=filesystem.growth;}
const planned:Record<string,{inodes:number;bytes:number}>={};
for(const item of values.planned??[]){const match=/^([^=]+)=(\d+),(\d+)$/u.exec(item);
  if(!match){console.error(`Invalid --planned ${item}`);process.exit(2);}planned[match[1]!]={inodes:Number(match[2]),bytes:Number(match[3])};}
const report=await measureStorageBudget(policy,{growth,planned});
console.log(JSON.stringify(report,null,2));
process.exit(report.verdict==='green'?0:report.verdict==='yellow'?10:20);
