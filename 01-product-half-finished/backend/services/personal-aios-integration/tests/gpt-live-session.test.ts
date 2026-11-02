import test from 'node:test';
import dns from 'node:dns/promises';
import assert from 'node:assert/strict';
import {createServer as createHttpsServer} from 'node:https';
import {createServer as createHttpServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer as createNetServer} from 'node:net';
import {createRequire} from 'node:module';
import {getCACertificates,setDefaultCACertificates} from 'node:tls';
import type {AddressInfo} from 'node:net';
import type {IncomingMessage} from 'node:http';
import type {VoiceDecision,VoiceGrant} from '../src/voice/contracts.ts';
import {createGptLiveSession} from '../src/voice/gpt-live-session.mjs';
import {createQwenVoiceResources} from '../src/voice/qwen-resources.mjs';

type TestSocket={send(data:string):void;terminate():void;on(event:'message',listener:(raw:unknown)=>void):TestSocket};
type TestWebSocketServer={address():AddressInfo|string|null;clients:Set<TestSocket>;
  on(event:'connection',listener:(socket:TestSocket,request:IncomingMessage)=>void):TestWebSocketServer;
  once(event:'listening',listener:()=>void):TestWebSocketServer;once(event:'error',listener:(error:Error)=>void):TestWebSocketServer;
  close(callback:(error?:Error)=>void):void};
const {WebSocket,WebSocketServer}=createRequire(import.meta.url)('ws') as {
  WebSocket:new(url:string,options?:Record<string,unknown>)=>TestSocket;
  WebSocketServer:new(options:object)=>TestWebSocketServer;
};
const fixtureGrant:VoiceGrant={window_ref:'fixture-window',turn_id:'fixture-turn',purpose_evidence_ref:'fixture-purpose'};
const fixtureDecision:VoiceDecision={state:'unknown',semantic_status:'unknown',candidate_ref:'fixture-candidate',window_ref:'fixture-window',turn_id:'fixture-turn',
  identity:{connectionId:'fixture-connection',connectionEpoch:1},source_digest:'fixture-source',transcript_sha256:'fixture-transcript',request_evidence_ref:'fixture-request'};

const wait=(ms=5)=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate:()=>boolean,description:string,timeoutMs=3000){
  const untilAt=Date.now()+timeoutMs;
  while(Date.now()<untilAt){if(predicate())return;await wait();}
  assert.fail(`timed out waiting for ${description}`);
}
async function listen(server:TestWebSocketServer){
  if(!server.address())await new Promise<void>((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
  const address=server.address();assert.ok(address&&typeof address==='object');return address.port;
}
async function close(server:TestWebSocketServer){
  for(const client of server.clients)client.terminate();
  await new Promise<void>(resolve=>server.close(()=>resolve()));
}
async function liveServer(t:test.TestContext,handler:(socket:TestSocket,event:Record<string,any>)=>void){
  const requests:Record<string,any>[]=[],server=new WebSocketServer({host:'127.0.0.1',port:0,path:'/v1/live/sessions'});
  server.on('connection',socket=>socket.on('message',raw=>{
    const event=JSON.parse(String(raw)) as Record<string,any>;requests.push(event);handler(socket,event);
  }));
  const port=await listen(server);t.after(async()=>close(server));
  return {server,requests,port};
}
function acknowledge(socket:TestSocket,event:Record<string,any>,type:string){
  socket.send(JSON.stringify({type,event_id:`server:${type}`,client_event_id:event.event_id,start_ms:0,end_ms:0}));
}
function tlsFixture(){
  const directory=mkdtempSync(join(tmpdir(),'gpt-live-tls-')),key=join(directory,'server.key'),cert=join(directory,'server.crt');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-addext','basicConstraints=critical,CA:TRUE'],{stdio:'ignore'});
  return {directory,key,cert};
}
async function unusedPort(){
  const server=createNetServer();await new Promise<void>((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));
  const address=server.address();assert.ok(address&&typeof address==='object');const port=address.port;
  await new Promise<void>(resolve=>server.close(()=>resolve()));return port;
}

test('Live uses session.start, streams PCM in both directions, separates thinking from commentary, and binds one client delegation once',async t=>{
  let socket!:TestSocket;const {requests,port}=await liveServer(t,(peer,event)=>{
    socket=peer;
    if(event.type==='session.start')acknowledge(peer,event,'session.started');
    if(event.type==='session.thinking.append')acknowledge(peer,event,'session.thinking.appended');
    if(event.type==='session.commentary.append'){
      acknowledge(peer,event,'session.commentary.appended');
      peer.send(JSON.stringify({type:'session.output_transcript.delta',event_id:'server-spoken-transcript',delta:'The spoken result.'}));
      peer.send(JSON.stringify({type:'session.output_audio.delta',event_id:'server-spoken-audio',delta:Buffer.from([3,0,4,0]).toString('base64')}));
    }
  });
  const observed:Record<string,any>[]=[],output=Promise.withResolvers<Record<string,any>>(),spokenOutput=Promise.withResolvers<Record<string,any>>(),delegated=Promise.withResolvers<void>();
  const session=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-live-key',
    delegationEnabled:true,instructions:'Synthetic owner call fixture.',timeoutMs:3000,onEvent:event=>{
      observed.push(event);if(event.type==='response.audio.delta'){output.resolve(event);if((event.__voiceContext as Record<string,unknown>|undefined)?.output_id)spokenOutput.resolve(event);}
      if(event.type==='voice.delegation')delegated.resolve();
    }});
  t.after(()=>session.close());

  await session.connect();
  const start=requests.find(event=>event.type==='session.start');assert.ok(start);
  assert.equal(start.session.model,'gpt-live-1');assert.equal(start.session.audio.output.voice,'cedar');
  assert.equal(start.session.audio.format.rate,24000);assert.equal(start.session.store,false);
  assert.deepEqual(start.session.delegation,{type:'client'});
  assert.equal(session.ready(),true);

  const input=Buffer.alloc(4);input.writeInt16LE(0,0);input.writeInt16LE(1000,2);
  session.appendAudio(input.toString('base64'),{source_turn:17});
  await until(()=>requests.filter(event=>event.type==='session.input_audio.append').length===2,'input audio frame');
  const audio=requests.filter(event=>event.type==='session.input_audio.append');assert.equal(audio.length,2,'one startup silence frame precedes the single admitted input frame');
  assert.equal(Buffer.from(audio[0]!.audio,'base64').length,24000);assert.equal(Buffer.from(audio[0]!.audio,'base64').some(Boolean),false);
  assert.equal(Buffer.from(audio[1]!.audio,'base64').length,6,'16 kHz call PCM is resampled to the negotiated 24 kHz Live format');
  socket.send(JSON.stringify({type:'session.output_audio.delta',delta:Buffer.from([1,0,2,0]).toString('base64')}));
  assert.equal((await output.promise).delta,Buffer.from([1,0,2,0]).toString('base64'));

  const delegation={type:'session.delegation.created',event_id:'delegation-event',offset_ms:10,client_event_id:audio[1]!.event_id,
    delegation:{id:'fixture-delegation',target:'client',type:'delegation'}};
  socket.send(JSON.stringify(delegation));await delegated.promise;
  assert.ok(audio[1]!.event_id);assert.equal(observed.find(event=>event.type==='voice.delegation')!.source_turn,17);
  socket.send(JSON.stringify(delegation));await wait();
  assert.equal(observed.filter(event=>event.type==='voice.delegation').length,1,'a replayed delegation ID is ignored');
  session.bindDelegation('fixture-delegation',17);
  await session.context('Private lookup is pending.',{source_turn:17});
  const thinking=requests.filter(event=>event.type==='session.thinking.append');
  assert.equal(thinking.length,1);assert.equal(thinking[0]!.delegation_id,'fixture-delegation');
  assert.equal(thinking[0]!.content,'Private lookup is pending.');

  let spokenSettled=false;
  const spoken=session.respond('The confirmed result is ready.',()=>true,{source_turn:17}).then(value=>{spokenSettled=true;return value;});
  await until(()=>requests.some(event=>event.type==='session.commentary.append'),'commentary command');
  const commentary=requests.filter(event=>event.type==='session.commentary.append');
  assert.equal(commentary.length,1);assert.equal(commentary[0]!.delegation_id,'fixture-delegation');
  assert.equal(commentary[0]!.content,'The confirmed result is ready.');
  const outputEvent=await spokenOutput.promise,outputId=(outputEvent.__voiceContext as Record<string,unknown>).output_id as string;
  assert.ok(outputId,'each spoken action has a local output identity');
  const tagged=observed.filter(event=>event.type==='response.audio_transcript.delta'||event.type==='response.audio.delta')
    .filter(event=>(event.__voiceContext as Record<string,unknown>|undefined)?.output_id);
  assert.equal(tagged.length,2);assert.deepEqual(tagged.map(event=>(event.__voiceContext as Record<string,unknown>).output_id),[outputId,outputId],
    'progress context cannot replace the active spoken output context');
  await assert.rejects(session.respond('A concurrent spoken result must wait.',()=>true,{source_turn:17}),/GPT_LIVE_OUTPUT_BUSY/);
  await wait();assert.equal(spokenSettled,false,'the Live acknowledgement does not claim the voice was heard');
  session.outputDrained(17,true,'stale-output-id');await wait();
  assert.equal(spokenSettled,false,'a stale same-turn drain cannot settle this output');
  session.outputDrained(17,true,outputId);
  assert.deepEqual(await spoken,{completed:true,completion_origin:'local_playout_drain'});
  assert.equal(requests.filter(event=>event.type==='session.commentary.append').length,1,'a single reply is not replayed');
});

test('Live error events reject setup and close cancels pending commands and playout waiters',async t=>{
  let mode:'reject-start'|'close-after-start'='reject-start';
  const errors:unknown[]=[],{requests,port}=await liveServer(t,(socket,event)=>{
    if(event.type==='session.start'&&mode==='reject-start')socket.send(JSON.stringify({type:'error',event_id:'server-error',client_event_id:event.event_id,
      error:{type:'authentication_error',code:'invalid_api_key',message:'synthetic fixture rejection'}}));
    else if(event.type==='session.start')acknowledge(socket,event,'session.started');
    else if(event.type==='session.commentary.append')acknowledge(socket,event,'session.commentary.appended');
  });
  const failed=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',timeoutMs:1000,onError:error=>errors.push(error)});
  await assert.rejects(failed.connect());assert.equal(errors.length,0,'the connect promise exclusively owns setup failures');
  assert.equal(requests.filter(event=>event.type==='session.start').length,1,'an error does not trigger a duplicate session start');
  assert.equal(failed.ready(),false);failed.close();

  mode='close-after-start';
  const active=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',timeoutMs:1000});
  await active.connect();
  const command=active.context('This acknowledgement will be cancelled.');
  const playback=active.respond('This fixture waits for local playback.',()=>true,{source_turn:4});
  await until(()=>requests.filter(event=>event.type==='session.thinking.append').length===1&&requests.filter(event=>event.type==='session.commentary.append').length===1,'pending context and playback');
  active.close();
  await assert.rejects(command,/GPT_LIVE_CLOSED/);
  assert.deepEqual(await playback,{cancelled:true});
  assert.equal(active.ready(),false);
  assert.throws(()=>active.appendAudio(Buffer.alloc(2).toString('base64')),/GPT_LIVE_NOT_READY/);
});

test('Live application refusals preserve status and code without leaking credentials or falling back to Qwen',async t=>{
  const apiKey='fixture-live-secret',refusals=[
    {status:403,statusText:'Forbidden',type:'access_error',code:'account_tier_not_supported',message:`tier unavailable for ${apiKey}`},
    {status:502,statusText:'Bad Gateway',type:'server_error',code:'upstream_unavailable',message:'Synthetic OpenAI application failure.'},
  ];
  let activeRefusal=refusals[0]!;
  const refusal=createHttpServer();refusal.on('upgrade',(_request,socket)=>{
    const body=JSON.stringify({error:{type:activeRefusal.type,code:activeRefusal.code,message:activeRefusal.message}});
    socket.end(`HTTP/1.1 ${activeRefusal.status} ${activeRefusal.statusText}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  });
  await new Promise<void>((resolve,reject)=>{refusal.once('error',reject);refusal.listen(0,'127.0.0.1',resolve);});
  t.after(async()=>{await new Promise<void>(resolve=>refusal.close(()=>resolve()));});
  const refusalAddress=refusal.address();assert.ok(refusalAddress&&typeof refusalAddress==='object');
  const qwenTls=tlsFixture();t.after(()=>rmSync(qwenTls.directory,{recursive:true,force:true}));
  const qwenHttps=createHttpsServer({key:readFileSync(qwenTls.key),cert:readFileSync(qwenTls.cert)});
  const qwenServer=new WebSocketServer({server:qwenHttps,path:'/qwen/realtime'});let qwenConnections=0;
  qwenServer.on('connection',(socket)=>{qwenConnections++;socket.send(JSON.stringify({type:'session.created'}));socket.on('message',raw=>{
    const event=JSON.parse(String(raw)) as Record<string,unknown>;if(event.type==='session.update')socket.send(JSON.stringify({type:'session.updated',session:event.session}));
  });});
  await new Promise<void>((resolve,reject)=>{qwenHttps.once('error',reject);qwenHttps.listen(0,'127.0.0.1',resolve);});
  const qwenAddress=qwenHttps.address();assert.ok(qwenAddress&&typeof qwenAddress==='object');
  t.after(async()=>{for(const client of qwenServer.clients)client.terminate();await new Promise<void>(resolve=>qwenHttps.close(()=>resolve()));});
  class VerifiedQwenWebSocket extends WebSocket {constructor(url:string,options:Record<string,unknown>){super(url,{...options,ca:readFileSync(qwenTls.cert)});}}
  const events:Record<string,unknown>[]=[],errors:unknown[]=[];
  const resources=createQwenVoiceResources({configuration:{usable:true,provider:'dashscope',model:'qwen3.8-omni-flash-realtime',region:'cn-beijing',
    endpoint:`wss://127.0.0.1:${qwenAddress.port}/qwen/realtime`,voice:'Tina',instructions:'Synthetic refusal fixture.',apiKey:'fixture-qwen-key',WebSocket:VerifiedQwenWebSocket},
    callModel:()=>({provider:'openai-live',model:'gpt-live-1',voice:'cedar',baseURL:`http://127.0.0.1:${refusalAddress.port}/v1`,apiKey}),
    authorizeWindow:async()=>fixtureGrant,authorizeFinal:async()=>fixtureDecision,onError:error=>errors.push(error)}) as unknown as {createFront(callbacks:Record<string,unknown>):any};
  for(const refusalCase of refusals){
    activeRefusal=refusalCase;
    const front=resources.createFront({instructions:'Synthetic refusal fixture.',onEvent:(event:Record<string,unknown>)=>events.push(event),onError:(error:unknown)=>errors.push(error)});
    t.after(()=>front.close());
    await assert.rejects(front.connect(),(error:Error&{code?:string;status?:number})=>{
      assert.equal(error.message,refusalCase.message.replaceAll(apiKey,'[redacted]'));assert.equal(error.code,refusalCase.code);assert.equal(error.status,refusalCase.status);
      assert.doesNotMatch(error.message,/fixture-live-secret/);return true;
    });
  }
  assert.equal(qwenConnections,0,'authorization and tier refusals do not select the Qwen transport');
  assert.equal(events.some(event=>event.type==='voice.provider_fallback'),false);
  assert.deepEqual(errors,[],'application refusals are surfaced by connect rather than replaced by a fallback error');
});

test('Qwen is selected only for a Live transport failure before any microphone input, with no replay',async t=>{
  const tls=tlsFixture();t.after(()=>rmSync(tls.directory,{recursive:true,force:true}));
  const https=createHttpsServer({key:readFileSync(tls.key),cert:readFileSync(tls.cert)}),qwenServer=new WebSocketServer({server:https,path:'/qwen/realtime'});
  const qwenEvents:Record<string,any>[]=[],fallback=Promise.withResolvers<void>();let qwenPort=0;
  qwenServer.on('connection',(socket,request)=>{
    assert.equal(request.headers.authorization,'Bearer fixture-qwen-key');
    socket.send(JSON.stringify({type:'session.created'}));
    socket.on('message',raw=>{const event=JSON.parse(String(raw)) as Record<string,any>;qwenEvents.push(event);
      if(event.type==='session.update')socket.send(JSON.stringify({type:'session.updated',session:event.session}));});
  });
  await new Promise<void>((resolve,reject)=>{https.once('error',reject);https.listen(0,'127.0.0.1',resolve);});
  const address=https.address();assert.ok(address&&typeof address==='object');qwenPort=address.port;
  const ca=readFileSync(tls.cert);
  class VerifiedQwenWebSocket extends WebSocket {constructor(url:string,options:Record<string,unknown>){super(url,{...options,ca});}}
  t.after(async()=>{for(const client of qwenServer.clients)client.terminate();await new Promise<void>(resolve=>https.close(()=>resolve()));});
  const livePort=await unusedPort(),events:Record<string,any>[]=[],errors:unknown[]=[];
  const resources=createQwenVoiceResources({configuration:{usable:true,provider:'dashscope',model:'qwen3.8-omni-flash-realtime',region:'cn-beijing',
    endpoint:`wss://127.0.0.1:${qwenPort}/qwen/realtime`,voice:'Tina',apiKey:'fixture-qwen-key',instructions:'Synthetic fallback fixture.',WebSocket:VerifiedQwenWebSocket},
    callModel:()=>({provider:'openai-live',model:'gpt-live-1',voice:'cedar',baseURL:`http://127.0.0.1:${livePort}/v1`,apiKey:'fixture-live-key'}),
    authorizeWindow:async()=>fixtureGrant,authorizeFinal:async()=>fixtureDecision,onError:error=>errors.push(error)}) as unknown as {createFront(callbacks:Record<string,unknown>):any};
  const front=resources.createFront({instructions:'Owner call fixture.',onEvent:(event:Record<string,any>)=>{events.push(event);if(event.type==='voice.provider_fallback')fallback.resolve();},onError:(error:unknown)=>errors.push(error)});
  t.after(()=>front.close());
  await front.connect();await fallback.promise;
  assert.equal(front.continuous,undefined);assert.equal(front.vision,true);assert.equal(front.ready(),true);
  await until(()=>qwenEvents.some(event=>event.type==='session.update'),'Qwen session start');
  assert.equal(events.filter(event=>event.type==='voice.provider_fallback').length,1);
  assert.deepEqual(events.find(event=>event.type==='voice.provider_fallback'),{type:'voice.provider_fallback',provider:'dashscope',reason:'unreachable'});
  assert.equal(qwenEvents.filter(event=>event.type==='session.update').length,1);
  assert.equal(qwenEvents.some(event=>event.type==='input_audio_buffer.append'),false,'no microphone audio exists to replay during fallback');
  assert.deepEqual(errors,[]);
});

test('HTTPS proxy CONNECT 502 is classified as unreachable and selects Qwen before microphone input',async t=>{
  const tls=tlsFixture();t.after(()=>rmSync(tls.directory,{recursive:true,force:true}));
  const previousCAs=getCACertificates('default');
  setDefaultCACertificates([...previousCAs,readFileSync(tls.cert,'utf8')]);
  const proxy=createHttpsServer({key:readFileSync(tls.key),cert:readFileSync(tls.cert)}),targets:string[]=[];let proxyStatus=502;
  proxy.on('connect',(request,socket)=>{targets.push(request.url??'');socket.end(`HTTP/1.1 ${proxyStatus} Proxy Failure\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);});
  await new Promise<void>((resolve,reject)=>{proxy.once('error',reject);proxy.listen(0,'127.0.0.1',resolve);});
  const proxyAddress=proxy.address();assert.ok(proxyAddress&&typeof proxyAddress==='object');
  const qwenHttps=createHttpsServer({key:readFileSync(tls.key),cert:readFileSync(tls.cert)}),qwenServer=new WebSocketServer({server:qwenHttps,path:'/qwen/realtime'});
  const qwenEvents:Record<string,any>[]=[],events:Record<string,any>[]=[],errors:unknown[]=[],fallback=Promise.withResolvers<void>();let qwenConnections=0;
  qwenServer.on('connection',(socket,request)=>{
    qwenConnections++;assert.equal(request.headers.authorization,'Bearer fixture-qwen-key');
    socket.send(JSON.stringify({type:'session.created'}));socket.on('message',raw=>{const event=JSON.parse(String(raw)) as Record<string,any>;qwenEvents.push(event);
      if(event.type==='session.update')socket.send(JSON.stringify({type:'session.updated',session:event.session}));});
  });
  await new Promise<void>((resolve,reject)=>{qwenHttps.once('error',reject);qwenHttps.listen(0,'127.0.0.1',resolve);});
  const qwenAddress=qwenHttps.address();assert.ok(qwenAddress&&typeof qwenAddress==='object');
  const ca=readFileSync(tls.cert);
  class VerifiedQwenWebSocket extends WebSocket {constructor(url:string,options:Record<string,unknown>){super(url,{...options,ca});}}
  let front:any;
  t.after(async()=>{
    front?.close();for(const client of qwenServer.clients)client.terminate();
    await Promise.all([new Promise<void>(resolve=>qwenHttps.close(()=>resolve())),new Promise<void>(resolve=>proxy.close(()=>resolve()))]);
    setDefaultCACertificates(previousCAs);
  });
  const resources=createQwenVoiceResources({configuration:{usable:true,provider:'dashscope',model:'qwen3.8-omni-flash-realtime',region:'cn-beijing',
    endpoint:`wss://127.0.0.1:${qwenAddress.port}/qwen/realtime`,voice:'Tina',instructions:'Synthetic CONNECT fallback fixture.',apiKey:'fixture-qwen-key',WebSocket:VerifiedQwenWebSocket},
    callModel:()=>({provider:'openai-live',model:'gpt-live-1',voice:'cedar',baseURL:'https://api.openai.com/v1',apiKey:'fixture-live-key',
      egress_proxy:`https://127.0.0.1:${proxyAddress.port}`}),authorizeWindow:async()=>fixtureGrant,authorizeFinal:async()=>fixtureDecision,
    onError:(error:unknown)=>errors.push(error)}) as unknown as {createFront(callbacks:Record<string,unknown>):any};
  front=resources.createFront({instructions:'Synthetic CONNECT refusal fixture.',onEvent:(event:Record<string,any>)=>{
    events.push(event);if(event.type==='voice.provider_fallback')fallback.resolve();
  },onError:(error:unknown)=>errors.push(error)});
  await front.connect();await fallback.promise;
  assert.equal(front.continuous,undefined);assert.equal(front.vision,true);assert.equal(front.ready(),true);
  await until(()=>qwenEvents.some(event=>event.type==='session.update'),'Qwen session start');
  assert.deepEqual(targets,['api.openai.com:443'],'the failure came from the HTTPS CONNECT proxy, not an OpenAI application response');
  assert.equal(events.filter(event=>event.type==='voice.provider_fallback').length,1);
  assert.deepEqual(events.find(event=>event.type==='voice.provider_fallback'),{type:'voice.provider_fallback',provider:'dashscope',reason:'unreachable'});
  assert.equal(qwenConnections,1);assert.equal(qwenEvents.filter(event=>event.type==='session.update').length,1);
  assert.equal(qwenEvents.some(event=>event.type==='input_audio_buffer.append'),false,'no microphone audio exists to replay during fallback');
  assert.deepEqual(errors,[]);
  proxyStatus=503;const rejected=resources.createFront({instructions:'Synthetic proxy refusal fixture.',onEvent:(event:Record<string,unknown>)=>events.push(event)});t.after(()=>rejected.close());
  await assert.rejects(rejected.connect(),(error:Error&{status?:number})=>error.status===503);assert.equal(qwenConnections,1,'CONNECT503 does not broaden the502 fallback policy');
});

 test('Live start ACK timeout has a protocol code distinct from transport timeout',async t=>{
  const {port}=await liveServer(t,()=>{});
  const session=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',timeoutMs:30});
  t.after(()=>session.close());
  await assert.rejects(session.connect(),{message:'GPT_LIVE_ACK_TIMEOUT',code:'GPT_LIVE_ACK_TIMEOUT'});
});

test('Live idle transport sends protocol pings and clears keepalive on close',async t=>{
  const {server,port}=await liveServer(t,(peer,event)=>{if(event.type==='session.start')acknowledge(peer,event,'session.started');});
  let pings=0;server.on('connection',peer=>(peer as any).on('ping',()=>pings++));
  t.mock.timers.enable({apis:['setInterval']});
  const active=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key'});
  t.after(()=>active.close());await active.connect();
  t.mock.timers.tick(30000);await wait(10);assert.equal(pings,1);
  active.close();t.mock.timers.tick(90000);await wait(10);assert.equal(pings,1);
});

test('Live spoken output timeout follows output activity instead of total duration',async t=>{
 let peer!:TestSocket;const {port}=await liveServer(t,(socket,event)=>{peer=socket;if(event.type==='session.start')acknowledge(socket,event,'session.started');if(event.type==='session.commentary.append')acknowledge(socket,event,'session.commentary.appended');});
 const events:Record<string,any>[]=[],session=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',timeoutMs:100000,onEvent:event=>events.push(event)});
 t.after(()=>session.close());await session.connect();t.mock.timers.enable({apis:['setTimeout']});
 const result=session.respond('A long spoken result.',()=>true,{source_turn:1});void result.catch(()=>{});await new Promise<void>(resolve=>setImmediate(resolve));
 peer.send(JSON.stringify({type:'session.output_audio.delta',delta:'AQACAA=='}));
 while(!events.some(event=>event.__voiceContext?.output_id))await new Promise<void>(resolve=>setImmediate(resolve));
 t.mock.timers.tick(20000);peer.send(JSON.stringify({type:'session.output_audio.delta',delta:'AQACAA=='}));
 while(events.filter(event=>event.type==='response.audio.delta').length<2)await new Promise<void>(resolve=>setImmediate(resolve));
 t.mock.timers.tick(20000);await new Promise<void>(resolve=>setImmediate(resolve));
 const event=events.find(event=>event.__voiceContext?.output_id);assert.ok(event);
 session.outputDrained(1,true,event.__voiceContext.output_id);assert.deepEqual(await result,{completed:true,completion_origin:'local_playout_drain'});
});

test('runtime Live destination refuses private addresses before any credential reaches a socket',async t=>{
 const {port,requests}=await liveServer(t,(peer,event)=>{if(event.type==='session.start')acknowledge(peer,event,'session.started');});
 const baseURL=`http://127.0.0.1:${port}/v1`;
 let lookups=0;t.mock.method(dns,'lookup',async(host:string)=>{assert.equal(host,'public-looking.example');lookups++;return [{address:'127.0.0.1',family:4}];});
 const resources=createQwenVoiceResources({configuration:{usable:true,provider:'dashscope',model:'qwen3.8-omni-flash-realtime',region:'cn-beijing',endpoint:'wss://example.test/qwen',voice:'Tina',apiKey:'fixture-key',instructions:''},callModel:()=>({provider:'openai-live',model:'gpt-live-1',voice:'cedar',baseURL,apiKey:'fixture-key',
   destination:{id:'live',display_name:'Live',wire_protocol:'openai_live',base_url:'https://public-looking.example/v1',credential_ref:'fixture'}}),
 authorizeWindow:async()=>fixtureGrant,authorizeFinal:async()=>fixtureDecision,onError:()=>{}}) as any;
 const front=resources.createFront({instructions:'Fixture.',onEvent:()=>{}});t.after(()=>front.close());
 await assert.rejects(front.connect(),/MODEL_SETTINGS_URL_PRIVATE/);assert.equal(requests.length,0);assert.equal(lookups,1);
});

test('Live guest scope explicitly forbids delegation and limits the session to current public chat',async t=>{
 const errors:Error[]=[],events:Record<string,unknown>[]=[],{port,requests,server}=await liveServer(t,(peer,event)=>{if(event.type==='session.start')acknowledge(peer,event,'session.started');});
 const session=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',instructions:'Guest scope.',onError:error=>errors.push(error as Error),onEvent:event=>events.push(event)});
 t.after(()=>session.close());await session.connect();const start=requests.find(event=>event.type==='session.start');
 assert.equal(start!.session.delegation,undefined);assert.doesNotMatch(start!.session.instructions,/委派给 client/);
 assert.match(start!.session.instructions,/不得发起任何委派/);assert.match(start!.session.instructions,/仅回答当前公共聊天/);
 [...server.clients][0]!.send(JSON.stringify({type:'session.delegation.created',delegation:{id:'forbidden-guest-work',target:'client'}}));
 await until(()=>errors.length===1,'guest delegation rejection');assert.equal(errors[0]!.message,'GPT_LIVE_DELEGATION_OWNER_INVALID');assert.equal(events.some(event=>event.type==='voice.delegation'),false);
});

test('reading front vision never resolves Live credentials; creation resolves exactly once',()=>{
 let resolutions=0;const resources=createQwenVoiceResources({configuration:{usable:true,provider:'dashscope',model:'qwen3.8-omni-flash-realtime',region:'cn-beijing',endpoint:'wss://example.test/qwen',voice:'Tina',apiKey:'fixture-key',instructions:'Fixture.'},
 callModel:()=>{resolutions++;throw Error('FIXTURE_CREDENTIAL_UNAVAILABLE');},authorizeWindow:async()=>fixtureGrant,authorizeFinal:async()=>fixtureDecision,onError:()=>{}}) as any;
 assert.equal(resources.frontVision,true);assert.equal(resolutions,0);
 const events:Record<string,any>[]=[],front=resources.createFront({instructions:'Fixture.',onEvent:(event:Record<string,any>)=>events.push(event)});front.close();assert.equal(resolutions,1);assert.equal(events[0]?.reason,'configuration_unavailable');
 const thinking=resources.createFront({instructions:'Fixture.',onEvent:()=>{},conversation_mode:'thinking'});thinking.close();assert.equal(resolutions,1);
});

test('Live output groups normalized deltas until idle and clears the segmentation timer on close',async t=>{
 let peer!:TestSocket;const {port}=await liveServer(t,(socket,event)=>{peer=socket;if(event.type==='session.start')acknowledge(socket,event,'session.started');});
 const events:Record<string,any>[]=[],session=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',onEvent:event=>events.push(event)});
 t.after(()=>session.close());await session.connect();t.mock.timers.enable({apis:['setTimeout']});
 const send=async(type:string,expected:number)=>{peer.send(JSON.stringify({type,delta:'AQACAA=='}));while(events.filter(event=>event.type==='response.audio.delta'||event.type==='response.audio_transcript.delta').length<expected)await new Promise<void>(resolve=>setImmediate(resolve));};
 await send('session.output_audio.delta',1);t.mock.timers.tick(250);await send('session.output_transcript.delta',2);
 assert.equal(events.filter(event=>event.type==='response.created').length,1);t.mock.timers.tick(499);assert.equal(events.some(event=>event.type==='voice.output_idle'),false);
 t.mock.timers.tick(1);const idle=events.find(event=>event.type==='voice.output_idle')!;assert.equal(idle.response_id,events.find(event=>event.type==='response.created')!.response.id);
 await send('session.output_audio.delta',3);assert.equal(events.filter(event=>event.type==='response.created').length,2);session.close();t.mock.timers.tick(500);assert.equal(events.filter(event=>event.type==='voice.output_idle').length,1);
});

test('Live cancellation settles local playback without reconnecting or reidentifying late output',async t=>{
 let peer!:TestSocket;const {port,requests}=await liveServer(t,(socket,event)=>{peer=socket;if(event.type==='session.start')acknowledge(socket,event,'session.started');if(event.type==='session.commentary.append'){acknowledge(socket,event,'session.commentary.appended');socket.send(JSON.stringify({type:'session.output_audio.delta',delta:'AQACAA=='}));}});
 const events:Record<string,any>[]=[],session=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',onEvent:event=>events.push(event)});
 t.after(()=>session.close());await session.connect();const result=session.respond('A spoken reply.',()=>true,{source_turn:2});
 await until(()=>events.some(event=>event.type==='response.audio.delta'),'initial output');const first=events.find(event=>event.type==='response.audio.delta')!;
 await session.cancel!();assert.deepEqual(await result,{cancelled:true});assert.equal(session.ready(),true);
 peer.send(JSON.stringify({type:'session.output_audio.delta',delta:'AQACAA=='}));await until(()=>events.filter(event=>event.type==='response.audio.delta').length===2,'late output');
 assert.equal(events.filter(event=>event.type==='response.audio.delta')[1]!.response_id,first.response_id);assert.equal(requests.filter(event=>event.type==='session.start').length,1);
});

test('Live declares immutable scope and a replacement session starts with only its own instructions',async t=>{
 const {port,requests}=await liveServer(t,(peer,event)=>{if(event.type==='session.start')acknowledge(peer,event,'session.started');});
 const configuration={baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1' as const,voice:'cedar',apiKey:'fixture-key'};
 const owner=createGptLiveSession({...configuration,instructions:'Synthetic owner-only fixture context.'});t.after(()=>owner.close());
 assert.equal((owner as any).instructionsMutable,false);assert.equal(owner.setInstructions,undefined);await owner.connect();owner.close();
 const guest=createGptLiveSession({...configuration,instructions:'Synthetic guest scope.'});t.after(()=>guest.close());await guest.connect();
 const starts=requests.filter(event=>event.type==='session.start');assert.equal(starts.length,2);assert.match(starts[1]!.session.instructions,/^Synthetic guest scope\./);assert.doesNotMatch(starts[1]!.session.instructions,/owner-only/);
});

test('Live exact zero PCM at 10 Hz neither holds pending playout open nor creates segments after cancellation',async t=>{
 let peer!:TestSocket;const {port}=await liveServer(t,(socket,event)=>{peer=socket;
  if(event.type==='session.start')acknowledge(socket,event,'session.started');
  if(event.type==='session.commentary.append'){acknowledge(socket,event,'session.commentary.appended');socket.send(JSON.stringify({type:'session.output_audio.delta',delta:'AQACAA=='}));}
 });
 const events:Record<string,any>[]=[],markers=new Map<number,()=>void>();
 const session=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',onEvent:event=>{
  events.push(event);if(event.type==='session.usage.updated')markers.get((event.usage as {seconds:number}).seconds)?.();
 }});t.after(()=>session.close());await session.connect();t.mock.timers.enable({apis:['setTimeout']});
 let marker=0;const zero=async()=>{const id=++marker,done=Promise.withResolvers<void>();markers.set(id,done.resolve);
  peer.send(JSON.stringify({type:'session.output_audio.delta',delta:Buffer.alloc(4800).toString('base64')}));
  peer.send(JSON.stringify({type:'session.usage.updated',usage:{seconds:id}}));await done.promise;markers.delete(id);t.mock.timers.tick(100);
 };
 let settled=false;const result=session.respond('Synthetic spoken result.',()=>true,{source_turn:7}).then(value=>{settled=true;return value;});
 while(!events.some(event=>event.type==='response.audio.delta'))await new Promise<void>(resolve=>setImmediate(resolve));
 for(let i=0;i<10;i++)await zero();
 assert.equal(events.filter(event=>event.type==='voice.output_idle').length,1,'zero frames do not postpone the 500ms idle boundary');
 assert.equal(events.filter(event=>event.type==='response.audio.delta').length,1);assert.equal(settled,false,'only real local playback drain settles respond');
 const outputId=events.find(event=>event.type==='response.audio.delta')!.__voiceContext.output_id;session.outputDrained(7,true,outputId);
 assert.deepEqual(await result,{completed:true,completion_origin:'local_playout_drain'});
 const cancelled=session.respond('Synthetic interrupted result.',()=>true,{source_turn:8});
 while(events.filter(event=>event.type==='response.audio.delta').length<2)await new Promise<void>(resolve=>setImmediate(resolve));
 session.cancel!();assert.deepEqual(await cancelled,{cancelled:true});
 for(let i=0;i<10;i++)await zero();
 assert.equal(events.filter(event=>event.type==='voice.output_idle').length,2);assert.equal(events.filter(event=>event.type==='response.created').length,2);
 assert.equal(events.filter(event=>event.type==='response.audio.delta').length,2,'post-cancel digital silence is not a phantom reply');
});

test('Live zero-only output does not refresh the deadline while waiting for a real spoken response',async t=>{
 let peer!:TestSocket;const {port}=await liveServer(t,(socket,event)=>{peer=socket;if(event.type==='session.start')acknowledge(socket,event,'session.started');if(event.type==='session.commentary.append')acknowledge(socket,event,'session.commentary.appended');});
 const events:Record<string,any>[]=[],markers=new Map<number,()=>void>();
 const session=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',onEvent:event=>{
  events.push(event);if(event.type==='session.usage.updated')markers.get((event.usage as {seconds:number}).seconds)?.();
 }});t.after(()=>session.close());await session.connect();t.mock.timers.enable({apis:['setTimeout']});
 let failure:Error|undefined;void session.respond('Synthetic result with no actual output.').catch(error=>{failure=error;});
 for(let id=1;id<=310;id++){const done=Promise.withResolvers<void>();markers.set(id,done.resolve);
  peer.send(JSON.stringify({type:'session.output_audio.delta',delta:Buffer.alloc(4800).toString('base64')}));peer.send(JSON.stringify({type:'session.usage.updated',usage:{seconds:id}}));
  await done.promise;markers.delete(id);t.mock.timers.tick(100);
 }
 assert.equal(failure?.message,'GPT_LIVE_OUTPUT_TIMEOUT');assert.equal(events.some(event=>event.type==='response.created'||event.type==='response.audio.delta'||event.type==='voice.output_idle'),false);
});

test('Live initializes the input timeline with bounded digital silence before standalone greeting commentary',async t=>{
 let initialized=false;const {port,requests}=await liveServer(t,(peer,event)=>{
  if(event.type==='session.start')acknowledge(peer,event,'session.started');
  if(event.type==='session.input_audio.append')initialized=true;
  if(event.type==='session.commentary.append'&&initialized){acknowledge(peer,event,'session.commentary.appended');peer.send(JSON.stringify({type:'session.output_audio.delta',delta:'AQACAA=='}));}
 });
 const output=Promise.withResolvers<Record<string,any>>(),session=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',timeoutMs:50,onEvent:event=>{if(event.type==='response.audio.delta')output.resolve(event);}});
 t.after(()=>session.close());await session.connect();
 const greeting=session.greet!('Synthetic pickup.','Synthetic greeting before any microphone input.');void greeting.catch(()=>{});
 const event=await Promise.race([output.promise,greeting.then(()=>undefined)]);assert.ok(event);
 session.outputDrained(0,true,event.__voiceContext.output_id);assert.deepEqual(await greeting,{completed:true,completion_origin:'local_playout_drain'});
 assert.deepEqual(requests.slice(0,3).map(event=>event.type),['session.start','session.input_audio.append','session.commentary.append']);
 const frames=requests.filter(event=>event.type==='session.input_audio.append');assert.equal(frames.length,1);
 const initial=Buffer.from(frames[0]!.audio,'base64');assert.equal(initial.length,24000);assert.equal(initial.some(Boolean),false);
 assert.equal(frames[0]!.event_id,undefined,'startup silence is not attributed to an admitted owner turn');
});

test('Live serializes six-second owner PCM and the next turn below native burst and realtime limits',async t=>{
 const frames:{audio:Buffer;id:string;at:number}[]=[],errors:unknown[]=[],delegations:Record<string,unknown>[]=[];let peer!:TestSocket,origin:number|undefined,totalMs=0;
 const {port}=await liveServer(t,(socket,event)=>{peer=socket;if(event.type==='session.start')acknowledge(socket,event,'session.started');
  if(event.type==='session.thinking.append')acknowledge(socket,event,'session.thinking.appended');
  if(event.type==='session.input_audio.append'&&event.event_id){const audio=Buffer.from(event.audio,'base64'),at=Date.now();origin??=at;totalMs+=audio.length/48;frames.push({audio,id:event.event_id,at});
   if(audio.length>240000||totalMs>(at-origin)*1.2+100)socket.send(JSON.stringify({type:'error',client_event_id:event.event_id,error:{code:'input_audio_rate_limit_exceeded',message:'Synthetic native 1.2x realtime / five-second burst refusal.'}}));
  }
 });
 const session=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',delegationEnabled:true,onError:error=>errors.push(error),onEvent:event=>{if(event.type==='voice.delegation')delegations.push(event);}});
 t.after(()=>session.close());await session.connect();t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
 const first=Buffer.from(new Int16Array(96000).fill(1000).buffer),second=Buffer.from(new Int16Array(3200).fill(2000).buffer);
 session.appendAudio(first.toString('base64'),{source_turn:17});session.appendAudio(second.toString('base64'),{source_turn:18});
 let drained=false,uploadFailure:unknown;void session.audioSent().then(()=>{drained=true;},error=>{uploadFailure=error;});
 for(let i=0;i<100&&!drained&&!uploadFailure;i++){await new Promise<void>(resolve=>setImmediate(resolve));await new Promise<void>(resolve=>setImmediate(resolve));t.mock.timers.tick(100);}
 await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(uploadFailure,undefined);assert.equal(drained,true,'audioSent drains the entire serialized upload queue');
 await session.context('Synthetic wire-order barrier.');assert.deepEqual(errors,[]);assert.ok(frames.length>1,'six seconds are not sent as one native burst');
 assert.ok(frames.every(frame=>frame.audio.length<=4800));const pcm=Buffer.concat(frames.map(frame=>frame.audio));assert.equal(pcm.length,297600);
 for(let i=0;i<pcm.length;i+=2)assert.equal(pcm.readInt16LE(i),i<288000?1000:2000,'queued owner turns preserve PCM order');
 assert.equal(new Set(frames.map(frame=>frame.id)).size,frames.length);assert.ok(frames.at(-1)!.at-frames[0]!.at>=6000);
 peer.send(JSON.stringify({type:'session.delegation.created',delegation:{id:'paced-turn-18',target:'client'},client_event_id:frames.at(-1)!.id}));
 while(!delegations.length)await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(delegations[0]!.source_turn,18);
});

for(const mode of ['local-close','native-error'] as const)test(`Live paced upload rejects queued writes and sends no further PCM after ${mode}`,async t=>{
 const first=Promise.withResolvers<void>();let ownerFrames=0;
 const {port}=await liveServer(t,(socket,event)=>{if(event.type==='session.start')acknowledge(socket,event,'session.started');
  if(event.type==='session.input_audio.append'&&event.event_id){ownerFrames++;first.resolve();if(mode==='native-error')socket.send(JSON.stringify({type:'error',client_event_id:event.event_id,error:{code:'input_audio_rate_limit_exceeded',message:'Synthetic terminal upload refusal.'}}));}
 });
 const session=createGptLiveSession({baseURL:`http://127.0.0.1:${port}/v1`,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key'});t.after(()=>session.close());await session.connect();
 const input=Buffer.from(new Int16Array(96000).fill(1000).buffer).toString('base64');session.appendAudio(input,{source_turn:1});session.appendAudio(input,{source_turn:2});
 const upload=session.audioSent();void upload.catch(()=>{});await first.promise;if(mode==='local-close')session.close();
 await assert.rejects(upload,mode==='local-close'?/GPT_LIVE_CLOSED/:/Synthetic terminal upload refusal/);await wait(150);assert.equal(ownerFrames,1);
});
