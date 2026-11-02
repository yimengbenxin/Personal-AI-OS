/** Pure gate evaluation. Missing, stale, short-run or synthetic-remote evidence never passes the formal gate. */
export function percentile(values:number[],p:number){const sorted=[...values].sort((a,b)=>a-b);return sorted.length?sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*p)-1)]!:null;}
const mean=(rows:any[],key:string)=>rows.length?rows.reduce((sum,row)=>sum+row.memory[key],0)/rows.length:NaN;
export function report(run:any,verification:any){
  const samples=run.samples??[],first=samples.filter((s:any)=>s.elapsed_s>=3600&&s.elapsed_s<10800),last=samples.filter((s:any)=>s.elapsed_s>=21600&&s.elapsed_s<=28800);
  const baseline=percentile((run.latencies??[]).filter((l:any)=>l.baseline&&!l.maintenance).map((l:any)=>l.ms),0.95);
  const maintenance=percentile((run.latencies??[]).filter((l:any)=>l.maintenance).map((l:any)=>l.ms),0.95);
  const folded=samples.find((s:any)=>s.seed_folded===run.seed.lanes.length),foldRate=folded?run.seed.chunks/folded.elapsed_s:0;
  const ingestRate=run.ingest.chunks/run.elapsed_s;
  const gates={
    formal_duration:run.formal===true&&run.elapsed_s>=28800&&run.requested_s===28800,
    scale:run.seed.smoke===false&&run.seed.logical_names>=run.seed.scale.logical_names&&run.seed.chunks>=run.seed.scale.min_chunks&&
      run.seed.original_bytes>=run.seed.scale.original_bytes&&run.seed.lanes.every((l:any)=>l.chunks===6000&&l.contract==='interval_v2'),
    twin:run.twin_verified===true&&run.openlist===true&&run.cold_caps_verified===true&&run.cold_started_empty===true&&run.host_guard===true,
    clean_run:run.complete===true&&!run.error&&run.producer_errors?.length===0&&run.pause_seconds<=600,
    memory_trend:first.length>=100&&last.length>=100&&mean(last,'rss')<=1.1*mean(first,'rss')&&mean(last,'heapUsed')<=1.1*mean(first,'heapUsed'),
    memory_cap:samples.length>0&&Math.max(...samples.map((s:any)=>s.memory.rss_peak))<=run.seed.scale.gateway.memory_bytes*0.8&&run.oom_kills===0,
    busy_writes:run.writes?.busy_writes===0&&run.windows?.length>=6,
    latency:baseline!==null&&maintenance!==null&&maintenance<=Math.max(baseline*2,baseline+100),
    folding:!!folded&&foldRate>=2*ingestRate&&run.ingest.chunks>=0.95*run.target_chunks,
    unread:samples.length>0&&samples.every((s:any)=>s.early_folds===0)&&verification?.read_canary_unfolded===true,
    disk:samples.length>0&&samples.every((s:any)=>s.free_inodes>=500000&&s.names<=300000&&s.budget!=='red'&&s.hot_allocated_bytes<=2.2*run.seed.physical.allocated_bytes),
    reclaim:verification?.dead_seed_segments===0,
    exact_readback:verification?.sessions===run.seed.lanes.length&&verification?.chunks===run.seed.chunks&&verification?.metadata===run.seed.metadata.length,
    cold_only:verification?.cold_only===true,
    owner_delete:verification?.owner_delete===true,
    backup_restore:verification?.backup_restore===true,
    restart:verification?.restart_mid_fold===true,
    evidence_binding:verification?.seed_commit===run.seed.source_commit&&verification?.run_id===run.run_id&&run.source_commit===run.seed.source_commit
  };
  return {schema:'paios.l5-fold-gate.v1',verdict:Object.values(gates).every(Boolean)?'PASS':'NOT_PASSED',gates,
    measurements:{baseline_append_p95_ms:baseline,maintenance_append_p95_ms:maintenance,fold_chunks_per_second:foldRate,ingest_chunks_per_second:ingestRate,
      rss_first_two_hours:mean(first,'rss'),rss_last_two_hours:mean(last,'rss'),heap_first_two_hours:mean(first,'heapUsed'),heap_last_two_hours:mean(last,'heapUsed')},
    missing_or_failed:Object.entries(gates).filter(([,passed])=>!passed).map(([name])=>name)};
}
