import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {loadModelSettingsImport} from '../src/model-settings-import.ts';
import {provisionCentralResources, type CentralProvisionConfiguration} from '../src/main.ts';
import {authorityTtsSelection, dashScopeVoiceConfiguration} from '../src/model-settings-voice-runtime.ts';
import {DashScopeTts} from '../src/tts.ts';
import type {QwenVoiceConfiguration, QwenTtsSocket} from '../src/voice/qwen-resources.mjs';

const actor={principal_id:'owner',device_id:'voice-runtime-fixture'};
const protocol=(version:number)=>[
  {id:'voice.frontend',provider_ref:`front-v${version}`,model_id:'qwen3.8-omni-flash-realtime',
    parameters:{voice:version===1?'Tina':'Kiki'}},
  {id:'call.qwen',provider_ref:`call-v${version}`,model_id:'qwen3.8-omni-flash-realtime',
    parameters:{voice:version===1?'longanlingxin':'Cherry'}},
  {id:'reply.tts',provider_ref:`tts-v${version}`,model_id:'qwen-audio-3.0-tts-plus',
    parameters:{voice:version===1?'longanlingxin':'Cherry',extra_body:{sample_rate:22050}}},
].map(role=>({...role,profile:'owner',ordered_fallbacks:[],activation_boundary:'brain_idle'}));
const providers=[1,2].flatMap(version=>[
  {id:`front-v${version}`,display_name:`front ${version}`,wire_protocol:'dashscope_realtime',
    base_url:`wss://front-v${version}.synthetic.invalid/api-ws/v1/realtime`,credential_ref:`front-key-v${version}`,region:'cn-beijing',
    catalog_capability:'unavailable',usage_capability:'unknown',models:[{id:'qwen3.8-omni-flash-realtime',purpose:'realtime_voice',dialect:'nested-audio',transcription_model:`front-asr-v${version}`}]},
  {id:`call-v${version}`,display_name:`call ${version}`,wire_protocol:'dashscope_realtime',
    base_url:`wss://call-v${version}.synthetic.invalid/api-ws/v1/realtime`,credential_ref:`call-key-v${version}`,region:'cn-beijing',
    catalog_capability:'unavailable',usage_capability:'unknown',models:[{id:'qwen3.8-omni-flash-realtime',purpose:'realtime_voice',dialect:'flat-smart-turn',transcription_model:`call-asr-v${version}`}]},
  {id:`tts-v${version}`,display_name:`tts ${version}`,wire_protocol:'dashscope_tts',
    base_url:`wss://tts-v${version}.synthetic.invalid/api-ws/v1/inference`,credential_ref:`tts-key-v${version}`,region:'cn-beijing',
    catalog_capability:'unavailable',usage_capability:'unknown'},
]);
const keyFor=(provider:{credential_ref?:string|null;id:string})=>
  `synthetic-${provider.credential_ref??provider.id}-credential-value`;

class CaptureTtsSocket implements QwenTtsSocket {
  static readonly opened:CaptureTtsSocket[]=[];
  readonly sent:Record<string,any>[]=[];
  readonly headers:Record<string,string>;
  readonly url:string;
  readyState=1;
  private readonly listeners=new Map<string,((...args:any[])=>void)[]>();
  private task='';
  constructor(url:string,options:{headers:Record<string,string>}){
    this.url=url;this.headers=options.headers;CaptureTtsSocket.opened.push(this);
  }
  on(event:string,listener:(...args:any[])=>void){this.listeners.set(event,[...(this.listeners.get(event)??[]),listener]);return this;}
  off(event:string,listener:(...args:any[])=>void){this.listeners.set(event,(this.listeners.get(event)??[]).filter(value=>value!==listener));return this;}
  terminate(){this.readyState=3;}
  send(body:string){
    const event=JSON.parse(body);this.sent.push(event);
    if(event.header.action==='run-task'){
      this.task=event.header.task_id;
      setImmediate(()=>this.emit('message',Buffer.from(JSON.stringify({header:{event:'task-started',task_id:this.task}})),false));
    }
    if(event.header.action==='finish-task')setImmediate(()=>{
      this.emit('message',Buffer.from([1,0]),true);
      this.emit('message',Buffer.from(JSON.stringify({header:{event:'task-finished',task_id:this.task}})),false);
    });
  }
  private emit(event:string,...args:unknown[]){for(const listener of this.listeners.get(event)??[])listener(...args);}
}

test('provisioning ignores legacy voice routes; authority-owned Qwen routes follow only the effective revision',async t=>{
  CaptureTtsSocket.opened.length=0;
  const root=mkdtempSync(join(tmpdir(),'qwen-authority-runtime-'));
  const asset=(name:string,bytes:Buffer)=>{const path=join(root,name);writeFileSync(path,bytes);
    return {path,sha256:createHash('sha256').update(bytes).digest('hex')};};
  const model=asset('turn-model',Buffer.from([1,0,2,0]));
  const storage=join(root,'storage'),master=join(root,'master.key'),service=join(root,'service.key'),hermes=join(root,'hermes.key'),internal=join(root,'internal.key');
  mkdirSync(storage,{recursive:true});
  for(const path of [master,service,hermes,internal])writeFileSync(path,path===master?Buffer.alloc(32,71):`synthetic-${path}-credential-value`,{mode:0o600});
  writeFileSync(join(root,'skill'),'synthetic offline skill');
  const modelSettings={environment_id:'voice-runtime-fixture',master_key_file:master,service_key_file:service,
    projection_dir:join(root,'projections')};
  const authority=ModelSettingsAuthority.open(join(storage,'model-settings'),{environment_id:modelSettings.environment_id,master_key_file:master});
  const snapshot=loadModelSettingsImport(new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url));
  snapshot.providers.push(...providers as typeof snapshot.providers);
  snapshot.roles.push(...protocol(1) as typeof snapshot.roles);
  authority.bootstrap(snapshot,Object.fromEntries(snapshot.providers.filter(provider=>provider.credential_ref)
    .map(provider=>[provider.credential_ref!,keyFor(provider)])));
  authority.close();

  const config:CentralProvisionConfiguration={storage_root:storage,lock_file:join(root,'service.lock'),port:18899,
    hermes_base_url:'http://127.0.0.1:18897',hermes_key_file:hermes,internal_key_file:internal,skill_file:join(root,'skill'),
    native_request_timeout_ms:1000,http_request_timeout_ms:1000,max_request_bytes:8192,max_event_bytes:8192,max_read_bytes:8192,
    admission:{max_pending_events:8,max_pending_bytes:100000,max_event_age_ms:10000,poll_interval_ms:5,
      native_idempotency_retention_ms:100000,policy_version:'authority-voice-runtime'},model_settings:modelSettings,
    // These valid but nonexistent old paths and routes must not become runtime fallback owners.
    tts:{provider:'dashscope',model:'legacy-tts-A',voice:'legacy-voice-A',sample_rate:16000,
      endpoint:'wss://legacy-tts-A.invalid/api-ws/v1/inference',key_file:join(root,'missing-legacy-tts-A.key')},
    voice_frontend:{provider:'dashscope',model:'legacy-front-A',voice:'legacy-front-voice-A',region:'cn-beijing',
      endpoint:'wss://legacy-front-A.invalid/api-ws/v1/realtime',key_file:join(root,'missing-legacy-front-A.key'),
      instructions:'synthetic instructions from existing policy',dialect:'nested-audio',transcription_model:'legacy-asr-A',
      call:{model:'legacy-call-A',voice:'legacy-call-voice-A',dialect:'nested-audio',transcription_model:'legacy-call-asr-A',
        turn_manager:{enabled:true,model}}}};
  let provision:Awaited<ReturnType<typeof provisionCentralResources>>|undefined;
  let ownedTts:DashScopeTts|undefined;
  try{
    provision=await provisionCentralResources(config);
    const owner=provision.resources.model_settings!.authority;
    assert.ok(owner,'configured model settings expose the existing authority');
    assert.equal(owner.read().groups.brain.effective,1);
    assert.ok(provision.resources.tts);
    assert.equal(provision.resources.tts!.model,'qwen-audio-3.0-tts-plus');
    assert.equal(provision.resources.tts!.voice,'longanlingxin');
    assert.equal(provision.resources.tts!.sampleRate,22050);
    assert.equal(provision.resources.voice?.configured,true);
    const turns=(provision.resources.voice as import('../src/voice/qwen-resources.mjs').QwenVoiceResources).frontTurns!;
    assert.ok(turns);

    const front=dashScopeVoiceConfiguration(owner,'voice.frontend',{instructions:'synthetic approved policy'});
    const call=dashScopeVoiceConfiguration(owner,'call.qwen',{instructions:'synthetic approved policy'});
    assert.deepEqual({model:front.model,voice:front.voice,endpoint:front.endpoint,apiKey:front.apiKey,
      dialect:front.dialect,transcription_model:front.transcription_model},
      {model:'qwen3.8-omni-flash-realtime',voice:'Tina',endpoint:'wss://front-v1.synthetic.invalid/api-ws/v1/realtime',
        apiKey:keyFor({id:'front-v1',credential_ref:'front-key-v1'}),dialect:'nested-audio',transcription_model:'front-asr-v1'});
    assert.deepEqual({model:call.model,voice:call.voice,endpoint:call.endpoint,apiKey:call.apiKey,
      dialect:call.dialect,transcription_model:call.transcription_model},
      {model:'qwen3.8-omni-flash-realtime',voice:'longanlingxin',endpoint:'wss://call-v1.synthetic.invalid/api-ws/v1/realtime',
        apiKey:keyFor({id:'call-v1',credential_ref:'call-key-v1'}),dialect:'flat-smart-turn',transcription_model:'call-asr-v1'});

    const select=(forCall=false)=>{
      const result=authorityTtsSelection(owner,'synthetic policy',undefined,forCall);
      return {...result,configuration:{...result.configuration,WebSocket:CaptureTtsSocket} as QwenVoiceConfiguration};
    };
    const initial=select();
    assert.equal(initial.generation,1);
    assert.deepEqual({model:initial.synthesis.model,voice:initial.synthesis.voice,sample_rate:initial.synthesis.sample_rate,
      endpoint:initial.synthesis.endpoint,apiKey:initial.configuration.apiKey},
      {model:'qwen-audio-3.0-tts-plus',voice:'longanlingxin',sample_rate:22050,
        endpoint:'wss://tts-v1.synthetic.invalid/api-ws/v1/inference',apiKey:keyFor({id:'tts-v1',credential_ref:'tts-key-v1'})});
    ownedTts=new DashScopeTts(initial.configuration,initial.synthesis,()=>select(),()=>select(true));
    const callTts=ownedTts.forCall() as DashScopeTts;
    await callTts.synthesize('synthetic call reply', 'voice-route-v1');
    const firstSocket=CaptureTtsSocket.opened.at(-1)!;
    assert.equal(firstSocket.url,'wss://tts-v1.synthetic.invalid/api-ws/v1/inference');
    assert.equal(firstSocket.headers.Authorization,`Bearer ${keyFor({id:'tts-v1',credential_ref:'tts-key-v1'})}`);
    assert.deepEqual(firstSocket.sent[0]!.payload,{task_group:'audio',task:'tts',function:'SpeechSynthesizer',
      model:'qwen-audio-3.0-tts-plus',parameters:{text_type:'PlainText',voice:'longanlingxin',format:'pcm',sample_rate:22050},input:{}});

    const pending=owner.draft(actor,{expected_revision:1,roles:protocol(2) as typeof snapshot.roles});
    owner.commitDraft(actor,pending.draft_id,'synthetic-route-v2');
    assert.equal(owner.read().groups.brain.desired,2);
    assert.equal(owner.read().groups.brain.effective,1);
    assert.equal(authorityTtsSelection(owner,'synthetic policy').generation,1,
      'desired settings remain inert until the runtime acknowledges the effective revision');
    await callTts.synthesize('still old effective route', 'voice-route-v1-pending');
    assert.equal(CaptureTtsSocket.opened.length,1);

    t.mock.method(globalThis,'fetch',async(url:unknown,init:RequestInit)=>{
      assert.equal(url,'http://127.0.0.1:18897/api/model-settings/activate');
      const body=JSON.parse(String(init.body));assert.equal(body.revision,owner.read().groups.brain.desired);
      return Response.json({status:'effective',revision:body.revision});
    });
    assert.equal((await owner.activateIdle('brain',true)).effective,2);
    const nextFront=dashScopeVoiceConfiguration(owner,'voice.frontend',{instructions:'synthetic approved policy'});
    const nextCall=dashScopeVoiceConfiguration(owner,'call.qwen',{instructions:'synthetic approved policy'});
    assert.equal(nextFront.endpoint,'wss://front-v2.synthetic.invalid/api-ws/v1/realtime');
    assert.equal(nextFront.apiKey,keyFor({id:'front-v2',credential_ref:'front-key-v2'}));
    assert.equal(nextCall.endpoint,'wss://call-v2.synthetic.invalid/api-ws/v1/realtime');
    assert.equal(nextCall.apiKey,keyFor({id:'call-v2',credential_ref:'call-key-v2'}));
    assert.equal(authorityTtsSelection(owner,'synthetic policy').generation,2);
    await callTts.synthesize('effective v2 call reply', 'voice-route-v2');
    const secondSocket=CaptureTtsSocket.opened.at(-1)!;
    assert.notEqual(secondSocket,firstSocket);
    assert.equal(firstSocket.readyState,3,'the retired effective generation is closed before the next route is used');
    assert.equal(secondSocket.url,'wss://tts-v2.synthetic.invalid/api-ws/v1/inference');
    assert.equal(secondSocket.headers.Authorization,`Bearer ${keyFor({id:'tts-v2',credential_ref:'tts-key-v2'})}`);
    assert.deepEqual(secondSocket.sent[0]!.payload,{task_group:'audio',task:'tts',function:'SpeechSynthesizer',
      model:'qwen-audio-3.0-tts-plus',parameters:{text_type:'PlainText',voice:'Cherry',format:'pcm',sample_rate:22050},input:{}});
    const live=owner.draft(actor,{expected_revision:2,providers:[{id:'live-fixture',display_name:'Live fixture',wire_protocol:'openai_live',
      base_url:'https://live.synthetic.invalid/v1',credential_ref:'tts-key-v2'}],roles:[
      {...protocol(2)[1]!,disabled:true} as typeof snapshot.roles[number],
      {id:'call.voice',profile:'owner',provider_ref:'live-fixture',model_id:'gpt-live-1',parameters:{voice:'marin'},ordered_fallbacks:[],activation_boundary:'brain_idle'}]});
    owner.commitDraft(actor,live.draft_id,'select-live-without-qwen');await owner.activateIdle('brain',true);
    await provision.release();provision=await provisionCentralResources(config);
    const selected=provision.resources.voice as import('../src/voice/qwen-resources.mjs').QwenVoiceResources;
    const liveFront=selected.createFront({instructions:'Fixture.',onEvent:()=>{}});
    assert.deepEqual(liveFront.soundVoice,{model:'gpt-live-1',voice:'marin'});liveFront.close();
    assert.equal(selected.frontVision,false);
    assert.equal(authorityTtsSelection(provision.resources.model_settings!.authority!,'Fixture.',undefined,true).synthesis.voice,'Cherry',
      'Live call readouts use reply.tts voice when Qwen is disabled');
    await provision.release();provision=undefined;writeFileSync(model.path,Buffer.from([9,0]));
    await assert.rejects(provisionCentralResources(config),/SPEECH_MODEL_PIN_MISMATCH/);
  }finally{
    ownedTts?.close();
    await provision?.release();
    rmSync(root,{recursive:true,force:true});
  }
});
