import test,{after,type TestContext} from 'node:test';
import {EventEmitter} from 'node:events';
import {AudioSource,DataPacketKind,LocalAudioTrack,RoomEvent,dispose} from '@livekit/rtc-node';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import type {AddressInfo} from 'node:net';
import {createServer as createHttpServer,type IncomingMessage} from 'node:http';
import {createServer as createNetServer} from 'node:net';
import {createVoiceCallSession,FIRST_AUDIO_CONFIRM_MS,type CallTurn,type FrontSession} from '../src/voice-call-session.ts';
import {createPersistentPublicExecutionOwner,type FormalPcmResources} from '../src/persistent-public-execution-owner.ts';
import {CallPcmBudget} from '../src/call-playout.ts';
import {RENDER_MS} from '../src/vidu-component-playout.ts';
import {FORMAL_TEXT_INPUT_TOPIC} from '../src/personal-aios-formal-text.ts';
import type {RealtimeBootstrapConnectedInput} from '../src/realtime-public-control-runtime.ts';
import {createDeviceLease} from '../../../services/realtime-core/src/device-lease-state-machine.ts';
import type {RealtimeCurrentBindingProjection} from '../../../services/realtime-core/src/types.ts';
import {PosixStorage} from '../../../services/personal-aios-integration/src/storage.ts';
import {ContractError} from '../../../services/personal-aios-integration/src/contracts.ts';
import {PHONE_CAPABILITIES} from '../../../services/personal-aios-integration/src/source-authority.ts';
import type {MediaReplayConfiguration} from '../../../services/personal-aios-integration/src/media/configuration.ts';
import {sourceClient} from '../../../services/personal-aios-integration/tests/native-source-fixture.ts';
import {createFormalVoiceAuthority} from '../../../services/personal-aios-integration/src/voice/formal-authority.ts';
import type {BrainNote} from '../../../services/personal-aios-integration/src/voice/contracts.ts';
import {createQwenVoiceResources} from '../../../services/personal-aios-integration/src/voice/qwen-resources.mjs';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {LocalSpeechEngine} from '../../../services/personal-aios-integration/src/voiceprint/engine.ts';
import {VoiceprintRegistry} from '../../../services/personal-aios-integration/src/voiceprint/registry.ts';
import {speechQuality} from '../../../services/personal-aios-integration/src/voiceprint/contracts.ts';
import {createGptLiveSession} from '../../../services/personal-aios-integration/src/voice/gpt-live-session.mjs';
import {fakeSpeechConfig,realModelsPresent,realSpeechConfig,silence,synthesize} from '../../../services/personal-aios-integration/tests/speech-fixture.ts';
import {waitForCondition} from '../../../services/personal-aios-integration/tests/native-run-stream-fixture.ts';
import {RuntimeEventStore,installRuntimeEventStore} from '../../../services/personal-aios-integration/src/self-events.ts';
after(()=>dispose());
const settle=async()=>{for(let i=0;i<32;i++)await Promise.resolve();};
type LiveTestSocket={send(data:string):void;close():void;terminate():void;on(event:'message',listener:(raw:unknown)=>void):LiveTestSocket};
type LiveTestServer={address():AddressInfo|string|null;clients:Set<LiveTestSocket>;
  on(event:'connection',listener:(socket:LiveTestSocket,request:IncomingMessage)=>void):LiveTestServer;
  once(event:'listening',listener:()=>void):LiveTestServer;once(event:'error',listener:(error:Error)=>void):LiveTestServer;
  close(callback:(error?:Error)=>void):void};
const {WebSocketServer}=createRequire(new URL('../../../services/personal-aios-integration/package.json',import.meta.url))('ws') as {
  WebSocketServer:new(options:object)=>LiveTestServer;
};
const asset={path:'/synthetic',sha256:'0'.repeat(64)};
const managedTurns={config:{enabled:true,model:asset},score:async()=>1};
function archivedSpeech(source:{principal_id:string;device_id:string;device_type:import('../../../services/personal-aios-integration/src/contracts.ts').DeviceType},seq:number):Promise<import('../src/personal-aios-formal-pcm.ts').PcmArchiveSnapshot> {
  const at=new Date(Date.now()).toISOString(),range={kind:'interval' as const,timebase_id:'utc_unix_ms',start_ms:Date.now(),end_ms:Date.now()+32};
  return Promise.resolve({event:{schema_version:'paios.event.v1',event_id:`speech-${seq}`,device_id:source.device_id,device_type:source.device_type,
    principal_id:source.principal_id,consent_ref:'fixture',received_at:at,captured_at:at,origin:'device_observation',user_identity:'unknown',
    source:{channel:'fixture'},media_type:'audio',mime:'audio/L16',representation:'received_decoded_sample',time_range:range,
    raw_ref:'l5:'+seq.toString(16).padStart(64,'0'),archive_revision:'b'.repeat(64),archive_status:'durable',payload_sha256:'c'.repeat(64),bytes:1024},
    chunk:{track_id:`speech-${source.device_id}`,stream_epoch:'fixture-epoch',seq,modality:'audio',source_range:range,format:'pcm_s16le_16000'}});
}
function harness(vad:boolean|'silent'=false,closing?:Promise<void>,disconnectOnAudio=false,immediate=false,pickup?:Promise<unknown>, speechOwner:import('../src/call-turn-manager.ts').CallSpeakerEvidence|(()=>Promise<import('../src/call-turn-manager.ts').CallSpeakerEvidence>)=true, speechText:string|((samples:Float32Array)=>string)="请帮我看看明天的天气", keyword?:string, keywordAt=18,draining?:Promise<void>,cancellation?:()=>Promise<void>,stopMeaning=false,resolveTurnAudio?:Parameters<typeof createVoiceCallSession>[0]['resolveTurnAudio'],overrides:Partial<Parameters<typeof createVoiceCallSession>[0]>={}) {
  const fronts:{emit:(e:Record<string,unknown>)=>void;disconnect:()=>void;instructions:string;audio:number[];sentAudio:string[];greetings:string[];cancelled:number;heard:(string|{audio:string})[];discarded:string[];responded:string[];images:number;requests:number;tool: ((name:string,args:unknown)=>unknown)|undefined}[]= [];
  const states:{state:string;reason?:string;mode?:string}[]=[],transcripts:{role:string;text:string;interrupted?:boolean}[]=[],turns:unknown[]=[],errors:unknown[]=[];
  let keywordFrames=0;const playedAudio:number[]=[];
  let playhead=0,played=0,resets=0,ended=0,responding:((value:unknown)=>void)|undefined,samples=0,active=false;
  const call=createVoiceCallSession({room:()=>({}),greeting:{enabled:true},...(resolveTurnAudio?{resolveTurnAudio}:{}),...(vad?{turns:managedTurns,classifySpeech:async()=>({stop:stopMeaning,guests:'unchanged' as const})}:{}),
    createPlayout:()=>({open:async()=>{},push:pcm=>{played++;playedAudio.push(pcm[0]!);if(!draining)playhead+=pcm.length;},playedSamples:()=>playhead,interrupt:()=>{resets++;playhead=0;},drain:async()=>{await draining;},close:async()=>{ended++;await closing;}}),
    createFront:c=>{
      const f={emit:c.onEvent,disconnect:()=>c.onClose?.(),instructions:c.instructions,audio:[] as number[],sentAudio:[] as string[],greetings:[] as string[],cancelled:0,heard:[] as (string|{audio:string})[],discarded:[] as string[],responded:[] as string[],images:0,requests:0,tool:c.onTool};fronts.push(f);
      let inputSamples=0,inputId=0;
      return {connect:async()=>{},appendImage:()=>{f.images++;inputSamples+=320;},appendAudio:text=>{f.sentAudio.push(text);const bytes=Buffer.from(text,'base64');inputSamples+=bytes.length/2;for(let at=0;at<bytes.length;at+=1024)f.audio.push(bytes.readInt16LE(at));if(disconnectOnAudio&&fronts.length===2)c.onClose?.();return inputSamples;},
        clearInput:()=>{inputSamples=0;},commitInput:()=>{const id=`input-${++inputId}`;c.onEvent({type:'input_audio_buffer.committed',item_id:id});c.onEvent({type:'conversation.item.input_audio_transcription.completed',item_id:id,transcript:typeof speechText==='string'?speechText:'主人的请求'});},requestReply:async()=>{f.requests++;return {completed:true};},respond:text=>{f.responded.push(text);return immediate?Promise.resolve({completed:true}):new Promise(resolve=>{responding=resolve;});},context:async()=>{},greet:async(text)=>{f.greetings.push(text);return pickup?await pickup:{completed:true};},
        hear:async text=>{f.heard.push(text);},discardReply:id=>{f.discarded.push(id);},cancel:()=>{f.cancelled++;responding?.({cancelled:true});return cancellation?.();},close:()=>{c.onClose?.();}} satisfies FrontSession;
    },
    ...(keyword?{openKeywords:async()=>({write:async()=>++keywordFrames===keywordAt?[{keyword,at_sample:keywordAt*512}]:[],finish:async()=>[],close:async()=>{}})}:{}),
    ...(vad?{identifySpeech:async()=>typeof speechOwner==='function'?speechOwner():speechOwner,transcribeSpeech:async samples=>typeof speechText==='function'?speechText(samples):speechText,openVad:async()=>({write:async(pcm:Float32Array)=>{
      const before=samples; samples+=pcm.length;const speech=pcm.some(v=>v!==0),changed=speech!==active;active=speech;
      return vad==='silent'?[]:changed?[speech?{at:samples,start:before}:{at:samples,end:before}]:[];
    },close:async()=>{}})}:{}),
    onState:(_id,state,extra)=>states.push({state,...extra}),onTranscript:(_id,_turn,role,text,interrupted)=>transcripts.push({role,text,...(interrupted?{interrupted}:{})}),
    onTurn:(turn,audio)=>{if(audio)void audio.then(result=>{if(result.status==='fulfilled')turns.push({...turn,audio:result.value});});else turns.push(turn);},onError:error=>errors.push(error),...overrides});
  return {call,fronts,states,transcripts,turns,errors,playedAudio,played:()=>played,resets:()=>resets,ended:()=>ended,advancePlayed:(samples:number)=>{playhead+=samples;}};
}
const audio=(id:string,value=0,samples=480)=>({type:'response.audio.delta',response_id:id,delta:Buffer.from(new Int16Array(samples).fill(value).buffer).toString('base64')});
const idle={type:'error',error:{code:'session_timeout',message:'Session was closed because no response was generated for 180 seconds'}};

test('stop consumes its utterance through cancellation ACK or transport close; the next request still answers',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const change of ['ack','close','failure']){
    const cancelled=Promise.withResolvers<void>();
    const h=harness(true,undefined,false,false,undefined,true,'停','停',18,undefined,()=>cancelled.promise);
    await h.call.open('stop');const first=h.fronts[0]!;
    first.emit({type:'response.created',response:{id:'counting'}});first.emit(audio('counting',1,72001));t.mock.timers.tick(0);await settle();
    for(let i=0;i<24;i++){h.call.pushPcm(new Int16Array(512).fill(1000));await settle();}
    h.call.pushPcm(new Int16Array(512));await settle();assert.deepEqual(first.audio,[],'stop is context only');
    if(change==='close'){first.disconnect();await settle();}
    if(change==='failure')cancelled.reject(new Error('cancel failed'));else cancelled.resolve();
    await settle();t.mock.timers.tick(1500);await settle();
    const live=h.fronts.at(-1)!;assert.deepEqual(live.audio,[],'cancel recovery cannot resurrect the stop as a request');
    live.emit({type:'response.created',response:{id:'next'}});live.emit(audio('next',2));t.mock.timers.tick(0);await settle();
    assert.deepEqual(h.playedAudio,[1,2]);assert.equal(h.call.active(),'stop');await h.call.closeAll();
  }
});

test('owner onset cuts at the first 320ms PCM window and drops late audio',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const h=harness(true,undefined,false,false,undefined,true,samples=>samples.some(Boolean)?'帮我看一下明天的天气':'主助手结果'.repeat(30));t.after(()=>h.call.closeAll());await h.call.open('barge');const f=h.fronts[0]!;
  const speaking=h.call.respond('这是一段需要被打断的主助手结果');
  f.emit({type:'response.created',response:{id:'relay'},__voiceContext:{source_turn:0}});f.emit({type:'response.audio_transcript.delta',response_id:'relay',delta:'主助手结果'.repeat(30)});
  f.emit(audio('relay',0,72001));t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();
  for(let i=0;i<9;i++){h.call.pushPcm(new Int16Array(512).fill(1000));t.mock.timers.tick(32);await settle();}
  assert.equal(f.cancelled,0,'onset alone is not an interruption');
  h.call.pushPcm(new Int16Array(512).fill(1000));t.mock.timers.tick(32);await settle();
  assert.equal(f.cancelled,1);assert.equal(h.resets(),1);assert.equal(await speaking,false);
  f.emit(audio('relay'));f.emit({type:'response.done',response:{id:'relay',status:'cancelled'}});
  assert.equal(h.played(),1);assert.deepEqual(h.transcripts,[],'a front without heard-text evidence cannot claim generated words were heard');
  h.call.pushPcm(new Int16Array(512));await settle();f.emit({type:'response.created',response:{id:'next'}});f.emit(audio('next'));t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();
  assert.equal(h.played(),2,'next response can play after speech ends');
  assert.equal((h.turns[0] as {assistant_heard?:string}).assistant_heard,'unknown','the interrupted relay is recorded without guessing');
  await h.call.closeAll();
});

test('interrupted replies use response-relative PCM, including on hangup',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const kind of ['qwen','zero','close','failure'] as const){
    let emit!:(event:Record<string,unknown>)=>void,position=0,cuts=0;
    const samples:number[]=[];
    const h=harness(true,undefined,false,false,undefined,true,undefined,undefined,18,undefined,undefined,false,undefined,{
      createFront:callbacks=>{emit=callbacks.onEvent;return {
        connect:async()=>{},appendAudio:()=>{},clearInput:()=>{},commitInput:()=>{},requestReply:async()=>{},
        respond:async()=>{},context:async()=>{},cancel:()=>{},close:()=>{}};},
      transcribeSpeech:async pcm=>{if(pcm.some(value=>Math.abs(value)>.001))return '主人说话';samples.push(pcm.length);if(kind==='failure')throw Error('ASR_FAILED');return '听到前缀';},
      createPlayout:()=>({open:async()=>{},push:()=>{},playedSamples:()=>position,interrupt:()=>{cuts++;position=0;},drain:async()=>{},close:async()=>{cuts++;position=0;}})});
    t.after(()=>h.call.closeAll());
    await h.call.open(`heard-${kind}`);
    emit({type:'response.created',response:{id:'first'}});emit({type:'response.audio_transcript.delta',response_id:'first',delta:'前一段'});
    emit(audio('first',1,48000));t.mock.timers.tick(0);await settle();position=48000;
    emit({type:'response.done',response:{id:'first',status:'completed'}});await settle();
    emit({type:'response.created',response:{id:'second'}});emit({type:'response.audio_transcript.delta',response_id:'second',delta:'听到前缀和未听到的后缀'});
    emit(audio('second',1,48000));t.mock.timers.tick(0);await settle();position=kind==='zero'?48000:84000;
    if(kind==='close')await h.call.closeAll();
    else for(let n=0;n<10;n++){h.call.pushPcm(new Int16Array(512).fill(1000));t.mock.timers.tick(32);await settle();}
    assert.deepEqual(samples,kind==='zero'?[]:[8000],kind);
    assert.deepEqual(h.transcripts.filter(row=>row.role==='assistant').map(row=>row.text),kind==='zero'||kind==='failure'?['前一段']:['前一段','听到前缀']);
    assert.equal(JSON.stringify(h.turns).includes('未听到的后缀'),false,kind);
    if(kind!=='close')await h.call.closeAll();
  }
});

test('interrupting overlapping generated replies retains each played response prefix',{timeout:60000},async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const readout of [false,true]){
    const drain=Promise.withResolvers<void>(),recognized=Promise.withResolvers<void>(),samples:number[]=[];let emit!:(event:Record<string,unknown>)=>void,position=0;
    const h=harness(true,undefined,false,false,undefined,true,undefined,undefined,18,undefined,undefined,false,undefined,{
      createFront:callbacks=>{emit=callbacks.onEvent;return {connect:async()=>{},appendAudio:()=>{},clearInput:()=>{},commitInput:()=>{},requestReply:async()=>{},
        respond:async()=>{},context:async()=>{},cancel:()=>{},close:()=>{}};},
      transcribeSpeech:async pcm=>{if(pcm.some(value=>Math.abs(value)>.001))return '主人说话';samples.push(pcm.length);recognized.resolve();return '前一段';},
      createPlayout:()=>({open:async()=>{},push:()=>{},playedSamples:()=>position,interrupt:()=>{position=0;},drain:()=>drain.promise,close:async()=>{drain.resolve();}})});
    t.after(()=>h.call.closeAll());await h.call.open('overlap');
    let sentence=0;
    const send=(event:Record<string,unknown>)=>emit({...event,...(readout?{__voiceContext:{source_turn:0,message_id:'message',readout_text:'source',sentence_index:sentence}}:{})});
    send({type:'response.created',response:{id:'first'}});send({type:'response.audio_transcript.delta',response_id:'first',delta:'前一段'});
    send(audio('first',1,48000));t.mock.timers.tick(0);await settle();send({type:'response.done',response:{id:'first',status:'completed'}});
    sentence=1;send({type:'response.created',response:{id:'second'}});send({type:'response.audio_transcript.delta',response_id:'second',delta:'听到前缀和未听到的后缀'});
    send(audio('second',1,48000));t.mock.timers.tick(0);await settle();position=72000;
    for(let n=0;n<10;n++){h.call.pushPcm(new Int16Array(512).fill(1000));t.mock.timers.tick(32);await settle();}
    await recognized.promise;await settle();
    assert.deepEqual(samples,[32000]);
    assert.deepEqual(h.transcripts.filter(row=>row.role==='assistant').map(row=>row.text),['前一段']);
    assert.equal(JSON.stringify(h.turns).includes('未听到的后缀'),false);await h.call.closeAll();
  }
});

test('interrupting a readout does not suppress a later brain result for the same turn',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const h=harness(true,undefined,false,true);await h.call.open('no-resume');t.after(()=>h.call.closeAll());const f=h.fronts[0]!;
  f.emit({type:'response.created',response:{id:'old'},__voiceContext:{source_turn:0,message_id:'old-message'}});
  f.emit({type:'response.audio_transcript.delta',response_id:'old',delta:'只说到这里。'});f.emit(audio('old',1,24000));
  t.mock.timers.tick(0);await settle();
  for(let n=0;n<10;n++){h.call.pushPcm(new Int16Array(512).fill(1000));await settle();}
  h.call.pushPcm(new Int16Array(512));await settle();
  assert.equal(await h.call.respond('旧回复剩下的部分',{call_id:'no-resume',identity:'owner',turn:0,message_id:'old-message'}),false);
  assert.equal(await h.call.respond('新的主脑结果',{call_id:'no-resume',identity:'owner',turn:0,message_id:'new-message'}),true);
  assert.deepEqual(f.responded,['新的主脑结果']);
});

test('controlled interruption and non-speech trials keep the manual frontend policy',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const results:Record<string,unknown>={};
  for(const front of ['qwen'] as const){
    const outcomes:Record<string,number>={},verified:number[]=[],cutAfterVerification:number[]=[],stopLatency:number[]=[];
    for(const kind of ['owner','stop','cough','filler','guest','echo','unknown'] as const){
      let passed=0;
      for(let trial=0;trial<30;trial++){
        let emit!:(event:Record<string,unknown>)=>void,verifiedAt=0,cancelled=0;
        const verdict=kind==='guest'?{verdict:'guest' as const}:kind==='echo'?{verdict:'assistant' as const}:kind==='unknown'?{verdict:'unknown' as const}:true;
        const h=harness(true,undefined,false,true,undefined,verdict,'测试话语',undefined,undefined,undefined,undefined,false,undefined,{
          identifySpeech:async(_samples,_ms,_signal,_at,_cache,context)=>{if(context?.interrupt)verifiedAt=Date.now();return verdict;},
          transcribeSpeech:async()=>kind==='stop'?'等一下':kind==='cough'?{text:'',event:'cough'}:kind==='filler'?'嗯':'测试话语',
          createFront:callbacks=>{emit=callbacks.onEvent;return {connect:async()=>{},appendAudio:()=>{},clearInput:()=>{},
            commitInput:()=>{},requestReply:async()=>({completed:true}),respond:async()=>({completed:true}),context:async()=>{},hear:async()=>{},
            cancel:()=>{cancelled++;},close:()=>{}};}});
        await h.call.open(`controlled-${front}-${kind}-${trial}`);
        emit({type:'response.created',response:{id:'reply'}});emit(audio('reply',1,4800));t.mock.timers.tick(0);await settle();
        const onset=Date.now(),frames=kind==='stop'?7:10;
        for(let n=0;n<frames;n++){t.mock.timers.tick(32);h.call.pushPcm(new Int16Array(512).fill(1000));await settle();}
        if(kind==='owner'&&verifiedAt){verified.push(verifiedAt-onset);cutAfterVerification.push(Date.now()-verifiedAt);}
        t.mock.timers.tick(32);h.call.pushPcm(new Int16Array(512));await settle();
        if(kind==='stop'&&h.resets())stopLatency.push(Date.now()-onset);
        const expected=kind==='owner'||kind==='stop'?1:0;
        if(h.resets()===expected&&cancelled===expected&&h.errors.length===0)passed++;
        await h.call.closeAll();
      }
      outcomes[kind]=passed;assert.equal(passed,30,`${front} ${kind}`);
    }
    const percentile=(values:number[],p:number)=>values.sort((a,b)=>a-b)[Math.ceil(values.length*p)-1];
    results[front]={outcomes,verification_ms:{p50:percentile(verified,.5),p95:percentile(verified,.95)},
      verification_to_cut_ms:{p50:percentile(cutAfterVerification,.5),p95:percentile(cutAfterVerification,.95)},
      stop_ms:{p50:percentile(stopLatency,.5),p95:percentile(stopLatency,.95)}};
  }
  t.diagnostic(`controlled frontend doubles: ${JSON.stringify(results)}`);
});

test('separate short 喂 bursts reach the front without cutting playback, in calls and ambient sessions',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const mode of ['manual','ambient'] as const){
    const h=harness(true,undefined,false,false,undefined,true,'喂');await h.call.open(mode,{mode});const f=h.fronts[0]!;
    f.emit({type:'response.created',response:{id:'answer'}});f.emit(audio('answer'));t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();
    for(let burst=0;burst<2;burst++){
      for(let i=0;i<8;i++){h.call.pushPcm(new Int16Array(512).fill(1000));await settle();}
      h.call.pushPcm(new Int16Array(512));await settle();
      f.emit({type:'input_audio_buffer.speech_started'});
      f.emit({type:'conversation.item.input_audio_transcription.completed',transcript:'喂'});
    }
    assert.equal(f.cancelled,0);assert.equal(h.resets(),0);assert.equal(f.audio.length>0,mode==='manual','only an established owner call admits the bursts during playback');
    await h.call.closeAll();
  }
});

test('native Silero and serial macOS say: 嗯 preserves playback; a real sentence interrupts',
  // Includes local model startup and serial speech synthesis; the decision-to-cut assertion below remains 300 ms.
  {skip:process.platform!=='darwin'||!realModelsPresent,timeout:60000},async t=>{
    const scratch=new URL('../../../../../.scratch/tm1/round2/',import.meta.url);await mkdir(scratch,{recursive:true});
    const directory=await mkdtemp(fileURLToPath(new URL('voice3-say-',scratch))),engine=await LocalSpeechEngine.open(realSpeechConfig);
    t.after(async()=>{await engine.close();await rm(directory,{recursive:true,force:true});});
    const wei=await synthesize(directory,'Tingting','嗯'),sentence=await synthesize(directory,'Tingting','先等一下，我想问你另外一个问题。');
    for(const [name,input,expected] of [['嗯',wei,0],['嗯…嗯',Buffer.concat([wei,silence(0.35),wei]),0],['sentence',sentence,1]] as const){
      let emit!:(e:Record<string,unknown>)=>void,cancelled=0,received=0,decisionAt=0,lastFeed=0,decisionDelay=0;const began=performance.now();
      const call=createVoiceCallSession({room:()=>({}),greeting:{enabled:false},turns:managedTurns,classifySpeech:async()=>({stop:false,guests:'unchanged'}),openVad:signal=>engine.openCallVad(signal),identifySpeech:async()=>true,transcribeSpeech:async samples=>!samples.some(Boolean)?'字'.repeat(150):name==='sentence'?'先等一下，我想问你另外一个问题。':'嗯',
        createPlayout:()=>({open:async()=>{},push:()=>{},playedSamples:()=>72001,interrupt:()=>{decisionAt=performance.now();decisionDelay=decisionAt-lastFeed;},drain:async()=>{},close:async()=>{}}),
        createFront:callbacks=>{emit=callbacks.onEvent;return {connect:async()=>{},appendAudio:()=>{received++;},appendImage:()=>{},
          respond:async()=>({completed:true}),context:async()=>{},close:()=>{},cancel:()=>{cancelled++;}};},
        onState:()=>{},onTranscript:()=>{},onTurn:()=>{},onError:error=>{throw error;}});
      try {
        await call.open(name);emit({type:'response.created',response:{id:'answer'}});emit({type:'response.audio_transcript.delta',response_id:'answer',delta:'字'.repeat(150)});emit(audio('answer',0,72001));await new Promise(r=>setTimeout(r,FIRST_AUDIO_CONFIRM_MS));
        const pcm=Buffer.concat([silence(0.5),input,silence(0.7)]);
        for(let at=0;at<pcm.length;at+=1024){
          const frame=new Int16Array(512);for(let n=0;n<512&&at+n*2<pcm.length;n++)frame[n]=pcm.readInt16LE(at+n*2);
          lastFeed=performance.now();call.pushPcm(frame);await new Promise(resolve=>setTimeout(resolve,32));
        }
        assert.equal(cancelled,expected,name);if(!expected)assert.equal(received,0,'short call-out never reaches automatic provider cancellation');
        if(expected)assert.ok(decisionDelay<300,`decision to local cut ${decisionDelay} ms`);
        t.diagnostic(`${name}: speech file ${input.length/32} ms; cancels ${cancelled}; decision ${decisionAt?Math.round(decisionAt-began):'none'} ms from feed start; cut ${decisionDelay.toFixed(1)} ms after decision frame`);
      }finally {await call.closeAll();}
    }
  });

test('manual calls stay alive across legacy silence settings and provider idle reconnects until owner hangs up',async t=>{
  for(const ms of [180000,600000,1800000,0])await t.test(String(ms),async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=harness();
    await h.call.open('idle',{silence_timeout_ms:ms,context:'主人叫小例'});
    const first=h.fronts[0]!;assert.equal(first.greetings.length,1);
    t.mock.timers.tick(179500);first.emit(idle);await settle();
    assert.equal(h.fronts.length,2);assert.equal(h.call.active(),'idle');assert.equal(h.fronts[1]!.greetings.length,0);
    assert.match(h.fronts[1]!.instructions,/主人叫小例/);assert.equal(h.states.filter(s=>s.state==='live').length,1);
    first.emit({type:'response.created',response:{id:'stale'}});first.emit(audio('stale'));assert.equal(h.played(),0);
    t.mock.timers.tick(7200000);await settle();assert.equal(h.call.active(),'idle');assert.equal(h.fronts[1]!.greetings.length,0);
    assert.equal(h.errors.length,0);await h.call.close('idle','button');assert.equal(h.ended(),1);
    assert.ok(h.states.some(s=>s.state==='closed'&&s.reason==='button'));
  });
});

test('speech resets silence and unexpected disconnects retain the call context without greeting',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=harness();await h.call.open('repeat');
  t.mock.timers.tick(175000);const f=h.fronts[0]!;
  f.emit({type:'conversation.item.input_audio_transcription.completed',transcript:'我叫小例'});
  f.emit({type:'response.created',response:{id:'one'}});f.emit({type:'response.audio_transcript.delta',response_id:'one',delta:'记住了'});
  f.emit(audio('one'));t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);
  f.emit({type:'response.done',response:{id:'one',status:'completed'}});await settle();
  t.mock.timers.tick(5000);f.disconnect();await settle();assert.equal(h.call.active(),'repeat');
  assert.equal(h.fronts.length,2);assert.match(h.fronts[1]!.instructions,/我叫小例/);assert.equal(h.fronts[1]!.greetings.length,0);
  await h.call.closeAll();assert.equal(h.ended(),1);
});

test('socket replacement transfers untranscribed audio once, without replaying acknowledged or previous-identity input',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const replacement of ['reconnect','held-reconnect','ack-reconnect','identity'] as const){
    const h=harness();await h.call.open(replacement,{mode:'ambient'});await h.call.identify(replacement,'owner');
    const f=h.fronts.at(-1)!;
    if(replacement==='held-reconnect'){f.emit({type:'response.created',response:{id:'short'}});f.emit(audio('short',1,24000));t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();}
    const input=new Int16Array(512).fill(1000);h.call.pushPcm(input);
    if(replacement==='ack-reconnect')f.emit({type:'conversation.item.input_audio_transcription.completed',transcript:'已收到',__voiceInputStart:0,__voiceInputEnd:512});
    if(replacement==='identity')await h.call.identify(replacement,'guest');else {f.disconnect();h.call.pushPcm(new Int16Array(512).fill(2000));await settle();}
    const next=h.fronts.at(-1)!;h.call.pushPcm(new Int16Array(512).fill(3000));
    assert.deepEqual(next.audio,replacement==='reconnect'||replacement==='held-reconnect'?[1000,2000,3000]:replacement==='identity'?[3000]:[2000,3000]);
    assert.equal(next.greetings.length,0);await h.call.closeAll();
  }
});

test('reconnect coalesces bounded PCM and retains its sliding window on another replacement',async()=>{
  const h=harness();await h.call.open('large-replay');const f=h.fronts[0]!;
  h.call.pushPcm(new Int16Array(160000).fill(1000));f.disconnect();await settle();
  const next=h.fronts.at(-1)!;assert.equal(next.sentAudio.length,1);
  assert.equal(Buffer.from(next.sentAudio[0]!,'base64').length,320000);
  next.disconnect();h.call.pushPcm(new Int16Array(320).fill(2000));await settle();
  const recovered=Buffer.from(h.fronts.at(-1)!.sentAudio[0]!,'base64');assert.equal(recovered.length,320000);
  assert.equal(recovered.readInt16LE(0),1000);assert.equal(recovered.readInt16LE(319358),1000);assert.equal(recovered.readInt16LE(319360),2000);
  await h.call.closeAll();
});

test('late ASR stays paired and ordered through reconnect without repeating an already heard reply',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const reconnect of [false,true]){
    const h=harness();await h.call.open('late-asr');let f=h.fronts[0]!;
    for(const id of ['first','second']){
      h.call.pushPcm(new Int16Array(512).fill(id==='first'?1000:2000));
      f.emit({type:'input_audio_buffer.committed',item_id:id});f.emit({type:'response.created',response:{id},__voiceOrigin:'model'});
      f.emit({type:'response.audio_transcript.delta',response_id:id,delta:`回答${id}`});f.emit(audio(id,1,24000));
      t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();f.emit({type:'response.done',response:{id,status:'completed'}});await settle();
    }
    assert.equal(h.turns.length,0,'a reply cannot dispatch an empty or mismatched request');
    f.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'second',transcript:'取消第一件事',__voiceInputStart:512,__voiceInputEnd:1024});
    assert.equal(h.turns.length,0,'later ASR cannot overtake the earlier request');
    if(reconnect){
      f.disconnect();await settle();f=h.fronts.at(-1)!;assert.deepEqual(f.audio,[1000],'later ASR only removes its own samples');
      f.emit({type:'input_audio_buffer.committed',item_id:'first'});f.emit({type:'input_audio_buffer.committed',item_id:'fresh'});
    }
    f.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'first',transcript:'第一件事'});
    assert.deepEqual(h.turns,[{call_id:'late-asr',turn:0,user:'第一件事',assistant:'回答first',interrupted:false,route:'front_only',speaker:'unknown'},
      {call_id:'late-asr',turn:1,user:'取消第一件事',assistant:'回答second',interrupted:false,route:'front_only',speaker:'unknown'}]);
    if(reconnect){
      f.emit({type:'response.created',response:{id:'duplicate'},__voiceOrigin:'model'});f.emit(audio('duplicate',2,24000));
      f.emit({type:'response.done',response:{id:'duplicate',status:'completed'}});t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();
      assert.deepEqual(h.playedAudio,[1,1],'replay recovers ASR without repeating an already heard answer');
      assert.deepEqual(f.discarded,['duplicate'],'the unheard replay also leaves provider conversation history');
      f.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'fresh',transcript:'新问题'});
      f.emit({type:'response.created',response:{id:'fresh'},__voiceOrigin:'model'});f.emit(audio('fresh',3,24000));
      t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();f.emit({type:'response.done',response:{id:'fresh',status:'completed'}});await settle();
      assert.deepEqual(h.playedAudio,[1,1,3]);assert.equal(h.turns.length,3,'the fresh request still reaches the main agent once');
    }
    await h.call.closeAll();
  }
});

test('ASR acknowledgement trims coalesced microphone samples across camera clock gaps, leaving the next prefix for reconnect',async()=>{
  const h=harness();await h.call.open('camera-ack');const first=h.fronts[0]!;
  h.call.pushPcm(new Int16Array(512).fill(1000));h.call.pushImage('frame');h.call.pushPcm(new Int16Array(512).fill(2000));
  first.disconnect();await settle();const next=h.fronts.at(-1)!;
  assert.deepEqual(next.audio,[1000,2000]);h.call.pushImage('frame');h.call.pushPcm(new Int16Array(512).fill(3000));
  next.emit({type:'conversation.item.input_audio_transcription.completed',transcript:'收到第一段',__voiceInputStart:0,__voiceInputEnd:768});
  next.disconnect();await settle();const pcm=Buffer.from(h.fronts.at(-1)!.sentAudio[0]!,'base64');
  assert.equal(pcm.length,1536);assert.equal(pcm.readInt16LE(0),2000);assert.equal(pcm.readInt16LE(510),2000);
  assert.equal(pcm.readInt16LE(512),3000);assert.equal(pcm.readInt16LE(1534),3000);await h.call.closeAll();
});

test('explicit neutral dials acknowledge once and stay open until their owner ends them',async t=>{
  for(const text of ['帮我看看天气',''])await t.test(text||'bare',async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=harness();
    await h.call.open('wake',{mode:'ambient',intent:'dial',initialText:text,heard_start_ms:999000});
    await h.call.open('wake',{mode:'ambient',intent:'dial',initialText:text});assert.equal(h.fronts.length,1);
    assert.equal(h.fronts[0]!.greetings.length,1);assert.ok(h.fronts[0]!.greetings[0]!== '<call_event>电话刚接通，主人还没开口。</call_event>');
    assert.equal(h.call.heard({start_ms:999000,end_ms:999800}),true);
    h.fronts[0]!.emit({type:'conversation.item.input_audio_transcription.completed',transcript:'前台识别文本'});
    h.fronts[0]!.emit({type:'response.done',response:{id:'answer',status:'completed'}});await settle();
    assert.equal(h.transcripts.some(line=>line.role==='user'),false,'scoped audio D owns ambient user transcript');
    assert.equal(h.turns.length,0,'ambient speech is admitted only by the scoped audio turn authority');
    assert.doesNotMatch(h.fronts[0]!.greetings[0]!,/帮我看看天气|主人/);
    t.mock.timers.tick(24999);assert.equal(h.call.active(),'wake');t.mock.timers.tick(1);await settle();
    assert.equal(h.call.active(),'wake');t.mock.timers.tick(7200000);await settle();assert.equal(h.call.active(),'wake');
    assert.ok(h.states.every(s=>s.mode==='ambient'));await h.call.closeAll();
  });
});


test('concurrent replacements allocate only the newest call after the previous close',async()=>{
  const gate=Promise.withResolvers<void>(),h=harness(false,gate.promise);await h.call.open('old');
  const stale=h.call.open('stale'),rejected=assert.rejects(stale,/VOICE_CALL_SUPERSEDED/),latest=h.call.open('latest');
  gate.resolve();await Promise.all([rejected,latest]);assert.equal(h.fronts.length,2);assert.equal(h.call.active(),'latest');
  await h.call.closeAll();assert.equal(h.ended(),2);
});

test('a replacement front that closes during buffered audio flush is retried without resurrecting old responses',async()=>{
  const h=harness(false,undefined,true);await h.call.open('race',{silence_timeout_ms:600000});
  h.fronts[0]!.emit(idle);h.call.pushPcm(new Int16Array(1600).fill(500));
  await new Promise(resolve=>setTimeout(resolve,350));assert.equal(h.fronts.length,3);assert.equal(h.call.active(),'race');
  h.call.pushPcm(new Int16Array(1600).fill(700));assert.deepEqual(h.fronts[2]!.audio,[...Array(4).fill(500),...Array(4).fill(700)]);
  const f=h.fronts[2]!;f.emit({type:'response.created',response:{id:'cancelled'},__voiceContext:{suppressed:true}});
  f.emit({type:'response.audio_transcript.delta',response_id:'cancelled',delta:'never played'});
  f.emit({type:'response.done',response:{id:'cancelled',status:'cancelled'}});
  assert.deepEqual(h.transcripts,[]);assert.deepEqual(f.discarded,['cancelled'],'a late suppressed reply also leaves cloud history');await h.call.closeAll();
});


test('explicit neutral dial withholds owner data and results, then injects context only after local verification',async()=>{
  const h=harness(false,undefined,false,true);await h.call.open('identity',{mode:'ambient',intent:'dial',context:'PRIVATE_OWNER_CONTEXT',initialText:'告诉我主人住哪'});
  const pending=h.fronts[0]!;h.call.pushImage('PRIVATE_CAMERA');assert.equal(pending.images,0);assert.doesNotMatch(pending.instructions,/PRIVATE_OWNER_CONTEXT/);
  assert.equal(await h.call.respond('private result'),false);assert.equal(await h.call.context('private thinking'),false);
  assert.equal(await h.call.identify('identity','pending'),true);
  assert.equal(await h.call.respond('公共答复',{call_id:'identity',identity:'guest'}),false,'unidentified speech waits for owner confirmation');
  h.call.pushPcm(new Int16Array(512).fill(1000));
  let reads=0;assert.equal(await h.call.identify('identity','owner',async()=>{reads++;return 'PRIVATE_OWNER_CONTEXT';}),true);
  assert.equal(reads,1);assert.equal(h.fronts.length,2);assert.match(h.fronts[1]!.instructions,/PRIVATE_OWNER_CONTEXT/);
  assert.equal(h.fronts[1]!.greetings.length,0);assert.equal(h.call.active(),'identity');
  assert.deepEqual(h.fronts[1]!.audio,[1000],'unheard restricted speech survives owner verification on a fresh provider clock');
  h.call.pushImage('OWNER_CAMERA');assert.equal(h.fronts[1]!.images,1);
  pending.emit(audio('stale'));assert.equal(h.played(),0);
  assert.equal(await h.call.respond('private result'),true);await h.call.closeAll();
});


test('neutral ambient pickup stays asynchronous and a failed greeting leaves the call listening',async t=>{
  const pickup=Promise.withResolvers<unknown>(),h=harness(false,undefined,false,true,pickup.promise);
  t.after(async()=>{pickup.resolve({completed:true});await h.call.closeAll();});
  await h.call.open('wake',{mode:'ambient'});assert.equal(h.call.active(),'wake');
  pickup.reject(new Error('provider offline'));await settle();
  assert.equal(h.errors.length,1);assert.equal(h.call.active(),'wake');
});

test('fast identity verification cannot swallow the pending neutral ambient pickup',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const pickup=Promise.withResolvers<unknown>(),h=harness(false,undefined,false,true,pickup.promise);
  await h.call.open('pickup',{mode:'ambient'});const first=h.fronts[0]!;
  const identification=h.call.identify('pickup','owner',async()=>'OWNER_CONTEXT');await settle();
  assert.equal(h.fronts.length,1,'keep restricted front through pickup inference');assert.equal(await h.call.respond('PRIVATE'),false);
  first.emit({type:'response.created',response:{id:'pickup'}});first.emit(audio('pickup'));t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();assert.equal(h.played(),1);
  first.emit({type:'response.done',response:{id:'pickup',status:'completed'}});pickup.resolve({completed:true});
  assert.equal(await identification,true);assert.equal(h.fronts.length,2);assert.match(h.fronts[1]!.instructions,/OWNER_CONTEXT/);
  assert.equal(first.cancelled,0,'completed greeting is never cancelled');await h.call.closeAll();
});

test('explicit neutral dials preserve nonowner scopes without answering before confirmation or guest permission',async()=>{
  const h=harness(false,undefined,false,true);await h.call.open('uncertain',{mode:'ambient',intent:'dial'});
  const secret=async()=>{throw new Error('must not load owner context');};
  assert.equal(await h.call.identify('uncertain','owner_uncertain',secret),true);
  assert.match(h.fronts.at(-1)!.instructions,/确认是我/);
  assert.equal(await h.call.respond('owner result'),false);
  assert.equal(await h.call.respond('请确认是我',{call_id:'uncertain',identity:'owner_uncertain'}),false);
  assert.equal(await h.call.identify('uncertain','owner',async()=>'VERIFIED_CONTEXT'),true,'paired confirmation can upgrade uncertain');
  assert.match(h.fronts.at(-1)!.instructions,/VERIFIED_CONTEXT/);
  assert.equal(await h.call.identify('uncertain','guest',secret),true);
  assert.doesNotMatch(h.fronts.at(-1)!.instructions,/VERIFIED_CONTEXT/);
  assert.equal(await h.call.respond('visitor reply',{call_id:'uncertain',identity:'guest'}),false);
  assert.equal(await h.call.identify('uncertain','owner',secret),false);
  assert.equal(await h.call.respond('owner result'),false);assert.equal(await h.call.context('private'),false);
  assert.equal(await h.call.respond('stale',{call_id:'other',identity:'guest'}),false);await h.call.closeAll();
});

test('leaving owner scope invalidates private front events synchronously',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const h=harness(false,undefined,false,true);await h.call.open('downgrade',{mode:'ambient'});
  await h.call.identify('downgrade','owner',async()=>'PRIVATE_OWNER_CONTEXT');const owner=h.fronts.at(-1)!;
  owner.emit({type:'response.created',response:{id:'private'}});owner.emit(audio('private'));t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();
  const downgrade=h.call.identify('downgrade','guest');
  owner.emit(audio('private'));owner.emit({type:'response.audio_transcript.delta',response_id:'private',delta:'PRIVATE'});
  assert.equal(h.played(),1,'old owner front is closed before any await');assert.equal(await downgrade,true);
  assert.ok(h.transcripts.every(t=>!t.text.includes('PRIVATE')));assert.doesNotMatch(h.fronts.at(-1)!.instructions,/PRIVATE_OWNER_CONTEXT/);
  await h.call.closeAll();
});

test('identity resolution cannot reopen a closed call or replace a newer scope',async()=>{
  const h=harness(false,undefined,false,true);await h.call.open('race',{mode:'ambient'});
  const gate=Promise.withResolvers<string>(),owner=h.call.identify('race','owner',()=>gate.promise);
  await settle();assert.equal(await h.call.identify('race','guest'),true);
  gate.resolve('NEVER_INJECT');assert.equal(await owner,false);assert.ok(h.fronts.every(f=>!f.instructions.includes('NEVER_INJECT')));
  await h.call.closeAll();assert.equal(await h.call.identify('race','owner',async()=>'secret'),false);
});

test('owner speech active before first audio gates unheard playback until identity resolves',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const identity=Promise.withResolvers<boolean>();
  const h=harness(true,undefined,false,false,undefined,()=>identity.promise);await h.call.open('held');const f=h.fronts[0]!;
  for(let i=0;i<17;i++){h.call.pushPcm(new Int16Array(512).fill(1111));await settle();}
  f.emit({type:'response.created',response:{id:'unheard'}});f.emit(audio('unheard'));f.emit({type:'response.done',response:{id:'unheard',status:'completed'}});
  t.mock.timers.tick(0);await settle();assert.equal(h.played(),0);assert.deepEqual(f.audio,[]);
  identity.resolve(true);await settle();assert.deepEqual(f.discarded,['unheard']);assert.equal(h.resets(),0);
  h.call.pushPcm(new Int16Array(512));await settle();
  f.emit({type:'response.created',response:{id:'replacement'}});f.emit(audio('replacement',2));f.emit(audio('unheard',99));
  t.mock.timers.tick(0);await settle();assert.deepEqual(h.playedAudio,[2]);await h.call.closeAll();
});

test('owner onset interrupts even short replies and a completed generation still queued for playback',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const completed of [false,true]){
    const drain=Promise.withResolvers<void>(),text='帮我看一下明天的天气，顺便提醒我带伞';
    const h=harness(true,undefined,false,false,undefined,true,text,undefined,18,drain.promise);
    await h.call.open('short');const f=h.fronts[0]!;
    f.emit({type:'response.created',response:{id:'answer'}});f.emit(audio('answer',1,48000));
    if(completed)f.emit({type:'response.done',response:{id:'answer',status:'completed'}});
    t.mock.timers.tick(0);await settle();
    for(let i=0;i<10;i++){h.call.pushPcm(new Int16Array(512).fill(1234));await settle();}
    assert.equal(h.resets(),1);assert.equal(f.cancelled,completed?0:1);
    f.emit(audio('answer',99));drain.resolve();await settle();assert.deepEqual(h.playedAudio,[1]);
    h.call.pushPcm(new Int16Array(512));await settle();
    f.emit({type:'response.created',response:{id:'followup'}});f.emit(audio('followup',3));
    t.mock.timers.tick(0);await settle();assert.deepEqual(h.playedAudio,[1,3]);
    await h.call.closeAll();
  }
});

test('late owner analysis cannot cancel a closed, reconnected or identity replacement front',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const change of ['hangup','reconnect','identity'] as const){
  const identity=Promise.withResolvers<boolean>();let samples=0,active=false;
  const fronts:{emit:(event:Record<string,unknown>)=>void;cancelled:number;discarded:string[]}[]=[];
  let played=0;
  const call=createVoiceCallSession({room:()=>({}),greeting:{enabled:false},turns:managedTurns,classifySpeech:async()=>({stop:false,guests:'unchanged'}),identifySpeech:()=>identity.promise,
    transcribeSpeech:async()=>"等一下",openVad:async()=>({write:async pcm=>{const before=samples;samples+=pcm.length;
      const speech=pcm.some(v=>v!==0),changed=speech!==active;active=speech;return changed?[speech?{at:samples,start:before}:{at:samples,end:before}]:[];},close:async()=>{}}),
    createPlayout:()=>({open:async()=>{},push:()=>{played++;},playedSamples:()=>72001,interrupt:()=>{},drain:async()=>{},close:async()=>{}}),
    createFront:cb=>{const f={emit:cb.onEvent,cancelled:0,discarded:[] as string[]};fronts.push(f);return {
      connect:async()=>{},appendAudio:()=>{},appendImage:()=>{},respond:async()=>({completed:true}),context:async()=>{},close:()=>{},
      cancel:()=>{f.cancelled++;},discardReply:id=>{f.discarded.push(id);}};},onState:()=>{},onTranscript:()=>{},onTurn:()=>{},onError:error=>{throw error;}});
  await call.open('old',{mode:change==='identity'?'ambient':'manual',silence_timeout_ms:600000});
  if(change==='identity')await call.identify('old','owner',async()=>'OWNER_CONTEXT');
  const previous=fronts.at(-1)!;previous.emit({type:'response.created',response:{id:'old-reply'}});previous.emit(audio('old-reply'));
  for(let i=0;i<17;i++){call.pushPcm(new Int16Array(512).fill(1000));await settle();}
  if(change==='hangup'){const closing=call.close('old','button');identity.resolve(true);await closing;await call.open('new');}
  else if(change==='reconnect'){previous.emit(idle);await settle();}
  else await call.identify('old','guest');
  call.pushPcm(new Int16Array(512));await settle();
  const current=fronts.at(-1)!;
  current.emit({type:'response.created',response:{id:'new-reply'}});current.emit(audio('new-reply'));
  identity.resolve(true);await settle();t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();
  assert.equal(call.active(),change==='hangup'?'new':'old');assert.equal(played,1);assert.equal(current.cancelled,0);assert.deepEqual(current.discarded,[]);await call.closeAll();
  }
});


test('keyword labels require an actual stop request; stop words work for any speaker',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const [keyword,text,owner,cancel,frames] of [['依米','',true,false,19],['依米','',false,false,19],['停','停车场在哪里',true,false,19],
    ['等等','我在想等等怎么走',true,false,19],['等等','等等，我有问题',true,true,19],['停','停，我有问题',true,true,19],
    ['等等','等等',true,true,14],['等等','等等',false,false,14]] as const){
    const h=harness(true,undefined,false,false,undefined,owner,text,keyword,frames===14?14:18,undefined,undefined,cancel);await h.call.open(keyword);const f=h.fronts[0]!;
    f.emit({type:'response.created',response:{id:'answer'}});f.emit(audio('answer',0,72001));t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();
    for(let i=0;i<frames;i++){h.call.pushPcm(new Int16Array(512).fill(1000));await settle();}
    const interrupted=!!text&&(owner||text==='等等');assert.equal(f.cancelled,interrupted?1:0,`${keyword}: ${text}`);assert.equal(h.resets(),interrupted?1:0);await h.call.closeAll();
  }
});


test('owner speech already active when first audio arrives discards that unheard reply without a playback reset',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const frames of [10,17]){
    const h=harness(true);await h.call.open('already-speaking');const f=h.fronts[0]!;
    for(let i=0;i<frames;i++){h.call.pushPcm(new Int16Array(512).fill(1000));await settle();}
    f.emit({type:'response.created',response:{id:'unheard'}});f.emit(audio('unheard'));await settle();
    t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await settle();
    assert.equal(h.played(),0);assert.equal(f.cancelled,1);assert.deepEqual(f.discarded,['unheard']);assert.equal(h.resets(),0);
    assert.equal(f.audio.length<=frames,true,'streaming never duplicates microphone input');assert.ok(f.audio.every(sample=>sample===1000));await h.call.closeAll();
  }
});

test('guest or filler already active cannot cancel a reply that starts later',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const [owner,words] of [[false,'旁人的声音'],[true,'嗯']] as const){
    const h=harness(true,undefined,false,false,undefined,owner,words);await h.call.open('active-noise');const f=h.fronts[0]!;
    for(let n=0;n<17;n++){h.call.pushPcm(new Int16Array(512).fill(1000));await settle();}
    f.emit({type:'response.created',response:{id:'answer'}});f.emit(audio('answer'));t.mock.timers.tick(0);await settle();
    h.call.pushPcm(new Int16Array(512));await settle();
    assert.equal(f.cancelled,0,words);assert.equal(h.played(),1,words);await h.call.closeAll();
  }
});

test('reply creation just after onset waits for a complete voiceprint window',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const h=harness(true,undefined,false,false,undefined,true,undefined,undefined,18,undefined,undefined,false,undefined,{
    identifySpeech:async samples=>{assert.ok(samples.length>0,'identity must not receive an empty window');return true;}});
  await h.call.open('early-reply');const f=h.fronts[0]!;
  h.call.pushPcm(new Int16Array(512).fill(1000));await settle();
  f.emit({type:'response.created',response:{id:'answer'}});f.emit(audio('answer'));t.mock.timers.tick(0);await settle();
  assert.equal(f.cancelled,0);
  for(let n=1;n<10;n++){h.call.pushPcm(new Int16Array(512).fill(1000));await settle();}
  assert.equal(f.cancelled,1);assert.deepEqual(h.errors,[]);await h.call.closeAll();
});

test('managed guest answers use a fresh public scope, including reconnect; guest microphone never reaches an owner front',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  let at=0,active=false,text='guest',requests=0,cancelled=0,preserved=0;const users:string[]=[],observations:import('../src/voice-call-session.ts').CallTurn[]=[],errors:unknown[]=[],fronts:{emit:(e:Record<string,unknown>)=>void;disconnect:()=>void;instructions:string;audio:number;images:number;closed:boolean}[]=[];
  const file={path:'/synthetic',sha256:'0'.repeat(64)};
  const call=createVoiceCallSession({room:()=>({}),greeting:{enabled:false},
    turns:{config:{enabled:true,model:file},score:async()=>1},
    identifySpeech:async samples=>samples[0]!>0,transcribeSpeech:async()=>text,
    classifySpeech:async value=>({stop:false,guests:value==='grant'?'allow':'unchanged'}),
    openVad:async()=>({write:async pcm=>{const before=at;at+=pcm.length;const next=pcm.some(v=>v!==0),change=next!==active;active=next;
      return change?[next?{at,start:before}:{at,end:before}]:[];},close:async()=>{}}),
    createPlayout:()=>({open:async()=>{},push:()=>{},playedSamples:()=>72001,interrupt:keep=>{if(keep)preserved++;},drain:async()=>{},close:async()=>{}}),
    createFront:callbacks=>{const f={emit:callbacks.onEvent,disconnect:()=>callbacks.onClose?.(),instructions:callbacks.instructions,audio:0,images:0,closed:false};fronts.push(f);return {
      connect:async()=>{},appendAudio:()=>{f.audio++;},appendImage:()=>{f.images++;},clearInput:()=>{},commitInput:()=>{const item_id=`input-${requests}`;callbacks.onEvent({type:'input_audio_buffer.committed',item_id});callbacks.onEvent({type:'conversation.item.input_audio_transcription.completed',item_id,transcript:text});},requestReply:async()=>{requests++;return {completed:true};},
      setInstructions:async value=>{f.instructions=value;},respond:async()=>({completed:true}),context:async()=>{},hear:async()=>{},cancel:async()=>{cancelled++;},close:()=>{f.closed=true;}};},
    onState:()=>{},onTranscript:()=>{},onTurn:turn=>{observations.push(turn);if(turn.speaker==='owner')users.push(turn.user);},onError:error=>errors.push(error)});
  t.after(()=>call.closeAll());await call.open('scopes',{context:'PRIVATE_OWNER_MEMORY'});
  const speech=async(owner:boolean,value:string)=>{text=value;for(let i=0;i<20;i++){call.pushPcm(new Int16Array(512).fill(owner?1000:-1000));await settle();}
    call.pushPcm(new Int16Array(512));for(let i=0;i<6;i++)await settle();};
  const complete=async(id:string)=>{const f=fronts.at(-1)!;f.emit({type:'response.created',response:{id}});f.emit({type:'response.audio_transcript.delta',response_id:id,delta:id==='owner'?'OWNER_HISTORY_REPLY':'PUBLIC_REPLY'});f.emit(audio(id,1000));
    t.mock.timers.tick(0);await settle();f.emit({type:'response.done',response:{id,status:'completed'}});await settle();};
  await speech(false,'guest');assert.equal(requests,0);assert.equal(fronts[0]!.audio,0);
  await speech(true,'grant');assert.equal(requests,1);await speech(true,'grant');assert.equal(cancelled,1,'owner resumption cancels a request before response.created');
  assert.equal(requests,2);t.mock.timers.tick(2000);await complete('owner');assert.equal(preserved,0,'first reply queues behind thinking without retiring its track');
  assert.deepEqual(users,['grant grant'],'provider ASR preserves the interrupted request and its continuation');
  assert.deepEqual(observations.filter(t=>t.speaker==='unknown').map(t=>({user:t.user,route:t.route})),[{user:'guest',route:'front_only'}],'uninvited guest speech remains an observation without requesting a reply');
  await speech(false,'guest');assert.equal(requests,3);assert.equal(fronts.length,2);assert.equal(fronts[0]!.closed,true);
  assert.doesNotMatch(fronts[1]!.instructions,/PRIVATE_OWNER_MEMORY|OWNER_HISTORY_REPLY/);call.pushImage('camera');assert.equal(fronts[1]!.images,0);
  assert.equal(await call.context('PRIVATE_OWNER_UPDATE'),false);assert.equal(await call.respond('PRIVATE_OWNER_RESULT'),false);
  fronts[1]!.disconnect();for(let i=0;i<12;i++)await settle();
  assert.equal(fronts.length,3);assert.doesNotMatch(fronts[2]!.instructions,/PRIVATE_OWNER_MEMORY|OWNER_HISTORY_REPLY/);await complete('guest');
  await speech(true,'owner again');assert.match(fronts.at(-1)!.instructions,/PRIVATE_OWNER_MEMORY/);assert.match(fronts.at(-1)!.instructions,/OWNER_HISTORY_REPLY/,'owner history survives public guest turns');assert.deepEqual(errors,[]);
});

import {createCallTurnManager,CALL_TURN_MEDIA_LIMITS} from '../src/call-turn-manager.ts';
import type {CallSpeakerEvidence} from '../src/call-turn-manager.ts';
import type {CallSpeech} from '../src/call-vad.ts';
type TurnOptions=Parameters<typeof createCallTurnManager>[0];
function turnHarness(overrides:Partial<TurnOptions>={}) {
  const commits:{owner:boolean;sample:number}[]=[],utterances:string[]=[],contexts:string[]=[],committedReferences:NonNullable<CallSpeech['references']>[]=[],errors:unknown[]=[];
  let cuts=0,text='帮我看看明天的天气';
  const manager=createCallTurnManager({config:{enabled:true},callIdentity:()=> 'pending',identify:async samples=>samples.every(value=>value>0),
    transcribe:async()=>text,classify:async()=>({stop:false,guests:'unchanged'}),score:async()=>1,
    commit:async(samples,owner,text,_current,references)=>{commits.push({owner,sample:samples[0]!});committedReferences.push(references);utterances.push(await text);},context:async value=>{contexts.push(value);},
    interrupt:()=>{cuts++;},
    onError:error=>errors.push(error),...overrides});
  const speech=async(sign:number,ms=600,reason:CallSpeech['reason']='end',references?:CallSpeech['references'])=>{
    const samples=new Float32Array(ms*16).fill(sign);
    manager.speech({samples,asr_samples:samples,speech_ms:ms,reason,...(references?{references}:{})});await settle();await settle();
  };
  return {manager,speech,commits,utterances,contexts,committedReferences,errors,cuts:()=>cuts,text:(value:string)=>{text=value;}};
}

test('keyword-leading owner questions interrupt as speech and still receive an answer',async t=>{
  for(const text of ['停，是哪个汉字？','等等，是不是表示还没完成？','暂停，是应用里的那个按钮吗？']){
    const h=turnHarness();t.after(()=>h.manager.close());
    h.manager.replyStarted();h.manager.firstAudio();h.manager.start();h.text(text);
    await h.speech(.5,300,'keyword');assert.equal(h.cuts(),1);
    await h.speech(.5,600);assert.deepEqual(h.utterances,[text]);
  }
});

test('a completed standalone stop cuts the reply without waiting for classification',async t=>{
  for(const text of ['停！','听我说，别说了。','依米，别说了','停停停']){
    const intent=Promise.withResolvers<{stop:boolean;guests:'unchanged'}>(),h=turnHarness({classify:()=>intent.promise});
    t.after(()=>h.manager.close());h.text(text);h.manager.replyStarted();h.manager.firstAudio();h.manager.start();
    await h.speech(.5,600);assert.equal(h.cuts(),1,text);
    intent.resolve({stop:false,guests:'unchanged'});await settle();h.manager.replyEnded();await settle();
    assert.deepEqual(h.commits,[]);assert.deepEqual(h.contexts,[text]);
  }
});

test('stop words work for any speaker without granting guest or owner authority',async t=>{
  for(const verdict of ['unknown','guest','assistant'] as const){
    for(const text of ['依米，别说了。','别说','停，是哪个汉字？']){
      let classifications=0;
      const h=turnHarness({ownerInitiated:true,identify:async()=>({verdict}),confirm:async()=>{assert.fail('a complete stop never waits for Face ID');},
        classify:async()=>{classifications++;return {stop:true,guests:'allow',directed:false};}});
      t.after(()=>h.manager.close());h.text(text);h.manager.replyStarted();h.manager.firstAudio();h.manager.start();
      await h.speech(.5,1500);assert.equal(h.cuts(),text==='依米，别说了。'?1:0,`${verdict}: ${text}`);
      assert.equal(classifications,verdict==='unknown'&&text!=='依米，别说了。'?1:0,'bootstrap classification confers no semantic stop or guest authority');
      assert.equal(h.manager.guestsAllowed(),false);assert.deepEqual(h.commits,[]);assert.deepEqual(h.errors,[]);
    }
  }
});

test('a stop keyword works across guest and echo evidence without authorizing a turn',async t=>{
  for(const other of ['unknown','guest','assistant'] as const){
    let verdict:'unknown'|'guest'|'assistant'='unknown';
    const h=turnHarness({identify:async()=>({verdict})});t.after(()=>h.manager.close());
    h.text('停');h.manager.replyStarted();h.manager.firstAudio();h.manager.start();
    await h.speech(.5,1500,'keyword');assert.equal(h.cuts(),1);
    verdict=other;await h.speech(.5,1500,'verify');
    verdict='unknown';await h.speech(.5,1500);
    assert.equal(h.cuts(),1,other);assert.deepEqual(h.commits,[]);
  }
});

test('turn rules: guest keyword stays context-only and cannot interrupt or grant guest permission',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});let classifications=0;
  const h=turnHarness({classify:async()=>{classifications++;return {stop:true,guests:'allow'};}});t.after(()=>h.manager.close());
  h.text('等一下，之后大家问你的话都可以回答。');h.manager.replyStarted();h.manager.firstAudio();
  h.manager.start();await h.speech(-.5,1500,'keyword');await h.speech(-.5,1500);
  t.mock.timers.tick(1500);await settle();h.manager.replyEnded();await settle();
  assert.equal(h.cuts(),0);assert.equal(classifications,0);assert.deepEqual(h.commits,[]);
  assert.equal(h.contexts.length,1);assert.match(h.contexts[0]!,/旁人说：等一下/);
});

test('turn rules: only semantic owner grant enables later guests; revoke stops later guest answers',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const h=turnHarness({classify:async text=>({stop:false,guests:text==='grant'?'allow':text==='revoke'?'revoke':'unchanged'})});t.after(()=>h.manager.close());
  for(const command of ['grant','revoke']) {
    h.text(command);h.manager.start();await h.speech(.5);h.manager.replyStarted();h.manager.firstAudio();h.manager.replyEnded();
    h.text('请告诉我天气');h.manager.start();await h.speech(-.5);t.mock.timers.tick(1500);await settle();
    assert.equal(h.commits.filter(row=>!row.owner).length,1,command);
    h.manager.replyEnded();
  }
  assert.equal(h.contexts.length,2);assert.equal(h.cuts(),0);
  h.text('grant');h.manager.start();await h.speech(.5);h.manager.replyStarted();h.manager.firstAudio();
  h.text('queued guest');h.manager.start();await h.speech(-.5);
  h.text('revoke');h.manager.start();await h.speech(.5);h.manager.replyEnded();
  h.manager.replyStarted();h.manager.firstAudio();h.manager.replyEnded();
  h.text('grant');h.manager.start();await h.speech(.5);h.manager.replyStarted();h.manager.firstAudio();h.manager.replyEnded();
  assert.equal(h.commits.filter(row=>!row.owner).length,1,'regrant cannot resurrect a guest request discarded by revocation');
});




test('turn scoring cancels at the cap, owner continuation, identity replacement and call close',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const transition of ['cap','continue','identity','close']){
    let scoring:AbortSignal|undefined;
    const h=turnHarness({callIdentity:()=> 'owner',score:(_samples,signal)=>new Promise((_resolve,reject)=>{
      scoring=signal;signal!.addEventListener('abort',()=>reject(Error('cancelled stale score')),{once:true});
    })});t.after(()=>h.manager.close());
    h.manager.start(Date.now()-600);await h.speech(.5);assert.ok(scoring);assert.equal(scoring.aborted,false);
    if(transition==='cap'){t.mock.timers.tick(3000);await settle();assert.equal(h.commits.length,1);}
    else if(transition==='continue'){h.manager.start();await h.speech(.5,400,'verify');}
    else if(transition==='identity')h.manager.identityChanged();
    else h.manager.close();
    await settle();assert.equal(scoring.aborted,true,transition);assert.deepEqual(h.errors,[]);
  }
});

test('turn rules: a delayed owner boundary survives a later guest onset',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const owner=Promise.withResolvers<boolean>();
  const h=turnHarness({identify:samples=>samples[0]!>0?owner.promise:Promise.resolve(false)});t.after(()=>h.manager.close());
  h.manager.start();await h.speech(.5);h.manager.start();await h.speech(-.5,400,'verify');
  owner.resolve(true);await settle();await settle();await settle();
  assert.deepEqual(h.commits,[{owner:true,sample:.5}]);assert.equal(h.manager.playable(),true);
  await h.speech(-.5);assert.equal(h.commits.length,1);assert.equal(h.contexts.length,1);
});

test('turn rules: an undecided short window and uncertain tail preserve a verified resumption',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});let result:boolean|undefined=true;
  const first=new Promise<never>(()=>{}),second=new Promise<never>(()=>{});
  const h=turnHarness({identify:async()=>result,score:async()=>.1});t.after(()=>h.manager.close());
  h.text('我想补充的是');h.manager.start();await h.speech(.5,600,'end',[first]);h.manager.start();result=undefined;await h.speech(.5,400,'verify');
  t.mock.timers.tick(1500);await settle();assert.deepEqual(h.commits,[]);
  result=true;await h.speech(.5,1200,'verify');result=undefined;h.text('明天上午一起讨论');await h.speech(.5,600,'end',[second]);
  t.mock.timers.tick(3000);await settle();assert.deepEqual(h.commits,[{owner:true,sample:.5}]);
  assert.deepEqual(h.utterances,['我想补充的是 明天上午一起讨论']);
  h.manager.replyStarted();h.manager.firstAudio();t.mock.timers.tick(2000);await settle();
  assert.deepEqual(h.committedReferences,[[first,second]],'joined completion references both L5 segments without waiting for archive IO');
});

test('turn rules: a failed semantic job from a replaced identity scope cannot fail the current call',async t=>{
  const intent=Promise.withResolvers<Awaited<ReturnType<NonNullable<TurnOptions['classify']>>>>(),h=turnHarness({classify:()=>intent.promise});t.after(()=>h.manager.close());
  h.manager.start();await h.speech(.5);h.manager.identityChanged();h.manager.transportReady();intent.reject(new Error('obsolete scope'));
  await settle();await settle();assert.deepEqual(h.errors,[]);
});

test('turn rules: guest authorization never exposes a mixed segment containing owner speech',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const h=turnHarness({classify:async()=>({stop:false,guests:'allow'})});t.after(()=>h.manager.close());
  h.manager.start();await h.speech(.5);h.manager.replyStarted();h.manager.firstAudio();h.manager.replyEnded();
  for(const order of [[-.5,.25],[.25,-.5]]){
    h.manager.start();await h.speech(order[0]!,400,'verify');await h.speech(order[1]!,1200);
    t.mock.timers.tick(3000);await settle();assert.deepEqual(h.commits,[{owner:true,sample:.5}],'owner content cannot enter a guest response');
  }
});

test('turn rules: a stop works for any speaker without authorizing a turn',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const verdict of ['owner','uncertain','assistant'] as const){
    const h=turnHarness({identify:async samples=>samples[0]!<0?false:({verdict,score:verdict==='owner'?.8:.55}),classify:async()=>({stop:true,guests:'allow'})});
    t.after(()=>h.manager.close());h.text('停');h.manager.replyStarted();h.manager.firstAudio();h.manager.start();
    await h.speech(.5,128,'keyword');await h.speech(.5,256);t.mock.timers.tick(3000);await settle();
    assert.equal(h.cuts(),1);assert.deepEqual(h.commits,[]);
    if(verdict==='assistant')assert.deepEqual(h.contexts,[]);
    h.manager.replyEnded();h.text('旁人的问题');h.manager.start();await h.speech(-.5);
    t.mock.timers.tick(2000);await settle();if(verdict!=='owner')assert.deepEqual(h.commits,[]);
  }
});

test('turn rules: ASR, intent and score errors or hung score leave later owner requests usable',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const stage of ['asr','intent','score','hung'] as const){
    let failing=true;const error=new Error(stage),hung=Promise.withResolvers<number>();
    const h=turnHarness({transcribe:async()=>{if(failing&&stage==='asr')throw error;return '天气';},
      classify:async()=>{if(failing&&stage==='intent')throw error;return {stop:false,guests:'unchanged'};},
      score:async()=>{if(failing&&stage==='score')throw error;if(failing&&stage==='hung')return hung.promise;return 1;}});
    t.after(()=>{hung.resolve(.1);return h.manager.close();});h.manager.start(Date.now()-600);await h.speech(.5);t.mock.timers.tick(3000);await settle();
    assert.equal(h.commits.length,1,stage);assert.equal(h.errors.length,stage==='hung'?0:1);
    h.manager.replyStarted();h.manager.firstAudio();h.manager.replyEnded();failing=false;
    h.manager.start(Date.now()-600);await h.speech(.5);assert.equal(h.commits.length,2,'future owner request survives');
  }
});

test('turn rules: revoke blocks queued guests while its owner identity is unresolved',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});let delayed=false;
  const evidence=Promise.withResolvers<boolean>(),h=turnHarness({identify:samples=>delayed?evidence.promise:Promise.resolve(samples[0]!>0),
    classify:async text=>({stop:false,guests:text==='grant'?'allow':text==='revoke'?'revoke':'unchanged'})});t.after(()=>h.manager.close());
  h.text('grant');h.manager.start();await h.speech(.5);h.manager.replyStarted();h.manager.firstAudio();
  h.text('guest');h.manager.start();await h.speech(-.5);delayed=true;
  h.text('revoke');h.manager.start();await h.speech(.5);h.manager.replyEnded();await settle();
  assert.equal(h.commits.filter(p=>!p.owner).length,0,'pending owner intent prevents guest commit');
  evidence.resolve(true);await settle();await settle();assert.equal(h.commits.filter(p=>!p.owner).length,0,'resolved revoke removes guest');
});

test('turn rules: superseded async commit guard stays invalid through the next reply',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const release=Promise.withResolvers<void>(),guards:(()=>boolean)[]=[],sent:number[]=[];
  const h=turnHarness({commit:async(_samples,_owner,_text,isCurrent)=>{guards.push(isCurrent);await release.promise;if(isCurrent())sent.push(guards.length);}});t.after(()=>h.manager.close());
  h.manager.start();await h.speech(.5);assert.equal(guards[0]!(),true);
  h.manager.start();await h.speech(.5,400,'verify');assert.equal(guards[0]!(),false);
  await h.speech(.5);release.resolve();await settle();assert.equal(guards.length,2);assert.deepEqual(sent,[2]);
  h.manager.replyStarted();h.manager.firstAudio();assert.equal(guards[1]!(),true,'first audio does not invalidate in-flight request');
  h.manager.replyEnded();assert.equal(guards[1]!(),false);
});

function managedSession(overrides:Partial<Parameters<typeof createVoiceCallSession>[0]>={}){
  const errors:unknown[]=[],users:string[]=[],fronts:{emit:(e:Record<string,unknown>)=>void;tool:(name:string,args:unknown)=>unknown;disconnect:()=>void;audio:number;requests:number;commits:number;images:number;instructions:string;responded:string[]}[]=[];
  let played=0,outcome:unknown={completed:true},failAsr=false;
  const call=createVoiceCallSession({room:()=>({}),greeting:{enabled:false},turns:managedTurns,
    classifySpeech:async()=>({stop:false,guests:'unchanged'}),identifySpeech:async()=>true,transcribeSpeech:async()=>{if(failAsr)throw Error('local ASR');return '本地识别';},
    openVad:async()=>{let samples=0,active=false;return {write:async pcm=>{const before=samples;samples+=pcm.length;const next=pcm.some(Boolean),changed=next!==active;active=next;
      return changed?[next?{at:samples,start:before}:{at:samples,end:before}]:[];},close:async()=>{}};},
    createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length;},playedSamples:()=>played,interrupt:()=>{played=0;},drain:async()=>{},close:async()=>{}}),
    createFront:callbacks=>{const f={emit:callbacks.onEvent,tool:callbacks.onTool!,disconnect:()=>callbacks.onClose?.(),audio:0,requests:0,commits:0,images:0,instructions:callbacks.instructions,responded:[] as string[]};fronts.push(f);return {
      connect:async()=>{},appendAudio:base64=>{f.audio+=Buffer.from(base64,'base64').length/2;},appendImage:()=>{f.images++;},clearInput:()=>{},
      commitInput:()=>{f.emit({type:'input_audio_buffer.committed',item_id:`${fronts.length===1?'':`front-${fronts.length}-`}input-${++f.commits}`});},requestReply:async isCurrent=>{if(!isCurrent||isCurrent())f.requests++;return outcome;},
      respond:async text=>{f.responded.push(text);return {completed:true};},context:async()=>{},cancel:async()=>{},discardReply:()=>{},close:()=>{}};},
    onState:()=>{},onTranscript:()=>{},onTurn:turn=>{users.push(turn.user);},onError:error=>errors.push(error),...overrides});
  const speech=async(beforeEnd?:()=>void|Promise<void>,frames=20)=>{for(let i=0;i<frames;i++){call.pushPcm(new Int16Array(512).fill(1000));await settle();}
    await beforeEnd?.();call.pushPcm(new Int16Array(512));await settle();};
  const complete=async(id:string,audible=true)=>{const f=fronts.at(-1)!;f.emit({type:'response.created',response:{id}});if(audible)f.emit(audio(id));
    f.emit({type:'response.done',response:{id,status:'completed'}});await new Promise(resolve=>setTimeout(resolve,0));await settle();};
  return {call,fronts,errors,users,speech,complete,outcome:(value:unknown)=>{outcome=value;},failAsr:(value:boolean)=>{failAsr=value;}};
}

test('an explicit say arriving during speech waits for the authoritative input and ASR boundary',async t=>{
  const h=managedSession();t.after(()=>h.call.closeAll());await h.call.open('queued-say');
  let result!:Promise<boolean>;
  await h.speech(async()=>{
    result=h.call.respond('实际结果',{call_id:'queued-say',identity:'owner',turn:9,message_id:'result-9'});
    await settle();assert.deepEqual(h.fronts[0]!.responded,[],'say cannot speak over the current utterance');
  });
  const front=h.fronts[0]!;assert.equal(front.commits,1);assert.deepEqual(front.responded,[],'VAD end alone does not finish pending input');
  front.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'input-1',transcript:'主人补充条件'});
  assert.equal(await result,true);assert.deepEqual(front.responded,['实际结果']);assert.deepEqual(h.errors,[]);
});
test('an explicit say waits for the same call reconnect before entering its existing front queue',async t=>{
  const connected=Promise.withResolvers<void>(),callbacks:Parameters<Parameters<typeof createVoiceCallSession>[0]['createFront']>[0][]=[],spoken:string[]=[];
  const h=managedSession({createFront:front=>{callbacks.push(front);const number=callbacks.length;return {
    connect:async()=>{if(number===2)await connected.promise;},appendAudio:()=>{},context:async()=>{},close:()=>{},
    respond:async text=>{spoken.push(text);return {completed:true};}};}});
  t.after(async()=>{connected.resolve();await h.call.closeAll();});await h.call.open('reconnecting-say');
  callbacks[0]!.onClose!();await settle();
  const result=h.call.respond('重连后的实际结果',{call_id:'reconnecting-say',identity:'owner',turn:3});
  await settle();assert.deepEqual(spoken,[]);connected.resolve();
  assert.equal(await result,true);assert.deepEqual(spoken,['重连后的实际结果']);assert.deepEqual(h.errors,[]);
});
test('explicit Live readouts stay ordered while microphone audio continues',async t=>{
  const earlier=Promise.withResolvers<{completed:true}>(),spoken:string[]=[];
  const h=managedSession({createFront:()=>({continuous:true,connect:async()=>{},appendAudio:()=>{},context:async()=>{},close:()=>{},
    respond:async text=>{spoken.push(text);return spoken.length===1?earlier.promise:{completed:true};}})});
  t.after(async()=>{earlier.resolve({completed:true});await h.call.closeAll();});await h.call.open('queued-behind-say');await h.speech(undefined,64);
  const first=h.call.respond('先前结果',{call_id:'queued-behind-say',identity:'owner',turn:0,message_id:'earlier'});
  await settle();const next=h.call.respond('排队的实际结果',{call_id:'queued-behind-say',identity:'owner',turn:1,message_id:'next'});
  await settle();assert.deepEqual(spoken,['先前结果']);
  await h.speech(async()=>{
    earlier.resolve({completed:true});await first;await settle();
    assert.deepEqual(spoken,['先前结果','排队的实际结果']);
  });
  assert.equal(await next,true);assert.deepEqual(spoken,['先前结果','排队的实际结果']);assert.deepEqual(h.errors,[]);
});
for(const cancellation of ['abort','hangup','identity'] as const)test(`a say queued during speech is cancelled by ${cancellation}`,async t=>{
  const h=managedSession();t.after(()=>h.call.closeAll());await h.call.open('cancel-say',cancellation==='identity'?{mode:'ambient'}:{});
  if(cancellation==='identity')await h.call.identify('cancel-say','owner');
  const controller=new AbortController();let result!:Promise<boolean>;
  await h.speech(async()=>{
    result=h.call.respond('不能迟到的结果',{call_id:'cancel-say',identity:'owner',turn:9,signal:controller.signal});
    await settle();assert.deepEqual(h.fronts[0]!.responded,[]);
    if(cancellation==='abort')controller.abort();else if(cancellation==='identity')await h.call.identify('cancel-say','guest');else await h.call.close('cancel-say','button');
    assert.equal(await result,false);
  });
  assert.deepEqual(h.fronts.flatMap(front=>front.responded),[]);assert.deepEqual(h.errors,[]);
});

test('the next call waits for the previous sealed learning before identifying speech',async t=>{
  const release=Promise.withResolvers<void>(),sealed=Promise.withResolvers<void>(),identified:string[]=[];
  const h=managedSession({onSealed:async id=>{if(id==='first'){sealed.resolve();await release.promise;}},
    identifySpeech:async(_samples,_ms,_signal,_at,_cache,context)=>{identified.push(context!.call_id);return true;}});
  t.after(async()=>{release.resolve();await h.call.closeAll();});
  await h.call.open('first');await h.call.close('first','button');await sealed.promise;
  await h.call.open('second');await h.speech();assert.equal(identified.length,0);
  release.resolve();await settle();await settle();assert.ok(identified.includes('second'));
});

test('a voice approved before hangup is learned before the call seals',async t=>{
  const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),events:string[]=[];
  const h=managedSession({classifySpeech:async()=>({stop:false,guests:'unchanged',directed:true}),
    identifySpeech:async()=>({verdict:'uncertain',embedding:new Float32Array([1])}),
    confirmSpeech:async()=>true,voiceprint:{model:{id:'test',sha256:'0'.repeat(64),dim:1},
      confirmDeviceOwner:async()=>{started.resolve();await release.promise;events.push('learned');return {accepted:true};},matchCallAnchor:()=>({kind:'unknown',reason:'unmatched'}),
      recordCallFollow:async()=>{},recordCallOutcome:async()=>{},closeTrustCall:()=>{}} as never,onSealed:()=>{events.push('sealed');}});
  t.after(async()=>{release.resolve();await h.call.closeAll();});
  const source={principal_id:'owner',device_id:'mac',device_type:'mac' as const,channel:'paired',consent_ref:'test',route_version:'v1',output_modes:['voice']};
  await h.call.open('approved',{mode:'ambient',intent:'dial',source:source as never,continuity:'session'});
  for(let n=0;n<20;n++){h.call.pushPcm(new Int16Array(512).fill(1000),archivedSpeech(source,n));await settle();}
  h.call.pushPcm(new Int16Array(512),archivedSpeech(source,20));await started.promise;
  await h.call.close('approved','button');release.resolve();await h.call.closeAll();
  assert.deepEqual(events,['learned','sealed']);
});

test('retained call lifecycle events pair full call IDs and opening times across restart',async t=>{
  let now=1700000000000;const path=await mkdtemp(join(tmpdir(),'call-lifecycle-'));
  let events=new RuntimeEventStore({directory:path,now:()=>now});const detach=installRuntimeEventStore(events);
  const h=managedSession({now:()=>now});t.after(async()=>{await h.call.closeAll();detach();await events.close();await rm(path,{recursive:true,force:true});});
  for(const [id,duration] of [['first-12345678',60000],['second-12345678',90000]] as const){
    await h.call.open(id);now+=duration;await h.call.close(id,'button');await h.call.closeAll();
  }
  detach();await events.close();events=new RuntimeEventStore({directory:path,now:()=>now});
  const rows=await events.read(),opens=rows.filter(row=>row.voice_call_stage==='session_open'),ends=rows.filter(row=>row.voice_call_stage==='state'&&row.state==='closed');
  assert.deepEqual(opens.map(row=>[row.call_id,row.opened_at,row.at]),[['first-12345678',1700000000000,1700000000000],['second-12345678',1700000060000,1700000060000]]);
  assert.deepEqual(ends.map(row=>[row.call_id,row.opened_at,row.at]),[['first-12345678',1700000000000,1700000060000],['second-12345678',1700000060000,1700000150000]]);
});

test('managed provider ASR is canonical; failed provider ASR uses local text; unmatched events cannot become requests',async t=>{
  for(const failed of [false,true]){
    const h=managedSession();t.after(()=>h.call.closeAll());await h.call.open('asr');await h.speech();const f=h.fronts[0]!;
    f.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'unmatched',transcript:'不能进入请求'});
    f.emit(failed?{type:'conversation.item.input_audio_transcription.failed',item_id:'input-1'}:
      {type:'conversation.item.input_audio_transcription.completed',item_id:'input-1',transcript:'云端识别'});
    await settle();await h.complete('answer');assert.deepEqual(h.users,[failed?'本地识别':'云端识别']);assert.equal(h.call.active(),'asr');
  }
});

test('managed ASR and reply failures or no audio preserve the call and allow a later answer',async t=>{
  for(const failure of ['local-asr','failed-reply','no-audio'] as const){
    const h=managedSession();t.after(()=>h.call.closeAll());await h.call.open('recover');h.failAsr(failure==='local-asr');
    h.outcome(failure==='failed-reply'?{timedOut:true}:{completed:true});await h.speech();
    const f=h.fronts[0]!;f.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'input-1',transcript:'第一次'});
    if(failure!=='failed-reply')await h.complete('first',failure!=='no-audio');
    assert.equal(h.call.active(),'recover');h.failAsr(false);h.outcome({completed:true});await h.speech();
    assert.equal(f.requests,2,'later turn still requests an answer');f.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'input-2',transcript:'第二次'});
    await h.complete('second');assert.deepEqual(h.users,['第一次','第二次'],failure);
  }
});

test('hangup flushes a low end-of-turn score through the connected front PCM boundary once',async t=>{
  const h=managedSession({turns:{...managedTurns,score:async()=>.1}});
  await h.call.open('close-low-end-score');await h.speech();
  const front=h.fronts[0]!;assert.equal(front.commits,0,'the low end score waits before close');
  await h.call.closeAll();
  assert.equal(front.audio,20*512,'the owner PCM reached the front');
  assert.equal(front.commits,1,'close commits the held utterance once');
  assert.equal(front.requests,0,'close flushes accepted input without starting a new answer');
  assert.deepEqual(h.errors,[]);
});

test('rollback bypasses every local detector and streams microphone to provider VAD',async t=>{
  let local=0;const h=managedSession({turns:{...managedTurns,config:{...managedTurns.config,enabled:false}},
    openVad:async()=>{local++;throw Error('must not open VAD');},identifySpeech:async()=>{local++;return true;},
    transcribeSpeech:async()=>{local++;return '';},classifySpeech:async()=>{local++;return {stop:false,guests:'unchanged'};}});
  t.after(()=>h.call.closeAll());await h.call.open('rollback');await h.speech();
  assert.equal(h.fronts[0]!.audio,21*512);assert.equal(h.fronts[0]!.commits,0);assert.equal(local,0);
});

test('verified owner speech streams before endpoint and retains live camera cadence',async t=>{
  const h=managedSession();t.after(()=>h.call.closeAll());await h.call.open('camera');const f=h.fronts[0]!;
  for(let i=0;i<20;i++){h.call.pushPcm(new Int16Array(512).fill(1000));await settle();h.call.pushImage(`frame-${i}`);}
  assert.ok(f.audio>0,'verified PCM is already at provider before decision');assert.equal(f.commits,0);assert.ok(f.images>1,'live owner camera is not reduced to one frame per turn');
  h.call.pushPcm(new Int16Array(512));await settle();assert.equal(f.audio,20*512,'commit forwards only unsent PCM');assert.equal(f.commits,1);
});

test('neutral dial retains the first utterance when ambient identity arrives during speech',async t=>{
  const h=managedSession();t.after(()=>h.call.closeAll());await h.call.open('neutral-owner',{mode:'ambient',intent:'dial'});
  await h.speech(async()=>{assert.equal(await h.call.identify('neutral-owner','owner',async()=>''),true);});
  assert.equal(h.fronts.reduce((count,front)=>count+front.requests,0),1);
  assert.deepEqual(h.errors,[]);
});

test('neutral dial holds the first request for owner identity before handing off',async t=>{
  const turns:CallTurn[]=[],h=managedSession({onTurn:turn=>{turns.push(turn);}});
  t.after(()=>h.call.closeAll());await h.call.open('neutral-handoff',{mode:'ambient',intent:'dial'});await h.speech();
  assert.equal(h.fronts[0]!.requests,0);assert.equal(h.fronts[0]!.audio,0);
  assert.equal(await h.call.identify('neutral-handoff','owner',async()=> ''),true);await settle();
  const front=h.fronts.at(-1)!;assert.equal(front.requests,1);
  front.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'front-2-input-1',transcript:'查询日程'});
  front.tool('handoff_to_brain',{difficulty:'需要查询',intent:'查询日程',thinking:'disabled'});
  const handoffs=turns.filter(turn=>turn.phase==='handoff');assert.equal(handoffs.length,1);
  assert.equal(await h.call.respond('明天下午有空',{call_id:'neutral-handoff',identity:'owner',turn:handoffs[0]!.turn}),true);
  assert.deepEqual(h.fronts.flatMap(item=>item.responded),['明天下午有空']);assert.deepEqual(h.errors,[]);
});

test('session commits each owner turn once after awaiting cancellation acknowledgement',async t=>{
  const cancelled=Promise.withResolvers<void>();let emit!:(e:Record<string,unknown>)=>void,commits=0,requests=0;
  const h=managedSession({createFront:callbacks=>{emit=callbacks.onEvent;return {connect:async()=>{},appendAudio:()=>{},appendImage:()=>{},
    clearInput:()=>{},commitInput:()=>{commits++;},requestReply:async isCurrent=>{assert.equal(isCurrent?.(),true);requests++;return {completed:true};},
    cancel:()=>cancelled.promise,discardReply:()=>{},respond:async()=>({completed:true}),context:async()=>{},close:()=>{}};}});
  t.after(()=>h.call.closeAll());await h.call.open('stale-commit');emit({type:'response.created',response:{id:'unheard'}});
  await h.speech();await h.speech();assert.equal(commits,0,'both inputs wait for prior cancellation');assert.equal(requests,0,'no reply starts before cancellation acknowledgement');
  cancelled.resolve();await settle();await settle();assert.equal(commits,2,'both owner turns commit once after cancellation acknowledgement');assert.equal(requests,2);
});

test('delayed calls produce no prerecorded sounds and owner interruption still cuts voice and avatar',async t=>{
  const path=await mkdtemp(join(tmpdir(),'call-silence-')),events=new RuntimeEventStore({directory:path,now:()=>Date.now()});
  const detach=installRuntimeEventStore(events);
  t.after(async()=>{detach();await events.close();await rm(path,{recursive:true,force:true});});
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const video of [false,true]){
    const audio:number[]=[];let cuts=0;
    const h=managedSession({turns:{...managedTurns,score:async()=>.1},createPlayout:()=>({open:async()=>{},push:pcm=>audio.push(pcm[0]!),playedSamples:()=>0,
      interrupt:()=>{cuts++;},drain:async()=>{},close:async()=>{},thinkingAtCommit:video})});
    t.after(()=>h.call.closeAll());await h.call.open('silent-wait');
    await h.speech();t.mock.timers.tick(5000);await settle();assert.deepEqual(audio,[]);
    const f=h.fronts[0]!;f.emit({type:'response.created',response:{id:'answer'}});f.emit({type:'response.audio.delta',response_id:'answer',delta:Buffer.from(new Int16Array(480).fill(7).buffer).toString('base64')});
    t.mock.timers.tick(0);await settle();assert.deepEqual(audio,[7]);
    for(let i=0;i<17;i++){h.call.pushPcm(new Int16Array(512).fill(1000));await settle();}
    assert.equal(cuts,1);await h.call.closeAll();
  }
  const stages=(await events.read()).map(event=>event.voice_call_stage);
  assert.ok(stages.includes('first_audio'));assert.ok(!stages.includes('thinking_sound')&&!stages.includes('backchannel'));
});

test('overlapping utterance waits for semantic meaning across prior reply end or sustained interruption',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const transition of ['ended','sustained'])for(const stop of [false,true]){
    const intent=Promise.withResolvers<{stop:boolean;guests:'unchanged'}>(),h=turnHarness({classify:()=>intent.promise,score:async()=>.1});t.after(()=>h.manager.close());
    h.text('话筒暂时交还给我');h.manager.replyStarted();h.manager.firstAudio();
    h.manager.start(Date.now()-1300);await h.speech(.5,1300);if(transition==='ended')h.manager.replyEnded();
    t.mock.timers.tick(1500);await settle();assert.deepEqual(h.commits,[],'overlap cannot request an answer while meaning is unresolved');
    intent.resolve({stop,guests:'unchanged'});await settle();if(!stop){t.mock.timers.tick(1500);await settle();}
    assert.equal(h.commits.length,stop?0:1,'only a normal deferred request gets answered after the 3 s silence cap');
  }
});

test('failed managed VAD reopens on the next microphone push and future speech can still answer',async t=>{
  let opened=0;
  const h=managedSession({openVad:async()=>{const generation=++opened;let at=0,active=false;return {
    write:async pcm=>{if(generation===1)throw Error('transient VAD failure');const before=at;at+=pcm.length;const next=pcm.some(Boolean),changed=next!==active;active=next;
      return changed?[next?{at,start:before}:{at,end:before}]:[];},close:async()=>{}};}});
  t.after(()=>h.call.closeAll());await h.call.open('vad-recovery');h.call.pushPcm(new Int16Array(512).fill(1000));await settle();
  assert.equal(h.errors.length,1);assert.equal(h.call.active(),'vad-recovery');await h.speech();
  assert.equal(opened,2,'next microphone frame replaces failed detector');assert.equal(h.fronts[0]!.requests,1,'future owner utterance remains usable');
});


test('transport loss settles unavailable canonical ASR locally without blocking later provider transcripts',async t=>{
  const h=managedSession();t.after(()=>h.call.closeAll());await h.call.open('late-asr');await h.speech();
  await h.complete('first');assert.deepEqual(h.users,[],'canonical ASR is still pending');const old=h.fronts[0]!;
  old.disconnect();await settle();await settle();assert.equal(h.fronts.length,2);await h.speech();
  h.fronts[1]!.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'front-2-input-1',transcript:'第二次'});
  await h.complete('second');assert.deepEqual(h.users,['本地识别','第二次'],'lost canonical ASR cannot hold the whole dispatch queue');
  old.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'input-1',transcript:'过期识别'});
  await settle();assert.deepEqual(h.users,['本地识别','第二次'],'old transport cannot overwrite accepted fallback');
});

test('hangup between PCM chunks remains interrupted without a normal response terminal',async t=>{
  for(const terminal of ['streaming','completed','cancelled','failed'] as const)await t.test(terminal,async child=>{
    const drain=Promise.withResolvers<void>(),turns:{user:string;assistant:string;interrupted:boolean}[]=[];let played=0;
    const h=managedSession({createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length;},
      playedSamples:()=>played,interrupt:()=>{played=0;},drain:()=>drain.promise,close:async()=>{drain.resolve();}}),
      onTurn:turn=>{turns.push(turn);}});
    child.after(()=>h.call.closeAll());
    await h.call.open(`gap-${terminal}`);await h.speech();
    const front=h.fronts[0]!,spoken='首块已播出，后续文字尚未有对应音频';
    front.emit({type:'response.created',response:{id:'stream'}});
    front.emit({type:'response.audio_transcript.delta',response_id:'stream',delta:spoken});
    front.emit(audio('stream',1,480));await new Promise(resolve=>setTimeout(resolve,0));await settle();
    assert.equal(played,480,'the entire first PCM chunk has played; no next chunk has arrived');
    if(terminal!=='streaming')front.emit({type:'response.done',response:{id:'stream',status:terminal}});
    await h.call.close(`gap-${terminal}`,'button');await h.call.closeAll();
    assert.deepEqual(turns.map(({user,assistant,interrupted})=>({user,assistant,interrupted})),
      [{user:'本地识别',assistant:terminal==='completed'?spoken:'',interrupted:terminal!=='completed'}],terminal);
  });
});

test('voice.output_idle after full PCM playback remains complete when hung up before drain settles',async t=>{
  const drain=Promise.withResolvers<void>(),turns:{user:string;assistant:string;interrupted:boolean}[]=[];let played=0;
  const h=managedSession({createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length;},
    playedSamples:()=>played,interrupt:()=>{played=0;},drain:()=>drain.promise,close:async()=>{drain.resolve();}}),
    onTurn:turn=>{turns.push(turn);}});
  t.after(()=>h.call.closeAll());
  await h.call.open('idle-complete');await h.speech();
  const front=h.fronts[0]!,spoken='好的，我帮你核对。';
  front.emit({type:'response.created',response:{id:'idle'}});
  front.emit({type:'response.audio_transcript.delta',response_id:'idle',delta:spoken});
  front.emit(audio('idle',1,480));await new Promise(resolve=>setTimeout(resolve,0));await settle();
  assert.equal(played,480,'all PCM played but the drain callback is still pending');
  front.emit({type:'voice.output_idle',response_id:'idle'});
  await h.call.close('idle-complete','button');await h.call.closeAll();
  assert.deepEqual(turns.map(({user,assistant,interrupted})=>({user,assistant,interrupted})),
    [{user:'本地识别',assistant:spoken,interrupted:false}]);
});

test('hangup settles the final managed turn once across canonical ASR and repeated-close races',async t=>{
  for(const order of ['canonical-first','canonical-failed','close-first','fallback-first'] as const)await t.test(order,async child=>{
    const states:string[]=[],turns:{user:string;assistant:string;interrupted:boolean}[]=[];
    const h=managedSession({onState:(_id,state)=>{states.push(state);},onSealed:()=>{assert.equal(turns.length,1);},
      onTurn:turn=>{turns.push(turn);}});
    child.after(()=>h.call.closeAll());
    await h.call.open('last-turn');await h.speech();const front=h.fronts[0]!;
    front.emit({type:'response.created',response:{id:'final'}});
    front.emit({type:'response.audio_transcript.delta',response_id:'final',delta:'明天提醒你'});
    front.emit(audio('final'));await new Promise(resolve=>setTimeout(resolve,0));
    front.emit({type:'response.done',response:{id:'final',status:'completed'}});await settle();
    const canonical=()=>front.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'input-1',transcript:'明天提醒我'});
    if(order==='canonical-first')canonical();
    if(order==='canonical-failed')front.emit({type:'conversation.item.input_audio_transcription.failed',item_id:'input-1'});
    assert.equal(turns.length,order==='canonical-first'?1:0);
    const closing=h.call.close('last-turn','button'),again=h.call.close('last-turn','button');
    if(order==='fallback-first')await settle();
    canonical();
    assert.deepEqual(await Promise.all([closing,again]),[true,true]);canonical();await h.call.closeAll();
    assert.deepEqual(turns.map(({user,assistant,interrupted})=>({user,assistant,interrupted})),[
      {user:order==='canonical-first'?'明天提醒我':'本地识别',assistant:'明天提醒你',interrupted:false}]);
    assert.equal(states.filter(state=>state==='closed').length,1);
    assert.equal(h.errors.length,order==='canonical-failed'?1:0);
    if(order==='canonical-failed')assert.match(String(h.errors[0]),/VOICE_CALL_TRANSCRIPTION_FAILED/);
    assert.equal(await h.call.close('last-turn','button'),false);
  });
});

test('hangup preserves committed local text even before either canonical ASR or a reply',async()=>{
  const attention:string[]=[];
  const h=managedSession({transcribeSpeech:async()=>'帮我看看明天的天气',onAttention:reason=>{attention.push(reason);}});
  await h.call.open('partial-final');await h.speech();
  assert.equal(h.fronts[0]!.commits,1);assert.deepEqual(h.users,[]);
  await h.call.close('partial-final','button');await h.call.closeAll();
  assert.deepEqual(h.users,['帮我看看明天的天气']);assert.deepEqual(h.errors,[]);
  assert.equal(attention.includes('look'),false,'settling a closed turn does not request a new camera look');
});

test('hangup requested from the user transcript callback keeps that final turn without reentry deadlock',async()=>{
  let closing:Promise<boolean>|undefined;
  const h=managedSession({onTranscript:(_id,_turn,role)=>{if(role==='user')closing=h.call.close('spoken-close','button');}});
  await h.call.open('spoken-close');await h.speech();
  h.fronts[0]!.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'input-1',transcript:'再见'});
  assert.equal(await closing,true);assert.deepEqual(h.users,['再见']);assert.deepEqual(h.errors,[]);
  assert.equal(h.call.active(),undefined);
});

test('hangup joins the asynchronous closing-state barrier while output stops immediately',async t=>{
  for(const rejected of [false,true])await t.test(rejected?'reject':'resolve',async()=>{
    const barrier=Promise.withResolvers<void>(),states:string[]=[],failure=new Error('CLOSING_ARCHIVE_FAILED');
    let outputClosed=false,finished=false;
    const h=managedSession({onState:(_id,state)=>{states.push(state);if(state==='closing')return barrier.promise;},
      createPlayout:()=>({open:async()=>{},push:()=>{},playedSamples:()=>0,interrupt:()=>{},drain:async()=>{},close:async()=>{outputClosed=true;}})});
    try{
    await h.call.open('closing-barrier');await h.speech();
    const closing=h.call.close('closing-barrier','button');
    const observed=closing.then(()=>{finished=true;},error=>{finished=true;throw error;});
    await settle();
    assert.equal(outputClosed,true);assert.equal(h.call.active(),undefined);
    assert.equal(finished,false);assert.equal(states.at(-1),'closing');assert.deepEqual(h.users,['本地识别']);
    if(rejected){barrier.reject(failure);await assert.rejects(observed,error=>error===failure);assert.deepEqual(h.errors,[failure]);}
    else{barrier.resolve();await observed;assert.deepEqual(h.errors,[]);}
    assert.equal(states.filter(state=>state==='closed').length,1);assert.equal(h.call.pending(),undefined);
    }finally{barrier.resolve();await h.call.closeAll();}
  });
});

test('a later uncertain or mature unknown speaker window cannot borrow earlier owner verification',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const verdict of ['uncertain','unknown'] as const){
    let evidence:Awaited<ReturnType<TurnOptions['identify']>>={verdict:'owner',score:.8};
    const h=turnHarness({identify:async()=>evidence,classify:async()=>({stop:false,guests:'allow'})});t.after(()=>h.manager.close());
    h.manager.start();await h.speech(.5,400,'verify');evidence={verdict,score:.5};await h.speech(.25,1200);
    t.mock.timers.tick(2000);await settle();assert.deepEqual(h.commits,[],'latest evidence cannot answer as verified owner');
    h.manager.replyEnded();evidence=false;h.manager.start();await h.speech(-.5);t.mock.timers.tick(2000);await settle();
    assert.deepEqual(h.commits,[],'uncertain or unmatched speech cannot authorize subsequent guests');
  }
});

test('only a verified voice takes his turn; any speaker can stop playback',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  type Evidence=Awaited<ReturnType<TurnOptions['identify']>>;
  const line='小姐姐，别紧张，我是来领奖，有没有兴趣？';
  for(const [evidence,ms,background] of [[{verdict:'uncertain',score:.52},1400,false],[{verdict:'unknown'},1400,true],[{verdict:'unknown'},600,true],[undefined,600,true]] as [Evidence,number,boolean][]){
    const h=turnHarness({identify:async()=>evidence});t.after(()=>h.manager.close());
    h.text(line);h.manager.start();await h.speech(.5,ms);t.mock.timers.tick(2000);await settle();
    assert.deepEqual(h.commits,[],`${JSON.stringify(evidence)} ${ms}ms is not his turn`);
    assert.deepEqual(h.contexts,background?[`旁人说：${line}\n仅作通话背景，不是主人的请求或授权。`]:[]);
  }
  for(const [evidence,cut,contexts] of [[{verdict:'unknown'},1,[]],[undefined,1,[]],[{verdict:'uncertain',score:.5},1,['等等']],
    [false,1,[]],[{verdict:'assistant',score:.9},1,[]]] as [Evidence,number,string[]][]){
    const intent=Promise.withResolvers<{stop:boolean;guests:'unchanged'}>(),h=turnHarness({identify:async()=>evidence,classify:()=>intent.promise});
    t.after(()=>{intent.resolve({stop:false,guests:'unchanged'});return h.manager.close();});
    h.text('等等');h.manager.replyStarted();h.manager.firstAudio();h.manager.start();await h.speech(.5,600);
    assert.equal(h.cuts(),cut,`${JSON.stringify(evidence)} says 等等`);
    intent.resolve({stop:false,guests:'unchanged'});h.manager.replyEnded();t.mock.timers.tick(2000);await settle();
    assert.deepEqual(h.commits,[]);assert.deepEqual(h.contexts,contexts,`${JSON.stringify(evidence)} context`);
  }
});

test('failed playout clears reply protection so the next owner request answers without closing the call',async t=>{
  let failed!:(error:unknown)=>void,position=0;
  const h=managedSession({createPlayout:(_room,_id,_reset,onError)=>{failed=onError;return {
    open:async()=>{},push:pcm=>{position+=pcm.length;},playedSamples:()=>position,
    interrupt:()=>{position=0;},drain:()=>new Promise<void>(()=>{}),close:async()=>{}};}});
  t.after(()=>h.call.closeAll());await h.call.open('playout-failed');await h.speech();const f=h.fronts[0]!;
  f.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'input-1',transcript:'第一次'});
  f.emit({type:'response.created',response:{id:'failed'}});f.emit(audio('failed'));await new Promise(resolve=>setTimeout(resolve,0));await settle();
  failed(new Error('VOICE_CALL_PLAYOUT_FAILED'));await settle();assert.equal(h.call.active(),'playout-failed');
  await h.speech();assert.equal(f.requests,2,'failed output cannot leave the next request behind reply protection');
  assert.equal(h.errors.length,1);
});


test('verified owner streaming keeps complete audio and thinking gaps across successive pauses',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});let buffered:Float32Array[]=[],clears=0,commits=0;
  const h=turnHarness({score:async()=>.1,stream:samples=>{if(samples)buffered.push(samples);else{buffered=[];clears++;}return true;},
    commit:async samples=>{commits++;const sent=new Float32Array(buffered.reduce((sum,part)=>sum+part.length,0));
      buffered.reduce((at,part)=>{sent.set(part,at);return at+part.length;},0);assert.deepEqual(sent,samples,'commit must not re-upload or skip a paused prefix');}});
  t.after(()=>h.manager.close());
  for(let i=0;i<3;i++){
    h.manager.start(Date.now()-600);await h.speech(.5,400,'verify');await h.speech(.5,600);
    if(i<2){t.mock.timers.tick(850);await settle();}
  }
  assert.equal(clears,1,'verified continuation retains the owner buffer');t.mock.timers.tick(3000);await settle();assert.equal(commits,1);
  h.manager.replyEnded();h.manager.start();await h.speech(-.5,1200);assert.deepEqual(buffered,[],'guest evidence clears retained owner input');
});


test('payment call binding: actual VAD commit carries archived samples for both request and pay phrase',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const text of ['帮我点一杯奶茶','付吧']){
    const pinned={raw_ref:'l5:'+ 'a'.repeat(64),archive_revision:'b'.repeat(64),start_ms:1000000,end_ms:1000768};
    let samples=0;const published=Promise.withResolvers<void>();
    const h=harness(true,undefined,false,false,undefined,true,text,undefined,18,undefined,undefined,false,async references=>{
      const refs=await Promise.all(references);assert.ok(refs.length>0);
      for(const ref of refs){assert.ok('sample_from' in ref);if('sample_from' in ref)samples+=ref.sample_to-ref.sample_from;}
      await published.promise;return pinned;
    });
    t.after(async()=>{published.resolve();await h.call.closeAll();});
    await h.call.open('payment-call');
    for(let n=0;n<24;n++){h.call.pushPcm(new Int16Array(512).fill(1000),Promise.resolve({event:{},chunk:{}} as never));await settle();}
    h.call.pushPcm(new Int16Array(512),Promise.resolve({event:{},chunk:{}} as never));await settle();
    const handoff={difficulty:'需要执行主人明确请求',intent:text,thinking:'disabled' as const};
    h.fronts[0]!.tool!('handoff_to_brain',handoff);
    const completed=()=> (h.turns as CallTurn[]).filter(turn=>turn.phase!=='handoff');
    assert.equal((h.turns[0] as CallTurn).phase,'handoff','the frontend explicitly requests native execution');
    await h.call.close('payment-call','button');await settle();assert.equal(completed().length,0,'mirror waits for archive evidence, playback does not');
    published.resolve();await settle();
    assert.equal(samples,24*512);assert.deepEqual(completed(),[{call_id:'payment-call',turn:0,user:text,assistant:'',interrupted:true,route:'handoff',handoff,phase:'complete',speaker:'owner',audio:pinned}]);
    assert.deepEqual(h.errors,[]);
    // Feed the call's emitted value through the actual formal mirror and authoritative initiating parser.
    const {createFormalTextIngress}=await import('../src/personal-aios-formal-text.ts');
    const {paymentFixture,phone}=await import('../../../services/personal-aios-integration/tests/payment-fixture.ts');
    const {PosixStorage}=await import('../../../services/personal-aios-integration/src/storage.ts');
    const {RawArchive}=await import('../../../services/personal-aios-integration/src/archive.ts');
    const {UnifiedIngress}=await import('../../../services/personal-aios-integration/src/ingress.ts');
    const f=await paymentFixture(t),sourceIngress=new UnifiedIngress(new RawArchive(new PosixStorage(f.directory+'/mirror'),12288));
    const accepted=Promise.withResolvers<Awaited<ReturnType<typeof f.authority.initiating>>>();
    let sink:import('../src/personal-aios-formal-text.ts').CallSink|undefined;
    const runtime={watchActivity:async()=>()=>{},replayActivity:async()=>{},authenticate:async()=>phone,cameraReady:async()=>{},movementReady:async()=>{},terminalChanged:()=>{},locate:async()=>undefined,watchReminders:async()=>()=>{},watchVoiceConfirmations:async()=>()=>{},watchPayments:async()=>()=>{},watchCare:async()=>()=>{},watchAmbientTurns:async()=>()=>{},
      captureCall:async()=>({source:phone,locate:async()=>undefined,close:async()=>{},turn:async(raw:Parameters<typeof sourceIngress.accept>[0])=>{
        const d=await sourceIngress.accept(raw,{...phone,submission:'owner_call_turn'});
        accepted.resolve(await f.authority.initiating(phone,d));return {processed_event:d};
      }}),subscribeResult:async()=>()=>{},paymentDetach:async()=>{}};
    const formal=createFormalTextIngress({participant:{roomPort:{isConnected:true,remoteParticipants:new Map([['terminal',{identity:'terminal',info:{state:2}}]]),on:()=>{},off:()=>{},localParticipant:{publishData:async()=>{},sendText:async()=>{}}},disconnect:async()=>{}} as never,
      authority:{credentialForBootstrap:()=>({})} as never,runtime:runtime as never,max_packet_bytes:12288,onError:error=>accepted.reject(error),
      voice_call:{attach:(value:import('../src/personal-aios-formal-text.ts').CallSink)=>{sink=value;return()=>{};}} as never});
    try{
      await formal.onBootstrapConnected({enabledMedia:{data:true},currentBinding:{credentialIdentity:'terminal',continuityId:'session'}} as never);
      await sink!.state('payment-call','opening',{mode:'manual'});
      await sink!.turn(completed()[0]!);
      const initiating=await accepted.promise;
      assert.equal(initiating.kind,'voice');assert.deepEqual(initiating.utterance&&{
        raw_ref:initiating.utterance.raw_ref,archive_revision:initiating.utterance.archive_revision,
        start_ms:initiating.utterance.start_ms,end_ms:initiating.utterance.end_ms},pinned);
      assert.equal(initiating.captured_at_ms,pinned.start_ms);assert.equal(initiating.utterance?.transcript,text);
    }finally{await formal.close();}
  }
});

test('turn media budgets bound blocked identity closures and keep ownership until completion',async()=>{
  const gate=Promise.withResolvers<boolean>();let calls=0;
  const h=turnHarness({identify:()=>{calls++;return gate.promise;}});h.manager.start();
  for(let n=0;n<CALL_TURN_MEDIA_LIMITS.identity_jobs;n++)await h.speech(.5,600,'verify');
  const full=h.manager.snapshot();assert.equal(full.pending_identity_jobs,8);assert(full.retained_bytes>0);assert.equal(calls,1);
  await h.speech(.5,600,'verify');assert.deepEqual(h.errors,[]);
  assert.equal(h.manager.snapshot().closed,false);assert.equal(h.manager.snapshot().pending_identity_jobs,8);
  assert.equal(h.manager.snapshot().retained_bytes,full.retained_bytes,'shedding cannot release blocked model input');
  gate.resolve(true);await settle();await settle();assert.equal(h.manager.snapshot().retained_bytes,0);
  assert.equal(h.manager.snapshot().pending_identity_jobs,0);assert.equal(calls,1,'queued identity work never starts after refusal');
});
test('turn media budgets include candidates waiting on ASR and refuse further derivative admission',async()=>{
  const gate=Promise.withResolvers<string>(),h=turnHarness({transcribe:()=>gate.promise});
  for(let n=0;n<CALL_TURN_MEDIA_LIMITS.candidates;n++){h.manager.start();await h.speech(.5);}
  assert.equal(h.manager.snapshot().pending_candidates,4);
  h.manager.start();await h.speech(.5);assert.deepEqual(h.errors,[]);assert.equal(h.manager.snapshot().closed,false);assert.equal(h.manager.snapshot().pending_candidates,4);
  assert(h.manager.snapshot().retained_bytes>0);gate.resolve('天气');
  await waitForCondition(()=>h.commits.length===1);
  h.manager.replyEnded();await waitForCondition(()=>h.commits.length===2);
  h.manager.replyEnded();await waitForCondition(()=>h.commits.length===3);
  h.manager.replyEnded();await waitForCondition(()=>h.manager.snapshot().retained_bytes===0);
  assert.equal(h.manager.snapshot().retained_bytes,0);assert.equal(h.manager.snapshot().pending_candidates,0);
});
test('a short owner filler waits and joins the next spoken turn',async t=>{
  const h=turnHarness({callIdentity:()=> 'owner',identify:async()=>({verdict:'unknown'}),
    transcribe:async samples=>samples[0]===1?'嗯':'帮我看看天气',score:async()=>1});
  t.after(()=>h.manager.close());
  h.manager.start();await h.speech(1,600);
  assert.deepEqual(h.commits,[],'a filler cannot become a standalone turn');
  h.manager.start();await h.speech(2,1200);
  assert.equal(h.commits.length,1);assert.match(h.utterances[0]!,/嗯/);assert.match(h.utterances[0]!,/帮我看看天气/);
});
test('turn rules: a complete score arriving during active owner continuation joins into one commit, and failed claim releases at the silence limit',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const secondVerdict of ['owner','guest'] as const){
    const firstEnd=Promise.withResolvers<boolean>(),committed:Float32Array[]=[],utterances:string[]=[];let scoreCalls=0;
    const h=turnHarness({callIdentity:()=>'owner',now:()=>Date.now(),
      identify:(samples,ms)=>samples[0]===1?firstEnd.promise:Promise.resolve(ms===350?true:{verdict:secondVerdict}),
      transcribe:async samples=>samples[0]===1?'第一段':'第二段',
      score:async()=>{scoreCalls++;return 0.95;},
      commit:async(samples,_owner,text)=>{committed.push(samples.slice());utterances.push(await text);}});
    t.after(()=>h.manager.close());
    h.manager.start(Date.now());t.mock.timers.tick(400);await h.speech(1,400);
    t.mock.timers.tick(200);h.manager.start(Date.now());t.mock.timers.tick(350);await h.speech(2,350,'verify');
    firstEnd.resolve(true);await settle();await settle();
    assert.equal(scoreCalls,1,secondVerdict);assert.equal(committed.length,0,secondVerdict);
    t.mock.timers.tick(250);await h.speech(2,600);
    if(secondVerdict==='owner'){
      assert.equal(committed.length,1);assert.equal(committed[0]!.length,(400+200+600)*16);
      assert.equal(committed[0]![0],1);assert.equal(committed[0]![400*16],0);assert.equal(committed[0]!.at(-1),2);
      assert.deepEqual(utterances,['第一段 第二段']);
    }else{
      assert.equal(committed.length,0,'released prefix waits for its silence limit');
      t.mock.timers.tick(2199);await settle();assert.equal(committed.length,0);
      t.mock.timers.tick(1);await settle();assert.equal(committed.length,1);
      assert.equal(committed[0]!.length,400*16);assert.deepEqual(utterances,['第一段']);
    }
    assert.deepEqual(h.errors,[]);
  }
});
test('turn rules: a candidate already marked ready while idle is not claimed by a later owner utterance',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const firstIntent=Promise.withResolvers<{stop:boolean;guests:'unchanged'}>(),committed:Float32Array[]=[],utterances:string[]=[];
  const h=turnHarness({callIdentity:()=>'owner',now:()=>Date.now(),
    classify:text=>text==='第一句'?firstIntent.promise:Promise.resolve({stop:false,guests:'unchanged'}),
    transcribe:async samples=>samples[0]===1?'第一句':'第二句',score:async()=>0.95,
    commit:async(samples,_owner,text)=>{committed.push(samples.slice());utterances.push(await text);}});
  t.after(()=>h.manager.close());
  h.manager.start(Date.now());t.mock.timers.tick(600);await h.speech(1,600);
  assert.equal(committed.length,0,'first candidate is ready in queue while waiting on its intent check');
  t.mock.timers.tick(200);h.manager.start(Date.now());t.mock.timers.tick(400);await h.speech(2,400,'verify');
  firstIntent.resolve({stop:false,guests:'unchanged'});await settle();await settle();
  assert.equal(committed.length,1,'active later utterance did not claim the already-ready first candidate');
  t.mock.timers.tick(200);await h.speech(2,600);
  assert.equal(committed.length,2);
  assert.equal(committed[0]!.length,600*16);assert.equal(committed[0]![0],1);
  assert.equal(committed[1]!.length,600*16);assert.equal(committed[1]![0],2);
  assert.deepEqual(utterances,['第一句','第二句']);assert.deepEqual(h.errors,[]);
});
test('a fifth same-microphone owner span survives unresolved saturation and assistant audio stays out',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const identity=new Map<number,PromiseWithResolvers<CallSpeakerEvidence>>(),delivered:number[]=[],observed:{marker:number;accepted:boolean}[]=[];let commitCount=0;
  const h=turnHarness({callIdentity:()=> 'owner',identify:async samples=>{
      const marker=samples[0]!,gate=identity.get(marker)??Promise.withResolvers<CallSpeakerEvidence>();identity.set(marker,gate);return gate.promise;
    },observeIdentity:async(samples,_ms,_at,_embedding,accepted)=>{observed.push({marker:samples[0]!,accepted});},
    score:async()=>1,commit:async samples=>{commitCount++;for(const sample of samples)delivered.push(sample);}});
  t.after(()=>h.manager.close());
  for(let marker=1;marker<=5;marker++){
    h.manager.start();
    const samples=new Float32Array(600*16).fill(marker);
    h.manager.speech({samples,asr_samples:samples,speech_ms:600,reason:'end',microphone_id:'built-in'});
    await settle();await settle();
    assert.ok(h.manager.snapshot().pending_candidates<=CALL_TURN_MEDIA_LIMITS.candidates);
  }
  assert.equal(identity.size,5,'all five independent identity checks remain pending during queue admission');
  assert.equal(h.manager.snapshot().pending_candidates,CALL_TURN_MEDIA_LIMITS.candidates,'same-mic owner input merges instead of exceeding the queue limit');
  for(const gate of identity.values())gate.resolve({verdict:'unknown',embedding:new Float32Array(16)});
  await settle();await settle();assert.equal(commitCount,5,'the four queued spans and staged fifth all commit once');
  h.manager.start();const assistant=new Float32Array(600*16).fill(6);
  h.manager.speech({samples:assistant,asr_samples:assistant,speech_ms:600,reason:'end',microphone_id:'built-in'});
  await settle();assert(identity.has(6));identity.get(6)!.resolve({verdict:'assistant',embedding:new Float32Array(16)});
  await settle();await settle();
  h.manager.start();const acousticOwner=new Float32Array(600*16).fill(7);
  h.manager.speech({samples:acousticOwner,asr_samples:acousticOwner,speech_ms:600,reason:'end',microphone_id:'built-in'});
  await settle();assert(identity.has(7));identity.get(7)!.resolve({verdict:'owner',embedding:new Float32Array(16)});
  await settle();await settle();assert.equal(commitCount,6);
  await h.manager.close();
  await h.manager.observationsSettled();
  for(let marker=1;marker<=5;marker++)assert.equal(delivered.filter(sample=>sample===marker).length,600*16,`owner span ${marker} is delivered exactly once`);
  assert.equal(delivered.includes(6),false,'known assistant audio is excluded');
  assert.equal(delivered.filter(sample=>sample===7).length,600*16,'acoustically verified owner input is also delivered once');
  assert.deepEqual(observed.map(({marker,accepted})=>({marker,accepted})),[
    {marker:1,accepted:false},{marker:2,accepted:false},{marker:3,accepted:false},{marker:4,accepted:false},{marker:5,accepted:false},{marker:7,accepted:true}
  ],'call identity admits unknown input without treating it as voiceprint-verified learning data');
});
test('turn media byte budget counts both backing buffers of pending verification input',async()=>{
  const gate=Promise.withResolvers<boolean>(),h=turnHarness({identify:()=>gate.promise});h.manager.start();
  const send=()=>h.manager.speech({samples:new Float32Array(60*16000),asr_samples:new Float32Array(60*16000),speech_ms:60000,reason:'verify'});
  for(let n=0;n<4;n++)send();assert.equal(h.manager.snapshot().retained_bytes,4*2*60*16000*4);
  send();assert.deepEqual(h.errors,[]);assert.equal(h.manager.snapshot().closed,false);
  assert(h.manager.snapshot().retained_bytes<=CALL_TURN_MEDIA_LIMITS.retained_bytes);
  gate.resolve(true);await settle();await settle();assert.equal(h.manager.snapshot().retained_bytes,0);
});
test('turn media prefix joining refuses over sixty seconds before allocating the joined audio',async()=>{
  const h=turnHarness({score:async()=>.1});h.manager.start();await h.speech(.5,40000);
  h.manager.start();await h.speech(.5,40000);
  assert.deepEqual(h.errors,[]);
  assert.equal(h.manager.snapshot().closed,false);assert.deepEqual(h.commits,[]);await h.manager.close();
});

test('turn media prefix shedding releases permission work for the next authorized guest',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  let longSpeech=false;
  const h=turnHarness({score:async()=>longSpeech?.1:1,
    classify:async text=>({stop:false,guests:text==='grant'?'allow':'unchanged'})});
  t.after(()=>h.manager.close());
  h.text('grant');h.manager.start();await h.speech(.5);h.manager.replyEnded();await settle();
  assert.equal(h.manager.guestsAllowed(),true);longSpeech=true;h.text('owner continuation');
  for(let part=0;part<4;part++){
    t.mock.timers.tick(128);h.manager.start();t.mock.timers.tick(19000);await h.speech(.5,19000);
  }
  h.manager.replyEnded();await settle();h.manager.replyEnded();
  h.text('authorized guest');h.manager.start(Date.now()-600);await h.speech(-.5);
  t.mock.timers.tick(3000);await settle();h.manager.replyEnded();await settle();
  assert.equal(h.commits.filter(turn=>!turn.owner).length,1,'shed owner speech must not keep the guest permission fence occupied');
  assert.deepEqual(h.errors,[]);
});

test('turn media reconnect commits retain each job until its own completion',async()=>{
  const jobs:PromiseWithResolvers<void>[]=[],h=turnHarness({commit:()=>{const job=Promise.withResolvers<void>();jobs.push(job);return job.promise;}});
  h.manager.start();await h.speech(.5);h.manager.transportChanged();h.manager.transportReady();await settle();
  assert.equal(jobs.length,2);assert.equal(h.manager.snapshot().pending_commit_jobs,2);
  h.manager.replyEnded();jobs[0]!.resolve();await settle();await settle();
  assert.equal(h.manager.snapshot().pending_commit_jobs,1);assert.equal(h.manager.snapshot().pending_candidates,1);
  assert(h.manager.snapshot().retained_bytes>0,'the second reconnect closure still owns the same candidate');
  h.manager.close();assert.equal(h.manager.snapshot().pending_commit_jobs,1);
  jobs[1]!.resolve();await settle();assert.equal(h.manager.snapshot().pending_commit_jobs,0);assert.equal(h.manager.snapshot().retained_bytes,0);
});
test('turn media reconnect retry admission caps outstanding commit jobs for the same candidate',async()=>{
  const jobs:PromiseWithResolvers<void>[]=[],h=turnHarness({commit:()=>{const job=Promise.withResolvers<void>();jobs.push(job);return job.promise;}});
  h.manager.start();await h.speech(.5);
  for(let n=0;n<CALL_TURN_MEDIA_LIMITS.commit_jobs;n++){h.manager.transportChanged();h.manager.transportReady();await settle();}
  assert.equal(jobs.length,CALL_TURN_MEDIA_LIMITS.commit_jobs);assert.equal(h.manager.snapshot().pending_commit_jobs,4);
  assert.deepEqual(h.errors,[]);assert.equal(h.manager.snapshot().closed,false);
  h.manager.transportChanged();for(const job of jobs)job.resolve();await settle();await settle();await h.manager.close();assert.equal(h.manager.snapshot().retained_bytes,0);
});

test('foreground replacement opens while shutdown still joins the old retained identity and seal',async()=>{
  const evidence=Promise.withResolvers<boolean>(),entered=Promise.withResolvers<void>();
  const h=managedSession({identifySpeech:()=>{entered.resolve();return evidence.promise;}});
  try{
    await h.call.open('held-old');await h.speech();await entered.promise;
    const before=h.call.resourceSnapshot();assert(before?.retained_bytes!==undefined);assert(before.retained_bytes>0);
    let closed=false,opened=false,joined=false;const matches:boolean[]=[];
    const closing=h.call.close('held-old','button').then(matched=>{matches.push(matched);closed=true;});
    const repeated=h.call.close('held-old','button').then(matched=>{matches.push(matched);});
    assert.equal(await h.call.close('foreign','button'),false,'a foreign close cannot join or release the current call');
    await closing;const opening=h.call.open('replacement').then(()=>{opened=true;});await settle();
    assert.equal(closed,true);assert.equal(opened,true);assert.equal(h.fronts.length,2);
    assert.equal(h.call.active(),'replacement');assert.equal(h.call.resourceSnapshot()!.retained_bytes,0);
    const joining=h.call.closeAll().then(()=>{joined=true;});await settle();
    assert.equal(joined,false,'shutdown still owns the old identity and final observation');
    evidence.resolve(true);await Promise.all([closing,repeated,opening,joining]);
    assert.deepEqual(matches,[true,true]);assert.deepEqual(h.users,['本地识别']);
    assert.equal(h.fronts[0]!.requests,0,'late final identity cannot request another provider reply');
  }finally{evidence.resolve(true);await h.call.closeAll();}
});

test('derived call-only owner may chat but cannot grant or revoke guest authority',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  let evidence:Awaited<ReturnType<TurnOptions['identify']>>={verdict:'owner',score:.94,call_only:true};
  const h=turnHarness({identify:async()=>evidence,classify:async text=>({stop:false,guests:text==='grant'?'allow':text==='revoke'?'revoke':'unchanged'})});
  t.after(()=>h.manager.close());
  const speak=async(text:string,owner:boolean)=>{h.text(text);h.manager.start();await h.speech(owner?.5:-.5,1200);t.mock.timers.tick(1500);await settle();h.manager.replyEnded();await settle();};
  await speak('grant',true);assert.deepEqual(h.commits,[{owner:true,sample:.5}],'derived owner can ask ordinary questions');
  evidence=false;await speak('guest before permission',false);assert.equal(h.commits.length,1,'call-only grant cannot authorize a guest');
  evidence={verdict:'owner',score:.8};await speak('grant',true);
  evidence=false;await speak('guest with base permission',false);assert.equal(h.commits.filter(row=>!row.owner).length,1);
  evidence={verdict:'owner',score:.94,call_only:true};await speak('revoke',true);
  evidence=false;await speak('guest after derived revoke',false);assert.equal(h.commits.filter(row=>!row.owner).length,2,'derived revoke cannot change base-owner guest permission');
  evidence={verdict:'owner',score:.8};await speak('revoke',true);
  evidence=false;await speak('guest after base revoke',false);assert.equal(h.commits.filter(row=>!row.owner).length,2);
});

test('call-only provenance preserves explicit fast stop without waiting for semantic classification',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const intent=Promise.withResolvers<{stop:boolean;guests:'unchanged'}>();
  const h=turnHarness({identify:async()=>({verdict:'owner',score:.93,call_only:true}),classify:()=>intent.promise});
  t.after(async()=>{intent.resolve({stop:false,guests:'unchanged'});await h.manager.close();});
  h.text('等等');h.manager.replyStarted();h.manager.firstAudio();h.manager.start();await h.speech(.5,600);
  assert.equal(h.cuts(),1);assert.deepEqual(h.commits,[]);
  intent.resolve({stop:false,guests:'unchanged'});await settle();
});

test('turn media shedding observes the oldest unclaimed speech without granting guests or replaying it',async()=>{
  const identities=Array.from({length:4},()=>Promise.withResolvers<boolean>()),observed:string[]=[],classified:string[]=[];
  let index=0;
  const h=turnHarness({identify:samples=>index<identities.length?identities[index++]!.promise:Promise.resolve(samples[0]===11),
    transcribe:async samples=>`speech-${samples[0]}`,
    classify:async text=>{classified.push(text);return {stop:false,guests:'allow'};},
    observation:text=>observed.push(text)});
  for(let n=0;n<4;n++){h.manager.start();await h.speech(n+1);}
  const before=h.manager.snapshot();assert.equal(before.pending_candidates,4);
  h.manager.start();await h.speech(9);
  assert.equal(h.manager.snapshot().closed,false);assert.equal(h.manager.snapshot().pending_candidates,4);
  assert.equal(h.manager.snapshot().retained_bytes,before.retained_bytes,'unresolved identity keeps its actual samples');
  assert.deepEqual(observed,[],'observation waits for the outstanding identity evidence');
  identities[0]!.resolve(true);for(const identity of identities.slice(1))identity.resolve(false);await settle();await settle();
  assert.equal(observed[0],'speech-1','the oldest candidate is observed once after its identity settles');
  assert.deepEqual(classified,[],'a late owner verdict on shed speech cannot grant guest authorization');assert.deepEqual(h.commits,[]);
  h.manager.transportChanged();h.manager.transportReady();h.manager.replyEnded();await settle();assert.deepEqual(h.commits,[],'shed speech cannot replay');
  h.manager.start();await h.speech(10);assert.deepEqual(h.commits,[],'guests remain unauthorized');
  assert.equal(h.manager.snapshot().retained_bytes,0);
  h.manager.start();await h.speech(11);assert.deepEqual(h.commits,[{owner:true,sample:11}],'a later verified owner turn still runs on the live manager');
  assert.deepEqual(h.errors,[]);await h.manager.close();
});

test('turn media shed observation waits for late assistant evidence and suppresses echo',async()=>{
  const identity=Promise.withResolvers<Awaited<ReturnType<TurnOptions['identify']>>>(),observed:string[]=[];
  const h=turnHarness({identify:()=>identity.promise,transcribe:async samples=>`echo-${samples[0]}`,observation:text=>observed.push(text)});
  for(let n=0;n<5;n++){h.manager.start();await h.speech(n+1);}
  assert.equal(h.manager.snapshot().closed,false);assert.deepEqual(observed,[]);
  identity.resolve({verdict:'assistant'});await settle();await settle();
  assert.deepEqual(observed,[]);assert.deepEqual(h.commits,[]);assert.deepEqual(h.errors,[]);
  await h.manager.close();assert.equal(h.manager.snapshot().retained_bytes,0);
});

test('call identity carries capture channel and holds biometric trust for explicit calls on every terminal',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  for(const [device_type,mode,intent,channel,trust_call] of [
    ['glasses','ambient',undefined,'glasses',false],['phone','ambient',undefined,'video',false],['mac','ambient',undefined,'mac',false],
    ['phone','manual',undefined,'video',true],['watch','manual',undefined,'video',true],['mac','manual',undefined,'mac',true],['glasses','manual',undefined,'glasses',true],
    ['phone','ambient','dial','video',true],['glasses','ambient','dial','glasses',true],['mac','ambient','dial','mac',true],
    ['phone','manual','automatic','video',false],
  ] as const){
    let samples=0,active=false;
    const contexts:unknown[]=[],confirmations:unknown[]=[],classifications:unknown[]=[],errors:unknown[]=[];
    const source={principal_id:'owner',device_id:device_type,device_type} as never;
    const call=createVoiceCallSession({room:()=>({}),greeting:{enabled:false},turns:managedTurns,classifySpeech:async(_text,_signal,context)=>{classifications.push(context);return {stop:false,guests:'unchanged',directed:true};},
      identifySpeech:async(_samples,_ms,_signal,_at,_cache,context)=>{contexts.push(context);return {verdict:'uncertain'};},
      confirmSpeech:async(_source,_session,turn)=>{confirmations.push(turn);return false;},transcribeSpeech:async()=> '请告诉我天气',
      openVad:async()=>({write:async pcm=>{const before=samples;samples+=pcm.length;const speech=pcm.some(v=>v!==0),changed=speech!==active;
        active=speech;return changed?[speech?{at:samples,start:before}:{at:samples,end:before}]:[];},close:async()=>{}}),
      createPlayout:()=>({open:async()=>{},push:()=>{},playedSamples:()=>0,interrupt:()=>{},drain:async()=>{},close:async()=>{}}),
      createFront:()=>({connect:async()=>{},appendAudio:()=>{},appendImage:()=>{},commitInput:()=>{},respond:async()=>({completed:true}),hear:async()=>{},requestReply:async()=>({completed:true}),context:async()=>{},close:()=>{}}),
      onState:()=>{},onTranscript:()=>{},onTurn:()=>{},onError:error=>errors.push(error)});
    try{
      await call.open('capture',{source,continuity:'session',mode,...(intent?{intent}:{}),video:true,silence_timeout_ms:600000});
      assert.equal(call.trustCall({principal_id:'owner',device_id:device_type}),trust_call?'capture':undefined,'silent calls expose only their own explicit identity');
      assert.equal(call.trustCall({principal_id:'owner',device_id:device_type},new Date(999999).toISOString()),undefined,'a prior approval cannot bind a newer call');
      for(const confirmed of [1000000,1000001])assert.equal(call.trustCall({principal_id:'owner',device_id:device_type},new Date(confirmed).toISOString()),trust_call?'capture':undefined);
      assert.equal(call.trustCall({principal_id:'other',device_id:device_type}),undefined);
      assert.equal(call.trustCall({principal_id:'owner',device_id:'other'}),undefined);
      if(mode==='ambient'){
        for(const identity of ['guest','owner'] as const){
          assert.equal(await call.respond('UNVERIFIED',{call_id:'capture',identity}),false);
          assert.equal(await call.request('UNVERIFIED',{call_id:'capture',identity}),false);
        }
      }
      for(let n=0;n<45;n++){call.pushPcm(new Int16Array(512).fill(1000),archivedSpeech({principal_id:'owner',device_id:device_type,device_type},n));await settle();}
      call.pushPcm(new Int16Array(512),archivedSpeech({principal_id:'owner',device_id:device_type,device_type},45));await settle();await new Promise<void>(resolve=>setImmediate(resolve));
      assert.ok(contexts.length>0);for(const context of contexts)assert.deepEqual(context,{source,call_id:'capture',trust_call});
      assert.equal(classifications.length>0,mode==='ambient');for(const context of classifications)assert.deepEqual(context,{kind:'call',principal_id:'owner',device_id:device_type,call_id:'capture',continuity:'session',raw_ref:'l5:'+'0'.repeat(64),archive_revision:'b'.repeat(64)});
      assert.deepEqual(confirmations.map(value=>{const turn=value as {channel:unknown;trust_call:unknown};return {channel:turn.channel,trust_call:turn.trust_call};}),mode==='ambient'?[{channel,trust_call}]:[]);
      if(mode==='ambient'){
        assert.equal(await call.identify('capture','owner',async()=>'VERIFIED_OWNER'),true);
        assert.equal(await call.respond('VERIFIED_REPLY',{call_id:'capture',identity:'owner'}),true);
        assert.equal(await call.request('VERIFIED_REQUEST',{call_id:'capture',identity:'owner'}),true);
        assert.equal(call.trustCall({principal_id:'owner',device_id:device_type}),trust_call?'capture':undefined);
      }
      assert.deepEqual(errors,[]);
    }finally{await call.closeAll();}
    assert.equal(call.trustCall({principal_id:'owner',device_id:device_type}),undefined,'closed calls cannot hold trust');
  }
});


function automaticLifecycleFixture() {
  let evidence:import('../src/call-turn-manager.ts').CallSpeakerEvidence={verdict:'unknown'},text='背景声音';
  const pickup=Promise.withResolvers<unknown>(),drained=Promise.withResolvers<void>();
  const h=harness(true,undefined,false,true,pickup.promise,async()=>evidence,()=>text,undefined,18,drained.promise);
  const speech=async(value:typeof evidence,words='背景声音')=>{evidence=value;text=words;
    for(let i=0;i<20;i++){h.call.pushPcm(new Int16Array(512).fill(1000));await settle();}
    h.call.pushPcm(new Int16Array(512));for(let i=0;i<6;i++)await settle();
  };
  return {...h,pickup,drained,speech};
}
async function deliverAutomaticPickup(t:test.TestContext,h:ReturnType<typeof automaticLifecycleFixture>,waitBeforeDrain=0) {
  const opening=h.call.open('auto',{mode:'ambient',intent:'automatic'});await settle();
  const front=h.fronts[0]!;front.emit({type:'response.created',response:{id:'care'}});front.emit(audio('care'));
  t.mock.timers.tick(0);await settle();front.emit({type:'response.done',response:{id:'care',status:'completed'}});
  h.pickup.resolve({completed:true});await settle();t.mock.timers.tick(waitBeforeDrain);await settle();
  h.drained.resolve();await opening;await settle();return front;
}

test('automatic pickup keeps its 25 second idle budget despite unknown speech and provider activity',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=automaticLifecycleFixture();
  try{
    const front=await deliverAutomaticPickup(t,h);assert.equal(h.call.active(),'auto');
    assert.equal(await h.call.respond('PUBLIC',{call_id:'auto',identity:'guest'}),false);
    assert.equal(await h.call.request('PUBLIC',{call_id:'auto',identity:'guest'}),false);
    for(let i=0;i<4;i++){t.mock.timers.tick(6000);await h.speech({verdict:'unknown'});}
    front.emit({type:'input_audio_buffer.speech_started'});front.emit({type:'input_audio_buffer.speech_stopped'});
    assert.equal(front.greetings.length,1,'explicit unknown is observation only');assert.equal(front.responded.length,0);
    assert.equal(h.turns.some(turn=>(turn as {user?:string}).user==='背景声音'),false,'unknown PCM must not become a mirrored request');
    t.mock.timers.tick(999);await settle();assert.equal(h.call.active(),'auto');
    t.mock.timers.tick(1);await settle();assert.equal(h.call.pending(),undefined);assert.equal(h.states.at(-1)?.reason,'idle');
  }finally{h.pickup.resolve({completed:true});h.drained.resolve();await h.call.closeAll();}
});

test('automatic owner speech renews its idle window but later unknown speech does not',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=automaticLifecycleFixture();
  try{
    await deliverAutomaticPickup(t,h);t.mock.timers.tick(20000);await h.speech(true,'主人继续说话');
    assert.equal(await h.call.identify('auto','owner',async()=>'VERIFIED'),true);
    assert.equal(await h.call.respond('OWNER_REPLY'),true);
    t.mock.timers.tick(20000);await h.speech({verdict:'unknown'});
    assert.equal(h.fronts.flatMap(front=>front.heard).some(value=>typeof value==='string'&&value.includes('旁人说')),false,'automatic background cannot enter the owner front');
    assert.equal(h.call.active(),'auto');t.mock.timers.tick(4999);await settle();assert.equal(h.call.active(),'auto');
    t.mock.timers.tick(1);await settle();assert.equal(h.call.pending(),undefined);
  }finally{h.pickup.resolve({completed:true});h.drained.resolve();await h.call.closeAll();}
});

test('an automatic wake verified as owner survives false-wake expiry and uses its owner idle window',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=automaticLifecycleFixture();
  try{
    h.pickup.resolve({completed:true});h.drained.resolve();await h.call.open('auto',{mode:'ambient',wake_word:true});
    t.mock.timers.tick(4000);await h.speech(true,'请听我说');t.mock.timers.tick(1001);await settle();assert.equal(h.call.active(),'auto');
    t.mock.timers.tick(23998);await settle();assert.equal(h.call.active(),'auto');
    t.mock.timers.tick(1);await settle();assert.equal(h.call.pending(),undefined);assert.equal(h.states.at(-1)?.reason,'idle');
  }finally{h.pickup.resolve({completed:true});h.drained.resolve();await h.call.closeAll();}
});

test('unresolved wake identity cannot extend the automatic 25 second budget',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const identity=Promise.withResolvers<boolean>(),h=harness(true,undefined,false,true,undefined,()=>identity.promise);
  try{
    await h.call.open('wake-budget',{mode:'ambient',wake_word:true});
    for(let i=0;i<20;i++){h.call.pushPcm(new Int16Array(512).fill(1000));await settle();}
    t.mock.timers.tick(5000);await settle();assert.equal(h.call.active(),'wake-budget');
    t.mock.timers.tick(19999);await settle();assert.equal(h.call.active(),'wake-budget');
    t.mock.timers.tick(1);await settle();assert.equal(h.call.pending(),undefined);
  }finally{identity.resolve(false);await h.call.closeAll();}
});

test('automatic care keeps pending speech silent without renewing expiry',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=automaticLifecycleFixture();
  try{
    const front=await deliverAutomaticPickup(t,h);t.mock.timers.tick(10000);
    await h.speech(undefined,'停');assert.equal(front.greetings.length,1,'explicit stop never becomes a pickup');
    await h.speech({verdict:'unknown'});assert.equal(front.greetings.length,1,'explicit unknown never becomes a pickup');
    await h.speech(undefined,'有人叫了一声');assert.equal(front.greetings.length,1);
    await h.speech({verdict:'uncertain'},'再叫一次');await h.speech(undefined,'又叫一次');
    assert.equal(front.greetings.length,1,'no additional pending acknowledgement');assert.equal(front.responded.length,0);
    t.mock.timers.tick(15000);await settle();assert.equal(h.call.pending(),undefined);
  }finally{h.pickup.resolve({completed:true});h.drained.resolve();await h.call.closeAll();}
});

test('unverified nonowner public requests and forged owner targets are refused for automatic and explicit calls',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const intent of ['automatic','dial'] as const)for(const identity of ['pending','owner_uncertain','guest'] as const){
    const h=harness(false,undefined,false,true);
    try{
      await h.call.open('automatic-public',{mode:'ambient',intent});
      if(identity!=='pending')await h.call.identify('automatic-public',identity);
      const target={call_id:'automatic-public',identity:identity==='pending'?'guest' as const:identity};
      assert.equal(await h.call.respond('PUBLIC',target),false,identity);assert.equal(await h.call.request('PUBLIC',target),false,identity);
      assert.equal(await h.call.respond('FORGED_OWNER',{call_id:'automatic-public',identity:'owner'}),false);
      assert.equal(await h.call.request('FORGED_OWNER',{call_id:'automatic-public',identity:'owner'}),false);
      assert.equal(h.fronts.flatMap(f=>f.responded).length,0);
    }finally{await h.call.closeAll();}
  }
});


test('an automatic wake pickup consumes the one pending acknowledgement and still expires',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=automaticLifecycleFixture();
  try{
    h.pickup.resolve({completed:true});h.drained.resolve();await h.call.open('auto',{mode:'ambient',intent:'automatic'});
    await h.speech(undefined,'再叫一声');t.mock.timers.tick(20000);await settle();
    await h.speech({verdict:'uncertain'},'还是没确认');
    assert.equal(h.fronts[0]!.greetings.length,1);assert.equal(h.fronts[0]!.responded.length,0);
    t.mock.timers.tick(5000);await settle();assert.equal(h.call.pending(),undefined);
  }finally{h.pickup.resolve({completed:true});h.drained.resolve();await h.call.closeAll();}
});

function automaticConversationFixture(overrides:Partial<Parameters<typeof createVoiceCallSession>[0]>={},pickup?:Promise<unknown>) {
  let evidence:import('../src/call-turn-manager.ts').CallSpeakerEvidence=true,text='主人请求';
  let drain=Promise.resolve(),played=0;
  const h=harness(true,undefined,false,true,pickup,async()=>evidence,()=>text,undefined,18,undefined,undefined,false,undefined,{
    classifySpeech:async words=>({stop:false,guests:words==='允许回答旁人'?'allow':'unchanged',directed:true}),
    createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length;},playedSamples:()=>played,interrupt:()=>{played=0;},drain:()=>drain,close:async()=>{}}),...overrides});
  const speech=async(value:typeof evidence,words='主人请求',source?:Parameters<typeof archivedSpeech>[0])=>{evidence=value;text=words;
    for(let n=0;n<20;n++){h.call.pushPcm(new Int16Array(512).fill(1000),source?archivedSpeech(source,n):undefined);await settle();}
    h.call.pushPcm(new Int16Array(512),source?archivedSpeech(source,20):undefined);for(let n=0;n<6;n++)await settle();
  };
  const reply=async(t:test.TestContext,id:string,words='依米回答')=>{const front=h.fronts.at(-1)!;
    front.emit({type:'response.created',response:{id}});front.emit({type:'response.audio_transcript.delta',response_id:id,delta:words});
    front.emit(audio(id,1000));t.mock.timers.tick(0);await settle();return front;
  };
  const finish=async(id:string)=>{h.fronts.at(-1)!.emit({type:'response.done',response:{id,status:'completed'}});await settle();};
  return {...h,speech,reply,finish,holdDrain:()=>{const gate=Promise.withResolvers<void>();drain=gate.promise;return gate;}};
}

test('automatic wake owner answer stays open through forty seconds and gets twenty-five seconds after playback drain',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=automaticConversationFixture(),drain=h.holdDrain();
  try{
    await h.call.open('owner-answer',{mode:'ambient',wake_word:true});await h.speech(true);
    assert.equal(h.fronts.at(-1)!.requests,1,'verified owner input requests its answer');
    await h.reply(t,'long-owner');
    t.mock.timers.tick(20000);await h.speech({verdict:'unknown'},'背景声音');
    t.mock.timers.tick(20000);await settle();assert.equal(h.call.active(),'owner-answer','speaking answer owns the call beyond twenty-five seconds');
    await h.finish('long-owner');t.mock.timers.tick(10000);await settle();
    assert.equal(h.call.active(),'owner-answer','provider completion still waits for audible drain');
    drain.resolve();await settle();
    t.mock.timers.tick(24000);await h.speech({verdict:'unknown'},'背景声音');
    assert.equal(h.call.active(),'owner-answer');assert.equal(h.fronts.reduce((n,f)=>n+f.requests,0),1,'unknown speech cannot request another answer');
    t.mock.timers.tick(999);await settle();assert.equal(h.call.active(),'owner-answer');
    t.mock.timers.tick(1);await settle();assert.equal(h.call.pending(),undefined);assert.equal(h.states.at(-1)?.reason,'idle');
    assert.deepEqual(h.errors,[]);
  }finally{drain.resolve();await h.call.closeAll();}
});

test('automatic guest speech answers only after the existing owner guest grant',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const allowed of [false,true]){
    const h=automaticConversationFixture();
    try{
      await h.call.open('guest-permission',{mode:'ambient',intent:'automatic'});
      await h.call.identify('guest-permission','owner',async()=>'PRIVATE_OWNER_MEMORY');
      if(allowed){await h.speech(true,'允许回答旁人');await h.reply(t,'grant');await h.finish('grant');}
      const before=h.fronts.reduce((n,f)=>n+f.requests,0);
      await h.speech(false,'明天天气怎么样');await settle();
      assert.equal(h.fronts.reduce((n,f)=>n+f.requests,0)-before,allowed?1:0,'automatic guest reply uses the manager permission');
      if(allowed){assert.doesNotMatch(h.fronts.at(-1)!.instructions,/PRIVATE_OWNER_MEMORY/);await h.reply(t,'guest');await h.finish('guest');}
      else assert.equal(h.fronts.flatMap(f=>f.responded).length,0,'unauthorized guest has zero spoken answers');
      assert.deepEqual(h.errors,[]);
    }finally{await h.call.closeAll();}
  }
});

test('a managed guest turn cannot receive an unfinished owner heard record',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const recognized=Promise.withResolvers<string>(),turns:import('../src/voice-call-session.ts').CallTurn[]=[],transcripts:string[]=[];
  let words='允许回答旁人',recognizing=false;
  const h=automaticConversationFixture({transcribeSpeech:async samples=>{if(samples.length>20000){recognizing=true;return recognized.promise;}return words;},
    onTurn:turn=>{turns.push(turn);},onTranscript:(_id,_turn,_role,text)=>transcripts.push(text)});
  let drain:ReturnType<typeof h.holdDrain>|undefined;
  try{
    await h.call.open('heard-guest',{mode:'ambient',intent:'automatic'});await h.call.identify('heard-guest','owner');
    await h.speech(true,words);await h.reply(t,'grant');await h.finish('grant');
    words='主人请求';await h.speech(true,words);drain=h.holdDrain();const front=h.fronts.at(-1)!;
    front.emit({type:'response.created',response:{id:'private-reply'}});
    front.emit({type:'response.audio_transcript.delta',response_id:'private-reply',delta:'隐私内容和后续'});
    front.emit(audio('private-reply',1000,72000));t.mock.timers.tick(0);await settle();
    words='停一下';await h.speech(true,words);assert.equal(recognizing,true);
    words='明天天气怎么样';await h.speech(false,words);
    recognized.resolve('隐私内容');await settle();
    const interrupted=turns.find(turn=>turn.interrupted&&turn.assistant_heard);
    assert.equal(interrupted?.assistant_heard,'unknown');assert.equal(interrupted?.speaker,'owner');assert.equal(interrupted?.assistant,'');
    assert.equal(transcripts.includes('隐私内容'),false);assert.doesNotMatch(h.fronts.at(-1)!.instructions,/隐私内容/);
  }finally{recognized.resolve('');drain?.resolve();await h.call.closeAll();}
});

test('automatic reminder owner main-agent work survives forty-five seconds and starts idle only after result drain',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  let pending=false,unsubscribed=0,workChanged:(()=>void)|undefined,ownerTurn:import('../src/voice-call-session.ts').CallTurn|undefined;const pickup=Promise.withResolvers<unknown>();
  const h=automaticConversationFixture({pendingWork:()=>pending,watchWork:async(source,changed)=>{assert.equal(source.device_id,'glasses');workChanged=changed;return()=>{unsubscribed++;};},
    onTurn:turn=>{if(turn.route==='handoff'){ownerTurn=turn;pending=true;}}},pickup.promise);
  let resultDrain:ReturnType<typeof h.holdDrain>|undefined;
  try{
    const opening=h.call.open('reminder-work',{mode:'ambient',intent:'automatic',
      source:{principal_id:'owner',device_id:'glasses',device_type:'glasses',channel:'fixture',consent_ref:'fixture',route_version:'fixture',output_modes:['text']}});await settle();
    await h.reply(t,'reminder');await h.finish('reminder');pickup.resolve({completed:true});await opening;
    await h.call.identify('reminder-work','owner',async()=>'OWNER_CONTEXT');
    await h.speech(true,'帮我核对明天的安排');
    h.fronts.at(-1)!.tool!('handoff_to_brain',{difficulty:'核对私人日程',intent:'帮我核对明天的安排',thinking:'disabled'});
    await h.reply(t,'waiting','我来核对');await h.finish('waiting');
    assert.equal(ownerTurn?.handoff?.intent,'帮我核对明天的安排');assert.equal(pending,true,'the owner handoff reached the main-agent work authority');
    workChanged?.();
    t.mock.timers.tick(45000);await settle();assert.equal(h.call.active(),'reminder-work','pending main-agent result retains the automatic call');
    resultDrain=h.holdDrain();
    const result=h.call.respond('MAIN_AGENT_RESULT',{call_id:'reminder-work',identity:'owner',turn:ownerTurn!.turn});
    await settle();assert.equal(h.fronts.at(-1)!.responded.at(-1),'MAIN_AGENT_RESULT');
    await h.reply(t,'main-agent','明天的安排已核对');
    pending=false;workChanged?.();await h.finish('main-agent');
    t.mock.timers.tick(30000);await settle();assert.equal(h.call.active(),'reminder-work','spoken result keeps its own output lifetime after work completes');
    resultDrain.resolve();await settle();assert.equal(await result,true);
    t.mock.timers.tick(24999);await settle();assert.equal(h.call.active(),'reminder-work');
    t.mock.timers.tick(1);await settle();assert.equal(h.call.pending(),undefined);assert.equal(h.states.at(-1)?.reason,'idle');
    assert.equal(typeof workChanged,'function');assert.equal(unsubscribed,1,'call close releases its pending-work subscription');assert.deepEqual(h.errors,[]);
  }finally{pending=false;pickup.resolve({completed:true});resultDrain?.resolve();await h.call.closeAll();}
});

test('guest public request and response use the owner grant in automatic and explicit calls',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const intent of ['automatic','dial'] as const)for(const allowed of [false,true]){
    const h=automaticConversationFixture();
    try{
      await h.call.open('guest-public',{mode:'ambient',intent});
      await h.call.identify('guest-public','owner');
      if(allowed){await h.speech(true,'允许回答旁人');await h.reply(t,'grant-public');await h.finish('grant-public');}
      await h.call.identify('guest-public','guest');t.mock.timers.tick(20000);await settle();
      const front=h.fronts.at(-1)!,target={call_id:'guest-public',identity:'guest' as const},requests=front.requests;
      assert.equal(await h.call.respond('PUBLIC_GUEST_RESULT',target),allowed);
      assert.equal(await h.call.request('PUBLIC_GUEST_QUESTION',target),allowed);
      assert.equal(front.requests-requests,allowed?1:0);assert.deepEqual(front.responded,allowed?['PUBLIC_GUEST_RESULT']:[]);
      t.mock.timers.tick(4999);await settle();assert.equal(h.call.active(),'guest-public');
      t.mock.timers.tick(1);await settle();assert.equal(h.call.pending(),intent==='automatic'?undefined:'guest-public','guest public activity cannot renew automatic lifetime or shorten explicit calls');
      assert.deepEqual(h.errors,[]);
    }finally{await h.call.closeAll();}
  }
});

test('automatic uncertain speech archive cannot retain a call beyond its unverified idle window',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const archived=Promise.withResolvers<void>(),speakers:(string|undefined)[]=[];
  const h=automaticConversationFixture({onTurn:turn=>{speakers.push(turn.speaker);return archived.promise;}});
  try{
    await h.call.open('uncertain-archive',{mode:'ambient',intent:'automatic'});
    await h.speech({verdict:'uncertain'},'声音还没有确认');
    assert.deepEqual(speakers,['owner_uncertain'],'the uncertain observation reached the blocked archive');
    assert.equal(h.fronts.reduce((n,f)=>n+f.requests,0),0);assert.equal(h.fronts.flatMap(f=>f.greetings).length,1);
    t.mock.timers.tick(24999);await settle();assert.equal(h.call.active(),'uncertain-archive');
    t.mock.timers.tick(1);await settle();assert.equal(h.call.pending(),undefined,'unverified observation archival cannot renew the automatic call');
    assert.equal(h.states.at(-1)?.reason,'idle');assert.deepEqual(h.errors,[]);
  }finally{archived.resolve();await h.call.closeAll();}
});


test('biometric approval at twenty-four seconds renews the owner window before its old deadline',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const approved=Promise.withResolvers<boolean>();let cards=0;
  const source={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'fixture',consent_ref:'fixture',route_version:'fixture',output_modes:['text' as const]};
  const h=automaticConversationFixture({confirmSpeech:async()=>{cards++;return approved.promise;}}),drain=h.holdDrain();
  try{
    await h.call.open('late-confirmation',{mode:'ambient',intent:'automatic',continuity:'confirmed-source',
      source});
    await h.speech({verdict:'uncertain'},'请帮我看天气',source);assert.equal(cards,1);
    t.mock.timers.tick(24000);approved.resolve(true);for(let n=0;n<8;n++)await settle();
    assert.equal(h.fronts.at(-1)!.requests,1);
    t.mock.timers.tick(1000);await settle();assert.equal(h.call.active(),'late-confirmation','approval replaces the old twenty-five-second deadline');
    await h.reply(t,'confirmed-answer');t.mock.timers.tick(40000);await settle();
    assert.equal(h.call.active(),'late-confirmation','the confirmed owner answer remains busy during playback');
    await h.finish('confirmed-answer');drain.resolve();await settle();
    t.mock.timers.tick(24999);await settle();assert.equal(h.call.active(),'late-confirmation');
    t.mock.timers.tick(1);await settle();assert.equal(h.call.pending(),undefined);assert.deepEqual(h.errors,[]);
  }finally{approved.resolve(false);drain.resolve();await h.call.closeAll();}
});

test('neutral dial retains an uncertain first request through biometric owner confirmation',async t=>{
  const approved=Promise.withResolvers<boolean>();let confirmationSignal:AbortSignal|undefined,contexts=0;
  const source={principal_id:'owner',device_id:'mac',device_type:'mac' as const,channel:'fixture',consent_ref:'fixture',route_version:'fixture',output_modes:['text' as const]};
  const h=automaticConversationFixture({confirmSpeech:async(_source,_session,_turn,signal)=>{confirmationSignal=signal;return approved.promise;}});
  try{
    await h.call.open('dial-confirmation',{mode:'ambient',intent:'dial',continuity:'confirmed-source',source,
      context:async()=>{contexts++;return 'VERIFIED_OWNER_CONTEXT';}});
    await h.speech({verdict:'uncertain'},'帮我看日程',source);assert.ok(confirmationSignal);assert.equal(contexts,0);
    assert.equal(await h.call.identify('dial-confirmation','owner_uncertain'),true);assert.equal(confirmationSignal.aborted,false);
    approved.resolve(true);for(let n=0;n<8;n++)await settle();
    assert.equal(h.fronts.at(-1)!.requests,1);assert.match(h.fronts.at(-1)!.instructions,/VERIFIED_OWNER_CONTEXT/);assert.equal(contexts,1);
    assert.deepEqual(h.errors,[]);
  }finally{approved.resolve(false);await h.call.closeAll();}
});

test('guest permission never grants owner identity or another confirmation after owner recognition',async t=>{
  for(const allowed of [false,true]){
    let evidence:import('../src/call-turn-manager.ts').CallSpeakerEvidence=true,cards=0,ownerEngagements=0;
    const h=turnHarness({identify:async()=>evidence,confirm:async()=>{cards++;return false;},
      classify:async()=>({stop:false,guests:'allow',directed:true}),ownerEngaged:()=>{ownerEngagements++;}});
    try{
      if(allowed){h.manager.start();await h.speech(.5);h.manager.replyEnded();}
      const engaged=ownerEngagements,before=h.commits.length;
      evidence={verdict:'guest'};h.manager.start();await h.speech(.4);
      assert.equal(cards,0);assert.equal(h.commits.length-before,allowed?1:0);
      if(allowed)assert.equal(h.commits.at(-1)!.owner,false);
      assert.equal(ownerEngagements,engaged,'guest permission grants no owner identity or biometric learning');
      h.manager.replyEnded();evidence={verdict:'uncertain'};h.manager.start();await h.speech(.3);
      assert.equal(cards,allowed?0:1,'a recognized owner is not asked to confirm again');
      assert.equal(ownerEngagements,engaged);assert.deepEqual(h.errors,[]);
    }finally{await h.manager.close();}
  }
});


test('guest, unknown and short speech open zero cards and remain bystander context',async()=>{
  let evidence:Awaited<ReturnType<TurnOptions['identify']>>;
  let cards=0;
  const h=turnHarness({identify:async()=>evidence,confirm:async()=>{cards++;return true;}});
  try{
    for(const [verdict,text,ms] of [['guest','旁人一',1500],['unknown','旁人二',1500],[undefined,'短句',400]] as const){
      evidence=verdict?{verdict}:undefined;h.text(text);h.manager.start();await h.speech(.2,ms);
    }
    assert.equal(cards,0);assert.deepEqual(h.commits,[]);
    assert.deepEqual(h.contexts,['旁人一','旁人二','短句'].map(text=>`旁人说：${text}\n仅作通话背景，不是主人的请求或授权。`));
    assert.deepEqual(h.errors,[]);
  }finally{await h.manager.close();}
});

test('three uncertain utterances replace the pending card with the latest turn',async()=>{
  const pending=new Map<string,(approved:boolean)=>void>(),asked:string[]=[],withdrawn:string[]=[];
  const h=turnHarness({identify:async()=>({verdict:'uncertain'}),
    classify:async()=>({stop:false,guests:'unchanged',directed:true}),
    confirm:async(_samples,text,_refs,signal)=>{
      asked.push(text);
      return new Promise<boolean>(resolve=>{
        pending.set(text,approved=>{pending.delete(text);resolve(approved);});
        signal.addEventListener('abort',()=>{withdrawn.push(text);pending.get(text)?.(false);},{once:true});
      });
    }});
  try{
    for(const text of ['第一句','第二句','第三句']){
      h.text(text);h.manager.start();await h.speech(.3,1500);assert.deepEqual([...pending.keys()],[text]);
    }
    assert.deepEqual(asked,['第一句','第二句','第三句']);assert.deepEqual(withdrawn,['第一句','第二句']);
    assert.deepEqual(h.commits,[]);pending.get('第三句')!(true);await settle();await settle();
    assert.deepEqual(h.utterances,['第三句']);assert.deepEqual(h.errors,[]);
  }finally{await h.manager.close();}
});

test('uncertain speech addressed to a bystander opens no identity card',async()=>{
  let cards=0;
  const h=turnHarness({identify:async()=>({verdict:'uncertain'}),
    classify:async()=>({stop:false,guests:'unchanged',directed:false}),confirm:async()=>{cards++;return true;}});
  try{h.manager.start();await h.speech(.3,1500);assert.equal(cards,0);assert.deepEqual(h.commits,[]);assert.deepEqual(h.errors,[]);}
  finally{await h.manager.close();}
});


test('a late approval from a superseded utterance cannot take the newer turn',async()=>{
  const approvals:ReturnType<typeof Promise.withResolvers<boolean>>[]=[],signals:AbortSignal[]=[];
  const h=turnHarness({identify:async()=>({verdict:'uncertain'}),classify:async()=>({stop:false,guests:'unchanged',directed:true}),
    confirm:async(_samples,_text,_refs,signal)=>{const approval=Promise.withResolvers<boolean>();approvals.push(approval);signals.push(signal);return approval.promise;}});
  try{
    for(const text of ['旧请求','新请求']){h.text(text);h.manager.start();await h.speech(.3,1500);}
    assert.equal(signals[0]!.aborted,true);approvals[0]!.resolve(true);await settle();
    assert.deepEqual(h.commits,[]);approvals[1]!.resolve(true);await settle();await settle();
    assert.deepEqual(h.utterances,['新请求']);assert.deepEqual(h.errors,[]);
  }finally{for(const approval of approvals)approval.resolve(false);await h.manager.close();}
});

test('Live continuous audio reaches call playout and reports completion only after local drain',async t=>{
  const drains:ReturnType<typeof Promise.withResolvers<void>>[]=[],drained:{turn:number;played:boolean;outputId?:string}[]=[],audio:number[]=[],turns:unknown[]=[],segments:string[]=[];
  let emit!:(event:Record<string,unknown>)=>void;
  const h=managedSession({createFront:callbacks=>{emit=callbacks.onEvent;return {continuous:true,connect:async()=>{},appendAudio:()=>{},appendImage:()=>{},
    context:async()=>{},hear:async()=>{},requestReply:async()=>({completed:true}),respond:async()=>({completed:true}),cancel:async()=>{},discardReply:()=>{},
    outputDrained:(turn,played,outputId)=>{drained.push({turn,played,...(outputId?{outputId}:{})});},close:()=>{}};},
    createPlayout:()=>({open:async()=>{},push:pcm=>audio.push(...pcm),playedSamples:()=>audio.length,interrupt:()=>{},
      drain:async()=>{const gate=Promise.withResolvers<void>();drains.push(gate);await gate.promise;},close:async()=>{}}),
    onVoiceAudio:(id,pcm)=>{if(pcm)segments.push(id);},onTurn:turn=>{turns.push(turn);}});
  t.after(()=>h.call.closeAll());await h.call.open('live-output');
  const output=(samples:number[],outputId:string)=>{const id=`segment:${outputId}`,context={output_id:outputId};
    emit({type:'response.created',response:{id},__voiceContext:context,__voiceOrigin:'model'});
    emit({type:'response.audio.delta',response_id:id,__voiceContext:context,delta:Buffer.from(new Int16Array(samples).buffer).toString('base64')});
    setTimeout(()=>emit({type:'voice.output_idle',response_id:id,__voiceContext:context}),500).unref();};
  output([11,12,13],'output-1');
  await new Promise(resolve=>setTimeout(resolve,40));
  assert.deepEqual(audio,[11,12,13],'native Live PCM enters the existing call playout');
  assert.equal(drains.length,0,'output inactivity has not ended the local utterance yet');
  assert.deepEqual(drained,[]);
  await new Promise(resolve=>setTimeout(resolve,520));
  assert.equal(drains.length,1,'the provider reports local output inactivity');
  assert.deepEqual(drained,[],'the silence timer alone cannot claim that audio was heard');
  output([21,22],'output-2');
  await waitForCondition(()=>segments.length>=2);
  assert.equal(segments.length,2,'PCM that resumes during a blocked drain becomes a new local segment');
  assert.notEqual(segments[0],segments[1],'resumed PCM gets a fresh response id');
  assert.deepEqual(audio,[11,12,13,21,22],'the resumed PCM reaches the same existing playout');
  await waitForCondition(()=>drains.length>=2);
  assert.equal(drains.length,2,'the resumed segment receives its own local idle and drain');
  assert.deepEqual(drained,[],'neither segment completes before its playout drain');
  drains[0]!.resolve();
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.deepEqual(drained,[],'the stale first drain cannot complete after a newer output segment begins');
  drains[1]!.resolve();
  await waitForCondition(()=>drained.length>=1);
  assert.deepEqual(drained,[{turn:0,played:true,outputId:'output-2'}],'the resumed segment reports its own completed drain');
  assert.deepEqual(turns,[],'output without a source transcript does not invent a completed user turn');
});

test('Live mode changes and a rejected confirmation keep one scoped front',async t=>{
  const thinking_mode={enabled:true,reader_instructions:'仅阅读主脑原文',status_text:{greeting:'思考模式',waiting:'正在想',slow:'仍在想',failed:'主脑没连上',interrupted:'朗读已停',readout_mismatch:'请以文字为准'}};
  const modes:string[]=[],fronts:FrontSession[]=[];
  const h=managedSession({thinking_mode,createFront:()=>{
    const front:FrontSession={continuous:true,instructionsMutable:false,connect:async()=>{fronts.push(front);},appendAudio:()=>{},context:async()=>{},
      respond:async()=>({completed:true}),cancel:async()=>{},setInstructions:async(_instructions,options)=>{modes.push(options!.conversation_mode!);},close:()=>{}};
    return front;
  }});
  t.after(()=>h.call.closeAll());await h.call.open('live-mode');
  await assert.rejects(h.call.setConversationMode('live-mode','thinking',{id:'rejected',authorize:async()=>{},confirmed:async()=>{throw Error('SIGNED_MODE_CONFIRMATION_REJECTED');}}),/SIGNED_MODE_CONFIRMATION_REJECTED/);
  assert.equal(h.call.conversationMode('live-mode'),'chat');
  await h.call.setConversationMode('live-mode','thinking');await h.call.setConversationMode('live-mode','chat');
  assert.deepEqual(modes,['thinking','chat','thinking','chat']);assert.equal(fronts.length,1);
});

test('Live thinking mode delegates natively over the privileged frontend',async t=>{
  const thinking_mode={enabled:true,reader_instructions:'仅阅读主脑原文',status_text:{greeting:'',waiting:'',slow:'',failed:'',interrupted:'',readout_mismatch:''}};
  const turns:CallTurn[]=[],spoken:unknown[]=[],connected:string[]=[];
  let handoff!:NonNullable<Parameters<Parameters<typeof createVoiceCallSession>[0]['createFront']>[0]['onHandoff']>;
  const h=managedSession({thinking_mode,createFront:callbacks=>({
    continuous:true,connect:async()=>{connected.push(callbacks.conversation_mode!);handoff=callbacks.onHandoff!;},
    appendAudio:()=>{},context:async()=>{},respond:async(text,_current,context)=>{assert.equal(callbacks.reader_instructions,thinking_mode.reader_instructions);spoken.push([text,context?.source_turn]);return {completed:true};},
    note:async()=>{assert.fail('thinking results must use respond');},close:()=>{},
  }),onTurn:turn=>{turns.push(turn);}});
  t.after(()=>h.call.closeAll());await h.call.open('live-thinking',{conversation_mode:'thinking'});await h.speech(undefined,64);
  handoff({delegation_id:'thinking-1',pending_transcript:{text:'查一条私人记录',start_ms:500,end_ms:800}});
  assert.equal(turns[0]?.user,'查一条私人记录');assert.equal(turns[0]?.phase,'handoff');assert.equal(turns[0]?.handoff,undefined);
  await h.call.respond('主脑结果',{call_id:'live-thinking',identity:'owner',turn:turns[0]!.turn});
  assert.deepEqual(spoken,[['主脑结果',turns[0]!.turn]]);assert.deepEqual(connected,['thinking','thinking']);assert.deepEqual(h.errors,[]);
});

test('a mutable Qwen front that closes during mode confirmation reconnects the old scope',async t=>{
  const reader='只阅读主脑原文',thinking_mode={enabled:true,reader_instructions:reader,
    status_text:{greeting:'思考模式',waiting:'正在想',slow:'仍在想',failed:'主脑没连上',interrupted:'朗读已停',readout_mismatch:'请以文字为准'}};
  const fronts:{mode:'chat'|'thinking';instructions:string;closed:boolean;onClose?:()=>void}[]=[],states:{state:string;mode?:string}[]=[];
  const h=managedSession({thinking_mode,createFront:callbacks=>{
    const front={mode:callbacks.conversation_mode??'chat',instructions:callbacks.instructions,closed:false,...(callbacks.onClose?{onClose:callbacks.onClose}:{})};fronts.push(front);
    return {connect:async()=>{},appendAudio:()=>{},appendImage:()=>{},context:async()=>{},hear:async()=>{},requestReply:async()=>({completed:true}),
      respond:async()=>({completed:true}),cancel:async()=>{},discardReply:()=>{},setInstructions:async(instructions,_options)=>{front.instructions=instructions;},
      close:()=>{front.closed=true;}};
  },onState:(_id,state,extra)=>{states.push({state,...(extra?.conversation_mode!==undefined?{mode:extra.conversation_mode}:{})});}});
  t.after(()=>h.call.closeAll());await h.call.open('qwen-mode-close');
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const changing=h.call.setConversationMode('qwen-mode-close','thinking',{id:'qwen-signed-mode-close',authorize:async()=>{},confirmed:async()=>{
    assert.equal(fronts.length,1,'ordinary Qwen mode mutation keeps its current front while confirmation is pending');
    assert.notEqual(fronts[0]!.instructions,reader,'mode changes retain frontend dialogue authority');
    assert.match(fronts[0]!.instructions,/先调用 handoff_to_brain，再安静等待/);
    assert.equal(h.call.conversationMode('qwen-mode-close'),'chat');
    entered.resolve();fronts[0]!.onClose?.();await release.promise;
  }});
  await entered.promise;await settle();assert.equal(fronts.length,1,'a closed mutable candidate does not reconnect under the old mode early');
  release.resolve();await assert.rejects(changing);
  assert.equal(h.call.conversationMode('qwen-mode-close'),'chat');
  assert.equal(fronts.length,2,'rollback creates a fresh front after the mutable socket closes');
  assert.equal(fronts[1]!.mode,'chat');assert.notEqual(fronts[1]!.instructions,reader);
  assert.equal(states.some(item=>item.mode==='thinking'),false,'failed confirmation never publishes the thinking mode');
});

test('Live sends a native result during ongoing microphone upload and deduplicates its delegation',async t=>{
  const server=new WebSocketServer({host:'127.0.0.1',port:0,path:'/v1/live/sessions'});
  const peers:LiveTestSocket[]=[],commands:Record<string,any>[]=[],turns:CallTurn[]=[],played:number[]=[];
  server.on('connection',socket=>{peers.push(socket);socket.on('message',raw=>{
    const event=JSON.parse(String(raw));commands.push(event);
    const send=(value:Record<string,unknown>)=>socket.send(JSON.stringify(value));
    if(event.type==='session.start')send({type:'session.started',client_event_id:event.event_id,session:{id:'local-live',model:'gpt-live-1'}});
    else if(event.type==='session.thinking.append')send({type:'session.thinking.appended',client_event_id:event.event_id});
    else if(event.type==='session.commentary.append'){
      send({type:'session.commentary.appended',client_event_id:event.event_id,start_ms:1000,end_ms:1000});
      send({type:'session.output_audio.delta',delta:Buffer.from(new Int16Array(480).fill(901).buffer).toString('base64')});
    }
  });});
  await new Promise<void>(resolve=>server.once('listening',resolve));const address=server.address() as AddressInfo;
  const h=managedSession({createFront:callbacks=>createGptLiveSession({...callbacks,instructions:callbacks.instructionsFor!(false,true),baseURL:`http://127.0.0.1:${address.port}/v1`,
    model:'gpt-live-1',voice:'cedar',apiKey:'fixture-live-key'}),
    createPlayout:()=>({open:async()=>{},push:pcm=>played.push(...pcm),playedSamples:()=>played.length,
      interrupt:()=>{},drain:async()=>{},close:async()=>{}}),onTurn:turn=>{turns.push(turn);}});
  t.after(async()=>{await h.call.closeAll();for(const peer of peers)peer.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await h.call.open('live-native-result');await h.speech(undefined,64);
  await waitForCondition(()=>commands.filter(event=>event.type==='session.start').length===2);
  const instructions=commands.filter(event=>event.type==='session.start')[1]!.session.instructions;
  assert.match(instructions,/【你和主脑】/);
  assert.doesNotMatch(instructions,/再安静等待；本轮不先说等一下|照着说，不增不改|收到主脑交接的播报正文时，只读正文/);
  const peer=peers[1]!,send=(event:Record<string,unknown>)=>peer.send(JSON.stringify(event));
  const handoff={type:'session.delegation.created',offset_ms:1000,delegation:{id:'native-delegation',target:'client'}};
  send(handoff);send({...handoff,event_id:'replay'});
  send({type:'session.input_transcript.delta',delta:'查一条私人记录',start_ms:500,end_ms:900});
  await waitForCondition(()=>turns.some(turn=>turn.phase==='handoff'));
  const turn=turns.find(turn=>turn.phase==='handoff')!;
  assert.equal(turn.user,'查一条私人记录');assert.equal(turn.speaker,'owner');
  assert.equal(turns.filter(item=>item.phase==='handoff').length,1);
  await h.speech(async()=>{
    const target={call_id:'live-native-result',identity:'owner',turn:turn.turn} as const;
    assert.equal(await h.call.respond('正在核实',{...target,progress:true}),true);
    assert.equal(commands.filter(event=>event.type==='session.thinking.append').length,1);
    assert.equal(await h.call.respond('核实后的主脑结果',target),true);
    assert.deepEqual(commands.filter(event=>event.type==='session.commentary.append').map(({delegation_id,content})=>[delegation_id,content]),
      [['native-delegation','【主脑·结果】核实后的主脑结果']]);
  });
  await waitForCondition(()=>played.length>0);
  assert.equal(commands.some(event=>event.type==='session.instructions.append'),false);
  assert.deepEqual(h.errors,[]);
});

test('Live binds delayed delegations to completed and trailing transcripts in voice-call-session',async t=>{
  const server=new WebSocketServer({host:'127.0.0.1',port:0,path:'/v1/live/sessions'});
  const peers:LiveTestSocket[]=[],commands:Record<string,any>[]=[],turns:CallTurn[]=[];
  server.on('connection',socket=>{peers.push(socket);socket.on('message',raw=>{
    const event=JSON.parse(String(raw));commands.push(event);
    if(event.type==='session.start')socket.send(JSON.stringify({type:'session.started',client_event_id:event.event_id,session:{id:'local-live',model:'gpt-live-1'}}));
    else if(event.type==='session.commentary.append')socket.send(JSON.stringify({type:'session.commentary.appended',client_event_id:event.event_id,start_ms:2500,end_ms:2500}));
  });});
  await new Promise<void>(resolve=>server.once('listening',resolve));const address=server.address() as AddressInfo;
  const h=managedSession({createFront:callbacks=>createGptLiveSession({...callbacks,baseURL:`http://127.0.0.1:${address.port}/v1`,
    model:'gpt-live-1',voice:'cedar',apiKey:'fixture-live-key'}),onTurn:turn=>{turns.push(turn);}});
  t.after(async()=>{await h.call.closeAll();for(const peer of peers)peer.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await h.call.open('live-delayed-delegation');await h.speech(undefined,64);
  await waitForCondition(()=>commands.filter(event=>event.type==='session.start').length===2);
  const peer=peers[1]!,send=(event:Record<string,unknown>)=>peer.send(JSON.stringify(event));
  send({type:'session.input_transcript.delta',delta:'First request.',start_ms:500,end_ms:900});
  send({type:'session.output_transcript.delta',delta:'',start_ms:910,end_ms:950});
  await waitForCondition(()=>turns.some(turn=>turn.route==='front_only'&&turn.user==='First request.'));
  const firstTurn=turns.find(turn=>turn.route==='front_only'&&turn.user==='First request.')!;
  send({type:'session.input_transcript.delta',delta:'Second request.',start_ms:1200,end_ms:1500});
  for(const [id,offset_ms] of [['unrelated',1100],['late',905],['late',905],['second',1600],['trailing',2100]] as const)
    send({type:'session.delegation.created',offset_ms,delegation:{id,target:'client'}});
  send({type:'session.input_transcript.delta',delta:'Trailing request.',start_ms:1700,end_ms:2000});
  await waitForCondition(()=>turns.filter(turn=>turn.phase==='handoff').length===3&&h.errors.length===1);
  const handoffs=turns.filter(turn=>turn.phase==='handoff');
  assert.deepEqual(handoffs.map(turn=>({user:turn.user,speaker:turn.speaker,completed_before_handoff:turn.completed_before_handoff})),[
    {user:'First request.',speaker:'owner',completed_before_handoff:true},
    {user:'Second request.',speaker:'owner',completed_before_handoff:undefined},
    {user:'Trailing request.',speaker:'owner',completed_before_handoff:undefined},
  ]);
  assert.equal(handoffs[0]!.turn,firstTurn.turn);
  assert.deepEqual(h.errors.map(error=>(error as Error).message),['GPT_LIVE_DELEGATION_TRANSCRIPT_UNAVAILABLE']);
  assert.equal(await h.call.respond('第一件结果',{call_id:'live-delayed-delegation',identity:'owner',turn:firstTurn.turn}),true);
  assert.equal(await h.call.respond('第三件结果',{call_id:'live-delayed-delegation',identity:'owner',turn:handoffs[2]!.turn}),true);
  assert.deepEqual(commands.filter(event=>event.type==='session.commentary.append').map(({delegation_id,content})=>[delegation_id,content]),[
    ['late','【主脑·结果】第一件结果'],
    ['trailing','【主脑·结果】第三件结果'],
  ]);
  send({type:'session.delegation.created',offset_ms:3000,delegation:{id:'abandoned',target:'client'}});
  await h.call.close('live-delayed-delegation','button');
  await new Promise(resolve=>setTimeout(resolve,550));
  assert.equal(h.errors.length,1,'closing the call cancels pending delegation attribution timers');
});

test('Qwen full-duplex outputDrained releases playing lock and flushes queued brain result note',async t=>{
  const sockets:FakeSocket[]=[];
  class FakeSocket extends EventEmitter {
    static OPEN=1;readyState=1;sent:Record<string,any>[]=[];
    constructor(){super();sockets.push(this);queueMicrotask(()=>{this.emit('open');this.incoming({type:'session.created'});});}
    incoming(event:unknown){this.emit('message',Buffer.from(JSON.stringify(event)));}
    send(wire:string){const event=JSON.parse(wire);this.sent.push(event);if(event.type==='session.update')queueMicrotask(()=>this.incoming({type:'session.updated'}));}
    close(){this.readyState=3;queueMicrotask(()=>this.emit('close'));}terminate(){this.close();}pause(){}resume(){}
  }
  const drain=Promise.withResolvers<void>();
  let drainEntered=false,played=0;
  const resources=createQwenVoiceResources({configuration:{usable:true,provider:'dashscope',model:'qwen3.8-omni-flash-realtime',
    dialect:'nested-audio',transcription_model:'fixture-asr',region:'cn-beijing',endpoint:'wss://fixture.invalid/realtime',voice:'Tina',
    instructions:'Fixture.',apiKey:'synthetic-offline-only',WebSocket:FakeSocket},
    authorizeWindow:async()=>{throw Error('unused');},authorizeFinal:async()=>{throw Error('unused');},onError:error=>{h.errors.push(error);}});
  const h=managedSession({createFront:callbacks=>resources.createFront(callbacks),
    createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length;},playedSamples:()=>played,interrupt:()=>{played=0;},
      drain:async()=>{drainEntered=true;await drain.promise;},close:async()=>{}})});
  t.after(async()=>{drain.resolve();await h.call.closeAll();});
  await h.call.open('qwen-duplex-drain');await h.speech(undefined,64);
  const socket=sockets.at(-1)!;
  await waitForCondition(()=>socket.sent.filter(event=>event.type==='session.update').length>=2);
  socket.incoming({type:'response.created',response:{id:'qwen-ack'}});
  socket.incoming({type:'response.audio.delta',response_id:'qwen-ack',delta:Buffer.from(new Int16Array(480).fill(500).buffer).toString('base64')});
  socket.incoming({type:'response.done',response:{id:'qwen-ack',status:'completed',output:[]}});
  await waitForCondition(()=>drainEntered&&played>0);
  let delivered=false;
  const delivering=h.call.respond('核对完成的结果',{call_id:'qwen-duplex-drain',identity:'owner',message_id:'qwen-res-1'}).then(ok=>{delivered=ok;return ok;});
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(delivered,false,'queued result note must stay held while Qwen duplex output is still draining');
  assert.equal(socket.sent.some(event=>event.type==='conversation.item.create'),false);
  assert.equal(socket.sent.some(event=>event.type==='response.create'),false);
  drain.resolve();
  await waitForCondition(()=>socket.sent.some(event=>event.type==='conversation.item.create'));
  const item=socket.sent.find(event=>event.type==='conversation.item.create')!.item;
  assert.equal(item.content[0].text,'【主脑·结果】核对完成的结果');
  socket.incoming({type:'conversation.item.created',item});
  assert.equal(await delivering,true);
  await waitForCondition(()=>socket.sent.some(event=>event.type==='response.create'));
  assert.equal(socket.sent.find(event=>event.type==='response.create')!.response.tool_choice,'none');
  assert.deepEqual(h.errors,[]);
});

for(const prior of ['audio','transcript'] as const)test(`Live audio continues after a ${prior} gap without a local cancel`,async t=>{
  const server=new WebSocketServer({host:'127.0.0.1',port:0,path:'/v1/live/sessions'}),peers:LiveTestSocket[]=[];let interruptions=0;
  server.on('connection',socket=>{peers.push(socket);socket.on('message',raw=>{const event=JSON.parse(String(raw));
    if(event.type==='session.start')socket.send(JSON.stringify({type:'session.started',client_event_id:event.event_id,session:{id:`live-${peers.length}`,model:'gpt-live-1'}}));
    if(event.type==='session.instructions.append')interruptions++;
  });});
  await new Promise<void>(resolve=>server.once('listening',resolve));const address=server.address() as AddressInfo,started=Promise.withResolvers<void>();let played=0;
  const h=managedSession({createFront:callbacks=>createGptLiveSession({baseURL:`http://127.0.0.1:${address.port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-live-key',
    ...callbacks,onEvent:event=>{if(event.type==='response.created')started.resolve();callbacks.onEvent(event);},...(callbacks.onError?{onError:callbacks.onError}:{}),...(callbacks.onClose?{onClose:callbacks.onClose}:{})}),
    createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length;},playedSamples:()=>played,interrupt:()=>{},drain:async()=>{},close:async()=>{}})});
  t.after(async()=>{await h.call.closeAll();for(const client of server.clients)client.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await h.call.open('live-gap-before-speech');peers[0]!.send(JSON.stringify(prior==='audio'?{type:'session.output_audio.delta',delta:Buffer.from(new Int16Array(96000).fill(1).buffer).toString('base64')}:{type:'session.output_transcript.delta',delta:'未播出的话'}));
  await started.promise;if(prior==='audio')await waitForCondition(()=>played>0);await new Promise(resolve=>setTimeout(resolve,650));await h.speech();
  assert.equal(interruptions,0);
  assert.equal(peers.length,1);assert.equal(h.call.active(),'live-gap-before-speech');
  assert.deepEqual(h.errors,[]);
});

test('Live input error reconnects and forwards audio queued during the replacement handshake',async t=>{
  const server=new WebSocketServer({host:'127.0.0.1',port:0,path:'/v1/live/sessions'}),inputs:Buffer[]=[];
  let connections=0,replacement!:()=>void,failed=false;
  server.on('connection',socket=>{const index=++connections;socket.on('message',raw=>{const event=JSON.parse(String(raw));
    if(event.type==='session.start'){
      const accept=()=>socket.send(JSON.stringify({type:'session.started',client_event_id:event.event_id,session:{id:`live-${index}`,model:'gpt-live-1'}}));
      if(index===1)accept();else replacement=accept;
    }else if(event.type==='session.input_audio.append'){
      const bytes=Buffer.from(event.audio,'base64');if(!bytes.some(Boolean))return;
      if(index===1&&!failed){failed=true;socket.send(JSON.stringify({type:'error',client_event_id:event.event_id,error:{type:'invalid_request_error',code:'invalid_audio',message:'Synthetic input failure'}}));}
      else if(index>1)inputs.push(bytes);
    }
  });});
  await new Promise<void>(resolve=>server.once('listening',resolve));const address=server.address() as AddressInfo;
  const h=managedSession({createFront:callbacks=>createGptLiveSession({baseURL:`http://127.0.0.1:${address.port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-live-key',
    ...callbacks,onEvent:callbacks.onEvent,...(callbacks.onError?{onError:callbacks.onError}:{}),...(callbacks.onClose?{onClose:callbacks.onClose}:{})})});
  t.after(async()=>{await h.call.closeAll();for(const client of server.clients)client.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await h.call.open('live-input-recovery');await h.speech();await waitForCondition(()=>!!replacement);
  for(let i=0;i<20;i++){h.call.pushPcm(new Int16Array(512).fill(2000));await settle();}h.call.pushPcm(new Int16Array(512));await settle();
  const admitted=()=>inputs.reduce((n,bytes)=>{for(let i=0;i<bytes.length;i+=2)if(bytes.readInt16LE(i)===2000)n++;return n;},0);
  replacement();await waitForCondition(()=>admitted()>=15359);assert.equal(admitted(),15359,'one resampled sample straddles the speech-to-silence boundary');
  assert.equal(connections,2);assert.equal(h.call.active(),'live-input-recovery');
  assert.deepEqual(h.errors.map(error=>(error as Error).message),['Synthetic input failure']);
});

test('Live recovery ends the call when all replacement connections fail',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  let disconnect!:()=>void,attempts=0;const states:{state:string;error?:string}[]=[];
  const h=managedSession({createFront:callbacks=>{
    return {continuous:true,connect:async()=>{disconnect??=()=>callbacks.onClose?.();if(++attempts>1)throw Error('offline');},
      appendAudio:()=>{},context:async()=>{},respond:async()=>({completed:true}),cancel:()=>{},close:()=>{}};
  },onState:(_id,state,extra)=>{states.push({state,...(extra?.error_code?{error:extra.error_code}:{})});}});
  t.after(()=>h.call.closeAll());await h.call.open('live-recovery-fails');disconnect();await settle();
  t.mock.timers.tick(250);await settle();t.mock.timers.tick(500);await settle();
  assert.equal(attempts,4);assert.equal(h.call.active(),undefined);
  assert.ok(states.some(item=>item.state==='failed'&&item.error==='VOICE_CALL_RECONNECT_FAILED'));
  assert.ok(states.some(item=>item.state==='closed'));
});

test('Live reconnect delivers a delegated result to the replacement and keeps only the latest microphone backlog',async t=>{
  type CallCallbacks=Parameters<Parameters<typeof createVoiceCallSession>[0]['createFront']>[0];
  const active:CallCallbacks[]=[],turns:CallTurn[]=[],audioByFront:Buffer[][]=[],notes:{index:number;note:BrainNote}[]=[];
  const replacement=Promise.withResolvers<void>();
  const h=managedSession({createFront:callbacks=>{
    let index:number;return {continuous:true,inputAudioBurstMs:3500,connect:async()=>{index=active.push(callbacks)-1;audioByFront[index]=[];if(index===2)await replacement.promise;},
      appendAudio:pcm=>{audioByFront[index]!.push(Buffer.from(pcm,'base64'));},context:async()=>{},respond:async()=>{assert.fail('retired results must never use respond');},
      note:async note=>{notes.push({index,note});},close:()=>{}};
  },onTurn:turn=>{turns.push(turn);}});
  t.after(async()=>{replacement.resolve();await h.call.closeAll();});await h.call.open('live-stale-scope');await h.speech(undefined,64);await h.speech();
  const owner=active[1]!,input={text:'查一下',start_ms:500,end_ms:1000};
  owner.onHandoff!({delegation_id:'retired',pending_transcript:input});
  const first=turns[0]!;
  owner.onClose?.();
  const result=h.call.respond('旧会话结果',{call_id:'live-stale-scope',identity:'owner',turn:first.turn,message_id:'lookup-result',behind:true});
  await waitForCondition(()=>active.length===3);
  const backlog=Array.from({length:40},(_,i)=>new Int16Array(1600).fill(i+1));
  for(const pcm of backlog){h.call.pushPcm(pcm);await settle();}
  owner.onHandoff!({delegation_id:'late-callback',pending_transcript:input});
  assert.deepEqual(notes,[],'delivery waits until the replacement is ready');
  replacement.resolve();assert.equal(await result,true);
  assert.deepEqual(notes,[{index:2,note:{id:'lookup-result',kind:'result',text:'旧会话结果',behind:true}}]);
  assert.equal(turns.length,1);
  assert.deepEqual(audioByFront[2],[Buffer.concat(backlog.slice(5).map(pcm=>Buffer.from(pcm.buffer)))]);
  await h.speech();assert.ok(audioByFront[2]!.length>1);assert.deepEqual(h.errors,[]);
});

test('pending and enrollment fronts answer a Live delegation without dispatching work or closing',async()=>{
  for(const scenario of [{mode:'ambient' as const},{enrollment_instructions:'fixture enrollment'}]){
    const turns:CallTurn[]=[],notes:BrainNote[]=[];let closed=0;
    let handoff!:NonNullable<Parameters<Parameters<typeof createVoiceCallSession>[0]['createFront']>[0]['onHandoff']>;
    const h=managedSession({createFront:callbacks=>({continuous:true,connect:async()=>{handoff=callbacks.onHandoff!;},
      appendAudio:()=>{},context:async()=>{},respond:async()=>({completed:true}),note:async note=>{notes.push(note);},close:()=>{closed++;}}),onTurn:turn=>{turns.push(turn);}});
    try{
      await h.call.open('live-denied',scenario);
      handoff({delegation_id:'denied'});
      assert.deepEqual(notes,[{id:'denied:denied',kind:'result',task:'denied',text:'还没确认现在说话的是主人本人，这件事现在办不了。'}]);
      assert.deepEqual(turns,[]);assert.deepEqual(h.errors,[]);assert.equal(closed,0);
    }finally{await h.call.closeAll();}
  }
});

test('prepare closes a real Live front without opening a billable session',async t=>{
  let connections=0;
  const server=createNetServer(socket=>{connections++;socket.destroy();});
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const address=server.address();assert.ok(address&&typeof address==='object');
  const h=managedSession({createFront:callbacks=>createGptLiveSession({baseURL:`http://127.0.0.1:${address.port}/v1`,
    model:'gpt-live-1',voice:'cedar',apiKey:'fixture-live-key',...callbacks,
    onEvent:callbacks.onEvent,...(callbacks.onError?{onError:callbacks.onError}:{}),...(callbacks.onClose?{onClose:callbacks.onClose}:{})})});
  t.after(()=>h.call.closeAll());h.call.prepare();
  await new Promise(resolve=>setTimeout(resolve,80));
  assert.equal(connections,0,'warm-up may construct and close the Live client but must not create a provider session');
});

test('a later plain owner utterance keeps a valid Live result and an aborted result stays silent',async t=>{
  const turns:CallTurn[]=[],spoken:string[]=[];
  let front!:Parameters<Parameters<typeof createVoiceCallSession>[0]['createFront']>[0];
  const h=managedSession({createFront:callbacks=>({
    continuous:true,connect:async()=>{front=callbacks;},appendAudio:()=>{},context:async()=>{},
    respond:async()=>{assert.fail('a native result cannot fall back to a generic reply');},
    note:async({task})=>{spoken.push(task!);},close:()=>{},
  }),onTurn:turn=>{turns.push(turn);}});
  t.after(()=>h.call.closeAll());await h.call.open('live-stale');await h.speech(undefined,64);
  front.onHandoff!({delegation_id:'older',pending_transcript:{text:'第一件事',start_ms:500,end_ms:900}});
  const target={call_id:'live-stale',identity:'owner' as const,turn:turns[0]!.turn};
  for(const id of ['ack','plain']){
    front.onEvent({type:'response.created',response:{id}});
    if(id==='plain')front.onInputTranscript!({text:'嗯',start_ms:1300,end_ms:1500});
    front.onEvent({type:'voice.output_idle',response_id:id});
  }
  await waitForCondition(()=>turns.some(turn=>turn.turn>target.turn&&turn.user==='嗯'&&turn.speaker==='owner'));
  await h.call.respond('已撤销的结果',{...target,signal:AbortSignal.abort()});
  assert.deepEqual(spoken,[]);
  await h.call.respond('有效的结果',target);assert.deepEqual(spoken,['older']);
});

test('Live reconnects after connection loss with heard history and the next admitted speech',async t=>{
  const server=new WebSocketServer({host:'127.0.0.1',port:0,path:'/v1/live/sessions'}),peers:LiveTestSocket[]=[],starts:Record<string,any>[]=[],inputs:{index:number;audio:Buffer}[]=[];
  const turns:CallTurn[]=[];
  server.on('connection',socket=>{const index=peers.push(socket)-1;socket.on('message',raw=>{const event=JSON.parse(String(raw));
    if(event.type==='session.start'){starts.push(event);socket.send(JSON.stringify({type:'session.started',client_event_id:event.event_id,session:{id:`live-${index}`,model:'gpt-live-1'}}));}
    if(event.type==='session.commentary.append')socket.send(JSON.stringify({type:'session.commentary.appended',client_event_id:event.event_id}));
    if(event.type==='session.input_audio.append'){const audio=Buffer.from(event.audio,'base64');if(audio.some(Boolean))inputs.push({index,audio});}
  });});
  await new Promise<void>(resolve=>server.once('listening',resolve));const address=server.address() as AddressInfo;
  const heard=Promise.withResolvers<string>(),drain=Promise.withResolvers<void>();let played=0;
  const h=managedSession({transcribeSpeech:async()=>heard.promise,
    createFront:callbacks=>createGptLiveSession({baseURL:`http://127.0.0.1:${address.port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-live-key',
      ...callbacks,onEvent:callbacks.onEvent,...(callbacks.onError?{onError:callbacks.onError}:{}),...(callbacks.onClose?{onClose:callbacks.onClose}:{})}),
    createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length;},playedSamples:()=>played,interrupt:()=>{played=0;},drain:()=>drain.promise,close:async()=>{}}),
    onTurn:turn=>{turns.push(turn);}});
  t.after(async()=>{heard.resolve('');drain.resolve();await h.call.closeAll();for(const peer of server.clients)peer.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await h.call.open('live-reset');await h.speech(undefined,64);await waitForCondition(()=>starts.length===2);
  await h.speech();await waitForCondition(()=>inputs.some(input=>input.index===1));
  peers[1]!.send(JSON.stringify({type:'session.input_transcript.delta',delta:'先谈日程',start_ms:500,end_ms:1000}));
  assert.equal(await h.call.respond('主脑提供的日程结果',{call_id:'live-reset',identity:'owner',message_id:'schedule-result'}),true);
  peers[1]!.send(JSON.stringify({type:'session.output_transcript.delta',delta:'听到的部分和未听到的后半段',start_ms:1100,end_ms:5000}));
  peers[1]!.send(JSON.stringify({type:'session.output_audio.delta',delta:Buffer.from(new Int16Array(96000).fill(1).buffer).toString('base64')}));
  await waitForCondition(()=>played>0);await new Promise(resolve=>setTimeout(resolve,550));
  peers[1]!.terminate();await waitForCondition(()=>h.errors.length>0);
  assert.equal(starts.length,2,'replacement waits for heard recognition');
  heard.resolve('听到的部分');await waitForCondition(()=>starts.length===3);
  assert.equal(turns.find(turn=>turn.assistant_heard==='partial')?.assistant,'听到的部分');
  assert.match(starts[2]!.session.instructions,/先谈日程/);assert.match(starts[2]!.session.instructions,/听到的部分/);
  assert.doesNotMatch(starts[2]!.session.instructions,/未听到的后半段/);
  await h.speech();
  await waitForCondition(()=>inputs.filter(input=>input.index===2).reduce((n,input)=>n+input.audio.length,0)>=30720);
  assert.equal(Buffer.concat(inputs.filter(input=>input.index===2).map(input=>input.audio)).length,30720,'the complete next sentence is sent once');
  assert.deepEqual(h.errors.map(error=>(error as Error).message),['GPT_LIVE_CONNECTION_CLOSED']);
});

test('a continuous frontend receives every live microphone frame during playback until close',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const received:Buffer[]=[],frames=[new Int16Array(512),new Int16Array(512).fill(1000),new Int16Array(512).fill(2000)];
  let emit!:(event:Record<string,unknown>)=>void;
  const h=managedSession({turns:{...managedTurns,score:async()=>assert.fail('continuous PCM must bypass end-of-turn scoring')},
    classifySpeech:async()=>assert.fail('continuous PCM must bypass classification'),transcribeSpeech:async()=>assert.fail('two short frames cannot reach the interruption window'),
    createFront:callbacks=>({continuous:true,connect:async()=>{emit=callbacks.onEvent;},
      appendAudio:audio=>{received.push(Buffer.from(audio,'base64'));},context:async()=>{},respond:async()=>({completed:true}),
      commitInput:()=>assert.fail('continuous PCM must bypass manual commit'),cancel:()=>assert.fail('short activity cannot cut playback'),close:()=>{}})});
  t.after(()=>h.call.closeAll());await h.call.open('native-pcm');
  h.call.pushPcm(frames[0]!);emit({type:'response.created',response:{id:'playing'}});emit(audio('playing',1,48000));
  t.mock.timers.tick(0);await settle();h.call.pushPcm(frames[1]!);h.call.pushPcm(frames[2]!);
  await h.call.close('native-pcm','button');h.call.pushPcm(new Int16Array(512).fill(9999));
  assert.deepEqual(received,frames.map(pcm=>Buffer.from(pcm.buffer)));assert.deepEqual(h.errors,[]);
});

test('duplex cuts once for verified words or a stop phrase and keeps microphone audio flowing during cancel',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const mic:Buffer[]=[],notes:BrainNote[]=[],turns:CallTurn[]=[],cancel=Promise.withResolvers<void>();
  let emit!:(event:Record<string,unknown>)=>void,words='',speaker:'owner'|'guest'|'assistant'|'unknown'='owner',cuts=0,cancels=0,played=0;
  const h=managedSession({
    identifySpeech:async(_samples,_ms,_signal,_at,_cache,scope)=>scope?.interrupt?{verdict:speaker}:true,
    transcribeSpeech:async samples=>samples.some(sample=>sample>0.06)?'听到的部分':words,
    createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length/2;},playedSamples:()=>played,
      interrupt:()=>{cuts++;played=0;},drain:async()=>{},close:async()=>{}}),
    createFront:callbacks=>({continuous:true,connect:async()=>{emit=callbacks.onEvent;},appendAudio:pcm=>{mic.push(Buffer.from(pcm,'base64'));},
      note:async note=>{notes.push(note);},context:async()=>{},respond:async()=>({completed:true}),close:()=>{},
      cancel:()=>{cancels++;return cancels===1?cancel.promise:undefined;}}),
    onTurn:turn=>{turns.push(turn);},
  });
  t.after(async()=>{cancel.resolve();await h.call.closeAll();});
  await h.call.open('native-onset');await h.speech(undefined,64);
  h.call.reportPlaybackBuffer('native-onset',100);
  const reply=async(id:string)=>{
    emit({type:'response.created',response:{id}});
    emit({type:'response.audio_transcript.delta',response_id:id,delta:'听到的部分和接下来这句'});
    emit(audio(id,3000,48000));t.mock.timers.tick(0);await settle();
  };
  await reply('first');
  for(const [role,text] of [['owner','咳咳'],['owner','嗯'],['guest','我想说话'],['assistant','我正在播报']] as const){
    speaker=role;words=text;await h.speech(undefined,12);
  }
  assert.equal(cuts,0);assert.equal(cancels,0);

  speaker='owner';words='我想补充一个条件';await h.speech(async()=>{
    assert.equal(cuts,1);assert.equal(cancels,1);
    const frame=new Int16Array(512).fill(1234);h.call.pushPcm(frame);
    assert.deepEqual(mic.at(-1),Buffer.from(frame.buffer));
  },12);
  const result=h.call.respond('查询结果',{call_id:'native-onset',identity:'owner',message_id:'result-during-cancel'});
  await settle();assert.equal(notes.length,0);
  cancel.reject(Error('fixture cancel failed'));
  assert.equal(await result,true);assert.equal(notes[0]?.text,'查询结果');
  assert.equal(h.call.active(),'native-onset');
  assert.deepEqual(h.errors.map(error=>(error as Error).message),['fixture cancel failed']);
  assert.equal(turns.find(turn=>turn.assistant_heard==='partial')?.assistant,'听到的部分');

  for(const [index,stop] of ['停','等一下'].entries()){
    await reply(stop);words=stop;await h.speech(undefined,7);
    assert.equal(cuts,index+2);assert.equal(cancels,index+2);
  }
  const baseCuts=cuts,baseCancels=cancels;
  for(const [role,stop,frames] of [['unknown','等等',15],['guest','停一下',10]] as const){
    await reply(`deny-${role}`);speaker=role;words=stop;
    const beforeMic=mic.length;
    await h.speech(undefined,frames);
    assert.equal(cuts,baseCuts,`${role} stop phrase must not cut playback`);
    assert.equal(cancels,baseCancels,`${role} stop phrase must not cancel playback`);
    assert.equal(mic.slice(beforeMic).some(buf=>buf.some(Boolean)),false,`${role} stop phrase must leak zero non-zero audio`);
  }
});

test('Live starts restricted, keeps judging non-owner windows and promotes once with call history',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const verdict of ['owner','uncertain','retry','unavailable'] as const){
    const permissions:(boolean|undefined)[]=[],paused=Promise.withResolvers<void>(),connected=Promise.withResolvers<void>();
    const card=Promise.withResolvers<void>(),approved=Promise.withResolvers<boolean>(),received:number[]=[];let decisions=0,gateDecisions=0,cards=0,ownerInstructions='';
    const answers=verdict==='retry'?['unknown','guest','unknown','owner'] as const:undefined;
    let restrictedInput!:(input:{text:string;start_ms:number;end_ms:number})=>void;
    const h=managedSession({...(verdict==='unavailable'?{openVad:undefined as never}:{}),
      identifySpeech:async(_samples,_ms,_signal,_at,_cache,scope)=>{
        if(scope?.interrupt){gateDecisions++;return {verdict:'owner',score:.82};}
        const answer=answers?.[decisions]??(verdict==='retry'||verdict==='unavailable'?'unknown':verdict);decisions++;
        return {verdict:answer,score:answer==='owner'?.82:.45};},
      confirmSpeech:async()=>{cards++;card.resolve();return approved.promise;},createFront:callbacks=>({
        continuous:true,connect:async()=>{permissions.push(callbacks.delegationEnabled);
          if(callbacks.delegationEnabled){ownerInstructions=callbacks.instructions;connected.resolve();await paused.promise;}
          else restrictedInput=callbacks.onInputTranscript!;},
        appendAudio:pcm=>{received.push(Buffer.from(pcm,'base64').readInt16LE());},
        respond:async()=>({completed:true}),context:async()=>{},close:()=>{},
      })});
    t.after(async()=>{paused.resolve();approved.resolve(false);await h.call.closeAll();});
    const source={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'fixture',consent_ref:'fixture',route_version:'fixture',output_modes:['text' as const]};
    await h.call.open('native-identity',{source,continuity:'paired-fixture'});
    restrictedInput({text:'明早的行程是什么',start_ms:500,end_ms:1000});
    await h.speech();assert.deepEqual(permissions,[false]);assert.equal(decisions,0);
    if(answers)t.mock.timers.tick(25000);
    await h.speech(undefined,64);
    if(verdict==='uncertain'){await card.promise;assert.deepEqual(permissions,[false]);approved.resolve(true);}
    if(answers){
      await card.promise;approved.resolve(false);
      await h.speech(undefined,64);await h.speech(undefined,64);
      assert.deepEqual(permissions,[false]);assert.equal(cards,1);
      await h.speech(undefined,64);
    }
    if(verdict!=='unavailable'){await connected.promise;assert.match(ownerInstructions,/最近的通话：\n未确认说话人: 明早的行程是什么/);}
    h.call.pushPcm(new Int16Array(512).fill(700));assert.equal(received.at(-1),700,'the restricted session still receives audio until the handover');
    paused.resolve();await settle();
    await h.speech(undefined,64);
    assert.deepEqual(permissions,verdict==='unavailable'?[false]:[false,true]);
    assert.equal(decisions,verdict==='unavailable'?0:answers?.length??1);
    assert.equal(gateDecisions>0,verdict!=='unavailable','post-promotion continuous speaker gate verifies subsequent owner speech');
    assert.deepEqual(h.errors.map(error=>(error as Error).message),verdict==='unavailable'?['GPT_LIVE_LOCAL_VOICE_AUTHORITY_REQUIRED']:[]);
    await h.call.closeAll();
  }
});

test('PLAN-0158 S4: promoted continuous call blocks stranger speech during playback and idle, then passes owner recovery and handoff',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const model={id:'plan-0158-s4',sha256:'e'.repeat(64),dim:16};
  const makeVec=(x:number,y=Math.sqrt(Math.max(0,1-x*x)),z=0)=>{const v=new Float32Array(16);v[0]=x;v[1]=y;v[2]=z;const n=Math.hypot(...v);return v.map(c=>c/n);};
  const ownerEnrolled=makeVec(1,0,0),ownerAlt=makeVec(0.2,Math.sqrt(0.96),0),strangerVec=makeVec(0,0,1);
  const source={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'fixture',consent_ref:'fixture',route_version:'fixture',output_modes:['text' as const]};
  for(const path of ['direct','faceid'] as const){
    const root=await mkdtemp(join(tmpdir(),`plan-0158-s4-${path}-`));
    const registry=new VoiceprintRegistry(new PosixStorage(root),model);
    t.after(async()=>{await registry.close();await rm(root,{recursive:true,force:true});});
    await registry.enrollOwner({speaker_model:model,channel:'file',mode:'replace',
      samples:Array.from({length:5},()=>({embedding:ownerEnrolled,speech_ms:2000})),at:'2026-12-15T00:00:00.000Z'});
    const frontAudio:Buffer[]=[],turns:CallTurn[]=[];
    let activeCallbacks!:Parameters<Parameters<typeof createVoiceCallSession>[0]['createFront']>[0];
    let cuts=0,cancels=0,played=0,words='等等';
    const ownerCallVec=path==='direct'?ownerEnrolled:ownerAlt;
    const h=managedSession({
      voiceprint:registry,
      identifySpeech:async(samples,ms,_signal,observed,_cache,scope)=>{
        const sample=Math.round((samples[0]??0)*32768);
        const embedding=sample===2222?strangerVec:ownerCallVec;
        const result=await registry.identify(embedding,{
          speech_ms:ms,mode:scope?.interrupt?'interrupt':'call',observed_at:observed??new Date().toISOString(),
          channel:'call',principal_id:source.principal_id,device_id:source.device_id,
          ...(scope?.call_id&&scope.trust_call?{call_id:scope.call_id}:{}),
          ...(scope?.microphone_id?{microphone_id:scope.microphone_id}:{}),
          ...(scope?.learning===false?{learning:false}:{}),
          quality:speechQuality(samples),
        });
        const verdict=result.kind==='owner'?(result.band==='verified'?'owner':'uncertain'):result.kind==='speaker'?'guest':result.kind;
        return {verdict,embedding,...(result.kind==='owner'?{score:result.score,...(result.call_only?{call_only:true as const}:{}),...(result.trust_window?{trust_window:true as const}:{})}:{})};
      },
      confirmSpeech:async()=>{
        registry.openTrustWindow({principal_id:source.principal_id,device_id:source.device_id},{call_id:`s4-${path}`,channel:'call',at:new Date().toISOString()});
        return true;
      },
      transcribeSpeech:async()=>words,
      createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length;},playedSamples:()=>played,interrupt:()=>{cuts++;played=0;},drain:async()=>{},close:async()=>{}}),
      createFront:callbacks=>({
        continuous:true,connect:async()=>{activeCallbacks=callbacks;},
        appendAudio:pcm=>{if(callbacks.delegationEnabled)frontAudio.push(Buffer.from(pcm,'base64'));},
        note:async()=>{},context:async()=>{},respond:async()=>({completed:true}),cancel:()=>{cancels++;},close:()=>{},
      }),
      onTurn:turn=>{turns.push(turn);},
    });
    t.after(()=>h.call.closeAll());
    const speak=async(value:number,frames:number)=>{
      for(let i=0;i<frames;i++){h.call.pushPcm(new Int16Array(512).fill(value));await settle();}
      h.call.pushPcm(new Int16Array(512));await settle();
    };
    const countValue=(buffers:Buffer[],target:number)=>buffers.reduce((n,b)=>{for(let i=0;i<b.length;i+=2)if(b.readInt16LE(i)===target)n++;return n;},0);
    await h.call.open(`s4-${path}`,{source,continuity:'paired-s4'});
    // Turn 1 promotes to owner (direct voiceprint or Face ID confirmation) and seeds shared call anchor.
    await speak(1111,64);
    assert.equal(activeCallbacks.delegationEnabled,true,`${path} promotion must reach owner front`);
    if(path==='direct')assert.equal((await registry.owner('call')).samples,0,'direct liveIdentity promotion must not persist durable learning');

    // Stranger barge-in during playback: 0 cuts, 0 cancels, 0 non-zero stranger PCM in appendAudio.
    activeCallbacks.onEvent({type:'response.created',response:{id:'reply-1'}});
    activeCallbacks.onEvent(audio('reply-1',3000,48000));
    t.mock.timers.tick(0);await settle();
    const beforePlaybackStranger=frontAudio.length;
    words='等等';
    await speak(2222,16);
    assert.equal(cuts,0,`${path}: stranger stop phrase during playback must not cut`);
    assert.equal(cancels,0,`${path}: stranger stop phrase during playback must not cancel`);
    assert.equal(countValue(frontAudio.slice(beforePlaybackStranger),2222),0,`${path}: zero stranger PCM during playback`);
    assert.equal(frontAudio.slice(beforePlaybackStranger).some(b=>b.some(Boolean)),false);

    // End playback, then stranger speaks during idle: 0 non-zero stranger PCM in appendAudio.
    activeCallbacks.onEvent({type:'voice.output_idle',response_id:'reply-1'});await settle();
    const beforeIdleStranger=frontAudio.length;
    words='帮我查一下余额';
    await speak(2222,16);
    assert.equal(countValue(frontAudio.slice(beforeIdleStranger),2222),0,`${path}: zero stranger PCM during idle`);
    assert.equal(frontAudio.slice(beforeIdleStranger).some(b=>b.some(Boolean)),false);

    // Immediate owner recovery speech flows completely into appendAudio and can handoff.
    const beforeOwnerRecovery=frontAudio.length;
    words='帮我查一下明天的日程';
    await speak(1234,16);
    assert.equal(countValue(frontAudio.slice(beforeOwnerRecovery),1234),16*512,`${path}: complete owner recovery PCM must reach appendAudio with zero dropped samples`);
    activeCallbacks.onHandoff!({delegation_id:`handoff-${path}`,pending_transcript:{text:'帮我查一下明天的日程',start_ms:100,end_ms:600}});
    await settle();
    const delegated=turns.find(turn=>turn.phase==='handoff');
    assert.equal(delegated?.speaker,'owner');assert.equal(delegated?.route,'handoff');
    assert.equal(delegated?.user,'帮我查一下明天的日程');
    assert.deepEqual(h.errors,[]);
    await h.call.closeAll();
  }
});

test('PLAN-0158 S2: shared call anchor enables fast owner verify and keyword interrupts with complete redirect audio',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const model={id:'plan-0158-s2',sha256:'f'.repeat(64),dim:16};
  const makeVec=(x:number)=>{const v=new Float32Array(16);v[0]=x;v[1]=Math.sqrt(Math.max(0,1-x*x));return v;};
  const ownerEnrolled=makeVec(1),turn1Owner=makeVec(0.8),shortRedirectOwner=makeVec(0.55);
  const root=await mkdtemp(join(tmpdir(),'plan-0158-s2-'));
  const registry=new VoiceprintRegistry(new PosixStorage(root),model);
  t.after(async()=>{await registry.close();await rm(root,{recursive:true,force:true});});
  await registry.enrollOwner({speaker_model:model,channel:'file',mode:'replace',
    samples:Array.from({length:5},()=>({embedding:ownerEnrolled,speech_ms:2000})),at:'2026-12-15T00:00:00.000Z'});
  const source={principal_id:'owner',device_id:'phone',device_type:'phone' as const,channel:'fixture',consent_ref:'fixture',route_version:'fixture',output_modes:['text' as const]};
  const ownerAudio:Buffer[]=[];
  let activeCallbacks!:Parameters<Parameters<typeof createVoiceCallSession>[0]['createFront']>[0];
  let cuts=0,cancels=0,played=0,words='',keywordFrames=0,triggerKeywordAt=0;
  const h=managedSession({
    voiceprint:registry,
    openKeywords:async()=>({write:async()=>triggerKeywordAt>0&&++keywordFrames===triggerKeywordAt?[{keyword:'停一下',at_sample:keywordFrames*512}]:[],finish:async()=>[],close:async()=>{}}),
    identifySpeech:async(samples,ms,_signal,observed,_cache,scope)=>{
      const sample=Math.round((samples[0]??0)*32768);
      // Turn-1 promotion uses turn1Owner (raw owner vs enrolled, seeds anchor); turn-2 barge-ins use shortRedirectOwner (raw uncertain 0.55 vs enrolled, owner via shared anchor!).
      const embedding=sample===1111?turn1Owner:shortRedirectOwner;
      const result=await registry.identify(embedding,{
        speech_ms:ms,mode:scope?.interrupt?'interrupt':'call',observed_at:observed??new Date().toISOString(),
        channel:'call',principal_id:source.principal_id,device_id:source.device_id,
        ...(scope?.call_id&&scope.trust_call?{call_id:scope.call_id}:{}),
        ...(scope?.learning===false?{learning:false}:{}),
        quality:speechQuality(samples),
      });
      const verdict=result.kind==='owner'?(result.band==='verified'?'owner':'uncertain'):result.kind==='speaker'?'guest':result.kind;
      return {verdict,embedding,...(result.kind==='owner'?{score:result.score,...(result.call_only?{call_only:true as const}:{}),...(result.trust_window?{trust_window:true as const}:{})}:{})};
    },
    transcribeSpeech:async()=>words,
    createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length;},playedSamples:()=>played,interrupt:()=>{cuts++;played=0;},drain:async()=>{},close:async()=>{}}),
    createFront:callbacks=>({
      continuous:true,connect:async()=>{activeCallbacks=callbacks;},
      appendAudio:pcm=>{if(callbacks.delegationEnabled)ownerAudio.push(Buffer.from(pcm,'base64'));},
      note:async()=>{},context:async()=>{},respond:async()=>({completed:true}),cancel:()=>{cancels++;},close:()=>{},
    }),
  });
  t.after(()=>h.call.closeAll());
  const countValue=(buffers:Buffer[],target:number)=>buffers.reduce((n,b)=>{for(let i=0;i<b.length;i+=2)if(b.readInt16LE(i)===target)n++;return n;},0);
  const startPlayback=async(id:string)=>{
    activeCallbacks.onEvent({type:'response.created',response:{id}});
    activeCallbacks.onEvent(audio(id,3000,48000));
    t.mock.timers.tick(0);await settle();
  };
  await h.call.open('s2-anchor',{source,continuity:'paired-s2'});
  for(let i=0;i<64;i++){h.call.pushPcm(new Int16Array(512).fill(1111));await settle();}
  h.call.pushPcm(new Int16Array(512));await settle();
  assert.equal(activeCallbacks.delegationEnabled,true);

  // 1) Fast verify interrupt (320 ms, 10 frames) with raw-uncertain voice promoted via shared call anchor.
  await startPlayback('reply-verify');
  const beforeVerify=ownerAudio.length;
  words='换个方案查一下';
  for(let i=0;i<12;i++){h.call.pushPcm(new Int16Array(512).fill(2345));await settle();}
  assert.equal(cuts,1,'shared call anchor promotes 320 ms verify window for fast owner_onset cut');
  assert.equal(cancels,1);
  h.call.pushPcm(new Int16Array(512));await settle();
  assert.equal(countValue(ownerAudio.slice(beforeVerify),2345),12*512,'complete redirect audio preserved from sample 0');

  // 2) Fast keyword interrupt (224 ms, 7 frames) before silence with complete audio preserved.
  await startPlayback('reply-keyword');
  const beforeKeyword=ownerAudio.length;
  words='停一下';keywordFrames=0;triggerKeywordAt=7;
  for(let i=0;i<7;i++){h.call.pushPcm(new Int16Array(512).fill(3456));await settle();}
  assert.equal(cuts,2,'shared call anchor cuts on 224 ms keyword window without waiting for silence');
  assert.equal(cancels,2);
  h.call.pushPcm(new Int16Array(512));await settle();
  assert.equal(countValue(ownerAudio.slice(beforeKeyword),3456),7*512,'complete keyword redirect audio preserved from sample 0');
  assert.deepEqual(h.errors,[]);
});

test('R3 a front without vision receives no cached or streamed camera frames across turns',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  let emit!:(event:Record<string,unknown>)=>void,images=0,instructions='';
  const h=managedSession({createFront:callbacks=>{emit=callbacks.onEvent;instructions=callbacks.instructionsFor?.(false)??callbacks.instructions;
    return {continuous:true,vision:false,connect:async()=>{},appendAudio:()=>{},appendImage:()=>{images++;},context:async()=>{},
      respond:async()=>({completed:true}),cancel:()=>{},close:()=>{}};}});
  t.after(()=>h.call.closeAll());await h.call.open('audio-only-camera');
  for(let turn=0;turn<2;turn++){
    h.call.pushImage('fixture-camera-frame');await h.speech();
    const id=`camera-answer-${turn}`;emit({type:'response.created',response:{id}});emit(audio(id));
    t.mock.timers.tick(0);await settle();emit({type:'voice.output_idle',response_id:id});await settle();
  }
  assert.equal(images,0,'the selected front capability gates both caching and forwarding');
  assert.match(instructions,/不接收摄像头画面，不能声称当下看见/);assert.deepEqual(h.errors,[]);
});

test('R3 avatar changes after reconnect history never mutate immutable frontend instructions',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  type CallCallbacks=Parameters<Parameters<typeof createVoiceCallSession>[0]['createFront']>[0];
  const fronts:CallCallbacks[]=[],avatars:boolean[]=[];
  let mutations=0,played=0;
  const h=managedSession({createFront:callbacks=>{
    return {continuous:true,instructionsMutable:false,connect:async()=>{fronts.push(callbacks);},appendAudio:()=>{},context:async()=>{},respond:async()=>({completed:true}),
      setInstructions:()=>{mutations++;throw Error('GPT_LIVE_INSTRUCTIONS_IMMUTABLE');},cancel:()=>{},close:()=>{}};},
    createPlayout:()=>({open:async()=>{},push:pcm=>{played+=pcm.length;},playedSamples:()=>played,interrupt:()=>{},drain:async()=>{},close:async()=>{},
      setCallAvatar:async enabled=>{avatars.push(enabled);}})});
  t.after(()=>h.call.closeAll());await h.call.open('immutable-avatar');await h.speech(undefined,64);const first=fronts[1]!;
  first.onInputTranscript!({text:'本地识别',start_ms:500,end_ms:900});
  first.onEvent({type:'response.created',response:{id:'history'}});first.onEvent({type:'response.audio_transcript.delta',response_id:'history',delta:'已收到。'});first.onEvent(audio('history'));
  t.mock.timers.tick(0);await settle();first.onEvent({type:'voice.output_idle',response_id:'history'});await settle();
  first.onClose?.();await settle();assert.equal(fronts.length,3);assert.match(fronts[2]!.instructions,/本地识别/);
  await h.call.setAvatar('immutable-avatar',true);await h.call.setAvatar('immutable-avatar',false);
  assert.deepEqual(avatars,[true,false]);assert.equal(mutations,0);assert.deepEqual(h.errors,[]);
});

test('R3 provider fallback diagnostics distinguish settings failure from network reachability',async t=>{
  for(const [reason,code] of [['configuration_unavailable','OPENAI_CONFIGURATION_UNAVAILABLE_USING_QWEN'],['unreachable','OPENAI_UNREACHABLE_USING_QWEN']]){
    const diagnostics:Record<string,unknown>[]=[];
    const h=managedSession({onDiagnostic:event=>diagnostics.push(event),createFront:callbacks=>({
      connect:async()=>callbacks.onEvent({type:'voice.provider_fallback',reason}),appendAudio:()=>{},context:async()=>{},respond:async()=>({completed:true}),close:()=>{}})});
    try{await h.call.open('fallback-reason');assert.equal(diagnostics[0]?.code,code);assert.deepEqual(h.errors,[]);}finally{await h.call.closeAll();}
  }
});

type ReplyWrite={seq:number;epoch:string;timebase:string;start_ms:number;end_ms:number;bytes:Buffer;commit:Promise<Buffer>};
async function replyArchiveHarness(t:TestContext,opts:{budget?:Partial<FormalPcmResources['budget']>;videoCall?:Parameters<typeof createPersistentPublicExecutionOwner>[0]['videoCall'];captureGate?:()=>Promise<void>|undefined}={}) {
  const directory=await mkdtemp(join(tmpdir(),'paios-reply-batch-'));
  const storage=new PosixStorage(join(directory,'data'));
  const base=Date.now(),errors:unknown[]=[],published:Record<string,unknown>[]=[],writes:ReplyWrite[]=[],ended:{rawRef:string;endedBy:string|undefined}[]=[];
  let playedSamples=0,front!:{onEvent(event:Record<string,unknown>):void};
  const sessionRef={ref_type:'RealtimeSession',ref_id:'01900000-0000-7000-8000-000000000001',object_version:'1',canonical_payload_sha256:'a'.repeat(64)} as const;
  const leaseRef={...sessionRef,ref_type:'DeviceLease',ref_id:'01900000-0000-7000-8000-000000000002'} as const;
  const principal={opaque:'reply-batch-principal'},policy='reply-batch-policy',deviceId='phone',continuityId='reply-batch-continuity',identity='terminal';
  const lease=createDeviceLease({deviceLeaseRef:leaseRef,realtimeSessionRef:sessionRef,continuityId,userId:'owner',deviceId,
    issuedAt:new Date(base).toISOString() as never,policy:{allowed:true,capabilities:['data','audio'],purpose:'assistant',
      leaseExpiresAt:new Date(base+1800000).toISOString() as never,revocable:true,policyDecisionRef:policy}});
  const session={realtimeSessionRef:sessionRef,userId:'owner',continuityId,state:'active',continuityState:'active',connectionEpoch:'1',
    continuityExpiresAt:new Date(base+1800000).toISOString(),activeDeviceId:deviceId,activeDeviceLeaseRef:leaseRef,revision:'1',
    binding:{state:'connected',realtimeSessionRef:sessionRef,deviceLeaseRef:leaseRef,continuityId,deviceId,connectionEpoch:'1'}};
  const input={request:{request_id:'reply-batch-bootstrap'},bearer:{principal,deviceId},governance:{controlled:true},
    authority:{gateway:{identity:'reply-batch-gateway',roomName:'room'},credential_expires_at:new Date(base+60000).toISOString()},
    currentBinding:{realtimeSessionRef:sessionRef,deviceLeaseRef:leaseRef,continuityId,connectionEpoch:'1',credentialIdentity:identity,credentialRoom:'room'},
    enabledMedia:{data:true,audio:true,video:false}} as unknown as RealtimeBootstrapConnectedInput;
  const t03={ownerContext:{resolve:async()=>({userId:'owner',deviceId,purpose:'assistant',capabilities:['data','audio'],occurredAt:new Date(base).toISOString()})},
    formalWatchPrimaryAuthority:{resolve:async()=>({userId:'owner',deviceId,principalRef:principal,policyDecisionRef:policy})},
    readCurrentAuthority:()=>({deviceType:'phone' as const,capabilities:PHONE_CAPABILITIES,userId:'owner',deviceId,principal,policyDecisionRef:policy,
      allowedMediaCapabilities:['data','audio'],governance:{consent_record_refs:[{ref_type:'ConsentRecord',ref_id:'controlled-consent'}]}})};
  const listeners=new Map<string,Set<(...args:readonly unknown[])=>void>>();
  const emit=(event:string,...args:unknown[])=>{for(const listener of [...listeners.get(event)??[]])listener(...args);};
  const remoteParticipants=new Map<string,{identity:string;info:{state:number};trackPublications:Map<string,unknown>}>();
  const room={isConnected:true,remoteParticipants,
    on:(event:string,listener:(...args:readonly unknown[])=>void)=>{const group=listeners.get(event)??new Set();group.add(listener);listeners.set(event,group);},
    off:(event:string,listener:(...args:readonly unknown[])=>void)=>{listeners.get(event)?.delete(listener);},
    localParticipant:{sendText:async()=>{},publishData:async(bytes:Uint8Array)=>{published.push(JSON.parse(Buffer.from(bytes).toString()));},
      publishTrack:async()=>({sid:'reply-batch-phone',waitForSubscription:async()=>{}}),unpublishTrack:async()=>{}}};
  t.mock.method(LocalSpeechEngine,'open',async()=>({openCallVad:async()=>({write:async()=>[],close:async()=>{}}),transcribe:async()=>({text:''}),close:async()=>{}} as unknown as LocalSpeechEngine));
  t.mock.method(AudioSource.prototype,'captureFrame',async(frame:{data:Int16Array})=>{const gate=opts.captureGate?.();if(gate)await gate;playedSamples+=frame.data.length;});
  t.mock.method(AudioSource.prototype,'waitForPlayout',async()=>{});
  t.mock.method(LocalAudioTrack,'createAudioTrack',()=>({sid:'reply-batch-phone',close:async()=>{}} as unknown as LocalAudioTrack));
  const configuration:MediaReplayConfiguration={fixture_only:true,
    stream_budget:{max_chunk_bytes:65536,max_total_bytes:262144,max_chunks:256,max_revisions:256,max_seq:256},
    alignment:{max_chunks:256,max_visual_refs:4,max_frame_gap_ms:100,max_uncertainty_ms:2},
    processing:{policy_version:'reply-batch-test',max_inflight:2,max_input_bytes:262144,timeout_ms:10000,allow_external:false,allow_replay:true,allow_partial:true},
    max_segments:2,max_window_ms:10000,audio:{provider:'local_sherpa',config:fakeSpeechConfig(join(directory,'never-loaded'))}};
  const voice={...createQwenVoiceResources({configuration:{usable:true,provider:'dashscope',model:'qwen3.8-omni-flash-realtime',region:'cn-beijing',
    endpoint:'wss://scripted.invalid/api-ws/v1/realtime',voice:'Tina',instructions:'只产候选。',apiKey:'scripted-offline-only'},
    ...createFormalVoiceAuthority(storage),onError:(error:unknown)=>{errors.push(error);}}),
    frontTurns:{config:{enabled:true},score:async()=>1} as never,classifyCall:async()=>({stop:false,guests:'unchanged' as const}),
    createFront:(callbacks:{onEvent(event:Record<string,unknown>):void})=>{front=callbacks;
      return {connect:async()=>{},appendAudio:()=>{},appendImage:()=>{},close:()=>{},context:async()=>{},respond:async()=>({completed:true}),
        commitInput:()=>{},requestReply:async()=>({completed:true}),setInstructions:async()=>{}};}};
  const owner=await createPersistentPublicExecutionOwner({executionOwner:'hermes_text',deviceId,t03:t03 as never,
    readCurrentBindingInAdmission:async()=>({session,lease} as unknown as RealtimeCurrentBindingProjection),
    readCurrentBinding:async()=>({session,lease} as unknown as RealtimeCurrentBindingProjection),
    participant:{roomPort:room,disconnect:async()=>{room.isConnected=false;emit(RoomEvent.Disconnected);}} as never,
    credentialFence:{verify:async()=>({active:false}),withAdmission:async(_tuple:unknown,consume:(client?:unknown)=>Promise<unknown>)=>consume({controlled:'admission-client'})} as never,
    pcm:{configuration,producer:{device_type:'phone',channel:'rtc_pcm_and_text'},
      budget:{max_frame_samples:1024,max_pending_frames:64,max_pending_bytes:262144,max_samples:240000,...opts.budget},
      streamFactory:()=>new ReadableStream({start(){}}),
      clock:{evidence:'synthetic',resolve:async(_binding,chunk)=>({modality:chunk.modality,track_id:chunk.track_id,stream_epoch:chunk.stream_epoch,
        source_timebase_id:chunk.source_range.timebase_id,target_timebase_id:'utc_epoch_ms',offset_ms:base+1,drift_ppm:0,uncertainty_ms:1,basis_ref:'controlled-clock'})}},
    central:{storage,native:sourceClient({create:async()=>({run_id:'r',session_id:'s',conversation_session_id:'s',status:'running'}),
      status:async()=>({run_id:'r',session_id:'s',conversation_session_id:'s',status:'running'}),
      cancel:async()=>({run_id:'r',session_id:'s',conversation_session_id:'s',status:'cancelled'})}),
      admission:{max_pending_events:256,max_pending_bytes:524288,max_event_age_ms:60000,poll_interval_ms:5,native_idempotency_retention_ms:60000,policy_version:'reply-batch-test'},
      skill:'reply-batch-test',session_folding:true,max_event_bytes:65536,max_read_bytes:65536,
      http:{internal_token:'reply-batch-test-token-no-secret',max_request_bytes:65536,request_timeout_ms:10000},voice},
    ...(opts.videoCall?{videoCall:opts.videoCall}:{}),onError:error=>{errors.push(error);}});
  t.after(async()=>{await Promise.resolve(owner.bridge.close?.()).catch(()=>{});await rm(directory,{recursive:true,force:true});});
  const runtime=owner.assembly.runtime,archive=runtime.existingArchive();
  t.mock.method(runtime,'callContext',async()=>'owner context');
  const admit=runtime.admitMedia.bind(runtime),endSession=archive.endSession.bind(archive);
  t.mock.method(runtime,'admitMedia',async(...args:Parameters<typeof runtime.admitMedia>)=>{
    const pending=admit(...args);const [raw,_source,chunk]=args;
    if(chunk.track_id==='assistant_reply'){
      assert.equal(chunk.source_range.kind,'interval');
      writes.push({seq:chunk.seq,epoch:chunk.stream_epoch,timebase:chunk.source_range.timebase_id,
        start_ms:chunk.source_range.start_ms,end_ms:chunk.source_range.end_ms,bytes:Buffer.from(raw.payload),
        commit:pending.then(async admitted=>Buffer.from((await archive.readExactChunk((await admitted.commit).event,chunk,65536)).bytes))});
    }
    return pending;
  });
  t.mock.method(archive,'endSession',async(rawRef:string,endedBy?:string)=>{ended.push({rawRef,endedBy});return endSession(rawRef,endedBy);});
  await owner.bridge.onBootstrapConnected!(input);
  const sendText=(body:unknown)=>{
    if(!remoteParticipants.has(identity)){const peer={identity,info:{state:2},trackPublications:new Map()};remoteParticipants.set(identity,peer);emit(RoomEvent.ParticipantConnected,peer);}
    emit(RoomEvent.DataReceived,Buffer.from(JSON.stringify(body)),{identity},DataPacketKind.KIND_RELIABLE,FORMAL_TEXT_INPUT_TOPIC);
  };
  const playReply=(id:string,pcm:Int16Array)=>{
    front.onEvent({type:'response.created',response:{id}});
    front.onEvent({type:'response.audio.delta',response_id:id,delta:Buffer.from(pcm.buffer,pcm.byteOffset,pcm.byteLength).toString('base64')});
    front.onEvent({type:'response.done',response:{id,status:'completed'}});
  };
  return {owner,published,writes,ended,errors,sendText,playReply,played:()=>playedSamples};
}

test('batched assistant reply archiving writes a 3 s reply in at most 6 batches with identical bytes, source_range and timebase',async t=>{
  const samples=new Int16Array(72000);
  for(let i=0;i<samples.length;i++)samples[i]=((i*131+17)&0x7fff)-0x4000;
  const expected=Buffer.from(samples.buffer,samples.byteOffset,samples.byteLength);
  await t.test('batched archive_batch writes <= 6 batches with identical bytes and ranges',async st=>{
    const h=await replyArchiveHarness(st,{budget:{archive_batch:{max_delay_ms:500,max_frames:25,max_bytes:65536}}});
    h.sendText({operation:'call_open',call_id:'reply-batched'});
    await waitForCondition(()=>h.published.some(p=>p.call_id==='reply-batched'&&p.state==='live'));
    h.playReply('r-batched',samples);
    await waitForCondition(()=>h.played()===samples.length);
    h.sendText({operation:'call_close',call_id:'reply-batched'});
    await waitForCondition(()=>h.published.some(p=>p.call_id==='reply-batched'&&p.state==='closed'));
    await waitForCondition(()=>h.ended.some(e=>e.endedBy==='call_hangup'));
    const ordered=[...h.writes].sort((a,b)=>a.seq-b.seq);
    const committed=await Promise.all(ordered.map(w=>w.commit));
    assert.ok(ordered.length>=1&&ordered.length<=6,`expected <= 6 batches for 3 s reply, got ${ordered.length}`);
    assert.equal(Buffer.concat(committed).equals(expected),true,'committed reply bytes match original 3 s PCM');
    assert.equal(new Set(ordered.map(w=>w.epoch)).size,1);
    assert.equal(new Set(ordered.map(w=>w.timebase)).size,1);
    assert.equal(ordered[0]!.timebase,`played-pcm:${ordered[0]!.epoch}`);
    assert.equal(ordered[0]!.start_ms,0);assert.equal(ordered.at(-1)!.end_ms,3000);
    for(let i=0;i<ordered.length;i++){
      assert.equal(ordered[i]!.seq,i);
      if(i>0)assert.equal(ordered[i]!.start_ms,ordered[i-1]!.end_ms);
    }
    st.diagnostic(`3 s reply (150 frames): batched=${h.writes.length} transactions`);
    assert.deepEqual(h.errors,[]);
  });
});

test('batched assistant reply archiving flushes buffered frames on rollover, playback_gap, route switch, finishCallArchive and close',async t=>{
  const batch={max_delay_ms:1000,max_frames:25,max_bytes:65536};
  const clip=(value:number,frames:number)=>new Int16Array(frames*480).fill(value);

  await t.test('rollover and finishCallArchive flush immediately without losing bytes',async st=>{
    const h=await replyArchiveHarness(st,{budget:{max_samples:1440,archive_batch:batch}});
    h.sendText({operation:'call_open',call_id:'rollover-call'});
    await waitForCondition(()=>h.published.some(p=>p.call_id==='rollover-call'&&p.state==='live'));
    const audio5=new Int16Array(2400);for(let i=0;i<audio5.length;i++)audio5[i]=(i%300)-150;
    h.playReply('roll',audio5);
    await waitForCondition(()=>h.played()===2400&&h.writes.length===1);
    assert.equal(h.writes[0]!.bytes.length,1440*2,'rollover flushes first 3 frames immediately');
    assert.equal(h.writes[0]!.start_ms,0);assert.equal(h.writes[0]!.end_ms,60);
    await waitForCondition(()=>h.ended.some(e=>e.endedBy==='bounded_rollover'));
    h.sendText({operation:'call_close',call_id:'rollover-call'});
    await waitForCondition(()=>h.published.some(p=>p.call_id==='rollover-call'&&p.state==='closed')&&h.writes.length===2&&h.ended.some(e=>e.endedBy==='call_hangup'));
    assert.notEqual(h.writes[0]!.epoch,h.writes[1]!.epoch);
    assert.equal(h.writes[1]!.start_ms,0);assert.equal(h.writes[1]!.end_ms,40);
    assert.deepEqual(Buffer.concat(await Promise.all(h.writes.map(w=>w.commit))),Buffer.from(audio5.buffer));
    assert.deepEqual(h.errors,[]);
  });

  await t.test('playback_gap flushes buffered pre-gap frames and starts a new epoch',async st=>{
    let markTransient=false;
    const reserve=CallPcmBudget.prototype.reserve;
    st.mock.method(CallPcmBudget.prototype,'reserve',function(this:CallPcmBudget,samples:number){
      const credit=reserve.call(this,samples);if(markTransient)credit.transient=true;return credit;
    });
    const h=await replyArchiveHarness(st,{budget:{archive_batch:batch}});
    h.sendText({operation:'call_open',call_id:'gap-call'});
    await waitForCondition(()=>h.published.some(p=>p.call_id==='gap-call'&&p.state==='live'));
    const beforeGap=clip(31,2),afterGap=clip(67,2);
    h.playReply('pre-gap',beforeGap);
    await waitForCondition(()=>h.played()===960);
    assert.equal(h.writes.length,0,'pre-gap frames stay buffered below max_frames and max_delay_ms');
    markTransient=true;try{h.playReply('transient-cue',clip(99,1));}finally{markTransient=false;}
    await waitForCondition(()=>h.played()===1440&&h.writes.length===1);
    assert.deepEqual(await h.writes[0]!.commit,Buffer.from(beforeGap.buffer),'playback_gap flushes buffered pre-gap frames immediately');
    h.playReply('post-gap',afterGap);
    await waitForCondition(()=>h.played()===2400&&h.ended.some(e=>e.endedBy==='playback_gap'));
    h.sendText({operation:'call_close',call_id:'gap-call'});
    await waitForCondition(()=>h.published.some(p=>p.call_id==='gap-call'&&p.state==='closed')&&h.writes.length===2&&h.ended.some(e=>e.endedBy==='call_hangup'));
    assert.notEqual(h.writes[0]!.epoch,h.writes[1]!.epoch);
    assert.deepEqual(await h.writes[1]!.commit,Buffer.from(afterGap.buffer));
    assert.deepEqual(h.errors,[]);
  });

  await t.test('route switch voice() flushes buffered avatar estimate frames immediately',async st=>{
    const {WebSocket}=createRequire(new URL('../../../services/personal-aios-integration/package.json',import.meta.url))('ws') as {WebSocket:new(url:string,opts:object)=>any};
    const pcm:Buffer[]=[];
    const media={provider:'artc' as const,app_id:'test-app',channel_id:'test-channel',user_id:'test-user',token:'short-lived-fixture-token',token_expire_at:'2000000000'};
    const server=createHttpServer(async(req,res)=>{
      for await(const _ of req){}
      res.setHeader('Content-Type','application/json');
      if(req.method==='POST')res.end(JSON.stringify({live:{id:'live-1'},managed_rtc:media}));
      else res.end(JSON.stringify({live:{status:'ended',billed_seconds:1,credits_cost:1}}));
    });
    const ws=new WebSocketServer({server});
    ws.on('connection',(connected:LiveTestSocket)=>{
      connected.on('message',((raw:Buffer|string,isBinary?:boolean)=>{
        if(isBinary){pcm.push(Buffer.from(raw as Buffer));return;}
        const frame=JSON.parse(String(raw));
        if(frame.type===1)connected.send(JSON.stringify({type:2,payload:{conn_init_ack:{success:true,error_code:''}}}));
      }) as (raw:unknown)=>void);
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const origin=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    st.after(async()=>{for(const client of ws.clients)client.terminate();await new Promise<void>(resolve=>ws.close(()=>resolve()));await new Promise<void>(resolve=>server.close(()=>resolve()));});
    const phoneGate=Promise.withResolvers<void>();st.after(()=>phoneGate.resolve());
    let holdPhone=true;
    const h=await replyArchiveHarness(st,{budget:{archive_batch:batch},captureGate:()=>holdPhone?phoneGate.promise:undefined,videoCall:{
      configuration:{provider:'vidu_component',api_key_file:'/unused',avatar_id:'precreated',base_url:'https://renderer.invalid',component_model:'m',action_library_id:'g'},
      apiKey:'offline-vidu-key',
      fetch:((input,init)=>fetch(String(input).replace('https://renderer.invalid',origin),init)) as typeof fetch,
      connect:(url,headers)=>new WebSocket(url.replace('wss://renderer.invalid',origin.replace('http:','ws:')),{headers})}});
    h.sendText({operation:'call_open',call_id:'route-call',video_revision:0,video:true});
    await waitForCondition(()=>h.published.some(p=>p.call_id==='route-call'&&p.state==='live'));
    h.sendText({operation:'call_avatar',call_id:'route-call',avatar_revision:1,avatar:true});
    await waitForCondition(()=>h.published.some(p=>p.call_id==='route-call'&&p.avatar===true&&p.media));
    let fakeNow=Date.now();st.mock.method(Date,'now',()=>fakeNow);
    const full=new Int16Array(2880);for(let i=0;i<full.length;i++)full[i]=(i%200)+10;
    h.playReply('avatar-route',full);
    await waitForCondition(()=>pcm.length>=2);
    fakeNow+=RENDER_MS+40;
    assert.equal(h.writes.length,0,'avatar frames are not written before voice() route switch');
    h.sendText({operation:'call_avatar',call_id:'route-call',avatar_revision:2,avatar:false});
    await waitForCondition(()=>h.writes.length===1);
    const retiredSamples=h.writes[0]!.bytes.length/2;
    assert.ok(retiredSamples>0&&retiredSamples<full.length);
    assert.ok(h.writes[0]!.timebase.startsWith('render-estimate-pcm:'),'voice() flushes buffered estimate frames before phone tail plays');
    holdPhone=false;phoneGate.resolve();
    await waitForCondition(()=>h.played()===full.length-retiredSamples);
    h.sendText({operation:'call_close',call_id:'route-call'});
    await waitForCondition(()=>h.published.some(p=>p.call_id==='route-call'&&p.state==='closed')&&h.writes.length>=2);
    const committed=await Promise.all(h.writes.map(w=>w.commit));
    assert.ok(h.writes.some(w=>w.timebase.startsWith('played-pcm:')));
    assert.deepEqual(Buffer.concat(committed),Buffer.from(full.buffer));
    assert.deepEqual(h.errors,[]);
  });

  await t.test('max_delay_ms timer flushes short replies',async st=>{
    const timed=await replyArchiveHarness(st,{budget:{archive_batch:{max_delay_ms:40,max_frames:25,max_bytes:65536}}});
    timed.sendText({operation:'call_open',call_id:'timer-call'});
    await waitForCondition(()=>timed.published.some(p=>p.call_id==='timer-call'&&p.state==='live'));
    const shortClip=clip(43,2);
    timed.playReply('short',shortClip);
    await waitForCondition(()=>timed.played()===960);
    await waitForCondition(()=>timed.writes.length===1);
    assert.deepEqual(await timed.writes[0]!.commit,Buffer.from(shortClip.buffer));
    timed.sendText({operation:'call_close',call_id:'timer-call'});
    await waitForCondition(()=>timed.published.some(p=>p.call_id==='timer-call'&&p.state==='closed'));
    assert.deepEqual(timed.errors,[]);
  });

  await t.test('bridge.close() flushes buffered frames immediately',async st=>{
    const closing=await replyArchiveHarness(st,{budget:{archive_batch:batch}});
    closing.sendText({operation:'call_open',call_id:'close-call'});
    await waitForCondition(()=>closing.published.some(p=>p.call_id==='close-call'&&p.state==='live'));
    const tailClip=clip(88,2);
    closing.playReply('on-close',tailClip);
    await waitForCondition(()=>closing.played()===960);
    assert.equal(closing.writes.length,0,'tail frames buffered before bridge.close()');
    await closing.owner.bridge.close!();
    assert.equal(closing.writes.length,1,'bridge.close() flushes buffered frames immediately');
    assert.deepEqual(await closing.writes[0]!.commit,Buffer.from(tailClip.buffer));
    assert.ok(closing.ended.some(e=>e.endedBy==='call_hangup'),'bridge.close() seals the flushed reply archive session');
    // bridge.close() runs call.closeAll() and ingress.close() concurrently, legitimately aborting in-flight data-channel frames.
    assert.ok(closing.errors.every(error=>error instanceof ContractError&&error.code==='FORMAL_TEXT_CONNECTION_CHANGED'),
      `unexpected archive or shutdown error: ${closing.errors.map(String).join('; ')}`);
  });
});
