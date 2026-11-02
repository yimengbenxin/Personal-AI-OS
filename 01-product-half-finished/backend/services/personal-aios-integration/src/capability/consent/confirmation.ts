import {randomUUID} from 'node:crypto';
import {canonical,check,digest,ContractError} from '../../contracts.ts';
import type {StoragePort} from '../../storage.ts';
import type {OwnerConfirmation} from '../../hermes-client.ts';
import type {ToolCall} from '../../runtime.ts';
import {VoiceConfirmations,nativeApprovalId,type VoiceConfirmation,type VoiceConfirmationDecision} from '../../voiceprint/confirmation.ts';
import {decideConsent,type ConsentApproval,type ConsentPorts,type Decision} from './decision.ts';
import {scopeConfirmation} from './scope-view.ts';
import type {FrozenCall} from './call.ts';
import {waiting,cancelled,unknown,value,to_mcp_result,type Receipt} from '../../../../../../../capability/sdk/ts/receipt.ts';

/** Implemented by the existing gateway/transport. No second ledger, dispatcher or renderer lives here. */
export interface ConfirmationPorts {
  gates(call:FrozenCall,approved:boolean):ConsentPorts;
  execute(call:FrozenCall):Promise<Receipt>;
  finalize?(call:FrozenCall,body:Receipt):Promise<void>;
  /** The ledger keeps one current phase per call; replaying a phase is idempotent. */
  receipt(call:FrozenCall,body:Receipt,phase:'waiting'|'result'):Promise<void>;
  /** Must admit a new run, idempotent by eventId, with the receipt attached to that run's tree. */
  followUp(call:FrozenCall,body:Receipt,eventId:string):Promise<void>;
  error(error:unknown):void;
}
export interface ProtectedAuthorities {
  spend(call:FrozenCall,approval?:ConsentApproval):Promise<Decision>;
  selfChange(call:FrozenCall,approval?:ConsentApproval):Promise<Decision>;
}
interface Notification {state:'pending'|'admitted'|'undeliverable';reason?:string}

/** Durable frozen calls use the existing confirmation records; execution markers only prevent duplicate effects. */
export class CapabilityConfirmations {
  private readonly flights=new Map<string,Promise<Receipt>>();
  private readonly executions=new Map<string,Pick<FrozenCall,'admission'>>();
  private readonly preparations=new Map<string,Promise<void>>();
  private recovery:Promise<void>|undefined;
  private closed=false;
  private readonly storage:StoragePort;private readonly cards:VoiceConfirmations;private readonly ports:ConfirmationPorts;
  constructor(storage:StoragePort,cards:VoiceConfirmations,ports:ConfirmationPorts){
    this.storage=storage;this.cards=cards;this.ports=ports;
    cards.setCallExpiryHandler(record=>this.settle(record).then(()=>{},error=>ports.error(error)));
  }
  async close():Promise<void> {
    this.closed=true;
    this.cards.setCallExpiryHandler(undefined);
    await this.recovery?.catch(()=>{});
    while(this.flights.size)await Promise.allSettled([...this.flights.values()]);
  }
  private executionKey(context:ToolCall['context']):string{return digest([context.run_id,context.session_id,context.tool_call_id]);}
  /** Original admission while this exact call executes or its preparing owner finalizes its resource. */
  executing(context:ToolCall['context']):Pick<FrozenCall,'admission'>|undefined{return this.executions.get(this.executionKey(context));}
  async withCallOwner<T>(context:ToolCall['context'],admission:FrozenCall['admission'],work:()=>Promise<T>):Promise<T>{
    const key=this.executionKey(context);this.executions.set(key,{admission});
    try{return await work();}finally{this.executions.delete(key);}
  }
  private async read<T>(namespace:string,key:string):Promise<T|undefined>{
    try{return JSON.parse(Buffer.from(await this.storage.read(namespace,key)).toString());}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  }
  private async publish<T>(namespace:string,key:string,value:T):Promise<T>{
    return JSON.parse(Buffer.from(await this.storage.publish(namespace,key,Buffer.from(canonical(value)))).toString());
  }
  private identity(call:FrozenCall):string{
    const {admission,...execution}=call;
    return canonical({...execution,principal_id:admission.d.principal_id,processed_event_id:admission.d.processed_event_id});
  }
  async preparing<T>(key:string,work:()=>Promise<T>):Promise<T>{
    const prior=this.preparations.get(key);
    let release!:()=>void;
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    this.preparations.set(key,barrier);
    await prior;
    try{return await work();}
    finally{release();if(this.preparations.get(key)===barrier)this.preparations.delete(key);}
  }
  /** The confirmation id this call's preparation will have; a package may name its prepared resource by it. */
  preparationId(principal:string,context:ToolCall['context'],taskId:string,idempotencyKey:string):string{
    return nativeApprovalId(principal,context.run_id,digest({key:idempotencyKey,context,task_id:taskId}));
  }
  async replayPreparation(principal:string,context:ToolCall['context'],taskId:string,idempotencyKey:string,
    toolName:string,input:Record<string,unknown>):Promise<Decision|undefined>{
    const id=this.preparationId(principal,context,taskId,idempotencyKey);
    const record=await this.read<VoiceConfirmation>('voice-confirmations',id),call=record?.capability_call;
    if(!call?.preparation)return;
    check(call.tool_name===toolName&&canonical(call.preparation.input)===canonical(input),'CAPABILITY_FROZEN_CALL_CONFLICT',409);
    const saved=await this.read<Receipt>('capability-call-results',id),body=saved??this.waiting(record!);
    await this.ports.receipt(call,body,saved?'result':'waiting');
    return {action:'block',message:JSON.stringify(to_mcp_result(body))};
  }
  async holdsPreparation(principal:string,context:ToolCall['context'],taskId:string,idempotencyKey:string,
    resource:Record<string,unknown>):Promise<boolean>{
    const record=await this.read<VoiceConfirmation>('voice-confirmations',this.preparationId(principal,context,taskId,idempotencyKey));
    return !!record?.capability_call?.preparation&&canonical(record.capability_call.preparation.resource)===canonical(resource);
  }
  async originalCall(principal:string,packageId:string,confirmationId:string):Promise<{
    confirmation_id:string;tool_name:string;summary?:string|undefined;args:Record<string,unknown>}>{
    check(/^[a-f0-9]{64}$/.test(confirmationId),'CAPABILITY_ORIGINAL_CALL_REQUIRED',403);
    const record=await this.read<VoiceConfirmation>('voice-confirmations',confirmationId),call=record?.capability_call;
    check(record?.kind==='capability_call'&&record.principal_id===principal&&call?.package===packageId,
      'CAPABILITY_ORIGINAL_CALL_REQUIRED',403);
    const result=await this.read<Receipt>('capability-call-results',confirmationId);
    check(result&&!['waiting','running','accepted'].includes(result.status.state),'CAPABILITY_ORIGINAL_CALL_NOT_SETTLED',409);
    return {confirmation_id:confirmationId,tool_name:call!.tool_name,summary:call!.consent.summary,args:structuredClone(call!.args)};
  }
  async decide(input:FrozenCall):Promise<Decision>{
    const call=JSON.parse(JSON.stringify(input)) as FrozenCall;
    delete call.args.owner_requested;
    scopeConfirmation(call.consent);
    check(!('effect' in call.args),'EFFECT_ARGUMENT_REMOVED');
    const requestId=digest({key:call.idempotency_key,context:call.consent.context,task_id:call.task_id});
    const cardId=nativeApprovalId(
      call.admission.d.principal_id,call.consent.context.run_id,requestId);
    const prior=await this.read<VoiceConfirmation>('voice-confirmations',cardId);
    if(prior){
      check(this.identity(prior.capability_call!)===this.identity(call),'CAPABILITY_FROZEN_CALL_CONFLICT',409);
      const saved=await this.read<Receipt>('capability-call-results',cardId),body=saved??this.waiting(prior);
      await this.ports.receipt(call,body,saved?'result':'waiting');
      return {action:'block',message:JSON.stringify(to_mcp_result(body))};
    }
    const decision=await decideConsent(this.ports.gates(call,false),call.consent,undefined,requestId);
    if(decision.action!=='approve')return decision;
    const record=await this.cards.openCall(call,requestId,decision.message),body=this.waiting(record);
    await this.ports.receipt(call,body,'waiting');
    return {action:'block',message:JSON.stringify(to_mcp_result(body))};
  }
  private waiting(record:VoiceConfirmation):Receipt{
    const rows=record.capability_call?.consent.work_items;
    return {...waiting({status:{reason_code:'needs_confirmation'},next:{waiting_on:'owner',
      needs_confirmation:record.confirmation_id,until:new Date(record.expires_at_ms).toISOString()}}),
      ...(rows?{job:{id:record.capability_call!.idempotency_key,revision:1},work_items:rows.map(row=>({...row,state:'waiting' as const,effect_refs:[]}))}:{})};
  }
  async answer(id:string,device:{principal_id:string;device_id:string;device_type:string},choice:'approve'|'deny'):Promise<void>{
    const {record,decision}=await this.cards.decide(id,device,choice);
    // A scope panel's success ACK means its grant is durable, not that native editing is finished.
    if(decision.choice!=='deny'&&record.capability_call?.consent.scope?.request){
      const call=record.capability_call,authorized=await decideConsent(this.ports.gates(call,true),call.consent,
        {request_id:record.approval_request_id!,confirmation:decision.confirmation as OwnerConfirmation});
      if(authorized.action!=='allow'){
        void this.settle(record).catch(error=>this.ports.error(error));
        check(false,'SCOPE_CONFIRMATION_NOT_GRANTED',409);
      }
    }
    // Existing single-call decisions retain their immediate durable ACK.
    void this.settle(record).catch(error=>this.ports.error(error));
  }
  recover():Promise<void>{
    if(this.closed)return Promise.resolve();
    return this.recovery??=this.restore().finally(()=>{this.recovery=undefined;});
  }
  private async restore():Promise<void>{
    for(const key of await this.storage.list('voice-confirmations')){
      if(this.closed)return;
      try {
      const record=(await this.read<VoiceConfirmation>('voice-confirmations',key))!;
      if(record.kind!=='capability_call')continue;
      const notification=await this.read<Notification>('capability-call-notifications',key);
      if(notification&&notification.state!=='pending')continue;
      const decision=await this.read<VoiceConfirmationDecision>('voice-confirmation-decisions',key);
      if(this.closed)return;
      if(decision||this.cards.callExpired(record))await this.settle(record);
      else await this.cards.openCall(record.capability_call!,record.approval_request_id!,record.text!);
      }catch(error){this.ports.error(error);}
    }
  }
  settle(record:VoiceConfirmation):Promise<Receipt>{
    const key=record.confirmation_id,existing=this.flights.get(key);
    if(existing)return existing;
    const flight=this.finish(record).finally(()=>{this.flights.delete(key);});
    this.flights.set(key,flight);return flight;
  }
  private uncertain(call:FrozenCall,reason:string):Receipt{
    return unknown({status:{reason_code:reason},unknowns:[{about:call.consent.target,why:reason}],
      values:[value('idempotency_key',call.idempotency_key,'key','observed','platform:frozen-call',new Date().toISOString())],
      next:{retry:call.retry??'after_check',check_with:call.check_with,waiting_on:'none'}});
  }
  private async finish(record:VoiceConfirmation):Promise<Receipt>{
    const key=record.confirmation_id,call=record.capability_call!;
    let body=await this.read<Receipt>('capability-call-results',key);
    if(!body){
      // Once dispatch was claimed, later permission changes cannot prove that the effect did not happen.
      if(await this.read('capability-call-executions',key))body=this.uncertain(call,'EXECUTION_RECOVERY_CHECK_REQUIRED');
      else {
        const decision=await this.read<VoiceConfirmationDecision>('voice-confirmation-decisions',key)??await this.cards.expireCall(record);
        if(decision.choice==='deny')body=cancelled({status:{reason_code:decision.reason==='timeout'?'confirmation_expired':
          decision.reason==='interrupted'?'confirmation_cancelled':'confirmation_denied'}});
        else {
          const authorized=await decideConsent(this.ports.gates(call,true),call.consent,
            {request_id:record.approval_request_id!,confirmation:decision.confirmation as OwnerConfirmation});
          if(authorized.action!=='allow')body=cancelled({status:{reason_code:'confirmation_not_granted'}});
          else {
            const token=randomUUID(),claim=await this.publish('capability-call-executions',key,{token});
            if(claim.token!==token)body=this.uncertain(call,'EXECUTION_RECOVERY_CHECK_REQUIRED');
            else {
              try{body=await this.withCallOwner(call.consent.context,call.admission,()=>this.ports.execute(structuredClone(call)));}
              catch{body=this.uncertain(call,'TRANSPORT_DISCONNECTED');}
            }
          }
        }
      }
      const decision=await this.read<VoiceConfirmationDecision>('voice-confirmation-decisions',key);
      if(decision){
        const confirmation=decision.confirmation,source='platform:owner-decision',at=decision.confirmed_at;
        body={...body,values:[...body.values,
          value('confirmation_id',decision.confirmation_id,'none','observed',source,at),
          value('decision',decision.choice??decision.reason??'unresolved','none','observed',source,at),
          value('confirmed_at',at,'none','observed',source,at),
          value('decision_device',decision.device_id,'none','observed',source,at),
          ...(confirmation?[
            value('confirmed_by',confirmation.confirmed_by,'none','observed',source,at),
            value('confirmation_card',confirmation.confirmation_id,'none','observed',source,at),
            value('confirmation_surface',JSON.stringify(confirmation.surface),'none','observed',source,at)]:[]) ]};
      }
      if(call.preparation)body={...body,values:[...body.values,
        value('preparation_confirmation_id',key,'confirmation','observed','platform:frozen-call',new Date().toISOString())]};
      body=await this.publish('capability-call-results',key,body);
    }
    if(call.preparation){
      check(this.ports.finalize,'CAPABILITY_PREPARATION_FINALIZER_REQUIRED',503);
      await this.withCallOwner(call.consent.context,call.admission,()=>this.ports.finalize!(structuredClone(call),body!));
    }
    await this.ports.receipt(call,body,'result');
    const notification=await this.read<Notification>('capability-call-notifications',key);
    if(notification&&notification.state!=='pending')return body;
    const save=(value:Notification)=>this.storage.replace!('capability-call-notifications',key,Buffer.from(canonical(value)));
    await save({state:'pending'});
    try{await this.ports.followUp(call,body,`capability-result:${key}`);}
    catch(error){
      // The original source must still be authorized. Its removal ends this notification, not the effect or service.
      if(!(error instanceof ContractError)||error.status!==403)throw error;
      await save({state:'undeliverable',reason:error.code});return body;
    }
    // This acknowledges admission of the follow-up run. OUT still owns the device's rendered/played ACK.
    await save({state:'admitted'});
    return body;
  }
}
