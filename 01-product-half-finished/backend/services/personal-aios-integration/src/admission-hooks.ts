import AjvModule from 'ajv/dist/2020.js';
import {readFileSync} from 'node:fs';
import {canonical, check, digest, sha256} from './contracts.ts';
import type {StoragePort} from './memory/storage-entry.ts';
import type {NativeProfile} from './owner-authority.ts';
import {runWorkId,workerWorkId,type WorkRecord,type WorkRecords} from './work-record.ts';

const schema=JSON.parse(readFileSync(new URL('../../../../../capability/contracts/hermes-hook-input.v1.schema.json',import.meta.url),'utf8'));
const valid=new AjvModule.default({strict:false}).compile(schema);
const namespace='admission-hooks';
const TERMINAL_SPAWN_FAILURE_STATUSES=new Set(['blocked','error','failed','timeout','timed_out','cancelled','rejected']);
const ROOT_FOLDED_KINDS=new Set(['root','root_run','root_terminal']);
const CHILD_FOLDED_KINDS=new Set(['child','child_archive','stop_intent','stop','completion','native_completion','completion_end','interrupt_end']);
const FOLDED_KINDS=new Set([...ROOT_FOLDED_KINDS,...CHILD_FOLDED_KINDS]);
type Fields=Record<string,any>;
interface Row {started_at?:string;ended_at?:string;kind:string;profile:string;owner?:string;owners?:string[];session?:string;task?:string;turn?:string;child?:string;parent?:string;parent_known?:true;input?:string;tools?:Record<string,any>[];call?:string;request?:string|null;tool?:string;action?:string;args?:string;status?:string;count?:number;units?:string[];amendments?:string[];members?:Record<string,string[]>;monitored?:true;root?:ChildRoot;archive?:ChildArchiveOutcome}
export interface WorkerEvidence {child_id:string;child_session_id:string;parent_child_id?:string;started_at?:string;state:'live'|'unknown'|'terminal';stop_requested_ref?:string;end_ref?:string;ended_at?:string}
export interface ChildRoot {principal_id:string;root_raw_ref:string;root_session_id:string;root_native_session_id:string;processed_event_id:string;native_profile:NativeProfile}
export type ChildArchiveOutcome={status:'archived';raw_ref:string;archive_revision:string;payload_sha256:string}|
  {status:'too_large'|'source_missing'|'attachment_unavailable'};
export type HookChildFact={kind:'stop_intent'}|{kind:'stop'}|{kind:'completion';session:string;status:string}|
  {kind:'native_completion';status:string;ended_at?:string}|{kind:'completion_end';request:string}|{kind:'interrupt_end';turn:string;task:string};
function toHookFact(row:Row):HookChildFact {
  if(row.kind==='stop_intent')return {kind:'stop_intent'};
  if(row.kind==='stop')return {kind:'stop'};
  if(row.kind==='completion')return {kind:'completion',session:row.session!,status:row.status!};
  if(row.kind==='native_completion')return {kind:'native_completion',status:row.status!,...(row.ended_at!==undefined?{ended_at:row.ended_at}:{})};
  if(row.kind==='completion_end')return {kind:'completion_end',request:row.request as string};
  return {kind:'interrupt_end',turn:row.turn!,task:row.task!};
}
const fromHookFact=(profile:string,owner:string,child:string,fact:HookChildFact):Row=>({...fact,profile,owner,child});
const archiveEnded=(outcome?:ChildArchiveOutcome):boolean=>outcome!==undefined&&
  ['archived','too_large','source_missing','attachment_unavailable'].includes(outcome.status);
export interface ChildRelation extends ChildRoot {owner:string;root_run_id?:string;root_terminal:boolean;parent_terminal:boolean;child_id:string;parent_id:string|null;
  child_session_id:string;started_at?:string;ended_at?:string;state:WorkerEvidence['state'];terminal_status?:string;
  event_id:string;raw_ref:string;ancestor_raw_refs:string[];ancestry_complete:boolean;archive?:ChildArchiveOutcome}
export interface PublicCall {session_id:string;task_id:string;turn_id:string}
/** Durable correlation evidence and child relations owned by RunAdmission. */
export class AdmissionHooks {
  private rows=new Map<string,Row>();
  private roots=new Map<string,Row>();
  private children=new Map<string,Map<string,Row>>();
  private refs=new Map<string,{owner:string;child?:string}[]>();
  private pending=new Set<string>();
  private evidence=new Map<string,Map<string,Row>>();
  private mirrored=new Set<string>();
  private ready:Promise<void>|undefined;
  private mutation:Promise<unknown>=Promise.resolve();
  private readonly storage:StoragePort;
  private readonly profile:string;
  private readonly work:(()=>Promise<WorkRecords|undefined>)|undefined;
  constructor(storage:StoragePort,profile:string,work?:()=>Promise<WorkRecords|undefined>) {this.storage=storage;this.profile=profile;this.work=work;}
  private resolveWork():Promise<WorkRecords|undefined> {return this.work?this.work():Promise.resolve(undefined);}
  private own<T>(work:()=>Promise<T>):Promise<T>{
    const result=this.mutation.then(async()=>{await this.load();return work();});
    this.mutation=result.catch(()=>undefined);return result;
  }
  private hydrateWorkRecord(record:WorkRecord){
    if(record.kind==='run'&&record.job_id.startsWith('run:')){
      const owner=record.job_id.slice(4);
      if(record.child_root){
        const key=digest([this.profile,'root',owner]);
        this.rows.set(key,{kind:'root',profile:this.profile,owner,root:record.child_root});this.mirrored.add(key);
      }
      if(record.hook_root_run_id!==undefined){
        const key=digest([this.profile,'root_run',owner]);
        this.rows.set(key,{kind:'root_run',profile:this.profile,owner,request:record.hook_root_run_id});this.mirrored.add(key);
      }
      if(record.hook_root_terminal!==undefined){
        const key=digest([this.profile,'root_terminal',owner]);
        this.rows.set(key,{kind:'root_terminal',profile:this.profile,owner,status:record.hook_root_terminal});this.mirrored.add(key);
      }
    }else if(record.kind==='worker'&&record.doer?.kind==='native_child'&&record.hook_owner&&record.child_session_id){
      const owner=record.hook_owner,child=record.doer.id,childKey=digest([this.profile,'child',child]);
      this.rows.set(childKey,{kind:'child',profile:this.profile,owner,session:record.child_session_id,child,
        ...(record.parent_child_id?{parent:record.parent_child_id}:{}),
        ...(record.started_at?{started_at:record.started_at}:{}),
        ...(record.parent_known?{parent_known:true as const}:{})});
      this.mirrored.add(childKey);
      if(record.child_archive){
        const archiveKey=digest([this.profile,'child_archive',child]);
        this.rows.set(archiveKey,{kind:'child_archive',profile:this.profile,owner,child,archive:record.child_archive});
        this.mirrored.add(archiveKey);
      }
      for(const [factKey,fact] of Object.entries(record.hook_facts??{})){
        this.rows.set(factKey,fromHookFact(this.profile,owner,child,fact));this.mirrored.add(factKey);
      }
    }
  }
  private load(){return this.ready??=(async()=>{
    this.rows.clear();this.roots.clear();this.children.clear();this.refs.clear();
    this.pending.clear();this.evidence.clear();this.mirrored.clear();
    const work=await this.resolveWork();
    if(work)for(const record of work.listByHookProfile(this.profile))this.hydrateWorkRecord(record);
    const toBackfill:Row[]=[];
    for(const key of await this.storage.list(namespace)){
      const row=JSON.parse(new TextDecoder().decode(await this.storage.read(namespace,key))) as Row;
      if(row.profile!==this.profile)continue;
      if(FOLDED_KINDS.has(row.kind)){
        if(this.rows.has(key))continue;
        this.rows.set(key,row);toBackfill.push(row);
      }else this.rows.set(key,row);
    }
    for(const [key,row] of this.rows)this.index(row,key);
    for(const row of this.all('child_archive'))if(archiveEnded(row.archive))this.pending.delete(row.child!);
    if(work&&!work.readOnly&&toBackfill.length)this.backfill(work,toBackfill);
  })().catch(error=>{this.ready=undefined;throw error;});}
  private refKey(principal:string,ref:string){return JSON.stringify([principal,ref]);}
  private childRefs(root:ChildRoot,child:string){
    const event_id=`agent-run:${digest([root.root_raw_ref,child])}`;
    return {event_id,raw_ref:`l5:${digest({principal_id:root.principal_id,event_id})}`};
  }
  private indexRef(principal:string,ref:string,target:{owner:string;child?:string}){
    const key=this.refKey(principal,ref),targets=this.refs.get(key)??[];
    if(!targets.some(item=>item.owner===target.owner&&item.child===target.child))targets.push(target);
    this.refs.set(key,targets);
  }
  private index(row:Row,key?:string){
    const owner=row.owner!;
    if(row.kind==='root'){
      this.roots.set(owner,row);this.indexRef(row.root!.principal_id,row.root!.root_raw_ref,{owner});
      for(const child of this.children.get(owner)?.values()??[])this.index(child);
    }else if(row.kind==='child'){
      let children=this.children.get(owner);if(!children)this.children.set(owner,children=new Map());
      children.set(row.child!,row);
      if(!archiveEnded(this.rows.get(digest([this.profile,'child_archive',row.child]))?.archive))this.pending.add(row.child!);
      const root=this.roots.get(owner)?.root;
      if(root)this.indexRef(root.principal_id,this.childRefs(root,row.child!).raw_ref,{owner,child:row.child!});
    }else if(key&&row.owner&&row.child&&['completion','native_completion','stop','interrupt_end','completion_end'].includes(row.kind)){
      const identity=JSON.stringify([row.owner,row.child]);let facts=this.evidence.get(identity);
      if(!facts)this.evidence.set(identity,facts=new Map());facts.set(key,row);
    }
  }
  private facts(owner:string,child:string){return [...this.evidence.get(JSON.stringify([owner,child]))?.values()??[]];}
  private ownerContext(work:WorkRecords,owner:string):{principal_id:string;origin_processed_event_id:string;session_id:string}|undefined {
    const root=this.roots.get(owner)?.root;
    if(root)return {principal_id:root.principal_id,origin_processed_event_id:root.processed_event_id,session_id:root.root_session_id};
    const run=work.getByWorkId(runWorkId(owner));
    if(run?.kind==='run'&&run.origin_processed_event_id&&run.session_id)
      return {principal_id:run.principal_id,origin_processed_event_id:run.origin_processed_event_id,session_id:run.session_id};
    return undefined;
  }
  private assertProfileAllowed(work:WorkRecords,row:Row){
    if(ROOT_FOLDED_KINDS.has(row.kind)){
      const prior=work.getByWorkId(runWorkId(row.owner!));
      check(prior?.hook_profile===undefined||prior.hook_profile===this.profile,'CAPABILITY_HOOK_BINDING_CONFLICT',409);
    }else if(CHILD_FOLDED_KINDS.has(row.kind)){
      const ctx=this.ownerContext(work,row.owner!);if(!ctx)return;
      const prior=work.get(ctx.principal_id,workerWorkId(ctx.principal_id,ctx.origin_processed_event_id,row.child!));
      check(prior?.hook_profile===undefined||prior.hook_profile===this.profile,'CAPABILITY_HOOK_BINDING_CONFLICT',409);
    }
  }
  private mirrorRoot(work:WorkRecords,owner:string){
    const ctx=this.ownerContext(work,owner);if(!ctx)return;
    const rootKey=digest([this.profile,'root',owner]),runKey=digest([this.profile,'root_run',owner]),termKey=digest([this.profile,'root_terminal',owner]);
    const rootRow=this.rows.get(rootKey),runRow=this.rows.get(runKey),termRow=this.rows.get(termKey);
    if(!rootRow&&!runRow&&!termRow)return;
    const prior=work.getByWorkId(runWorkId(owner));
    check(prior?.hook_profile===undefined||prior.hook_profile===this.profile,'CAPABILITY_HOOK_BINDING_CONFLICT',409);
    check(!prior||prior.principal_id===ctx.principal_id,'WORK_RECORD_IDENTITY_CONFLICT',409);
    work.put({
      principal_id:ctx.principal_id,job_id:runWorkId(owner),kind:'run',
      origin_processed_event_id:ctx.origin_processed_event_id,session_id:ctx.session_id,hook_profile:this.profile,
      ...(rootRow?.root?{child_root:rootRow.root}:{}),
      ...(typeof runRow?.request==='string'?{hook_root_run_id:runRow.request}:{}),
      ...(termRow?.status!==undefined?{hook_root_terminal:termRow.status}:{}),
    });
    if(rootRow)this.mirrored.add(rootKey);
    if(runRow)this.mirrored.add(runKey);
    if(termRow)this.mirrored.add(termKey);
  }
  private mirrorWorker(work:WorkRecords,owner:string,childId:string){
    const ctx=this.ownerContext(work,owner),childRow=this.children.get(owner)?.get(childId);
    if(!ctx||!childRow)return;
    const wid=workerWorkId(ctx.principal_id,ctx.origin_processed_event_id,childId);
    const prior=work.get(ctx.principal_id,wid);
    check(prior?.hook_profile===undefined||prior.hook_profile===this.profile,'CAPABILITY_HOOK_BINDING_CONFLICT',409);
    const facts:Record<string,HookChildFact>={...prior?.hook_facts};
    const mirroredKeys=[digest([this.profile,'child',childId])];
    for(const [key,row] of this.evidence.get(JSON.stringify([owner,childId]))??[]){facts[key]=toHookFact(row);mirroredKeys.push(key);}
    const stopIntentKey=digest([this.profile,'stop_intent',childId]),stopIntent=this.rows.get(stopIntentKey);
    if(stopIntent?.kind==='stop_intent'&&stopIntent.owner===owner&&stopIntent.child===childId){facts[stopIntentKey]=toHookFact(stopIntent);mirroredKeys.push(stopIntentKey);}
    const archiveKey=digest([this.profile,'child_archive',childId]),archiveRow=this.rows.get(archiveKey);
    const archive=archiveRow?.kind==='child_archive'&&archiveRow.owner===owner?archiveRow.archive:undefined;
    if(archive)mirroredKeys.push(archiveKey);
    const evidence=this.workerEvidence(owner,childRow);
    work.put({
      principal_id:ctx.principal_id,job_id:wid,kind:'worker',
      origin_processed_event_id:ctx.origin_processed_event_id,session_id:ctx.session_id,
      parent_work_id:runWorkId(owner),doer:{kind:'native_child',id:childId},
      hook_profile:this.profile,hook_owner:owner,child_session_id:childRow.session!,
      ...(childRow.parent?{parent_child_id:childRow.parent}:{}),
      ...(childRow.started_at?{started_at:childRow.started_at}:{}),
      ...(childRow.parent_known?{parent_known:true as const}:{}),
      ...(archive?{child_archive:archive}:{}),
      ...(Object.keys(facts).length?{hook_facts:facts}:{}),
      worker_state:prior?.end_ref||prior?.end_refs?.length?'terminal':evidence.state,
      ...(evidence.stop_requested_ref?{stop_requested_ref:evidence.stop_requested_ref}:{}),
      ...(evidence.end_ref?{end_ref:evidence.end_ref}:{}),
      ...(evidence.ended_at?{ended_at:evidence.ended_at}:{}),
    });
    for(const key of mirroredKeys)this.mirrored.add(key);
  }
  private mirrorFolded(work:WorkRecords,row:Row){
    if(ROOT_FOLDED_KINDS.has(row.kind)){
      this.mirrorRoot(work,row.owner!);
      if(row.kind==='root')for(const child of this.children.get(row.owner!)?.values()??[])this.mirrorWorker(work,row.owner!,child.child!);
    }else if(CHILD_FOLDED_KINDS.has(row.kind)){
      this.mirrorWorker(work,row.owner!,row.child!);
      if(row.kind==='stop_intent'){
        const seen=new Set([row.child!]),queue=[row.child!];
        while(queue.length){
          const parent=queue.shift()!;
          for(const descendant of this.children.get(row.owner!)?.values()??[])
            if(descendant.parent===parent&&!seen.has(descendant.child!)){
              seen.add(descendant.child!);this.mirrorWorker(work,row.owner!,descendant.child!);queue.push(descendant.child!);
            }
        }
      }
    }
  }
  private backfill(work:WorkRecords,rows:Row[]){
    const rootOwners=new Set<string>(),workers=new Map<string,[string,string]>();
    for(const row of rows){
      if(ROOT_FOLDED_KINDS.has(row.kind))rootOwners.add(row.owner!);
      else if(CHILD_FOLDED_KINDS.has(row.kind))workers.set(JSON.stringify([row.owner!,row.child!]),[row.owner!,row.child!]);
    }
    for(const owner of rootOwners)this.mirrorRoot(work,owner);
    for(const [owner,childId] of workers.values())this.mirrorWorker(work,owner,childId);
  }
  private canFoldWithoutPosix(work:WorkRecords|undefined,row:Row):boolean{
    if(!work||work.readOnly||!FOLDED_KINDS.has(row.kind)||!row.owner)return false;
    if(row.kind==='root')return row.root!==undefined;
    if(!this.ownerContext(work,row.owner))return false;
    return row.kind==='child'||!CHILD_FOLDED_KINDS.has(row.kind)||Boolean(this.children.get(row.owner)?.has(row.child!));
  }
  private async put(kind:string,id:unknown,fields:Omit<Row,'kind'|'profile'>){
    const key=digest([this.profile,kind,id]),row={kind,profile:this.profile,...fields};
    const work=FOLDED_KINDS.has(kind)?await this.resolveWork():undefined;
    if(work&&!work.readOnly&&!this.mirrored.has(key))this.assertProfileAllowed(work,row);
    const held=this.rows.get(key)??(this.canFoldWithoutPosix(work,row)?JSON.parse(canonical(row)) as Row:
      JSON.parse(new TextDecoder().decode(await this.storage.publish(namespace,key,Buffer.from(canonical(row))))) as Row);
    check(canonical(held)===canonical(row),'CAPABILITY_HOOK_BINDING_CONFLICT',409);
    this.rows.set(key,held);this.index(held,key);
    if(work&&!work.readOnly&&!this.mirrored.has(key))this.mirrorFolded(work,held);
    return held;
  }
  private all(kind:string){return [...this.rows.values()].filter(row=>row.kind===kind);}
  private async child(owner:string,session:string,child:string,parent?:string,started_at?:string,parentKnown=false){
    const key=digest([this.profile,'child',child]),held=this.rows.get(key);
    const ancestors=new Set([child]);for(let current=parent;current;current=this.children.get(owner)?.get(current)?.parent){
      check(!ancestors.has(current),'CAPABILITY_CHILD_LINEAGE_INVALID',403);ancestors.add(current);
    }
    if(!held)return this.put('child',child,{owner,session,child,...(parent?{parent}:{}),...(started_at?{started_at}:{}),...(parentKnown?{parent_known:true}:{})});
    check(held.owner===owner&&held.session===session&&(!held.parent_known||!parentKnown||held.parent===parent)&&
      (!held.parent||!parent||held.parent===parent),'CAPABILITY_HOOK_BINDING_CONFLICT',409);
    const enriched={...held,...(!held.parent&&parent?{parent}:{}),...(!held.started_at&&started_at?{started_at}:{}),...(parentKnown?{parent_known:true as const}:{})};
    const changed=canonical(held)!==canonical(enriched);
    if(changed||!this.mirrored.has(key)){
      const work=await this.resolveWork();
      if(work&&!work.readOnly)this.assertProfileAllowed(work,enriched);
      if(changed){
        if(!this.canFoldWithoutPosix(work,enriched))await this.storage.replace!(namespace,key,Buffer.from(canonical(enriched)));
        this.rows.set(key,enriched);this.index(enriched);
      }
      if(work&&!work.readOnly)this.mirrorWorker(work,owner,child);
    }
    return enriched;
  }
  bindChildRoot(owner:string,root:ChildRoot){return this.own(async()=>{await this.put('root',owner,{owner,root});});}
  rootRun(owner:string,run:string){return this.own(async()=>{await this.put('root_run',owner,{owner,request:run});});}
  rootEnded(owner:string,status:string){return this.own(async()=>{await this.put('root_terminal',owner,{owner,status});});}
  reserve(owner:string,session:string,input:string,root?:ChildRoot){return this.own(async()=>{
    if(root)await this.put('root',owner,{owner,root});
    const existing=this.all('reservation').find(row=>row.owner===owner);
    await this.put('reservation',owner,{owner,session,input:sha256(input),...(!existing||existing.monitored?{monitored:true}:{})});
  });}
  accepted(owner:string,session:string){return this.own(async()=>{
    const reservation=this.all('reservation').find(row=>row.owner===owner);
    if(reservation?.session!==session)await this.put('accepted',[owner,session],{owner,session});
    for(const evidence of this.all('evidence'))if(evidence.input===reservation?.input&&!this.turn(evidence.turn!,evidence.task))await this.root(evidence);
  });}
  private turn(turn:string,task?:string){
    const candidates=this.all('turn').filter(row=>row.turn===turn&&(!task||row.task===task));
    check(candidates.length<=1,'CAPABILITY_HOOK_AMBIGUOUS',403);return candidates[0];
  }
  private session(row:Row,session:string){
    return row.session===session||this.all('alias').some(alias=>alias.turn===row.turn&&alias.task===row.task&&alias.session===session)||
      this.all('reservation').some(reservation=>reservation.owner===row.owner&&reservation.session===session);
  }
  private async root(evidence:Row){
    const candidates=this.all('reservation').filter(row=>evidence.owners?.includes(row.owner!)&&row.input===evidence.input&&
      (row.session===evidence.session||this.all('accepted').some(accepted=>accepted.owner===row.owner&&accepted.session===evidence.session)||
        this.all('alias').some(alias=>alias.owner===row.owner&&alias.session===evidence.session)));
    if(candidates.length!==1)return undefined;
    return this.put('turn',[evidence.turn,evidence.task],{owner:candidates[0]!.owner!,
      session:evidence.session!,turn:evidence.turn!,task:evidence.task!});
  }
  private childCompletion(owner:string,child:string){
    const facts=this.facts(owner,child);
    return ['completion','native_completion'].flatMap(kind=>facts.filter(row=>row.kind===kind))
      .find(row=>['completed','failed','error'].includes(row.status!));
  }
  private childStatus(owner:string,child:string){
    const completion=this.childCompletion(owner,child);
    if(completion)return completion.status;
    // Upstream can report an interrupted or timed-out child before its worker thread returns.
    const facts=this.facts(owner,child);
    return facts.some(row=>row.kind==='stop')&&facts.some(row=>row.kind==='interrupt_end')?'interrupted':undefined;
  }
  private endedChild(owner:string,child:string){return Boolean(this.childStatus(owner,child)||
    this.facts(owner,child).some(row=>row.kind==='completion_end'));}
  private stopped(row:Row){return this.all('end').some(end=>end.turn===row.turn&&end.task===row.task)||
    Boolean(row.child&&this.endedChild(row.owner!,row.child));}
  private bound(call:PublicCall,execution=false){
    const row=call.turn_id&&call.task_id?this.turn(call.turn_id,call.task_id):undefined;
    check(row&&this.session(row,call.session_id),'CAPABILITY_RUN_BINDING_REQUIRED',403);
    check(!execution||!this.stopped(row),'CAPABILITY_HOOK_TURN_ENDED',409);return row;
  }
  resolve(call:PublicCall,execution=false){return this.own(async()=>this.bound(call,execution).owner!);}
  lineage(call:PublicCall,execution=false){return this.own(async()=>{
    const row=this.bound(call,execution),lineage:string[]=[];
    let child=row.child;
    while(child){
      check(!lineage.includes(child),'CAPABILITY_CHILD_LINEAGE_INVALID',403);lineage.unshift(child);
      const parent=this.all('child').find(item=>item.owner===row.owner&&item.child===child);
      check(parent,'CAPABILITY_CHILD_BINDING_REQUIRED',403);child=parent.parent;
    }
    return {owner:row.owner!,is_child:Boolean(row.child),child_id:row.child??null,lineage};
  });}
  recordRegistryCall(call:PublicCall&{tool_call_id:string;api_request_id:string|null;tool_name:string;args:Fields}){return this.own(async()=>{
    const row=this.bound(call,true),action=call.args.action;
    const {_context:_context,owner_requested:_requested,...args}=call.args;
    await this.put('registry_call',[call.turn_id,call.task_id,call.tool_call_id],{owner:row.owner!,session:call.session_id,
      task:call.task_id,turn:call.turn_id,call:call.tool_call_id,request:call.api_request_id,tool:call.tool_name,action,
      args:digest(args)});
  });}
  registryInvocation(owner:string,toolCallId:string,operation:string,args:Fields){return this.own(async()=>{
    const calls=this.all('registry_call').filter(row=>row.owner===owner&&row.call===toolCallId&&
      ['paios_capability_registry','mcp__platform_ts__paios_capability_registry'].includes(row.tool!));
    check(calls.length===1,'CAPABILITY_REGISTRY_CALL_REQUIRED',403);
    const held=calls[0]!,call={session_id:held.session!,task_id:held.task!,turn_id:held.turn!,
      tool_call_id:held.call!,api_request_id:held.request??null};
    check(this.bound(call,true).owner===owner&&held.args===digest(args)&&held.action===operation,
      'CAPABILITY_REGISTRY_CALL_REQUIRED',403);
    return call;
  });}
  recordStop(call:PublicCall,childId:string,targetOwner?:string){return this.own(async()=>{
    const caller=this.bound(call,true),target=this.all('child').find(row=>row.child===childId&&row.owner===(targetOwner??caller.owner));
    check(target&&target.child!==caller.child,'CAPABILITY_CHILD_BINDING_REQUIRED',403);
    check(!targetOwner||!caller.child,'CAPABILITY_CHILD_BINDING_REQUIRED',403);
    let current:Row|undefined=target;
    while(caller.child&&current&&current.child!==caller.child)current=this.all('child').find(row=>row.child===current?.parent&&row.owner===caller.owner);
    check(!caller.child||current,'CAPABILITY_CHILD_BINDING_REQUIRED',403);
    await this.put('stop_intent',childId,{owner:target.owner!,child:childId});
  });}
  recordSpawn(call:PublicCall&{tool_call_id:string},count:number,execution=true){return this.own(async()=>{
    const row=this.bound(call,execution),key=digest([this.profile,'spawn',[call.turn_id,call.task_id,call.tool_call_id]]);
    const existing=this.rows.get(key);
    if(existing){
      check(existing.owner===row.owner&&existing.count===count&&existing.parent===row.child,'CAPABILITY_HOOK_BINDING_CONFLICT',409);
      return;
    }
    await this.put('spawn',[call.turn_id,call.task_id,call.tool_call_id],
      {owner:row.owner!,count,session:call.session_id,turn:call.turn_id,task:call.task_id,call:call.tool_call_id,...(row.child?{parent:row.child}:{})});
  });}
  observeSpawn(call:PublicCall&{tool_call_id:string;status?:string;result?:unknown}){return this.own(async()=>{
    const row=this.bound(call),key=digest([this.profile,'spawn',[call.turn_id,call.task_id,call.tool_call_id]]),spawn=this.rows.get(key);
    if(!spawn)return;
    check(spawn.owner===row.owner,'CAPABILITY_HOOK_BINDING_CONFLICT',403);
    let raw=call.result;
    if(typeof raw==='string'&&raw.startsWith('{'))try{raw=JSON.parse(raw);}catch{raw=undefined;}
    const result=raw as {status?:unknown;count?:unknown;error?:unknown;allowed?:unknown;delegation_id?:unknown;units?:unknown;subagent_ids?:unknown;results?:unknown}|null;
    const entries=Array.isArray(result?.results)?result.results:[],taskIndexes=entries.map(entry=>entry?.task_index);
    const synchronous=entries.length===spawn.count&&taskIndexes.every(index=>Number.isInteger(index)&&index>=0&&index<spawn.count!)&&
      new Set(taskIndexes).size===entries.length?entries.filter(entry=>entry.route?.refused!==true).length:undefined;
    const count=TERMINAL_SPAWN_FAILURE_STATUSES.has(call.status??'')||call.status==='ok'&&(result?.allowed===false||Boolean(result?.error))?0:
      call.status==='ok'&&result?.status==='dispatched'&&Number.isInteger(result.count)&&
      (result.count as number)>=0&&(result.count as number)<=spawn.count! ? result.count as number:
      call.status==='ok'?synchronous:undefined;
    const groups=Array.isArray(result?.units)?result.units:[];
    const units=call.status==='ok'&&result?.status==='dispatched'&&!result?.error?
      (groups.length?groups.map(group=>group.delegation_id):[result.delegation_id]):[];
    check(units.every(unit=>typeof unit==='string'&&/^deleg_[a-f0-9]{8}(-[0-9]+)?$/u.test(unit)),
      'CAPABILITY_DELEGATION_ID_INVALID');
    const ids=Array.isArray(result?.subagent_ids)?result.subagent_ids:[],indexes=groups.flatMap(group=>group.task_indexes??[]);
    const ordered=[...indexes].sort((a,b)=>a-b);
    const members=units.length&&ids.length===count&&ids.every(id=>typeof id==='string'&&id)&&
      (!groups.length||indexes.length===ids.length&&indexes.every(Number.isInteger)&&new Set(indexes).size===indexes.length)?
      Object.fromEntries(groups.length?groups.map(group=>[group.delegation_id,group.task_indexes.map((index:number)=>ids[ordered.indexOf(index)])]):
        [[units[0],ids]]):undefined;
    return this.put('spawn_outcome',key,{owner:row.owner!,status:call.status!,...(count===undefined?{}:{count}),
      ...(units.length?{units}:{}),...(members?{members}:{})});
  });}
  spawnOutcome(call:PublicCall&{tool_call_id:string}){return this.own(async()=>{
    const spawn=digest([this.profile,'spawn',[call.turn_id,call.task_id,call.tool_call_id]]);
    return this.rows.get(digest([this.profile,'spawn_outcome',spawn]));
  });}
  completions(){return this.own(async()=>({
    units:this.all('spawn_outcome').flatMap(row=>(row.units??[]).map(unit=>({owner:row.owner!,unit,batch:row.units!,
      ...(row.members?.[unit]?{children:row.members[unit]}:{})}))),
    missing:[...this.rows].flatMap(([key,row])=>{
      if(row.kind!=='spawn')return [];
      const outcome=this.rows.get(digest([this.profile,'spawn_outcome',key]));
      return !outcome||outcome.count===undefined?[{owner:row.owner!,call:key,
        ...(!outcome&&row.session&&row.turn&&row.task&&row.call?{native_call:{session_id:row.session,turn_id:row.turn,task_id:row.task,tool_call_id:row.call}}:{})}]:[];
    })
  }));}
  completionRequest(call:PublicCall&{api_request_id:string;completion_ids:string[]},session:string){return this.own(async()=>{
    const row=this.bound(call);if(row.child)return;
    for(const unit of call.completion_ids){
      const key=[session,unit],id=digest([this.profile,'completion_seen',key]);
      if(!this.rows.has(id))await this.put('completion_seen',key,{owner:row.owner!,session,task:call.task_id,
        turn:call.turn_id,request:call.api_request_id});
    }
  });}
  completionSeen(session:string,unit:string){return this.own(async()=>
    this.rows.get(digest([this.profile,'completion_seen',[session,unit]]))?.owner);}
  modelRequest(call:PublicCall&{api_request_id:string;request_attempt_id:string},units:string[],amendments:string[]){return this.own(async()=>{
    if(!units.length&&!amendments.length)return;
    const bound=this.bound(call);
    await this.put('model_request',[call.turn_id,call.task_id,call.api_request_id,call.request_attempt_id],
      {owner:bound.owner!,session:call.session_id,turn:call.turn_id,task:call.task_id,request:call.api_request_id,units,amendments});
  });}
  modelResponse(call:PublicCall&{api_request_id:string;request_attempt_id:string}){return this.own(async()=>{
    const bound=this.bound(call),row=this.rows.get(digest([this.profile,'model_request',[call.turn_id,call.task_id,call.api_request_id,call.request_attempt_id]]));
    return row&&row.owner===bound.owner&&row.session===call.session_id?row:undefined;
  });}
  childIdentity(owner:string,session:string,childId?:string){return this.own(async()=>{
    const children=this.all('child').filter(row=>row.owner===owner&&
      (row.session===session||childId!==undefined&&row.child===childId||
       this.all('turn').some(turn=>turn.child===row.child&&this.session(turn,session))));
    check(children.length<=1,'CAPABILITY_CHILD_BINDING_AMBIGUOUS',403);
    return children[0]?.child;
  });}
  childOwner(childId:string){return this.own(async()=>this.all('child').find(row=>row.child===childId)?.owner);}
  private childState(owner:string,childId:string):WorkerEvidence['state'] {
    return this.endedChild(owner,childId)?'terminal':!this.children.get(owner)?.has(childId)||
      this.facts(owner,childId).some(row=>['stop','completion'].includes(row.kind))?'unknown':'live';
  }
  childStopState(owner:string,childId:string){return this.own(async()=>this.childState(owner,childId));}
  private stopIntent(owner:string,child:Row):Row|undefined {
    let current:Row|undefined=child;
    while(current){
      const intent=this.all('stop_intent').find(row=>row.owner===owner&&row.child===current!.child);
      if(intent)return intent;
      current=this.all('child').find(row=>row.owner===owner&&row.child===current?.parent);
    }
  }
  private workerEvidence(owner:string,child:Row):WorkerEvidence {
    const status=this.childStatus(owner,child.child!),stop=this.stopIntent(owner,child);
    const end=status?(status==='interrupted'?this.all('interrupt_end').find(row=>row.owner===owner&&row.child===child.child):this.childCompletion(owner,child.child!)):
      this.all('completion_end').find(row=>row.owner===owner&&row.child===child.child);
    const ended_at=this.all('native_completion').find(row=>row.owner===owner&&row.child===child.child&&row.ended_at)?.ended_at;
    const ref=(row:Row)=>row.kind==='completion_end'?`native-completion-events:${row.request}`:`${namespace}:${[...this.rows].find(([,held])=>held===row)![0]}`;
    return {child_id:child.child!,child_session_id:child.session!,...(child.parent?{parent_child_id:child.parent}:{}),...(child.started_at?{started_at:child.started_at}:{}),
      state:this.childState(owner,child.child!),...(stop?{stop_requested_ref:ref(stop)}:{}),...(end?{end_ref:ref(end)}:{}),...(ended_at?{ended_at}:{})};
  }
  workers(owner:string){return this.own(async()=>this.all('child').filter(row=>row.owner===owner).map(child=>this.workerEvidence(owner,child)));}
  private relation(child:Row):ChildRelation|undefined {
    const owner=child.owner!,root=this.roots.get(owner)?.root;if(!root)return undefined;
    const ancestors:string[]=[],seen=new Set<string>();let current:Row|undefined=child,complete=true;
    while(current){
      check(!seen.has(current.child!),'CAPABILITY_CHILD_LINEAGE_INVALID',403);seen.add(current.child!);
      complete&&=Boolean(current.parent_known||current.parent);
      if(!current.parent)break;
      const parent:Row|undefined=this.children.get(owner)?.get(current.parent);
      ancestors.unshift(this.childRefs(root,current.parent).raw_ref);
      if(!parent){complete=false;break;}current=parent;
    }
    const status=this.childStatus(owner,child.child!),ended_at=this.facts(owner,child.child!).find(row=>row.kind==='native_completion'&&row.ended_at)?.ended_at;
    const archive=this.rows.get(digest([this.profile,'child_archive',child.child]))?.archive;
    const run=this.rows.get(digest([this.profile,'root_run',owner]))?.request;
    const root_terminal=this.rows.has(digest([this.profile,'root_terminal',owner]));
    const parent_terminal=child.parent?this.childState(owner,child.parent)==='terminal':Boolean(child.parent_known&&root_terminal);
    return {...root,owner,...(run?{root_run_id:run}:{}),root_terminal,parent_terminal,
      child_id:child.child!,parent_id:child.parent??null,child_session_id:child.session!,...(child.started_at?{started_at:child.started_at}:{}),
      ...(ended_at?{ended_at}:{}),state:this.childState(owner,child.child!),...(status?{terminal_status:status}:{}),
      ...this.childRefs(root,child.child!),ancestor_raw_refs:[root.root_raw_ref,...ancestors],ancestry_complete:complete,...(archive?{archive}: {})};
  }
  pendingChildren(){return this.own(async()=>[...this.pending].flatMap(child=>{
    const row=this.rows.get(digest([this.profile,'child',child]))!,relation=this.relation(row);
    return relation?[relation]:[];
  }));}
  childRelation(principal:string,rootRef:string,childId:string,session:string){return this.own(async()=>{
    const targets=this.refs.get(this.refKey(principal,rootRef))??[];
    const children=targets.flatMap(target=>!target.child?[this.children.get(target.owner)?.get(childId)]:[])
      .filter((child):child is Row=>Boolean(child&&child.session===session));
    check(children.length<=1,'CAPABILITY_CHILD_BINDING_AMBIGUOUS',403);
    return children[0]?this.relation(children[0]):undefined;
  });}
  childRelations(principal:string,rawRefs:readonly string[]){return this.own(async()=>{
    const found=new Map<string,ChildRelation>();
    for(const ref of rawRefs){
      for(const target of this.refs.get(this.refKey(principal,ref))??[]){
        const children=this.children.get(target.owner);if(!children)continue;
        if(!target.child)for(const child of children.values()){
          const relation=this.relation(child);if(relation)found.set(relation.raw_ref,relation);
        }
        else {
          const queue=[target.child];while(queue.length){
            const parent=queue.shift()!;
            for(const child of children.values())if(child.parent===parent){
              const relation=this.relation(child);if(relation)found.set(relation.raw_ref,relation);queue.push(child.child!);
            }
          }
        }
      }
    }
    return [...found.values()];
  });}
  recordChildArchive(relation:ChildRelation,outcome:ChildArchiveOutcome){return this.own(async()=>{
    const child=this.children.get(relation.owner)?.get(relation.child_id),held=child&&this.relation(child);
    check(held&&held.principal_id===relation.principal_id&&held.root_raw_ref===relation.root_raw_ref&&
      held.child_session_id===relation.child_session_id&&held.raw_ref===relation.raw_ref&&held.state==='terminal'&&held.ancestry_complete&&
      canonical(held.ancestor_raw_refs)===canonical(relation.ancestor_raw_refs)&&
      (outcome.status!=='archived'||outcome.raw_ref===held.raw_ref)&&
      (outcome.status!=='source_missing'||held.parent_terminal),'CAPABILITY_CHILD_BINDING_REQUIRED',403);
    await this.put('child_archive',child!.child,{owner:relation.owner,child:relation.child_id,archive:outcome});
    if(archiveEnded(outcome))this.pending.delete(relation.child_id);
  });}
  workerIdentity(owner:string,task:string){return this.own(async()=>{
    const identities=new Set(this.all('turn').filter(row=>row.owner===owner&&row.task===task).map(row=>row.child??null));
    return identities.size===1?[...identities][0]:undefined;
  });}
  liveChildren(owner:string){return this.own(async()=>this.all('child').some(child=>child.owner===owner&&
    !this.endedChild(owner,child.child!)));}
  liveChildOwners(){return this.own(async()=>[...new Set(this.all('child').filter(child=>
    child.owner&&!this.endedChild(child.owner,child.child!)).map(child=>child.owner!))]);}
  tree(owner:string){return this.own(async()=>{
    const children=this.all('child').filter(row=>row.owner===owner).map(child=>({
      child_id:child.child!,parent_id:child.parent??null,session_id:child.session!,
      status:this.childStatus(owner,child.child!)??'unknown'}))
      .sort((a,b)=>a.child_id.localeCompare(b.child_id));
    const expected=new Map<string,number>(),actual=new Map<string,number>();
    for(const [key,row] of this.rows)if(row.kind==='spawn'&&row.owner===owner){
      const count=this.rows.get(digest([this.profile,'spawn_outcome',key]))?.count??row.count!;
      expected.set(row.parent??'',(expected.get(row.parent??'')??0)+count);
    }
    for(const child of children)actual.set(child.parent_id??'',(actual.get(child.parent_id??'')??0)+1);
    const complete=this.all('reservation').some(row=>row.owner===owner&&row.monitored)&&
      this.all('turn').some(row=>row.owner===owner&&!row.child)&&
      [...new Set([...expected.keys(),...actual.keys()])].every(parent=>(expected.get(parent)??0)===(actual.get(parent)??0));
    return {children,complete};
  });}
  completionEnded(owner:string,children:string[],reference:string){return this.own(async()=>{
    for(const child of this.all('child').filter(row=>row.owner===owner&&children.includes(row.child!)))
      await this.put('completion_end',[child.child,reference],{owner,child:child.child!,request:reference});
  });}
  nativeChildren(owner:string,events:Fields[]){return this.own(async()=>{
    for(const event of events){
      if(event.event!=='subagent.start'||!event.subagent_id||!event.child_session_id)continue;
      const parentKnown=event.parent_id!==undefined;
      const parent=parentKnown?event.parent_id||undefined:this.children.get(owner)?.get(event.subagent_id)?.parent;
      await this.child(owner,event.child_session_id,event.subagent_id,parent,
        typeof event.timestamp==='number'?new Date(event.timestamp*1000).toISOString():undefined,parentKnown);
    }
    for(const event of events){
      if(event.event!=='subagent.complete')continue;
      const child=this.all('child').find(row=>row.owner===owner&&row.child===event.subagent_id);
      if(!child)continue;
      await this.put('native_completion',[child.child,event.status,event.timestamp??null],{owner,child:child.child!,status:event.status,
        ...(['completed','failed','error'].includes(event.status)&&event.timestamp!==undefined?{ended_at:new Date(event.timestamp*1000).toISOString()}:{})});
      await this.put('stop',child.child,{owner,child:child.child!});
    }
  });}
  stopRequested(owner:string,session:string,childId?:string){return this.own(async()=>{
    const children=this.all('child').filter(row=>row.owner===owner&&
      (childId!==undefined?row.child===childId:row.session===session||
       this.all('turn').some(turn=>turn.child===row.child&&this.session(turn,session))));
    return children.some(child=>Boolean(this.stopIntent(owner,child)));
  });}
  prefetch(session:string,input:string){return this.own(async()=>{
    const fingerprint=sha256(input),candidates=this.all('reservation').filter(row=>row.input===fingerprint&&
      (this.session(row,session)||this.all('accepted').some(accepted=>accepted.owner===row.owner&&accepted.session===session)));
    check(candidates.length<=1,'CAPABILITY_HOOK_AMBIGUOUS',403);return candidates[0]?.owner;
  });}
  modelCatalog(call:PublicCall,tools:Record<string,any>[],apiMode:string){return this.own(async()=>{
    const row=this.bound(call),reservation=this.all('reservation').find(held=>held.owner===row.owner);
    check(reservation,'CAPABILITY_RUN_BINDING_REQUIRED',403);
    if(tools.length===0)return [];
    const generation=[reservation.session,apiMode];
    const key=digest([this.profile,'model_catalog',generation]);
    const existing=this.rows.get(key);
    if(existing)return structuredClone(existing.tools!);
    return structuredClone((await this.put('model_catalog',generation,{session:reservation.session!,tools})).tools!);
  });}
  event(body:unknown):Promise<string|undefined>{return this.own(async()=>{
    check(valid(body),'CAPABILITY_HOOK_INPUT_INVALID');
    const {hook,payload:p}=body as {hook:string;payload:Fields};
    if(hook==='post_api_request'){
      check(p.turn_id&&p.task_id&&p.session_id&&p.api_request_id&&p.request_attempt_id,'CAPABILITY_HOOK_IDS_REQUIRED',403);
      return this.bound(p as PublicCall).owner;
    }
    if(hook==='pre_llm_call'||hook==='pre_api_request'){
      check(p.turn_id&&p.task_id&&p.session_id,'CAPABILITY_HOOK_IDS_REQUIRED',403);
      const known=this.turn(p.turn_id,p.task_id);
      if(known){
        check(!this.stopped(known),'CAPABILITY_HOOK_TURN_ENDED',409);
        check(this.session(known,p.session_id)||hook==='pre_api_request','CAPABILITY_HOOK_SESSION_MISMATCH',403);
        await this.put('alias',[p.turn_id,p.task_id,p.session_id],{owner:known.owner!,turn:p.turn_id,task:p.task_id,session:p.session_id});
        return known.owner;
      }
      const children=this.all('child').filter(row=>row.child===p.task_id&&row.session===p.session_id);
      check(children.length<=1,'CAPABILITY_HOOK_AMBIGUOUS',403);
      if(children.length){
        const child=children[0]!;check(!this.endedChild(child.owner!,child.child!),'CAPABILITY_HOOK_TURN_ENDED',409);
        return (await this.put('turn',[p.turn_id,p.task_id],{owner:child.owner!,child:child.child!,
          session:p.session_id,turn:p.turn_id,task:p.task_id})).owner;
      }
      const current=p.input_sha256&&this.all('reservation').some(row=>row.input===p.input_sha256);
      const input=current?p.input_sha256:p.history_user_sha256??p.input_sha256;
      check(typeof input==='string','CAPABILITY_HOOK_INPUT_REQUIRED',403);
      const owners=this.all('reservation').filter(row=>row.input===input).map(row=>row.owner!);
      if(!owners.length)return undefined;
      const evidence=await this.put('evidence',[p.turn_id,p.task_id],{session:p.session_id,task:p.task_id,turn:p.turn_id,input,owners});
      return (await this.root(evidence))?.owner;
    }
    if(hook==='subagent_start'){
      const parent=this.turn(p.parent_turn_id,p.parent_subagent_id||undefined);
      check(parent&&!this.stopped(parent)&&p.parent_session_id&&p.child_session_id&&p.child_subagent_id,
        'CAPABILITY_PARENT_BINDING_REQUIRED',403);
      await this.put('alias',[parent.turn,parent.task,p.parent_session_id],{owner:parent.owner!,turn:parent.turn!,task:parent.task!,session:p.parent_session_id});
      return (await this.child(parent.owner!,p.child_session_id,p.child_subagent_id,parent.child,undefined,true)).owner;
    }
    if(hook==='subagent_stop'){
      const children=this.all('child').filter(row=>(!p.child_subagent_id||row.child===p.child_subagent_id)&&
        (row.session===p.child_session_id||this.all('turn').some(turn=>turn.child===row.child&&this.session(turn,p.child_session_id))));
      check(children.length===1,'CAPABILITY_CHILD_BINDING_REQUIRED',403);
      const child=children[0]!;
      if(p.parent_turn_id){const parent=this.turn(p.parent_turn_id,p.parent_subagent_id||undefined);
        check(parent?.owner===child.owner,'CAPABILITY_PARENT_BINDING_REQUIRED',403);}
      if(['completed','failed','error'].includes(p.child_status))
        await this.put('completion',child.child,{owner:child.owner!,child:child.child!,session:child.session!,status:p.child_status});
      await this.put('stop',child.child,{owner:child.owner!,child:child.child!});
      return child.owner;
    }
    if(hook==='on_session_end'){
      const row=this.turn(p.turn_id,p.task_id);
      if(row&&p.session_id){
        await this.put('alias',[row.turn,row.task,p.session_id],{owner:row.owner!,turn:row.turn!,task:row.task!,session:p.session_id});
        await this.put('end',[row.turn,row.task],{owner:row.owner!,turn:row.turn!,task:row.task!});
        if(row.child&&p.interrupted===true)
          await this.put('interrupt_end',[row.turn,row.task],{owner:row.owner!,child:row.child,turn:row.turn!,task:row.task!});
      }
      return row?.owner;
    }
    if(['on_session_reset','on_session_delete','on_session_finalize'].includes(hook)){
      for(const row of this.all('turn'))if(this.session(row,p.old_session_id||p.session_id))
        await this.put('end',[row.turn,row.task],{owner:row.owner!,turn:row.turn!,task:row.task!});
    }
    return undefined;
  });}
}
