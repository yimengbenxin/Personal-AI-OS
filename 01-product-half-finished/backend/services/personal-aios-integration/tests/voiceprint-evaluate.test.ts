import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {evaluateVoiceprints,evaluateCallDirectory,type EvaluationManifest} from '../tools/voiceprint-evaluate.ts';
import {evaluateMicrophoneDirectory} from '../tools/voiceprint-offline.ts';
import {encodeEmbedding,type RegistryDoc} from '../src/voiceprint/registry.ts';
import {PosixStorage} from '../src/storage.ts';
import {digest} from '../src/contracts.ts';
import {wavFile} from './speech-fixture.ts';
import {fileURLToPath} from 'node:url';
const fixture=new URL('./fixtures/voiceprint-evaluation-synthetic.json',import.meta.url);
const manifest=async()=>JSON.parse(await readFile(fixture,'utf8')) as EvaluationManifest;
test('call directory reports only per-device aggregate outcomes before and after held-out learning',async t=>{
  const root=await mkdtemp(join(tmpdir(),'voiceprint-call-evaluation-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const samples:{file:string;device_id:string;channel:'mac';role:'enroll'|'confirmed'|'probe';label:'owner'|'video'|'guest';call_id?:string;observed_at:string}[]=[];
  const add=async(role:typeof samples[number]['role'],label:typeof samples[number]['label'],device_id:string,marker:number,ms=1500)=>{
    const file=`private-${samples.length}.wav`,pcm=Buffer.alloc(ms*32);for(let n=0;n<pcm.length;n+=2)pcm.writeInt16LE(marker,n);
    await writeFile(join(root,file),wavFile(pcm));samples.push({file,device_id,channel:'mac',role,label,
      ...(role==='confirmed'?{call_id:'one-call'}:{}),observed_at:new Date(Date.parse('2026-10-17T08:00:00Z')+samples.length*2000).toISOString()});
  };
  for(let n=0;n<5;n++)await add('enroll','owner','mac-1',1000);
  for(let n=0;n<5;n++)await add('confirmed','owner','mac-1',2000+n);
  await add('probe','owner','mac-1',4000);await add('probe','guest','mac-1',3000);await add('probe','video','mac-1',3001);
  await add('probe','owner','mac-1',4000,500);await add('probe','owner','mac-2',4000);
  await writeFile(join(root,'labels.json'),JSON.stringify({samples}));
  const model={id:'synthetic-call',sha256:'a'.repeat(64),dim:32},engine={embed:async(pcm:Float32Array)=>{
    const marker=Math.round(pcm[0]!*32768),v=new Float32Array(32);
    if(marker===1000)v[0]=1;else if(marker===3000||marker===3001)v[3]=1;
    else {v[0]=.2;v[1]=Math.sqrt(.96);if(marker<3000)v[4+marker-2000]=.01;}
    return v;
  }};
  const result=await evaluateCallDirectory(root,{engine,model});
  assert.equal(result.before['mac-1']!.owner_pass_rate,0);assert.equal(result.after['mac-1']!.owner_pass_rate,.5);
  assert.equal(result.after['mac-1']!.false_accept_rate,0);assert.equal(result.after['mac-1']!.video_false_accept_rate,0);
  assert.equal(result.after['mac-1']!.score_null_rate,3/4);
  assert.equal(result.confirmed_call['mac-1']!.video_false_accept_rate,0,'call confirmation cannot turn video speech into owner speech');
  assert.equal(result.after['mac-2']!.owner_pass_rate,0);assert.doesNotMatch(JSON.stringify(result),/private-|\.wav|embedding/);
  const file={path:'/synthetic',sha256:'0'.repeat(64)},config=join(root,'config.json');
  await writeFile(config,JSON.stringify({pcm:{media:{audio:{config:{num_threads:1,timeout_ms:1000,
    vad:{model:file},asr:{model:file,tokens:file},speaker:{model:file}}}}}}));
  const source=`import {LocalSpeechEngine} from ${JSON.stringify(new URL('../src/voiceprint/engine.ts',import.meta.url).href)};
    import {main} from ${JSON.stringify(new URL('../tools/voiceprint-evaluate.ts',import.meta.url).href)};
    LocalSpeechEngine.open=async()=>({speaker_model:${JSON.stringify(model)},embed:${engine.embed.toString()},close:async()=>{}});await main(process.argv.slice(1));`;
  const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
  const cli=await promisify(execFile)(process.execPath,['--input-type=module','--eval',source,'--','--call-directory',root,'--config',config]);
  assert.deepEqual(JSON.parse(cli.stdout),result);
  const failed=await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../tools/voiceprint-evaluate.ts',import.meta.url)),
    '--call-directory',root,'--config',join(root,'PRIVATE_TRANSCRIPT.json')]).then(()=>assert.fail('missing config must fail'),error=>error);
  assert.doesNotMatch(failed.stderr,/PRIVATE_TRANSCRIPT/);
});
test('microphone evaluation uses the supplied registry and reports both operating points without private inputs',async t=>{
  const root=await mkdtemp(join(tmpdir(),'voiceprint-microphone-evaluation-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const model={id:'synthetic-mic',sha256:'a'.repeat(64),dim:32},at='2026-10-17T08:00:00.000Z',vector=Float32Array.from({length:32},(_,i)=>Number(i===0));
  const registry:RegistryDoc={schema:'paios.voiceprint.registry.v2',revision:1,next_number:1,clusters:[],assistant:[],owner_sets:[{
    channel:'file',model,centroid:encodeEmbedding(vector),samples:Array.from({length:5},()=>({embedding:encodeEmbedding(vector),speech_ms:1500,added_at:at})),
    consistency:{min:1,mean:1},enrolled_at:at,updated_at:at,verified_threshold:.75,enrollment_generation:2}],verified_lines:[{model,channel:'file',threshold:.75}]};
  const scope={principal_id:'owner',device_id:'mac-1',microphone_id:'AppleHDA:1B,0'};
  registry.microphone_lines={[`device:${digest(['mac',scope.principal_id,scope.device_id,scope.microphone_id])}`]:{channel:'mac',scope,model,threshold:.74,results:[]}};
  const stale=new Float32Array(32);stale[1]=1;
  registry.conversation_owner=[{...registry.owner_sets[0]!,centroid:encodeEmbedding(stale),enrollment_generation:1}];
  const samples=[];
  for(const [mic,label,score,ms] of [['AppleHDA:1B,0','owner',.67,1500],['AppleHDA:1B,0','owner',.67,100],['AppleHDA:1B,0','video',.66,1500],['AppleHDA:1B,0','guest',.64,1500],['headset','owner',.67,1500],['headset','video',.64,1500]] as const){
    const file:string=`private-${samples.length}.wav`,pcm=Buffer.alloc(ms*32);for(let n=0;n<pcm.length;n+=2)pcm.writeInt16LE(Math.round(score*1000),n);
    await writeFile(join(root,file),wavFile(pcm));samples.push({file,device_id:'mac-1',principal_id:'owner',microphone_id:mic,channel:'mac',role:'probe',label,observed_at:at});
  }
  await writeFile(join(root,'labels.json'),JSON.stringify({samples}));
  const engine={embed:async(pcm:Float32Array)=>{if(pcm.length<3200)throw new Error('short speech must stay unscored');const score=Math.round(pcm[0]!*32768)/1000,v=new Float32Array(32);v[0]=score;v[1]=Math.sqrt(1-score*score);return v;}};
  await assert.rejects(evaluateMicrophoneDirectory(root,{engine,model,registry,candidate:.68}),/OFFLINE_SPEAKER_STATE_REQUIRED/);
  const before=JSON.stringify(registry),result=await evaluateMicrophoneDirectory(root,{engine,model,registry,candidate:.68,enrollment_generation:2});
  const built=result.microphones.find(m=>m.microphone_id==='AppleHDA:1B,0') as any,headset=result.microphones.find(m=>m.microphone_id==='headset') as any;
  assert.equal(built.at_065.owner.rejection_rate,.5);assert.equal(built.candidate.owner.rejection_rate,1);assert.equal(built.at_065.score_null_rate,.25);
  assert.equal(built.at_065.video.false_accept_rate,1);assert.equal(built.candidate.video.false_accept_rate,0);
  assert.equal(built.at_065.guest.false_accept_rate,0);assert.equal(headset.at_065.owner.rejection_rate,0);assert.equal(headset.candidate.owner.rejection_rate,1);
  assert.equal(built.at_065.owner.accept_rate,.5);assert.equal(built.candidate.video.rejection_rate,1);assert.equal(built.at_065.guest.rejection_rate,1);
  assert.equal(JSON.stringify(registry),before);assert.doesNotMatch(JSON.stringify(result),/private-|\.wav|embedding|centroid/);
  const file={path:'/synthetic',sha256:'0'.repeat(64)},config=join(root,'config.json'),exported=join(root,'registry.json'),state=join(root,'speaker-state.json');
  await writeFile(exported,before);await writeFile(config,JSON.stringify({pcm:{media:{audio:{config:{num_threads:1,timeout_ms:1000,
    vad:{model:file},asr:{model:file,tokens:file},speaker:{model:file}}}}}}));
  await writeFile(state,JSON.stringify({kind:'voiceprint',effective:{generation:2,entry:{kind:'voiceprint',config:{model:{path:'/synthetic-mic.onnx',sha256:model.sha256},dim:model.dim,thresholds:{}}}}}));
  const source=`import {LocalSpeechEngine} from ${JSON.stringify(new URL('../src/voiceprint/engine.ts',import.meta.url).href)};
    import {main} from ${JSON.stringify(new URL('../tools/voiceprint-evaluate.ts',import.meta.url).href)};
    LocalSpeechEngine.open=async(config)=>{if(config.speaker.model.path!=='/synthetic-mic.onnx')throw Error('wrong effective model');return {speaker_model:${JSON.stringify(model)},embed:${engine.embed.toString()},close:async()=>{}};};await main(process.argv.slice(1));`;
  const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
  const cli=await promisify(execFile)(process.execPath,['--input-type=module','--eval',source,'--','--mode','microphone','--registry-file',exported,
    '--call-directory',root,'--config',config,'--speaker-state',state,'--candidate-threshold','.68','--output-prefix',join(root,'aggregate')]);
  assert.deepEqual(JSON.parse(cli.stdout),{mode:'microphone',written:2});
  assert.deepEqual(JSON.parse(await readFile(join(root,'aggregate.json'),'utf8')),result);assert.equal(await readFile(exported,'utf8'),before);
});
test('synthetic harness compares all ablations and channel denominators without claiming acoustic performance',async()=>{
  const result=await evaluateVoiceprints(await manifest(),{base:'.'});
  assert.equal(result.performance_claim,'none_contract_or_synthesized_audio_only');
  assert.equal(result.sample_counts.probe,32);
  for(const name of ['baseline','multiwindow','quality_weighting','as_norm','channel_calibration']){
    const strategy=result.results[name] as any;assert.equal(strategy.status,'completed');
    assert.deepEqual(Object.keys(strategy.channels),['ambient','call','file','glasses','journal','mac','phone_app','video']);
  }
  const channel=(result.results.baseline as any).channels.file;
  assert.equal(channel.owner.recall,.5);assert.equal(channel.tv.false_accept_rate,0);
  assert.equal(channel.other.false_accept_rate,0);assert.equal(channel.uncertain_rate,.25);
});
test('missing independent cohorts skips normalization; duplicate trial identities fail instead of leaking split',async()=>{
  const input=await manifest();input.samples=input.samples.filter(s=>s.role!=='cohort');
  const result=await evaluateVoiceprints(input,{base:'.'});
  assert.equal((result.results.as_norm as any).status,'not_run');
  input.samples.push(input.samples[0]!);
  await assert.rejects(evaluateVoiceprints(input,{base:'.'}),/EVALUATION_SAMPLE_INVALID/);
});
test('CLI records its result only to the explicitly selected local storage root',async t=>{
  const root=await mkdtemp(join(tmpdir(),'voiceprint-evaluation-result-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const output=join(root,'result.json');
  const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
  const cli=await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../tools/voiceprint-evaluate.ts',import.meta.url)),
    '--manifest',fixture.pathname,'--output',output,'--record-result',join(root,'store')]);
  assert.equal(JSON.parse(cli.stdout).schema,'voiceprint-evaluation-result/v1');
  const storage=new PosixStorage(join(root,'store'));
  try{assert.deepEqual(JSON.parse(Buffer.from(await storage.read('voiceprint-evaluations',digest('last'))).toString()),JSON.parse(await readFile(output,'utf8')));}
  finally{await storage.close();}
});

test('quality ablation weights enrollment samples and derived channels cannot enroll',async()=>{
  const input=await manifest(),enroll=input.samples.filter(s=>s.role==='enroll');
  enroll[4]!.embedding=[.7,Math.sqrt(.51),...Array(30).fill(0)];enroll[4]!.quality=.01;
  input.samples=[...enroll,{id:'held-out-tv',channel:'ambient',role:'probe',label:'tv',speech_ms:2000,
    embedding:[.6,.8,...Array(30).fill(0)]}];
  const result=await evaluateVoiceprints(input,{base:'.'});
  assert.equal((result.results.baseline as any).probes[0].verdict,'verified');
  assert.equal((result.results.quality_weighting as any).probes[0].verdict,'uncertain');
  enroll[0]!.channel='call';
  await assert.rejects(evaluateVoiceprints(input,{base:'.'}),/EVALUATION_SAMPLE_INVALID/);
});
