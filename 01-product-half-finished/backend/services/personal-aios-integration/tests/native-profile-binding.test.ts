import {waitForCondition as until} from './native-run-stream-fixture.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HermesClient,NATIVE_RUN_SHAPE_SHA256} from '../src/hermes-client.ts';
import {RunAdmission} from '../src/admission.ts';
import {PosixStorage} from '../src/storage.ts';
import {UnifiedIngress} from '../src/ingress.ts';
import {RawArchive} from '../src/archive.ts';
import {EVENT_SCHEMA} from '../src/contracts.ts';

const key='synthetic-native-profile-root-material';
const policy={max_pending_events:8,max_pending_bytes:100000,max_event_age_ms:100000,poll_interval_ms:1000,native_idempotency_retention_ms:100000,policy_version:'profile-test'};
async function setup(t:test.TestContext,upstream?:{completed:boolean}){
  const directory=await mkdtemp(join(tmpdir(),'native-profile-')),storage=new PosixStorage(directory);
  const calls:{path:string;authorization:string;body:any}[]=[];let loseResponse=false,session='native-transcript';
  const fetcher:typeof fetch=async(url,init)=>{
    const path=new URL(String(url)).pathname,body=init?.body?JSON.parse(String(init.body)):undefined;
    calls.push({path,authorization:(init?.headers as Record<string,string>).Authorization!,body});
    if(body?.session_id)session=body.session_id;
    if(body?.session_id&&loseResponse){loseResponse=false;throw new Error('SYNTHETIC_RESPONSE_LOST');}
    if(upstream){
      if(path.endsWith('/events'))throw new Error('SYNTHETIC_STREAM_CLOSED');
      const envelope={schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:'/fixture',run_id:'run-profile'};
      if(body?.session_id)return Response.json({...envelope,status:'queued',replayed:false},{status:202});
      return Response.json({...envelope,status:upstream.completed?'completed':'running',
        session_id:'kernel-transcript',...(upstream.completed?{output:'complete'}:{})});
    }
    const profile=path.startsWith('/p/')?path.split('/')[2]:'default';
    const run={schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:profile==='default'?'/fixture':`/fixture/profiles/${profile}`,
      run_id:'run-profile',session_id:session,conversation_session_id:session,status:'completed'};
    return Response.json(run);
  };
  const native=new HermesClient('http://127.0.0.1:1',key,1000,100000,'/fixture',fetcher);
  const ingress=new UnifiedIngress(new RawArchive(storage,10000));
  const d=await ingress.accept({schema_version:EVENT_SCHEMA,event_id:'scoped',device_id:'mac',device_type:'mac',captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('synthetic request')},
    {principal_id:'owner',device_id:'mac',device_type:'mac',consent_ref:'consent',channel:'text',submission:'explicit_text'});
  const instances:RunAdmission[]=[];
  t.after(async()=>{await Promise.all(instances.map(a=>a.close()));await rm(directory,{recursive:true,force:true});});
  return {storage,calls,native,d,loseResponse(){loseResponse=true;},admission(){const a=new RunAdmission(storage,native,policy);a.setNativeReady(false);instances.push(a);return a;}};
}
test('platform-issued session remains bound to an upstream run across restart',async t=>{
  const upstream={completed:false},f=await setup(t,upstream),a=f.admission();
  await a.admit(f.d,'logical-session','instructions');
  const binding=a.findNativeBinding('owner','logical-session',f.d.processed_event_id)!;
  a.setNativeReady(true);await a.recover();
  await until(()=>a.get('owner','logical-session',f.d.processed_event_id)?.run_id==='run-profile');
  await a.close();upstream.completed=true;
  const b=f.admission();b.setNativeReady(true);await b.recover();
  await until(()=>b.work('owner',true).length===0);
  assert.equal(f.calls.filter(call=>call.body?.input).length,1,'restart must not create a second run');
  assert.equal(f.calls.find(call=>call.body?.input)!.body.session_id,binding.requested_session_id);
  assert.deepEqual(await b.getNativeBinding('owner','logical-session',f.d.processed_event_id),binding);
});
test('admission freezes isolated native transcript and profile before any submission and across restart',async t=>{
  const f=await setup(t),a=f.admission();
  const guest={...f.d,origin:'device_observation' as const,user_identity:'unknown',media_type:'app_event' as const,processing:{...f.d.processing,path_id:'direct_app'},content:{app_event:{kind:'voice_turn',speaker:'speaker:visitor'}}};
  await a.admit(guest,'logical-session','instructions');
  const before=a.findNativeBinding('owner','logical-session',guest.processed_event_id);
  assert.equal(before?.scope,'guest');assert.equal(before?.profile,'yimi-guest');assert.notEqual(before?.requested_session_id,'logical-session');
  assert.equal(f.calls.length,0);await a.close();
  const b=f.admission();await b.recover();
  assert.deepEqual(b.findNativeBinding('owner','logical-session',guest.processed_event_id),before);
});
test('named profile transports use distinct authentication and all operations stay routed',async t=>{
  const f=await setup(t),target=f.native.routeTarget('yimi-guest');
  assert.notEqual(target.api_key,key);
  const scope={profile:'yimi-guest' as const,profile_home:target.profile_home!,conversation_session_id:'native-transcript'};
  await f.native.create({input:'request',instructions:'instructions',session_id:'native-transcript'},'synthetic-id',undefined,scope);
  await f.native.status('run-profile',scope);await f.native.cancel('run-profile',scope);
  assert.deepEqual(f.calls.map(c=>c.path),['/p/yimi-guest/v1/runs','/p/yimi-guest/v1/runs/run-profile','/p/yimi-guest/v1/runs/run-profile/stop']);
  assert.ok(f.calls.every(c=>c.authorization===`Bearer ${target.api_key}`));
  assert.deepEqual(Object.keys(f.calls[0]!.body).sort(),['input','instructions','session_id']);
});
test('named profile without configured native profile home fails before transport',async()=>{
  let calls=0;const native=new HermesClient('http://127.0.0.1:1',key,1000,10000,undefined,async()=>{calls++;return Response.json({});});
  await assert.rejects(native.create({input:'request',instructions:'instructions',session_id:'isolated'},'id',undefined,
    {profile:'yimi-guest',conversation_session_id:'isolated'}),/NATIVE_PROFILE_HOME_REQUIRED/);
  assert.equal(calls,0);
});
test('scope selection separates care/build/uncertain before native construction',async t=>{
  const f=await setup(t),a=f.admission();
  for(const [kind,scope,profile] of [['proactive_care','care','yimi-care'],['build_task','build','yimi-build'],['voice_turn','owner_uncertain','yimi-uncertain']] as const){
    const d={...f.d,event_id:kind,processed_event_id:kind,origin:'device_observation' as const,user_identity:'unknown',media_type:'app_event' as const,
      processing:{...f.d.processing,path_id:'direct_app'},source:{channel:'background_scheduled' as const},content:{app_event:{kind,input:'synthetic build',speaker:'owner_uncertain'}}};
    await a.admit(d,'logical-session','instructions');
    const binding=a.findNativeBinding('owner','logical-session',kind);
    assert.equal(binding?.scope,scope);assert.equal(binding?.profile,profile);assert.notEqual(binding?.requested_session_id,'logical-session');
  }
  assert.equal(f.calls.length,0);
});

test('unknown native acceptance replays the frozen profile/session/instructions after restart',async t=>{
  const f=await setup(t),a=f.admission();
  const d={...f.d,origin:'device_observation' as const,user_identity:'unknown',media_type:'app_event' as const,
    processing:{...f.d.processing,path_id:'direct_app'},content:{app_event:{kind:'voice_turn',speaker:'speaker:visitor'}}};
  await a.admit(d,'logical-session','original instructions');
  const binding=a.findNativeBinding('owner','logical-session',d.processed_event_id);
  f.loseResponse();a.setNativeReady(true);await a.recover();
  await until(()=>a.get('owner','logical-session',d.processed_event_id)?.state==='reconcile_required');await a.close();
  const b=f.admission();await b.recover();
  assert.deepEqual(b.findNativeBinding('owner','logical-session',d.processed_event_id),binding);
  b.setNativeReady(true);await b.reconcile('owner','logical-session',d.processed_event_id);
  await until(()=>f.calls.filter(c=>c.body?.input).length===2);
  const submits=f.calls.filter(c=>c.body?.input);
  assert.deepEqual(submits[1],submits[0]);
  assert.equal(submits[0]!.body.session_id,binding!.requested_session_id);
});
test('completed native profile binding survives pending cleanup and a process restart',async t=>{
  const f=await setup(t),a=f.admission();
  const d={...f.d,origin:'device_observation' as const,user_identity:'unknown',media_type:'app_event' as const,
    processing:{...f.d.processing,path_id:'direct_app'},content:{app_event:{kind:'voice_turn',speaker:'speaker:visitor'}}};
  await a.admit(d,'logical-session','instructions');
  const binding=a.findNativeBinding('owner','logical-session',d.processed_event_id);
  a.setNativeReady(true);await a.recover();
  await until(()=>a.get('owner','logical-session',d.processed_event_id)===undefined&&!a.find('run-profile','logical-session',true));
  assert.deepEqual(await f.storage.list('admission-inputs'),[]);
  assert.deepEqual(await a.getNativeBinding('owner','logical-session',d.processed_event_id),binding);
  await a.close();const b=f.admission();await b.recover();
  assert.deepEqual(await b.getNativeBinding('owner','logical-session',d.processed_event_id),binding);
});
