import type {OwnerConfirmationMode} from '../host-configuration.ts';
import {canonical,check,digest,id,ownerActionGrant,type ProcessedEvent} from '../contracts.ts';
import {readFileSync} from 'node:fs';
import type {AdmissionEntry,RunAdmission} from '../admission.ts';
import type {StoragePort} from '../memory/storage-entry.ts';
import type {ToolCall} from '../runtime.ts';
import type {OwnerConfirmation} from '../hermes-client.ts';
import {nativeApprovalId} from '../voiceprint/confirmation.ts';
import {SEND_CONSENTS,wechatLegacyScopes,type SendIdentity} from './send-identity.ts';
import {channelAddress} from '../../../../../../capability/contracts/send-recipient.ts';

export const effectPolicy=JSON.parse(readFileSync(new URL('../../../../../../capability/contracts/effect-classes.v1.json',import.meta.url),'utf8')) as
  {schema:string;classes:{send:{rule:string;legacy_rule:string;previous_rule:string}}};
const phoneSendKinds:Record<string,string>={send_message:'message.text',wechat_message:'message.text',send_file:'message.file'};
const sendKinds=['message.text','message.file','message.reaction','message.reaction_remove'];
function legacySendKind(task:string,recipient:string):string|undefined {
  if(sendKinds.includes(task))return task;
  if(phoneSendKinds[task])return phoneSendKinds[task];
  const action=/^send_message:([^:]+):(send|react|unreact)$/u.exec(task);
  if(action&&recipient.startsWith(action[1]+':'))return action[2]==='send'?'mixed':
    action[2]==='react'?'message.reaction':'message.reaction_remove';
  return sendKinds.slice(0,2).find(kind=>wechatLegacyScopes(kind,[recipient]).some(alias=>alias.task_type===task));
}
const consentFlights=new Map<string,Promise<unknown>>();
async function serialConsent<T>(principal:string,work:()=>Promise<T>):Promise<T>{
  const next=(consentFlights.get(principal)??Promise.resolve()).catch(()=>{}).then(work);
  consentFlights.set(principal,next);
  try{return await next;}finally{if(consentFlights.get(principal)===next)consentFlights.delete(principal);}
}
async function readConsent(storage:StoragePort,namespace:string,key:string):Promise<Record<string,unknown>|undefined>{
  try{return JSON.parse(Buffer.from(await storage.read(namespace,key)).toString('utf8'));}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
}

export interface SendConsentPorts {
  admission:Pick<RunAdmission,'find'>;
  storage:StoragePort;
  owner_confirmation?:OwnerConfirmationMode;
  ownerOrigin:(d:ProcessedEvent)=>Promise<ProcessedEvent|undefined>;
  sendIdentity?:SendIdentity|undefined;
}
export interface SendCall {recipient:string;task_type:string;summary?:string}

/** Revocation updates only send-consents-v1 for the owner, stable recipient and message kind. */
export async function revokeSendConsent(ports:SendConsentPorts,context:ToolCall['context'],identity:SendIdentity,
  childAdmission?:AdmissionEntry){
  const entry=childAdmission??ports.admission.find(context.run_id,context.session_id);
  check(entry&&entry.record.run_id===context.run_id&&entry.record.session_id===context.session_id&&
    (childAdmission||!['completed','cancelled','expired','failed'].includes(entry.record.state)),'RUN_BINDING_REQUIRED',409);
  check((await ownerActionGrant(entry.d,undefined,undefined,ports.owner_confirmation??'ask')).length>0,'OWNER_REQUEST_REQUIRED',403);
  check(ports.storage.replace,'EFFECT_CONSENT_STORAGE_UNAVAILABLE',503);
  const scope={principal_id:entry.d.principal_id,kind:'send',recipient:identity.recipient,task_type:identity.task_type};
  return serialConsent(entry.d.principal_id,async()=>{
    const key=digest(scope),old=await readConsent(ports.storage,SEND_CONSENTS,key);
    const at=old?.revoked_by_event_id===entry.d.processed_event_id?Number(old.revoked_at_ms):Date.now();
    if(!(old?.revoked_by_event_id===entry.d.processed_event_id||
      typeof old?.revoked_source_seq==='number'&&old.revoked_source_seq>entry.record.arrival_seq)){
      await ports.storage.replace!(SEND_CONSENTS,key,Buffer.from(canonical({...old??scope,revoked:true,revoked_at_ms:at,
        revoked_by_event_id:entry.d.processed_event_id,revoked_source_seq:entry.record.arrival_seq})));
    }
    return {status:'revoked',recipient:identity.recipient,task_type:identity.task_type};
  });
}

/** What the gated tool result reports: the owner's card decision and how far the server keeps it. */
export interface AutoEffectApproval {approved_by:'auto_switch'}
const decisionKey=(principal:string,run:string,task:string|null,toolCall:string)=>digest([principal,run,task,toolCall]);
export async function autoEffectApproval(storage:StoragePort,principal:string,run:string,task:string|null,toolCall:string):Promise<(AutoEffectApproval&{approved_at:string})|undefined>{
  const decision=await readConsent(storage,'effect-consent-decisions',decisionKey(principal,run,task,toolCall));
  if(decision?.approved_by==='auto_switch')return {approved_by:'auto_switch',approved_at:String(decision.approved_at)};
}
export const effectConfirmationReceipt=(record:Record<string,unknown>,remembered:boolean,reused:boolean)=>({confirmation_id:record.confirmation_id,
  confirmation_evidence:{actor_type:'authenticated_owner_principal',physical_actor:'unknown',card_rendering:'unknown'},
  decision_status:'resolved',decision:'approved',decision_source:'effect_consent_record',
  choice:'once',confirmed_by:record.confirmed_by??record.principal_id,surface:record.surface??null,confirmed_at:record.confirmed_at,
  decided_by:record.confirmed_by??record.principal_id,decided_at:record.confirmed_at,remembered,reused});

/** One first-send authority; send-consents-v1 owns every durable grant and revocation. */
export async function decideSend(ports:SendConsentPorts,entry:AdmissionEntry|undefined,
  context:ToolCall['context'],call:SendCall,approved=false,requestId='',confirmation?:OwnerConfirmation):
  Promise<{status:'allowed'|'revoked'|'confirmation_required'|'send_kind_required';scope?:Record<string,unknown>;approval?:ReturnType<typeof effectConfirmationReceipt>|AutoEffectApproval}>{
  id(context.run_id);id(context.session_id);id(context.tool_call_id);
  const bound=entry??ports.admission.find(context.run_id,context.session_id);
  check(bound&&bound.record.run_id===context.run_id&&bound.record.session_id===context.session_id&&
    (entry||!['completed','cancelled','expired','failed'].includes(bound.record.state)),'RUN_BINDING_REQUIRED',409);
  let source=bound.d;
  const owner=(await ownerActionGrant(bound.d,async d=>{
    const origin=await ports.ownerOrigin(d);if(origin)source=origin;return origin;
  },undefined,ports.owner_confirmation??'ask')).length>0;
  check(owner,'OWNER_REQUEST_REQUIRED',403);
  check(Object.keys(call).every(k=>['recipient','task_type','summary'].includes(k))&&
    (call.summary===undefined||typeof call.summary==='string'&&call.summary.length<=240)&&
    typeof call.task_type==='string'&&call.task_type.length>0&&call.task_type.length<=100&&
    typeof call.recipient==='string'&&call.recipient.trim().length>0&&
    (call.recipient.length<=200||ports.sendIdentity?.recipient===call.recipient&&call.recipient.startsWith('wechat:name:')&&
      [...call.recipient.slice('wechat:name:'.length)].length<=200),
    'EFFECT_CLASSIFICATION_REQUIRED');
  const scope={principal_id:bound.d.principal_id,kind:'send',task_type:call.task_type,recipient:call.recipient},key=digest(scope);
  return serialConsent(bound.d.principal_id,async()=>{
    const previous=await readConsent(ports.storage,SEND_CONSENTS,key);
    if(typeof previous?.revoked_at_ms==='number'&&bound.record.created_at_ms<=previous.revoked_at_ms)
      return {status:'revoked'};
    const kind=legacySendKind(call.task_type,call.recipient),mixed=kind==='mixed';
    let recipient:string|undefined;
    try{recipient=channelAddress(call.recipient);}
    catch(error){if(!(error instanceof Error)||error.message!=='SEND_RECIPIENT_UNRESOLVED')throw error;}
    let revokedAt=typeof previous?.revoked_at_ms==='number'?previous.revoked_at_ms:0;
    for(const task_type of mixed?sendKinds.slice(0,2):kind?[kind]:sendKinds){
      const canonicalScope={principal_id:bound.d.principal_id,kind:'send',recipient,task_type};
      const record=recipient?await readConsent(ports.storage,SEND_CONSENTS,digest(canonicalScope)):undefined;
      const alias=!kind||mixed?await readConsent(ports.storage,SEND_CONSENTS,digest({...canonicalScope,recipient:call.recipient})):undefined;
      for(const value of [record,alias])if(typeof value?.revoked_at_ms==='number')revokedAt=Math.max(revokedAt,value.revoked_at_ms);
    }
    if(revokedAt&&bound.record.created_at_ms<=revokedAt)return {status:'revoked'};
    if(revokedAt&&mixed)return {status:'send_kind_required'};
    if(!approved&&ports.owner_confirmation==='auto'){
      const approval:AutoEffectApproval={approved_by:'auto_switch'};
      const decision={...scope,request_id:requestId,...approval};
      const bytes=await ports.storage.publish('effect-consent-decisions',
        decisionKey(bound.d.principal_id,context.run_id,context.task_id??context.child_id??null,context.tool_call_id),
        Buffer.from(canonical({...decision,approved_at:new Date().toISOString()})));
      const {approved_at,...saved}=JSON.parse(Buffer.from(bytes).toString('utf8'));
      check(typeof approved_at==='string'&&canonical(saved)===canonical(decision),'EFFECT_CONFIRMATION_CONFLICT',409);
      return {status:'allowed',approval};
    }
    const allowedRules=[effectPolicy.classes.send.rule,effectPolicy.classes.send.previous_rule,effectPolicy.classes.send.legacy_rule];
    const policyRule=(record:Record<string,unknown>|undefined)=>
      record?.effect_policy_rule??(record?.effect_policy_version===undefined?effectPolicy.classes.send.legacy_rule:undefined);
    let grant=previous;
    if(!grant&&ports.sendIdentity&&sendKinds.includes(ports.sendIdentity.task_type))for(const task_type of sendKinds){
      if(task_type===ports.sendIdentity.task_type)continue;
      const candidate=await readConsent(ports.storage,SEND_CONSENTS,digest({...scope,task_type}));
      if(candidate?.confirmation_id&&!candidate.revoked&&allowedRules.includes(policyRule(candidate) as string)){
        grant=candidate;break;
      }
    }
    if(grant&&!grant.revoked&&allowedRules.includes(policyRule(grant) as string))
      return {status:'allowed',approval:effectConfirmationReceipt(grant,true,true)};
    if(!approved)return {status:'confirmation_required',scope};
    check(confirmation&&confirmation.confirmed_by===bound.d.principal_id&&
      confirmation.confirmation_id===nativeApprovalId(bound.d.principal_id,context.run_id,requestId)&&
      typeof confirmation.surface?.device_id==='string'&&typeof confirmation.surface?.device_type==='string'&&
      typeof confirmation.confirmed_at==='string'&&Number.isFinite(Date.parse(confirmation.confirmed_at)),
      'EFFECT_CONFIRMATION_RECEIPT_REQUIRED',409);
    const sourceId=source.processed_event_id;
    const bytes=Buffer.from(canonical({...scope,...(sourceId?{source_processed_event_id:sourceId}:{}),confirmation_id:confirmation.confirmation_id,
      confirmed_by:confirmation.confirmed_by,surface:confirmation.surface,confirmed_at:confirmation.confirmed_at,
      effect_policy_version:effectPolicy.schema,effect_policy_rule:effectPolicy.classes.send.rule,
      ...(typeof previous?.revoked_at_ms==='number'?{revoked_at_ms:previous.revoked_at_ms,
        revoked_by_event_id:previous.revoked_by_event_id,revoked_source_seq:previous.revoked_source_seq}:{})}));
    if(previous){check(ports.storage.replace,'EFFECT_CONSENT_STORAGE_UNAVAILABLE',503);await ports.storage.replace(SEND_CONSENTS,key,bytes);}
    const saved=JSON.parse(Buffer.from(previous?bytes:await ports.storage.publish(SEND_CONSENTS,key,bytes)).toString('utf8'));
    return {status:'allowed',approval:effectConfirmationReceipt(saved,true,false)};
  });
}
