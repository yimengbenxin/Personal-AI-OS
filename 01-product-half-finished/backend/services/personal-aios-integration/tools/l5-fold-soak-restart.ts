import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {PosixStorage} from '../src/memory/storage-entry.ts';
import {FOLD_UNREAD_MS} from '../src/memory/archive-entry.ts';
import {check} from '../src/contracts.ts';
import {generate} from './l5-production-sample.ts';
import {fixtureArchive,type FixtureOptions,pcm} from './l5-fold-proof-seed.ts';
import {PRODUCTION_RESERVE} from './l5-fold-soak-scale.ts';

/** Kill a real records writer after its final segment is durable and before publishFinal. Reopen with the normal
 * recovery authority; do not edit its database, invent an acknowledgement, or retry a missing source. */
export async function restartProbe(root:string,chunks:number,formal=false){
  const probe=join(root,'restart-probe');check(!await fs.access(probe).then(()=>true,()=>false),'SOAK_RESTART_PROBE_ALREADY_EXISTS');
  const generated=await generate({data:probe,layout:'records',sessions:1,chunks,batch:5,singleEvery:3,receivedDaysAgo:3,sessionOffset:1000001,
    ...(formal?{minFreeBytes:PRODUCTION_RESERVE.min_free_bytes,minFreeInodes:PRODUCTION_RESERVE.min_free_inodes}:{})});
  const lane=generated.lanes[0]!,file=fileURLToPath(import.meta.url);
  await new Promise<void>((resolve,reject)=>{
    const child=spawn(process.execPath,[file,'worker',probe,lane.raw_ref,String(chunks),formal?'formal':'smoke'],{stdio:['ignore','ignore','inherit','ipc']});
    let ready=false;const timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('SOAK_RESTART_BOUNDARY_TIMEOUT'));},1800000);
    child.on('message',message=>{if(message==='mid-fold'){ready=true;child.kill('SIGKILL');}});
    child.once('error',reject);child.once('exit',(_code,signal)=>{clearTimeout(timer);if(ready&&signal==='SIGKILL')resolve();else reject(Error('SOAK_RESTART_BOUNDARY_NOT_REACHED'));});
  });
  const storage=new PosixStorage(join(probe,'archive'),{layout:'records',...(formal?PRODUCTION_RESERVE:{})}),o=fixtureOptions(probe,chunks),archive=fixtureArchive(storage,o);
  try{await storage.recoverPending();await archive.recover();
    while(!await storage.readFinal(lane.raw_ref)||(await storage.pendingFinals()).length){
      await archive.maintenance(1,Date.now()+FOLD_UNREAD_MS+60000,{budget_ms:55000});
      check(!archive.maintenanceSnapshot().last_error,'SOAK_RESTART_FOLD_FAILED');}
    const head=(await archive.streams.head(lane.raw_ref))!;check(head.chunks.length===chunks,'SOAK_RESTART_CHUNK_COUNT');
    for(const chunk of head.chunks)check(Buffer.from(await archive.streams.verifiedPcm(chunk)).equals(pcm(lane.index,chunk.seq,3200,true)),'SOAK_RESTART_BYTES');
    return true;
  }finally{await archive.close();await storage.close();}
}
function fixtureOptions(root:string,chunks:number):FixtureOptions{return {sessions:1,chunks,longSessions:0,longChunks:chunks,chunkMs:100,data:root,out:root,
  at:new Date().toISOString(),noise:true,interval:true};}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]&&process.argv[2]==='worker'){
  const [, , , root,ref,count,mode]=process.argv,storage=new PosixStorage(join(root!,'archive'),{layout:'records',...(mode==='formal'?PRODUCTION_RESERVE:{})}),archive=fixtureArchive(storage,fixtureOptions(root!,Number(count)));
  await storage.recoverPending();storage.publishFinal=async()=>{process.send?.('mid-fold');setInterval(()=>{},1000);await new Promise(()=>{});throw Error('UNREACHABLE');};
  await archive.finalizeSession(ref!,'capture_stopped');throw Error('SOAK_RESTART_DID_NOT_STOP_MID_FOLD');
}
