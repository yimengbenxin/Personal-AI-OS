import {canonical,check,digest} from './contracts.ts';
import type {NativeProfile} from './owner-authority.ts';

/** Platform execution identity. Facts are supplied only by authenticated admission hooks. */
export interface ExecutionIdentity {
  principal_id:string;profile:NativeProfile;run_id:string;child_id:string|null;task_id:string|null;
  tool_call_id:string;tool_name:string|null;lineage:readonly string[];
  source_lineage:readonly {processed_event_id:string;raw_ref:string}[];
}

export type ExecutionIdentityKey=Pick<ExecutionIdentity,'principal_id'|'profile'|'run_id'|'child_id'|'tool_call_id'>;
export interface ExecutionIdentityPort {
  executionKey(facts:ExecutionIdentityKey):string;
  executionRequest(facts:ExecutionIdentityKey):string;
  issueExecutionIdentity(facts:ExecutionIdentity,input?:Record<string,unknown>):ExecutionIdentity;
  withExecutionIdentity<T>(facts:ExecutionIdentity,input:Record<string,unknown>,work:()=>Promise<T>):Promise<T>;
  beginExecutionIdentity(facts:ExecutionIdentity,request:Record<string,unknown>):void;
  finishExecutionIdentity(facts:ExecutionIdentity,input?:Record<string,unknown>):void;
  releaseExecutionIdentity(facts:ExecutionIdentity):void;
  releaseExecutionTask(principal:string,profile:NativeProfile,run:string,task:string):void;
}

export class ExecutionIdentityAuthority implements ExecutionIdentityPort {
  private readonly executionIdentities=new Map<string,{identity:ExecutionIdentity;input?:string;request?:string;users:number;preparing:number;retained:boolean}>();
  executionKey(facts:ExecutionIdentityKey):string {
    return digest([facts.principal_id,facts.profile,facts.run_id,facts.child_id,facts.tool_call_id]);
  }
  executionRequest(facts:ExecutionIdentityKey):string {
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
}
