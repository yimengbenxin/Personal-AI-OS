import {randomUUID} from 'node:crypto';
import {canonical,check,digest,ContractError} from '../../contracts.ts';
import type {StoragePort} from '../../memory/storage-entry.ts';
import type {OwnerConfirmation} from '../../hermes-client.ts';
import type {ToolCall} from '../../runtime.ts';
import {VoiceConfirmations,nativeApprovalId,type VoiceConfirmation,type VoiceConfirmationDecision} from '../../voiceprint/confirmation.ts';
import {decideConsent,type ConsentApproval,type ConsentPorts,type Decision} from './decision.ts';
import {scopeConfirmation} from './scope-view.ts';
import {effectPolicy} from '../../effect-consent.ts';
import {publicReceipt} from '../renderer.ts';
import type {FrozenCall} from './call.ts';
import {waiting,cancelled,unknown,value,to_mcp_result,type Receipt} from '../../../../../../../capability/sdk/ts/receipt.ts';

/** Implemented by the existing gateway/transport. No second ledger, dispatcher or renderer lives here. */
export interface ConfirmationPorts {
  gates(call:FrozenCall,approved:boolean):ConsentPorts;
  physicalPreview(call:FrozenCall):string|null;
  /** The kernel owns execution identity; confirmation only persists its occupied slot. */
  executionSlot(call:FrozenCall):string|undefined|Promise<string|undefined>;
  executionInput(call:FrozenCall):string;
  execute(call:FrozenCall):Promise<Receipt>;
  /** Exact fresh invocation result, read from the gateway ledger. */
  result(call:FrozenCall):Promise<Receipt|undefined>;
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
interface ConfirmationSlot {confirmation_id:string;identity:string;tool_name:string;input_digest?:string;
  publication?:{call:FrozenCall;request_id:string;question:string;expires_at_ms:number}}
interface Notification {state:'pending'|'admitted'|'undeliverable';reason?:string}
const notAuthorized=(decision:Decision)=>{
  const revoked=decision.action==='block'&&decision.message==='授权已撤销';
  return cancelled({status:{reason_code:revoked?'authorization_revoked':'confirmation_not_granted'},
    ...(revoked?{content:[{key:'拦截原因',text:'授权已撤销',provenance:'observed' as const}]}:{})});
};

/** Durable requests use the existing confirmation records; execution markers prevent approval reuse. */
export class CapabilityConfirmations {
  private readonly flights=new Map<string,Promise<Receipt>>();
  private readonly executions=new Map<string,Pick<FrozenCall,'admission'>>();
  private readonly preparations=new Map<string,{barrier:Promise<void>;scope:string|undefined}>();
  private preparationAdmission=Promise.resolve();
  private recovery:Promise<void>|undefined;
  private legacySlots:Promise<{known:Map<string,ConfirmationSlot>;unknown:Map<string,ConfirmationSlot>}>|undefined;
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
  private executionKey(context:ToolCall['context']):string{
    return digest([context.principal_id??null,context.profile??null,context.run_id,context.session_id,
      context.child_id??null,context.task_id??null,context.tool_call_id]);
  }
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
    const {admission,effect_policy_rule:_,business_request,...execution}=call;
    return canonical({...execution,principal_id:admission.d.principal_id,processed_event_id:admission.d.processed_event_id});
  }
  async preparing<T>(key:string,work:()=>Promise<T>,budget?:{scope:string;limit:number}):Promise<T>{
    const admission=this.preparationAdmission;
    let admitted!:()=>void;
    this.preparationAdmission=new Promise<void>(resolve=>{admitted=resolve;});
    let release!:()=>void;
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    const preparation={barrier,scope:budget?.scope};
    let prior:typeof preparation|undefined;
    await admission;
    try{
      prior=this.preparations.get(key);
      if(budget&&!prior){
        const held=new Set([...this.preparations].filter(([,row])=>row.scope===budget.scope).map(([id])=>id));
        let replay=false;
        for(const id of await this.storage.list('voice-confirmations')){
          const record=await this.read<VoiceConfirmation>('voice-confirmations',id),call=record?.capability_call;
          if(call?.preparation&&call.tool_name===budget.scope){
            const original=digest([record!.principal_id,call.consent.context.run_id,call.task_id,call.consent.context.tool_call_id]);
            if(original===key)replay=true;
            if(!await this.read('capability-call-results',id))held.add(original);
          }
        }
        // The same frozen call may be both in flight and durable. Count its preparation only once.
        check(replay||held.size<budget.limit,'CAPABILITY_PREPARATION_LIMIT',429);
        if(replay)preparation.scope=undefined; // Its durable record already owns the lifecycle; this only replays it.
      }
      this.preparations.set(key,preparation);
    }finally{admitted();}
    await prior?.barrier;
    try{return await work();}
    finally{release();if(this.preparations.get(key)===preparation)this.preparations.delete(key);}
  }
  /** The confirmation id this call's preparation will have; a package may name its prepared resource by it. */
  preparationId(principal:string,context:ToolCall['context'],taskId:string,idempotencyKey:string):string{
    return nativeApprovalId(principal,context.run_id,digest({key:idempotencyKey,context,task_id:taskId}));
  }
  async replayPreparation(principal:string,context:ToolCall['context'],taskId:string,idempotencyKey:string,
    toolName:string,input:Record<string,unknown>):Promise<Decision|undefined>{
    const id=this.preparationId(principal,context,taskId,idempotencyKey);
    const record=await this.read<VoiceConfirmation>('voice-confirmations',id),claim=await this.read<{call?:FrozenCall}>('capability-call-executions',id),
      call=record?.capability_call??claim?.call;
    if(!call?.preparation)return;
    check(call.tool_name===toolName&&canonical(call.preparation.input)===canonical(input),'CAPABILITY_FROZEN_CALL_CONFLICT',409);
    const saved=record?await this.read<Receipt>('capability-call-results',id):await this.ports.result(call),
      body=saved??(record?this.waiting(record):this.uncertain(call,'EXECUTION_RECOVERY_CHECK_REQUIRED'));
    if(record)await this.ports.receipt(call,body,saved?'result':'waiting');
    return {action:'block',message:JSON.stringify(to_mcp_result(publicReceipt(body)))};
  }
  async holdsPreparation(principal:string,context:ToolCall['context'],taskId:string,idempotencyKey:string,
    resource:Record<string,unknown>):Promise<boolean>{
    const record=await this.read<VoiceConfirmation>('voice-confirmations',this.preparationId(principal,context,taskId,idempotencyKey));
    return !!record?.capability_call?.preparation&&canonical(record.capability_call.preparation.resource)===canonical(resource);
  }
  async originalCall(principal:string,packageId:string,confirmationId:string):Promise<{
    confirmation_id:string;tool_name:string;summary?:string|undefined;args:Record<string,unknown>}>{
    check(/^[a-f0-9]{64}$/.test(confirmationId),'CAPABILITY_ORIGINAL_CALL_REQUIRED',403);
    const record=await this.read<VoiceConfirmation>('voice-confirmations',confirmationId);
    const claim=await this.read<{call?:FrozenCall}>('capability-call-executions',confirmationId);
    let call=record?.capability_call??claim?.call;
    check(call&&call.admission.d.principal_id===principal&&call.package===packageId&&
      (!record||record.kind==='capability_call'&&record.principal_id===principal),'CAPABILITY_ORIGINAL_CALL_REQUIRED',403);
    if(claim?.call){
      check(claim.call.admission.d.principal_id===principal&&claim.call.package===packageId,
        'CAPABILITY_ORIGINAL_CALL_REQUIRED',403);
      call=claim.call;
    }
    const result=claim?.call?await this.ports.result(call!):await this.read<Receipt>('capability-call-results',confirmationId);
    check(result&&!['waiting','running','accepted'].includes(result.status.state),'CAPABILITY_ORIGINAL_CALL_NOT_SETTLED',409);
    return {confirmation_id:confirmationId,tool_name:call!.tool_name,summary:call!.consent.summary,args:structuredClone(call!.args)};
  }
  private async slot(principal:string,kernelKey:string,context:Pick<ToolCall['context'],'run_id'|'tool_call_id'>):Promise<ConfirmationSlot|undefined>{
    const key=digest(kernelKey),held=await this.read<ConfirmationSlot>('capability-confirmation-slots',key);
    if(held)return held;
    this.legacySlots??=(async()=>{
      const known=new Map<string,ConfirmationSlot>(),unknown=new Map<string,ConfirmationSlot>();
      for(const id of await this.storage.list('voice-confirmations')){
        const prior=(await this.read<VoiceConfirmation>('voice-confirmations',id))?.capability_call;
        if(prior){const slot=await this.ports.executionSlot(prior),context=prior.consent.context;
          const target=slot===undefined?unknown:known,key=slot===undefined?
            digest([prior.admission.d.principal_id,context.run_id,context.tool_call_id]):digest(slot);
          if(!target.has(key))target.set(key,{confirmation_id:id,identity:digest(this.identity(prior)),tool_name:prior.tool_name});}
      }
      return {known,unknown};
    })();
    const slots=await this.legacySlots;
    return slots.known.get(key)??slots.unknown.get(digest([principal,context.run_id,context.tool_call_id]));
  }
  async assertExecutionSlot(principal:string,kernelKey:string,tool:string,input:string,
    context:Pick<ToolCall['context'],'run_id'|'tool_call_id'>):Promise<Decision|undefined>{
    const held=await this.slot(principal,kernelKey,context);if(!held)return;
    check(held.tool_name===tool&&(held.input_digest===undefined||held.input_digest===digest(input)),'CAPABILITY_FROZEN_CALL_CONFLICT',409);
    const record=held.publication?await this.finishPublication(digest(kernelKey),held):
      await this.read<VoiceConfirmation>('voice-confirmations',held.confirmation_id);
    if(!record)return {action:'block',message:'本次调用正在等待主人确认，请勿重复执行。'};
    check(record.principal_id===principal,'CAPABILITY_FROZEN_CALL_CONFLICT',409);
    const saved=await this.read<Receipt>('capability-call-results',held.confirmation_id),body=saved??this.waiting(record);
    await this.ports.receipt(record.capability_call!,body,saved?'result':'waiting');
    return {action:'block',message:JSON.stringify(to_mcp_result(publicReceipt(body)))};
  }
  private async finishPublication(key:string,slot:ConfirmationSlot):Promise<VoiceConfirmation>{
    const {publication,...settled}=slot,held=publication!;
    check(slot.identity===digest(this.identity(held.call))&&slot.confirmation_id===nativeApprovalId(
      held.call.admission.d.principal_id,held.call.consent.context.run_id,held.request_id),'CAPABILITY_FROZEN_CALL_CONFLICT',409);
    const record=await this.cards.openCall(held.call,held.request_id,held.question,held.expires_at_ms);
    check(this.storage.replace,'CAPABILITY_CONFIRMATION_STORAGE_UNAVAILABLE',503);
    await this.storage.replace('capability-confirmation-slots',key,Buffer.from(canonical(settled)));
    return record;
  }
  private async reserveSlot(call:FrozenCall,cardId:string,requestId:string,question:string):Promise<{key:string;slot:ConfirmationSlot}>{
    const kernelKey=await this.ports.executionSlot(call),principal=call.admission.d.principal_id;
    check(kernelKey!==undefined,'EXECUTION_IDENTITY_REQUIRED',409);
    const existing=await this.slot(principal,kernelKey,call.consent.context);
    const key=digest(kernelKey),held=await this.publish('capability-confirmation-slots',key,existing??{
      confirmation_id:cardId,identity:digest(this.identity(call)),tool_name:call.tool_name,input_digest:digest(this.ports.executionInput(call)),
      publication:{call,request_id:requestId,question,expires_at_ms:this.cards.callDeadline()}});
    check(held.confirmation_id===cardId&&held.identity===digest(this.identity(call)),'CAPABILITY_FROZEN_CALL_CONFLICT',409);
    return {key,slot:held};
  }
  async decide(input:FrozenCall):Promise<Decision>{
    const call=JSON.parse(JSON.stringify(input)) as FrozenCall;
    if(call.consent.effect==='physical'&&call.consent.summary!==this.ports.physicalPreview(call))
      return {action:'block',message:'PHYSICAL_PREVIEW_REQUIRED'};
    scopeConfirmation(call.consent);
    const requestId=digest({key:call.idempotency_key,context:call.consent.context,task_id:call.task_id});
    const cardId=nativeApprovalId(
      call.admission.d.principal_id,call.consent.context.run_id,requestId);
    const prior=await this.read<VoiceConfirmation>('voice-confirmations',cardId);
    if(prior){
      check(this.identity(prior.capability_call!)===this.identity(call),'CAPABILITY_FROZEN_CALL_CONFLICT',409);
      const saved=await this.read<Receipt>('capability-call-results',cardId),body=saved??this.waiting(prior);
      await this.ports.receipt(call,body,saved?'result':'waiting');
      return {action:'block',message:JSON.stringify(to_mcp_result(publicReceipt(body)))};
    }
    if(call.consent.effect==='send')call.effect_policy_rule=effectPolicy.classes.send.rule;
    const decision=await decideConsent(this.ports.gates(call,false),call.consent,undefined,requestId,call.admission.d);
    if(decision.action==='block')return decision;
    if(decision.action==='allow'){
      if(call.preparation){
        const token=randomUUID(),claim=await this.publish('capability-call-executions',cardId,
          {token,context:call.consent.context,task_id:call.task_id,idempotency_key:call.idempotency_key,call});
        if(claim.token!==token)return {action:'block',message:JSON.stringify(to_mcp_result(publicReceipt(this.uncertain(call,'EXECUTION_RECOVERY_CHECK_REQUIRED'))))};
      }
      return {action:'allow'};
    }
    if(decision.action!=='approve')return decision;
    const reserved=await this.reserveSlot(call,cardId,requestId,decision.message);
    const record=reserved.slot.publication?await this.finishPublication(reserved.key,reserved.slot):
      await this.cards.openCall(call,requestId,decision.message),body=this.waiting(record);
    await this.ports.receipt(call,body,'waiting');
    return {action:'block',message:JSON.stringify(to_mcp_result(publicReceipt(body)))};
  }
  private waiting(record:VoiceConfirmation):Receipt{
    const rows=record.capability_call?.consent.work_items;
    return {...waiting({status:{reason_code:'needs_confirmation'},next:{waiting_on:'owner',
      needs_confirmation:record.confirmation_id,until:new Date(record.expires_at_ms).toISOString()}}),
      ...(rows?{job:{id:record.capability_call!.idempotency_key,revision:1},work_items:rows.map(row=>({...row,state:'waiting' as const,effect_refs:[]}))}:{})};
  }
  async answer(id:string,device:{principal_id:string;device_id:string;device_type:string},choice:'approve'|'deny'):Promise<void>{
    const {record}=await this.cards.decide(id,device,choice);
    void this.settle(record).catch(error=>this.ports.error(error));
  }
  /** Restore unexpired undecided capability_call cards from durable storage without calling Hermes. */
  async restorePending():Promise<{restored:number}>{
    if(this.closed)return {restored:0};
    let restored=0;
    for(const key of await this.storage.list('voice-confirmations')){
      if(this.closed)break;
      const record=await this.read<VoiceConfirmation>('voice-confirmations',key);
      if(!record||record.kind!=='capability_call')continue;
      const notification=await this.read<Notification>('capability-call-notifications',key);
      if(notification&&notification.state!=='pending')continue;
      if(await this.read<Receipt>('capability-call-results',key))continue;
      if(await this.read<VoiceConfirmationDecision>('voice-confirmation-decisions',key))continue;
      if(this.cards.callExpired(record))continue;
      if(this.cards.restorePending(record))restored++;
    }
    return {restored};
  }
  recover():Promise<void>{
    if(this.closed)return Promise.resolve();
    return this.recovery??=this.restore().finally(()=>{this.recovery=undefined;});
  }
  private async restore():Promise<void>{
    for(const key of await this.storage.list('capability-confirmation-slots')){
      if(this.closed)return;
      try{
        const slot=await this.read<ConfirmationSlot>('capability-confirmation-slots',key);
        if(slot?.publication){const record=await this.finishPublication(key,slot);
          const saved=await this.read<Receipt>('capability-call-results',slot.confirmation_id);
          await this.ports.receipt(record.capability_call!,saved??this.waiting(record),saved?'result':'waiting');}
      }catch(error){this.ports.error(error);}
    }
    for(const key of await this.storage.list('voice-confirmations')){
      if(this.closed)return;
      try {
      const record=(await this.read<VoiceConfirmation>('voice-confirmations',key))!;
      if(record.kind!=='capability_call')continue;
      const notification=await this.read<Notification>('capability-call-notifications',key);
      if(notification&&notification.state!=='pending')continue;
      const decision=await this.read<VoiceConfirmationDecision>('voice-confirmation-decisions',key);
      if(this.closed)return;
      const call=record.capability_call!;
      if(!decision&&!['send','spend'].includes(call.consent.effect)){
        const current=await decideConsent(this.ports.gates(call,false),call.consent,undefined,record.approval_request_id,call.admission.d);
        if(current.action==='allow'||call.consent.effect==='physical'&&current.action==='block'){
          await this.publish('capability-call-results',key,cancelled({status:{reason_code:'confirmation_no_longer_required'},
            content:[{key:'confirmation',text:'确认规则已改变，原调用没有执行；请用新调用继续。',provenance:'observed'}],next:{retry:'allowed'}}));
          this.cards.removePending(record);
          await this.settle(record);continue;
        }
      }
      if(decision||this.cards.callExpired(record))await this.settle(record);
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
    if(call.package==='wechat-mac'&&call.send_identity&&call.consent.display_name){
      const recipient=`wechat:name:${call.consent.display_name.normalize('NFC')}`;
      call.consent.target=recipient;call.send_identity={...call.send_identity,recipient,legacy:[]};
      call.args.recipient=call.consent.display_name;delete call.args.chat_identity;
    }
    let body=await this.read<Receipt>('capability-call-results',key);
    if(!body){
      // Once dispatch was claimed, later permission changes cannot prove that the effect did not happen.
      if(await this.read('capability-call-executions',key))body=this.uncertain(call,'EXECUTION_RECOVERY_CHECK_REQUIRED');
      else {
        const decision=await this.read<VoiceConfirmationDecision>('voice-confirmation-decisions',key)??await this.cards.expireCall(record);
        if(decision.choice==='deny')body=cancelled({status:{reason_code:decision.reason==='timeout'?'confirmation_expired':
          decision.reason==='interrupted'?'confirmation_cancelled':'confirmation_denied'},
          ...(decision.reason==='timeout'||decision.confirmation?{content:[{key:'confirmation',
            text:decision.reason==='timeout'?'主人没有回应，确认已过期。':'主人拒绝了这次请求。',provenance:'observed' as const}]}:{})});
        else if(call.consent.effect==='physical')body=cancelled({status:{reason_code:'physical_confirmation_obsolete'}});
        else {
          const authorized=await decideConsent(this.ports.gates(call,true),call.consent,
            {request_id:record.approval_request_id!,confirmation:decision.confirmation as OwnerConfirmation},undefined,call.admission.d);
          if(authorized.action!=='allow')body=notAuthorized(authorized);
          else {
            const token=randomUUID(),claim=await this.publish('capability-call-executions',key,{token,call});
            if(claim.token!==token)body=this.uncertain(call,'EXECUTION_RECOVERY_CHECK_REQUIRED');
            else try{body=await this.withCallOwner(call.consent.context,call.admission,()=>this.ports.execute(structuredClone(call)));}
              catch(error){this.ports.error(error);body=this.uncertain(call,'TRANSPORT_DISCONNECTED');}
          }
        }
      }
      const decision=await this.read<VoiceConfirmationDecision>('voice-confirmation-decisions',key);
      if(decision?.confirmation){
        const confirmation=decision.confirmation,source='platform:owner-decision',at=decision.confirmed_at;
        body={...body,...(decision.choice!=='deny'&&confirmation.surface.device_type==='mac'?
          {content:[...body.content,{key:'confirmation',text:'主人在 Mac 上已确认。',provenance:'observed' as const}]}:{}),values:[...body.values,
          value('confirmation_id',decision.confirmation_id,'none','observed',source,at),
          value('decision',decision.choice==='deny'?'deny':'approve','none','observed',source,at),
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
