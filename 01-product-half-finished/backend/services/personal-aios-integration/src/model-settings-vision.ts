import {randomUUID} from 'node:crypto';
import type {IncomingHttpHeaders} from 'node:http';
import {check,ContractError} from './contracts.ts';
import type {ModelResolution} from './model-settings-contract.ts';
import {modelDestinationTransport,validateModelDestination} from './model-settings-destination.ts';
import type {ModelSettingsAuthority} from './model-settings.ts';

export type PlatformChatRole = 'auxiliary.vision' | 'call.intent';
type Binding={environment_id:string;profile:string;revision:number;group:'brain'|'build'};
type Observe=(event:{route:ModelResolution;status:'started'|'failed';max_tokens?:unknown;reasoning_effort?:unknown;thinking?:unknown;reason?:ReturnType<typeof classifyUpstreamFailure>})=>Promise<void>;

export async function requestVision(authority:ModelSettingsAuthority,binding:Binding,
  input:Record<string,unknown>,maxBytes:number,signal:AbortSignal,timeoutMs:number|undefined,session:string|undefined,observe:Observe){
  return requestChatRole(authority,binding,'auxiliary.vision',input,maxBytes,signal,timeoutMs,session,observe);
}

export async function requestChatRole(authority:ModelSettingsAuthority,binding:Binding,roleId:PlatformChatRole,
  input:Record<string,unknown>,maxBytes:number,signal:AbortSignal,timeoutMs:number|undefined,session:string|undefined,observe:Observe
):Promise<{response:Response;route?:ModelResolution;first_chunk_ms?:number}>{
  signal.throwIfAborted();
  const prefix=roleId==='auxiliary.vision'?'MODEL_SETTINGS_VISION':'MODEL_SETTINGS_CHAT';
  check(binding.environment_id===authority.environment_id&&Number.isSafeInteger(binding.revision)&&binding.revision>0,
    `${prefix}_BINDING_INVALID`,403);
  check(binding.group==='brain'||binding.group==='build',`${prefix}_BINDING_INVALID`,403);
  const role=authority.readRevision(binding.revision).snapshot.roles.find(value=>
    value.profile===binding.profile&&value.id===roleId);
  check(role?.activation_boundary===(binding.group==='brain'?'brain_idle':'build_idle'),
    `${prefix}_ROLE_DENIED`,403);
  const resolution=structuredClone(authority.resolve(binding.environment_id,binding.profile,roleId,binding.revision));
  check(!resolution.disabled&&resolution.provider&&resolution.model_id,`${prefix}_UNAVAILABLE`,409);
  const routes=expandModelRoutes(resolution);
  const deadline=timeoutMs===undefined?undefined:performance.now()+timeoutMs;
  for(const [index,route] of routes.entries()){
    signal.throwIfAborted();
    const provider=route.provider!;
    check(provider.wire_protocol==='chat_completions',`${prefix}_PROTOCOL_UNSUPPORTED`,409);
    const key=route.credential_handle?authority.credential({...binding,handle:route.credential_handle}):'';
    const {url,headers,body:wire}=shapeProtocolRequest('chat_completions',input,route,key,session?{session}:{});
    let addresses:Awaited<ReturnType<typeof validateModelDestination>>;
    try{addresses=await validateModelDestination(provider);}
    catch(error){
      signal.throwIfAborted();
      if(error instanceof ContractError)throw error;
      if(!['ENOTFOUND','EAI_AGAIN'].includes((error as NodeJS.ErrnoException).code??''))throw error;
      continue;
    }
    signal.throwIfAborted();
    await observe({route,status:'started',max_tokens:wire.max_tokens,reasoning_effort:wire.reasoning_effort,thinking:wire.thinking});
    let response:Response,firstChunkMs:number|undefined;
    const attempt=new AbortController(),timer=deadline===undefined?undefined:setTimeout(()=>
      attempt.abort(new DOMException('vision provider timed out','TimeoutError')),
      Math.max(1,Math.floor((deadline-performance.now())/(routes.length-index))));
    try{
      signal.throwIfAborted();
      const started=performance.now();
      response=await modelDestinationTransport.request(url,
        {method:'POST',headers,body:JSON.stringify(wire),signal:AbortSignal.any([signal,attempt.signal])},addresses,provider.egress_proxy);
      if(response.ok){
        const reader=response.body!.getReader(),chunks:Uint8Array[]=[];let size=0;
        for(;;){
          const {value,done}=await reader.read();if(done)break;
          if(wire.stream&&firstChunkMs===undefined&&value.length)firstChunkMs=Math.floor(performance.now()-started);
          size+=value.length;
          if(size>maxBytes){await reader.cancel();throw new SyntaxError('Vision response exceeds body budget');}
          chunks.push(value);
        }
        const bytes=Buffer.concat(chunks,size),text=bytes.toString('utf8');
        if(wire.stream){
          let complete=false;
          for(const part of text.split(/\r?\n\r?\n/u)){
            const data=part.split(/\r?\n/u).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
            if(!data)continue;
            if(data==='[DONE]'){complete=true;continue;}
            const event=JSON.parse(data) as {error?:unknown;choices?:Array<{finish_reason?:unknown}>};
            if(event.error)throw new SyntaxError('Vision stream reported an error');
            if(event.choices?.some(choice=>choice.finish_reason!=null))complete=true;
          }
          if(!complete)throw new SyntaxError('Vision stream ended before completion');
        }else{
          const value=JSON.parse(text) as {choices?:Array<{message?:unknown}>};
          if(!Array.isArray(value?.choices)||!value.choices.length||
            !value.choices.every(choice=>choice?.message&&typeof choice.message==='object'))
            throw new SyntaxError('Invalid chat-completions response');
        }
        response=new Response(bytes,{status:response.status});
      }
    }catch(error){
      signal.throwIfAborted();
      await observe({route,status:'failed',reason:attempt.signal.aborted||(error as Error).name==='TimeoutError'?'timeout':'provider_error'});
      if(error instanceof ContractError)throw error;
      continue;
    }finally{if(timer!==undefined)clearTimeout(timer);}
    if(response.ok)return {response,route,...(firstChunkMs===undefined?{}:{first_chunk_ms:firstChunkMs})};
    await observe({route,status:'failed',reason:classifyUpstreamFailure(response.status)});
    if(index===routes.length-1&&!isRetryableUpstreamStatus(response.status))return {response,route};
    await response.body?.cancel();
    signal.throwIfAborted();
  }
  signal.throwIfAborted();
  return {response:Response.json({error:{code:`${prefix}_ROUTES_EXHAUSTED`,message:roleId==='auxiliary.vision'?'configured vision routes unavailable':'configured chat routes unavailable'}},{status:503})};
}

export type TextModelProtocol='chat_completions'|'codex_responses'|'anthropic_messages';

export function expandModelRoutes(resolution:ModelResolution):ModelResolution[]{
  const {credential_handle,credential_version,ordered_fallbacks,...common}=resolution;
  return [resolution,...ordered_fallbacks.map(fallback=>({...common,...fallback,ordered_fallbacks:[]}))];
}

export function isRetryableUpstreamStatus(status:number):boolean {
  return status>=500||[401,402,403,404,408,429].includes(status);
}

export function classifyUpstreamFailure(status:number):'timeout'|'rate_limit'|'authentication_error'|'model_not_found'|'provider_error' {
  if(status===408||status===504)return 'timeout';
  if(status===429)return 'rate_limit';
  if(status===401||status===403)return 'authentication_error';
  return status===404?'model_not_found':'provider_error';
}

export function shapeProtocolRequest(protocol:TextModelProtocol,input:Record<string,unknown>,route:ModelResolution,key:string,
  {session,incomingHeaders,allowPassthroughFields}:{session?:string;incomingHeaders?:IncomingHttpHeaders;allowPassthroughFields?:boolean}={}){
  const provider=route.provider!,p=route.parameters,chat=protocol==='chat_completions',responses=protocol==='codex_responses';
  const url=provider.base_url.replace(/\/$/u,'')+(chat?'/chat/completions':responses?'/responses':'/messages');
  const headers:Record<string,string>={'Content-Type':'application/json'};
  if(protocol==='anthropic_messages'){
    headers['x-api-key']=key;
    headers['anthropic-version']=String(incomingHeaders?.['anthropic-version']||'2023-06-01');
    if(incomingHeaders?.['anthropic-beta'])headers['anthropic-beta']=String(incomingHeaders['anthropic-beta']);
  }else headers.Authorization=`Bearer ${key}`;
  if(provider.session_affinity&&session)headers[provider.session_affinity]=session;
  const fields=['messages','tools','tool_choice','parallel_tool_calls','response_format','stop','stream','stream_options',
    'temperature','top_p','top_k','frequency_penalty','presence_penalty','seed','logprobs','top_logprobs','logit_bias',
    'reasoning_effort','thinking','max_tokens','max_completion_tokens','n'];
  const body:Record<string,unknown>=allowPassthroughFields?{...input}:Object.fromEntries(Object.entries(input).filter(([k])=>fields.includes(k)));
  delete body.extra_body;
  Object.assign(body,p.extra_body,{model:route.model_id});
  if(!allowPassthroughFields&&input.response_format!==undefined)body.response_format=input.response_format;
  if(p.temperature!==undefined)body.temperature=p.temperature;
  const limit=responses?'max_output_tokens':'max_tokens';
  if(chat){
    if(body.max_completion_tokens!==undefined)body.max_tokens=body.max_completion_tokens;
    delete body.max_completion_tokens;
    if(body.stream)body.stream_options={...body.stream_options as object,include_usage:true};
  }
  if(p.max_output_tokens!==undefined){
    const requested=Number(body[limit]);
    body[limit]=Number.isSafeInteger(requested)&&requested>0?Math.min(requested,p.max_output_tokens):p.max_output_tokens;
  }
  if(p.reasoning_effort){
    if(responses)body.reasoning={...body.reasoning as object,effort:p.reasoning_effort};
    if(chat)body.reasoning_effort=p.reasoning_effort;
  }
  if(!responses&&p.thinking)body.thinking={type:p.thinking.enabled?'enabled':'disabled',
    ...(p.thinking.budget===undefined?{}:{budget_tokens:p.thinking.budget})};
  const reasoning_effort=responses?(body.reasoning as {effort?:unknown})?.effort:body.reasoning_effort;
  return {url,headers,body,max_tokens:body[limit],reasoning_effort,thinking:body.thinking};
}

export function buildModelWireAttempt({route,max_tokens,reasoning_effort,thinking,...context}:{
  request_id:string;environment:string;profile:string;revision:number;role:string;route:ModelResolution;
  run_id:string;session_id:string;source_context?:unknown;max_tokens?:unknown;reasoning_effort?:unknown;thinking?:unknown;
}):Record<string,unknown>{
  const mode=typeof thinking==='string'?thinking:(thinking as {type?:unknown})?.type;
  return {...context,attempt_id:randomUUID(),provider_id:route.provider!.id,model_id:route.model_id,base_url:route.provider!.base_url,
    captured_at:new Date().toISOString(),input_tokens:null,output_tokens:null,original_usage:{},cost:{kind:'unknown',amount:null,currency:'CNY'},
    ...(typeof max_tokens==='number'&&Number.isSafeInteger(max_tokens)&&max_tokens>0?{max_tokens}:{}),
    ...(typeof reasoning_effort==='string'&&/^[a-z]{1,16}$/u.test(reasoning_effort)?{reasoning_effort}:{}),
    ...(mode==='enabled'||mode==='disabled'?{thinking:mode}:{})};
}
