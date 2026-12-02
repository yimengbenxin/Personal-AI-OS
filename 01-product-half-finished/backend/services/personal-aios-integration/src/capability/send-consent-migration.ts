import {canonical,digest} from '../contracts.ts';
import type {StoragePort} from '../memory/storage-entry.ts';
import {packageCatalog,type PackageTool} from './packages.ts';
import {SEND_CONSENTS} from './send-identity.ts';
import {channelAddress,wechatRecipient,type SendDirectory} from '../../../../../../capability/contracts/send-recipient.ts';

const wechatKinds:Record<string,string>={wechat_reply_text:'message.text',wechat_send_text:'message.text',
  wechat_reply:'message.text',wechat_file_send:'message.file',wechat_send_file:'message.file'};
const catalog=()=>packageCatalog({enabled:['wechat-mac','messaging'],gateway:['wechat-mac','messaging']});

/** Earlier cards can contain an account id even though their owner approved the displayed name. */
export async function migrateWechatNameConsents(storage:StoragePort):Promise<void>{
  const marker=digest('wechat-name-consents-v1');
  const read=async(namespace:string,key:string)=>{
    try{return JSON.parse(Buffer.from(await storage.read(namespace,key)).toString('utf8'));}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  };
  if(await read('send-consent-migrations-v1',marker))return;
  for(const key of await storage.list('voice-confirmations')){
    const card=await read('voice-confirmations',key),call=card?.capability_call;
    if(card?.kind!=='capability_call'||call?.package!=='wechat-mac'||call.consent?.effect!=='send'||
      typeof call.consent.display_name!=='string'||!call.consent.display_name)continue;
    const decision=await read('voice-confirmation-decisions',key),confirmation=decision?.confirmation;
    if(decision?.choice==='deny'||!confirmation||confirmation.confirmed_by!==card.principal_id)continue;
    const previous={principal_id:card.principal_id,kind:'send',recipient:call.consent.target,task_type:call.consent.task_type};
    const old=await read(SEND_CONSENTS,digest(previous));
    const name=call.consent.display_name.normalize('NFC'),scope={...previous,recipient:`wechat:name:${name}`};
    const target=digest(scope),current=await read(SEND_CONSENTS,target);
    const alias=await read('effect-consents',digest({...scope,recipient:`wechat:${name}`}));
    const revocation=[old,current,alias].filter(value=>typeof value?.revoked_at_ms==='number')
      .sort((a,b)=>b.revoked_at_ms-a.revoked_at_ms)[0];
    if(old?.revoked&&!revocation)continue;
    const cardGrant={...old,...scope,revoked:false,
      confirmation_id:confirmation.confirmation_id,confirmed_by:confirmation.confirmed_by,
      confirmed_at:confirmation.confirmed_at,surface:confirmation.surface};
    const grant=[cardGrant,old,current,alias].filter(value=>value?.confirmation_id&&value.confirmed_at&&!value.revoked)
      .sort((a,b)=>Date.parse(b.confirmed_at)-Date.parse(a.confirmed_at))[0];
    const {send_consent_projection:_,...ownerGrant}=grant;
    const record={...ownerGrant,...scope,...(revocation?{revoked:revocation.revoked_at_ms>=Date.parse(grant.confirmed_at),
      revoked_at_ms:revocation.revoked_at_ms,revoked_by_event_id:revocation.revoked_by_event_id,
      revoked_source_seq:revocation.revoked_source_seq}:{})};
    const bytes=Buffer.from(canonical(record));
    if(current&&revocation)await storage.replace!(SEND_CONSENTS,target,bytes);
    else await storage.publish(SEND_CONSENTS,target,bytes);
  }
  await storage.publish('send-consent-migrations-v1',marker,Buffer.from(canonical({completed:true})));
}
function legacyKind(task:string,recipient:string,tools:Map<string,PackageTool>):string {
  if(wechatKinds[task]){
    if(recipient.includes(':')&&!/^(?:wechat|weixin):/iu.test(recipient.trim()))throw new Error('SEND_CHANNEL_AMBIGUOUS');
    const declared=[...tools.values()].some(tool=>tool.send_consent?.recipient==='wechat'&&tool.send_consent.kind===wechatKinds[task]);
    if(declared)return wechatKinds[task]!;
    throw new Error('SEND_KIND_AMBIGUOUS');
  }
  const match=/^send_message:([^:]+):(react|unreact)$/u.exec(task);
  if(match&&recipient.startsWith(match[1]+':')){
    const kind=match[2]==='react'?'message.reaction':'message.reaction_remove';
    if([...tools.values()].some(tool=>tool.send_consent?.kinds?.[match[2]!]===kind))return kind;
  }
  // Legacy send_message:*:send did not distinguish text from attachments. It cannot imply either new grant.
  throw new Error('SEND_KIND_AMBIGUOUS');
}

/** Add canonical records, never mutate a legacy record. A per-source receipt makes replays idempotent. */
export async function migrateSendConsents(storage:StoragePort,principal:string,directory:SendDirectory,tools=catalog()) {
  const result={version:1,status:'completed',migrated:0,already_migrated:0,
    unmigrated:[] as {key:string;task_type:unknown;recipient:unknown;reason:string}[]};
  for(const key of await storage.list('effect-consents')){
    const record=JSON.parse(Buffer.from(await storage.read('effect-consents',key)).toString('utf8'));
    if(record.kind!=='send'||record.principal_id!==principal||record.run_id!==undefined||record.tool_call_id!==undefined||record.send_consent_projection===1)continue;
    try {
      const original={principal_id:principal,kind:'send',task_type:record.task_type,recipient:record.recipient};
      if(digest(original)!==key||typeof record.task_type!=='string'||typeof record.recipient!=='string')throw new Error('SEND_LEGACY_SCOPE_INVALID');
      const task_type=legacyKind(record.task_type,record.recipient,tools);
      const recipient=wechatKinds[record.task_type]?wechatRecipient(record.recipient,directory).recipient:channelAddress(record.recipient);
      const scope={principal_id:principal,kind:'send',task_type,recipient},target=digest(scope);
      const receiptKey=digest([principal,key]);
      try {
        const receipt=JSON.parse(Buffer.from(await storage.read('send-consent-migrations-v1',receiptKey)).toString('utf8'));
        if(receipt.target!==target)throw new Error('SEND_KIND_CONTRACT_CHANGED');
        result.already_migrated++;continue;
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      await storage.publish(SEND_CONSENTS,target,Buffer.from(canonical({...record,...scope})));
      await storage.publish('send-consent-migrations-v1',receiptKey,Buffer.from(canonical({source:key,target})));
      result.migrated++;
    }catch(error){
      const reason=error instanceof Error?error.message:'';
      if(!/^SEND_(?:RECIPIENT_(?:AMBIGUOUS|UNRESOLVED)|CHANNEL_AMBIGUOUS|KIND_AMBIGUOUS|LEGACY_SCOPE_INVALID)$/u.test(reason))throw error;
      result.unmigrated.push({key,task_type:record.task_type,recipient:record.recipient,reason});
    }
  }
  if(result.unmigrated.length)result.status='completed_with_unmigrated';
  return result;
}
