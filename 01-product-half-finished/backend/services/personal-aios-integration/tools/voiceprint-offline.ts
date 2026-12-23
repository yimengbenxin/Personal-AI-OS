import {readFile,writeFile,realpath} from 'node:fs/promises';
import {dirname,resolve,relative,isAbsolute,join,basename} from 'node:path';
import {check,ContractError,digest,isIdentifier} from '../src/contracts.ts';
import {PosixStorage,type StoragePort} from '../src/memory/storage-entry.ts';
import {createRequire} from 'node:module';
import {isSealedRegistry,loadRegistryCipher} from '../src/voiceprint/cipher.ts';
import {VoiceprintRegistry,registryOwnerSets,migrateRegistry,voiceprintPolicy,configuredScoring,sameSpeakerModel,type RegistryDoc,type SpeakerModel,type VoiceprintPolicyOptions} from '../src/voiceprint/registry.ts';
import {CALL_INTERRUPT_MIN_SPEECH_MS,embedSpeech,speechQuality,type SpeechEngine,type VoiceprintChannel} from '../src/voiceprint/contracts.ts';
import type {VoiceprintScoring} from '../src/voiceprint/registry.ts';
import {LocalSpeechEngine,parseLocalSpeechConfig} from '../src/voiceprint/engine.ts';
import {localSpeakerIdentity} from '../src/model-settings-local-catalog.ts';
import type {LocalModelState} from '../src/model-settings.ts';
import {evaluateAdaptiveRegistry} from './voiceprint-adaptive-replay.ts';
import {compareSpeakerModels} from './voiceprint-model-comparison.ts';
import {pinnedModels} from './voiceprint-offline-models.ts';

type MicrophoneSample={file:string;device_id:string;principal_id:string;microphone_id:string;channel:VoiceprintChannel;role:'probe';label:'owner'|'video'|'guest';observed_at:string};
type EmbeddingEngine=Pick<SpeechEngine,'embed'>;
const channels:readonly VoiceprintChannel[]=['file','phone_app','call','video','ambient','glasses','journal','mac'];
const rate=(numerator:number,denominator:number)=>denominator?numerator/denominator:null;
/** Replay held-out, independently labelled utterances against a read-only copy of the owner's actual registry. */
export async function evaluateMicrophoneDirectory(directory:string,ports:{engine:EmbeddingEngine;model:SpeakerModel;registry:RegistryDoc;candidate:number;
  scoring?:VoiceprintScoring;policy?:VoiceprintPolicyOptions;enrollment_generation?:number}){
  check(Number.isFinite(ports.candidate)&&ports.candidate>=.65&&ports.candidate<1,'EVALUATION_THRESHOLD_INVALID');
  const sets=registryOwnerSets(ports.registry).filter(set=>sameSpeakerModel(set.model,ports.model));
  check(sets.length>0,'OFFLINE_CURRENT_MODEL_MISMATCH');
  check(ports.enrollment_generation!==undefined||sets.every(set=>set.enrollment_generation===undefined),'OFFLINE_SPEAKER_STATE_REQUIRED');
  const base=resolve(directory),manifest=JSON.parse(await readFile(join(base,'labels.json'),'utf8')) as {samples:MicrophoneSample[]};
  check(Array.isArray(manifest.samples)&&manifest.samples.length>0,'EVALUATION_MANIFEST_INVALID');
  const paths=new Set<string>(),prepared:{sample:MicrophoneSample;embedding:Float32Array|undefined;speech_ms:number;quality:number}[]=[];
  const sherpa=createRequire(import.meta.url)('sherpa-onnx-node/addon.js') as {readWaveFromBinary(p:Uint8Array):{sampleRate:number;samples:Float32Array}};
  for(const sample of manifest.samples){
    check(typeof sample.file==='string'&&isIdentifier(sample.principal_id)&&isIdentifier(sample.device_id)&&typeof sample.microphone_id==='string'&&sample.microphone_id.length>0&&
      channels.includes(sample.channel)&&sample.role==='probe'&&['owner','video','guest'].includes(sample.label)&&
      typeof sample.observed_at==='string'&&Number.isFinite(Date.parse(sample.observed_at)),'EVALUATION_SAMPLE_INVALID');
    const path=resolve(base,sample.file),rel=relative(base,path);
    check(rel&&!rel.startsWith('..')&&!paths.has(path),'EVALUATION_AUDIO_SPLIT_OVERLAP');paths.add(path);
    const wave=sherpa.readWaveFromBinary(await readFile(path));check(wave.sampleRate===16000&&wave.samples.length>0,'EVALUATION_AUDIO_INVALID');
    prepared.push({sample,embedding:wave.samples.length/16<CALL_INTERRUPT_MIN_SPEECH_MS?undefined:await embedSpeech(ports.engine,wave.samples),
      speech_ms:wave.samples.length/16,quality:speechQuality(wave.samples)});
  }
  const rows:Record<string,Record<string,unknown>>={};
  for(const [point,threshold] of [['at_065',.65],['candidate',ports.candidate]] as const){
    const copy=structuredClone(ports.registry);
    for(const set of registryOwnerSets(copy))if(sameSpeakerModel(set.model,ports.model))set.verified_threshold=threshold;
    for(const line of copy.verified_lines??[])if(sameSpeakerModel(line.model,ports.model))line.threshold=threshold;
    for(const line of Object.values(copy.microphone_lines??{}))if(sameSpeakerModel(line.model,ports.model))line.threshold=threshold;
    let bytes=Buffer.from(JSON.stringify(copy));
    const store:StoragePort={read:async()=>bytes,replace:async(_n,_k,value)=>{bytes=Buffer.from(value);},
      publish:async(_n,_k,value)=>value,list:async()=>[],removePending:async()=>{}};
    const registry=new VoiceprintRegistry(store,ports.model,{policy:{...ports.policy,thresholds:{...ports.policy?.thresholds,owner_verified:threshold}},
      ...(ports.enrollment_generation?{enrollment_generation:ports.enrollment_generation}:{}),...(ports.scoring?{scoring:ports.scoring}:{})});
    try{
      const groups:Record<string,{owner:number;owner_rejected:number;video:number;video_accepted:number;guest:number;guest_accepted:number;unscored:number}>={};
      for(const p of prepared){const s=p.sample,key=JSON.stringify([s.device_id,s.microphone_id,s.channel]);
        const identity=p.embedding?await registry.identify(p.embedding,{mode:'call',channel:s.channel,principal_id:s.principal_id,device_id:s.device_id,microphone_id:s.microphone_id,
          learning_call_id:'offline-probe',learning:false,speech_ms:p.speech_ms,observed_at:s.observed_at,quality:p.quality}):{kind:'unknown' as const};
        const group=groups[key]??={owner:0,owner_rejected:0,video:0,video_accepted:0,guest:0,guest_accepted:0,unscored:0};
        const accepted=identity.kind==='owner'&&identity.band==='verified';
        if(s.label==='owner'){group.owner++;if(!accepted)group.owner_rejected++;}
        else if(s.label==='video'){group.video++;if(accepted)group.video_accepted++;}
        else{group.guest++;if(accepted)group.guest_accepted++;}
        if(!('score' in identity))group.unscored++;
      }
      for(const [key,g] of Object.entries(groups)){
        const [device_id,microphone_id,channel]=JSON.parse(key) as string[];
        const row=rows[key]??={device_id,microphone_id,channel};
        row[point]={threshold,owner:{n:g.owner,accept_rate:rate(g.owner-g.owner_rejected,g.owner),rejection_rate:rate(g.owner_rejected,g.owner)},
          video:{n:g.video,rejection_rate:rate(g.video-g.video_accepted,g.video),false_accept_rate:rate(g.video_accepted,g.video)},
          guest:{n:g.guest,rejection_rate:rate(g.guest-g.guest_accepted,g.guest),false_accept_rate:rate(g.guest_accepted,g.guest)},
          score_null_rate:rate(g.unscored,g.owner+g.video+g.guest)};
      }
    }finally{await registry.close();}
  }
  return {schema:'voiceprint-microphone-evaluation/v1' as const,scope:'initial_identification_without_call_trust',microphones:Object.values(rows)};
}

const inside=(root:string,path:string)=>{const r=relative(root,path);return r===''||r!=='..'&&!r.startsWith('../')&&!isAbsolute(r);};
function markdown(result:Awaited<ReturnType<typeof evaluateAdaptiveRegistry>>|Awaited<ReturnType<typeof compareSpeakerModels>>|Awaited<ReturnType<typeof evaluateMicrophoneDirectory>>):string {
  if('microphones' in result){
    return ['# 物理麦克风离线声纹评估\n','独立标注样本；只测首次声纹判定，不含通话确认后的信任窗口。',
      '现有档案可能混合多个物理麦克风；本表按样本来源分组，不表示档案已分开。\n',
      '| 设备 / 麦克风 / 通道 | 线 | 本人通过 / 拒绝 | 视频拒绝 / 误认 | 旁人拒绝 / 误认 |', '|---|---:|---|---|---|',
      ...result.microphones.flatMap((m:any)=>['at_065','candidate'].map(point=>{const p=m[point];
        return `| ${m.device_id} / ${m.microphone_id} / ${m.channel} | ${p.threshold} | ${p.owner.accept_rate} / ${p.owner.rejection_rate} (${p.owner.n}) | ${p.video.rejection_rate} / ${p.video.false_accept_rate} (${p.video.n}) | ${p.guest.rejection_rate} / ${p.guest.false_accept_rate} (${p.guest.n}) |`;})),''].join('\n');
  }
  if(result.schema==='voiceprint-adaptive-replay/v1'){
    const r=result as Awaited<ReturnType<typeof evaluateAdaptiveRegistry>>;
    return ['# 声纹通道线离线回放\n',`Gate: ${r.gate}；历史投影新增拒绝 ${r.added_false_rejects}；当前线/投影线留一新增拒绝 ${r.current_line_added_false_rejects}/${r.projected_line_added_false_rejects}；计分样本 ${r.scored_samples}。\n`,
      '| 通道 | 确认样本 | 当前/投影线 | 固定 0.65 拒绝 | 新规则拒绝 | 新增拒绝 |',
      '|---|---:|---:|---:|---:|---:|',...Object.entries(r.channels).map(([c,s])=>
        `| ${c} | ${s!.confirmed_samples} | ${s!.current_threshold} / ${s!.final_threshold} | ${s!.baseline_rejected} | ${s!.candidate_rejected} | ${s!.added_false_rejects} |`),
      `\n模型：${JSON.stringify(r.speaker_model)}。只回放该模型各代保留样本；水位跨代保留。`,
      '\n仅回放保留的确认样本；缺少轮换、替换及完整历史水位记录，不构成独立真人召回证据。匿名簇不是已标注冒认者。',''].join('\n');
  }
  const r=result as Awaited<ReturnType<typeof compareSpeakerModels>>;
  return ['# 同数据声纹模型对比\n',`证据：${r.evidence}；测试窗 ${r.sample_counts.windows}。当前生产模型未改。\n`,
    ...r.models.map(m=>`${m.id}: ${m.status}${Object.keys(m.errors).length?' ('+Object.keys(m.errors).join(', ')+')':''}。`),'',
    '| 模型 | 通道 | 通道线 | 召回 / 误接 | 0.65 召回 / 误接 | 每窗 mean / p95 ms |','|---|---|---:|---|---|---|',
    ...r.models.flatMap(m=>Object.entries(m.channels).map(([c,s])=>`| ${m.id} | ${c} | ${s.verified_line} | ${s.at_channel_line.recall} / ${s.at_channel_line.false_accept_rate} | ${s.at_065.recall} / ${s.at_065.false_accept_rate} | ${s.per_window_ms.mean} / ${s.per_window_ms.p95} |`)),
    `\n通道线所属模型：${JSON.stringify(r.threshold_model)}。`,
    '\n同一数值运行点只供测量，候选模型尚未校准；耗时为单线程、batch=1 的 embedding 与余弦计算，不含读盘、模型加载或参考构建。合成证据不能说明真人准确率。',''].join('\n');
}
export async function main(argv:string[]):Promise<void> {
  try{
    const args=new Map<string,string>();check(argv.length%2===0,'EVALUATION_ARGUMENTS_INVALID');
    for(let i=0;i<argv.length;i+=2){check(['--mode','--registry-store','--registry-file','--config','--key-file','--models-dir','--windows','--impostors','--speaker-model','--speaker-state','--output-prefix','--call-directory','--candidate-threshold'].includes(argv[i]!)&&
      !args.has(argv[i]!)&&argv[i+1]!==undefined,'EVALUATION_ARGUMENTS_INVALID');args.set(argv[i]!,argv[i+1]!);}
    const mode=args.get('--mode')??'adaptive';
    check(['adaptive','compare','microphone'].includes(mode)&&args.has('--registry-store')!==args.has('--registry-file')&&args.has('--output-prefix')&&
      (mode==='compare'?args.has('--models-dir')&&args.has('--windows')&&!args.has('--impostors'):
        !args.has('--models-dir')&&!args.has('--windows'))&&
      (mode==='microphone'?args.has('--config')&&args.has('--call-directory')&&args.has('--candidate-threshold')&&!args.has('--impostors'):
        !args.has('--call-directory')&&!args.has('--candidate-threshold')&&!args.has('--speaker-state')),'EVALUATION_ARGUMENTS_INVALID');
    const source=await realpath(args.get('--registry-store')??args.get('--registry-file')!),requested=resolve(args.get('--output-prefix')!);
    const outputRoot=await realpath(dirname(requested)),prefix=join(outputRoot,basename(requested));
    check(!inside(source,outputRoot)&&prefix+'.json'!==source&&prefix+'.md'!==source,'OFFLINE_OUTPUT_OVERLAPS_INPUT');
    const settings=args.has('--config')?JSON.parse(await readFile(args.get('--config')!,'utf8')):undefined,config=settings?.voiceprint;
    const policy:VoiceprintPolicyOptions={...(config?.thresholds?{thresholds:config.thresholds}:{}),
      ...(config?.adaptive_verified?{adaptive_verified:config.adaptive_verified}:{})};
    let bytes:Uint8Array;
    if(args.has('--registry-store')){
      const store=new PosixStorage(source,{read_only:true});
      try{bytes=await store.read('voiceprints',digest('paios.voiceprint.registry.v1'));}finally{await store.close();}
    }else bytes=await readFile(source);
    if(isSealedRegistry(bytes)){
      const key=args.get('--key-file')??config?.encryption_key_file;check(key,'VOICEPRINT_REGISTRY_KEY_REQUIRED');
      bytes=(await loadRegistryCipher(key)).open(bytes);
    }
    const registry=migrateRegistry(JSON.parse(Buffer.from(bytes).toString('utf8'))) as RegistryDoc;
    const impostors=args.has('--impostors')?JSON.parse(await readFile(args.get('--impostors')!,'utf8')):undefined;
    check(impostors===undefined||impostors?.schema==='voiceprint-labelled-impostors/v1'&&Array.isArray(impostors.samples),'OFFLINE_IMPOSTOR_LABEL_INVALID');
    // Mixed registries require an exported {id, sha256, dim}; no active identity is inferred from recency.
    const selection=args.has('--speaker-model')?{model:JSON.parse(await readFile(args.get('--speaker-model')!,'utf8'))}:{};
    let result:Awaited<ReturnType<typeof evaluateAdaptiveRegistry>>|Awaited<ReturnType<typeof compareSpeakerModels>>|Awaited<ReturnType<typeof evaluateMicrophoneDirectory>>;
    if(mode==='adaptive')result=await evaluateAdaptiveRegistry(registry,{policy,impostors:impostors?.samples,...selection});
    else if(mode==='compare')result=await compareSpeakerModels(JSON.parse(await readFile(args.get('--windows')!,'utf8')),
      {base:dirname(resolve(args.get('--windows')!)),directory:args.get('--models-dir')!,models:await pinnedModels(args.get('--models-dir')!),registry,policy:voiceprintPolicy(policy),...selection});
    else{
      const {kws:_k,tagging:_t,denoiser:_d,...speech}=parseLocalSpeechConfig(settings.pcm.media.audio.config);
      const state:LocalModelState|undefined=args.has('--speaker-state')?JSON.parse(await readFile(args.get('--speaker-state')!,'utf8')):undefined;
      const active=state?.effective;
      check(!state||state.kind==='voiceprint'&&active?.entry.kind==='voiceprint'&&Number.isSafeInteger(active.generation)&&active.generation>=0,'OFFLINE_SPEAKER_STATE_INVALID');
      const selected=active?.entry.kind==='voiceprint'?active.entry:undefined;
      const engine=await LocalSpeechEngine.open({...speech,...(selected?{speaker:{model:selected.config.model}}:{}),num_threads:1});
      try{check((!selection.model||sameSpeakerModel(selection.model,engine.speaker_model))&&
          (!active||active.entry.kind==='voiceprint'&&sameSpeakerModel(localSpeakerIdentity(active.entry),engine.speaker_model)),'OFFLINE_CURRENT_MODEL_MISMATCH');
        const selectedPolicy:VoiceprintPolicyOptions=selected?{...(policy.adaptive_verified?{adaptive_verified:policy.adaptive_verified}:{}),
          ...(selected.config.thresholds?{thresholds:selected.config.thresholds}:{})}:policy;
        result=await evaluateMicrophoneDirectory(args.get('--call-directory')!,{engine,model:engine.speaker_model,registry,
          candidate:Number(args.get('--candidate-threshold')),policy:selectedPolicy,
          ...(active?{enrollment_generation:active.generation}:{}),scoring:configuredScoring(selected?selected.config.scoring:config?.scoring,engine.speaker_model)});}
      finally{await engine.close();}
    }
    // Output is one aggregate pair outside the input store. No recording, embedding, transcript or window id is emitted.
    await writeFile(prefix+'.json',JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
    await writeFile(prefix+'.md',markdown(result),{flag:'wx',mode:0o600});
    if('gate' in result&&result.gate!=='pass')process.exitCode=1;
    if('complete' in result&&!result.complete)process.exitCode=1;
    process.stdout.write(JSON.stringify({mode,...('gate' in result?{gate:result.gate,added_false_rejects:result.added_false_rejects}:{}),written:2})+'\n');
  }catch(error){throw error instanceof ContractError?error:new ContractError('OFFLINE_EVALUATION_FAILED',422);}
}
if(import.meta.main)await main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=2;});
