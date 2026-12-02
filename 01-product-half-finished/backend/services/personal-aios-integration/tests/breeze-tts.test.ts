import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {BreezeTts,DashScopeTts,inspectWav,wavSamples,type TtsSelection} from '../src/tts.ts';
import {FakeSpeechSocket,fakeQwenConfiguration,fakeTtsConfiguration} from './speech-fixture.ts';

async function fakeServer(t:import('node:test').TestContext,
  reply:(req:IncomingMessage,res:ServerResponse)=>void|Promise<void>){
  const server=createServer((req,res)=>{void Promise.resolve(reply(req,res)).catch(error=>{
    res.statusCode=500;res.end(String(error));
  });});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())));
  return 'http://127.0.0.1:'+(server.address() as AddressInfo).port;
}
async function jsonBody(req:IncomingMessage){
  const chunks:Buffer[]=[];for await(const part of req)chunks.push(Buffer.from(part));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string,unknown>;
}
const pcm=Buffer.from([1,0,255,127,0,128,2,0]);

test('hosted Breeze API streams 24 kHz PCM, retains voice/model/instruction and synthesizes WAV',async t=>{
  let calls=0;
  const endpoint=await fakeServer(t,async(req,res)=>{
    calls++;
    assert.equal(req.method,'POST');
    assert.equal(req.url,'/v1/text-to-speech/voc_owner/stream?output_format=pcm');
    assert.equal(req.headers['xi-api-key'],'fixture8');
    const body=await jsonBody(req);
    assert.deepEqual(body,{text:'你好，依米。',model_id:'owner-selected-model',instructions:'自然亲切'});
    res.writeHead(200,{'Content-Type':'application/octet-stream'});
    res.write(pcm.subarray(0,3));
    setImmediate(()=>res.end(pcm.subarray(3)));
  });
  const tts=new BreezeTts({provider:'breeze',transport:'hosted',endpoint,apiKey:'fixture8',
    model:'owner-selected-model',voice:'voc_owner',instruction:'自然亲切',sample_rate:24000});
  try{
    const chunks=[];for await(const chunk of tts.stream('你好，依米。','host-stream'))chunks.push(chunk);
    assert.ok(chunks.length>0);
    assert.ok(chunks.every(chunk=>inspectWav(chunk.bytes).sample_rate===24000&&chunk.channels===1));
    assert.deepEqual(chunks.flatMap(chunk=>[...wavSamples(chunk.bytes)]),[1,32767,-32768,2]);
    const whole=await tts.synthesize('你好，依米。','host-complete');
    assert.equal(whole.sample_rate,24000);assert.equal(whole.mime,'audio/wav');
    assert.deepEqual([...wavSamples(whole.bytes)],[1,32767,-32768,2]);
    assert.equal(calls,2);
    assert.strictEqual(tts.forCall(),tts);
  }finally{tts.close();}
});

test('vLLM-Omni self-hosted Breeze takes the same selected model and speaker fields without a cloud key',async t=>{
  const endpoint=await fakeServer(t,async(req,res)=>{
    assert.equal(req.url,'/v1/audio/speech');
    assert.equal(req.headers['xi-api-key'],undefined);
    assert.equal(req.headers.authorization,undefined);
    assert.deepEqual(await jsonBody(req),{input:'Hello from home.',model:'owner-local-checkpoint',
      voice:'S4',stream:true,stream_format:'audio',response_format:'pcm',sample_rate:24000,
      instructions:'清晰、自然'});
    res.writeHead(200,{'Content-Type':'application/octet-stream'});res.end(pcm);
  });
  const tts=new BreezeTts({provider:'breeze',transport:'vllm_omni',endpoint,
    model:'owner-local-checkpoint',voice:'S4',sample_rate:24000,instruction:'清晰、自然'});
  try{const result=await tts.synthesize('Hello from home.','local');
    assert.equal(result.sample_rate,24000);assert.deepEqual([...wavSamples(result.bytes)],[1,32767,-32768,2]);}
  finally{tts.close();}
});

test('Breeze errors are explicit and never retry or fall back to DashScope',async t=>{
  let calls=0;
  const endpoint=await fakeServer(t,async(_req,res)=>{
    calls++;res.writeHead(429,{'Content-Type':'application/json'});
    res.end(JSON.stringify({code:'limit',detail:'exhausted',ok:false}));
  });
  const tts=new BreezeTts({provider:'breeze',transport:'hosted',endpoint,apiKey:'synthetic-key',
    model:'chosen',voice:'voc_chosen',sample_rate:24000});
  try{
    await assert.rejects(tts.synthesize('No fallback','one'),/TTS_PROVIDER_FAILED: HTTP 429/);
    assert.equal(calls,1);
  }finally{tts.close();}
});

test('missing key, hosted 1000-character limit or unsupported rate is rejected; empty audio is rejected',async t=>{
  const endpoint=await fakeServer(t,(_req,res)=>{res.writeHead(200);res.end();});
  assert.throws(()=>new BreezeTts({provider:'breeze',transport:'hosted',endpoint,
    model:'selected',voice:'voc_owner',sample_rate:24000}),/TTS_PROVIDER_NOT_CONFIGURED/);
  assert.throws(()=>new BreezeTts({provider:'breeze',transport:'vllm_omni',endpoint,
    model:'selected',voice:'S0',sample_rate:22050}),/TTS_UNSUPPORTED_SAMPLE_RATE/);
  const hosted=new BreezeTts({provider:'breeze',transport:'hosted',endpoint,apiKey:'synthetic-key',
    model:'selected',voice:'voc_owner',sample_rate:24000});
  try{await assert.rejects(hosted.synthesize('字'.repeat(1001),'too-long'),/TTS_TEXT_TOO_LONG/);}
  finally{hosted.close();}
  const tts=new BreezeTts({provider:'breeze',transport:'vllm_omni',endpoint,
    model:'selected',voice:'S0',sample_rate:24000});
  try{await assert.rejects(tts.synthesize('Empty','empty'),/TTS_INVALID_AUDIO/);}
  finally{tts.close();}
});

test('the existing DashScope owner switches at a selected generation and uses Breeze for call readout',async t=>{
  let breezeRequests=0;
  const endpoint=await fakeServer(t,async(req,res)=>{
    breezeRequests++;
    assert.equal(req.url,'/v1/text-to-speech/voc_new/stream?output_format=pcm');
    assert.deepEqual(await jsonBody(req),{text:breezeRequests===1?'Breeze text':'Breeze call',model_id:'chosen-breeze'});
    res.writeHead(200,{'Content-Type':'application/octet-stream'});res.end(pcm);
  });
  let effective=1;
  const select=():TtsSelection=>effective===1?{
    generation:1,configuration:fakeQwenConfiguration(FakeSpeechSocket),synthesis:fakeTtsConfiguration
  }:{
    generation:2,configuration:{provider:'breeze',transport:'hosted',endpoint,apiKey:'synthetic-key'},
    synthesis:{model:'chosen-breeze',voice:'voc_new',sample_rate:24000}
  };
  const first=select();
  const tts=new DashScopeTts(first.configuration,first.synthesis,select,select);
  try{
    assert.equal((await tts.synthesize('DashScope text','before')).sample_rate,22050);
    effective=2;
    assert.equal((await tts.synthesize('Breeze text','after')).sample_rate,24000);
    assert.equal((await tts.forCall()!.synthesize('Breeze call','call')).sample_rate,24000);
    assert.equal(breezeRequests,2);
  }finally{tts.close();}
});
