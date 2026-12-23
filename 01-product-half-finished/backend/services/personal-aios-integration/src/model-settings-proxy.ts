import {createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {check,ContractError,isIdentifier} from './contracts.ts';
import {readBody} from './http-body.ts';
import {modelDestinationTransport,validateModelDestination} from './model-settings-destination.ts';
import {extractChatCompletionUsage} from './model-settings-tasks.ts';
import {buildModelWireAttempt,classifyUpstreamFailure,expandModelRoutes,isRetryableUpstreamStatus,
  shapeProtocolRequest,type TextModelProtocol} from './model-settings-vision.ts';
import type {PersonalAIOSRuntime} from './runtime.ts';

export function deriveModelProxyKey(serviceToken:string):string {
  check(serviceToken.length>=24,'MODEL_SETTINGS_SERVICE_AUTH_REQUIRED',401);
  return 'paios-mp-'+createHmac('sha256',serviceToken).update('paios-model-proxy-v1').digest('hex');
}

type Payload=Record<string,unknown>;
export function extractProtocolUsage(protocol:TextModelProtocol,source:{stream:boolean;bodyText?:string;ssePayloads?:Payload[]}){
  if(!source.stream)return extractChatCompletionUsage(source.bodyText?JSON.parse(source.bodyText)?.usage:undefined);
  let usage:object={};
  for(const event of source.ssePayloads??[]){
    let report=event.usage;
    if(protocol==='anthropic_messages'){
      if(event.type==='message_start')report=(event.message as Payload)?.usage;
      else if(event.type!=='message_delta')continue;
    }else if(protocol==='codex_responses'&&(event.type==='response.completed'||event.type==='response.incomplete'))
      report=(event.response as Payload)?.usage??report;
    if(report&&typeof report==='object')usage=protocol==='anthropic_messages'?{...usage,...report}:report;
  }
  return extractChatCompletionUsage(usage);
}

export async function handleModelProxyHttp(request:IncomingMessage,response:ServerResponse,runtime:PersonalAIOSRuntime,
  serviceToken:string,maxBytes:number,onBodyRead?:()=>void):Promise<boolean>{
  const path=new URL(request.url??'/','http://localhost').pathname;
  if(!path.startsWith('/internal/model-proxy/'))return false;
  const controller=new AbortController(),{signal}=controller,headers=request.headers;
  response.once('close',()=>{if(!response.writableFinished)controller.abort();});
  const json={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'};
  try{
    let profile:string,role:string,run_id:string,session_id:string,protocol:TextModelProtocol,input:Payload;
    try{
      const expected=Buffer.from(deriveModelProxyKey(serviceToken));
      const authorized=[headers.authorization?.match(/^Bearer (.+)$/iu)?.[1],headers['x-api-key']].some(value=>{
        if(typeof value!=='string')return false;
        const supplied=Buffer.from(value);
        return supplied.length===expected.length&&timingSafeEqual(supplied,expected);
      });
      check(authorized,'MODEL_SETTINGS_SERVICE_AUTH_REQUIRED',401);
      check(request.method==='POST','METHOD_NOT_ALLOWED',405);
      const match=path.match(/^\/internal\/model-proxy\/([^/]+)\/([^/]+)\/(?:runs\/([^/]+)\/([^/]+)\/)?(?:v1\/)?(chat\/completions|responses|messages)$/u);
      check(match,'ROUTE_NOT_FOUND',404);
      profile=match[1]!;role=match[2]!;
      let pathRun=match[3],pathSession=match[4];
      try{if(pathRun){pathRun=decodeURIComponent(pathRun);pathSession=decodeURIComponent(pathSession!);}}
      catch{throw new ContractError('INVALID_REQUEST_URL');}
      const run=headers['x-paios-run-id'],session=headers['x-paios-session-id'];
      check(!pathRun||((run===undefined||run===pathRun)&&(session===undefined||session===pathSession)),'MODEL_PROXY_CONTEXT_CONFLICT',400);
      const runId=pathRun??run,sessionId=pathSession??session;
      check(isIdentifier(runId)&&isIdentifier(sessionId),'MODEL_PROXY_ADMISSION_REQUIRED',403);
      run_id=runId;session_id=sessionId;
      protocol=match[5]==='responses'?'codex_responses':match[5]==='messages'?'anthropic_messages':'chat_completions';
      const bytes=await readBody(request,maxBytes);
      try{input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
      catch{throw new ContractError('INVALID_REQUEST_JSON');}
      check(input&&typeof input==='object'&&!Array.isArray(input),'REQUEST_OBJECT_REQUIRED');
    }finally{onBodyRead?.();}

    const authority=runtime.modelSettingsAuthority;
    check(authority,'MODEL_SETTINGS_UNAVAILABLE',503);
    const {groups}=authority.read(),environment=authority.environment_id;
    const group=(['brain','build'] as const).find(name=>{
      const roles=authority.readRevision(groups[name].effective).snapshot.roles;
      return roles.some(r=>r.profile===profile&&r.id===role&&r.activation_boundary===name+'_idle'&&!r.disabled&&!r.read_only);
    });
    check(group,'MODEL_PROXY_ROLE_DENIED',403);
    const revision=groups[group].effective,context={environment,profile,run_id,session_id};
    const decision=await runtime.modelUsageAdmission({...context,role:['brain','delegation','cron'].includes(role)?role:group});
    if(!decision.allowed){
      response.writeHead(409,json).end(JSON.stringify({error:{code:'MODEL_USAGE_PAUSED',...decision}}));return true;
    }
    const resolution=authority.resolve(environment,profile,role,revision);
    check(!resolution.disabled&&resolution.provider&&resolution.model_id,'MODEL_PROXY_UNAVAILABLE',409);
    check(resolution.provider.wire_protocol===protocol,'MODEL_PROXY_PROTOCOL_UNSUPPORTED',409);
    const request_id=randomUUID(),stream=input.stream===true;
    for(const route of expandModelRoutes(resolution)){
      const provider=route.provider!;
      if(provider.wire_protocol!==protocol)continue;
      if(signal.aborted)return true;
      const key=route.credential_handle?authority.credential({environment_id:environment,profile,revision,handle:route.credential_handle}):'';
      const {url,headers:outgoing,body,max_tokens,reasoning_effort,thinking}=shapeProtocolRequest(protocol,input,route,key,
        {session:session_id,incomingHeaders:headers,allowPassthroughFields:true});
      const attempt=buildModelWireAttempt({...context,revision,role,route,request_id,max_tokens,reasoning_effort,thinking});
      const start=performance.now();
      let upstream:Response;
      try{
        const addresses=await validateModelDestination(provider);
        signal.throwIfAborted();
        upstream=await modelDestinationTransport.request(url,{method:'POST',headers:outgoing,body:JSON.stringify(body),signal},
          addresses,provider.egress_proxy);
      }catch(error){
        if(error instanceof ContractError&&error.code!=='MODEL_SETTINGS_DESTINATION_UNRESOLVED')throw error;
        if(signal.aborted){await runtime.recordModelWireAttempt({...attempt,status:'cancelled'});return true;}
        await runtime.recordModelWireAttempt({...attempt,status:'failed',fallback_reason:'provider_error'});
        continue;
      }
      if(!upstream.ok){
        await runtime.recordModelWireAttempt({...attempt,status:'failed',fallback_reason:classifyUpstreamFailure(upstream.status)});
        if(isRetryableUpstreamStatus(upstream.status)){await upstream.body?.cancel();continue;}
      }
      const reader=upstream.body?.getReader(),cancel=()=>{void reader?.cancel();};
      signal.addEventListener('abort',cancel,{once:true});
      try{
        signal.throwIfAborted();
        response.writeHead(upstream.status,!upstream.ok?json:{...json,...(stream?{'Content-Type':'text/event-stream; charset=utf-8'}:{}),
          'X-Paios-Model-Provider':provider.id,'X-Paios-Model-Id':route.model_id!});
        response.flushHeaders();
        const decoder=new TextDecoder(),ssePayloads:Payload[]=[],chunks:Uint8Array[]=[];
        let pending='',skipping=false,size=0,first_chunk_ms:number|undefined;
        while(reader){
          const {done,value}=await reader.read();
          if(!done){
            if(!value.length)continue;
            first_chunk_ms??=Math.floor(performance.now()-start);
            if(!response.write(value))await once(response,'drain',{signal});
            if(!upstream.ok)continue;
          }
          if(stream){
            const lines=(pending+(done?'\n':decoder.decode(value,{stream:true}))).split('\n');
            pending=lines.pop()!;
            for(const line of lines){
              if(skipping){skipping=false;continue;}
              if(!line.startsWith('data:'))continue;
              const data=line.slice(5).trim();
              if(!data.startsWith('{'))continue;
              const {type,usage,message,response:result}=JSON.parse(data);
              if(usage||message?.usage||result?.usage)
                ssePayloads.push({type,usage,message:{usage:message?.usage},response:{usage:result?.usage}});
            }
            if(skipping||pending.length>maxBytes){pending='';skipping=true;}
          }else if(!done){
            size+=value.length;
            if(size<=maxBytes)chunks.push(value);
          }
          if(done)break;
        }
        signal.throwIfAborted();
        if(upstream.ok){
          const usage=extractProtocolUsage(protocol,stream?{stream,ssePayloads}:{stream,bodyText:size<=maxBytes?Buffer.concat(chunks).toString():''});
          await runtime.recordModelWireAttempt({...attempt,status:'completed',first_chunk_ms,...usage});
        }
        response.end();
      }catch{
        if(upstream.ok)await runtime.recordModelWireAttempt({...attempt,status:signal.aborted?'cancelled':'failed'});
        response.destroy();
      }finally{signal.removeEventListener('abort',cancel);}
      return true;
    }
    throw new ContractError('MODEL_PROXY_ROUTES_EXHAUSTED',503);
  }catch(error){
    if(response.headersSent||signal.aborted){response.destroy();return true;}
    const known=error instanceof ContractError;
    response.writeHead(known?error.status:500,json).end(JSON.stringify({error:{code:known?error.code:'MODEL_PROXY_FAILED'}}));
    return true;
  }
}
