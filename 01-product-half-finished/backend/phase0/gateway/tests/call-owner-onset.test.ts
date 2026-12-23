import test from 'node:test';
import assert from 'node:assert/strict';
import {createCallTurnManager,type CallSpeakerEvidence} from '../src/call-turn-manager.ts';
import {callVad} from '../src/call-vad.ts';
import type {SpeechTranscript} from '../../../services/personal-aios-integration/src/voiceprint/contracts.ts';
import {createCallSpeechIdentity} from '../src/call-speech-identity.ts';
import {
  CONTINUOUS_LOOKBACK_SAMPLES,
  CONTINUOUS_NON_OWNER_MIN_MS,
  MAX_CONTINUOUS_GATE_SAMPLES,
  createContinuousSpeakerGate,
  decideContinuousInterrupt,
  onsetVoice,
  type ContinuousPcmFrame,
} from '../src/call-owner-onset.ts';

const settle=async()=>{for(let i=0;i<4;i++)await new Promise<void>(r=>setImmediate(r));};
const pendingCallTurnManager=(options:Omit<Parameters<typeof createCallTurnManager>[0],'callIdentity'>)=> createCallTurnManager({...options,callIdentity:()=> 'pending'});
const ownerCallTurnManager=(options:Omit<Parameters<typeof createCallTurnManager>[0],'callIdentity'>)=> createCallTurnManager({...options,callIdentity:()=> 'owner'});
function fixture(t:test.TestContext,evidence:CallSpeakerEvidence=true,text:string|SpeechTranscript='我想换个话题',identity:'owner'|'pending'='pending'){
  let clock=100000,cuts=0,words=text;let verdict:CallSpeakerEvidence=evidence;
  const errors:unknown[]=[];
  const manager=createCallTurnManager({config:{enabled:true},callIdentity:()=>identity,now:()=>clock,identify:async()=>verdict,
    transcribe:async()=>words,score:async()=>1,classify:async()=>({stop:false,guests:'unchanged'}),
    commit:async()=>{},context:async()=>{},interrupt:()=>cuts++,onError:e=>errors.push(e)});
  t.after(()=>manager.close());manager.replyStarted();manager.firstAudio();manager.start();
  const speech=async(ms:number,reason:'verify'|'end'|'keyword'='verify')=>{
    clock=100000+ms;const samples=new Float32Array(ms*16).fill(.1);
    manager.speech({samples,asr_samples:samples,speech_ms:ms,reason});await settle();
  };
  return {manager,speech,cuts:()=>cuts,errors,words:(v:string)=>words=v,verdict:(v:CallSpeakerEvidence)=>verdict=v};
}

test('confirmed lexical owner onset cuts before any protected characters, once per reply',async t=>{
  const f=fixture(t,true,'我想换个话题','owner');await f.speech(299);assert.equal(f.cuts(),0);
  await f.speech(300);assert.equal(f.cuts(),1);
  await f.speech(600);assert.equal(f.cuts(),1);assert.deepEqual(f.errors,[]);
});

test('coughs, empty ASR, short vocal acknowledgements, guests and echo cannot cut',async t=>{
  for(const [evidence,text] of [[true,''],[true,'咳咳'],[true,'嗯。'],[true,'呃'],[true,{text:'识别器误听成了词',event:'cough'}],
    [{verdict:'guest'},'我有问题'],[{verdict:'assistant'},'我有问题'],[{verdict:'uncertain'},'我有问题']] as const){
    const f=fixture(t,evidence,text);await f.speech(300);await f.speech(400,'end');
    assert.equal(f.cuts(),0,`${JSON.stringify(evidence)} ${text}`);assert.deepEqual(f.errors,[]);
  }
});

test('a completed stop is immediate below the onset minimum',async t=>{
  const short=fixture(t,true,'等一下');await short.speech(160,'end');assert.equal(short.cuts(),1);
  const f=fixture(t,true,'等一下');await f.speech(200,'end');assert.equal(f.cuts(),1);
});

test('a stop keyword cuts before the utterance ends regardless of speaker',async t=>{
  const f=fixture(t,true,'等一下','owner');await f.speech(200,'keyword');assert.equal(f.cuts(),1);
  const unknown=fixture(t,{verdict:'unknown'},'等一下');await unknown.speech(200,'keyword');assert.equal(unknown.cuts(),1);
});

test('stop words do not wait for speaker verification',async t=>{
  for(const evidence of [false,{verdict:'unknown'},{verdict:'uncertain'},{verdict:'guest'},{verdict:'assistant'}] as const){
    const f=fixture(t,evidence,'等一下');await f.speech(200,'end');
    assert.equal(f.cuts(),1,`${JSON.stringify(evidence)} can stop playback`);
  }
  const verified=Promise.withResolvers<CallSpeakerEvidence>();let cuts=0;
  const manager=pendingCallTurnManager({config:{enabled:true},
    identify:async(_samples,_ms,_signal,_at,_cache,interruptOnly)=>interruptOnly?verified.promise:{verdict:'unknown'},
    transcribe:async()=> '等一下',score:async()=>1,commit:async()=>{},context:async()=>{},
    interrupt:()=>{cuts++;},onError:e=>{throw e;}});
  t.after(()=>manager.close());manager.replyStarted();manager.firstAudio();manager.start();
  const samples=new Float32Array(3200).fill(.1);
  manager.speech({samples,asr_samples:samples,speech_ms:200,reason:'end'});await settle();
  assert.equal(cuts,1,'pending verification does not delay a stop');verified.resolve({verdict:'owner'});await settle();
  assert.equal(cuts,1,'verification does not interrupt a second time');
});

test('semantic stops and call-only identity cannot bypass acoustic verification',async t=>{
  for(const [evidence,text,expected] of [[{verdict:'uncertain'},'请安静，我说完再继续',0],
    [{verdict:'owner',call_only:true,interruptible:false},'等一下',1]] as const){
    let cuts=0;
    const manager=pendingCallTurnManager({config:{enabled:true},
      identify:async(_samples,_ms,_signal,_at,_cache,interruptOnly)=>interruptOnly?{verdict:'unknown'}:evidence,
      transcribe:async()=>text,classify:async()=>({stop:true,guests:'unchanged'}),score:async()=>1,
      commit:async()=>{},context:async()=>{},interrupt:()=>{cuts++;},onError:e=>{throw e;}});
    t.after(()=>manager.close());manager.replyStarted();manager.firstAudio();manager.start();
    const samples=new Float32Array(3200).fill(.1);
    manager.speech({samples,asr_samples:samples,speech_ms:200,reason:'end'});await settle();
    assert.equal(cuts,expected,`${JSON.stringify(evidence)}: ${text}`);
  }
});

test('a pending reply is cancelled only for a verified lexical owner continuation',async t=>{
  let evidence:CallSpeakerEvidence=true,words='第一个请求',cuts=0;
  const manager=ownerCallTurnManager({config:{enabled:true},identify:async()=>evidence,transcribe:async()=>words,
    score:async()=>1,commit:async()=>{},context:async()=>{},interrupt:()=>{cuts++;},onError:e=>{throw e;}});
  t.after(()=>manager.close());
  const speech=async(ms:number)=>{const samples=new Float32Array(ms*16).fill(.1);manager.start();
    manager.speech({samples,asr_samples:samples,speech_ms:ms,reason:'end'});await settle();};
  await speech(400);words='嗯';await speech(400);assert.equal(cuts,0,'a filler does not cancel the pending reply');
  words='补充一句';evidence={verdict:'owner',call_only:true,interruptible:false};await speech(400);
  assert.equal(cuts,0,'call-only identity does not confirm the voice');
  evidence=true;await speech(400);assert.equal(cuts,1,'verified owner continuation cancels the pending reply');
});

test('short playback-only voiceprint evidence cuts without admitting an owner turn',async t=>{
  let cuts=0,commits=0,streamed=0;
  const manager=pendingCallTurnManager({config:{enabled:true},
    identify:async(_samples,_ms,_signal,_at,_cache,interruptOnly)=>interruptOnly?{verdict:'owner'}:{verdict:'unknown'},
    transcribe:async()=> '请换个话题',score:async()=>1,commit:async()=>{commits++;},
    stream:samples=>{if(samples)streamed++;return true;},context:async()=>{},interrupt:()=>{cuts++;},onError:e=>{throw e;}});
  t.after(()=>manager.close());manager.replyStarted();manager.firstAudio();manager.start();
  const samples=new Float32Array(5120).fill(.1);
  manager.speech({samples,asr_samples:samples,speech_ms:320,reason:'verify'});await settle();
  assert.equal(cuts,1);
  manager.speech({samples,asr_samples:samples,speech_ms:320,reason:'end'});await settle();
  assert.equal(commits,0);assert.equal(streamed,0);
});

test('a short identified guest can use a stop word',async t=>{
  let cuts=0;
  const manager=pendingCallTurnManager({config:{enabled:true},
    identify:async(_samples,_ms,_signal,_at,_cache,interruptOnly)=>({verdict:interruptOnly?'guest':'unknown'}),
    transcribe:async()=> '等一下',score:async()=>1,commit:async()=>{},context:async()=>{},
    interrupt:()=>{cuts++;},onError:e=>{throw e;}});
  t.after(()=>manager.close());manager.replyStarted();manager.firstAudio();manager.start();
  const samples=new Float32Array(5120).fill(.1);
  manager.speech({samples,asr_samples:samples,speech_ms:320,reason:'verify'});await settle();
  manager.speech({samples,asr_samples:samples,speech_ms:320,reason:'end'});await settle();
  assert.equal(cuts,1);
});

test('late lexical evidence cannot cancel a later reply',async t=>{
  const text=Promise.withResolvers<string>();let cuts=0;
  const manager=ownerCallTurnManager({config:{enabled:true},identify:async()=>true,transcribe:()=>text.promise,
    score:async()=>1,commit:async()=>{},context:async()=>{},interrupt:()=>cuts++,onError:e=>{throw e;}});
  t.after(()=>manager.close());manager.replyStarted();manager.firstAudio();manager.start();
  const samples=new Float32Array(4800).fill(.1);manager.speech({samples,asr_samples:samples,speech_ms:300,reason:'verify'});
  await settle();manager.replyEnded();manager.start();manager.replyStarted();manager.firstAudio();text.resolve('我有问题');await settle();
  assert.equal(cuts,0);
});

test('physical VAD offers a 300 ms confirmation window without waiting another silence tail',async()=>{
  let at=0;const windows:number[]=[];
  const vad=callVad(async()=>({write:async samples=>{
    const before=at;at+=samples.length;return before===0?[{at,start:0}]:[];
  },close:async()=>{}}),(_active,_barge,detail)=>{if(detail)windows.push(detail.speech_ms);},e=>{throw e;});
  await vad.ready;
  for(let i=0;i<10;i++){vad.push(new Int16Array(512).fill(1000));await settle();}
  assert.deepEqual(windows,[320]);vad.close();
});

test('a microphone switch splits speech into correctly sourced owner turns',async t=>{
  let at=0;const identifications:(string|undefined)[]=[],segments:{microphone_id?:string|null;samples:Float32Array;asr_samples:Float32Array}[]=[];
  const manager=ownerCallTurnManager({config:{enabled:true},ownerInitiated:true,
    identify:async(_samples,_ms,_signal,_observed,_cache,_interrupt,microphone_id)=>{identifications.push(microphone_id);return true;},
    transcribe:async()=>'你好',score:async()=>1,commit:async()=>{},context:async()=>{},interrupt:()=>{},onError:e=>{throw e;}});
  const vad=callVad(async()=>({write:async samples=>{const before=at;at+=samples.length;
    return before===0?[{at,start:0}]:at===32768?[{at,end:at}]:[];},close:async()=>{}}),
    (active,_barge,detail,onset)=>{if(active&&!detail)manager.start(onset);if(detail){if(detail.reason==='end')segments.push(detail);manager.speech(detail);}},e=>{throw e;});
  t.after(async()=>{vad.close();await manager.close();});await vad.ready;
  for(let n=0;n<64;n++){vad.push(new Int16Array(512).fill(n<32?1000:2000),undefined,n<32?'built-in':'headset');await settle();}
  assert.deepEqual(segments.map(segment=>segment.microphone_id),['built-in','headset']);
  assert.ok(segments.every(segment=>segment.samples.every(sample=>sample===segment.samples[0])&&segment.asr_samples.every(sample=>sample===segment.samples[0])));
  assert.ok(identifications.includes('built-in')&&identifications.includes('headset'));
});

test('physical keyword detection verifies an owner stop without waiting for silence',async t=>{
  for(const keywordAt of [1,7]){
    let at=0,frames=0,cuts=0;
    const manager=ownerCallTurnManager({config:{enabled:true},identify:async()=>true,transcribe:async()=>'等一下',score:async()=>1,
      commit:async()=>{},context:async()=>{},interrupt:()=>{cuts++;},onError:e=>{throw e;}});
    manager.replyStarted();manager.firstAudio();
    const vad=callVad(async()=>({write:async samples=>{const before=at;at+=samples.length;return before===0?[{at,start:0}]:[];},close:async()=>{}}),
      (active,_barge,detail,onset)=>{if(active&&!detail)manager.start(onset);if(detail)manager.speech(detail);},e=>{throw e;},
      async()=>({write:async()=>++frames===keywordAt?[{keyword:'等一下',at_sample:keywordAt*512}]:[],finish:async()=>[],close:async()=>{}}));
    t.after(async()=>{vad.close();await manager.close();});await vad.ready;
    for(let n=0;n<7;n++){vad.push(new Int16Array(512).fill(1000));await settle();}
    assert.equal(cuts,1,`keyword at frame ${keywordAt} must not wait for silence`);
  }
});

test('an owner call admits unclassified speech and excludes known echo and guests',async t=>{
  const verdicts:CallSpeakerEvidence[]=[{verdict:'unknown'},{verdict:'uncertain'},{verdict:'assistant'},{verdict:'guest'}];
  const commits:boolean[]=[],classifications:string[]=[];let identity:'owner'|'pending'='owner';
  const manager=createCallTurnManager({config:{enabled:true},callIdentity:()=>identity,
    identify:async()=>verdicts.shift()!,transcribe:async()=> '请帮我查一下',
    classify:async text=>{classifications.push(text);return {stop:false,guests:'unchanged',directed:false};},score:async()=>1,
    commit:async(_samples,owner)=>{commits.push(owner);},context:async()=>{},interrupt:()=>{},onError:error=>{throw error;}});
  t.after(()=>manager.close());
  for(let index=0;index<4;index++){
    manager.start();const samples=new Float32Array(24000).fill(.1);
    manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();
  }
  assert.deepEqual(commits,[true,true]);
  assert.deepEqual(classifications,[],'unknown and uncertain owner input skips per-utterance directed classification');
});

test('pending speech waits for the call owner decision and is released once after upgrade',async t=>{
  let identity:'owner'|'pending'='pending';const commits:string[]=[],observations:string[]=[];
  const manager=createCallTurnManager({config:{enabled:true},callIdentity:()=>identity,voiceAuthority:async()=>null,
    identify:async()=>({verdict:'unknown'}),transcribe:async samples=>samples[0]===1?'第一段请求':'第二段补充',score:async()=>1,
    commit:async(_samples,_owner,text)=>{commits.push(await text);},observation:text=>observations.push(text),
    context:async()=>{},interrupt:()=>{},onError:error=>{throw error;}});
  t.after(()=>manager.close());
  for(const marker of [1,2]){
    manager.start();const samples=new Float32Array(24000).fill(marker);
    manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();
  }
  assert.deepEqual(commits,[]);
  identity='owner';manager.identityReady();await settle();await settle();
  assert.equal(commits.length,1);
  assert.match(commits[0]!,/第一段请求/);assert.match(commits[0]!,/第二段补充/);
  assert.deepEqual(observations,[]);
});

test('a low end-of-turn score waits for continuation but commits at three seconds of silence',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const commits:boolean[]=[],manager=createCallTurnManager({config:{enabled:true},callIdentity:()=> 'owner',now:()=>Date.now(),
    identify:async()=>({verdict:'unknown'}),transcribe:async()=> '还没说完',score:async()=>.1,
    commit:async(_samples,owner)=>{commits.push(owner);},context:async()=>{},interrupt:()=>{},onError:error=>{throw error;}});
  t.after(()=>manager.close());manager.start(Date.now()-1500);const samples=new Float32Array(24000).fill(.1);
  manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();
  t.mock.timers.tick(2999);await settle();assert.deepEqual(commits,[]);
  t.mock.timers.tick(1);await settle();assert.deepEqual(commits,[true]);
});

test('an owner filler joins speech before expiry and cannot block speech after expiry',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  for(const timing of ['before expiry','classified first','deadline first']){
    const filler=Promise.withResolvers<string>(),commits:string[]=[],observations:string[]=[];
    const manager=ownerCallTurnManager({config:{enabled:true},identify:async()=>({verdict:'unknown'}),
      transcribe:async samples=>samples[0]===1?filler.promise:'继续',score:async()=>1,
      commit:async(_samples,_owner,text)=>{commits.push(await text);},observation:text=>observations.push(text),
      context:async()=>{},interrupt:()=>{},onError:error=>{throw error;}});
    t.after(()=>manager.close());
    const speak=(marker:number,ms:number)=>{
      const samples=new Float32Array(ms*16).fill(marker);manager.start(Date.now()-ms);
      manager.speech({samples,asr_samples:samples,speech_ms:ms,reason:'end'});
    };
    speak(1,160);
    if(timing!=='deadline first')filler.resolve('嗯。');
    await settle();t.mock.timers.tick(timing==='before expiry'?500:3000);await settle();
    if(timing==='deadline first'){filler.resolve('嗯。');await settle();}
    assert.deepEqual(observations,timing==='before expiry'?[]:['嗯。'],timing);
    speak(2,320);await settle();
    assert.deepEqual(commits,[timing==='before expiry'?'嗯。 继续':'继续'],timing);
  }
});

test('Face ID trust alone cannot supply acoustic interruption authority',async()=>{
  const abort=new AbortController();
  const helper=createCallSpeechIdentity({signal:abort.signal,enrollment:false,
    identify:async()=>({verdict:'owner',call_only:true,trust_window:true})});
  const evidence=await helper.identify(new Float32Array(4800),300,abort.signal);
  assert.equal((evidence as {interruptible?:boolean}).interruptible,false);
  abort.abort();
});

test('decideContinuousInterrupt gates stop phrases and onset to owner-like voices across keyword, end, and verify windows',()=>{
  const detail=(speech_ms:number,reason:'verify'|'keyword'|'end')=>({
    samples:new Float32Array(speech_ms*16),asr_samples:new Float32Array(speech_ms*16),speech_ms,reason,
  });
  for(const acoustic of [{verdict:'unknown'},{verdict:'guest'},{verdict:'assistant'},{verdict:'owner',interruptible:false},undefined] as const){
    const voice=onsetVoice(acoustic);
    for(const reason of ['keyword','end','verify'] as const){
      for(const text of ['等等','停一下','我想换个话题']){
        assert.equal(decideContinuousInterrupt({detail:detail(500,reason),voice,text,blocked:false,interrupt_min_speech_ms:300}),undefined,`${JSON.stringify(acoustic)} ${reason} ${text}`);
      }
    }
  }
  for(const [acoustic,ms] of [[{verdict:'owner'},320],[{verdict:'uncertain'},CONTINUOUS_NON_OWNER_MIN_MS]] as const){
    const voice=onsetVoice(acoustic);
    for(const reason of ['keyword','end','verify'] as const){
      for(const stop of ['停一下','等等']){
        assert.equal(decideContinuousInterrupt({detail:detail(ms,reason),voice,text:stop,blocked:false,interrupt_min_speech_ms:300}),'explicit_stop',`${acoustic.verdict} ${reason} ${stop}`);
      }
    }
  }
  assert.equal(decideContinuousInterrupt({detail:detail(320,'verify'),voice:onsetVoice({verdict:'owner'}),text:'我想换个话题',blocked:false,interrupt_min_speech_ms:300}),'owner_onset');
  assert.equal(decideContinuousInterrupt({detail:detail(500,'verify'),voice:onsetVoice({verdict:'uncertain'}),text:'我想换个话题',blocked:false,interrupt_min_speech_ms:300}),undefined);
  assert.equal(decideContinuousInterrupt({detail:detail(320,'verify'),voice:onsetVoice({verdict:'owner'}),text:'停一下',blocked:true,interrupt_min_speech_ms:300}),undefined);
});

test('createContinuousSpeakerGate enforces zero non-zero audio leak and lossless owner lookback replay',()=>{
  const emitted:ContinuousPcmFrame<string>[]=[];
  const nonZeroCount=(frames:ContinuousPcmFrame<string>[])=>frames.reduce((sum,f)=>sum+f.pcm.filter(v=>v!==0).length,0);
  const gate=createContinuousSpeakerGate<string>({emitFrames:frames=>emitted.push(...frames)});
  assert.equal(CONTINUOUS_LOOKBACK_SAMPLES,2560);
  assert.equal(MAX_CONTINUOUS_GATE_SAMPLES,32000);

  // Idle lookback emits only silence and trims to the lookback window.
  for(let i=1;i<=7;i++)gate.pushPcm({pcm:new Int16Array(512).fill(i),archive:`idle-${i}`,microphone_id:'mic-1'});
  assert.equal(gate.state,'idle');
  assert.equal(nonZeroCount(emitted),0,'idle never leaks non-zero audio');

  // Utterance 1 (owner): verifying emits only silence, short unknown stays verifying, owner flushes lookback + pending losslessly.
  gate.onUtteranceStart();
  assert.equal(gate.state,'verifying');
  gate.pushPcm({pcm:new Int16Array(512).fill(8),archive:'u1-8',microphone_id:'mic-1'});
  gate.pushPcm({pcm:new Int16Array(512).fill(9),archive:'u1-9',microphone_id:'mic-1'});
  assert.equal(nonZeroCount(emitted),0,'verifying never leaks non-zero audio');
  assert.equal(gate.applyVerdict(onsetVoice({verdict:'unknown'}),320,false),'verifying');
  assert.equal(gate.applyVerdict(onsetVoice({verdict:'uncertain'}),320,false),'verifying');
  assert.equal(nonZeroCount(emitted),0);
  const beforeAdmit=emitted.length;
  assert.equal(gate.applyVerdict(onsetVoice({verdict:'owner'}),320,false),'admitted');
  const flushed=emitted.slice(beforeAdmit);
  assert.deepEqual(flushed.map(f=>[f.pcm[0],f.archive,f.microphone_id]),[
    [3,'idle-3','mic-1'],[4,'idle-4','mic-1'],[5,'idle-5','mic-1'],[6,'idle-6','mic-1'],[7,'idle-7','mic-1'],
    [8,'u1-8','mic-1'],[9,'u1-9','mic-1'],
  ]);
  gate.pushPcm({pcm:new Int16Array(512).fill(10),archive:'u1-10',microphone_id:'mic-1'});
  assert.equal(emitted.at(-1)!.pcm[0],10,'admitted passes frames directly');
  gate.onUtteranceEnd();
  assert.equal(gate.state,'idle');

  // Utterance 2 (stranger >= 450 ms unknown): zero non-zero audio for the entire utterance, and end clears lookback.
  const beforeStranger=emitted.length;
  gate.pushPcm({pcm:new Int16Array(512).fill(21),archive:'s-1'});
  gate.onUtteranceStart();
  gate.pushPcm({pcm:new Int16Array(512).fill(22),archive:'s-2'});
  assert.equal(gate.applyVerdict(onsetVoice({verdict:'unknown'}),320,false),'verifying');
  assert.equal(gate.applyVerdict(onsetVoice({verdict:'unknown'}),CONTINUOUS_NON_OWNER_MIN_MS,false),'rejected');
  gate.pushPcm({pcm:new Int16Array(512).fill(23),archive:'s-3'});
  assert.equal(nonZeroCount(emitted.slice(beforeStranger)),0,'rejected stranger leaks zero non-zero samples');
  gate.onUtteranceEnd();
  assert.equal(gate.state,'idle');

  // Utterance 3 (owner uncertain >= 450 ms): no stranger bleed from prior lookback.
  const beforeRecovery=emitted.length;
  gate.pushPcm({pcm:new Int16Array(512).fill(31),archive:'r-1'});
  gate.onUtteranceStart();
  gate.pushPcm({pcm:new Int16Array(512).fill(32),archive:'r-2'});
  assert.equal(gate.applyVerdict(onsetVoice({verdict:'uncertain'}),CONTINUOUS_NON_OWNER_MIN_MS,false),'admitted');
  const recovered=emitted.slice(beforeRecovery).filter(f=>f.pcm.some(v=>v!==0));
  assert.deepEqual(recovered.map(f=>[f.pcm[0],f.archive]),[[31,'r-1'],[32,'r-2']]);
  gate.onUtteranceEnd();

  // maxPendingSamples fails closed without leaking audio, and onUtteranceEnd while verifying fails closed.
  const bounded:ContinuousPcmFrame[]=[];
  const small=createContinuousSpeakerGate({lookbackSamples:512,maxPendingSamples:1024,emitFrames:frames=>bounded.push(...frames)});
  small.pushPcm({pcm:new Int16Array(512).fill(41)});
  small.onUtteranceStart();
  small.pushPcm({pcm:new Int16Array(512).fill(42)});
  assert.equal(small.state,'verifying');
  small.pushPcm({pcm:new Int16Array(512).fill(43)});
  assert.equal(small.state,'rejected','exceeding maxPendingSamples fails closed');
  small.onUtteranceEnd();
  small.pushPcm({pcm:new Int16Array(512).fill(44)});
  small.onUtteranceStart();
  small.onUtteranceEnd();
  assert.equal(small.state,'idle');
  assert.equal(bounded.reduce((sum,f)=>sum+f.pcm.filter(v=>v!==0).length,0),0);
});
