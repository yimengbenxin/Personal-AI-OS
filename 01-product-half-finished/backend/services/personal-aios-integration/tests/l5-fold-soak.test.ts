import test from 'node:test';
import {waitForCondition as until} from './native-run-stream-fixture.ts';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {memoryBrake,productionScale} from '../tools/l5-fold-soak-scale.ts';
import {report} from '../tools/l5-fold-soak-report.ts';
import {generate,countTree} from '../tools/l5-production-sample.ts';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';

test('the memory brake uses the live limit and exact physical/SSH thresholds',()=>{
  const GiB=1024**3,m={committed_bytes:20*GiB,commit_limit_bytes:25*GiB,available_bytes:2000000000,ssh_ms:1};
  assert.equal(memoryBrake(m),null);
  assert.equal(memoryBrake({...m,commit_limit_bytes:24*GiB}),'COMMIT_HEADROOM');
  assert.equal(memoryBrake({...m,available_bytes:1499999999}),'PHYSICAL_MEMORY');
  assert.equal(memoryBrake({...m,available_bytes:1500000000}),null);
  assert.equal(memoryBrake({...m,ssh_ms:30000}),null);assert.equal(memoryBrake({...m,ssh_ms:30001}),'SSH_LATENCY');
  assert.equal(memoryBrake({...m,committed_bytes:40*GiB,commit_limit_bytes:60*GiB}),null,'a fixed committed-memory ceiling must not pause work');
});
test('scale comes from both fresh evidence files and binds their exact bytes',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'soak-scale-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const layout=join(root,'layout.json'),capacity=join(root,'capacity.json');
  await fs.writeFile(layout,JSON.stringify({schema:'n16-twin-prod-layout/v1',walks:{owner:{names:2000000,buckets:{'central-storage/objects':{names:400000,unique_bytes:2400000000}}}},finished:{taiwan:'synthetic'},
    filesystems:[{mounts:[{mount:'/'}],statvfs:{files:5000000,total_bytes:80000000000}}],containers:[
      {service:'gateway',memory:2400000000,nano_cpus:3000000000},{service:'cold-webdav',memory:200000000,nano_cpus:250000000}]}));
  await fs.writeFile(capacity,JSON.stringify({local_delete_set_reset_roots:{clear_names:1800000}}));
  const first=await productionScale(layout,capacity);assert.equal(first.logical_names,2000000);assert.equal(first.gateway.cpu_cores,3);
  assert.equal(first.min_chunks,750000);assert.equal(Math.ceil(first.min_chunks/6000),125);
  await fs.writeFile(capacity,JSON.stringify({local_delete_set_reset_roots:{clear_names:3000000}}));
  const later=await productionScale(layout,capacity);assert.equal(later.logical_names,3000000);
  assert.notEqual(first.evidence.capacity_sha256,later.evidence.capacity_sha256);assert.equal(first.evidence.layout_sha256,later.evidence.layout_sha256);
});
test('the gate denies short, fake-remote, undersized, unverified and busy-writing runs',()=>{
  const lanes=[{chunks:6000,contract:'interval_v2'}],scale={logical_names:1800000,min_chunks:6000,original_bytes:19200000,gateway:{memory_bytes:2400000000}};
  const seed={smoke:false,logical_names:1800000,source_commit:'synthetic-commit',lanes,chunks:6000,original_bytes:19200000,metadata:[{}],scale,physical:{allocated_bytes:10000}};
  const samples=Array.from({length:480},(_,n)=>({elapsed_s:n*60,memory:{rss:10000,rss_peak:10000,heapUsed:5000},seed_folded:n>10?1:0,
    early_folds:0,free_inodes:1000000,names:30,budget:'green',hot_allocated_bytes:10000}));
  const run={formal:true,elapsed_s:28800,requested_s:28800,seed,twin_verified:true,openlist:true,cold_caps_verified:true,cold_started_empty:true,host_guard:true,complete:true,error:null,
    producer_errors:[],pause_seconds:0,oom_kills:0,writes:{busy_writes:0},windows:Array(6).fill({}),ingest:{chunks:1000},target_chunks:1000,
    samples,latencies:[{ms:10,maintenance:false,baseline:true},{ms:11,maintenance:true,baseline:false}],run_id:'synthetic-run',source_commit:seed.source_commit};
  const verification={dead_seed_segments:0,sessions:1,chunks:6000,metadata:1,cold_only:true,owner_delete:true,backup_restore:true,restart_mid_fold:true,
    read_canary_unfolded:true,seed_commit:seed.source_commit,run_id:run.run_id};
  assert.equal(report(run,verification).verdict,'PASS','synthetic positive control for the gate itself, not soak evidence');
  for(const changed of [{elapsed_s:28799},{openlist:false},{twin_verified:false},{host_guard:false},{source_commit:'changed'},
    {seed:{...seed,smoke:true}},{seed:{...seed,logical_names:100}},{seed:{...seed,original_bytes:100}},{seed:{...seed,chunks:100}},
    {writes:{busy_writes:1}},{pause_seconds:601},{ingest:{chunks:1}}])
    assert.equal(report({...run,...changed},verification).verdict,'NOT_PASSED');
  assert.equal(report(run,null).verdict,'NOT_PASSED');
  assert.equal(report(run,{...verification,restart_mid_fold:false}).verdict,'NOT_PASSED');
  assert.equal(report({...run,samples:samples.map(s=>({...s,early_folds:1}))},verification).verdict,'NOT_PASSED');
  assert.equal(report({...run,samples:samples.map(s=>({...s,memory:{...s.memory,rss_peak:scale.gateway.memory_bytes}}))},verification).gates.memory_cap,false,
    'a peak between samples must fail even when sampled RSS has recovered');
  assert.equal(report({...run,samples:samples.map(s=>({...s,memory:{rss:s.memory.rss,heapUsed:s.memory.heapUsed}}))},verification).gates.memory_cap,false,
    'missing peak evidence cannot pass');
});

test('live tree measurement handles folding removing a name between enumeration and stat',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'soak-count-race-')),directory=join(root,'objects');t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(directory);const victim=join(directory,'retired');await fs.writeFile(victim,'old');await fs.writeFile(join(directory,'retained'),'ok');
  const lstat=fs.lstat;let removed=false;
  t.mock.method(fs,'lstat',async(...args:any[])=>{
    if(String(args[0])===victim&&!removed){removed=true;await fs.unlink(victim);}
    return Reflect.apply(lstat,fs,args);
  });
  const measured=await countTree(root);assert.equal(removed,true);assert.equal(measured.names,1);assert.equal(measured.bytes,2);
});

test('an aged real-producer seed is eligible; automatic detection does not impersonate a user read',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'soak-aged-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const sample=await generate({data:root,layout:'records',sessions:1,chunks:8,batch:5,singleEvery:3,receivedDaysAgo:3});
  const storage=new PosixStorage(join(root,'archive'),{layout:'records'}),archive=new RawArchive(storage,320000);
  try{const ref=sample.lanes[0]!.raw_ref;assert.equal(await storage.lastSessionRead(ref),0);
    assert.ok(await storage.modifiedAt('session-ends',ref.slice(3))<Date.now()-2*86400000);
    await until(async()=>{await archive.maintenance(1,Date.now());return !!await storage.readFinal(ref);});
  }finally{await archive.close();await storage.close();}
});
