import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {PosixStorage} from '../src/memory/storage-entry.ts';
import {RawArchive} from '../src/memory/archive-entry.ts';
import {createPersonalAIOSAssembly} from '../src/assembly.ts';
import {MediaProcessor} from '../src/media/processing.ts';
import {MediaService} from '../src/media/service.ts';
import {AmbientJournal} from '../src/ambient/journal.ts';
import {sourceClient} from '../tests/native-source-fixture.ts';
import {digest,sha256,EVENT_SCHEMA} from '../src/contracts.ts';
import type {ColdConfig} from '../src/memory/cold-entry.ts';
import {fixtureChunk,pcm,trusted} from './l5-fold-proof-seed.ts';
import {PRODUCTION_RESERVE} from './l5-fold-soak-scale.ts';

/** Same assembly/minute clock as production; only VAD and the native brain are synthetic local fixtures. */
export async function openOwner(root:string,cold:ColdConfig,busy:()=>boolean){
  const maxChunks=6000,chunkBytes=3200,clock={at:new Date().toISOString()};
  const storage=new PosixStorage(join(root,'archive'),{layout:'records',cold,...PRODUCTION_RESERVE});
  const archive=new RawArchive(storage,maxChunks*chunkBytes,()=>clock.at,
    {max_chunk_bytes:chunkBytes,max_total_bytes:maxChunks*chunkBytes,max_chunks:maxChunks,max_revisions:maxChunks,max_seq:maxChunks});
  const detector={open:async(signal:AbortSignal)=>{signal.throwIfAborted();const hash=createHash('sha256');let samples=0;
    return {model:{id:'soak-noop',version:'fixture',device:'cpu' as const,native_metadata:{onnx_sha256:digest('soak-noop')}},
      write:async(bytes:Uint8Array)=>{hash.update(bytes);samples+=bytes.length/2;return [{processed_samples:samples,input_sha256:hash.copy().digest('hex')}];},
      finish:async()=>({processed_samples:samples,uninferred_samples:0,input_sha256:hash.copy().digest('hex')}),close:async()=>{}};}};
  const media=new MediaService({storage,archive,streamArchive:archive.streams,capabilities:async()=>[],
    processor:new MediaProcessor(storage,new Map(),{policy_version:'l5-soak',max_inflight:1,max_input_bytes:chunkBytes,timeout_ms:1000,allow_external:false,allow_replay:false,allow_partial:true}),
    align:{max_chunks:maxChunks,max_visual_refs:1,max_frame_gap_ms:100,max_uncertainty_ms:2},max_segments:1,max_window_ms:100,fixtureOnly:true,clockEvidence:'synthetic',
    continuous:{detector,budget:{max_streams:2,max_pending_chunks:128,max_pending_candidates:4,max_chunk_bytes:chunkBytes,block_samples:160000,overlap_samples:8000},
      onError:error=>{throw new Error('SOAK_MEDIA_FAILED',{cause:error});}}});
  const journal=AmbientJournal.open(join(root,'ambient-journal')),token=sha256('l5-soak-device');
  const assembly=createPersonalAIOSAssembly({storage,archive,media,ambient_journal:journal,realtime_busy:busy,
    session_folding:true,archive_tiering:{hot_days:1,max_upload_kbps:2000},
    native:sourceClient({create:async()=>{throw Error('SOAK_NO_BRAIN_EXPECTED');},status:async()=>{throw Error('SOAK_NO_BRAIN_EXPECTED');},cancel:async()=>{throw Error('SOAK_NO_BRAIN_EXPECTED');}}),
    skill:'L5 synthetic soak',max_event_bytes:chunkBytes,max_read_bytes:maxChunks*chunkBytes,
    admission:{max_pending_events:128,max_pending_bytes:128*chunkBytes,max_event_age_ms:60000,poll_interval_ms:1000,native_idempotency_retention_ms:86400000,policy_version:'l5-soak'},
    devices:[{principal_id:trusted.principal_id,device_id:trusted.device_id,device_type:trusted.device_type,consent_ref:trusted.consent_ref,channel:trusted.channel,
      route_version:'fixture',output_modes:['text'],token_sha256:sha256(token)}],
    audio_route:async(_source,event)=>({consumer:'media',source_scope:'l5-fold-proof',capture_span:event.raw_ref,purpose_evidence_ref:'synthetic-fixture',input_contract:'interval_v2'}),
    continuous_context:async(_source,event,chunk)=>({session:'l5-fold-proof',clock_maps:[{modality:'audio',track_id:chunk.track_id,stream_epoch:chunk.stream_epoch,
      source_timebase_id:chunk.source_range.timebase_id,target_timebase_id:'utc_epoch_ms',offset_ms:Date.parse(event.captured_at),drift_ppm:0,uncertainty_ms:1,basis_ref:'synthetic-clock'}]}),
    http:{internal_token:sha256('l5-soak-internal'),max_request_bytes:1024*1024,request_timeout_ms:1000}});
  const device=await assembly.runtime.authenticate(token);let closing:Promise<void>|undefined;
  async function append(index:number,seq:number,count:number,at:string){
    clock.at=at;const epoch=`sample-epoch-${index}`;
    const inputs=Array.from({length:count},(_,n)=>({raw:{schema_version:EVENT_SCHEMA,event_id:`l5-production-sample-${index}`,device_id:trusted.device_id,
      device_type:trusted.device_type,captured_at:at,source:{channel:trusted.channel},media_type:'audio' as const,mime:'audio/pcm',
      representation:'received_decoded_sample' as const,payload:pcm(index,seq+n,chunkBytes,true)},device,chunk:fixtureChunk(seq+n,epoch,100)}));
    const saved=await assembly.runtime.appendMediaBatch(inputs,{max_chunks:64,max_bytes:64*chunkBytes});await assembly.runtime.continuousMedia().drain();return saved.at(-1)!;
  }
  async function end(ref:string,index:number){await assembly.runtime.continuousMedia().finish(digest([ref,'mic',`sample-epoch-${index}`]));
    await assembly.runtime.continuousMedia().drain();await archive.endSession(ref,'capture_stopped');}
  await storage.recoverPending();
  await storage.prepareCapture();
  await storage.monitorBudget();
  return {storage,archive,assembly,append,end,maxChunks,chunkBytes,
    close:()=>closing??=(async()=>{await assembly.close();journal.close();await storage.close();})()};
}
export type Owner=Awaited<ReturnType<typeof openOwner>>;
