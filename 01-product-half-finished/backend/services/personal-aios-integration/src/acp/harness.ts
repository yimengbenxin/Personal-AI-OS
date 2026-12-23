import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {isAbsolute} from 'node:path';
import {Readable,Writable} from 'node:stream';
import {client,ndJsonStream,PROTOCOL_VERSION,AGENT_METHODS as agent,CLIENT_METHODS as methods,
  type Stream,type PromptRequest,type PromptResponse,type AgentApp,type McpServer,type RequestPermissionResponse} from '@agentclientprotocol/sdk';
import {check,ContractError} from '../contracts.ts';
import {NATIVE_TERMINAL_STATUSES,type AgentHarnessPort,type HarnessMcpBinding,type NativeRun,type NativeRunEvent,
  type NativeApprovalResult,type OwnerConfirmation} from '../harness-contract.ts';

export interface AcpHarnessOptions {
  cwd:string;command?:string;args?:string[];env?:Record<string,string>;connect?:()=>Stream|AgentApp;
  mcp?:HarnessMcpBinding;permission_ttl_ms?:number;
}

export function createAcpHarness(options:AcpHarnessOptions):AgentHarnessPort & {close():Promise<void>} {
  const {cwd,command,args,env,connect,mcp,permission_ttl_ms:ttl=120_000}=options;
  check(typeof cwd==='string'&&isAbsolute(cwd)&&(connect?typeof connect==='function'&&command===undefined:
    typeof command==='string'&&command.trim()&&(args===undefined||Array.isArray(args)&&args.every(arg=>typeof arg==='string')))&&
    Number.isSafeInteger(ttl)&&ttl>0&&ttl<=2147483647,'ACP_OPTIONS_INVALID');
  type Run={
    native:NativeRun;events:NativeRunEvent[];changes:EventEmitter;start?:()=>void;
    resolve?:(choice:'once'|'deny',reason:NativeApprovalResult['reason'],confirmation?:OwnerConfirmation)=>void;
  };
  const runs=new Map<string,Run>(),sessions=new Map<string,Run>(),requests=new Map<string,Promise<Run>>();
  function get(id:string){
    const run=runs.get(id);
    check(run,'ACP_RUN_NOT_FOUND',404);
    return run;
  }
  function emit(run:Run,event:string,fields:Partial<NativeRunEvent>={}){
    const timestamp=Date.now()/1000,seq=run.events.length+1;
    Object.assign(run.native,{seq,updated_at:timestamp});
    if(event==='run.updated')fields.run=structuredClone(run.native);
    run.events.push({event,run_id:run.native.run_id,timestamp,seq,...fields});
    run.changes.emit('update');
  }
  function finish(run:Run,status:string){
    const {native}=run;
    if(NATIVE_TERMINAL_STATUSES.has(native.status))return;
    delete run.start;
    run.resolve?.('deny','interrupted');
    native.status=status;
    sessions.delete(native.session_id!);
    mcp?.revokeRunToken(native.run_id);
    emit(run,'run.'+status);
  }
  const app=client().onNotification(methods.session_update,({params:{sessionId,update}})=>{
    const run=sessions.get(sessionId);
    if(!run)return;
    if(update.sessionUpdate==='agent_message_chunk'&&update.content.type==='text'){
      run.native.output+=update.content.text;
      emit(run,'message.interim',{text:update.content.text});
    }
    if(update.sessionUpdate==='tool_call')emit(run,'tool.started',{tool_call_id:update.toolCallId,public_intent:update.title});
    if(update.sessionUpdate==='tool_call_update'&&(update.status==='completed'||update.status==='failed'))
      emit(run,'tool.completed',{tool_call_id:update.toolCallId,error:update.status==='failed'});
  }).onRequest(methods.session_request_permission,({params,signal})=>{
    const run=sessions.get(params.sessionId);
    if(!run||run.resolve||signal.aborted)return {outcome:{outcome:'cancelled'}};
    const approval=run.native.approval={request_id:randomUUID(),expires_at_ms:Date.now()+ttl,
      question:params.toolCall.title||params.toolCall.toolCallId};
    return new Promise<RequestPermissionResponse>(resolve=>{
      const abort=()=>run.resolve?.('deny','interrupted');
      const timer=setTimeout(()=>run.resolve?.('deny','timeout'),ttl);
      signal.addEventListener('abort',abort,{once:true});
      run.resolve=(choice,reason,confirmation)=>{
        clearTimeout(timer);
        signal.removeEventListener('abort',abort);
        delete run.resolve;
        delete run.native.approval;
        const option=params.options.find(o=>o.kind===(choice==='once'?'allow_once':'reject_once'));
        (run.native.approval_results??=[]).push({...approval,choice,reason,...(confirmation?{confirmation}:{})});
        emit(run,'run.updated');
        resolve({outcome:option&&reason==='resolved'?{outcome:'selected',optionId:option.optionId}:{outcome:'cancelled'}});
      };
      emit(run,'run.updated');
    });
  });
  const child=command?spawn(command,args??[],{cwd,env:env??{},stdio:['pipe','pipe','ignore']}):undefined;
  const exited=child&&new Promise<void>(resolve=>child.once('close',()=>resolve()));
  const target=child?ndJsonStream(Writable.toWeb(child.stdin),Readable.toWeb(child.stdout)):connect!();
  // The SDK declares separate overloads for a wire stream and an in-process agent.
  const connection='readable' in target?app.connect(target):app.connect(target);
  child?.once('error',()=>connection.close());
  const closed=()=>new ContractError('ACP_CONNECTION_CLOSED',503);
  connection.signal.addEventListener('abort',()=>{
    for(const run of sessions.values())finish(run,'failed');
    child?.kill();
  },{once:true});
  let initialized:Promise<boolean>|undefined;
  async function ready(){
    if(connection.signal.aborted)throw closed();
    return initialized??=connection.agent.request(agent.initialize,{protocolVersion:PROTOCOL_VERSION,clientCapabilities:{}})
      .then(response=>response.protocolVersion===PROTOCOL_VERSION,()=>{throw closed();});
  }
  async function create(body:Parameters<AgentHarnessPort['create']>[0],key:string,signal?:AbortSignal){
    check(await ready(),'ACP_CONNECTION_CLOSED',503);
    signal?.throwIfAborted();
    const run_id=randomUUID(),mcpServers:McpServer[]=[];
    const mount=mcp?.mintRunToken({run_id,requested_session_id:body.session_id,idempotency_key:key});
    if(mount)mcpServers.push({name:'platform_ts',type:'http',url:mount.url,headers:[{name:'Authorization',value:'Bearer '+mount.token}]});
    try{
      const {sessionId}=await connection.agent.request(agent.session_new,{cwd,mcpServers},
        signal?{cancellationSignal:signal,stopWaitingOnCancel:true}:{});
      check(!sessions.has(sessionId)&&!connection.signal.aborted,'ACP_CONNECTION_CLOSED',503);
      const native:NativeRun={schema:'paios.harness.v1',run_id,session_id:sessionId,conversation_session_id:body.session_id,status:'running',output:''};
      const run:Run={native,events:[],changes:new EventEmitter(),start(){
        delete run.start;
        const prompt=[body.instructions,body.input].filter(Boolean).map(text=>({type:'text' as const,text}));
        void connection.agent.request<PromptResponse,PromptRequest>(agent.session_prompt,{sessionId,prompt}).then(({stopReason})=>{
          if(!sessions.has(sessionId))return;
          native.turn_exit_reason=stopReason;
          finish(run,stopReason==='cancelled'?'cancelled':stopReason==='end_turn'?'completed':'failed');
        },()=>finish(run,'failed'));
      }};
      runs.set(run_id,run);
      sessions.set(sessionId,run);
      return run;
    }catch(error){
      mcp?.revokeRunToken(run_id);
      if(connection.signal.aborted)throw closed();
      throw error;
    }
  }
  return {
    ready,
    async create(body,key,signal,scope){
      const prior=requests.get(key);
      const pending=prior??create(body,key,signal).catch(error=>{requests.delete(key);throw error;});
      requests.set(key,pending);
      const run=await pending;
      // Admission commits the run binding before subscribing. No MCP tool can execute before then.
      if(!scope||!mcp)run.start?.();
      return {...structuredClone(run.native),replayed:!!prior};
    },
    async status(id){
      const run=get(id);
      run.start?.();
      return structuredClone(run.native);
    },
    async cancel(id){
      const run=get(id);
      if(!NATIVE_TERMINAL_STATUSES.has(run.native.status)){
        finish(run,'cancelled');
        await connection.agent.notify(agent.session_cancel,{sessionId:run.native.session_id!});
      }
      return structuredClone(run.native);
    },
    async amendRun(){return 'not_running';},
    async approve(id,request,choice,_scope,confirmation){
      const run=get(id);
      check(run.resolve&&run.native.approval?.request_id===request&&run.native.approval.expires_at_ms>Date.now(),'ACP_APPROVAL_NOT_FOUND',404);
      const confirmed=confirmation&&{...confirmation,confirmed_at:new Date().toISOString()};
      run.resolve(choice,'resolved',confirmed);
      return confirmed;
    },
    async events(id,onEvent,signal,after=-1){
      const run=get(id);
      run.start?.();
      let index=Math.max(0,after);
      while(!signal?.aborted){
        if(index<run.events.length)await onEvent(structuredClone(run.events[index++]!));
        else if(NATIVE_TERMINAL_STATUSES.has(run.native.status))return;
        else await once(run.changes,'update',{signal}).catch(error=>{if(!signal?.aborted)throw error;});
      }
    },
    async close(){
      connection.close();
      await exited;
      requests.clear();
      runs.clear();
    }
  };
}
