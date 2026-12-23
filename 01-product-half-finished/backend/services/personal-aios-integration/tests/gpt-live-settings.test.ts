import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer as createHttpsServer} from 'node:https';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import type {AddressInfo} from 'node:net';
import type {IncomingMessage} from 'node:http';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {modelSettingsPage} from '../src/model-settings-view.ts';
import {validateModelSnapshot,type ModelSnapshot} from '../src/model-settings-contract.ts';
import {resolveCallFront} from '../src/voice/model-selection.ts';

type ProbeSocket={send(data:string):void;terminate():void;on(event:'message',listener:(raw:unknown)=>void):ProbeSocket};
type ProbeWebSocketServer={address():AddressInfo|string|null;clients:Set<ProbeSocket>;
  on(event:'connection',listener:(socket:ProbeSocket,request:IncomingMessage)=>void):ProbeWebSocketServer;
  once(event:'error',listener:(error:Error)=>void):ProbeWebSocketServer;close(callback:(error?:Error)=>void):void};
const {WebSocketServer}=createRequire(import.meta.url)('ws') as {WebSocketServer:new(options:object)=>ProbeWebSocketServer};

const actor={principal_id:'owner',device_id:'test-owner'};
function liveSnapshot(disabled=false):ModelSnapshot{return {providers:[{id:'live-provider',display_name:'OpenAI Live',wire_protocol:'openai_live',
  base_url:'https://api.openai.com/v1',credential_ref:'live-key',egress_proxy:'https://proxy.example:8443'}],roles:[{
  id:'call.voice',profile:'owner',provider_ref:'live-provider',model_id:'gpt-live-1',parameters:{voice:'cedar'},ordered_fallbacks:[],
  activation_boundary:'brain_idle',...(disabled?{disabled:true}:{})}]};}
function authorityFixture(t:test.TestContext,activate?:()=>Promise<void>){
  const directory=mkdtempSync(join(tmpdir(),'gpt-live-settings-'));
  const authority=ModelSettingsAuthority.open(directory,{environment_id:'gpt-live-test',master_key:Buffer.alloc(32,13),
    allow_private_hosts:['127.0.0.1'],...(activate?{activate:async()=>activate()}:{})});
  t.after(()=>{authority.close();rmSync(directory,{recursive:true,force:true});});return {directory,authority};
}
async function runNode(script:string,args:string[],env:NodeJS.ProcessEnv){
  return new Promise<{code:number|null;stdout:string;stderr:string}>((resolve,reject)=>{
    const child=spawn(process.execPath,['--input-type=module','-e',script,...args],{cwd:process.cwd(),env,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk);child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
    child.once('error',reject);child.once('close',code=>resolve({code,stdout,stderr}));
  });
}

test('OpenAI Live schema restricts the owner route, proxy, model and configured voices',()=>{
  const valid=liveSnapshot();assert.doesNotThrow(()=>validateModelSnapshot(valid));
  const badProtocol=structuredClone(valid);(badProtocol.providers[0] as any).wire_protocol='openai_realtime';
  assert.throws(()=>validateModelSnapshot(badProtocol),/MODEL_SETTINGS_PROVIDER_INVALID/);
  const badVoice=structuredClone(valid);badVoice.roles[0]!.parameters.voice='made-up';
  assert.doesNotThrow(()=>validateModelSnapshot(badVoice));
  badVoice.providers[0]!.models=[{id:'gpt-live-1',purpose:'realtime_voice',voices:['cedar']}];
  assert.throws(()=>validateModelSnapshot(badVoice),/MODEL_SETTINGS_VOICE_INVALID/);
  const missingVoice=structuredClone(valid);delete missingVoice.roles[0]!.parameters.voice;
  assert.throws(()=>validateModelSnapshot(missingVoice),/MODEL_SETTINGS_LIVE_SELECTION_INVALID/);
  const insecureProxy=structuredClone(valid);(insecureProxy.providers[0] as any).egress_proxy='http://proxy.example:8080';
  assert.throws(()=>validateModelSnapshot(insecureProxy),/MODEL_SETTINGS_URL_INVALID/);
  const auxiliary=structuredClone(valid);auxiliary.roles[0]!.id='brain';
  assert.throws(()=>validateModelSnapshot(auxiliary),/MODEL_SETTINGS_LIVE_ROLE_INVALID/);
  const inherited=structuredClone(valid);inherited.roles.push({id:'auxiliary.review',profile:'owner',inherit_from:'call.voice',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle'});
  assert.throws(()=>validateModelSnapshot(inherited),/MODEL_SETTINGS_LIVE_ROLE_INVALID/);
  const fallback=structuredClone(valid);fallback.roles[0]!.ordered_fallbacks.push({provider_ref:'live-provider',model_id:'gpt-live-1',parameters:{voice:'cedar'}});
  assert.throws(()=>validateModelSnapshot(fallback),/MODEL_SETTINGS_LIVE_ROLE_INVALID/);
});

test('model-settings pages preserve the Live provider and call.voice fields as owner-editable generic rows',t=>{
  const {authority}=authorityFixture(t);authority.bootstrap(liveSnapshot(),{'live-key':'fixture-only-key'});
  const page=modelSettingsPage(authority,actor as never),provider=page.items.find(item=>item.kind==='provider') as any,
    role=page.items.find(item=>item.kind==='role') as any;
  assert.deepEqual(provider.value,liveSnapshot().providers[0]);assert.deepEqual(role.value,liveSnapshot().roles[0]);
  assert.equal(provider.value.egress_proxy,'https://proxy.example:8443');
  assert.deepEqual([role.value.profile,role.value.id,role.value.provider_ref,role.value.model_id,role.value.parameters.voice],
    ['owner','call.voice','live-provider','gpt-live-1','cedar']);
  assert.ok(!JSON.stringify(page).includes('fixture-only-key'));
});

test('call front selection binds effective settings through pending edits and key rotation',async t=>{
  const {authority}=authorityFixture(t,async()=>{}),policy={instructions:'Fixture.'};
  assert.throws(()=>resolveCallFront(authority,policy),{code:'MODEL_SETTINGS_CALL_ROLE_UNAVAILABLE',status:409});
  authority.bootstrap(liveSnapshot(),{'live-key':'fixture-key-A'});
  const initial=resolveCallFront(authority,policy),open=()=>initial.create({instructions:'Fixture.',onEvent:()=>{}});
  const first=open();assert.deepEqual(first.soundVoice,{model:'gpt-live-1',voice:'cedar'});first.close();
  assert.equal(initial.vision,false);assert.equal(initial.fallback,undefined,'disabled or absent Qwen is never a fallback');
  const changed=liveSnapshot().roles[0]!;
  const route=authority.draft(actor,{expected_revision:1,roles:[{...changed,parameters:{voice:'marin'}}]});
  authority.commitDraft(actor,route.draft_id,'stage-route');
  const key=authority.keyDraft(actor,{expected_revision:2,credential_ref:'live-key',key:'fixture-key-B'});
  authority.commitDraft(actor,key.draft_id,'stage-key');
  assert.equal(resolveCallFront(authority,policy).revision,1);
  await authority.activateIdle('brain',true);
  const next=resolveCallFront(authority,policy),front=next.create({instructions:'Fixture.',onEvent:()=>{}});
  assert.equal(next.revision,3);assert.deepEqual(front.soundVoice,{model:'gpt-live-1',voice:'marin'});front.close();
  const pinned=open();assert.deepEqual(pinned.soundVoice,{model:'gpt-live-1',voice:'cedar'});pinned.close();
});

test('enabled Qwen fallback retains the call revision after credential rotation',async t=>{
  const {authority}=authorityFixture(t,async()=>{}),snapshot=liveSnapshot();
  snapshot.providers.push({id:'qwen',display_name:'Qwen fixture',wire_protocol:'dashscope_realtime',base_url:'wss://fixture.invalid/realtime',
    region:'cn-beijing',credential_ref:'live-key',models:[{id:'fixture-qwen',purpose:'realtime_voice',dialect:'nested-audio',transcription_model:'fixture-asr'}]});
  snapshot.roles.push({id:'call.qwen',profile:'owner',provider_ref:'qwen',model_id:'fixture-qwen',parameters:{voice:'fixture-voice'},ordered_fallbacks:[],activation_boundary:'brain_idle'});
  authority.bootstrap(snapshot,{'live-key':'fixture-key-A'});
  const selected=resolveCallFront(authority,{instructions:'Fixture.'});
  const key=authority.keyDraft(actor,{expected_revision:1,credential_ref:'live-key',key:'fixture-key-B'});
  authority.commitDraft(actor,key.draft_id,'rotate');await authority.activateIdle('brain',true);
  assert.equal(authority.read().groups.brain.effective,2);
  const fallback=selected.fallback!.create({instructions:'Fixture.',onEvent:()=>{}});
  assert.deepEqual(fallback.soundVoice,{model:'fixture-qwen',voice:'fixture-voice'});fallback.close();
});

test('both call roles unavailable is an explicit selection error',t=>{
  const {authority}=authorityFixture(t);authority.bootstrap({providers:liveSnapshot().providers,roles:[{
    id:'call.voice',profile:'owner',disabled:true,parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle'}]});
  assert.throws(()=>resolveCallFront(authority,{instructions:'Fixture.'}),{code:'MODEL_SETTINGS_CALL_ROLE_UNAVAILABLE',status:409});
  const missing=authorityFixture(t).authority;missing.bootstrap(liveSnapshot());
  assert.throws(()=>resolveCallFront(missing,{instructions:'Fixture.'}),{code:'MODEL_SETTINGS_CALL_ROLE_UNAVAILABLE',status:409});
});

test('Live connection probe uses a verified local TLS WebSocket and session.started only',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'gpt-live-probe-tls-')),key=join(directory,'server.key'),cert=join(directory,'server.crt');
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-addext','basicConstraints=critical,CA:TRUE'],{stdio:'ignore'});
  const server=createHttpsServer({key:readFileSync(key),cert:readFileSync(cert)}),websockets=new WebSocketServer({server,path:'/v1/live/sessions'});
  const requests:Record<string,any>[]=[],unauthorized:string[]=[];let liveReported='gpt-live-1';
  websockets.on('connection',(socket,request)=>{
    unauthorized.push(String(request.headers.authorization??''));
    socket.on('message',raw=>{const event=JSON.parse(String(raw)) as Record<string,any>;requests.push(event);
      if(event.type==='session.start')socket.send(JSON.stringify({type:'session.started',event_id:'fixture-started',client_event_id:event.event_id,
        session:{id:'fixture-session',model:liveReported}}));});
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const address=server.address();assert.ok(address&&typeof address==='object');
  t.after(async()=>{for(const client of websockets.clients)client.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const probeUrl=`https://127.0.0.1:${address.port}/v1`;
  const program=`
    import {probeModelConnection} from ${JSON.stringify(new URL('../src/model-settings-probe.ts',import.meta.url).href)};
    globalThis.fetch=()=>{throw new Error('unexpected fetch in Live probe')};
    const result=await probeModelConnection({provider:{id:'fixture-live',display_name:'fixture',wire_protocol:'openai_live',base_url:process.argv[1],credential_ref:'fixture'},
      model_id:'gpt-live-1',parameters:{voice:'cedar'},key:'fixture-probe-key',allow_private_hosts:['127.0.0.1'],trace_id:'fixture-probe'});
    process.stdout.write(JSON.stringify(result));
  `;
  const child=await runNode(program,[probeUrl],{NODE_EXTRA_CA_CERTS:cert});
  assert.equal(child.code,0,child.stderr);const result=JSON.parse(child.stdout);
  assert.equal(result.status,'passed');assert.equal(result.actual_model,'gpt-live-1');assert.equal(result.usage,null);
  assert.equal(result.max_output_tokens,0);assert.equal(result.fallback_activated,false);
  assert.deepEqual(unauthorized,['Bearer fixture-probe-key']);
  assert.deepEqual(requests.map(event=>event.type),['session.start','session.input_audio.append','session.close']);
  assert.equal(requests[0]!.session.model,'gpt-live-1');assert.equal(requests[0]!.session.audio.output.voice,'cedar');

  const qwenHttps=createHttpsServer({key:readFileSync(key),cert:readFileSync(cert)}),qwen=new WebSocketServer({server:qwenHttps,path:'/realtime'});
  let reported='qwen-audio-3.1-realtime-plus',reportedVoice:string|undefined;const qwenRequests:Record<string,any>[]=[];
  qwen.on('connection',socket=>{
    socket.send(JSON.stringify({type:'session.created',session:{model:reported}}));
    socket.on('message',raw=>{const event=JSON.parse(String(raw));qwenRequests.push(event);
      if(event.type==='session.update'){
        if('model' in event.session.input_audio_transcription)socket.send(JSON.stringify({type:'error',error:{message:'unsupported ASR field'}}));
        else socket.send(JSON.stringify({type:'session.updated',session:{...event.session,...(reportedVoice?{voice:reportedVoice}:{})}}));
      }});
  });
  await new Promise<void>((resolve,reject)=>{qwenHttps.once('error',reject);qwenHttps.listen(0,'127.0.0.1',resolve);});
  const qwenAddress=qwenHttps.address();assert.ok(qwenAddress&&typeof qwenAddress==='object');
  t.after(async()=>{for(const client of qwen.clients)client.terminate();await new Promise<void>(resolve=>qwenHttps.close(()=>resolve()));});
  const qwenProgram=`
    import {probeModelConnection} from ${JSON.stringify(new URL('../src/model-settings-probe.ts',import.meta.url).href)};
    const result=await probeModelConnection({provider:{id:'fixture-qwen',display_name:'fixture',wire_protocol:'dashscope_realtime',
      base_url:process.argv[1],credential_ref:'fixture',region:'cn-beijing'},model_id:'qwen-audio-3.1-realtime-plus',
      parameters:{voice:'longanqian_v3.1'},dialect:'flat-smart-turn-internal-asr',
      key:'fixture-probe-key',allow_private_hosts:['127.0.0.1'],trace_id:'fixture-qwen-probe'});
    process.stdout.write(JSON.stringify(result));
  `;
  const qwenUrl=`wss://127.0.0.1:${qwenAddress.port}/realtime`;
  const qwenChild=await runNode(qwenProgram,[qwenUrl],{NODE_EXTRA_CA_CERTS:cert});
  assert.equal(qwenChild.code,0,qwenChild.stderr);const qwenResult=JSON.parse(qwenChild.stdout);
  assert.equal(qwenResult.status,'passed');assert.equal(qwenResult.actual_model,'qwen-audio-3.1-realtime-plus');
  assert.equal(qwenResult.model_verification,'exact');assert.equal(qwenResult.usage,null);
  assert.equal(qwenRequests.filter(event=>event.type==='session.update').length,1);
  assert.deepEqual(qwenRequests[0]!.session.input_audio_transcription,{language:'zh'});
  assert.equal(qwenRequests.some(event=>event.type==='input_audio_buffer.append'),false);
  reported='fixture-probe-key';
  const badChild=await runNode(qwenProgram,[qwenUrl],{NODE_EXTRA_CA_CERTS:cert});
  assert.equal(badChild.code,0,badChild.stderr);const bad=JSON.parse(badChild.stdout);
  assert.equal(bad.status,'failed');assert.equal(bad.model_verification,'uncertain');assert.equal(bad.actual_model,null);
  assert.doesNotMatch(badChild.stdout,/fixture-probe-key/);
  reported='qwen-audio-3.1-realtime-plus';reportedVoice='different-voice';
  const wrongVoice=await runNode(qwenProgram,[qwenUrl],{NODE_EXTRA_CA_CERTS:cert});
  assert.equal(wrongVoice.code,0,wrongVoice.stderr);assert.equal(JSON.parse(wrongVoice.stdout).status,'failed');
  liveReported='fixture-probe-key';
  const wrongLive=await runNode(program,[probeUrl],{NODE_EXTRA_CA_CERTS:cert});
  assert.equal(wrongLive.code,0,wrongLive.stderr);const wrong=JSON.parse(wrongLive.stdout);
  assert.equal(wrong.status,'failed');assert.equal(wrong.model_verification,'uncertain');assert.equal(wrong.actual_model,null);
  assert.doesNotMatch(wrongLive.stdout,/fixture-probe-key/);
});
