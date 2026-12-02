/** RQ-128. Explicit phases only; no timer, service or automatic eight-hour execution is installed. */
import {promises as fs} from 'node:fs';
import {join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {check} from '../src/contracts.ts';
import {productionScale} from './l5-fold-soak-scale.ts';
import {seed,type Seed} from './l5-fold-soak-seed.ts';
import {soak} from './l5-fold-soak-run.ts';
import {verify} from './l5-fold-soak-verify.ts';
import {report} from './l5-fold-soak-report.ts';
import {fakeRemote} from './l5-fold-soak-remote.ts';
import type {ColdConfig} from '../src/memory/cold-entry.ts';

async function main(){
  const {values,positionals}=parseArgs({allowPositionals:true,options:{root:{type:'string'},'prod-layout':{type:'string'},'capacity-summary':{type:'string'},
    'cold-config':{type:'string'},'twin-root':{type:'string'},'cold-data-root':{type:'string'},'openlist-pid':{type:'string'},'host-guard':{type:'string'},'seconds':{type:'string'},'chunks':{type:'string'},
    'legacy-lanes':{type:'string',default:'0'},'target-names':{type:'string'},smoke:{type:'boolean',default:false},formal:{type:'boolean',default:false},help:{type:'boolean'}}});
  if(values.help){console.log('l5-fold-soak.ts seed|soak|verify|report --root DIR\nseed: --prod-layout JSON --capacity-summary JSON [--smoke --chunks N --target-names N] [--legacy-lanes 2]\nsoak: --seconds N (--smoke | --formal --twin-root DIR --host-guard JSON --cold-config JSON)\nverify: [--smoke | --cold-config JSON]\nreport: exits 0 only for a complete formal PASS; a smoke result exits 10.');return;}
  const phase=positionals[0];check(['seed','soak','verify','report'].includes(phase??'')&&values.root,'SOAK_PHASE_AND_ROOT_REQUIRED');
  check(!(values.smoke&&values.formal),'SOAK_CHOOSE_SMOKE_OR_FORMAL');
  if(!values.smoke&&phase!=='report'){
    const dirty=execFileSync('git',['status','--porcelain','--untracked-files=normal','--',':(top)01-product-half-finished/backend/services/personal-aios-integration',':(top)deploy/cloud/staging_snapshot_l5.ts'],{encoding:'utf8'});
    check(!dirty.trim(),'SOAK_FORMAL_REQUIRES_COMMITTED_CANDIDATE');
  }
  if(values.smoke){const local=new Date(Date.now()+8*3600000).toISOString();
    check(!/^2026-10-(30|31)T0[0-8]:/.test(local),'SOAK_SMOKE_FORBIDDEN_IN_LEAD_EXCLUSIVE_WINDOW');}
  const root=resolve(values.root!),read=async(name:string)=>JSON.parse(await fs.readFile(join(root,name),'utf8'));
  if(phase==='seed'){
    check(values['prod-layout']&&values['capacity-summary'],'SOAK_CURRENT_SCALE_FILES_REQUIRED');
    check(values.smoke||!values.chunks&&!values['target-names'],'SOAK_FORMAL_SCALE_CANNOT_BE_REDUCED');
    const scale=await productionScale(resolve(values['prod-layout']!),resolve(values['capacity-summary']!));
    const chunks=values.smoke?Number(values.chunks??32):scale.chunks_per_lane,legacy=Number(values['legacy-lanes']);
    check(Number.isSafeInteger(chunks)&&chunks>0&&chunks<=6000&&[0,2].includes(legacy),'SOAK_INVALID_SEED_OPTIONS');
    const target=values.smoke?Number(values['target-names']??1000):scale.logical_names;
    check(Number.isSafeInteger(target)&&target>0&&(!values.smoke||target<=scale.logical_names),'SOAK_INVALID_SEED_TARGET');
    console.log(JSON.stringify(await seed(root,scale,{smoke:values.smoke,chunks,legacy_lanes:legacy,
      target,...(values['host-guard']?{host_guard:values['host-guard']}: {}),...(values['twin-root']?{twin_root:resolve(values['twin-root'])}:{})})));return;
  }
  const manifest:Seed=await read('seed.json');check(manifest.schema==='paios.l5-fold-seed.v1','SOAK_SEED_REQUIRED');
  if(phase==='report'){
    const run=await read('run.json'),verification=await read('verification.json').catch(e=>{if(e.code==='ENOENT')return null;throw e;}),gate=report(run,verification);
    await fs.writeFile(join(root,'report.json'),JSON.stringify(gate,null,2)+'\n');console.log(JSON.stringify(gate));process.exitCode=gate.verdict==='PASS'?0:10;return;
  }
  check(values.smoke||values['cold-config'],'SOAK_REAL_OPENLIST_CONFIG_REQUIRED');
  const fake=values.smoke?await fakeRemote(root):null;
  try{const cold:ColdConfig=fake?.config??JSON.parse(await fs.readFile(resolve(values['cold-config']!),'utf8'));
    const result=phase==='soak'?await soak(root,manifest,cold,{seconds:Number(values.seconds),formal:values.formal,openlist:!fake,
      ...(values['host-guard']?{host_guard:resolve(values['host-guard'])}:{}),...(values['twin-root']?{twin_root:resolve(values['twin-root'])}:{}),
      ...(values['cold-data-root']?{cold_data_root:resolve(values['cold-data-root'])}:{}),...(values['openlist-pid']?{openlist_pid:Number(values['openlist-pid'])}:{})}):
      await verify(root,manifest,cold,await read('run.json'));
    console.log(JSON.stringify({phase,complete:phase==='verify'||(result as any).complete}));if((result as any).error)process.exitCode=1;
  }finally{await fake?.close();}
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1]))await main();
