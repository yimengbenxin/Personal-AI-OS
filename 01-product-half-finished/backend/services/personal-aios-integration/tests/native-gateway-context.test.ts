import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RunAdmission} from '../src/admission.ts';
import {AdmissionHooks} from '../src/admission-hooks.ts';
import {HermesClient,deriveNativeProfileKey} from '../src/hermes-client.ts';
import {PersonalAIOSRuntime} from '../src/runtime.ts';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {UnifiedIngress} from '../src/ingress.ts';
import {OutputAuthority} from '../src/output.ts';
import {createPersonalAIOSServer} from '../src/server.ts';
import {digest,EVENT_SCHEMA,sha256} from '../src/contracts.ts';

const internal='synthetic-gateway-context-internal-key';
async function setup(t:test.TestContext){
  const directory=await mkdtemp(join(tmpdir(),'native-gateway-')),storage=new PosixStorage(join(directory,'data'));
  const archive=new RawArchive(storage,10000),native=new HermesClient('http://127.0.0.1:1',
    'synthetic-native-context-key-material',1000,100000,'/fixture');
  const admission=new RunAdmission(storage,native,{max_pending_events:8,max_pending_bytes:100000,max_event_age_ms:100000,
    poll_interval_ms:1000,native_idempotency_retention_ms:100000,policy_version:'native-gateway'});
  admission.setNativeReady(false);
  const home=join(directory,'owner-profile');await mkdir(join(home,'memories'),{recursive:true});
  await writeFile(join(home,'memories/USER.md'),'synthetic owner private fact');
  await writeFile(join(home,'memories/PERSONALITY.md'),'synthetic personality');
  const runtime=new PersonalAIOSRuntime({storage,native,admission,archive,output:new OutputAuthority(storage),
    core_profile:{enabled:true,profile_home:home,principal_id:'owner'},skill:'fixed',max_read_bytes:100000});
  const server=createPersonalAIOSServer(runtime,{internal_token:internal,max_request_bytes:1<<20,request_timeout_ms:10000});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await server.closeAndDrain();await runtime.close();await rm(directory,{recursive:true,force:true});});
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const base=`http://127.0.0.1:${address.port}`;
  const d=await new UnifiedIngress(archive).accept({schema_version:EVENT_SCHEMA,event_id:'input',device_id:'mac',device_type:'mac',
    captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
    representation:'uploaded_original',payload:Buffer.from('synthetic request')},
    {principal_id:'owner',device_id:'mac',device_type:'mac',consent_ref:'consent',channel:'text',submission:'explicit_text'});
  async function bind(guest=false){
    const event=guest?{...d,event_id:'guest',processed_event_id:'guest',origin:'device_observation' as const,user_identity:'unknown',
      media_type:'app_event' as const,processing:{...d.processing,path_id:'direct_app'},content:{app_event:{kind:'voice_turn',speaker:'speaker:visitor'}}}:d;
    await admission.admit(event,'logical','fixed','synthetic current timeline');
    const binding=admission.findNativeBinding('owner','logical',event.processed_event_id)!;
    const input=JSON.stringify(event),key=digest({principal_id:'owner',session_id:'logical',processed_event_id:event.processed_event_id});
    await new AdmissionHooks(storage,native.routeTarget(binding.profile).profile_home!).reserve(key,binding.requested_session_id,input);
    const ids={session_id:binding.requested_session_id,task_id:guest?'guest-task':'owner-task',turn_id:guest?'guest-turn':'owner-turn',
      tool_call_id:'call',api_request_id:'attempt'};
    await runtime.capabilityHook({hook:'pre_llm_call',payload:{...ids,input_sha256:sha256(input)}},binding.profile);
    return {binding,input,ids};
  }
  async function rpc(profile:string,operation:string,body:object,key=deriveNativeProfileKey(internal,profile as any)){
    return fetch(`${base}/internal/hermes/gateway/${profile}/${operation}`,{method:'POST',
      headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify(body)});
  }
  return {runtime,bind,rpc,base};
}

test('profile-authenticated memory prefetch uses the exact reserved admission before native acceptance',async t=>{
  const {bind,rpc}=await setup(t),owner=await bind(),guest=await bind(true);
  const response=await rpc('default','prefetch',{session_id:owner.ids.session_id,input:owner.input});
  assert.equal(response.status,200);const view=await response.json() as {context:string};
  assert.match(view.context,/synthetic owner private fact/);assert.match(view.context,/synthetic personality/);
  assert.match(view.context,/synthetic current timeline/);
  const restricted=await rpc('yimi-guest','prefetch',{session_id:guest.ids.session_id,input:guest.input});
  assert.equal(restricted.status,200);assert.deepEqual(await restricted.json(),{context:''});
  assert.equal((await rpc('yimi-guest','prefetch',{session_id:owner.ids.session_id,input:owner.input},internal)).status,401);
});

test('gateway model context projects root tools and refuses a forged public task identity',async t=>{
  const {bind,rpc}=await setup(t),{ids}=await bind();
  const tools=['delegate_task','terminal','clarify'].map(name=>({type:'function',function:{name,parameters:{type:'object',properties:{}}}}));
  const response=await rpc('default','model',{...ids,api_mode:'chat_completions',tools});assert.equal(response.status,200);
  const result=await response.json() as {tools:typeof tools;report:{refs:unknown[]}};
  assert.deepEqual(result.tools,[tools[0],tools[2]]);assert.deepEqual(result.report.refs,[]);
  assert.equal((await rpc('default','model',{...ids,task_id:'forged',api_mode:'chat_completions',tools})).status,403);
  assert.equal((await rpc('yimi-guest','model',{...ids,api_mode:'chat_completions',tools})).status,403);
});

test('the gateway decision keeps guest tools within their sandbox',async t=>{
  const {bind,rpc}=await setup(t),{ids}=await bind(true);
  const response=await rpc('yimi-guest','decide',{...ids,tool_name:'read_file',args:{},middleware_trace:[]});
  assert.equal(response.status,200);assert.equal((await response.json() as {action:string}).action,'block');
});

test('a restricted profile can load public tool contracts with its own key',async t=>{
  const {base}=await setup(t);
  const response=await fetch(`${base}/internal/hermes/tool-contracts`,{headers:{
    Authorization:`Bearer ${deriveNativeProfileKey(internal,'yimi-guest')}`,'X-Yimi-Profile':'yimi-guest'}});
  assert.equal(response.status,200);
  const schemas=await response.json() as {name:string}[];
  assert.ok(schemas.some(schema=>schema.name==='paios_open_reply'));
  assert.equal((await fetch(`${base}/internal/hermes/tool-contracts`,{headers:{
    Authorization:`Bearer ${internal}`,'X-Yimi-Profile':'yimi-guest'}})).status,401);
});
