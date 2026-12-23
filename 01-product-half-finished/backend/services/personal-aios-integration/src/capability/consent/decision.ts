import {ContractError,type ProcessedEvent} from '../../contracts.ts';
import type {ToolCall} from '../../runtime.ts';
import type {OwnerConfirmation} from '../../hermes-client.ts';
import type {EffectKind} from '../../../../../../../capability/sdk/ts/receipt.ts';

/** gateway-api.v1 Decision; consent does not own the gateway or its catalog. */
export type Decision = {action:'allow'} | {action:'modify';args:Record<string,unknown>} |
  {action:'block';message:string} | {action:'approve';message:string;rule_key:string};
export interface ConsentApproval {request_id:string;confirmation:OwnerConfirmation}
export interface ConsentCall {
  context:ToolCall['context']; effect:EffectKind; target:string; task_type:string;
  summary?:string; confirmation_content?:string;
  display_name?:string;
  /** Resolved by the admission/catalog authorities, never by tool arguments. */
  scope_allowed:boolean; consent_required:boolean;
  invocation?:'interactive'|'background'|'cron';
  work_items?:import('../../../../../../../capability/contracts/work-items.ts').WorkItem[];
}
export interface ConsentPorts {
  send(context:ToolCall['context'],call:{recipient:string;task_type:string;summary?:string},
    approval?:ConsentApproval,requestId?:string):Promise<{
      status:string;scope?:Record<string,unknown>;approval?:unknown;
    }>;
  /** Existing payment flow AND the executor's live cashier check; no remembered permission. */
  spend(call:ConsentCall,approval?:ConsentApproval):Promise<Decision>;
  /** Existing exact-candidate release authority; ordinary packages retain their current pipeline. */
  selfChange(call:ConsentCall,approval?:ConsentApproval):Promise<Decision>;
}

/** Only changes the trigger of the existing gates. Ungated families remain explicitly ungated. */
export async function decideConsent(ports:ConsentPorts,call:ConsentCall,
  approval?:ConsentApproval,requestId?:string,_source?:ProcessedEvent):Promise<Decision> {
  if(!call.scope_allowed)return {action:'block',message:'CAPABILITY_SCOPE_DENIED'};
  try {
    if(call.effect==='spend')return await ports.spend(call,approval);
    if(call.effect==='self_change')return await ports.selfChange(call,approval);
    if(call.effect!=='send')return {action:'allow'};
    const result=await ports.send(call.context,{recipient:call.target,task_type:call.task_type,
      ...(call.summary?{summary:call.summary.slice(0,240)}:{})},approval,approval?.request_id??requestId);
    if(result.status==='allowed')return {action:'allow'};
    if(result.status==='revoked')return {action:'block',message:'授权已撤销'};
    if(result.status==='confirmation_required'&&call.invocation==='cron')return {action:'block',message:'EFFECT_CONFIRMATION_REQUIRES_OWNER_PHONE'};
    if(result.status==='confirmation_required')return {action:'approve',
      message:`发给：${call.display_name??call.target}\n内容：${call.confirmation_content??call.summary??'（无内容预览）'}\n要发送吗？`,
      rule_key:JSON.stringify(result.scope)};
    return {action:'block',message:'EFFECT_CONSENT_NOT_GRANTED'};
  } catch(error) {
    return {action:'block',message:error instanceof ContractError?error.code:'EFFECT_CONSENT_UNAVAILABLE'};
  }
}
