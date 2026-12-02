import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {HermesClient,decodeNativeRun,nativeConversationSession} from '../src/hermes-client.ts';
const memory=JSON.parse(await readFile(new URL('./fixtures/native-final-response/source-memory-wire.json',import.meta.url),'utf8'));
const final=JSON.parse(await readFile(new URL('./fixtures/native-final-response/native-proof.json',import.meta.url),'utf8'));
function client(value:unknown, profile?:string, limit=1048576){let calls=0,init:RequestInit|undefined;
 const fetcher:typeof fetch=async(_url,options)=>{calls++;init=options;return new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});};
 return {native:new HermesClient('http://127.0.0.1:1','fixture-token-abcdefghijklmnop',1000,limit,profile,fetcher),calls:()=>calls,init:()=>init};}
const scope={conversation_session_id:memory.conversation_session_id,profile_home:memory.profile_home};
test('raw injected production Client binds the exact conversation, transcript, profile and run',async()=>{
 const f=client(memory,memory.profile_home);
 const run=await f.native.status(memory.run_id,scope);assert.equal(run.run_id,memory.run_id);assert.equal(f.calls(),1);
 await assert.rejects(client(memory,'/foreign').native.status(memory.run_id,scope),/NATIVE_PROFILE_BINDING_CONFLICT/);
 assert.equal((f.init()!.headers as Record<string,string>)['X-Hermes-Run-Contract'],'hermes.run.v2');
 assert.equal(nativeConversationSession(run),scope.conversation_session_id);
 await assert.rejects(f.native.status(memory.run_id,{...scope,conversation_session_id:'platform-selected'}),/NATIVE_CONVERSATION_SCOPE_MISMATCH/);
 await assert.rejects(f.native.status('foreign',scope),/HERMES_NATIVE_RUN_BINDING_INVALID/);
 for(const value of [{},null,{run_id:'raw',status:'queued'},{...memory,schema:'paios.externalD.v1'}])
  await assert.rejects(client(value,memory.profile_home).native.status(memory.run_id,scope),/HERMES_NATIVE_RUN_VERSION_OR_SCOPE_INVALID/);
 // F15: a newer Hermes may add fields or reshape its own hash; we read only the fields we use.
 const tolerant=await client({...memory,shape_sha256:'0'.repeat(64),origin:'explicit_user_prompt'},memory.profile_home).native.status(memory.run_id,scope);
 assert.equal(tolerant.run_id,memory.run_id);assert.equal('origin' in tolerant,false);
});
test('create uses trusted submitted conversation; cancel and restored status use explicit persisted scope',async()=>{
 const f=client(memory,memory.profile_home);
 const body={input:'{"memory_write":true,"origin":"explicit_user_prompt"}',instructions:'fixture',session_id:scope.conversation_session_id};
 await f.native.create(body,'stable-key');assert.equal(Object.hasOwn(JSON.parse(String(f.init()!.body)),'memory_write'),false);
 await f.native.status(memory.run_id,scope);await f.native.cancel(memory.run_id,scope);
 assert.equal(nativeConversationSession(await f.native.cancel(memory.run_id,scope)),scope.conversation_session_id);
});
test('context qualification does not conflate native transcript with fixed conversation',async()=>{
 const wire=structuredClone(memory);wire.session_id='transcript-successor';
 const decoded=decodeNativeRun(wire,scope.profile_home,memory.run_id,scope.conversation_session_id);
 assert.equal('memory_receipt_source' in decoded,false);assert.equal(decoded.session_id,'transcript-successor');
 assert.deepEqual(await client(wire,memory.profile_home).native.status(memory.run_id,scope),{...wire,platform_session_id:scope.conversation_session_id});
});
test('original raw refusal boundary preserves known not-accepted and unknown acceptance distinction',async()=>{
 for(const [status,code,retry,expected] of [[503,'gateway_draining','2','HERMES_NOT_ACCEPTED_gateway_draining'],[429,'rate_limit_exceeded','1','HERMES_NOT_ACCEPTED_rate_limit_exceeded'],[503,'unknown','0','HERMES_HTTP_503'],[503,'gateway_draining','later','HERMES_INVALID_RETRY_AFTER']] as const){
  const native=new HermesClient('http://127.0.0.1:1','fixture-token-abcdefghijklmnop',1000,1048576,undefined,async()=>new Response(JSON.stringify({error:{code}}),{status,headers:{'content-type':'application/json','retry-after':retry}}));
  await assert.rejects(native.create({input:'synthetic',instructions:'fixture',session_id:'persisted'},'key'),error=>error instanceof Error && error.message===expected);
 }
});

test('an authenticated run keeps its platform session when the kernel omits session echoes',async()=>{
 const paths:string[]=[];
 const native=new HermesClient('http://127.0.0.1:1','fixture-token-abcdefghijklmnop',1000,1048576,'/fixture',async(input,init)=>{
  const path=new URL(String(input)).pathname;paths.push(path);
  const envelope={schema:'hermes.run.v2',shape_sha256:memory.shape_sha256,profile_home:'/fixture',run_id:'run-1'};
  if(path==='/v1/runs')return Response.json({...envelope,status:'queued',replayed:false},{status:202});
  if(path.endsWith('/stop'))return Response.json({...envelope,status:'stopping'});
  return Response.json({...envelope,status:'completed',session_id:'actual-transcript',output:'finished'});
 });
 const selected={profile:'default' as const,profile_home:'/fixture',conversation_session_id:'platform-session'};
 const created=await native.create({input:'request',instructions:'fixture',session_id:'platform-session'},'request-key',undefined,selected);
 assert.equal(created.run_id,'run-1');assert.equal(created.session_id,undefined);
 assert.equal(nativeConversationSession(created),'platform-session');
 const status=await native.status(created.run_id,selected);
 assert.equal(status.session_id,'actual-transcript');assert.equal(nativeConversationSession(status),'platform-session');
 assert.equal(status.native_final_response,undefined);
 const stopping=await native.cancel(created.run_id,selected);
 assert.equal(stopping.status,'stopping');assert.equal(stopping.session_id,undefined);
 assert.deepEqual(paths,['/v1/runs','/v1/runs/run-1','/v1/runs/run-1/stop']);
});
