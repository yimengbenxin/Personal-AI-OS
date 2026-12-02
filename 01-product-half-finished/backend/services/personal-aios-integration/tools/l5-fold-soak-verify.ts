import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {PosixStorage} from '../src/memory/storage-entry.ts';
import {RawArchive} from '../src/memory/archive-entry.ts';
import type {ColdConfig} from '../src/memory/cold-entry.ts';
import {check,sha256} from '../src/contracts.ts';
import {SEGMENT_DIRECTORY} from '../src/l5-layout.ts';
import {streamManifestRevision} from '../src/memory/stream-entry.ts';
import {pcm} from './l5-fold-proof-seed.ts';
import {countTree} from './l5-production-sample.ts';
import {PRODUCTION_RESERVE} from './l5-fold-soak-scale.ts';
import type {Seed} from './l5-fold-soak-seed.ts';
import {restartProbe} from './l5-fold-soak-restart.ts';

export async function verify(root:string,seed:Seed,cold:ColdConfig,run:any){
  check(run.seed.source_commit===seed.source_commit,'SOAK_VERIFY_CANDIDATE_CHANGED');
  check(execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()===seed.source_commit,'SOAK_VERIFY_CANDIDATE_CHANGED');
  const limits=seed.smoke?{}:PRODUCTION_RESERVE;
  const storage=new PosixStorage(join(root,'archive'),{layout:'records',cold,...limits}),archive=new RawArchive(storage,6000*3200,undefined,{max_chunk_bytes:3200,max_total_bytes:6000*3200,max_chunks:6000,max_revisions:6000,max_seq:6000});
  const result={schema:'paios.l5-fold-verify.v1',seed_commit:seed.source_commit,run_id:run.run_id,sessions:0,chunks:0,metadata:0,
    cold_only:false,owner_delete:false,backup_restore:false,restart_mid_fold:false,read_canary_unfolded:false,dead_seed_segments:-1};
  try{
    // Observe dead seed files before startup recovery can unlink orphans or dead sealed segments.
    const db=new DatabaseSync(join(storage.root,'session-records.sqlite'),{readOnly:true});
    try{const live=new Set(db.prepare('SELECT DISTINCT segment FROM l5_blobs WHERE segment IS NOT NULL').all().map(row=>Number(row.segment)));
      result.dead_seed_segments=0;for(const name of seed.segments){const id=Number(name.replace('.l5seg',''));
        if(!live.has(id)&&await fs.access(join(storage.root,SEGMENT_DIRECTORY,name)).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;}))result.dead_seed_segments++;}}
    finally{db.close();}
    await storage.recoverPending();
    for(const lane of seed.lanes){
      check(await storage.readFinal(lane.raw_ref),'SOAK_SEED_NOT_FULLY_FOLDED');
      const head=(await archive.streams.head(lane.raw_ref))!;check(head.chunks.length===lane.chunks,'SOAK_LOST_SOURCE_CHUNKS');
      const hash=createHash('sha256');for(const chunk of head.chunks){const bytes=await archive.streams.verifiedPcm(chunk);
        check(Buffer.from(bytes).equals(pcm(lane.index,chunk.seq,3200,true)),'SOAK_PCM_MISMATCH');hash.update(bytes);result.chunks++;}
      check(hash.digest('hex')===lane.audio_sha256,'SOAK_LANE_HASH_MISMATCH');result.sessions++;
    }
    for(const sample of seed.metadata){check(sha256(await storage.read(sample.namespace,sample.key))===sample.sha256,'SOAK_METADATA_CHANGED');result.metadata++;}
    result.read_canary_unfolded=!await storage.readFinal(seed.read_canary.raw_ref);
    const first=seed.lanes[0]!,head=(await archive.streams.head(first.raw_ref))!,chunk=head.chunks[0]!,final=(await storage.readFinal(first.raw_ref))!;
    const bytes=await storage.read('objects',final.object_hash);
    await storage.moveCold([{namespace:'objects',key:final.object_hash,bytes,format:'pcm_s16le:16000:1'}]);
    await storage.removeOriginals([{namespace:'objects',key:final.object_hash}],{erase:false});
    check(!await storage.readHot('objects',final.object_hash).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;}),'SOAK_COLD_PROBE_STILL_HOT');
    check(Buffer.from(await archive.streams.verifiedPcm(chunk)).equals(pcm(first.index,0,3200,true)),'SOAK_COLD_ONLY_BYTES');result.cold_only=true;
    await archive.delete(first.raw_ref,'rehearsal-owner');
    let deleted=false;try{await archive.readRecord(first.raw_ref,'rehearsal-owner',streamManifestRevision(head),{proof_only:true});}catch(error){deleted=(error as Error).message.includes('RAW_DELETED');}
    check(deleted,'SOAK_OWNER_DELETE_NOT_ENFORCED');result.owner_delete=true;
    const snapshot=await archive.snapshot(),restored=join(root,'restore-probe');
    await storage.reserve((await countTree(snapshot.root)).allocated_bytes);await fs.cp(snapshot.root,restored,{recursive:true,errorOnExist:true,force:false});
    const back=new PosixStorage(restored,{layout:'records',cold,...limits}),reader=new RawArchive(back,6000*3200,undefined,{max_chunk_bytes:3200,max_total_bytes:6000*3200,max_chunks:6000,max_revisions:6000,max_seq:6000});
    try{await back.recoverPending();await reader.restoreSnapshot(archive);
      const canary=(await reader.streams.head(seed.read_canary.raw_ref))!;
      check(Buffer.from(await reader.streams.verifiedPcm(canary.chunks[0]!)).equals(pcm(seed.read_canary.index,0,3200,true)),'SOAK_RESTORE_BYTES');
      let revoked=false;try{await reader.readRecord(first.raw_ref,'rehearsal-owner',streamManifestRevision(head),{proof_only:true});}catch(error){revoked=(error as Error).message.includes('RAW_DELETED');}
      check(revoked,'SOAK_RESTORE_LOST_DELETION');result.backup_restore=true;
    }finally{await reader.close();await back.close();}
    result.restart_mid_fold=await restartProbe(root,seed.smoke?32:6000,!seed.smoke);
    await fs.writeFile(join(root,'verification.json'),JSON.stringify(result,null,2)+'\n');return result;
  }finally{await archive.close();await storage.close();}
}
