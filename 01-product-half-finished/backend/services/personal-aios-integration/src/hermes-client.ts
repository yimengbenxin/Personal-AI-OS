import Ajv2020Module from 'ajv/dist/2020.js';
import {createHmac} from 'node:crypto';
import type {NativeProfile,NativeRunBinding} from './owner-authority.ts';
import {readFileSync} from 'node:fs';
import { check, ContractError, sha256, canonical, digest, principalAttribution, type ProcessedEvent } from './contracts.ts';
import type {StructuredVisionRequest} from './visual/models.ts';
import {childExportSchema} from '../../../../../capability/contracts/index.ts';

export type ModelSourceContext = {kind:'call';principal_id:string;device_id:string;call_id:string;continuity:string;raw_ref:string;archive_revision:string}|
  {kind:'capture';raw_ref:string;archive_revision:string;principal_id:string;device_id:string};
export type ModelExecutionContext = {run_id:string;session_id:string}|ModelSourceContext;

/** Kernel execution identity. Facts are supplied only by authenticated admission hooks. */
export interface ExecutionIdentity {
  principal_id:string;profile:NativeProfile;run_id:string;child_id:string|null;task_id:string|null;
  tool_call_id:string;tool_name:string|null;lineage:readonly string[];
  source_lineage:readonly {processed_event_id:string;raw_ref:string}[];
}

export interface NativeRun {
  run_id: string; session_id?: string; conversation_session_id?: string; status: string; output?: string; replayed?: boolean; turn_exit_reason?: string;
  platform_session_id?:string;
  schema?: 'hermes.run.v2'; shape_sha256?: string; profile_home?: string;
  updated_at?:number; seq?:number; activity_events?:NativeRunEvent[];
  approval?: NativeApproval; approval_results?: NativeApprovalResult[];
  native_final_response?: NativeFinalResponse | null; native_final_response_error?: unknown;
}
export interface NativeApproval {request_id:string;question:string;expires_at_ms:number}
export interface OwnerConfirmation {confirmation_id:string;confirmed_by:string;surface:{device_id:string;device_type:string};confirmed_at:string}
export interface NativeApprovalResult extends NativeApproval {confirmation?:OwnerConfirmation;choice:'once'|'deny';reason:'resolved'|'timeout'|'interrupted'|'session_closed'|'notify_failed'}
export interface NativeFinalResponse {
  schema: 'hermes.final-response.v1'; run_id: string; session_id: string; turn_id: string;
  message_id: number; sha256: string; phase: 'final_buffer'; after_tool_call_id: string | null; after_tool_name: string | null;
  last_tool_message_id: number | null; previous_message_id: number | null; previous_message_role: string | null;
}
// The fields we read, compiled once. Unknown Hermes fields are dropped, never rejected, so an upstream addition does not break runs.
const shape=JSON.parse(readFileSync(new URL('./native-run.shape.schema.json',import.meta.url),'utf8'));
export const NATIVE_RUN_SHAPE_SHA256='f32838886f0daee3c6509de2e4b47a656faab398d9044d32565fc3491ee944f5';
export {NATIVE_SCOPE_TOOLS as NATIVE_RUN_SCOPE_TOOLS} from './capability/scope.ts';
const ajv=new Ajv2020Module.default({strict:true,allErrors:false,removeAdditional:true});
ajv.addSchema(shape).addSchema(childExportSchema);
const runShape=ajv.getSchema(shape.$id+'#/$defs/run')!;
const proofShape=ajv.getSchema(shape.$id+'#/$defs/proof')!;
const childExportShape=ajv.getSchema(childExportSchema.$id+'#/$defs/exportResponse')!;
const childObservationShape=ajv.getSchema(childExportSchema.$id+'#/$defs/observeResponse')!;
export interface NativeConsumerScope {conversation_session_id: string; profile_home?: string; profile?:NativeProfile}
export type ChildExportCursor={segment:number;after_id:number|null};
export type ChildExportPage={state:'ok';started_at:string;messages:{segment:string;message:Record<string,unknown>}[];
  attachments:{path:string;data_base64:string}[];next:ChildExportCursor|null}|
  {state:'missing'|'active'|'too_large'|'native_unavailable'|'attachment_unavailable'};
export type NativeChildObservation={state:'ok';active:boolean;session:'present'|'missing'}|{state:'native_unavailable'};
export interface ChildExporter {
  exportChild(grant:string,cursor:ChildExportCursor|null,budget:number,scope:NativeConsumerScope):Promise<ChildExportPage>;
  observeChild(grant:string,scope:NativeConsumerScope,signal?:AbortSignal):Promise<NativeChildObservation>;
}
export function deriveNativeProfileKey(rootKey:string,profile:NativeProfile):string {
  check(['default','yimi-guest','yimi-uncertain','yimi-care','yimi-build'].includes(profile),'NATIVE_PROFILE_INVALID');
  return profile==='default'?rootKey:createHmac('sha256',rootKey).update(`paios.hermes.profile.v1:${profile}`).digest('hex');
}
export interface NativeRunEvent {
  event:string;run_id:string;timestamp:number;seq?:number;run?:NativeRun;activity_events?:NativeRunEvent[];
  requested_seq?:number;oldest_retained_seq?:number;
  text?:string;subagent_id?:string;parent_id?:string|null;child_session_id?:string;goal?:string;status?:string;error?:boolean;
  tool_call_id?:string;public_intent?:string;progress?:number;total?:number;
  exit_reason?:string;outcome?:'succeeded'|'partial'|'failed'|'cancelled';outcome_reason?:string;
}
function validateNativeEvent(event:NativeRunEvent,runId:string,maximumBytes:number):void {
  check(event!==null&&typeof event==='object'&&event.run_id===runId&&typeof event.event==='string'&&typeof event.timestamp==='number'&&Number.isFinite(event.timestamp),'HERMES_PROGRESS_BINDING_INVALID',502);
  if(event.event.startsWith('tool.')){
    check(event.tool_call_id===undefined&&['tool.started','tool.completed'].includes(event.event)||
      typeof event.tool_call_id==='string'&&event.tool_call_id.length>0,'HERMES_TOOL_BINDING_INVALID',502);
    if(event.event==='tool.started'&&event.public_intent!==undefined)check(typeof event.public_intent==='string','HERMES_PUBLIC_INTENT_INVALID',502);
  }
  if(event.event==='tool.progress'||event.event==='subagent.progress'&&(event.progress!==undefined||event.total!==undefined))
    check(typeof event.progress==='number'&&Number.isFinite(event.progress)&&event.progress>=0&&
      (event.total===undefined||typeof event.total==='number'&&Number.isFinite(event.total)&&event.total>=0),'HERMES_TOOL_PROGRESS_INVALID',502);
  if(event.event==='message.interim'){
    check(typeof event.text==='string' && event.text.length<=maximumBytes,'HERMES_PROGRESS_TEXT_INVALID',502);
  }
  if(event.event.startsWith('subagent.'))check(typeof event.subagent_id==='string'&&
    (event.event!=='subagent.start'||typeof event.goal==='string')&&
    (event.event!=='subagent.complete'||['completed','failed','error','timeout','interrupted'].includes(event.status!)),
    'HERMES_SUBAGENT_EVENT_INVALID',502);
  if(event.outcome!==undefined)check(event.event==='subagent.complete'&&['succeeded','partial','failed','cancelled'].includes(event.outcome)&&
    typeof event.outcome_reason==='string'&&(['partial','failed'].includes(event.outcome)?event.outcome_reason.trim().length>0:true),
    'HERMES_SUBAGENT_OUTCOME_INVALID',502);
}
export function decodeNativeRun(value: unknown, profile?: string, expectedRun?: string, expectedConversation?: string): NativeRun {
  const native=structuredClone(value) as NativeRun;
  check(runShape(native) && (profile===undefined || native.profile_home===profile),'HERMES_NATIVE_RUN_VERSION_OR_SCOPE_INVALID',502);
  check(expectedRun===undefined || native.run_id===expectedRun,'HERMES_NATIVE_RUN_BINDING_INVALID',502);
  if(expectedConversation!==undefined){
    check(expectedConversation.length>0&&expectedConversation.length<=512,'NATIVE_CONVERSATION_SCOPE_UNAVAILABLE',502);
    if(native.conversation_session_id!==undefined)
      check(native.conversation_session_id===expectedConversation,'NATIVE_CONVERSATION_SCOPE_MISMATCH',502);
    native.platform_session_id=expectedConversation;
  }
  if ('native_final_response_error' in native && (typeof native.native_final_response_error!=='string' || !native.native_final_response_error))
    native.native_final_response_error='NATIVE_FINAL_RESPONSE_BINDING_MISMATCH';
  if (native.native_final_response!==undefined && native.native_final_response!==null && !native.native_final_response_error) {
    const proof=native.native_final_response;
    if (!proofShape(proof) || proof.run_id!==native.run_id || proof.session_id!==native.session_id ||
        typeof native.output!=='string' || proof.sha256!==sha256(native.output))
      native.native_final_response_error='NATIVE_FINAL_RESPONSE_BINDING_MISMATCH';
  }
  for(const event of native.activity_events??[])validateNativeEvent(event,native.run_id,Number.MAX_SAFE_INTEGER);
  return native;
}
// The original Client is the qualification owner; inject raw fetch responses below it.
export type NativeClient = HermesClient;
export interface Reminder {id:string;text:string;fire_at:string}
export interface CallIntent {stop:boolean;guests:'allow'|'revoke'|'unchanged';directed?:boolean;hangup?:boolean}
export class NativeNotAcceptedError extends ContractError {
  readonly nativeCode: 'gateway_draining' | 'rate_limit_exceeded';
  readonly retryAfterMs: number;
  constructor(code: 'gateway_draining' | 'rate_limit_exceeded', retryAfterMs = 0) {
    super(`HERMES_NOT_ACCEPTED_${code}`, code === 'gateway_draining' ? 503 : 429);
    check(Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0 && retryAfterMs <= 2147483647, 'INVALID_RETRY_AFTER');
    this.nativeCode = code; this.retryAfterMs = retryAfterMs;
  }
}
// An explicit native run field is required; legacy transcript IDs cannot grant a scope.
/** Native statuses that end a run. Admission and output both read this one set, so every run admission finishes is sealable. */
export const NATIVE_TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed','failed','cancelled','canceled','interrupted','expired']);
export function nativeConversationSession(native: NativeRun): string {
  if(native.platform_session_id!==undefined){
    check(typeof native.platform_session_id==='string'&&native.platform_session_id.length>0&&native.platform_session_id.length<=512,
      'NATIVE_CONVERSATION_SCOPE_UNAVAILABLE',502);
    return native.platform_session_id;
  }
  check(typeof native.conversation_session_id === 'string' && native.conversation_session_id.length > 0 &&
    native.conversation_session_id.length <= 512, 'NATIVE_CONVERSATION_SCOPE_UNAVAILABLE', 502);
  check(typeof native.session_id === 'string' && native.session_id.length > 0 && native.session_id.length <= 512,
    'NATIVE_TRANSCRIPT_IDENTITY_UNAVAILABLE', 502);
  return native.conversation_session_id;
}
const HISTORY_READ_BYTES = 2 * 1024 * 1024;
// HTTP conversion only. Logical identities, admission and side effects belong to their authorities.
export class HermesClient {
  private readonly executionIdentities=new Map<string,{identity:ExecutionIdentity;input?:string;request?:string;users:number;preparing:number;retained:boolean}>();
  executionKey(facts:Pick<ExecutionIdentity,'principal_id'|'profile'|'run_id'|'child_id'|'tool_call_id'>):string {
    return digest([facts.principal_id,facts.profile,facts.run_id,facts.child_id,facts.tool_call_id]);
  }
  executionRequest(facts:Pick<ExecutionIdentity,'principal_id'|'profile'|'run_id'|'child_id'|'tool_call_id'>):string {
    const request=this.executionIdentities.get(this.executionKey(facts))?.request;
    check(request!==undefined,'EXECUTION_IDENTITY_REQUIRED',409);
    return request;
  }
  issueExecutionIdentity(facts:ExecutionIdentity,input?:Record<string,unknown>):ExecutionIdentity {
    const {principal_id,profile,run_id,child_id,task_id,tool_call_id,tool_name,lineage,source_lineage}=facts;
    const issued={principal_id,profile,run_id,child_id,task_id,tool_call_id,tool_name,lineage,source_lineage};
    const held=this.executionIdentities.get(this.executionKey(issued));
    if(held){
      check(canonical(held.identity)===canonical({...issued,tool_name:issued.tool_name??held.identity.tool_name})&&(input===undefined||held.input===undefined||held.input===canonical(input)),
        'EXECUTION_IDENTITY_CONFLICT',409);return held.identity;
    }
    return Object.freeze({...issued,lineage:Object.freeze([...lineage]),
      source_lineage:Object.freeze(source_lineage.map(source=>Object.freeze({...source})))});
  }
  async withExecutionIdentity<T>(facts:ExecutionIdentity,input:Record<string,unknown>,work:()=>Promise<T>):Promise<T>{
    check(facts.tool_name!==null,'EXECUTION_TOOL_IDENTITY_REQUIRED',403);
    const identity=this.issueExecutionIdentity(facts,input),key=this.executionKey(identity);
    const claim=this.executionIdentities.get(key)??{identity,input:canonical(input),users:0,preparing:0,retained:false};
    claim.input??=canonical(input);claim.users++;this.executionIdentities.set(key,claim);
    try{return await work();}finally{if(--claim.users===0&&!claim.preparing&&!claim.retained)this.executionIdentities.delete(key);}
  }
  beginExecutionIdentity(facts:ExecutionIdentity,request:Record<string,unknown>):void {
    const identity=this.issueExecutionIdentity(facts),key=this.executionKey(identity);
    const requestInput=canonical(request);
    const claim=this.executionIdentities.get(key)??{identity,request:requestInput,users:0,preparing:0,retained:false};
    check(claim.request===undefined||claim.request===requestInput,'EXECUTION_IDENTITY_CONFLICT',409);
    claim.request=requestInput;claim.preparing++;this.executionIdentities.set(key,claim);
  }
  finishExecutionIdentity(facts:ExecutionIdentity,input?:Record<string,unknown>):void {
    const key=this.executionKey(facts),claim=this.executionIdentities.get(key)!;
    try {
      if(input!==undefined){
        const business=canonical(input);
        check(claim.input===undefined||claim.input===business,'EXECUTION_IDENTITY_CONFLICT',409);
        claim.input=business;claim.retained=true;
      }
    } finally {if(!--claim.preparing&&!claim.users&&!claim.retained)this.executionIdentities.delete(key);}
  }
  releaseExecutionIdentity(facts:ExecutionIdentity):void {
    this.issueExecutionIdentity(facts);
    const key=this.executionKey(facts),claim=this.executionIdentities.get(key);
    if(claim){claim.retained=false;if(!claim.users&&!claim.preparing)this.executionIdentities.delete(key);}
  }
  releaseExecutionTask(principal:string,profile:NativeProfile,run:string,task:string):void {
    for(const claim of this.executionIdentities.values())if(claim.identity.principal_id===principal&&claim.identity.profile===profile&&
      claim.identity.run_id===run&&claim.identity.task_id===task)this.releaseExecutionIdentity(claim.identity);
  }
  get hookProfile():string {return this.profile??'default';}
  private readonly baseUrl: string; private readonly token: string; private readonly timeoutMs: number; private readonly profile: string | undefined; private readonly maximumBytes: number; private readonly fetcher: typeof fetch;
  constructor(baseUrl: string, token: string, timeoutMs: number, maximumBytes: number, profile?: string, fetcher: typeof fetch = fetch) {
    const url = new URL(baseUrl);
    check(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname), 'HERMES_LOOPBACK_REQUIRED');
    check(token.length >= 24 && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 &&
      Number.isSafeInteger(maximumBytes) && maximumBytes > 0, 'INVALID_HERMES_CONFIG');
    this.profile = profile; this.maximumBytes = maximumBytes; this.fetcher=fetcher;
    this.baseUrl = baseUrl.replace(/\/$/u, ''); this.token = token; this.timeoutMs = timeoutMs;
  }
  routeTarget(profile:NativeProfile='default'):{prefix:string;profile_home?:string;api_key:string} {
    const api_key=deriveNativeProfileKey(this.token,profile);
    check(profile==='default'||this.profile!==undefined,'NATIVE_PROFILE_HOME_REQUIRED');
    return {prefix:profile==='default'?'':`/p/${profile}`,...(this.profile?{profile_home:profile==='default'?this.profile:`${this.profile.replace(/\/$/u,'')}/profiles/${profile}`}:{ }),api_key};
  }
  consumerScope(binding:NativeRunBinding):NativeConsumerScope {
    const target=this.routeTarget(binding.profile);
    check(binding.profile_home===target.profile_home,'NATIVE_PROFILE_BINDING_CONFLICT',503);
    return {conversation_session_id:binding.requested_session_id,profile:binding.profile,...(binding.profile_home?{profile_home:binding.profile_home}:{})};
  }
  /** Authenticated package host operations use the same native transports, including live channel adapters. */
  async capability(operation:string,body:unknown,signal?:AbortSignal):Promise<any>{
    const response=await this.fetcher(`${this.baseUrl}/v1/paios/capability/${operation}`,{method:'POST',redirect:'error',
      headers:{Authorization:`Bearer ${this.token}`,'Content-Type':'application/json'},body:JSON.stringify(body),
      signal:AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(this.timeoutMs)])});
    const result=await this.responseJSON(response,Math.max(this.maximumBytes,4<<20),'HERMES_CAPABILITY');
    const code=(result as {error?:{code?:string}}|null)?.error?.code;
    if(!response.ok&&response.status>=400&&response.status<500&&
      (code==='SEND_RECIPIENT_UNRESOLVED'||code==='SEND_RECIPIENT_AMBIGUOUS'))
      throw new ContractError(code,response.status);
    check(response.ok,`HERMES_HTTP_${response.status}`,response.status);return result;
  }
  async analyzeVision(bytes: Buffer, prompt: string | StructuredVisionRequest, signal?: AbortSignal, context?:ModelExecutionContext): Promise<string> {
    const response = await this.fetcher(`${this.baseUrl}/v1/paios/vision`, {
      method: 'POST', redirect: 'error',
      headers: {Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({image_url: `data:image/jpeg;base64,${bytes.toString('base64')}`,
        ...(typeof prompt==='string'?{prompt}:prompt),...(context?('kind' in context?{source_context:context}:{_model_context:context}):{})}),
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(this.timeoutMs)])
    });
    const text = await this.responseText(response, this.maximumBytes, 'HERMES_VISION');
    check(response.ok, `HERMES_HTTP_${response.status}`, response.status);
    return text;
  }
  async classifyCall(text:string,signal?:AbortSignal,context?:ModelExecutionContext):Promise<CallIntent> {
    check(typeof text==='string' && text.length>=1 && text.length<=4000,'INVALID_CALL_INTENT_REQUEST');
    const response=await this.fetcher(`${this.baseUrl}/v1/paios/call-intent`,{method:'POST',redirect:'error',
      headers:{Authorization:`Bearer ${this.token}`,'Content-Type':'application/json'},body:JSON.stringify({text,...(context?('kind' in context?{source_context:context}:{_model_context:context}):{})}),
      signal:AbortSignal.any([...(signal ? [signal] : []),AbortSignal.timeout(Math.min(this.timeoutMs,3000))])});
    const payload=await this.responseJSON(response,this.maximumBytes,'HERMES_CALL_INTENT');
    check(response.ok,`HERMES_HTTP_${response.status}`,response.status);
    check(payload!==null && typeof payload==='object' && !Array.isArray(payload) &&
      Object.keys(payload).length===4 && 'directed' in payload && typeof payload.directed==='boolean' &&
      'hangup' in payload && typeof payload.hangup==='boolean' && (!payload.hangup||payload.directed) && 'stop' in payload && typeof payload.stop==='boolean' &&
      'guests' in payload && ['allow','revoke','unchanged'].includes(payload.guests as string),'HERMES_CALL_INTENT_INVALID',502);
    return payload as CallIntent;
  }
  async auxiliary(messages:{role:'system'|'user';content:string}[],context:ModelExecutionContext):Promise<string> {
    const response=await this.fetcher(`${this.baseUrl}/v1/paios/auxiliary`,{method:'POST',redirect:'error',
      headers:{Authorization:`Bearer ${this.token}`,'Content-Type':'application/json'},
      body:JSON.stringify({messages,...('kind' in context?{source_context:context}:{_model_context:context})}),
      signal:AbortSignal.timeout(this.timeoutMs)});
    const payload=await this.responseJSON(response,this.maximumBytes,'HERMES_AUXILIARY') as {text?:unknown};
    check(response.ok,`HERMES_HTTP_${response.status}`,response.status);
    check(typeof payload?.text==='string','HERMES_AUXILIARY_INVALID',502);return payload.text;
  }
  async mirrorCallTurn(d:ProcessedEvent,session:string,signal?:AbortSignal):Promise<string> {
    const turn=d.content.app_event as {kind?:unknown;user?:unknown;assistant?:unknown};
    check(principalAttribution(d)==='owner_call_turn' && turn?.kind==='voice_turn' && typeof turn.user==='string' &&
      typeof turn.assistant==='string','INVALID_FRONT_TURN');
    const response=await this.fetcher(`${this.baseUrl}/v1/paios/front-turn`,{method:'POST',redirect:'error',
      headers:{Authorization:`Bearer ${this.token}`,'Content-Type':'application/json'},
      body:JSON.stringify({session_id:session,processed_event_id:d.processed_event_id,input:JSON.stringify(d),captured_at:d.captured_at}),
      signal:AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(this.timeoutMs)])});
    const payload=await this.responseJSON(response,this.maximumBytes,'HERMES_FRONT_TURN') as {processed_event_id?:unknown;session_id?:unknown};
    check(response.ok,`HERMES_HTTP_${response.status}`,response.status);
    check(payload.processed_event_id===d.processed_event_id && typeof payload.session_id==='string' && payload.session_id.length>0,
      'HERMES_FRONT_TURN_BINDING_INVALID',502);
    return payload.session_id;
  }
  async searchCall(query:string,signal?:AbortSignal):Promise<unknown> {
    check(typeof query==='string' && query.trim().length>=1 && query.length<=4000,'INVALID_FRONT_SEARCH_REQUEST');
    const response=await this.fetcher(`${this.baseUrl}/v1/paios/front-search`,{method:'POST',redirect:'error',
      headers:{Authorization:`Bearer ${this.token}`,'Content-Type':'application/json'},body:JSON.stringify({query}),
      signal:AbortSignal.any([...(signal ? [signal] : []),AbortSignal.timeout(this.timeoutMs)])});
    const payload=await this.responseJSON(response,this.maximumBytes,'HERMES_FRONT_SEARCH');
    check(response.ok,`HERMES_HTTP_${response.status}`,response.status);
    return payload;
  }
  async progress(runId:string,onText:(text:string)=>void,signal?:AbortSignal):Promise<void> {
    return this.events(runId,event=>{if(event.event==='message.interim'&&event.text?.trim())onText(event.text);},signal);
  }
  async events(runId:string,onEvent:(event:NativeRunEvent)=>void|Promise<void>,signal?:AbortSignal,afterSeq=-1,scope?:NativeConsumerScope):Promise<void> {
    let lastSeq=afterSeq;
    const target=this.routeTarget(scope?.profile);
    const response=await this.fetcher(`${this.baseUrl}${target.prefix}/v1/runs/${encodeURIComponent(runId)}/events?last_seq=${afterSeq}`,{
      headers:{Authorization:`Bearer ${target.api_key}`,'X-Hermes-Run-Contract':'hermes.run.v2'},redirect:'error',
      ...(signal?{signal}:{})});
    check(response.ok,`HERMES_HTTP_${response.status}`,response.status);
    check(response.headers.get('content-type')?.split(';')[0]==='text/event-stream' && response.body,
      'HERMES_PROGRESS_STREAM_REQUIRED',502);
    const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let pending='';
    const consume=async(frame:string):Promise<boolean>=>{
      const data=frame.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
      if(!data)return false;
      const event=JSON.parse(data) as NativeRunEvent;
      check(event.run_id===runId && typeof event.event==='string','HERMES_PROGRESS_BINDING_INVALID',502);
      if(scope){
        if(event.event==='replay.truncated'){
          check(Number.isSafeInteger(event.oldest_retained_seq)&&event.oldest_retained_seq!>afterSeq+1&&
            event.requested_seq===afterSeq,'HERMES_PROGRESS_SEQUENCE_INVALID',502);
          if(event.oldest_retained_seq!<=lastSeq+1)return false;
          validateNativeEvent(event,runId,this.maximumBytes);await onEvent(event);lastSeq=event.oldest_retained_seq!-1;return false;
        }
        check(Number.isSafeInteger(event.seq)&&event.seq!>=0,'HERMES_PROGRESS_SEQUENCE_INVALID',502);
        if(event.event==='run.snapshot')check(event.seq!>=lastSeq,'HERMES_PROGRESS_SEQUENCE_INVALID',502);
        else {if(event.seq!<=lastSeq)return false;check(event.seq===lastSeq+1,'HERMES_PROGRESS_SEQUENCE_GAP',502);}
        lastSeq=event.seq!;
      }
      if(event.event==='run.snapshot'||event.event==='run.updated')
        event.run=decodeNativeRun(event.run,scope?.profile_home??target.profile_home,runId,scope?.conversation_session_id);
      if(event.event==='run.snapshot'){
        check(Array.isArray(event.activity_events),'HERMES_ACTIVITY_SNAPSHOT_INVALID',502);
        for(const current of event.activity_events!)validateNativeEvent(current,runId,this.maximumBytes);
      }
      validateNativeEvent(event,runId,this.maximumBytes);
      await onEvent(event);
      return event.run ? NATIVE_TERMINAL_STATUSES.has(event.run.status) : event.event.startsWith('run.') && NATIVE_TERMINAL_STATUSES.has(event.event.slice(4));
    };
    try {
      while(true){
        const part=await reader.read();pending=(pending+decoder.decode(part.value,{stream:!part.done})).replace(/\r\n/gu,'\n');
        let end:number;
        while((end=pending.indexOf('\n\n'))>=0){
          const frame=pending.slice(0,end);pending=pending.slice(end+2);
          check(Buffer.byteLength(frame)<=this.maximumBytes,'HERMES_PROGRESS_TOO_LARGE',502);
          if(await consume(frame))return;
        }
        check(Buffer.byteLength(pending)<=this.maximumBytes,'HERMES_PROGRESS_TOO_LARGE',502);
        if(part.done){check(!pending.trim() || pending.trim().startsWith(':'),'HERMES_PROGRESS_TRUNCATED',502);return;}
      }
    } finally {await reader.cancel().catch(()=>undefined);reader.releaseLock();}
  }
  // One byte-counted body reader, independent of Content-Length.
  private async responseText(response: Response, maximumBytes: number, scope = 'HERMES_RESPONSE'): Promise<string> {
    check(response.body, `${scope}_BODY_REQUIRED`, response.ok ? 502 : response.status);
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
    try {
      while (true) {
        const part = await reader.read(); if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > maximumBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ContractError(`${scope}_TOO_LARGE`, response.ok ? 502 : response.status);
        }
        chunks.push(part.value);
      }
    } finally {reader.releaseLock();}
    try {return new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks));}
    catch {throw new ContractError(response.ok ? 'HERMES_INVALID_RESPONSE' : `HERMES_HTTP_${response.status}`,
      response.ok ? 502 : response.status);}
  }
  private async responseJSON(response: Response, maximumBytes: number, scope = 'HERMES_RESPONSE'): Promise<unknown> {
    const text = await this.responseText(response, maximumBytes, scope);
    try {return JSON.parse(text);}
    catch {throw new ContractError(response.ok ? 'HERMES_INVALID_RESPONSE' : `HERMES_HTTP_${response.status}`,
      response.ok ? 502 : response.status);}
  }
  private async request(path: string, method = 'GET', body?: unknown, key?: string, signal?: AbortSignal, expectedRun?: string, scope?: NativeConsumerScope): Promise<NativeRun> {
    const target=this.routeTarget(scope?.profile);
    check(scope?.profile_home===undefined||target.profile_home===scope.profile_home,'NATIVE_PROFILE_BINDING_CONFLICT');
    const headers: Record<string,string> = {Authorization: `Bearer ${target.api_key}`, 'Content-Type': 'application/json', 'X-Hermes-Run-Contract':'hermes.run.v2'};
    if (key !== undefined) headers['Idempotency-Key'] = key;
    const response = await this.fetcher(`${this.baseUrl}${target.prefix}${path}`, {method, headers, redirect: 'error',
      ...(body === undefined ? {} : {body: JSON.stringify(body)}), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs)});
    const payload = await this.responseJSON(response, method === 'GET' ? Infinity : this.maximumBytes);
    if (!response.ok) {
      // Only these fixed-native pre-run refusals prove this transport was not accepted.
      if (path === '/v1/runs' && method === 'POST' &&
          response.headers.get('content-type')?.split(';')[0]?.trim() === 'application/json') {
        const code = payload && typeof payload === 'object' && 'error' in payload &&
          payload.error && typeof payload.error === 'object' && 'code' in payload.error ? payload.error.code : undefined;
        if ((response.status === 503 && code === 'gateway_draining') ||
            (response.status === 429 && code === 'rate_limit_exceeded')) {
          const retry = response.headers.get('retry-after');
          const ms = retry === null ? 0 : /^\d+$/u.test(retry) ? Number(retry) * 1000 : NaN;
          check(Number.isSafeInteger(ms) && ms >= 0 && ms <= 2147483647, 'HERMES_INVALID_RETRY_AFTER', response.status);
          throw new NativeNotAcceptedError(code, ms);
        }
      }
      throw new ContractError(`HERMES_HTTP_${response.status}`, response.status);
    }
    return decodeNativeRun(payload, scope?.profile_home ?? target.profile_home, expectedRun, scope?.conversation_session_id);
  }
  // One authenticated transport/configured-runtime probe; this does not execute a model or certify its output.
  async ready(maximumBytes: number): Promise<boolean> {
    check(Number.isSafeInteger(maximumBytes) && maximumBytes > 0, 'INVALID_READINESS_BUDGET');
    const response = await this.fetcher(`${this.baseUrl}/health/detailed`, {headers: {Authorization: `Bearer ${this.token}`},
      redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs)});
    const payload = await this.responseJSON(response, maximumBytes, 'HERMES_READINESS') as {platform?: unknown; readiness?: {checks?: {
      session_store?: {status?: unknown}; model?: {status?: unknown};
    }}};
    check(response.ok, `HERMES_HTTP_${response.status}`, response.status);
    return payload.platform === 'hermes-agent' && payload.readiness?.checks?.session_store?.status === 'ok' &&
      payload.readiness.checks.model?.status === 'ok';
  }
  async create(body: {input: string; instructions: string; session_id: string; turn_budget?: 'background'},
    key: string, signal?: AbortSignal, scope?:NativeConsumerScope): Promise<NativeRun> {
    return this.request('/v1/runs','POST',body,key,signal,undefined,scope??{conversation_session_id:body.session_id});
  }
  status(runId: string, scope?: NativeConsumerScope,signal?:AbortSignal): Promise<NativeRun> { return this.request(`/v1/runs/${encodeURIComponent(runId)}`, 'GET', undefined, undefined, signal, runId, scope); }
  cancel(runId: string, scope?: NativeConsumerScope): Promise<NativeRun> { return this.request(`/v1/runs/${encodeURIComponent(runId)}/stop`, 'POST', {}, undefined, undefined, runId, scope); }
  async approve(runId:string,requestId:string,choice:'once'|'deny',scope:NativeConsumerScope,confirmation?:Omit<OwnerConfirmation,'confirmed_at'>):Promise<OwnerConfirmation|undefined> {
    // Check the current native binding before answering; the producer owns the winning answer and timeout.
    const run=await this.status(runId,scope);
    check(run.approval?.request_id===requestId,'NATIVE_APPROVAL_NOT_PENDING',409);
    const target=this.routeTarget(scope.profile);
    const response=await this.fetcher(`${this.baseUrl}${target.prefix}/v1/runs/${encodeURIComponent(runId)}/approval`,{
      method:'POST',headers:{Authorization:`Bearer ${target.api_key}`,'Content-Type':'application/json','X-Hermes-Run-Contract':'hermes.run.v2'},redirect:'error',
      body:JSON.stringify({request_id:requestId,choice,...(confirmation?{confirmation}:{})}),signal:AbortSignal.timeout(this.timeoutMs)});
    const result=await this.responseJSON(response,this.maximumBytes) as {object?:unknown;run_id?:unknown;request_id?:unknown;choice?:unknown;confirmation?:OwnerConfirmation};
    check(response.ok,`HERMES_HTTP_${response.status}`,response.status);
    check(result.object==='hermes.run.approval_response'&&result.run_id===runId&&result.request_id===requestId&&result.choice===choice,
      'NATIVE_APPROVAL_RESPONSE_INVALID',502);
    if(confirmation)check(result.confirmation?.confirmation_id===confirmation.confirmation_id&&
      result.confirmation.confirmed_by===confirmation.confirmed_by&&
      result.confirmation.surface?.device_id===confirmation.surface.device_id&&
      result.confirmation.surface.device_type===confirmation.surface.device_type&&
      typeof result.confirmation.confirmed_at==='string'&&Number.isFinite(Date.parse(result.confirmation.confirmed_at)),
      'NATIVE_APPROVAL_RESPONSE_INVALID',502);
    return result.confirmation;
  }
  async reminders(principal:string,signal?:AbortSignal):Promise<Reminder[]> {
    const page=await this.read(`/personal-aios/reminders?principal_id=${encodeURIComponent(principal)}`,signal) as {reminders?:unknown};
    check(Array.isArray(page.reminders)&&page.reminders.every(r=>r&&typeof r.id==='string'&&typeof r.text==='string'&&
      typeof r.fire_at==='string'&&Number.isFinite(Date.parse(r.fire_at))),'HERMES_REMINDERS_INVALID',502);
    return page.reminders;
  }
  /** L4 reads for cross-terminal context projections: the native session store's most recently active sessions,
   *  and one session's latest messages. Read-only; their own byte budget (messages carry tool results). */
  async sessions(limit: number, signal?: AbortSignal, scope?:NativeConsumerScope): Promise<{id: string}[]> {
    const page = await this.read(`/api/sessions?limit=${Math.max(1, Math.min(50, Math.trunc(limit)))}`, signal,scope) as {data?: unknown};
    check(Array.isArray(page?.data), 'HERMES_INVALID_RESPONSE', 502);
    return (page.data as {id?: unknown;_lineage_root_id?:unknown}[]).filter(s => typeof s?.id === 'string')
      .map(s => ({id: typeof s._lineage_root_id==='string'?s._lineage_root_id:s.id as string}));
  }
  async session(sessionId:string,scope?:NativeConsumerScope):Promise<{id:string;ended_at:number|null;end_reason:string|null}> {
    const page=await this.read(`/v1/paios/sessions/${encodeURIComponent(sessionId)}/state`,undefined,scope) as {session?:{id:string;ended_at:number|null;end_reason:string|null}};
    check(typeof page.session?.id==='string'&&(page.session.ended_at===null||typeof page.session.ended_at==='number'&&Number.isFinite(page.session.ended_at)),
      'HERMES_SESSION_STATE_INVALID',502);
    return page.session;
  }
  private async childRequest(grant:string,fields:Record<string,unknown>,budget:number,scope:NativeConsumerScope,signal?:AbortSignal):Promise<unknown> {
    const target=this.routeTarget(scope.profile);
    check(scope.profile_home===target.profile_home,'NATIVE_PROFILE_BINDING_CONFLICT');
    try{
      const response=await this.fetcher(`${this.baseUrl}${target.prefix}/v1/paios/child-export`,{method:'POST',redirect:'error',
        headers:{Authorization:`Bearer ${target.api_key}`,'Content-Type':'application/json'},
        body:JSON.stringify({grant,...fields}),signal:AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(this.timeoutMs)])});
      if(response.status>=500){await response.body?.cancel();return {state:'native_unavailable'};}
      check(response.ok,`HERMES_HTTP_${response.status}`,response.status);
      return await this.responseJSON(response,budget,'HERMES_HISTORY');
    }
    catch(error){if(error instanceof TypeError||error instanceof DOMException&&['TimeoutError','AbortError'].includes(error.name))
      return {state:'native_unavailable'};throw error;}
  }
  async observeChild(grant:string,scope:NativeConsumerScope,signal?:AbortSignal):Promise<NativeChildObservation> {
    const observation=await this.childRequest(grant,{},1024,scope,signal) as NativeChildObservation;
    check(childObservationShape(observation),'NATIVE_OBSERVATION_INVALID',502);
    return observation;
  }
  async exportChild(grant:string,cursor:ChildExportCursor|null,budget:number,scope:NativeConsumerScope):Promise<ChildExportPage> {
    check(Number.isSafeInteger(budget),'NATIVE_EXPORT_BUDGET_INVALID');
    budget=Math.min(budget,HISTORY_READ_BYTES);
    if(budget<Buffer.byteLength('{"state":"ok","started_at":"","messages":[],"attachments":[],"next":null}'))return {state:'too_large'};
    const page=await this.childRequest(grant,{cursor,budget},budget,scope) as ChildExportPage;
    check(childExportShape(page),'NATIVE_EXPORT_INVALID',502);
    return page;
  }
  async messages(sessionId: string, limit: number, signal?: AbortSignal, offset = 0, scope?:NativeConsumerScope, includeCompacted = false): Promise<{role: string; id?:unknown; display_kind?:unknown; content?: unknown; timestamp?: unknown; tool_calls?: unknown; tool_name?: unknown; tool_call_id?: unknown; finish_reason?: unknown}[]> {
    const page = await this.read(`/api/sessions/${encodeURIComponent(sessionId)}/messages?order=latest&limit=${Math.max(1, Math.min(200, Math.trunc(limit)))}${offset ? `&offset=${Math.trunc(offset)}` : ''}${includeCompacted ? '&include_compacted=true' : ''}`, signal,scope) as {data?: unknown};
    check(Array.isArray(page?.data), 'HERMES_INVALID_RESPONSE', 502);
    return (page.data as {role?: unknown}[]).filter(m => typeof m?.role === 'string') as {role: string}[];
  }
  async completion(sessionId:string,unit:string,scope:NativeConsumerScope,signal?:AbortSignal):Promise<{id:number;timestamp:number}|undefined> {
    for(let offset=0;;offset+=200){
      const page=await this.messages(sessionId,200,signal,offset,scope,true);
      const row=page.find(message=>message.role==='user'&&message.display_kind==='async_delegation_complete'&&
        typeof message.content==='string'&&new RegExp(`^\\[ASYNC DELEGATION (?:BATCH )?COMPLETE — ${unit}\\]`).test(message.content));
      if(row){
        check(typeof row.id==='number'&&typeof row.timestamp==='number','NATIVE_COMPLETION_ROW_INVALID',502);
        return {id:row.id,timestamp:row.timestamp};
      }
      if(page.length<200)return undefined;
    }
  }
  private async read(path: string, signal?: AbortSignal,scope?:NativeConsumerScope): Promise<unknown> {
    const target=this.routeTarget(scope?.profile);
    check(scope?.profile_home===undefined||scope.profile_home===target.profile_home,'NATIVE_PROFILE_BINDING_CONFLICT');
    const response = await this.fetcher(`${this.baseUrl}${target.prefix}${path}`, {headers: {Authorization: `Bearer ${target.api_key}`}, redirect: 'error',
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(this.timeoutMs)])});
    const payload = await this.responseJSON(response, HISTORY_READ_BYTES, 'HERMES_HISTORY');
    check(response.ok, `HERMES_HTTP_${response.status}`, response.status);
    return payload;
  }
}
