import test from 'node:test';
import assert from 'node:assert/strict';
import {scopeFixture} from './scope-grant-fixture.ts';
import {MeetingObservations} from '../src/meeting/observations.ts';
import {meetingSpeaker} from '../src/meeting/speakers.ts';
import {digest,type ProcessedEvent} from '../src/contracts.ts';

test('meeting requires both trusted devices fresh within 30s; one device cannot restore the aggregate',async t=>{
  const f=await scopeFixture(t),meeting=new MeetingObservations(f.storage,f.authority,f.now);
  meeting.evidence('owner','mac:demo');meeting.evidence('owner','glasses:demo');
  const row=await meeting.open({...f.input,glasses_device_id:'glasses:demo'});
  const bound=await meeting.bindRun('owner',row.id,{run_id:'run:trusted',session_id:'conversation'});assert.equal(bound.target_device_id,'mac:demo');
  await meeting.guard('owner',row.id);const signal=meeting.signal(row.id);
  f.advance(30001);await assert.rejects(meeting.guard('owner',row.id),/MEETING_CONNECTION_REQUIRED/);
  assert.equal(signal.aborted,true);meeting.evidence('owner','mac:demo');
  await assert.rejects(meeting.guard('owner',row.id),/MEETING_CONNECTION_REQUIRED/);
  meeting.evidence('owner','glasses:demo');await meeting.guard('owner',row.id);
  assert.equal(meeting.signal(row.id).aborted,false);
  meeting.disconnected('owner','mac:demo');await meeting.sweep();f.advance(60000);
  await assert.rejects(meeting.guard('owner',row.id),/MEETING_SESSION_ENDED/);
});

test('derived records contain only anonymous other words and evidence; stale media remains privacy-scoped',async t=>{
  const f=await scopeFixture(t),meeting=new MeetingObservations(f.storage,f.authority,f.now);
  meeting.evidence('owner','mac:demo');meeting.evidence('owner','glasses:demo');
  const row=await meeting.open({...f.input,glasses_device_id:'glasses:demo'});
  const d={principal_id:'owner',device_id:'glasses:demo',raw_ref:'l5:demo',archive_revision:'rev:demo',segment_id:'segment:demo',
    processed_event_id:'processed:demo',time_range:{kind:'interval',timebase_id:'utc_epoch_ms',start_ms:f.now(),end_ms:f.now()+100},
    content:{audio_observations:[{segments:[{speaker:'owner',text:'主人原话'},
      {speaker:'speaker:meeting-other',text:'<|HAPPY|>改成六十家',emotion:'happy',face:'secret'}]}]}} as unknown as ProcessedEvent;
  assert.equal(await meeting.observe(d),true);
  const words=await meeting.words('owner',row.id);assert.equal(words.length,1);assert.equal(words[0]!.text,'改成六十家');
  assert.equal(JSON.stringify(words).includes('happy'),false);assert.equal(JSON.stringify(words).includes('主人原话'),false);
  f.advance(1000);await meeting.end('owner',row.id,'privacy_pause');
  assert.equal((await meeting.purpose('owner','glasses:demo',d.time_range))?.id,row.id);
  assert.equal(await meeting.analysisPurpose('owner','glasses:demo',d.time_range),'meeting_paused');
  assert.equal(await meeting.observe({...d,processed_event_id:'processed:late'}),true);
  assert.equal((await meeting.words('owner',row.id)).length,1);
});

test('capture intervals keep late A media out of B and reject media crossing meeting scopes',async t=>{
  const f=await scopeFixture(t);let meeting=new MeetingObservations(f.storage,f.authority,f.now);
  meeting.evidence('owner','mac:demo');meeting.evidence('owner','glasses:demo');
  const a=await meeting.open({...f.input,glasses_device_id:'glasses:demo'}),start=f.now();
  const event=(id:string,from:number,to:number)=>({principal_id:'owner',device_id:'glasses:demo',raw_ref:`l5:${id}`,
    archive_revision:'rev:demo',segment_id:`segment:${id}`,processed_event_id:`processed:${id}`,
    time_range:{kind:'interval',timebase_id:'utc_epoch_ms',start_ms:from,end_ms:to},
    content:{audio_observations:[{segments:[{speaker:'speaker:meeting-other',text:id}]}]}} as ProcessedEvent);
  const late=event('late-a',start+10,start+100);
  f.advance(1000);await meeting.end('owner',a.id,'privacy_pause');
  f.advance(1000);const b=await meeting.open({...f.input,id:'scope:b',target_id:'deck:b',glasses_device_id:'glasses:demo'});
  // A restart reloads the same capture ownership, without relying on an in-memory active pointer.
  meeting.close();meeting=new MeetingObservations(f.storage,f.authority,f.now);
  meeting.evidence('owner','mac:demo');meeting.evidence('owner','glasses:demo');
  assert.equal((await meeting.purpose('owner','glasses:demo',late.time_range))?.id,a.id);
  assert.equal(await meeting.analysisPurpose('owner','glasses:demo',late.time_range),'meeting_paused');
  assert.equal(await meeting.observe(late),true);
  assert.equal(await meeting.frame('owner','glasses:demo',new Date(start+50).toISOString(),'l5:late-frame','rev:demo'),true);
  assert.equal((await meeting.frames('owner',a.id))[0]?.scope_session_id,a.id);
  assert.deepEqual(await meeting.frames('owner',b.id),[]);
  assert.deepEqual(await meeting.words('owner',a.id),[]);
  assert.deepEqual(await meeting.words('owner',b.id),[]);
  const current=event('current-b',f.now(),f.now()+100);
  assert.equal(await meeting.analysisPurpose('owner','glasses:demo',current.time_range),'meeting');
  assert.equal(await meeting.observe(current),true);
  await meeting.frame('owner','glasses:demo',new Date(f.now()).toISOString(),'l5:current-frame','rev:demo');
  assert.equal((await meeting.words('owner',b.id))[0]?.text,'current-b');
  assert.equal((await meeting.frames('owner',b.id))[0]?.raw_ref,'l5:current-frame');
  for(const [from,to] of [[start-1,start+1],[start+900,start+2100],[start+1900,start+2100]]){
    const crossing=event('crossing',from!,to!);
    await assert.rejects(meeting.analysisPurpose('owner','glasses:demo',crossing.time_range),/MEETING_CAPTURE_CROSSES_SCOPE/);
    await assert.rejects(meeting.observe(crossing),/MEETING_CAPTURE_CROSSES_SCOPE/);
  }
  const unsupported={kind:'interval' as const,timebase_id:'device_monotonic',start_ms:0,end_ms:100};
  await assert.rejects(meeting.analysisPurpose('owner','glasses:demo',unsupported),/MEETING_CLOCK_REQUIRED/);
  assert.equal(await meeting.analysisPurpose('owner','glasses:demo',event('gap',start+1000,start+2000).time_range),undefined);
  assert.equal(await meeting.analysisPurpose('owner','other-glasses',late.time_range),undefined);
  assert.equal(await meeting.analysisPurpose('other-owner','glasses:demo',late.time_range),undefined);
  assert.equal((await meeting.words('owner',b.id)).length,1);
  f.advance(100);const switched=f.now();meeting.setEndListener(async()=>{f.advance(10);});
  const c=await meeting.open({...f.input,id:'scope:c',target_id:'deck:c',glasses_device_id:'glasses:demo'});
  assert.equal(Date.parse(c.started_at),f.now(),'new capture interval starts after prior scope cleanup');
  assert.equal(await meeting.analysisPurpose('owner','glasses:demo',current.time_range),'meeting_paused');
  assert.equal(await meeting.observe({...current,processed_event_id:'processed:late-b'}),true);
  assert.deepEqual(await meeting.words('owner',c.id),[]);
  assert.equal(await meeting.analysisPurpose('owner','glasses:demo',event('switch-gap',switched,switched+10).time_range),undefined);
  assert.equal(await meeting.analysisPurpose('owner','glasses:demo',event('current-c',f.now(),f.now()+1).time_range),'meeting');
});

test('S13 meeting verification never learns, names guests, or accepts mixed/call-only/assistant identity',async()=>{
  const calls:any[]=[];let n=0;
  const engine={speaker_model:{id:'fixture',sha256:digest('speaker'),dim:2},embed:async()=>Float32Array.of(1,0)};
  const speakers={model:engine.speaker_model,identify:async(_e:any,input:any)=>{calls.push(input);return n++===0?
    {kind:'owner' as const,band:'verified' as const,score:.9}:{kind:'unknown' as const,reason:'unmatched' as const};}};
  const result=await meetingSpeaker(engine,speakers,new Float32Array(96000),{principal_id:'owner',device_id:'glasses',observed_at:new Date().toISOString()},new AbortController().signal);
  assert.equal(result,undefined);assert.ok(calls.every(c=>c.mode==='verify'&&c.learning===false&&c.channel==='glasses'));
  for(const identity of [{kind:'owner',band:'verified',score:.9,call_only:true},{kind:'owner',band:'verified',score:.9,trust_window:true},
    {kind:'unknown',reason:'too_short'},{kind:'assistant',score:.9}]){
    const r=await meetingSpeaker(engine,{...speakers,identify:async()=>identity as any},new Float32Array(32000),{observed_at:new Date().toISOString()},new AbortController().signal);
    assert.equal(r?.label,identity.kind==='assistant'?'assistant':undefined);
  }
});

test('the real media entry uses words-only ASR and S13 verify before journal, preserving exact L5 PCM',async t=>{
  const {controlledEngine,transcribeWindow}=await import('./speech-fixture.ts');
  const engine=controlledEngine(),calls:any[]=[];
  engine.transcribe=async()=>{assert.fail('tagged ASR must not run');};
  engine.tag=async()=>{assert.fail('sound/emotion classifier must not run');};
  engine.transcribeWords=async()=>'<|HAPPY|>这里改成六十家';
  const speakers={model:engine.speaker_model,identify:async(_embedding:any,input:any)=>{calls.push(input);return {kind:'unknown' as const,reason:'unmatched' as const};}};
  const pcm=Buffer.alloc(64000);for(let n=0;n<32000;n++)pcm.writeInt16LE(1,n*2);
  const {d,observation}=await transcribeWindow(t,pcm,engine,speakers,Date.parse('2026-10-26T00:00:00Z'),'utterance',undefined,'meeting');
  assert.equal(d.content.transcript,'这里改成六十家');assert.equal(observation.segments[0]!.speaker,'speaker:meeting-other');
  assert.ok(calls.length>0&&calls.every(c=>c.mode==='verify'&&c.learning===false));
  assert.equal(JSON.stringify(d).includes('happy'),false);assert.equal(JSON.stringify(d).includes('emotion'),false);
  assert.equal(observation.model.native_metadata.wake_spotting,false);
});


test('paused meeting evidence archives through the normal media path without speech/tag/identity inference',async t=>{
  const {controlledEngine,transcribeWindow}=await import('./speech-fixture.ts');
  const engine=controlledEngine();engine.transcribe=async()=>{assert.fail('paused ASR');};
  engine.transcribeWords=async()=>{assert.fail('paused words');};engine.embed=async()=>{assert.fail('paused identity');};
  const pcm=Buffer.alloc(64000);for(let n=0;n<32000;n++)pcm.writeInt16LE(1,n*2);
  const {d}=await transcribeWindow(t,pcm,engine,undefined,Date.parse('2026-10-26T00:00:00Z'),'utterance',undefined,'meeting_paused');
  assert.equal(d.content.transcript,'');
});
