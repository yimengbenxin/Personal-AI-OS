import {prepareWechatNameRecipient} from '../../../contracts/send-recipient.ts';
import {common,object,result,unmapped,type ResultInput} from '../../ts-host/result.ts';

export function prepareCall(_name:string,args:Record<string,unknown>){
  if(args.action!=='send')return {args,business:args};
  let resolved;
  try{resolved=args.channel==='wechat'?prepareWechatNameRecipient(args.recipient):null;}
  catch{resolved=null;}
  if(!resolved)return {args,business:args,consent:{target:''}};
  const preview=typeof args.instruction==='string'?args.instruction:'';
  const business={...args,recipient:resolved.display_name};
  return {args:business,business,consent:{...resolved,summary:preview.slice(0,240),confirmation_content:preview}};
}

export function mapResult(input:ResultInput){
  const base=common(input);if(base)return base;
  const row=object(input.result),ref=row.harness_session_id;
  if(input.args.action==='status'&&typeof row.active==='boolean'&&'session' in row&&Array.isArray(row.recent_events))
    return result(input,'succeeded');
  if(typeof ref==='string'&&ref){
    if(input.args.action==='start'&&row.status==='started'||input.args.action==='steer'&&row.status==='steered'||
      input.args.action==='send'&&(row.status==='started'||row.status==='steered'))
      return result(input,'accepted',{mutated:true,ref,next:{waiting_on:'external',check_with:input.name}});
    if(input.args.action==='stop'&&row.status==='stopped')return result(input,'succeeded',{mutated:true,ref});
  }
  return unmapped(input);
}
