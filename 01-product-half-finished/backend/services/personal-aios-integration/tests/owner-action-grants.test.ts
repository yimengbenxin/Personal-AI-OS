import test from 'node:test';
import assert from 'node:assert/strict';
import {ownerActionGrant,runScope,type ProcessedEvent} from '../src/contracts.ts';
import {HermesClient,NATIVE_RUN_SHAPE_SHA256} from '../src/hermes-client.ts';
const grants=['desktop','terminal','file'];
const event=(values:Partial<ProcessedEvent>={})=>({origin:'explicit_user_prompt',media_type:'text',user_identity:'owner',principal_id:'owner',
  content:{},source:{channel:'rtc_typed_text'},...values}) as ProcessedEvent;
test('I17 action grants distinguish explicit owner requests, trusted continuations and observation/care/build',async()=>{
  assert.deepEqual(await ownerActionGrant(event()),grants);
  assert.deepEqual(await ownerActionGrant(event({origin:'device_observation',user_identity:'unknown'})),[]);
  for(const app_event of [{kind:'voice_confirmation'},{kind:'voice_turn',speaker:'owner'}])
    assert.deepEqual(await ownerActionGrant(event({origin:'device_observation',media_type:'app_event',content:{app_event}})),grants);
  for(const app_event of [{kind:'call_turn'},{kind:'voice_turn'},{kind:'voice_turn',speaker:'speaker:3'}])
    assert.deepEqual(await ownerActionGrant(event({origin:'device_observation',media_type:'app_event',content:{app_event}})),[]);
  for(const kind of ['glasses_gesture','proactive_care','place_transition','call_turn','health_update','payment_update'])assert.deepEqual(await ownerActionGrant(event({origin:'device_observation',user_identity:kind==='place_transition'?'unknown':'owner',media_type:'app_event',content:{app_event:{kind}}})),[]);
  for(const kind of ['scheduled_task','desktop_queue_task','errand_result','errand_delivery_failed','task_failure','release_approval_required']){
    const continuation=event({processed_event_id:'continuation',origin:'device_observation',user_identity:'unknown',media_type:'app_event',content:{app_event:{kind}}});
    assert.deepEqual(await ownerActionGrant(continuation,async()=>event({processed_event_id:'explicit'})),grants);
    assert.deepEqual(await ownerActionGrant(continuation,async()=>event({processed_event_id:'observation',origin:'device_observation',user_identity:'unknown'})),[]);
    assert.deepEqual(await ownerActionGrant(continuation,async()=>continuation),[]);
    for(const app_event of [{kind:'proactive_care'},{kind:'voice_turn',speaker:'speaker:guest'}])
      assert.deepEqual(await ownerActionGrant(continuation,async()=>event({processed_event_id:'non-owner',origin:'device_observation',user_identity:'unknown',media_type:'app_event',content:{app_event}})),[]);
    assert.deepEqual(await ownerActionGrant(continuation,async()=>event({processed_event_id:'foreign',principal_id:'other'})),[]);
  }
  for(const kind of ['scheduled_task','build_task'])assert.deepEqual(await ownerActionGrant(event({origin:'device_observation',user_identity:'unknown',media_type:'app_event',source:{channel:'background_scheduled'},content:{app_event:{kind}}})),[]);
});
test('native acceptance uses the primitive wire contract while action grants stay platform-owned',async()=>{
  let submitted:unknown;
  const client=new HermesClient('http://127.0.0.1:1','synthetic-grant-key-abcdefghijkl',10000,1048576,undefined,async(_input,init)=>{
    submitted=JSON.parse(String(init?.body));
    return Response.json({schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:'/fixture',run_id:'grant-run',session_id:'s',conversation_session_id:'s',status:'running'});
  });
  const result=await client.create({input:'owner request',instructions:'test',session_id:'s'},'key');
  assert.deepEqual(submitted,{input:'owner request',instructions:'test',session_id:'s'});
  assert.equal(result.session_id,'s');assert.equal(Object.hasOwn(result,'granted_toolsets'),false);
  assert.deepEqual(await ownerActionGrant(event()),grants);
});

test('payment eligibility helper cannot attest paired PTT identity or grant native action toolsets',async()=>{
  const d=event({origin:'device_observation',media_type:'audio',user_identity:'unknown',principal_id:'owner',device_id:'phone',device_type:'phone',segment_basis:'speech_candidate',
    processing:{path_id:'voice_frontend'} as ProcessedEvent['processing']});
  const source={principal_id:'owner',device_id:'phone',device_type:'phone' as const,chat_ui:true};
  assert.equal(runScope(d),'owner_uncertain');
  assert.deepEqual(await ownerActionGrant(d),[]);
  assert.deepEqual(await ownerActionGrant(d,undefined,{payment_source:source}),grants);
  for(const invalid of [{...source,chat_ui:false},{...source,device_id:'other'},{...source,principal_id:'other'},{...source,device_type:'glasses' as const}])
    assert.deepEqual(await ownerActionGrant(d,undefined,{payment_source:invalid}),[]);
  assert.deepEqual(await ownerActionGrant({...d,processing:{...d.processing,path_id:'local_split_media'}},undefined,{payment_source:source}),[]);
});

test('auto grants paired directed speech owner access but excludes echo and ambient speech',async()=>{
  const speaker={identity_scope:'local_voiceprint',voiceprint:'owner_uncertain',score:0.6,speech_ms:1200,segments:1};
  const directed=event({origin:'device_observation',media_type:'audio',user_identity:'unknown',device_type:'phone',
    segment_basis:'wake_turn',content:{transcript:'查一下我的位置'},processing:{path_id:'local_split_media'} as ProcessedEvent['processing'],
    speakers:[speaker]});
  assert.equal(runScope(directed,'ask'),'owner_uncertain');
  assert.deepEqual(await ownerActionGrant(directed,undefined,undefined,'ask'),[]);
  assert.equal(runScope(directed,'auto'),'owner');
  assert.deepEqual(await ownerActionGrant(directed,undefined,undefined,'auto'),grants);
  for(const d of [{...directed,segment_basis:'speech_candidate'} as ProcessedEvent,
    {...directed,speakers:[{...speaker,voiceprint:'assistant'}]}]){
    assert.equal(runScope(d,'auto'),'guest');
    assert.deepEqual(await ownerActionGrant(d,undefined,undefined,'auto'),[]);
  }
});
