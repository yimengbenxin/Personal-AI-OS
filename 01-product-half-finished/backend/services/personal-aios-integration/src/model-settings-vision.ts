import {check,ContractError} from './contracts.ts';
import type {ModelResolution} from './model-settings-contract.ts';
import {modelDestinationTransport,validateModelDestination} from './model-settings-destination.ts';
import type {ModelSettingsAuthority} from './model-settings.ts';

/** Platform vision execution owns the route order and validates protocol completion. */
export async function requestVision(authority:ModelSettingsAuthority,
  binding:{environment_id:string;profile:string;revision:number;group:'brain'|'build'},
  input:Record<string,unknown>,maxBytes:number,signal:AbortSignal,timeoutMs:number|undefined,session:string|undefined,
  observe:(event:{route:ModelResolution;status:'started'|'failed';max_tokens?:unknown;reasoning_effort?:unknown;thinking?:unknown;reason?:
    'provider_error'|'timeout'|'rate_limit'|'authentication_error'|'model_not_found'})=>Promise<void>
):Promise<{response:Response;route?:ModelResolution;first_chunk_ms?:number}>{
  signal.throwIfAborted();
  check(binding.environment_id===authority.environment_id&&Number.isSafeInteger(binding.revision)&&binding.revision>0,
    'MODEL_SETTINGS_VISION_BINDING_INVALID',403);
  check(binding.group==='brain'||binding.group==='build','MODEL_SETTINGS_VISION_BINDING_INVALID',403);
  const role=authority.readRevision(binding.revision).snapshot.roles.find(value=>
    value.profile===binding.profile&&value.id==='auxiliary.vision');
  check(role?.activation_boundary===(binding.group==='brain'?'brain_idle':'build_idle'),
    'MODEL_SETTINGS_VISION_ROLE_DENIED',403);
  const resolution=structuredClone(authority.resolve(binding.environment_id,binding.profile,'auxiliary.vision',binding.revision));
  check(!resolution.disabled&&resolution.provider&&resolution.model_id,'MODEL_SETTINGS_VISION_UNAVAILABLE',409);
  // The chosen revision fixes the route order for the whole request.
  const {credential_handle:_primaryHandle,credential_version:_primaryVersion,...common}=resolution;
  const routes:ModelResolution[]=[resolution,...resolution.ordered_fallbacks.map(fallback=>({...common,...fallback,ordered_fallbacks:[]}))];
  const deadline=timeoutMs===undefined?undefined:performance.now()+timeoutMs;
  const fields=['messages','tools','tool_choice','parallel_tool_calls','response_format','stop','stream','stream_options',
    'temperature','top_p','top_k','frequency_penalty','presence_penalty','seed','logprobs','top_logprobs','logit_bias',
    'reasoning_effort','thinking','max_tokens','max_completion_tokens','n'];
  for(const [index,route] of routes.entries()){
    signal.throwIfAborted();
    const provider=route.provider!,parameters=route.parameters;
    check(provider.wire_protocol==='chat_completions','MODEL_SETTINGS_VISION_PROTOCOL_UNSUPPORTED',409);
    const key=route.credential_handle?authority.credential({...binding,handle:route.credential_handle}):'';
    const headers:Record<string,string>={'Content-Type':'application/json',Authorization:`Bearer ${key}`};
    if(provider.session_affinity&&session)headers[provider.session_affinity]=session;
    const wire=Object.fromEntries(Object.entries(input).filter(([field])=>fields.includes(field)));
    const requested=Number(wire.max_completion_tokens??wire.max_tokens??parameters.max_output_tokens);
    if(parameters.max_output_tokens!==undefined)wire.max_tokens=Number.isSafeInteger(requested)&&requested>0?
      Math.min(requested,parameters.max_output_tokens):parameters.max_output_tokens;
    else if(wire.max_completion_tokens!==undefined)wire.max_tokens=wire.max_completion_tokens;
    delete wire.max_completion_tokens;
    if(wire.stream)wire.stream_options={...wire.stream_options as object,include_usage:true};
    Object.assign(wire,parameters.extra_body,parameters.temperature===undefined?{}:{temperature:parameters.temperature},
      parameters.reasoning_effort?{reasoning_effort:parameters.reasoning_effort}:{},
      parameters.thinking?{thinking:{type:parameters.thinking.enabled?'enabled':'disabled',
        ...(parameters.thinking.budget===undefined?{}:{budget_tokens:parameters.thinking.budget})}}:{},{model:route.model_id});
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
      response=await modelDestinationTransport.request(provider.base_url.replace(/\/$/u,'')+'/chat/completions',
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
    const reason=response.status===408||response.status===504?'timeout':response.status===429?'rate_limit':
      response.status===401||response.status===403?'authentication_error':
      response.status===404?'model_not_found':'provider_error';
    await observe({route,status:'failed',reason});
    if(index===routes.length-1&&response.status<500&&![401,402,403,404,408,429].includes(response.status))return {response,route};
    await response.body?.cancel();
    signal.throwIfAborted();
  }
  signal.throwIfAborted();
  return {response:Response.json({error:{code:'MODEL_SETTINGS_VISION_ROUTES_EXHAUSTED',message:'configured vision routes unavailable'}},{status:503})};
}
