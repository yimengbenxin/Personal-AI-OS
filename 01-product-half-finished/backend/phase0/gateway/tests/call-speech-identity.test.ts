import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {VoiceprintRegistry} from '../../../services/personal-aios-integration/src/voiceprint/registry.ts';
import {PosixStorage} from '../../../services/personal-aios-integration/src/storage.ts';
import {speechQuality} from '../../../services/personal-aios-integration/src/voiceprint/contracts.ts';
import {createCallSpeechIdentity,type CallSpeechChannel} from '../src/call-speech-identity.ts';
import {createCallTurnManager,type CallSpeakerEvidence} from '../src/call-turn-manager.ts';

const MODEL={id:'call-identity-synthetic',sha256:'d'.repeat(64),dim:16};
const AT=Date.parse('2026-10-18T10:00:00Z');
const at=(n:number)=>new Date(AT+n*2000).toISOString();
function vector(base:number,seed=0,sign=1){
  const e=new Float32Array(16);e[0]=base;e[1]=sign*Math.sqrt(1-base*base);e[2]=seed*.002;
  const norm=Math.hypot(...e);return e.map(v=>v/norm);
}
const pcm=(marker:number,ms=1500)=>new Float32Array(ms*16).fill(marker/100);
async function fixture(t:test.TestContext){
  const root=await mkdtemp(join(tmpdir(),'call-speech-identity-'));
  const registry=new VoiceprintRegistry(new PosixStorage(root),MODEL);
  t.after(async()=>{await registry.close();await rm(root,{recursive:true,force:true});});
  await registry.enrollOwner({speaker_model:MODEL,channel:'file',mode:'replace',
    samples:Array.from({length:5},()=>({embedding:vector(1),speech_ms:2000})),at:at(0)});
  let reads=0,sequence=0;
  const vectors=new Map<number,Float32Array>();
  const call=(enrollment=false,channel:CallSpeechChannel='call',trustCall=true,deferred=false)=>{
    const controller=new AbortController(),scope={principal_id:'owner',device_id:`device-${++sequence}`},call_id=`call-${sequence}`;
    controller.signal.addEventListener('abort',()=>registry.closeTrustCall(scope,call_id),{once:true});
    const helper=createCallSpeechIdentity({registry,enrollment,channel:()=>channel,trust_scope:scope,...(trustCall?{call_id}:{}),...(deferred?{learning_call_id:call_id}:{}),signal:controller.signal,identify:async(samples,ms,_signal,observed,_cache,interrupt,microphone_id)=>{
      reads++;
      const embedding=vectors.get(Math.round(samples[0]!*100))!;
      const identity=await registry.identify(embedding,{speech_ms:ms,mode:interrupt?'interrupt':'call',observed_at:observed!,channel,...scope,...(microphone_id?{microphone_id}:{}),...(trustCall?{call_id}:{}),...(deferred&&!interrupt?{learning_call_id:call_id}:{}),quality:speechQuality(samples)});
      const verdict=identity.kind==='owner'?(identity.band==='verified'?'owner':'uncertain'):
        identity.kind==='speaker'?'guest':identity.kind;
      return {verdict,embedding,...(identity.kind==='owner'?{score:identity.score,...(identity.call_only?{call_only:true as const}:{}),...(identity.trust_window?{trust_window:true as const}:{})}:{})} as CallSpeakerEvidence;
    }});
    const confirm=helper.confirm;
    helper.confirm=async(samples,ms,observed,embedding,microphone_id)=>{registry.openTrustWindow(scope,{...(trustCall?{call_id}:{}),channel,at:observed});await confirm(samples,ms,observed,embedding,microphone_id);};
    return {helper,controller,scope,call_id,identify:(marker:number,ms=1500,n=0,microphone_id?:string)=>helper.identify(pcm(marker,ms),ms,controller.signal,at(n),undefined,undefined,microphone_id)};
  };
  return {registry,vectors,call,reads:()=>reads};
}

test('a confirmed call learns only its own speech after sealing, including in-call follow',async t=>{
  t.mock.timers.enable({apis:['Date'],now:AT+30000});
  const f=await fixture(t),c=f.call(false,'mac',true,true);
  const owner=vector(.2),guest=new Float32Array(16),echo=new Float32Array(16);
  guest[0]=.2;guest[1]=.8;guest[2]=Math.sqrt(.32);echo[4]=1;
  f.vectors.set(1,owner);f.vectors.set(2,guest);f.vectors.set(3,echo);
  await f.registry.observeAssistant({voice:'realtime_call',embedding:echo,speech_ms:2000,at:at(0)});
  await f.registry.identify(guest,{mode:'observe',speech_ms:2500,observed_at:at(0)});
  await c.helper.confirm(pcm(1),1500,at(1),f.vectors.get(1)!,'built-in');
  const interruption=(marker:number)=>c.helper.identify(pcm(marker,200),200,c.controller.signal,at(2),undefined,true,'built-in');
  assert.equal((await interruption(1) as {verdict:string}).verdict,'owner','a Face ID confirmed voice can interrupt');
  assert.equal((await interruption(2) as {verdict:string}).verdict,'guest','another voice cannot interrupt');
  assert.equal((await interruption(3) as {verdict:string}).verdict,'assistant','Yimi cannot interrupt herself');
  for(let n=4;n<=7;n++){f.vectors.set(n,vector(.2,n));await c.identify(n,1500,n,'built-in');}
  assert.equal((await c.identify(2,1500,8,'built-in') as {verdict:string}).verdict,'guest');
  assert.equal((await c.identify(3,1500,9,'built-in') as {verdict:string}).verdict,'assistant');
  c.controller.abort();f.registry.clearTrustWindows();
  const identify=(embedding:Float32Array,microphone_id='built-in')=>f.registry.identify(embedding,{...c.scope,microphone_id,learning_call_id:'next-call',learning:false,
    mode:'call',channel:'mac',speech_ms:1500,observed_at:at(10)});
  const before=await identify(owner);assert.notEqual(before.kind,'owner');
  await f.registry.sealCallLearning(c.call_id);
  const after=await identify(owner);assert.equal(after.kind,'owner');assert.equal(after.kind==='owner'&&after.band,'verified');assert.ok('score'in after&&after.score>.9);
  assert.notEqual((await identify(owner,'headset')).kind,'owner','another microphone does not use the learned profile');
  assert.notEqual((await identify(guest)).kind,'owner');assert.equal((await identify(echo)).kind,'assistant');
  const control=f.call(false,'mac',true,true);await control.helper.confirm(pcm(1),1500,at(1),f.vectors.get(1)!,'built-in');
  for(let n=4;n<=7;n++)await control.identify(n,1500,n,'built-in');
  control.controller.abort();f.registry.clearTrustWindows();await f.registry.sealCallLearning(control.call_id);
  const withoutOtherVoices=await f.registry.identify(owner,{...control.scope,microphone_id:'built-in',learning_call_id:'next-call',learning:false,
    mode:'call',channel:'mac',speech_ms:1500,observed_at:at(10)});
  assert.deepEqual(after,withoutOtherVoices,'guest and assistant audio do not change the learned result');
});

test('an enrolled caller can interrupt when the call anchor matches better than a known guest',async t=>{
  t.mock.timers.enable({apis:['Date'],now:AT+30000});
  const f=await fixture(t),c=f.call(false,'mac',true,true);
  f.vectors.set(1,vector(.8));f.vectors.set(2,vector(.65));f.vectors.set(3,vector(.2));
  await f.registry.identify(f.vectors.get(3)!,{mode:'observe',speech_ms:2500,observed_at:at(0)});
  assert.equal((await c.identify(1,1500,1,'built-in') as {verdict:string}).verdict,'owner');
  const interruption=(marker:number)=>c.helper.identify(pcm(marker,200),200,c.controller.signal,at(2),undefined,true,'built-in');
  assert.equal((await interruption(2) as {verdict:string}).verdict,'owner');
  assert.notEqual((await interruption(3) as {verdict:string}).verdict,'owner');
});

test('Face ID on a short call utterance anchors later speech without learning the short sample',async t=>{
  const f=await fixture(t),c=f.call(false,'mac',true,true),owner=vector(.2);
  f.vectors.set(1,owner);
  await c.helper.confirm(pcm(1,400),400,at(1),owner,'built-in');
  assert.equal((await c.identify(1,400,2,'built-in') as {verdict:string}).verdict,'owner');
  c.controller.abort();f.registry.clearTrustWindows();await f.registry.sealCallLearning(c.call_id);
  const next=await f.registry.identify(owner,{...c.scope,microphone_id:'built-in',learning_call_id:'next-call',learning:false,
    mode:'call',channel:'mac',speech_ms:1500,observed_at:at(3)});
  assert.notEqual(next.kind,'owner');
});

test('different speech breaks the confirmed speech chain for later learning',async t=>{
  t.mock.timers.enable({apis:['Date'],now:AT+30000});
  for(const other of ['guest','assistant','unmatched'] as const){
    const f=await fixture(t),c=f.call(false,'mac',true,true),owner=vector(.2),different=vector(.2,0,-1),echo=new Float32Array(16);
    echo[5]=1;f.vectors.set(1,owner);f.vectors.set(2,different);
    await f.registry.observeAssistant({voice:'realtime_call',embedding:other==='assistant'?different:echo,speech_ms:2000,at:at(0)});
    if(other==='guest')await f.registry.identify(different,{mode:'observe',speech_ms:2500,observed_at:at(0)});
    await c.helper.confirm(pcm(1),1500,at(1),f.vectors.get(1)!);
    const intervening=await c.identify(2,1500,2) as {verdict:string};
    if(other!=='unmatched')assert.equal(intervening.verdict,other);
    for(let n=3;n<8;n++){f.vectors.set(n,vector(.2,n));await c.identify(n,1500,n);}
    c.controller.abort();f.registry.clearTrustWindows();await f.registry.sealCallLearning(c.call_id);
    const next=await f.registry.identify(owner,{...c.scope,learning_call_id:'next-call',learning:false,mode:'call',channel:'mac',speech_ms:1500,observed_at:at(10)});
    assert.equal(next.kind==='owner'&&next.band,'uncertain',`${other} must end confirmed follow learning`);
  }
});

test('raw verified owner anchors 200 ms call-only matching at the .65 threshold',async t=>{
  const f=await fixture(t),c=f.call();
  f.vectors.set(1,vector(1));f.vectors.set(2,vector(.66));f.vectors.set(3,vector(.649));f.vectors.set(4,vector(0,0,-1));
  assert.equal(f.registry.policy.thresholds.owner_verified,.65);
  assert.equal((await c.identify(1) as {verdict:string}).verdict,'owner');
  assert.deepEqual(c.helper.snapshot(),{anchored:true});
  assert.deepEqual(await c.identify(2,200),{verdict:'owner',call_only:true});
  for(const [marker,ms] of [[2,199],[3,200],[4,1500]] as const)
    assert.notEqual((await c.identify(marker,ms) as {verdict:string}).verdict,'owner');
  assert.equal((await f.registry.owner('call')).samples,1,'only the original independently verified window teaches the library');
});

test('Face ID retains one call authorization while each voice is matched before admission',async t=>{
  const f=await fixture(t),c=f.call();
  for(let n=1;n<=8;n++)f.vectors.set(n,vector(.2,n));
  f.vectors.set(9,vector(.2,0,-1));f.vectors.set(100,vector(.2,10));
  await c.helper.confirm(pcm(1),1500,at(1),f.vectors.get(1)!);
  assert.deepEqual(c.helper.snapshot(),{anchored:false});
  assert.notEqual((await c.identify(9,1500,2) as {verdict:string}).verdict,'owner','a different speaker cannot inherit the biometric decision');
  await c.identify(100,1500,3); // amplitude 1 is clipped, so this sample cannot teach the library.
  await c.identify(2,999,4);
  assert.equal((await f.registry.owner('call')).samples,1);
  await c.identify(2,1500,5);await c.identify(2,1500,6); // duplicate
  await c.identify(3,1500,5); // overlap with the last accepted window
  assert.equal((await f.registry.owner('call')).samples,2);
  for(let n=3;n<=5;n++)await c.identify(n,1500,7+n);
  assert.equal((await f.registry.owner('call')).samples,5);
  const next=f.call(),result=await next.identify(6,1500,20);
  assert.equal((result as {verdict:string}).verdict,'owner');assert.equal((result as {call_only?:true}).call_only,true);
  assert.deepEqual(next.helper.snapshot(),{anchored:true},'a learned-set voiceprint verdict can seed the next call anchor');
  assert.deepEqual(await next.identify(6,200,20),{verdict:'owner',call_only:true},'short speech may use that voiceprint anchor');
  c.controller.abort();assert.deepEqual(c.helper.snapshot(),{anchored:false});
  assert.equal(await c.identify(1,1500,21),undefined);
  const independent=f.call();assert.deepEqual(independent.helper.snapshot(),{anchored:false});
  assert.notEqual((await independent.identify(9,1500,22) as {verdict:string}).verdict,'owner');
});

test('enrollment replies as owner without running identity or persisting call samples',async t=>{
  const f=await fixture(t),c=f.call(true);
  for(const ms of [200,1500])assert.deepEqual(await c.identify(99,ms),{verdict:'owner',call_only:true,interruptible:false});
  assert.equal(f.reads(),0);assert.equal((await f.registry.owner('call')).samples,0);
});

const settle=async()=>{for(let n=0;n<20;n++)await new Promise<void>(resolve=>setImmediate(resolve));};
const pendingCallTurnManager=(options:Omit<Parameters<typeof createCallTurnManager>[0],'callIdentity'>)=> createCallTurnManager({...options,callIdentity:()=> 'pending'});
const ownerCallTurnManager=(options:Omit<Parameters<typeof createCallTurnManager>[0],'callIdentity'>)=> createCallTurnManager({...options,callIdentity:()=> 'owner'});
test('owner dial bootstraps directed unrecognised speech once, retaining the first pending challenge',async t=>{
  for(const outcome of ['approved','rejected','timeout'] as const){
    const approval=Promise.withResolvers<boolean>(),commits:boolean[]=[],observations:string[]=[],errors:unknown[]=[],signals:AbortSignal[]=[];
    let verdict:'unknown'|'uncertain'|'guest'|'assistant'='unknown',directed=false;
    const manager=pendingCallTurnManager({config:{enabled:true},ownerInitiated:true,identify:async()=>({verdict}),
      transcribe:async()=> '请告诉我天气',classify:async()=>({stop:false,guests:'unchanged',directed}),
      confirm:async(_samples,text,_references,signal)=>{signals.push(signal);const approved=await approval.promise;if(!approved)observations.push(text);return approved;},
      score:async()=>1,commit:async(_samples,owner)=>{commits.push(owner);},observation:text=>observations.push(text),
      context:async()=>{},interrupt:()=>{},onError:error=>errors.push(error)});
    t.after(()=>manager.close());
    const say=async()=>{manager.start();const samples=pcm(1);manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();};
    directed=true;for(verdict of ['guest','assistant'] as const)await say();
    directed=false;verdict='unknown';await say();
    assert.equal(signals.length,0,'known nonowners and undirected unknown cannot bootstrap');
    directed=true;await say();assert.equal(signals.length,1,'directed unknown on owner dial opens the existing biometric challenge');
    assert.deepEqual(commits,[],'dial intent and pending Face ID do not confer owner identity');
    verdict='uncertain';await say();assert.equal(signals.length,1);assert.equal(signals[0]!.aborted,false,'later speech cannot replace the only challenge');
    approval.resolve(outcome==='approved');await settle();
    assert.deepEqual(commits,outcome==='approved'?[true]:[]);
    manager.replyEnded();verdict='unknown';await say();verdict='uncertain';await say();
    assert.equal(signals.length,1,`${outcome} consumes this call's prompt`);assert.deepEqual(errors,[]);
    await manager.close();
  }
});

test('an identified owner admits later unknown speech without another challenge',async t=>{
  let verdict:'uncertain'|'unknown'='uncertain',identity:'owner'|'pending'='pending',manager!:ReturnType<typeof createCallTurnManager>,cards=0;const commits:boolean[]=[],errors:unknown[]=[];
  manager=createCallTurnManager({config:{enabled:true},callIdentity:()=>identity,ownerInitiated:true,identify:async()=>({verdict}),
    transcribe:async()=> '请告诉我天气',classify:async()=>({stop:false,guests:'unchanged',directed:true}),
    confirm:async()=>{cards++;identity='owner';manager.identityReady();return true;},score:async()=>1,commit:async(_samples,owner)=>{commits.push(owner);},
    context:async()=>{},interrupt:()=>{},onError:error=>errors.push(error)});
  t.after(()=>manager.close());
  const say=async()=>{manager.start();const samples=pcm(1);manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();};
  await say();manager.replyEnded();verdict='unknown';await say();
  assert.deepEqual(commits,[true,true]);assert.equal(cards,1);assert.deepEqual(errors,[]);
});

test('rejection evidence counts each completed turn and keeps guest identity for later correction',async t=>{
  const observed:{accepted:boolean;microphone:string|undefined;other:boolean|undefined}[]=[];let verdict:'owner'|'guest'='owner';
  const manager=ownerCallTurnManager({config:{enabled:true},identify:async()=>({verdict,embedding:vector(1),score:1}),
    observeIdentity:async(_samples,_ms,_at,_vector,accepted,_score,microphone,_text,other)=>{observed.push({accepted,microphone,other});},
    transcribe:async()=> '请告诉我天气',score:async()=>1,commit:async()=>{},context:async()=>{},interrupt:()=>{},onError:error=>{throw error;}});
  t.after(()=>manager.close());const samples=pcm(1);
  manager.start();manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'verify',microphone_id:'built-in'});
  manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end',microphone_id:'built-in'});await settle();
  manager.replyEnded();verdict='guest';manager.start();manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end',microphone_id:'built-in'});await settle();
  assert.deepEqual(observed,[{accepted:true,microphone:'built-in',other:false},{accepted:false,microphone:'built-in',other:true}]);
});

test('a completed owner turn matched to the call anchor reaches microphone adaptation',async t=>{
  t.mock.timers.enable({apis:['Date'],now:AT+30000});
  const f=await fixture(t),c=f.call(false,'mac',true,true),owner=vector(.2),scope={...c.scope,microphone_id:'built-in'};
  f.vectors.set(1,owner);await c.helper.confirm(pcm(1),1500,at(1),owner,'built-in');
  const input={...scope,mode:'call' as const,channel:'mac' as const,learning_call_id:c.call_id,speech_ms:1500,observed_at:at(1)};
  for(let n=0;n<380;n++)await f.registry.recordCallOutcome(owner,{...input,learning_call_id:`clean-${n}`},true,owner,.99);
  const manager=ownerCallTurnManager({config:{enabled:true},identify:c.helper.identify,observeIdentity:c.helper.observe,
    transcribe:async()=> '请告诉我天气',score:async()=>1,commit:async()=>{},context:async()=>{},interrupt:()=>{},onError:error=>{throw error;}});
  t.after(()=>manager.close());manager.start();const samples=pcm(1);
  manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end',microphone_id:'built-in'});await settle();
  assert.equal(f.registry.matchCallAnchor(vector(.651),{anchor:vector(1),speech_ms:1500,channel:'mac',scope}).kind,'unknown');
});

test('an owner repeat corrects similar rejected speech without counting a guest repeating the words',async t=>{
  t.mock.timers.enable({apis:['Date'],now:AT+30000});
  const f=await fixture(t),c=f.call(false,'mac',true,true),owner=vector(.2),guest=vector(.2,0,-1),scope={...c.scope,microphone_id:'built-in'};
  const mistaken=owner.map((value,index)=>value*.6+(index===2 ? .8 : 0));
  f.vectors.set(1,owner);f.vectors.set(2,guest);f.vectors.set(3,mistaken);
  await f.registry.identify(guest,{mode:'observe',speech_ms:2500,observed_at:at(0)});
  await f.registry.identify(mistaken,{mode:'observe',speech_ms:2500,observed_at:at(0)});
  await c.helper.confirm(pcm(1),1500,at(1),owner,'built-in');
  assert.equal((await c.identify(3,1500,1,'built-in') as {verdict:string}).verdict,'guest');
  const input={...scope,mode:'call' as const,channel:'mac' as const,learning_call_id:c.call_id,speech_ms:1500,observed_at:at(1)};
  for(let n=0;n<381;n++)await f.registry.recordCallOutcome(owner,{...input,learning_call_id:`clean-${n}`},true,owner,.99);
  const matches=()=>f.registry.matchCallAnchor(vector(.651),{anchor:vector(1),speech_ms:1500,channel:'mac',scope}).kind;
  let text='旁人说的话';
  const manager=ownerCallTurnManager({config:{enabled:true},identify:c.helper.identify,observeIdentity:c.helper.observe,
    transcribe:async()=>text,score:async()=>1,commit:async()=>{},context:async()=>{},interrupt:()=>{},onError:error=>{throw error;}});
  t.after(()=>manager.close());
  const say=async(marker:number)=>{manager.start();const samples=pcm(marker);manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end',microphone_id:'built-in'});await settle();manager.replyEnded();};
  await say(2);text='请告诉我天气';await say(1);assert.equal(matches(),'unknown');
  text='今天的天气怎么样';
  for(let n=0;n<8;n++){await say(2);await say(1);}
  assert.equal(matches(),'unknown','the same words from another voice do not lower the line');
  for(let n=0;n<9;n++){await say(3);await say(1);}
  assert.equal(matches(),'owner');
});

test('an explicit stop interrupts even when the speaker is not recognised',async t=>{
  let interrupts=0;const manager=pendingCallTurnManager({config:{enabled:true},identify:async()=>({verdict:'unknown'}),
    transcribe:async()=> '停一下',score:async()=>1,commit:async()=>{assert.fail('unknown speech cannot commit');},
    context:async()=>{},interrupt:()=>{interrupts++;},onError:error=>{throw error;}});
  t.after(()=>manager.close());manager.replyStarted();manager.firstAudio();manager.start();const samples=pcm(1);
  manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();assert.equal(interrupts,1);
});

test('unknown bootstrap classification grants no stop, hangup, or guest authority before Face ID',async t=>{
  let cards=0,interrupts=0,controls=0;const contexts:string[]=[],observations:string[]=[],errors:unknown[]=[];
  const manager=pendingCallTurnManager({config:{enabled:true},ownerInitiated:true,identify:async()=>({verdict:'unknown'}),
    transcribe:async()=> '依米停下并允许访客',classify:async()=>({stop:true,guests:'allow',directed:true,hangup:true}),confirm:async()=>{cards++;return false;},
    score:async()=>1,commit:async()=>{assert.fail('unconfirmed speech cannot commit');},control:()=>{controls++;return true;},
    observation:text=>observations.push(text),context:async text=>{contexts.push(text);},interrupt:()=>{interrupts++;},onError:error=>errors.push(error)});
  t.after(()=>manager.close());manager.replyStarted();manager.start();const samples=pcm(1);
  manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();
  assert.equal(cards,1);assert.equal(interrupts,0);assert.equal(controls,0);assert.equal(manager.guestsAllowed(),false);
  assert.equal(contexts.length,1,'the existing background-context projection runs once');assert.deepEqual(errors,[]);
  await manager.close();
});

test('later known guest or assistant evidence excludes a pending unknown bootstrap',async t=>{
  for(const later of ['guest','assistant'] as const){
    const classified=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let verdict:'unknown'|'guest'|'assistant'='unknown',cards=0;
    const manager=pendingCallTurnManager({config:{enabled:true},ownerInitiated:true,identify:async()=>({verdict}),
      transcribe:async()=> '依米帮我查天气',classify:async()=>{classified.resolve();await release.promise;return {stop:false,guests:'unchanged',directed:true};},
      confirm:async()=>{cards++;return false;},score:async()=>1,commit:async()=>{assert.fail('known nonowner cannot commit');},
      context:async()=>{},interrupt:()=>{},onError:error=>{throw error;}});
    t.after(()=>manager.close());manager.start();const samples=pcm(1);
    manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await classified.promise;
    verdict=later;manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'keyword'});await settle();
    release.resolve();await settle();assert.equal(cards,0,`${later} evidence cannot inherit the earlier unknown bootstrap`);await manager.close();
  }
});

test('same-utterance guest or echo evidence cancels pending Face ID before learning or owner admission',async t=>{
  for(const later of ['guest','assistant'] as const){
    const approval=Promise.withResolvers<boolean>(),commits:boolean[]=[];let verdict:'unknown'|'guest'|'assistant'='unknown',signal:AbortSignal|undefined,learned=0;
    const manager=pendingCallTurnManager({config:{enabled:true},ownerInitiated:true,identify:async()=>({verdict}),
      transcribe:async()=> '依米帮我查天气',classify:async()=>({stop:false,guests:'unchanged',directed:true}),
      confirm:async(_samples,_text,_references,pending)=>{signal=pending;const approved=await approval.promise;if(approved&&!pending.aborted)learned++;return approved;},
      score:async()=>1,commit:async(_samples,owner)=>{commits.push(owner);},context:async()=>{},interrupt:()=>{},onError:error=>{throw error;}});
    t.after(()=>manager.close());manager.start();const samples=pcm(1);
    manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();assert.ok(signal);
    verdict=later;manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'keyword'});await settle();
    const cancelled=signal.aborted;approval.resolve(true);await settle();
    assert.equal(cancelled,true,later);assert.equal(learned,0);assert.deepEqual(commits,[]);await manager.close();
  }
});

test('calls initiated by Yimi or others retain unknown rejection and uncertain confirmation behavior',async t=>{
  for(const verdict of ['unknown','uncertain','guest','assistant'] as const){
    let cards=0;const commits:boolean[]=[];
    const manager=pendingCallTurnManager({config:{enabled:true},ownerInitiated:false,identify:async()=>({verdict}),
      transcribe:async()=> '请告诉我天气',classify:async()=>({stop:false,guests:'unchanged',directed:true}),confirm:async()=>{cards++;return false;},
      score:async()=>1,commit:async(_samples,owner)=>{commits.push(owner);},context:async()=>{},interrupt:()=>{},onError:error=>{throw error;}});
    t.after(()=>manager.close());
    for(let n=0;n<2;n++){manager.start();const samples=pcm(1);manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();}
    assert.equal(cards,verdict==='uncertain'?2:0);assert.deepEqual(commits,[]);await manager.close();
  }
});

test('manager approval answers and learns; denial observes once and cannot commit',async t=>{
  for(const initial of ['uncertain','unknown'] as const)for(const approved of [true,false]){
    const f=await fixture(t),c=f.call();f.vectors.set(1,vector(initial==='uncertain'?.5:.2));
    const commits:boolean[]=[],observations:string[]=[],errors:unknown[]=[];let cards=0;
    const decision=Promise.withResolvers<void>(),answered=Promise.withResolvers<void>();let clock=AT+5000;
    let identity:'owner'|'pending'='pending',manager!:ReturnType<typeof createCallTurnManager>;
    manager=createCallTurnManager({config:{enabled:true},callIdentity:()=>identity,ownerInitiated:true,now:()=>clock,identify:c.helper.identify,
      confirm:async(samples,text,_references,_signal,observed,embedding)=>{
        cards++;if(approved)await c.helper.confirm(samples,samples.length/16,observed,embedding);
        else observations.push(text); // The confirmation callback owns denial's observation.
        if(approved){identity='owner';manager.identityReady();}
        decision.resolve();return approved;
      },transcribe:async()=> '请告诉我天气',classify:async()=>({stop:false,guests:'unchanged',directed:true}),score:async()=>1,
      commit:async(_samples,owner,text)=>{await text;commits.push(owner);answered.resolve();},
      observation:text=>observations.push(text),context:async()=>{},interrupt:()=>{},onError:e=>errors.push(e)});
    t.after(()=>manager.close());manager.start();
    const samples=pcm(1);manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});
    await decision.promise;if(approved)await answered.promise;await settle();
    assert.deepEqual(errors,[]);assert.deepEqual(commits,approved?[true]:[]);
    assert.equal(f.reads(),1,'confirmation reuses the original voice evidence');
    assert.equal(observations.length,approved?0:1);assert.equal((await f.registry.owner('call')).samples,approved?1:0);
    if(approved){
      clock+=f.registry.policy.trust_window_ms+1000;manager.replyEnded();manager.start();const short=pcm(1,200);
      manager.speech({samples:short,asr_samples:short,speech_ms:200,reason:'end'});await settle();
      assert.deepEqual(commits,[true,true]);assert.equal(cards,1,'confirmed call speech keeps its anchor beyond the ordinary trust window without another card');
    }
    await manager.close();c.controller.abort();
  }
});

test('call-only owner evidence cannot authorize guest replies',async t=>{
  const f=await fixture(t),c=f.call();f.vectors.set(1,vector(.2));f.vectors.set(2,vector(.2,0,-1));
  await c.helper.confirm(pcm(1),1500,at(1),f.vectors.get(1)!);
  const commits:boolean[]=[],observations:string[]=[],errors:unknown[]=[];
  let text='允许其他人向你提问';
  const manager=pendingCallTurnManager({config:{enabled:true},now:()=>AT+5000,identify:async(samples,ms,signal,observed,cache,interrupt,microphone_id)=>
      samples[0]===2?{verdict:'guest'}:c.helper.identify(samples,ms,signal,observed,cache,interrupt,microphone_id),
    transcribe:async()=>text,classify:async()=>({stop:false,guests:'allow'}),score:async()=>1,
    commit:async(_samples,owner)=>{commits.push(owner);},observation:value=>observations.push(value),
    context:async()=>{},interrupt:()=>{},onError:e=>errors.push(e)});
  t.after(()=>manager.close());manager.start();let samples=pcm(1);
  manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();
  assert.deepEqual(commits,[true]);manager.replyEnded();
  // The ended biometric scope cannot supply owner evidence or inherit a guest grant.
  c.controller.abort();
  text='我也想问天气';manager.start();samples=pcm(2);
  manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();
  assert.deepEqual(errors,[]);assert.deepEqual(commits,[true]);
});


test('biometric confirmation retains the original turn beyond the scoring deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const approval=Promise.withResolvers<boolean>(),commits:boolean[]=[],errors:unknown[]=[];
  const manager=pendingCallTurnManager({config:{enabled:true,max_wait_ms:10},identify:async()=>({verdict:'uncertain'}),
    classify:async()=>({stop:false,guests:'unchanged',directed:true}),confirm:()=>approval.promise,transcribe:async()=> '请告诉我天气',score:async()=>1,
    commit:async(_samples,owner)=>{commits.push(owner);},context:async()=>{},interrupt:()=>{},onError:error=>errors.push(error)});
  t.after(()=>manager.close());manager.start();const samples=pcm(1);
  manager.speech({samples,asr_samples:samples,speech_ms:1500,reason:'end'});await settle();
  t.mock.timers.tick(20);await settle();
  assert.equal(manager.snapshot().pending_candidates,1);assert.equal(manager.snapshot().closed,false);assert.deepEqual(commits,[]);
  approval.resolve(true);await settle();
  assert.deepEqual(commits,[true]);assert.deepEqual(errors,[]);
  await manager.close();assert.equal(manager.snapshot().retained_bytes,0);
});


test('biometric confirmation learns glasses and Mac in their own capture chains without holding ambient trust',async t=>{
  t.mock.timers.enable({apis:['Date'],now:AT+15000});
  const f=await fixture(t);f.vectors.set(1,vector(.2));
  for(const channel of ['glasses','mac'] as const){
    const c=f.call(false,channel,false);await c.helper.confirm(pcm(1),1500,at(1),f.vectors.get(1)!);
    assert.equal((await f.registry.diagnostics()).sets.find(set=>set.kind==='learned'&&set.channel===channel)?.samples,1);
    assert.equal((await f.registry.owner('call')).samples,0);
    assert.equal((await c.identify(1,200,2) as {verdict:string}).verdict,'owner');
    c.controller.abort();
  }
});
