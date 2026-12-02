import type {IncomingMessage,ServerResponse} from 'node:http';
import {randomUUID,timingSafeEqual} from 'node:crypto';
import {Readable} from 'node:stream';
import {once} from 'node:events';
import {readBody} from './http-body.ts';
import {check,ContractError} from './contracts.ts';
import type {PersonalAIOSRuntime} from './runtime.ts';
import {requestVision} from './model-settings-vision.ts';

/** Inference-service transport. Agent MCP credentials never authorize these routes. */
export async function handleModelSettingsHttp(request:IncomingMessage,response:ServerResponse,runtime:PersonalAIOSRuntime,
  serviceToken:string,maxBytes:number):Promise<boolean> {
  const path=new URL(request.url??'/','http://localhost').pathname;
  if(!path.startsWith('/internal/model-settings/'))return false;
  let status=200,result:unknown;
  try{
    const supplied=Buffer.from(request.headers.authorization??''),expected=Buffer.from(`Bearer ${serviceToken}`);
    check(serviceToken.length>=24&&supplied.length===expected.length&&timingSafeEqual(supplied,expected),'MODEL_SETTINGS_SERVICE_AUTH_REQUIRED',401);
    check(request.method==='POST','METHOD_NOT_ALLOWED',405);
    check(['credential','usage','admission','executor','routes','vision'].some(name=>path===`/internal/model-settings/${name}`),'ROUTE_NOT_FOUND',404);
    let body:unknown;
    try{body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await readBody(request,maxBytes)));}
    catch(error){if(error instanceof ContractError)throw error;throw new ContractError('INVALID_REQUEST_JSON');}
    check(body&&typeof body==='object'&&!Array.isArray(body),'REQUEST_OBJECT_REQUIRED');
    const value=body as Record<string,unknown>,authority=runtime.modelSettingsAuthority;
    check(authority,'MODEL_SETTINGS_UNAVAILABLE',503);
    if(path.endsWith('/vision')){
      check(Object.keys(value).every(field=>['binding','context','input','timeout_ms'].includes(field))&&
        (value.timeout_ms===undefined||Number.isSafeInteger(value.timeout_ms)&&Number(value.timeout_ms)>0)&&
        value.binding&&typeof value.binding==='object'&&!Array.isArray(value.binding)&&
        value.context&&typeof value.context==='object'&&!Array.isArray(value.context)&&
        value.input&&typeof value.input==='object'&&!Array.isArray(value.input),'MODEL_SETTINGS_SERVICE_REQUEST_INVALID');
      const binding=value.binding as {environment_id:string;profile:string;revision:number;group:'brain'|'build'},
        context=value.context as Record<string,unknown>,input=value.input as Record<string,unknown>;
      check(Object.keys(binding).length===4&&context.role==='auxiliary.vision'&&
        Object.keys(context).every(field=>['role','run_id','session_id','request_id','source_context'].includes(field))&&
        Array.isArray(input.messages),'MODEL_SETTINGS_SERVICE_REQUEST_INVALID');
      const controller=new AbortController(),failed:Record<string,unknown>[]=[],source=Boolean(context.source_context);
      let current:Record<string,unknown>|undefined,started=false;
      response.once('close',()=>{
        if(!response.writableFinished){
          controller.abort();
          if(source&&current&&started){
            started=false;
            void runtime.recordModelWireAttempt({...current,phase:'terminal',status:'cancelled',original_usage:{}})
              .catch(()=>console.error('MODEL_SETTINGS_VISION_CANCELLATION_NOT_RECORDED'));
          }
        }
      });
      const result=await requestVision(authority,binding,input,maxBytes,controller.signal,value.timeout_ms as number|undefined,
        typeof context.session_id==='string'&&context.session_id?context.session_id:
          typeof context.run_id==='string'?context.run_id:undefined,async event=>{
        if(event.status==='started'){
          const effort=event.reasoning_effort,thinking=(event.thinking as {type?:unknown}|undefined)?.type,maxTokens=event.max_tokens;
          current={...context,attempt_id:randomUUID(),environment:binding.environment_id,profile:binding.profile,
            revision:binding.revision,provider_id:event.route.provider!.id,model_id:event.route.model_id,
            base_url:event.route.provider!.base_url,captured_at:new Date().toISOString(),status:'started',
            input_tokens:null,output_tokens:null,cost:{kind:'unknown',amount:null,currency:'CNY'},
            ...(typeof maxTokens==='number'&&Number.isSafeInteger(maxTokens)&&maxTokens>0?{max_tokens:maxTokens}:{}),
            ...(typeof effort==='string'?{reasoning_effort:effort}:{}),
            ...(thinking==='enabled'||thinking==='disabled'?{thinking}:{})};
          if(source){
            await runtime.recordModelWireAttempt({...current,phase:'started',original_usage:{}});started=true;
            if(controller.signal.aborted){
              await runtime.recordModelWireAttempt({...current,phase:'terminal',status:'cancelled',original_usage:{}});started=false;
            }
          }
        }else{
          const fact={...current,status:'failed',fallback_reason:event.reason,original_usage:{},...(source?{phase:'terminal'}:{})};
          current=undefined;started=false;await runtime.recordModelWireAttempt(fact);failed.push(fact);
        }
      });
      const selected=result.response.ok&&current?{...current,...(source?{phase:'terminal'}:{}),
        ...(result.first_chunk_ms===undefined?{}:{first_chunk_ms:result.first_chunk_ms})}:null;
      const metadata=Buffer.from(JSON.stringify({failed,selected})).toString('base64url');
      response.writeHead(result.response.status,{'Content-Type':input.stream?'text/event-stream':'application/json',
        'Cache-Control':'no-store','X-Paios-Vision-Attempts':metadata});
      if(result.response.body)for await(const chunk of Readable.fromWeb(result.response.body as import('node:stream/web').ReadableStream))
        if(!response.write(chunk))await once(response,'drain',{signal:controller.signal});
      response.end();return true;
    }
    if(path.endsWith('/executor')){
      check(Object.keys(value).length===1&&(value.tier==='fast'||value.tier==='thorough'),'MODEL_SETTINGS_EXECUTOR_TIER_INVALID');
      result=authority.executorModels(value.tier);
    }
    else if(path.endsWith('/routes')){
      check(Object.keys(value).length===2&&typeof value.profile==='string'&&(value.group==='brain'||value.group==='build'),
        'MODEL_SETTINGS_SERVICE_REQUEST_INVALID');
      result=authority.effectiveRoutes(value.profile,value.group);
    }
    else if(path.endsWith('/usage')){await runtime.recordModelWireAttempt(value);result={recorded:true};}
    else if(path.endsWith('/admission'))result=await runtime.modelUsageAdmission(value);
    else{
      const fields=['environment_id','profile','revision','handle'];
      check(Object.keys(value).length===fields.length&&Object.keys(value).every(key=>fields.includes(key))&&
        value.environment_id===authority.environment_id&&typeof value.profile==='string'&&Number.isSafeInteger(value.revision)&&Number(value.revision)>0,
        'MODEL_SETTINGS_SERVICE_REQUEST_INVALID');
      check(typeof value.handle==='string','MODEL_SETTINGS_SERVICE_REQUEST_INVALID');
      result={key:authority.credential(value as {environment_id:string;profile:string;revision:number;handle:string})};
    }
  }catch(error){
    if(response.headersSent){response.destroy();return true;}
    const known=error instanceof ContractError,code=known?error.code:error instanceof Error&&/^USAGE_[A-Z_]+$/u.test(error.message)?error.message:'MODEL_SETTINGS_SERVICE_FAILED';
    status=known?error.status:code.startsWith('USAGE_')?400:500;result={error:{code}};
  }
  response.writeHead(status,{'Content-Type':'application/json;charset=utf-8','Cache-Control':'no-store'});
  response.end(JSON.stringify(result));return true;
}
