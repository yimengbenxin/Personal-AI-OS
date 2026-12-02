import {createCipheriv,createHash} from 'node:crypto';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {RawArchive} from '../src/memory/archive-entry.ts';
import {PosixStorage} from '../src/memory/storage-entry.ts';
import {MediaProcessor} from '../src/media/processing.ts';
import {MediaService} from '../src/media/service.ts';
import {AmbientJournal} from '../src/ambient/journal.ts';
import {OutputAuthority} from '../src/output.ts';
import {VoiceprintPaymentVerifier} from '../src/voiceprint/payment-verify.ts';
import {EVENT_SCHEMA,digest,sha256,type ArchivedEvent,type RawEvent,type TrustedContext} from '../src/contracts.ts';
import type {TrackChunk} from '../src/memory/stream-entry.ts';
import type {VadStreamFactory} from '../src/media/silero-stream.ts';
import {PersonalAIOSRuntime,RunAdmission,type NativeClient,type NativeRun} from '../tests/native-source-fixture.ts';

export interface FixtureOptions {sessions:number;chunks:number;longSessions:number;longChunks:number;chunkMs:number;data:string;out:string;at:string;noise:boolean;
  /** Production consumption contract (deploy/cloud/cloud.json input_contract): batched interval_v2 facts with per-frame aliases. */
  interval?:boolean}
export interface SessionProof {event:ArchivedEvent;chunks:number;bytes:number;audio_sha256:string;epoch:string;
  ranges:{seq:number;chunk:TrackChunk;sha256:string}[];consumer_integrity:{records:number;sha256:string};producer_integrity:{records:number;sha256:string};
  counts:Record<string,number>;ownership_era:'current_indexed'|'legacy_pre_index'}
export const trusted:TrustedContext={principal_id:'rehearsal-owner',device_id:'rehearsal-glasses',device_type:'glasses',consent_ref:'rehearsal-consent',channel:'l5-fold-proof',submission:'observation'};
export function archiveBudget(o:FixtureOptions){const n=Math.max(o.longChunks,o.chunks);return {max_chunk_bytes:o.chunkMs*32,max_total_bytes:n*o.chunkMs*32,
  max_chunks:n,max_revisions:n,max_seq:n};}
export function fixtureArchive(storage:PosixStorage,o:FixtureOptions){return new RawArchive(storage,archiveBudget(o).max_total_bytes,()=>o.at,archiveBudget(o));}
export function fixtureChunk(seq:number,epoch:string,chunkMs:number):TrackChunk{return {track_id:'mic',stream_epoch:epoch,seq,modality:'audio',format:'pcm_s16le:16000:1',
  source_range:{kind:'interval',timebase_id:'rehearsal-samples',stream_epoch:epoch,start_ms:seq*chunkMs,end_ms:(seq+1)*chunkMs}};}

const noopVad:VadStreamFactory={open:async signal=>{
  signal.throwIfAborted();const hash=createHash('sha256');let samples=0,closed=false;
  const model={id:'fold-proof-noop-vad',version:'fixture-1',device:'cpu',native_metadata:{onnx_sha256:digest('fold-proof-noop-vad')}};
  return {model,write:async bytes=>{if(closed)throw new Error('FIXTURE_VAD_CLOSED');hash.update(bytes);samples+=bytes.length/2;
    return [{processed_samples:samples,input_sha256:hash.copy().digest('hex')}];},finish:async()=>({processed_samples:samples,uninferred_samples:0,input_sha256:hash.copy().digest('hex')}),
    close:async()=>{closed=true;}};
}};

export async function productWriter(storage:PosixStorage,archive:RawArchive,o:FixtureOptions){
  const budget=archiveBudget(o),journal=AmbientJournal.open(join(o.data,'ambient-journal'));
  const processor=new MediaProcessor(storage,new Map(),{policy_version:'l5-fold-proof',max_inflight:1,max_input_bytes:budget.max_chunk_bytes,
    timeout_ms:1000,allow_external:false,allow_replay:false,allow_partial:true});
  const media=new MediaService({storage,archive,streamArchive:archive.streams,processor,capabilities:async()=>[],
    align:{max_chunks:budget.max_chunks,max_visual_refs:1,max_frame_gap_ms:100,max_uncertainty_ms:2},max_segments:1,max_window_ms:o.chunkMs,
    fixtureOnly:true,clockEvidence:'synthetic',continuous:{detector:noopVad,budget:{max_streams:2,max_pending_chunks:64,max_pending_candidates:4,
      max_chunk_bytes:budget.max_chunk_bytes,block_samples:160000,overlap_samples:8000},onError:(error,ref)=>{throw new Error(`FIXTURE_MEDIA_FAILED ${ref??''}`,{cause:error});}}});
  const native:NativeClient={create:async()=>{throw new Error('FOLD_PROOF_NO_NATIVE_RUN_EXPECTED');},status:async(_id:string)=>{throw new Error('FOLD_PROOF_NO_NATIVE_RUN_EXPECTED');},
    cancel:async(_id:string)=>{throw new Error('FOLD_PROOF_NO_NATIVE_RUN_EXPECTED');}};
  const admission=new RunAdmission(storage,native,{max_pending_events:4,max_pending_bytes:budget.max_chunk_bytes,max_event_age_ms:60000,
    poll_interval_ms:1000,native_idempotency_retention_ms:86400000,policy_version:'l5-fold-proof'});
  const token=['l5','fold','proof','device','token'].join('-');
  const runtime=new PersonalAIOSRuntime({storage,archive,admission,native,output:new OutputAuthority(storage),media,ambient_journal:journal,
    skill:'l5-fold-proof',max_read_bytes:budget.max_chunk_bytes,devices:[{principal_id:trusted.principal_id,device_id:trusted.device_id,
      device_type:trusted.device_type,consent_ref:trusted.consent_ref,channel:trusted.channel,route_version:'fixture',output_modes:['text'],token_sha256:sha256(token)}],
    audio_route:async(_source,event)=>({consumer:'media',source_scope:'l5-fold-proof',capture_span:event.raw_ref,purpose_evidence_ref:'synthetic-fixture',
      ...(o.interval?{input_contract:'interval_v2' as const}:{})}),
    continuous_context:async(_source,_event,chunk)=>({session:'l5-fold-proof',clock_maps:[{modality:'audio',track_id:chunk.track_id,stream_epoch:chunk.stream_epoch,
      source_timebase_id:chunk.source_range.timebase_id,target_timebase_id:'utc_epoch_ms',offset_ms:Date.parse(o.at),drift_ppm:0,
      uncertainty_ms:1,basis_ref:'l5-fold-proof-clock'}]})});
  return {runtime,journal,device:await runtime.authenticate(token),close:async()=>{await runtime.close();journal.close();}};
}

async function integrity(storage:PosixStorage,refs:{namespace:string;key:string}[],prefixes:string[]){
  const selected=refs.filter(r=>prefixes.some(prefix=>r.namespace.startsWith(prefix))).sort((a,b)=>a.namespace.localeCompare(b.namespace)||a.key.localeCompare(b.key));
  const hash=createHash('sha256');for(const ref of selected){hash.update(ref.namespace+'\0'+ref.key+'\0');hash.update(await storage.read(ref.namespace,ref.key));}
  return {records:selected.length,sha256:hash.digest('hex')};
}
export function pcm(session:number,seq:number,bytes:number,noise:boolean){const value=Buffer.alloc(bytes);
  if(noise){const key=createHash('sha256').update('l5-fold-proof-aes-ctr-v1').digest(),iv=Buffer.alloc(16);
    iv.writeUInt32BE(session,0);iv.writeUInt32BE(seq,4);const cipher=createCipheriv('aes-256-ctr',key,iv);return Buffer.concat([cipher.update(value),cipher.final()]);}
  value.writeUInt32LE(session,0);value.writeUInt32LE(seq,4);return value;}

export async function seed(o:FixtureOptions,progress:(value:unknown)=>Promise<void>):Promise<SessionProof[]>{
  const storage=new PosixStorage(join(o.data,'archive')),archive=fixtureArchive(storage,o),writer=await productWriter(storage,archive,o),sessions:SessionProof[]=[];
  archive.setSessionFolding(false);let legacySessions=0;
  try{for(let s=0;s<o.sessions;s++){
    const count=s<o.longSessions?o.longChunks:o.chunks,epoch=`rehearsal-epoch-${s}`,hash=createHash('sha256');let event:ArchivedEvent|undefined;
    const selected=new Set([0,Math.floor(count/2),count-1]),ranges:SessionProof['ranges']=[];
    for(let seq=0;seq<count;seq++){
      const payload=pcm(s,seq,o.chunkMs*32,o.noise);hash.update(payload);const chunk=fixtureChunk(seq,epoch,o.chunkMs);
      const raw:RawEvent={schema_version:EVENT_SCHEMA,event_id:`l5-fold-session-${s}`,device_id:trusted.device_id,device_type:trusted.device_type,
        captured_at:o.at,source:{channel:trusted.channel},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',payload};
      const appended=await writer.runtime.appendMedia(raw,writer.device,chunk);event=appended.event;
      if(selected.has(seq))ranges.push({seq,chunk,sha256:sha256(payload)});
      await writer.runtime.continuousMedia().drain();
      if(seq%1000===999)await progress({phase:'seed',session:s,chunks:seq+1});
    }
    await writer.runtime.continuousMedia().finish(digest([event!.raw_ref,'mic',epoch]));await writer.runtime.continuousMedia().drain();
    await archive.endSession(event!.raw_ref,'capture_stopped');
    const refs=await storage.sessionRecords(event!.raw_ref),counts=Object.fromEntries([...new Set(refs.map(r=>r.namespace))].map(ns=>[ns,refs.filter(r=>r.namespace===ns).length]));
    for(const ns of ['media-source-progress','media-postarchive-admissions','audio-consumer-attempts','audio-consumer-accepted','audio-consumer-results'])
      if(counts[ns]!==count)throw new Error(`PRODUCT_WRITER_COUNT_${ns}_${counts[ns]??0}_EXPECTED_${count}`);
    const ownership_era:SessionProof['ownership_era']=s%2===1?'legacy_pre_index':'current_indexed';
    const proof:SessionProof={event:event!,chunks:count,bytes:count*o.chunkMs*32,audio_sha256:hash.digest('hex'),epoch,ranges,counts,ownership_era,
      consumer_integrity:await integrity(storage,refs,['audio-consumer-']),
      producer_integrity:await integrity(storage,refs,['media-source-progress','media-postarchive-admissions'])};
    if(ownership_era==='legacy_pre_index'){
      if(await storage.readFinal(event!.raw_ref))throw new Error(`LEGACY_FIXTURE_FINAL_ALREADY_EXISTS_${event!.raw_ref}`);
      if(await storage.sessionRecordCount(event!.raw_ref)!==refs.length)throw new Error(`LEGACY_FIXTURE_LEDGER_COUNT_MISMATCH_${event!.raw_ref}`);
      const witnesses=['stream-revisions','objects','audio-consumer-results','media-source-progress','media-postarchive-admissions']
        .flatMap(namespace=>{const ref=refs.find(item=>item.namespace===namespace);return ref?[ref]:[]});
      witnesses.push({namespace:'session-ends',key:event!.raw_ref.slice(3)});
      const bytesBefore=await Promise.all(witnesses.map(ref=>storage.readHot(ref.namespace,ref.key)));
      await storage.removeSessions([event!.raw_ref]);
      if(await storage.sessionRecordCount(event!.raw_ref)!==0|| (await storage.sessionRecords(event!.raw_ref)).length!==0)
        throw new Error(`LEGACY_FIXTURE_LEDGER_NOT_REMOVED_${event!.raw_ref}`);
      if(await storage.readFinal(event!.raw_ref))throw new Error(`LEGACY_FIXTURE_FINAL_CREATED_${event!.raw_ref}`);
      for(let i=0;i<witnesses.length;i++)if(!Buffer.from(await storage.readHot(witnesses[i]!.namespace,witnesses[i]!.key)).equals(Buffer.from(bytesBefore[i]!)))
        throw new Error(`LEGACY_FIXTURE_ORIGINAL_CHANGED_${witnesses[i]!.namespace}:${witnesses[i]!.key}`);
      legacySessions++;
    }
    sessions.push(proof);await progress({phase:'session_seeded',session:s,chunks:count,bytes:proof.bytes,
      writer_records_before_legacy_clear:refs.length,counts,
      ownership_era,legacy_sessions:legacySessions});
  }
  return sessions;}finally{await writer.close();await archive.close();await storage.close();}
}

async function foldedIntegrity(storage:PosixStorage,rawRef:string,records:{namespace:string;key:string;bytes:string}[],prefixes:string[]){
  const selected=new Map<string,{namespace:string;key:string;bytes:Uint8Array}>();
  const add=(namespace:string,key:string,bytes:Uint8Array)=>{if(!prefixes.some(prefix=>namespace.startsWith(prefix)))return;
    const identity=`${namespace}:${key}`,prior=selected.get(identity);if(prior&&!Buffer.from(prior.bytes).equals(Buffer.from(bytes)))throw new Error(`FOLDED_RECORD_CONFLICT_${identity}`);
    selected.set(identity,{namespace,key,bytes});};
  for(const record of records)add(record.namespace,record.key,Buffer.from(record.bytes,'base64'));
  for(const ref of await storage.sessionRecords(rawRef,true))if(prefixes.some(prefix=>ref.namespace.startsWith(prefix)))
    add(ref.namespace,ref.key,await storage.read(ref.namespace,ref.key));
  const ordered=[...selected.values()].sort((a,b)=>a.namespace.localeCompare(b.namespace)||a.key.localeCompare(b.key)),hash=createHash('sha256');
  for(const ref of ordered){hash.update(ref.namespace+'\0'+ref.key+'\0');hash.update(ref.bytes);}
  return {records:ordered.length,sha256:hash.digest('hex')};
}
export async function verify(storage:PosixStorage,archive:RawArchive,sessions:SessionProof[]){
  const proofs=[],paymentReader=new VoiceprintPaymentVerifier({archive,registry:{} as never,detector:noopVad,
    engine:async()=>{throw new Error('FOLD_PROOF_IDENTITY_PROVIDER_MUST_NOT_RUN');},carrier_ms:1000,max_read_bytes:archive.streams.budget.max_chunk_bytes,
    clock_map:async(_principal,_u,record)=>({modality:'audio',track_id:'mic',stream_epoch:record.manifest.chunks[0]!.stream_epoch,
      source_timebase_id:'rehearsal-samples',target_timebase_id:'utc_epoch_ms',offset_ms:Date.parse(record.event.captured_at),drift_ppm:0,
      uncertainty_ms:1,basis_ref:'l5-fold-proof-clock'})});
  for(const session of sessions){const final=await storage.readFinal(session.event.raw_ref);if(!final)throw new Error('MISSING_FOLDED_SESSION');
    const head=await archive.streams.head(session.event.raw_ref);if(!head)throw new Error('MISSING_SESSION');
    const hash=createHash('sha256');let bytes=0;for(const chunk of head.chunks){const data=await archive.streams.verifiedPcm(chunk);hash.update(data);bytes+=data.length;}
    const audio=hash.digest('hex'),consumer=await foldedIntegrity(storage,session.event.raw_ref,final.records,['audio-consumer-']),
      producer=await foldedIntegrity(storage,session.event.raw_ref,final.records,['media-source-progress','media-postarchive-admissions']);
    if(audio!==session.audio_sha256||bytes!==session.bytes)throw new Error('SESSION_AUDIO_CHANGED');
    if(JSON.stringify(consumer)!==JSON.stringify(session.consumer_integrity))throw new Error('CONSUMER_RECORD_SET_CHANGED');
    if(JSON.stringify(producer)!==JSON.stringify(session.producer_integrity))throw new Error('SOURCE_OR_ADMISSION_RECORD_SET_CHANGED');
    const payment=[];for(const sample of session.ranges){const range=sample.chunk.source_range;
      if(range.kind!=='interval')throw new Error('FIXTURE_PAYMENT_RANGE_MUST_BE_INTERVAL');
      const start=Date.parse(session.event.captured_at)+range.start_ms;
      const pcm=await paymentReader.readPcm(trusted.principal_id,{device_id:trusted.device_id,device_type:trusted.device_type,
        raw_ref:session.event.raw_ref,archive_revision:session.event.archive_revision,start_ms:start,end_ms:start+range.end_ms-range.start_ms},new AbortController().signal);
      if(sha256(pcm)!==sample.sha256)throw new Error(`PAYMENT_RANGE_CHANGED_${sample.seq}`);payment.push({seq:sample.seq,bytes:pcm.length,sha256:sha256(pcm)});}
    proofs.push({raw_ref:session.event.raw_ref,audio_sha256_before:session.audio_sha256,audio_sha256_after:audio,bytes,consumer_records:consumer.records,
      consumer_sha256:consumer.sha256,producer_records:producer.records,producer_sha256:producer.sha256,payment_ranges:payment,
      final_prefix_bytes:final.bytes,retained_objects:final.retained_objects?.length??0});
  }
  return proofs;
}

export async function inventory(root:string):Promise<{files:number;namespaces:Record<string,number>} >{
  const namespaces:Record<string,number>={};let files=0;
  async function visit(path:string,namespace:string){let dir:Awaited<ReturnType<typeof fs.opendir>>;try{dir=await fs.opendir(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    for await(const entry of dir){const file=join(path,entry.name);if(entry.isDirectory())await visit(file,namespace||entry.name);
      else if(entry.isFile()){files++;const key=namespace||'root';namespaces[key]=(namespaces[key]??0)+1;}}}
  await visit(root,'');return {files,namespaces};
}
