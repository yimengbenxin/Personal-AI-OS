import {createGptLiveSession} from './voice/gpt-live-session.mjs';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {check} from './contracts.ts';
import {type ModelProvider,type ModelParameters} from './model-settings-contract.ts';
import {validateModelDestination,modelDestinationLookup,modelDestinationTransport} from './model-settings-destination.ts';
import {verifyModelIdentity} from './model-settings-identity.ts';
import {requestParameters} from './model-settings-projection.ts';
import {validateProviderParameters} from './model-settings-parameters.ts';
import {BreezeTts,DashScopeTts} from './tts.ts';
import {DashScopeEmbedding} from './visual/models.ts';
import {createViduAvatarAssets} from '../../../phase0/gateway/src/vidu-avatar-assets.ts';
import type {DashScopeDialect,QwenVoiceConfiguration} from './voice/qwen-resources.mjs';

const {createFrontRealtimeSession}=await import(new URL('../../qwen-embedded/server/src/voice/embedded-realtime-session.mjs',import.meta.url).href);
const NodeWebSocket=createRequire(import.meta.url)('ws').WebSocket as new(url:string,settings:Record<string,unknown>)=>{terminate():void};
interface ProbeInput {provider:ModelProvider;model_id:string;parameters:ModelParameters;key:string;dialect?:DashScopeDialect;transcription_model?:string;allow_private_hosts?:readonly string[];trace_id?:string}
const safeCodes=new Set(['invalid_api_key','insufficient_balance','model_not_found','rate_limit_exceeded','authentication_error']);
/** One bounded provider probe; realtime sessions verify setup without generating speech. */
export async function probeModelConnection(input:ProbeInput){
  const {provider,key}=input;
  check(['chat_completions','codex_responses','anthropic_messages','openai_live','dashscope_realtime','dashscope_tts','dashscope_embedding','breeze_tts','vidu_component'].includes(provider.wire_protocol),'MODEL_SETTINGS_PROBE_PROTOCOL_UNSUPPORTED');
  const addresses=await validateModelDestination(provider,input.allow_private_hosts);
  if(['dashscope_tts','dashscope_embedding','breeze_tts','vidu_component'].includes(provider.wire_protocol)){
    const trace_id=input.trace_id??randomUUID(),started=performance.now(),signal=AbortSignal.timeout(10_000);
    const identity=verifyModelIdentity(provider,input.model_id,undefined,key);
    let status:'passed'|'failed'='failed',http_status:number|null=null,safe_error:string|null=null;
    const http:typeof fetch=async(url,init)=>{
      const response=await modelDestinationTransport.request(url as URL,{...(init?.method?{method:init.method}:{}),headers:Object.fromEntries(new Headers(init?.headers)),
        ...(init?.body?{body:init.body as string}:{}),signal},addresses,provider.egress_proxy);
      http_status=response.status;return response;
    };
    try{
      check(!identity.credential_echo,'MODEL_SETTINGS_PROBE_FAILED');
      if(provider.wire_protocol==='dashscope_tts'){
        const voice=input.parameters.voice,sample_rate=input.parameters.extra_body?.sample_rate;
        check(voice&&typeof sample_rate==='number','MODEL_SETTINGS_PROBE_INVALID');
        class ProbeSocket extends NodeWebSocket {
          constructor(url:string,settings:Record<string,unknown>){super(url,{...settings,lookup:modelDestinationLookup(addresses),handshakeTimeout:10_000});}
        }
        const port=new DashScopeTts({usable:true,provider:'dashscope',model:input.model_id,voice,endpoint:provider.base_url,
          region:provider.region as QwenVoiceConfiguration['region'],apiKey:key,instructions:'',WebSocket:ProbeSocket},
          {model:input.model_id,voice,sample_rate,endpoint:provider.base_url});
        try{await port.synthesize('测',trace_id,signal);}finally{port.close();}
      }else if(provider.wire_protocol==='breeze_tts'){
        check(input.parameters.extra_body?.transport==='hosted'&&input.parameters.voice,'MODEL_SETTINGS_PROBE_INVALID');
        const port=new BreezeTts({provider:'breeze',endpoint:provider.base_url,transport:'hosted',apiKey:key,
          model:input.model_id,voice:input.parameters.voice,sample_rate:24000},http);
        try{await port.synthesize('测',trace_id,signal);}finally{port.close();}
      }else if(provider.wire_protocol==='dashscope_embedding'){
        const embedding=new DashScopeEmbedding({model:input.model_id,endpoint:provider.base_url,region:provider.region!,apiKey:key},http);
        await embedding.embedQuery('测试',signal);
      }else{
        await createViduAvatarAssets({base_url:provider.base_url,apiKey:()=>key,fetch:http}).list();
      }
      status='passed';
    }catch{safe_error??=signal.aborted?'MODEL_SETTINGS_PROBE_TIMEOUT':'MODEL_SETTINGS_PROBE_FAILED';}
    return {status,http_status,safe_error,trace_id,requested_model:identity.requested_model,actual_model:identity.actual_model,
      model_verification:identity.model_verification,latency_ms:Math.round(performance.now()-started),usage:null,max_output_tokens:0,fallback_activated:false};
  }
  if(provider.wire_protocol==='dashscope_realtime'){
    const trace_id=input.trace_id??randomUUID(),started=performance.now();
    let identity=verifyModelIdentity(provider,input.model_id,undefined,key),status:'passed'|'failed'='failed',timedOut=false,voice:unknown;
    const socket:{current?:{terminate():void}}={};
    class ProbeSocket extends NodeWebSocket {
      constructor(url:string,settings:Record<string,unknown>){super(url,{...settings,lookup:modelDestinationLookup(addresses),handshakeTimeout:10_000});socket.current=this;}
    }
    const front=createFrontRealtimeSession({provider:'dashscope',model:input.model_id,dialect:input.dialect,
      transcription_model:input.transcription_model,region:provider.region,endpoint:provider.base_url,voice:input.parameters.voice,
      apiKey:key,WebSocket:ProbeSocket,instructions:'保持安静。这是连接测试。',
      onEvent:(event:Record<string,any>)=>{
        if(event.type==='session.created')identity=verifyModelIdentity(provider,input.model_id,event.session?.model,key);
        if(event.type==='session.updated')voice=event.session?.audio?.output?.voice??event.session?.voice;
      }});
    const timer=setTimeout(()=>{timedOut=true;front.close();socket.current?.terminate();},10_000);
    try{await front.connect();if(identity.model_verification!=='uncertain'&&voice===input.parameters.voice)status='passed';}
    catch{}finally{clearTimeout(timer);front.close();socket.current?.terminate();await front.join();}
    return {status,http_status:null,safe_error:status==='passed'?null:timedOut?'MODEL_SETTINGS_PROBE_TIMEOUT':'MODEL_SETTINGS_PROBE_FAILED',
      trace_id,requested_model:identity.requested_model,actual_model:identity.actual_model,model_verification:identity.model_verification,
      latency_ms:Math.round(performance.now()-started),usage:null,max_output_tokens:0,fallback_activated:false};
  }
  if(provider.wire_protocol==='openai_live'){
    check(input.model_id==='gpt-live-1'&&input.parameters.voice,'MODEL_SETTINGS_LIVE_SELECTION_INVALID');
    const trace_id=input.trace_id??randomUUID(),started=performance.now();
    let status:'passed'|'failed'='failed',safe_error:string|null=null,http_status:number|null=null;
    let identity=verifyModelIdentity(provider,input.model_id,undefined,key);
    const live=createGptLiveSession({instructions:'保持安静。这是连接测试。',baseURL:provider.base_url,model:input.model_id,
        voice:input.parameters.voice,apiKey:key,lookup:modelDestinationLookup(addresses),
        ...(provider.egress_proxy?{egress_proxy:provider.egress_proxy}:{}),timeoutMs:10_000});
    try{
      const {model}=await live.connect();identity=verifyModelIdentity(provider,input.model_id,model,key);
      if(identity.model_verification!=='uncertain')status='passed';else safe_error='MODEL_SETTINGS_PROBE_FAILED';
    }catch(error){
      const failure=error as {code?:string;status?:number};
      safe_error=failure.code&&safeCodes.has(failure.code)?failure.code:'MODEL_SETTINGS_PROBE_FAILED';
      http_status=Number.isInteger(failure.status)&&failure.status!>=100&&failure.status!<=599?failure.status!:null;
    }finally{live.close();}
    return {status,http_status,safe_error,trace_id,requested_model:identity.requested_model,actual_model:identity.actual_model,
      model_verification:identity.model_verification,
      latency_ms:Math.round(performance.now()-started),usage:null,max_output_tokens:0,fallback_activated:false};
  }
  const trace_id=input.trace_id??randomUUID(),started=performance.now(),headers:Record<string,string>={'Content-Type':'application/json'};
  const affinity=input.parameters.session_affinity??provider.session_affinity;
  if(affinity)headers[affinity]=trace_id;
  let suffix:string,body:Record<string,unknown>,max_output_tokens=16;
  if(provider.wire_protocol==='anthropic_messages'){
    suffix='/messages';headers['x-api-key']=key;headers['anthropic-version']='2023-06-01';
    body={model:input.model_id,max_tokens:16,messages:[{role:'user',content:'Reply OK.'}]};
  }else{
    headers.Authorization=`Bearer ${key}`;
    if(provider.wire_protocol==='codex_responses'){suffix='/responses';body={model:input.model_id,input:'Reply OK.',max_output_tokens:16,tools:[],store:false};}
    else {
      suffix='/chat/completions';
      validateProviderParameters(input.parameters.extra_body,'chat_completions');
      // Reasoning needs room to run; cap the probe at 1024 tokens to bound cost.
      max_output_tokens=Math.max(16,Math.min(input.parameters.max_output_tokens??1024,1024));
      body={model:input.model_id,messages:[{role:'user',content:'Reply OK.'}],stream:false,
        ...requestParameters({...input.parameters,max_output_tokens})};
    }
  }
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),10_000);
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined,responseComplete=false;
  let status:'passed'|'failed'='failed',http_status:number|null=null,safe_error:string|null=null,actual_model:string|null=null,usage:Record<string,number>|null=null;
  let model_verification:'exact'|'documented_alias'|'uncertain'='uncertain';
  let requested_model:string|null=verifyModelIdentity(provider,input.model_id,undefined,key).requested_model;
  try{
    const response=await modelDestinationTransport.request(provider.base_url.replace(/\/$/u,'')+suffix,{method:'POST',headers,body:JSON.stringify(body),signal:controller.signal},addresses,provider.egress_proxy);
    http_status=response.status;
    reader=response.body?.getReader();let length=0;const chunks:Uint8Array[]=[];
    if(reader)for(;;){const value=await reader.read();if(value.done){responseComplete=true;break;}length+=value.value.length;check(length<=262144,'MODEL_SETTINGS_PROBE_RESPONSE_LIMIT',502);chunks.push(value.value);}
    else responseComplete=true;
    const result=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {model?:unknown;usage?:Record<string,unknown>;error?:{code?:unknown}};
    // Usage is an independent billing fact, even if HTTP or model verification fails.
    const raw=result.usage??{},details=raw.prompt_tokens_details as Record<string,unknown>|undefined;
    const reasoning_tokens=provider.wire_protocol==='chat_completions'?(raw.completion_tokens_details as Record<string,unknown>|undefined)?.reasoning_tokens:undefined;
    usage=Object.fromEntries(Object.entries({...raw,cached_tokens:details?.cached_tokens??raw.cached_tokens??raw.prompt_cache_hit_tokens,reasoning_tokens}).filter((entry):entry is [string,number]=>
      ['prompt_tokens','completion_tokens','input_tokens','output_tokens','total_tokens','cached_tokens','cache_read_input_tokens',
        'cache_creation_input_tokens','reasoning_tokens'].includes(entry[0])&&typeof entry[1]==='number'&&Number.isSafeInteger(entry[1])&&entry[1]>=0));
    if(!Object.keys(usage).length)usage=null;
    if(response.ok){
      check(typeof result.model==='string'&&result.model.length>0,'MODEL_SETTINGS_PROBE_RESPONSE_INVALID',502);
      const identity=verifyModelIdentity(provider,input.model_id,result.model,key);
      check(!identity.credential_echo,'MODEL_SETTINGS_PROBE_RESPONSE_INVALID',502);
      ({requested_model,actual_model,model_verification}=identity);status='passed';
    }else safe_error=typeof result.error?.code==='string'&&safeCodes.has(result.error.code)?result.error.code:'MODEL_SETTINGS_PROVIDER_REJECTED';
  }catch(error){safe_error=controller.signal.aborted?'MODEL_SETTINGS_PROBE_TIMEOUT':'MODEL_SETTINGS_PROBE_FAILED';}
  finally{
    try{
      // Cancellation can reject or remain pending. It must not delay transport abort or replace the probe result.
      if(reader&&!responseComplete)void reader.cancel().catch(()=>{});
    }finally{
      try{reader?.releaseLock();}
      finally{if(!responseComplete)controller.abort();clearTimeout(timeout);}
    }
  }
  return {status,http_status,safe_error,trace_id,requested_model,actual_model,model_verification,
    latency_ms:Math.round(performance.now()-started),usage,max_output_tokens,fallback_activated:false};
}
