import {admitReceipt} from '../receipt.ts';

export interface ReceiptContext {principal_id:string;run_id?:string;origin_processed_event_id?:string;job_id?:string;execution_success?:boolean}
/** Source admission and causal carry only; the generic gateway and OUT own reporting and delivery. */
export interface PhoneGatewayPort {
  enabled(packageId:string):boolean;
  record(context:ReceiptContext,receipt:unknown):Promise<string>;
  carry(context:ReceiptContext,jobIds:string[]):Promise<void>;
}
export interface SelfCheckRequest {
  id:string;principal_id:string;source:'errand';failed_card:string;title:string;
  origin_processed_event_id?:string;evidence_ref:{tool:'phone_status';job_id:string;receipt_ref:string};
  message_role:'system';owner_requested:false;
}
/** ensure uses the existing schedule/source authority's durable idempotency key. It must survive restarts. */
export interface PhoneSelfCheckPort {ensure(request:SelfCheckRequest):Promise<void>}
export interface PhoneReceiptJob {
  principal_id:string;job_id:string;capability_receipt?:unknown;origin_processed_event_id?:string;
  self_check_of?:string;title?:string;success?:boolean;
}

/** Policy only: task state, admission, authorization, novelty and delivery remain with their existing authorities. */
export class PhoneReceiptLifecycle {
  private readonly gateway:PhoneGatewayPort;
  private readonly selfChecks:PhoneSelfCheckPort;
  constructor(gateway:PhoneGatewayPort,selfChecks:PhoneSelfCheckPort){this.gateway=gateway;this.selfChecks=selfChecks;}
  enabled(){return this.gateway.enabled('phone');}
  async observe(job:PhoneReceiptJob,origin:string):Promise<void>{
    if(!this.enabled()||!job.capability_receipt)return;
    const receipt_ref=await this.gateway.record({principal_id:job.principal_id,origin_processed_event_id:origin,job_id:job.job_id,
      ...(job.success===undefined?{}:{execution_success:job.success})},job.capability_receipt);
    // The receipt is the only status: an executor that completed without independent evidence is unverified, not failed.
    const {state,reason_code,ended_at}=admitReceipt(job.capability_receipt).status;
    if(ended_at&&!['succeeded','cancelled'].includes(state)&&reason_code!=='completed')await this.failedCard(job,origin,receipt_ref);
  }
  async failedCard(job:PhoneReceiptJob,origin:string,receipt_ref:string):Promise<void>{
    if(!this.enabled()||job.self_check_of||admitReceipt(job.capability_receipt).status.state==='cancelled')return;
    await this.selfChecks.ensure({id:`${job.job_id}:0`,principal_id:job.principal_id,source:'errand',failed_card:job.job_id,
      title:job.title??'检查未完成的任务',origin_processed_event_id:origin,
      evidence_ref:{tool:'phone_status',job_id:job.job_id,receipt_ref},message_role:'system',owner_requested:false});
  }
  async carry(context:ReceiptContext,jobIds:string[]):Promise<void>{
    await this.gateway.carry(context,[...new Set(jobIds)]);
  }
}
