import test from 'node:test';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createViduLiveJournal} from '../src/vidu-live-journal.ts';
import assert from 'node:assert/strict';
import {CallPcmBudget,CALL_PCM_LIMITS,SKIP_FADE_SAMPLES} from '../src/call-playout.ts';
import {createViduComponentPlayout,LEAD_MS,RENDER_MS} from '../src/vidu-component-playout.ts';
import {assertVideoCallConfiguration,VIDU_COMPONENT_RULES,VIDU_GESTURE_TOOL,VIDU_IDLE_MOTION} from '../src/vidu-call-session.ts';

test('video call configuration accepts component assets and rejects unsupported providers and non-origin URLs',()=>{
  const configuration={provider:'vidu_component' as const,base_url:'https://renderer.invalid',avatar_id:'avatar',component_model:'renderer',action_library_id:'gestures'};
  assert.doesNotThrow(()=>assertVideoCallConfiguration(configuration));
  assert.throws(()=>assertVideoCallConfiguration({...configuration,provider:'other' as 'vidu_component'}),/PRODUCT_VIDEO_PROVIDER_UNSUPPORTED/);
  for(const base_url of ['http://renderer.invalid','https://renderer.invalid/path'])
    assert.throws(()=>assertVideoCallConfiguration({...configuration,base_url}),/PRODUCT_VIDEO_BASE_URL_INVALID/);
});

function componentHarness(createGate?:Promise<void>,connecting=false,mediaGate?:Promise<void>,ack=true,journal?:ReturnType<typeof createViduLiveJournal>) {
  const mediaEntered=Promise.withResolvers<void>();
  const retired:number[]=[],packets:(string|Buffer)[]=[],creates:any[]=[],media:unknown[]=[],errors:unknown[]=[],pressure:boolean[]=[],billingStatuses:string[]=[];let billingQueries=0,gaps=0;
  const budget=new CallPcmBudget(paused=>pressure.push(paused)),listeners=new Map<string,(...args:any[])=>void>();
  const socket={readyState:connecting?0:1,bufferedAmount:0,on:(event:string,fn:(...args:any[])=>void)=>{listeners.set(event,fn);return socket;},off:()=>socket,
    send:(packet:string|Buffer)=>{packets.push(Buffer.isBuffer(packet)?Buffer.from(packet):packet);if(typeof packet==='string'&&JSON.parse(packet).type===1&&ack)
      listeners.get('message')?.(JSON.stringify({type:2,payload:{conn_init_ack:{success:true}}}));},ping:()=>{},terminate:()=>{socket.readyState=3;listeners.get('close')?.();},close:()=>{socket.readyState=3;listeners.get('close')?.();}};
  const output=createViduComponentPlayout({id:'component',budget,...(journal?{journal}:{}),apiKey:'fixture-key',configuration:{provider:'vidu_component',api_key_file:'/fixture',
    base_url:'https://renderer.invalid',avatar_id:'operator-avatar',component_model:'render-model',action_library_id:'gesture-library'},
    onMedia:async rtc=>{media.push(rtc);mediaEntered.resolve();await mediaGate;},onEnded:()=>{},onError:error=>errors.push(error),onRetired:pcm=>retired.push(...pcm),onTransient:()=>{gaps++;},
    fetch:async(_url,init)=>{if(init?.method==='POST'){creates.push(JSON.parse(String(init.body)));await createGate;return Response.json({live:{id:'render-live'},managed_rtc:{provider:'artc',app_id:'a',channel_id:'c',user_id:'u',token:'fixture-rtc-token',token_expire_at:'2000000000'}});}
      billingQueries++;return Response.json({live:{status:billingStatuses.shift()??'ended',billed_seconds:1,credits_cost:1}});},connect:(url,headers)=>{assert.match(url,/^wss:\/\/renderer.invalid\/live\/v1\/external-lives\/render-live\/stream\?conn_id=/);
      assert.equal(headers.Authorization,'Token fixture-key');if(!connecting)setImmediate(()=>listeners.get('open')?.());return socket;}});
  return {output,retired,packets,creates,media,mediaEntered:mediaEntered.promise,errors,pressure,socket,budget,gaps:()=>gaps,billingStatuses,billingQueries:()=>billingQueries,opened:()=>{socket.readyState=1;listeners.get('open')?.();}};
}

test('component playback excludes a transient cue from the reply archive',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=componentHarness();await h.output.open();
  try{
    const cue=h.budget.reserve(480);cue.transient=true;h.output.push(new Int16Array(480).fill(222),cue,true);
    t.mock.timers.tick(RENDER_MS+100);assert.equal(h.output.playedSamples!(),480);assert.deepEqual(h.retired,[]);assert.equal(h.gaps(),1);
    h.output.push(new Int16Array(480).fill(111));t.mock.timers.tick(RENDER_MS+100);h.output.playedSamples!();
    assert.deepEqual(h.retired,new Array(480).fill(111));assert.deepEqual(h.errors,[]);
  }finally{await h.output.close();}
});

test('component routes first PCM and gestures to Vidu only; interrupt flushes buffered and late local PCM',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=componentHarness();await h.output.open();
  assert.deepEqual(h.creates,[{model:'render-model',avatar_id:'operator-avatar',managed_rtc:{provider:'artc'},action:{enabled:true,library_id:'gesture-library'}}]);
  assert.equal((h.media[0] as any).audio_input,'gateway');
  h.output.push(new Int16Array(60000).fill(7));assert.deepEqual(h.pressure,[],'2.5 s of reply is far below the call cap');
  const lead=LEAD_MS/20+1;assert.equal(h.packets.filter(Buffer.isBuffer).length,lead,'the first LEAD_MS of reply leaves before a pacing timer');
  const first=h.packets.find(Buffer.isBuffer) as Buffer;assert.equal(first.length,960);assert.ok(new Int16Array(first.buffer,first.byteOffset,480).every(v=>v===7));
  const drain=h.output.drain();h.output.interrupt();await drain;t.mock.timers.tick(3000);
  assert.equal(h.packets.filter(Buffer.isBuffer).length,lead,'cancelled PCM is never replayed');
  assert.equal(JSON.parse(h.packets.filter(p=>typeof p==='string').at(-1) as string).type,7);
  h.output.push(new Int16Array(480).fill(9));assert.equal(h.packets.filter(Buffer.isBuffer).length,lead+1);
  const flushes=h.packets.filter(p=>typeof p==='string'&&JSON.parse(p).type===7).length;t.mock.timers.tick(5000);
  h.output.push(new Int16Array(480).fill(11));assert.equal(h.packets.filter(Buffer.isBuffer).length,lead+2,'speech after an idle thinking gap still streams');
  assert.equal(h.packets.filter(p=>typeof p==='string'&&JSON.parse(p).type===7).length,flushes);
  for(const action of ['wave','heart','rest','dance'])assert.deepEqual(h.output.action(action),{sent:true});
  assert.throws(()=>h.output.action('  '),/VIDU_GESTURE_UNSUPPORTED/);
  assert.deepEqual(h.packets.filter(p=>typeof p==='string').map(p=>JSON.parse(p as string)).filter(p=>p.type===9).map(p=>p.payload.text_msg.content),
    [VIDU_IDLE_MOTION,VIDU_IDLE_MOTION,'向镜头挥手','对镜头比心',VIDU_IDLE_MOTION,'dance']);
  await h.output.close();assert.deepEqual(h.errors,[]);assert.deepEqual(h.output.action('dance'),{sent:false});
  assert.equal(VIDU_GESTURE_TOOL.parameters.properties.action.type,'string');assert.equal('enum' in VIDU_GESTURE_TOOL.parameters.properties.action,false);
  assert.match(VIDU_COMPONENT_RULES,/没有动作完成回执/);assert.match(VIDU_COMPONENT_RULES,/不能另生成视频代替/);
  assert.match(VIDU_COMPONENT_RULES,/先调用工具再说话/);assert.match(VIDU_COMPONENT_RULES,/工具没有确认发出就说明现在做不了/);
});

test('component fails transport backlog beyond its render horizon and preserves unheard reply credit',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=componentHarness();await h.output.open();
  h.output.push(new Int16Array(960));t.mock.timers.tick(311);
  assert.equal(h.packets.filter(Buffer.isBuffer).length,2,'the measured native-speech pause does not cut the reply');assert.deepEqual(h.errors,[]);
  h.socket.bufferedAmount=48*(RENDER_MS+LEAD_MS+480/24)+1;const frames=h.packets.filter(Buffer.isBuffer).length;
  h.output.push(new Int16Array(24000));assert.equal(h.packets.filter(Buffer.isBuffer).length,frames);
  assert.equal(h.output.takeUnplayed().reduce((n,item)=>{item.credit.release(item.pcm.length,false);return n+item.pcm.length;},0),24960);assert.match(String(h.errors[0]),/VIDU_COMPONENT_PLAYOUT_FAILED/);await h.output.close();
});

test('reply audio leaves LEAD_MS ahead, so an event-loop stall shorter than that never starves the renderer',async t=>{
  // At 2 CPUs a video call was CFS-throttled several times a second; every gateway thread, this pacing timer
  // included, stalled for tens of ms. Zero lead turned each stall into a hole in what Vidu renders.
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=componentHarness();await h.output.open();
  const ahead=()=>h.packets.filter(Buffer.isBuffer).length*20-(Date.now()-1000000);
  try{
    h.output.push(new Int16Array(24000*3));for(let step=0;step<50;step++)t.mock.timers.tick(20);
    assert.ok(ahead()>=LEAD_MS,`steady feed runs ${ahead()} ms ahead of the schedule`);
    t.mock.timers.setTime(Date.now()+LEAD_MS-20);
    assert.ok(ahead()>=0,`after a ${LEAD_MS-20} ms stall the renderer still holds ${ahead()} ms`);
    t.mock.timers.tick(0);assert.ok(ahead()>=LEAD_MS,'the first timer after the stall restores the lead');assert.deepEqual(h.errors,[]);
  }finally{await h.output.close();}
});

test('component cancellation owns creation or WS connect until late acquired billing is verified',async()=>{
  for(const point of ['create','connect']){
    const gate=Promise.withResolvers<void>(),h=componentHarness(gate.promise,true);
    const opening=h.output.open();const rejected=assert.rejects(opening,/VOICE_CALL_SUPERSEDED/);
    if(point==='connect'){gate.resolve();await new Promise(setImmediate);assert.equal(h.media.length,0);}
    const closing=h.output.close();gate.resolve();await new Promise(setImmediate);h.opened();await rejected;await closing;await new Promise(setImmediate);
    h.output.push(new Int16Array(480));
    assert.deepEqual(h.packets.filter(p=>typeof p==='string').map(p=>JSON.parse(p as string).type),[1,7,5],'late control connect initializes then hangs up without starting playback');
    assert.equal(h.packets.filter(Buffer.isBuffer).length,0);assert.equal(h.media.length,0);assert.deepEqual(h.errors,[]);
  }
});

test('component inferred playhead transfers unheard PCM with original credit and resets on interruption',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=componentHarness();await h.output.open();
  const pcm=Int16Array.from({length:1440},(_,i)=>i);h.output.push(pcm);
  t.mock.timers.tick(25);t.mock.timers.tick(15);
  assert.equal(h.packets.filter(Buffer.isBuffer).length,3,'late frame retains cumulative 40 ms deadline');
  assert.equal(h.output.playedSamples!(),0,'sent PCM is not a playback receipt');
  t.mock.timers.tick(2370);assert.equal(h.output.playedSamples!(),240);
  const tail=h.output.takeUnplayed();assert.deepEqual(tail.flatMap(item=>[...item.pcm]),[...pcm.slice(240)]);
  assert.equal(h.output.playedSamples!(),240,'tail transfer preserves the route offset');assert.deepEqual(h.retired,[...pcm.slice(0,240)],'only newly estimated slices archive; transferred tail belongs to its consuming route');
  const held=h.budget.reserve(CALL_PCM_LIMITS.max_samples-1200);assert.throws(()=>h.budget.reserve(1),/VOICE_CALL_PCM_CAPACITY/);
  for(const item of tail)item.credit.release(item.pcm.length);held.release(CALL_PCM_LIMITS.max_samples-1200);
  h.output.interrupt();assert.equal(h.output.playedSamples!(),0);await h.output.close();
});

test('component skip ends a started thinking clip with a 40 ms fade and returns its credit; an unsent clip is dropped whole',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=componentHarness();await h.output.open();
  const audio=()=>h.packets.filter(Buffer.isBuffer).flatMap(b=>[...new Int16Array(b.buffer,b.byteOffset,b.byteLength/2)]);
  try{
    assert.equal(h.output.skip!(),0,'nothing to skip');
    h.output.push(new Int16Array(4800).fill(1000),undefined,true);t.mock.timers.tick(20);t.mock.timers.tick(20);
    assert.equal(audio().length,1440);assert.equal(h.output.skip!(),4800-1440-SKIP_FADE_SAMPLES);assert.equal(h.output.skip!(),0,'skipped once');
    h.output.push(new Int16Array(480).fill(7));t.mock.timers.tick(200);
    const sent=audio(),fade=sent.slice(1440,1440+SKIP_FADE_SAMPLES);
    assert.equal(sent.length,1440+SKIP_FADE_SAMPLES+480);assert.ok(fade[0]===1000&&fade.at(-1)!<=2&&fade.every((v,i)=>!i||v<=fade[i-1]!),'linear fade');
    assert.deepEqual(sent.slice(-480),new Array(480).fill(7),'her reply follows the faded hum');
    h.output.push(new Int16Array(4800).fill(5));h.output.push(new Int16Array(2400).fill(9),undefined,true);
    assert.equal(h.output.skip!(),2400,'a clip still queued behind other audio is dropped whole');h.output.push(new Int16Array(480).fill(7));t.mock.timers.tick(400);
    assert.equal(audio().length,sent.length+4800+480,'no sample of the dropped clip is sent');
    assert.deepEqual(audio().slice(-5280),[...new Array(4800).fill(5),...new Array(480).fill(7)]);
    t.mock.timers.tick(3000);h.output.playedSamples!();const all=h.budget.reserve(CALL_PCM_LIMITS.max_samples);all.release(CALL_PCM_LIMITS.max_samples);
  }finally{await h.output.close();}
});

test('component pressure follows the call cap; renderer in-flight stays at its render delay and drains without ACK',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=componentHarness();await h.output.open();
  const sent=()=>h.packets.filter(Buffer.isBuffer).reduce((n,p)=>n+(p as Buffer).length/2,0);
  h.output.push(new Int16Array(CALL_PCM_LIMITS.pause_samples));assert.deepEqual(h.pressure,[true],'what waits is bounded by the call cap');
  for(let frame=0;frame<400;frame++){t.mock.timers.tick(20);assert.ok(sent()-h.output.playedSamples!()<=(RENDER_MS+LEAD_MS)*24+960,'paced to real time');}
  assert.deepEqual(h.pressure,[true]);
  for(let frame=0;frame<(16000-8000+RENDER_MS)/20;frame++)t.mock.timers.tick(20);
  assert.deepEqual(h.pressure,[true,false],'estimated playback releases pressure without ACK');await h.output.close();
});

test('component failed control sends cannot prevent socket and terminal billing cleanup',async()=>{
  for(const type of [1,7,9,5]){
    const h=componentHarness(),send=h.socket.send;let closed=0,armed=type!==9;
    h.socket.send=packet=>{if(armed&&typeof packet==='string'&&JSON.parse(packet).type===type)throw new Error(`send-${type}`);send(packet);};
    const close=h.socket.close;h.socket.close=()=>{closed++;close();};
    if(type===1)await assert.rejects(h.output.open(),/VIDU_COMPONENT_CONTROL_FAILED/);else await h.output.open();
    armed=true;if(type===9)assert.deepEqual(h.output.action('wave'),{sent:false});if(type===7)h.output.interrupt();
    if(type===7||type===5)await assert.rejects(h.output.close(),/VIDU_COMPONENT_CLEANUP_FAILED/);else await h.output.close();
    assert.equal(closed,1);assert.equal(h.billingQueries(),1);assert.ok(h.errors.length);
  }
});

test('component send failure preserves sent and unsent tail for phone fallback',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=componentHarness();await h.output.open();
  // The lead sends LEAD_MS/20+1 frames at once; the next one goes out on the first timer and fails there.
  const samples=480*(LEAD_MS/20+2);h.output.push(new Int16Array(samples).fill(4));const send=h.socket.send;
  h.socket.send=packet=>{if(Buffer.isBuffer(packet))throw new Error('binary-send');send(packet);};t.mock.timers.tick(20);
  assert.match(String(h.errors[0]),/VIDU_COMPONENT_PLAYOUT_FAILED/);
  const tail=h.output.takeUnplayed();assert.deepEqual(tail.flatMap(item=>[...item.pcm]),Array(samples).fill(4));
  for(const item of tail)item.credit.release(item.pcm.length);await h.output.close();
});

test('component ping and close exceptions surface while billing still reaches terminal',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1000000});const h=componentHarness();await h.output.open();
  h.socket.ping=()=>{throw new Error('ping');};t.mock.timers.tick(5000);
  assert.match(String(h.errors[0]),/VIDU_COMPONENT_CONTROL_FAILED/);
  h.socket.close=()=>{throw new Error('close');};await assert.rejects(h.output.close(),/VIDU_COMPONENT_CLEANUP_FAILED/);
  assert.equal(h.socket.readyState,3);assert.equal(h.billingQueries(),1);
  const errors=h.errors.length;t.mock.timers.tick(10000);assert.equal(h.errors.length,errors,'heartbeat was cleared');
});

test('component force-terminates missing close and polls until terminal billing',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=componentHarness();await h.output.open();
  let terminated=0;h.socket.close=()=>{};h.socket.terminate=()=>{terminated++;};h.billingStatuses.push('on_live','ending','ended');
  const closing=h.output.close();t.mock.timers.tick(500);
  for(let n=0;n<30;n++){await Promise.resolve();t.mock.timers.tick(250);}
  await closing;assert.equal(terminated,1);assert.equal(h.billingQueries(),3);assert.deepEqual(h.errors,[]);
});

test('component late POST cancellation owns CONNECTING termination through provider grace',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const gate=Promise.withResolvers<void>(),h=componentHarness(gate.promise,true);
  h.billingStatuses.push(...Array(15).fill('ending'),'ended');const opening=assert.rejects(h.output.open(),/VOICE_CALL_SUPERSEDED/);
  const closing=h.output.close();gate.resolve();
  for(let n=0;n<160;n++){await new Promise(setImmediate);t.mock.timers.tick(1000);}
  await opening;await closing;assert.equal(h.socket.readyState,3);assert.equal(h.billingQueries(),16);assert.deepEqual(h.errors,[]);
});

test('component nonterminal billing explicitly fails cleanup',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const h=componentHarness();await h.output.open();
  h.billingStatuses.push(...Array(21).fill('ending'));const closing=assert.rejects(h.output.close(),/VIDU_COMPONENT_CLEANUP_FAILED/);
  for(let n=0;n<180;n++){await Promise.resolve();t.mock.timers.tick(1000);}await closing;
  assert.equal(h.billingQueries(),21);assert.ok(h.errors.some(error=>String(error).includes('VIDU_BILLING_TERMINAL_UNVERIFIED')));
});

test('component blocked POST close returns promptly and late ID is still closed and verified',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const gate=Promise.withResolvers<void>(),h=componentHarness(gate.promise);
  const opening=assert.rejects(h.output.open(),/VOICE_CALL_SUPERSEDED/);const closing=assert.rejects(h.output.close(),/VIDU_COMPONENT_CLEANUP_FAILED/);
  t.mock.timers.tick(10000);await closing;await opening;
  assert.equal(h.billingQueries(),0);gate.resolve();await new Promise(setImmediate);
  assert.equal(h.socket.readyState,3);assert.equal(h.billingQueries(),1);assert.equal(h.media.length,0);
});

for(const point of ['POST','connect','init','media'] as const)test(`component bounds stalled ${point} without ending logical call`,async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const gate=Promise.withResolvers<void>();
  const h=componentHarness(point==='POST'?gate.promise:undefined,point==='connect',point==='media'?gate.promise:undefined,point!=='init');
  const timeout=point==='POST'?'CREATE':point==='media'?'MEDIA':'INIT';
  const opening=assert.rejects(h.output.open(),new RegExp(`VIDU_COMPONENT_${timeout}_TIMEOUT`));
  if(point==='media')await h.mediaEntered;else await new Promise(setImmediate);
  t.mock.timers.tick(10000);await opening;
  const closing=point==='POST'?assert.rejects(h.output.close(),/VIDU_COMPONENT_CLEANUP_FAILED/):h.output.close();t.mock.timers.tick(point==='POST'?10000:500);await closing;
  if(point==='POST'){gate.resolve();await new Promise(setImmediate);}
  assert.equal(h.socket.readyState,3);assert.equal(h.billingQueries(),1);
  gate.resolve();await new Promise(setImmediate);
});

test('component blocked media announcement cannot hold socket teardown',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});const gate=Promise.withResolvers<void>(),h=componentHarness(undefined,false,gate.promise);
  const opening=assert.rejects(h.output.open(),/VOICE_CALL_SUPERSEDED/);await h.mediaEntered;assert.equal(h.media.length,1);
  await h.output.close();await opening;assert.equal(h.socket.readyState,3);assert.equal(h.billingQueries(),1);gate.resolve();
});

test('component restart journal reaps persisted ownership only after terminal billing',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'vidu-journal-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'sessions.json');
  createViduLiveJournal(path).remember('https://renderer.invalid','render-live');
  const journal=createViduLiveJournal(path),h=componentHarness();await h.output.open();let queries=0;
  await journal.reconcile({apiKey:'fixture-key',connect:()=>h.socket as never,fetch:async()=>{queries++;return Response.json({live:{status:'ended',billed_seconds:15.4,credits_cost:2.1}});}});
  assert.equal(queries,1);assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),[]);await h.output.close();
});

test('component restart keeps journal entry when terminal billing lacks finite totals',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const dir=mkdtempSync(join(tmpdir(),'vidu-journal-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'sessions.json');
  const journal=createViduLiveJournal(path);journal.remember('https://renderer.invalid','render-live');
  const cleanup=assert.rejects(journal.reconcile({apiKey:'fixture-key',connect:()=>({readyState:3}) as never,
    fetch:async()=>Response.json({live:{status:'ended',billed_seconds:null,credits_cost:0}})}),/VIDU_RESTART_CLEANUP_FAILED/);
  for(let n=0;n<180;n++){await Promise.resolve();t.mock.timers.tick(1000);}await cleanup;
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),[{baseUrl:'https://renderer.invalid',id:'render-live'}]);
});

test('retained terminal failure retries after pace under same owner and excludes active IDs',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const dir=mkdtempSync(join(tmpdir(),'vidu-retry-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'sessions.json');
  const journal=createViduLiveJournal(path);t.after(()=>journal.stop());journal.remember('https://renderer.invalid','retained-id');
  let terminal=false,queries=0;const ids:string[]=[];
  const options={apiKey:'fixture-key',connect:()=>({readyState:3}) as never,fetch:async(url:unknown)=>{
    queries++;ids.push(String(url));return Response.json({live:{status:terminal?'ended':'active',billed_seconds:1,credits_cost:0}});}};
  const first=assert.rejects(journal.retire({...options,baseUrl:'https://renderer.invalid',id:'retained-id'}),/VIDU_COMPONENT_CLEANUP_FAILED/);
  for(let n=0;n<21;n++){await new Promise(setImmediate);if(n<20)t.mock.timers.tick(1000);}await first;
  assert.equal(queries,21);assert.equal(journal.size,1);journal.remember('https://renderer.invalid','active-id');
  terminal=true;t.mock.timers.tick(29999);await new Promise(setImmediate);assert.equal(queries,21);
  t.mock.timers.tick(1);await new Promise(setImmediate);assert.equal(queries,22);
  assert.ok(ids.every(url=>url.endsWith('/retained-id')));
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),[{baseUrl:'https://renderer.invalid',id:'active-id'}]);
  t.mock.timers.tick(30000);await new Promise(setImmediate);assert.equal(queries,22);
});


test('failed component close remains journal-owned with one retirement and paced later release',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const dir=mkdtempSync(join(tmpdir(),'vidu-close-retry-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const journal=createViduLiveJournal(join(dir,'sessions.json'));t.after(()=>journal.stop());let retried=0;
  await journal.reconcile({apiKey:'fixture-key',connect:()=>({readyState:3}) as never,
    fetch:async()=>{retried++;return Response.json({live:{status:'ended',billed_seconds:2,credits_cost:0}});}});
  const h=componentHarness(undefined,false,undefined,true,journal);await h.output.open();h.billingStatuses.push(...Array(21).fill('active'));
  const closing=assert.rejects(h.output.close(),/VIDU_COMPONENT_CLEANUP_FAILED/);
  const duplicate=assert.rejects(journal.retire({apiKey:'fixture-key',baseUrl:'https://renderer.invalid',id:'render-live',
    fetch:async()=>{throw new Error('DUPLICATE_RETIREMENT');}}),/VIDU_COMPONENT_CLEANUP_FAILED/);
  for(let n=0;n<21;n++){await new Promise(setImmediate);if(n<20)t.mock.timers.tick(1000);}await closing;await duplicate;
  assert.equal(h.billingQueries(),21);assert.equal(journal.size,1);assert.equal(retried,0);
  assert.equal(h.packets.filter(p=>typeof p==='string'&&JSON.parse(p).type===5).length,1);
  t.mock.timers.tick(29999);await new Promise(setImmediate);assert.equal(retried,0);
  t.mock.timers.tick(1);await new Promise(setImmediate);assert.equal(retried,1);assert.equal(journal.size,0);
});
