import type {OwnerConfirmationMode} from './host-configuration.ts';
import {canonical,check,digest,id,ownerActionGrant,type ProcessedEvent} from './contracts.ts';
import {readFileSync} from 'node:fs';
import type {AdmissionEntry,RunAdmission} from './admission.ts';
import type {StoragePort} from './memory/storage-entry.ts';
import type {ToolCall} from './runtime.ts';
import type {OwnerConfirmation} from './hermes-client.ts';
import {nativeApprovalId} from './voiceprint/confirmation.ts';
import {SEND_CONSENTS,wechatLegacyScopes,type SendIdentity} from './capability/send-identity.ts';
import {channelAddress} from '../../../../../capability/contracts/send-recipient.ts';

export const effectPolicy=JSON.parse(readFileSync(new URL('../../../../../capability/contracts/effect-classes.v1.json',import.meta.url),'utf8')) as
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

/** Revocation changes the existing scope records, including their known legacy projections. */
export async function revokeSendConsent(ports:Parameters<typeof effectConsent>[0],context:ToolCall['context'],identity:SendIdentity,
  childAdmission?:AdmissionEntry){
  const entry=childAdmission??ports.admission.find(context.run_id,context.session_id);
  check(entry&&entry.record.run_id===context.run_id&&entry.record.session_id===context.session_id&&
    (childAdmission||!['completed','cancelled','expired','failed'].includes(entry.record.state)),'RUN_BINDING_REQUIRED',409);
  check((await ownerActionGrant(entry.d,undefined,undefined,ports.owner_confirmation??'ask')).length>0,'OWNER_REQUEST_REQUIRED',403);
  check(ports.storage.replace,'EFFECT_CONSENT_STORAGE_UNAVAILABLE',503);
  const scope={principal_id:entry.d.principal_id,kind:'send',recipient:identity.recipient,task_type:identity.task_type};
  return serialConsent(entry.d.principal_id,async()=>{
    const previous=await readConsent(ports.storage,SEND_CONSENTS,digest(scope));
    const at=previous?.revoked_by_event_id===entry.d.processed_event_id?Number(previous.revoked_at_ms):Date.now();
    const action:Record<string,string>={'message.text':'send','message.file':'send',
      'message.reaction':'react','message.reaction_remove':'unreact'};
    const legacy=[...identity.legacy??[]],recipients=new Set([identity.recipient,...legacy.map(alias=>alias.recipient)]);
    for(const recipient of recipients){
      if(recipient!==identity.recipient)legacy.push({recipient,task_type:identity.task_type});
      if(action[identity.task_type])legacy.push({recipient,task_type:`send_message:${recipient.split(':',1)[0]}:${action[identity.task_type]}`});
      for(const [task_type,kind] of Object.entries(phoneSendKinds))if(kind===identity.task_type)legacy.push({recipient,task_type});
    }
    if(action[identity.task_type])for(const key of await ports.storage.list('effect-consents')){
      const old=await readConsent(ports.storage,'effect-consents',key);
      if(old?.principal_id!==entry.d.principal_id||old.kind!=='send'||old.run_id!==undefined||old.tool_call_id!==undefined||
        typeof old.recipient!=='string'||typeof old.task_type!=='string')continue;
      const oldKind=legacySendKind(old.task_type,old.recipient);
      if(oldKind==='mixed'?!sendKinds.slice(0,2).includes(identity.task_type):oldKind&&oldKind!==identity.task_type)continue;
      let same=recipients.has(old.recipient);
      if(!same)try{same=channelAddress(old.recipient)===identity.recipient;}
      catch(error){if(!(error instanceof Error)||error.message!=='SEND_RECIPIENT_UNRESOLVED')throw error;}
      if(same)legacy.push({recipient:old.recipient,task_type:old.task_type});
    }
    for(const [namespace,value] of [[SEND_CONSENTS,scope],['effect-consents',scope],
      ...legacy.map(alias=>['effect-consents',{...scope,...alias}] as const)] as const){
      const key=digest(value),old=await readConsent(ports.storage,namespace,key);
      if(old?.revoked_by_event_id===entry.d.processed_event_id||
        typeof old?.revoked_source_seq==='number'&&old.revoked_source_seq>entry.record.arrival_seq)continue;
      await ports.storage.replace!(namespace,key,Buffer.from(canonical({...old??value,revoked:true,revoked_at_ms:at,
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

/** One first-send and per-request effect authority; existing storage owns every decision. */
export async function effectConsent(ports:{admission:Pick<RunAdmission,'find'>;storage:StoragePort;
  owner_confirmation?:OwnerConfirmationMode;ownerOrigin:(d:ProcessedEvent)=>Promise<ProcessedEvent|undefined>;paymentSource:(run:string)=>{ride_allowed:boolean};sendIdentity?:SendIdentity|undefined},
  context:ToolCall['context'],effect:Record<string,unknown>,approved=false,rideOk=false,approvalRequestId='',confirmation?:OwnerConfirmation,
  childAdmission?:AdmissionEntry):Promise<{status:string;scope?:Record<string,unknown>;approval?:ReturnType<typeof effectConfirmationReceipt>|AutoEffectApproval;confirmation_id?:string}>{
  id(context.run_id);id(context.session_id);id(context.tool_call_id);
  const entry=childAdmission??ports.admission.find(context.run_id,context.session_id);
  check(entry&&entry.record.run_id===context.run_id&&entry.record.session_id===context.session_id&&
    (childAdmission||!['completed','cancelled','expired','failed'].includes(entry.record.state)),'RUN_BINDING_REQUIRED',409);
  // A card holds its original invocation even after approval creates a reusable scope.
  // Only the follow-up's new context may consume that approval or use the scope.
  if(!approved&&effect.kind==='send'){
    const confirmationId=nativeApprovalId(entry.d.principal_id,context.run_id,digest(context));
    const held=await readConsent(ports.storage,'voice-confirmations',confirmationId);
    if(held?.kind==='effect_consent')return {status:'confirmation_required',confirmation_id:confirmationId};
  }
  return decideEffectConsent(ports,entry,context,effect,approved,rideOk,approvalRequestId,confirmation);
}

/** A platform-frozen call outlives its native run. The card retains its original admission, never a new model call. */
export async function confirmFrozenEffect(ports:Parameters<typeof effectConsent>[0],entry:AdmissionEntry,
  context:ToolCall['context'],effect:Record<string,unknown>,rideOk:boolean,requestId:string,confirmation:OwnerConfirmation){
  check(entry.record.run_id===context.run_id&&entry.record.session_id===context.session_id,'RUN_BINDING_REQUIRED',409);
  return decideEffectConsent(ports,entry,context,effect,true,rideOk,requestId,confirmation);
}

async function decideEffectConsent(ports:Parameters<typeof effectConsent>[0],entry:AdmissionEntry,
  context:ToolCall['context'],effect:Record<string,unknown>,approved:boolean,rideOk:boolean,approvalRequestId:string,confirmation?:OwnerConfirmation,confirmationRunId=context.run_id):
  Promise<{status:string;scope?:Record<string,unknown>;approval?:ReturnType<typeof effectConfirmationReceipt>|AutoEffectApproval}>{
  let source=entry.d;
  const owner=(await ownerActionGrant(entry.d,async d=>{
    const origin=await ports.ownerOrigin(d);if(origin)source=origin;return origin;
  },undefined,ports.owner_confirmation??'ask')).length>0;
  const approvedRide=rideOk&&effect.kind==='external'&&effect.requested===true&&ports.paymentSource(context.run_id).ride_allowed;
  check(owner||approvedRide,'OWNER_REQUEST_REQUIRED',403);
  check(Object.keys(effect).every(k=>['kind','recipient','task_type','requested','summary'].includes(k))&&
    (effect.summary===undefined||typeof effect.summary==='string'&&effect.summary.length<=240)&&
    ['read','file_edit','send','login','delete','external'].includes(String(effect.kind))&&typeof effect.requested==='boolean'&&
    typeof effect.task_type==='string'&&effect.task_type.length>0&&effect.task_type.length<=100&&
    (effect.kind!=='send'||typeof effect.recipient==='string'&&effect.recipient.trim().length>0&&effect.recipient.length<=200),
    'EFFECT_CLASSIFICATION_REQUIRED');
  const sending=effect.kind==='send';
  if(!sending)return {status:effect.kind==='external'&&!effect.requested?'rejected':'allowed'};
  const scope={principal_id:entry.d.principal_id,kind:effect.kind,task_type:effect.task_type,recipient:effect.recipient},key=digest(scope);
  const decide=async()=>{
  const previous=await readConsent(ports.storage,'effect-consents',key);
  const remembered=previous;
  if(sending&&typeof remembered?.revoked_at_ms==='number'&&entry.record.created_at_ms<=remembered.revoked_at_ms)
    return {status:'revoked'};
  if(sending){
    const kind=legacySendKind(effect.task_type as string,effect.recipient as string),mixed=kind==='mixed';
    let recipient:string|undefined;
    try{recipient=channelAddress(effect.recipient as string);}
    catch(error){if(!(error instanceof Error)||error.message!=='SEND_RECIPIENT_UNRESOLVED')throw error;}
    let revokedAt=typeof remembered?.revoked_at_ms==='number'?remembered.revoked_at_ms:0;
    for(const task_type of mixed?sendKinds.slice(0,2):kind?[kind]:sendKinds){
      const scope={principal_id:entry.d.principal_id,kind:'send',recipient,task_type};
      const record=recipient?await readConsent(ports.storage,SEND_CONSENTS,digest(scope)):undefined;
      const alias=!kind||mixed?await readConsent(ports.storage,'effect-consents',digest({...scope,recipient:effect.recipient})):undefined;
      for(const value of [record,alias])if(typeof value?.revoked_at_ms==='number')revokedAt=Math.max(revokedAt,value.revoked_at_ms);
    }
    if(revokedAt&&entry.record.created_at_ms<=revokedAt)return {status:'revoked'};
    if(revokedAt&&mixed)return {status:'send_kind_required'};
  }
  if(!approved&&ports.owner_confirmation==='auto'){
    const approval:AutoEffectApproval={approved_by:'auto_switch'};
    const decision={...scope,request_id:approvalRequestId,...approval};
    const bytes=await ports.storage.publish('effect-consent-decisions',
      decisionKey(entry.d.principal_id,context.run_id,context.task_id??context.child_id??null,context.tool_call_id),
      Buffer.from(canonical({...decision,approved_at:new Date().toISOString()})));
    const {approved_at,...saved}=JSON.parse(Buffer.from(bytes).toString('utf8'));
    check(typeof approved_at==='string'&&canonical(saved)===canonical(decision),'EFFECT_CONFIRMATION_CONFLICT',409);
    return {status:'allowed',approval};
  }
  let grant=previous;
  if(!grant&&ports.sendIdentity&&sendKinds.includes(ports.sendIdentity.task_type))for(const task_type of sendKinds){
    if(task_type===ports.sendIdentity.task_type)continue;
    const candidate=await readConsent(ports.storage,SEND_CONSENTS,digest({...scope,task_type}));
    const rule=candidate?.effect_policy_rule??(candidate?.effect_policy_version===undefined?effectPolicy.classes.send.legacy_rule:undefined);
    if(candidate?.confirmation_id&&!candidate.revoked&&[effectPolicy.classes.send.rule,effectPolicy.classes.send.previous_rule,effectPolicy.classes.send.legacy_rule].includes(rule as string)){
      grant=candidate;break;
    }
  }
  const rule=grant?.effect_policy_rule??(grant?.effect_policy_version===undefined?effectPolicy.classes.send.legacy_rule:undefined);
  if(grant&&!grant.revoked&&[effectPolicy.classes.send.rule,effectPolicy.classes.send.previous_rule,effectPolicy.classes.send.legacy_rule].includes(rule as string))
    return {status:'allowed',approval:effectConfirmationReceipt(grant,true,true)};
  if(!approved)return {status:'confirmation_required',scope};
  check(confirmation&&confirmation.confirmed_by===entry.d.principal_id&&
    confirmation.confirmation_id===nativeApprovalId(entry.d.principal_id,confirmationRunId,approvalRequestId)&&
    typeof confirmation.surface?.device_id==='string'&&typeof confirmation.surface?.device_type==='string'&&
    typeof confirmation.confirmed_at==='string'&&Number.isFinite(Date.parse(confirmation.confirmed_at)),
    'EFFECT_CONFIRMATION_RECEIPT_REQUIRED',409);
  const sourceId=(owner?source:entry.d).processed_event_id;
  const bytes=Buffer.from(canonical({...scope,...(sourceId?{source_processed_event_id:sourceId}:{}),confirmation_id:confirmation.confirmation_id,
    confirmed_by:confirmation.confirmed_by,surface:confirmation.surface,confirmed_at:confirmation.confirmed_at,
    ...(sending?{effect_policy_version:effectPolicy.schema,effect_policy_rule:effectPolicy.classes.send.rule}:{}),
    ...(typeof previous?.revoked_at_ms==='number'?{revoked_at_ms:previous.revoked_at_ms,
      revoked_by_event_id:previous.revoked_by_event_id,revoked_source_seq:previous.revoked_source_seq}:{})}));
  if(previous){check(ports.storage.replace,'EFFECT_CONSENT_STORAGE_UNAVAILABLE',503);await ports.storage.replace('effect-consents',key,bytes);}
  const saved=JSON.parse(Buffer.from(previous?bytes:await ports.storage.publish('effect-consents',key,bytes)).toString('utf8'));
  return {status:'allowed',approval:effectConfirmationReceipt(saved,true,false)};
  };
  return sending?serialConsent(entry.d.principal_id,decide):decide();
}
