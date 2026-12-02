import {check,ContractError,ownerActionGrant,type OwnerOriginResolver,type ProcessedEvent} from '../../contracts.ts';
import type {ToolCall} from '../../runtime.ts';
import type {OwnerConfirmation} from '../../hermes-client.ts';
import type {EffectKind} from '../../../../../../../capability/sdk/ts/receipt.ts';
import type {ScopeCall} from '../../../../../../../capability/sdk/ts/receipt.ts';
import type {ScopeConsentPort} from './scope-decision.ts';
import {bundledPackagePolicies,type PackageTool} from '../packages.ts';

/** gateway-api.v1 Decision; consent does not own the gateway or its catalog. */
export type Decision = {action:'allow'} | {action:'modify';args:Record<string,unknown>} |
  {action:'block';message:string} | {action:'approve';message:string;rule_key:string};
export interface ConsentApproval {request_id:string;confirmation:OwnerConfirmation}
export interface ConsentCall {
  context:ToolCall['context']; effect:EffectKind; target:string; task_type:string;
  owner_requested:boolean; summary?:string; confirmation_content?:string; ride_ok?:boolean;
  ride_origin?:string;
  display_name?:string;
  /** Resolved by the admission/catalog authorities, never by tool arguments. */
  scope_allowed:boolean; consent_required:boolean;
  invocation?:'interactive'|'background'|'cron';
  /** Manifest operation and platform-bound scope, never copied from model arguments. */
  operation_kind?:string; scope?:ScopeCall;
  preview_items?:string[];work_items?:import('../../../../../../../capability/contracts/work-items.ts').WorkItem[];
}
export interface ConsentPorts {
  owner_confirmation?:import('../../host-configuration.ts').OwnerConfirmationMode;
  ownerOrigin:OwnerOriginResolver;
  effectConsent(context:ToolCall['context'],effect:Record<string,unknown>,approved?:boolean,
    rideOk?:boolean,requestId?:string,confirmation?:OwnerConfirmation):Promise<{
      status:string;scope?:Record<string,unknown>;approval?:unknown;
    }>;
  /** Existing payment flow AND the executor's live cashier check; no remembered permission. */
  spend(call:ConsentCall,approval?:ConsentApproval):Promise<Decision>;
  /** Existing exact-candidate release authority; ordinary packages retain their current pipeline. */
  selfChange(call:ConsentCall,approval?:ConsentApproval):Promise<Decision>;
  scopes?:ScopeConsentPort;
}
const legacy = {observe:'read',owner_data:'file_edit',workspace:'file_edit',send:'send',account:'login',delete:'delete',physical:'external'} as const;
const confirmationLabel = {observe:'读取',owner_data:'修改资料',send:'发送内容',account:'账号操作',
  delete:'删除',physical:'现实操作',workspace:'工作区操作',spend:'付款',self_change:'系统变更'};

/** Execution packages supply observed destinations; the catalog, not model arguments, supplies their effects. */
export function decideExecutionBoundary(catalog:ReadonlyMap<string,PackageTool>,principal:string,
  input:{package:string;host?:string;application?:string}):Decision {
  const tools=[...catalog.values()].filter(tool=>!tool.principal_id||tool.principal_id===principal);
  const owner=tools.find(tool=>tool.package===input.package);
  check(owner,'CAPABILITY_PACKAGE_NOT_ENABLED',403);
  const value=(input.host??input.application)!.toLowerCase();
  const sender=[...tools,...bundledPackagePolicies.values()].find(tool=>(tool.effect==='send'||Object.values(tool.effect_by_arg??{}).some(classes=>
    Object.values(classes).includes('send')))&&
    (input.host?tool.network?.egress.some(host=>host.toLowerCase()===value):
      tool.send_applications?.some(app=>app.toLowerCase()===value)));
  if(sender)return {action:'block',message:`发送操作请改用 ${sender.package} 能力包。`};
  if(input.host&&!owner.network?.egress.some(host=>host.toLowerCase()===value))
    return {action:'block',message:'NETWORK_EGRESS_DENIED'};
  return {action:'allow'};
}

/** Only changes the trigger of the existing gates. Ungated families remain explicitly ungated. */
export async function decideConsent(ports:ConsentPorts,call:ConsentCall,
  approval?:ConsentApproval,requestId?:string,source?:ProcessedEvent):Promise<Decision> {
  const binding=approval?.request_id??requestId;
  const physical=call.effect==='physical';
  if(physical&&(!call.owner_requested||call.invocation==='background'||call.invocation==='cron'))
    return {action:'block',message:'PHYSICAL_OWNER_REQUEST_REQUIRED'};
  if(!call.scope_allowed)return {action:'block',message:'CAPABILITY_SCOPE_DENIED'};
  if(call.scope&&!ports.scopes)return {action:'block',message:'SCOPE_AUTHORITY_REQUIRED'};
  try {
    if(physical&&(!source||!call.ride_origin&&(source.media_type!=='app_event'&&source.intent_class!=='explicit_request'||
      !(await ownerActionGrant(source,ports.ownerOrigin,undefined,ports.owner_confirmation??'ask')).length)))
      return {action:'block',message:'PHYSICAL_OWNER_REQUEST_REQUIRED'};
    if(call.effect==='spend')return await ports.spend(call,approval);
    if(call.effect==='self_change')return await ports.selfChange(call,approval);
    if(!approval)await ports.scopes?.check(call);
    if(!physical&&call.effect!=='send')return {action:'allow'};
    const effect={kind:legacy[call.effect],task_type:call.task_type,requested:call.owner_requested,
      ...(call.effect==='send'?{recipient:call.target}:{}),...(!physical&&call.summary?{summary:call.summary.slice(0,240)}:{})};
    const result=await ports.effectConsent(call.context,effect,!!approval,physical?!!call.ride_origin:call.ride_ok===true,
      binding,approval?.confirmation);
    if(result.status==='allowed'){
      return {action:'allow'};
    }
    if(result.status==='revoked')return {action:'block',message:'授权已撤销'};
    if(result.status==='confirmation_required'&&physical)return {action:'block',message:'PHYSICAL_OWNER_REQUEST_REQUIRED'};
    if(result.status==='confirmation_required'&&call.invocation==='cron')return {action:'block',message:'EFFECT_CONFIRMATION_REQUIRES_OWNER_PHONE'};
    if(result.status==='confirmation_required')return {action:'approve',
      message:call.effect==='send'?`发给：${call.display_name??call.target}\n内容：${call.confirmation_content??call.summary??'（无内容预览）'}\n要发送吗？`:
        `请确认：${confirmationLabel[call.effect]}；对象：${call.target}${call.summary?'；内容预览：'+call.summary:''}`,
      rule_key:JSON.stringify(result.scope)};
    return {action:'block',message:'EFFECT_CONSENT_NOT_GRANTED'};
  } catch(error) {
    return {action:'block',message:error instanceof ContractError?error.code:'EFFECT_CONSENT_UNAVAILABLE'};
  }
}
