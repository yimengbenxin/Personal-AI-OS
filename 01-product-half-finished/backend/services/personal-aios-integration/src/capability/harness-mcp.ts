import {randomBytes,randomUUID} from 'node:crypto';
import {CallToolRequestSchema,InitializeRequestSchema,JSONRPCRequestSchema,LATEST_PROTOCOL_VERSION,SUPPORTED_PROTOCOL_VERSIONS} from '@modelcontextprotocol/sdk/types.js';
import {check,ContractError,digest} from '../contracts.ts';
import type {HarnessMcpTokenRequest} from '../harness-contract.ts';
import type {PersonalAIOSRuntime} from '../runtime.ts';
import {publicReceipt} from './renderer.ts';
import {rejected,to_mcp_result} from '../../../../../../capability/sdk/ts/receipt.ts';
import type {GatewayCall,GatewayDecision} from './gateway.ts';
import {mcpIdentity} from './packages.ts';
import type {createTSMcpHost} from './ts/host.ts';

export interface HarnessDesktopMcpPort {
  tools():Array<{name:string;description?:string;inputSchema:Record<string,unknown>;[key:string]:unknown}>;
  callTool(name:string,args:Record<string,unknown>,extra:{requestId:string;signal:AbortSignal;principal_id:string}):Promise<Record<string,unknown>>;
}

// Undo the TS host's wire additions on the argument object and its alternatives.
function businessSchema(schema:Record<string,any>){
  delete schema.properties?._context;
  delete schema.properties?.owner_requested;
  if(schema.maxProperties!==undefined)schema.maxProperties-=2;
  for(const key of ['oneOf','anyOf','allOf'])for(const branch of schema[key]??[])businessSchema(branch);
}

export function createHarnessMcpGateway(runtime:PersonalAIOSRuntime,tsPackages:ReturnType<typeof createTSMcpHost>,getDesktopMcp?:()=>HarnessDesktopMcpPort|undefined){
  const tokens=new Map<string,HarnessMcpTokenRequest & {expires:number}>();
  return {
    mintRunToken(request:HarnessMcpTokenRequest,baseUrl:string){
      const token='paios_hmcp_'+randomBytes(32).toString('hex');
      tokens.set(token,{...request,expires:Date.now()+3_600_000});
      return {url:new URL('/internal/harness/mcp',baseUrl).href,token};
    },
    revokeRunToken(runId:string){
      for(const [key,tok] of tokens)if(tok.run_id===runId)tokens.delete(key);
    },
    close(){tokens.clear();},
    async handle(authorization:string|undefined,read:()=>Promise<Record<string,unknown>>,signal?:AbortSignal){
      const authenticate=()=>{
        const tok=authorization?.startsWith('Bearer ')?tokens.get(authorization.slice(7)):undefined;
        check(tok&&tok.expires>Date.now(),'HARNESS_MCP_AUTHENTICATION_REQUIRED',401);
        return tok;
      };
      const {run_id,requested_session_id,idempotency_key}=authenticate();
      const body=await read(),{method,id}=body;
      authenticate();
      const entry=runtime.admission.findHarnessRun(run_id,requested_session_id,idempotency_key);
      check(entry,'HARNESS_RUN_NOT_ACTIVE',403);
      const reply=(result:unknown)=>({jsonrpc:'2.0',id,result});
      if(id===undefined)return;
      check(JSONRPCRequestSchema.safeParse(body).success,'HARNESS_MCP_REQUEST_INVALID');
      if(method==='initialize'){
        const init=InitializeRequestSchema.safeParse(body);
        check(init.success,'HARNESS_MCP_REQUEST_INVALID');
        const {protocolVersion}=init.data.params;
        return reply({protocolVersion:SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)?protocolVersion:LATEST_PROTOCOL_VERSION,
          capabilities:{tools:{}},serverInfo:{name:'platform_ts',version:'1.0.0'}});
      }
      if(method==='ping')return reply({});
      const desktop=getDesktopMcp?.(),gateway=runtime.capabilityGateway;
      const enabled=(server:string,name:string)=>gateway.resolve(mcpIdentity(server,name))?.tool.name===name;
      if(method==='tools/list'){
        const binding=await runtime.harnessGatewayBinding(entry);
        const tsTools=gateway.modelTools(binding,tsPackages.tools());
        for(const tool of tsTools)businessSchema(tool.inputSchema);
        const tsNames=new Set(tsTools.map(tool=>tool.name));
        const candidates=(desktop?.tools()??[]).filter(tool=>enabled('desktop',tool.name))
          .map(tool=>({name:mcpIdentity('desktop',tool.name),tool}));
        const desktopTools=gateway.modelTools(binding,candidates).map(({tool})=>{
          check(!tsNames.has(tool.name),'HARNESS_MCP_TOOL_CONFLICT',500);
          const copy=structuredClone(tool);
          delete (copy.inputSchema.properties as Record<string,unknown>|undefined)?.owner_requested;
          return copy;
        });
        return reply({tools:[...tsTools,...desktopTools]});
      }
      if(method!=='tools/call')return {jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}};
      check(entry.record.run_id===run_id,'HARNESS_RUN_NOT_ACTIVE',403);
      const parsed=CallToolRequestSchema.safeParse(body);
      check(parsed.success,'HARNESS_MCP_CALL_INVALID');
      const {name,arguments:input}=parsed.data.params;
      const {_context,owner_requested,...args}=input??{};
      const server=enabled('platform_ts',name)?'platform_ts':desktop&&enabled('desktop',name)?'desktop':undefined;
      check(server,'CAPABILITY_TOOL_NOT_ENABLED',404);
      const tool_name=mcpIdentity(server,name);
      const tool_call_id=randomUUID(),session_id=entry.record.session_id;
      const call:GatewayCall={session_id,task_id:run_id,turn_id:run_id,tool_call_id,api_request_id:tool_call_id,tool_name,args};
      const hook={entry,is_child:false,child_id:null},profile=entry.native_binding.profile;
      const decision=await runtime.capabilityCallForEntry('decide',call,profile,hook) as GatewayDecision;
      if(decision.action!=='allow'&&decision.action!=='modify'){
        const text='message' in decision?decision.message:decision.action;
        const owner={principal_id:entry.d.principal_id,run_id};
        const blocked={...call,status:'blocked',error_message:text};
        try{await runtime.capabilityCallForEntry('receipt',blocked,profile,hook);}
        catch(error){
          // The normal receipt path refuses out-of-scope results. Only record the gateway's own denial.
          if(!(error instanceof ContractError&&error.code==='CAPABILITY_SCOPE_DENIED'))throw error;
          await gateway.ledger.admit(owner,blocked,
            rejected({status:{reason_code:'CAPABILITY_PRE_DISPATCH_BLOCKED'}}));
        }
        const callId=digest([call.task_id,call.tool_call_id]);
        const recorded=(await gateway.ledger.current(owner)).find(row=>row.call_id===callId);
        if(decision.action==='block'&&recorded&&(recorded.phase==='waiting'||recorded.preparation_result))
          return reply(to_mcp_result(publicReceipt(recorded.receipt)));
        return reply({isError:true,content:[{type:'text',text}]});
      }
      const effective=decision.action==='modify'?decision.args:args;
      let result;
      try{
        authenticate();
        result=await runtime.admission.harnessCall.run({entry,call},()=>server==='desktop'?
          desktop!.callTool(name,effective,{requestId:tool_call_id,signal:signal??new AbortController().signal,principal_id:entry.d.principal_id}):
          tsPackages.callTool(name,{...effective,_context:{run_id,session_id,tool_call_id}}));
        return reply(result);
      }finally{
        await runtime.capabilityCallForEntry('receipt',{...call,args:effective,result,...(result?{}:{status:'error'})},profile,hook);
      }
    }
  };
}
