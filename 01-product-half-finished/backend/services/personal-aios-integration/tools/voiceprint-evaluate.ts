// Local, held-out evaluation. Default writes only ephemeral registries; no production registry is loaded.
import {readFile,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve,relative} from 'node:path';
import {createRequire} from 'node:module';
import {check,digest,isIdentifier,ContractError} from '../src/contracts.ts';
import {PosixStorage} from '../src/memory/storage-entry.ts';
import {VoiceprintRegistry,type SpeakerModel,type OwnerChannel} from '../src/voiceprint/registry.ts';
import {embedSpeech,speechQuality,type SpeechEngine,type VoiceprintChannel} from '../src/voiceprint/contracts.ts';
import {LocalSpeechEngine,parseLocalSpeechConfig} from '../src/voiceprint/engine.ts';
import type {VoiceprintScoring} from '../src/voiceprint/registry.ts';
export interface EvaluationSample {
  id:string;channel:VoiceprintChannel;role:'enroll'|'probe'|'cohort';label:'owner'|'tv'|'other';
  speech_ms:number;quality?:number;wav?:string;embedding?:number[];
}
export interface EvaluationManifest {
  schema:'voiceprint-evaluation/v1';evidence:'human_recorded'|'tts'|'synthetic';speaker_model?:SpeakerModel;
  samples:EvaluationSample[];
  normalized_thresholds?:{verified:number;uncertain:number};normalized_calibration?:VoiceprintScoring['calibration'];
}
type EmbeddingEngine=Pick<SpeechEngine,'embed'>;
type Prepared={sample:EvaluationSample;baseline:Float32Array;multiwindow:Float32Array;canonical:Float32Array;quality:number};
const channels:readonly VoiceprintChannel[]=['file','phone_app','call','video','ambient','glasses','journal','mac'];
const enrollmentChannels:readonly VoiceprintChannel[]=['file','phone_app','glasses','mac'];
const strategies=['baseline','multiwindow','quality_weighting','as_norm','channel_calibration'] as const;
const rate=(numerator:number,denominator:number)=>denominator?numerator/denominator:null;
/** Counts use verified owner admission; uncertainty is separately reported for every labeled group. */
export function channelMetrics(rows:{channel:VoiceprintChannel;label:EvaluationSample['label'];verdict:string}[]){
  return Object.fromEntries([...new Set(rows.map(r=>r.channel))].sort().map(channel=>{
    const channelRows=rows.filter(r=>r.channel===channel),groups=Object.fromEntries(['owner','tv','other'].map(label=>{
      const samples=channelRows.filter(r=>r.label===label),accepted=samples.filter(r=>r.verdict==='verified').length;
      return [label,{n:samples.length,verified:accepted,uncertain:samples.filter(r=>r.verdict==='uncertain').length,
        [label==='owner'?'recall':'false_accept_rate']:rate(accepted,samples.length)}];}));
    return [channel,{...groups,uncertain_rate:rate(channelRows.filter(r=>r.verdict==='uncertain').length,channelRows.length)}];}));
}
// Frozen pre-change inference comparator; production consumers must use embedSpeech instead.
async function legacyEmbedding(engine:EmbeddingEngine,pcm:Float32Array){
  const windows=Math.ceil(pcm.length/160000);if(windows<=1)return engine.embed(pcm);
  const size=Math.ceil(pcm.length/windows);let sum:Float32Array|undefined;
  for(let at=0;at<pcm.length;at+=size){const part=pcm.subarray(at,at+size),e=await engine.embed(part);
    const norm=Math.sqrt(e.reduce((n,v)=>n+v*v,0));sum??=new Float32Array(e.length);
    for(let i=0;i<e.length;i++)sum[i]!+=e[i]!*part.length/pcm.length/norm;}
  return sum!;
}
export async function evaluateVoiceprints(manifest:EvaluationManifest,ports:{base:string;engine?:EmbeddingEngine;model?:SpeakerModel}){
  check(manifest.schema==='voiceprint-evaluation/v1'&&['human_recorded','tts','synthetic'].includes(manifest.evidence)&&
    Array.isArray(manifest.samples)&&manifest.samples.length>0,'EVALUATION_MANIFEST_INVALID');
  const ids=new Set<string>(),audioPaths=new Set<string>();
  for(const s of manifest.samples){check(typeof s.id==='string'&&s.id.length>0&&!ids.has(s.id)&&channels.includes(s.channel)&&
    ['enroll','probe','cohort'].includes(s.role)&&['owner','tv','other'].includes(s.label)&&Number.isFinite(s.speech_ms)&&s.speech_ms>0&&
    (s.quality===undefined||Number.isFinite(s.quality)&&s.quality>0&&s.quality<=1)&&
    (s.role!=='enroll'||s.label==='owner'&&enrollmentChannels.includes(s.channel))&&(s.role!=='cohort'||s.label!=='owner')&&Boolean(s.wav)!==Boolean(s.embedding),
    'EVALUATION_SAMPLE_INVALID');ids.add(s.id);
    if(s.wav){const path=resolve(ports.base,s.wav);check(!audioPaths.has(path),'EVALUATION_AUDIO_SPLIT_OVERLAP');audioPaths.add(path);}}
  check(manifest.samples.some(s=>s.role==='enroll')&&manifest.samples.some(s=>s.role==='probe'),'EVALUATION_SPLIT_REQUIRED');
  const model=ports.model??manifest.speaker_model;check(model,'EVALUATION_MODEL_REQUIRED');
  const prepared:Prepared[]=[];
  for(const sample of manifest.samples){
    if(sample.embedding){check(manifest.evidence==='synthetic'&&sample.embedding.length===model.dim&&sample.embedding.every(Number.isFinite),
      'EVALUATION_SYNTHETIC_ONLY');const e=Float32Array.from(sample.embedding);prepared.push({sample,baseline:e,multiwindow:e,canonical:e,quality:sample.quality??1});continue;}
    check(ports.engine,'EVALUATION_ENGINE_REQUIRED');
    const sherpa=createRequire(import.meta.url)('sherpa-onnx-node') as {readWave(p:string):{sampleRate:number;samples:Float32Array}};
    const wave=sherpa.readWave(resolve(ports.base,sample.wav!));
    // Manifests provide VAD-trimmed, mono 16 kHz utterances; no guessed speech duration or resampling.
    check(wave.sampleRate===16000&&wave.samples.length>=sample.speech_ms*16,'EVALUATION_AUDIO_INVALID');
    const pcm=wave.samples,baseline=sample.channel==='call'?await ports.engine.embed(pcm.subarray(Math.max(0,pcm.length-19200))):await legacyEmbedding(ports.engine,pcm);
    const multiwindow=await embedSpeech(ports.engine,pcm,undefined,{quality_weighting:false});
    const canonical=await embedSpeech(ports.engine,pcm);prepared.push({sample,baseline,multiwindow,canonical,quality:sample.quality??speechQuality(pcm)});
  }
  const root=await mkdtemp(join(tmpdir(),'voiceprint-evaluate-')),results:Record<string,unknown>={};
  try{for(const strategy of strategies){
    const cohort=prepared.filter(p=>p.sample.role==='cohort').map(p=>p.canonical),normalized=strategy==='as_norm'||strategy==='channel_calibration';
    if(normalized&&(!manifest.normalized_thresholds||cohort.length<2)){
      results[strategy]={status:'not_run',reason:'independent cohort and frozen normalized thresholds required'};continue;}
    if(strategy==='channel_calibration'&&!manifest.normalized_calibration){
      results[strategy]={status:'not_run',reason:'frozen per-channel normalized calibration required'};continue;}
    const calibration=normalized?Object.fromEntries(channels.map(c=>[c,manifest.normalized_thresholds!])):undefined;
    const scoring:VoiceprintScoring=normalized?{cohort,calibration:{...calibration,...(strategy==='channel_calibration'?manifest.normalized_calibration:{})}}:{};
    const registry=new VoiceprintRegistry(new PosixStorage(join(root,strategy)),model,{call_learning:false,scoring});
    const pick=(p:Prepared)=>strategy==='baseline'?p.baseline:strategy==='multiwindow'?p.multiwindow:p.canonical;
    try{
      for(const channel of [...new Set(prepared.filter(p=>p.sample.role==='enroll').map(p=>p.sample.channel))]){
        const samples=prepared.filter(p=>p.sample.role==='enroll'&&p.sample.channel===channel).map(p=>({embedding:p.canonical,speech_ms:p.sample.speech_ms,
          ...(['quality_weighting','as_norm','channel_calibration'].includes(strategy)?{quality:p.quality}:{})}));
        await registry.enrollOwner({speaker_model:model,channel:channel as OwnerChannel,mode:'replace',samples,at:'2026-10-17T00:00:00.000Z'});
      }
      const rows=[];
      for(const p of prepared.filter(p=>p.sample.role==='probe')){
        const identity=await registry.identify(pick(p),{mode:'verify',channel:p.sample.channel,speech_ms:p.sample.speech_ms,observed_at:'2026-10-17T00:00:00.000Z'});
        rows.push({id:p.sample.id,channel:p.sample.channel,label:p.sample.label,verdict:identity.kind==='owner'?identity.band:identity.kind});
      }
      results[strategy]={status:'completed',channels:channelMetrics(rows),probes:rows};
    }finally{await registry.close();}
  }}finally{await rm(root,{recursive:true,force:true});}
  return {schema:'voiceprint-evaluation-result/v1',at:new Date().toISOString(),evidence:manifest.evidence,
    performance_claim:manifest.evidence==='human_recorded'?'held_out_fixture_only':'none_contract_or_synthesized_audio_only',
    speaker_model:model,enrollment:'fixed_canonical_embeddings_quality_weights_from_quality_weighting_ablation',baseline:'call_tail_1200ms_other_channels_legacy_10s_windows',sample_counts:{enroll:prepared.filter(p=>p.sample.role==='enroll').length,probe:prepared.filter(p=>p.sample.role==='probe').length,
      cohort:prepared.filter(p=>p.sample.role==='cohort').length},results};
}
type CallSample={file:string;device_id:string;channel:VoiceprintChannel;role:'enroll'|'confirmed'|'probe';label:'owner'|'video'|'guest';call_id?:string;observed_at:string};
/** The input directory contains VAD-trimmed WAVs and labels.json; the result contains aggregate counts only. */
export async function evaluateCallDirectory(directory:string,ports:{engine:EmbeddingEngine;model:SpeakerModel}){
  const base=resolve(directory),manifest=JSON.parse(await readFile(join(base,'labels.json'),'utf8')) as {samples:CallSample[]};
  check(Array.isArray(manifest.samples)&&manifest.samples.length>0,'EVALUATION_MANIFEST_INVALID');
  const paths=new Set<string>(),prepared:{sample:CallSample;embedding:Float32Array;speech_ms:number;quality:number}[]=[];
  const sherpa=createRequire(import.meta.url)('sherpa-onnx-node/addon.js') as {readWaveFromBinary(p:Uint8Array):{sampleRate:number;samples:Float32Array}};
  for(const sample of manifest.samples){
    check(typeof sample.file==='string'&&isIdentifier(sample.device_id)&&channels.includes(sample.channel)&&
      ['enroll','confirmed','probe'].includes(sample.role)&&['owner','video','guest'].includes(sample.label)&&
      (sample.role==='probe'||sample.label==='owner')&&(sample.role!=='enroll'||enrollmentChannels.includes(sample.channel))&&
      (sample.role!=='confirmed'||isIdentifier(sample.call_id))&&typeof sample.observed_at==='string'&&Number.isFinite(Date.parse(sample.observed_at)),
      'EVALUATION_SAMPLE_INVALID');
    const path=resolve(base,sample.file),rel=relative(base,path);
    check(rel&&!rel.startsWith('..')&&!paths.has(path),'EVALUATION_AUDIO_SPLIT_OVERLAP');paths.add(path);
    const wave=sherpa.readWaveFromBinary(await readFile(path));check(wave.sampleRate===16000&&wave.samples.length>0,'EVALUATION_AUDIO_INVALID');
    prepared.push({sample,embedding:await embedSpeech(ports.engine,wave.samples),speech_ms:wave.samples.length/16,quality:speechQuality(wave.samples)});
  }
  check(prepared.some(p=>p.sample.role==='enroll')&&prepared.some(p=>p.sample.role==='confirmed')&&prepared.some(p=>p.sample.role==='probe'),
    'EVALUATION_SPLIT_REQUIRED');
  const root=await mkdtemp(join(tmpdir(),'voiceprint-call-evaluate-')),storage=new PosixStorage(root),registry=new VoiceprintRegistry(storage,ports.model);
  try{
    for(const channel of [...new Set(prepared.filter(p=>p.sample.role==='enroll').map(p=>p.sample.channel))])
      await registry.enrollOwner({speaker_model:ports.model,channel:channel as OwnerChannel,mode:'replace',at:'2000-01-01T00:00:00.000Z',
        samples:prepared.filter(p=>p.sample.role==='enroll'&&p.sample.channel===channel).map(p=>({embedding:p.embedding,speech_ms:p.speech_ms,quality:p.quality}))});
    const confirmed=prepared.filter(p=>p.sample.role==='confirmed').sort((a,b)=>a.sample.observed_at.localeCompare(b.sample.observed_at));
    const measure=async(trusted=false)=>{
      const groups:Record<string,{owner_n:number;owner_pass:number;video_n:number;video_false_accept:number;guest_n:number;false_accept:number;score_null:number;total:number}>={};
      for(const p of prepared.filter(p=>p.sample.role==='probe')){
        const s=p.sample;
        if(trusted&&!confirmed.some(c=>c.sample.device_id===s.device_id&&c.sample.channel===s.channel))continue;
        const identity=await registry.identify(p.embedding,{mode:'call',channel:s.channel,principal_id:'offline-owner',device_id:s.device_id,
          learning_call_id:'offline-probe',...(trusted?{call_id:'offline-trusted'}:{}),learning:false,speech_ms:p.speech_ms,observed_at:s.observed_at});
        const group=groups[s.device_id]??={owner_n:0,owner_pass:0,video_n:0,video_false_accept:0,guest_n:0,false_accept:0,score_null:0,total:0};
        const pass=identity.kind==='owner'&&identity.band==='verified';group.total++;
        if(s.label==='owner'){group.owner_n++;if(pass)group.owner_pass++;}
        else if(s.label==='video'){group.video_n++;if(pass)group.video_false_accept++;}
        else{group.guest_n++;if(pass)group.false_accept++;}
        if(!('score'in identity))group.score_null++;
      }
      return Object.fromEntries(Object.entries(groups).map(([device,g])=>[device,{...g,owner_pass_rate:rate(g.owner_pass,g.owner_n),
        video_false_accept_rate:rate(g.video_false_accept,g.video_n),false_accept_rate:rate(g.false_accept,g.guest_n),score_null_rate:rate(g.score_null,g.total)}]));
    };
    const before=await measure();
    for(const call of [...new Set(confirmed.map(p=>p.sample.call_id!))]){
      for(const p of confirmed.filter(p=>p.sample.call_id===call))await registry.confirmDeviceOwner(p.embedding,{speaker_model:ports.model,
        channel:p.sample.channel,trust_scope:{principal_id:'offline-owner',device_id:p.sample.device_id},learning_call_id:call,
        speech_ms:p.speech_ms,quality:p.quality,observed_at:p.sample.observed_at});
      await registry.sealCallLearning(call);
    }
    const after=await measure(),anchors=new Set<string>();
    for(const p of confirmed){
      const s=p.sample,key=JSON.stringify([s.device_id,s.channel]);if(anchors.has(key))continue;anchors.add(key);
      const scope={principal_id:'offline-owner',device_id:s.device_id};
      registry.openTrustWindow(scope,{at:'2000-01-01T00:00:00.000Z',call_id:'offline-trusted'});
      await registry.confirmDeviceOwner(p.embedding,{speaker_model:ports.model,channel:s.channel,trust_scope:scope,
        call_id:'offline-trusted',learning_call_id:'offline-trusted',speech_ms:p.speech_ms,quality:p.quality,observed_at:s.observed_at});
    }
    return {before,after,confirmed_call:await measure(true)};
  }finally{await registry.close();await storage.close();await rm(root,{recursive:true,force:true});}
}
export async function main(argv:string[]){
  if(argv.includes('--mode')||argv.includes('--registry-store')||argv.includes('--registry-file')){
    await (await import('./voiceprint-offline.ts')).main(argv);return;
  }
  const args=new Map<string,string>();check(argv.length%2===0,'EVALUATION_ARGUMENTS_INVALID');
  for(let i=0;i<argv.length;i+=2){check(['--manifest','--config','--output','--record-result','--call-directory'].includes(argv[i]!)&&!args.has(argv[i]!),
    'EVALUATION_ARGUMENTS_INVALID');args.set(argv[i]!,argv[i+1]!);}
  if(args.has('--call-directory')){
    check(args.size===2&&args.has('--config'),'EVALUATION_ARGUMENTS_INVALID');
    const config=JSON.parse(await readFile(args.get('--config')!,'utf8'));
    const {kws:_k,tagging:_t,denoiser:_d,...speech}=parseLocalSpeechConfig(config.pcm.media.audio.config);
    const engine=await LocalSpeechEngine.open({...speech,num_threads:1});
    try{process.stdout.write(JSON.stringify(await evaluateCallDirectory(args.get('--call-directory')!,{engine,model:engine.speaker_model}),null,2)+'\n');}
    finally{await engine.close();}
    return;
  }
  check(args.has('--manifest'),'EVALUATION_ARGUMENTS_INVALID');
  const path=resolve(args.get('--manifest')!),manifest=JSON.parse(await readFile(path,'utf8')) as EvaluationManifest;
  let engine:LocalSpeechEngine|undefined,resources:Record<string,unknown>|undefined;
  try{
    // Native cost of the configured speaker model on this manifest: one model per run, same PCM and labels across runs.
    const cpu=process.cpuUsage(),started=performance.now(),rss=process.memoryUsage.rss(),latencies:number[]=[];let audio_ms=0,timed:EmbeddingEngine|undefined;
    if(args.has('--config')){const config=JSON.parse(await readFile(args.get('--config')!,'utf8'));
      const {kws:_k,tagging:_t,denoiser:_d,...speech}=parseLocalSpeechConfig(config.pcm.media.audio.config);
      const opened=await LocalSpeechEngine.open({...speech,num_threads:1});engine=opened;
      resources={num_threads:1,load_ms:performance.now()-started,load_rss_delta_bytes:process.memoryUsage.rss()-rss};
      timed={embed:async pcm=>{const at=performance.now(),e=await opened.embed(pcm);latencies.push(performance.now()-at);audio_ms+=pcm.length/16;return e;}};}
    const result=await evaluateVoiceprints(manifest,{base:dirname(path),...(engine?{engine:timed!,model:engine.speaker_model}:{})});
    if(resources){const used=process.cpuUsage(cpu),sorted=latencies.sort((a,b)=>a-b),at=(q:number)=>sorted[Math.min(sorted.length-1,Math.floor(q*sorted.length))]??null;
      const inference_ms=sorted.reduce((n,v)=>n+v,0);
      Object.assign(resources,{embed_calls:sorted.length,embedded_audio_ms:audio_ms,embed_p50_ms:at(.5),embed_p95_ms:at(.95),embed_p99_ms:at(.99),
        rtf:audio_ms?inference_ms/audio_ms:null,cpu_user_ms:used.user/1000,cpu_system_ms:used.system/1000,
        cpu_ms_per_audio_s:audio_ms?(used.user+used.system)/audio_ms:null,max_rss_bytes:process.resourceUsage().maxRSS*1024,wall_ms:performance.now()-started});}
    const bytes=Buffer.from(JSON.stringify(resources?{...result,resources}:result,null,2)+'\n');
    if(args.has('--output'))await writeFile(args.get('--output')!,bytes,{flag:'wx'});
    if(args.has('--record-result')){const storage=new PosixStorage(args.get('--record-result')!);
      try{await storage.replace('voiceprint-evaluations',digest('last'),bytes);}finally{await storage.close();}}
    process.stdout.write(bytes);
  }finally{await engine?.close();}
}
if(import.meta.main)await main(process.argv.slice(2)).catch(e=>{console.error(process.argv.includes('--call-directory')?
  e instanceof ContractError?e.code:'VOICEPRINT_CALL_EVALUATION_FAILED':e instanceof Error?e.message:String(e));process.exitCode=2;});
