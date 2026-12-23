import {mergeWorkItemRevision} from './work-items.ts';
import type {WorkItemReceipt} from '../../../../../../capability/contracts/work-items.ts';
import {canonical, check, digest} from '../contracts.ts';
import type {StoragePort} from '../memory/storage-entry.ts';
import {admitReceipt} from './receipt.ts';
import type {Receipt} from '../../../../../../capability/sdk/ts/receipt.ts';

export interface RunBinding {principal_id: string; run_id: string}
export interface ReceiptReference extends RunBinding {receipt_id:string}
export interface ReceiptNotifications {
  onReceipt?:(reference:ReceiptReference)=>void|Promise<void>;
  onNotificationError?:(error:unknown,reference:ReceiptReference)=>void;
}
export interface ReceiptRecord {
  id: string; task_id: string; tool_call_id: string; tool: string; invocation: string;
  fingerprint: string; receipt: WorkItemReceipt;
  call_id?:string; phase?:'waiting'|'result'; origin_run?:string;
  observed_at_ms?:number;
  preparation_result?:true;
  package?:string; version_digest?:string; package_version?:string; child_id?:string|null;
  target?:string;check_for?:string;approved_by?:'auto_switch';
  owner_facts?:false;
  /** System-computed new/old difference: the newer success that replaced this failed attempt (owner-local time). */
  superseded_by?:{job_id:string;at:string};
}
interface RunLedger {receipts: ReceiptRecord[]; observations: Record<string, unknown>;principal_id?:string}
export interface DispatchClaim {job_id:string;call_id:string}
export interface RetryParent {run_id:string;job_id:string;previous?:DispatchClaim;confirmation?:{run_id:string;call_id:string}}
export interface Fact {
  id: string; kind: string; text: string; voice: string;
  labels?: string[]; state?: Receipt['status']['state']; value?: Receipt['values'][number];
  summary?:boolean; quantities?:{value:number;unit:string}[]; content?:string;
}
interface PrincipalFacts {
  [fact: string]: string | Record<string, string> | undefined;
  publications?: Record<string, string>;
}
const namespace = 'capability-ledger';
export const terminalConfirmationReasons = ['confirmation_denied','confirmation_expired','confirmation_cancelled',
  'confirmation_not_granted','physical_confirmation_obsolete','authorization_revoked'];
/** One durable store. Per-run returns and per-principal publication/ACK evidence share fact identities. */
export class ReceiptLedger {
  private writes = new Map<string, Promise<unknown>>();
  private storage: StoragePort;
  private readonly notifications:ReceiptNotifications;
  constructor(storage: StoragePort,notifications:ReceiptNotifications={}) {this.storage = storage;this.notifications=notifications;}
  private committed(binding:RunBinding,receiptId:string):void{
    const callback=this.notifications.onReceipt;if(!callback)return;
    const reference:ReceiptReference={principal_id:binding.principal_id,run_id:binding.run_id,receipt_id:receiptId};
    // Recovery reconciles durable receipts if the process exits before this projection is published.
    void Promise.resolve().then(()=>callback(reference)).catch(error=>{
      if(this.notifications.onNotificationError)this.notifications.onNotificationError(error,reference);
      else console.error('RECEIPT_NOTIFICATION_FAILED',reference);
    });
  }
  private runKey(binding: RunBinding) {return digest({kind: 'run', principal_id:binding.principal_id, run_id:binding.run_id});}
  private async read<T>(key: string, empty: T): Promise<T> {
    try {return JSON.parse(Buffer.from(await this.storage.read(namespace, key)).toString());}
    catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty; throw error;}
  }
  private async write<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prior = this.writes.get(key) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(work); this.writes.set(key, next);
    try {return await next;} finally {if (this.writes.get(key) === next) this.writes.delete(key);}
  }
  private writeRuns<T>(keys:string[],work:()=>Promise<T>):Promise<T>{
    const ordered=[...new Set(keys)].sort();
    const enter=(index:number):Promise<T>=>index===ordered.length?work():this.write(ordered[index]!,()=>enter(index+1));
    return enter(0);
  }
  async records(binding: RunBinding): Promise<ReceiptRecord[]> {
    return (await this.read<RunLedger>(this.runKey(binding), {receipts: [], observations: {}})).receipts;
  }
  async calls(binding:RunBinding,rows?:ReceiptRecord[]):Promise<ReceiptRecord[]>{
    const calls=new Map<string,ReceiptRecord>();
    for(const row of rows??await this.records(binding)){
      const key=row.call_id??row.id,prior=calls.get(key);
      if(row.phase==='waiting'&&prior&&prior.phase!=='waiting')continue;
      calls.set(key,row);
    }
    return [...calls.values()];
  }
  async current(binding:RunBinding,rows?:ReceiptRecord[]):Promise<ReceiptRecord[]>{
    const latest=new Map<string,ReceiptRecord>();
    for(const row of await this.calls(binding,rows)){
      const key=row.receipt.job?`job:${row.receipt.job.id}`:row.call_id??row.id,prior=latest.get(key);
      if(prior?.receipt.job&&row.receipt.job){
        const previousPending=['accepted','running','waiting'].includes(prior.receipt.status.state);
        const incomingPending=['accepted','running','waiting'].includes(row.receipt.status.state);
        if(!previousPending&&incomingPending)continue;
        if(previousPending===incomingPending&&prior.receipt.job.revision>row.receipt.job.revision)continue;
      }
      if(prior?.phase==='result'&&row.phase==='waiting')continue;
      latest.set(key,row);
    }
    return [...latest.values()];
  }
  /** Job revisions are global to the executor's job, which records them in the run that started it.
   *  A pending row this run only polled is read at that run's newest revision; the call identity stays. */
  async jobCurrent(binding:RunBinding,jobRun:(job:string)=>Promise<RunBinding|undefined>):Promise<ReceiptRecord[]>{
    return Promise.all((await this.current(binding)).map(async row=>{
      const job=row.receipt.job;
      if(!job||!['accepted','running','waiting'].includes(row.receipt.status.state))return row;
      const owner=await jobRun(job.id);
      if(!owner||owner.run_id===binding.run_id)return row;
      const newer=(await this.current(owner)).find(other=>other.receipt.job?.id===job.id);
      return newer&&newer.receipt.job!.revision>job.revision?{...row,receipt:newer.receipt}:row;
    }));
  }
  async admit(binding: RunBinding, call: {task_id: string; tool_call_id: string; tool_name: string; args: object;
    source?:string;status?:string;phase?:'waiting'|'result';preparation_result?:true;package?:string;version_digest?:string;package_version?:string;child_id?:string|null;invocation?:string;target?:string;check_for?:string;owner_facts?:false;approved_by?:'auto_switch'}, raw: unknown): Promise<ReceiptRecord> {
    const key = this.runKey(binding), fingerprint = digest(raw);
    const record=await this.write(key, async () => {
      const run = await this.read<RunLedger>(key, {receipts: [], observations: {}});
      const logicalId=digest(call.source?[call.task_id,call.tool_call_id,call.source]:[call.task_id,call.tool_call_id]);
      const callId = call.phase?digest([logicalId,call.phase]):logicalId;
      const prior = run.receipts.find(record => record.id === callId);
      if (prior) {
        check(prior.fingerprint === fingerprint, 'CAPABILITY_RECEIPT_REPLAY_CONFLICT', 409);
        if(call.owner_facts===false&&prior.owner_facts!==false){prior.owner_facts=false;await this.storage.replace!(namespace,key,Buffer.from(canonical(run)));}
        return prior;
      }
      const record:ReceiptRecord = {id: callId, task_id: call.task_id, tool_call_id: call.tool_call_id,
        tool: call.tool_name, invocation: call.invocation??digest([call.tool_name, call.args]), fingerprint, receipt: mergeWorkItemRevision(admitReceipt(raw,call.status==='blocked'),run.receipts),
        call_id:logicalId,origin_run:binding.run_id,observed_at_ms:Date.now(),...(call.phase?{phase:call.phase}:{}),
        ...(call.preparation_result?{preparation_result:call.preparation_result}:{}),
        ...(call.package?{package:call.package}:{}),...(call.version_digest?{version_digest:call.version_digest}:{}),
        ...(call.package_version?{package_version:call.package_version}:{}),...(call.child_id!==undefined?{child_id:call.child_id}:{})};
      if(call.approved_by)record.approved_by=call.approved_by;
      if(call.target)record.target=call.target;
      if(call.check_for)record.check_for=call.check_for;
      if(call.owner_facts===false)record.owner_facts=false;
      run.receipts.push(record);
      run.principal_id=binding.principal_id;
      await this.storage.replace!(namespace, key, Buffer.from(canonical(run)));
      this.committed(binding,record.id);
      return record;
    });
    if(record.phase==='result'&&terminalConfirmationReasons.includes(record.receipt.status.reason_code??'')){
      const parent=await this.retryParent(binding,record);
      if(parent){
        const sourceKey=this.runKey({...binding,run_id:parent.run_id});
        await this.writeRuns([key,sourceKey],async()=>{
          const run=await this.read<RunLedger>(key,{receipts:[],observations:{}}),source=sourceKey===key?run:
            await this.read<RunLedger>(sourceKey,{receipts:[],observations:{}});
          const claim=run.observations[`intent:${record.invocation}`] as DispatchClaim|undefined,guard=`retry:${parent.job_id}`;
          if(claim&&claim.call_id===record.call_id&&canonical(source.observations[guard]??null)===canonical(claim)){
            delete source.observations[guard];
            if(sourceKey===key&&parent.previous){
              run.observations[`intent:${record.invocation}`]=parent.previous;delete run.observations[`dispatch:${claim.job_id}`];
            }
            await this.storage.replace!(namespace,sourceKey,Buffer.from(canonical(source)));
          }
        });
      }
    }
    return record;
  }
  /** Carry admitted identities, including their original fact scope, through the same ledger. */
  async carry(binding:RunBinding,records:ReceiptRecord[]):Promise<void>{
    const key=this.runKey(binding);
    await this.write(key,async()=>{
      const run=await this.read<RunLedger>(key,{receipts:[],observations:{}});
      run.principal_id=binding.principal_id;
      const added:ReceiptRecord[]=[];
      for(const record of records)if(!run.receipts.some(row=>row.id===record.id)){run.receipts.push(record);added.push(record);}
      await this.storage.replace!(namespace,key,Buffer.from(canonical(run)));
      for(const record of added)this.committed(binding,record.id);
    });
  }
  async outcomes(principal:string,name:string,version:string){
    const records=new Map<string,ReceiptRecord>();
    for(const key of await this.storage.list(namespace)){
      const run=await this.read<Partial<RunLedger>&{principal_id?:string}>(key,{});
      if(run.principal_id!==principal)continue;
      for(const row of run.receipts??[])if(row.package===name&&row.version_digest===version)records.set(row.call_id??row.id,row);
    }
    const rows=[...records.values()].filter(row=>!['accepted','running','waiting'].includes(row.receipt.status.state));
    return {total:rows.length,failed:rows.filter(row=>['failed','rejected'].includes(row.receipt.status.state)).length,
      unknown:rows.filter(row=>row.receipt.status.state==='unknown').length};
  }
  async referenced(principal:string,ref:string):Promise<ReceiptRecord[]>{
    for(const key of await this.storage.list(namespace)){
      const run=await this.read<Partial<RunLedger>>(key,{});
      if(run.principal_id===principal){const row=run.receipts?.find(record=>record.id===ref);if(row)return [row];}
    }
    return [];
  }
  async observe(binding: RunBinding, callId: string, value: unknown): Promise<void> {
    const key = this.runKey(binding);
    await this.write(key, async () => {
      const run = await this.read<RunLedger>(key, {receipts: [], observations: {}});
      run.observations[callId] = value;
      await this.storage.replace!(namespace, key, Buffer.from(canonical(run)));
    });
  }
  /** Freeze a source event's timestamp beside the admitted job, before the existing scheduler consumes it. */
  async source<T>(binding:RunBinding,id:string,value:T):Promise<T>{
    const key=this.runKey(binding);
    return this.write(key,async()=>{
      const run=await this.read<RunLedger>(key,{receipts:[],observations:{}});
      if(run.observations[id]==null){run.observations[id]=value;await this.storage.replace!(namespace,key,Buffer.from(canonical(run)));}
      return run.observations[id] as T;
    });
  }
  async dispatch(binding:RunBinding,invocation:string):Promise<DispatchClaim|undefined>{
    return (await this.read<RunLedger>(this.runKey(binding),{receipts:[],observations:{}})).observations[`intent:${invocation}`] as DispatchClaim|undefined;
  }
  async retryParent(binding:RunBinding,row:ReceiptRecord):Promise<RetryParent|undefined>{
    if(!row.origin_run||!row.call_id)return;
    const run=await this.read<RunLedger>(this.runKey({...binding,run_id:row.origin_run}),{receipts:[],observations:{}});
    const parent=run.observations[`retry-parent:${row.call_id}`] as Omit<RetryParent,'confirmation'>|undefined;
    return parent?{...parent,confirmation:{run_id:row.origin_run,call_id:row.call_id}}:undefined;
  }
  async jobStates(binding:RunBinding):Promise<{admitted:Set<string>;blocked:Set<string>;blockedCalls:Set<string>}>{
    const run=await this.read<RunLedger>(this.runKey(binding),{receipts:[],observations:{}}),rows=await this.calls(binding,run.receipts);
    const admitted=new Set<string>(),blocked=new Set<string>(),blockedCalls=new Set<string>();
    const denied=['confirmation_granted_new_call_required','confirmation_expired','confirmation_cancelled','confirmation_denied','confirmation_not_granted',
      'physical_confirmation_obsolete','CAPABILITY_PRE_DISPATCH_BLOCKED'];
    for(const row of rows){
      if(denied.includes(row.receipt.status.reason_code??'')){if(row.call_id)blockedCalls.add(row.call_id);}
      else if(row.phase!=='waiting'&&row.receipt.job)admitted.add(row.receipt.job.id);
    }
    for(const [key,value] of Object.entries(run.observations)){
      if(key.startsWith('admitted-job:'))admitted.add(key.slice('admitted-job:'.length));
      else if(key.startsWith('dispatch:')&&typeof value==='string'){
        const claim=run.observations[`intent:${value}`] as DispatchClaim|undefined,job=key.slice('dispatch:'.length);
        if(claim?.job_id===job&&blockedCalls.has(claim.call_id))blocked.add(job);
      }
    }
    return {admitted,blocked,blockedCalls};
  }
  async novel(principal: string, facts: Fact[]): Promise<Fact[]> {
    const told = await this.read<PrincipalFacts>(digest({kind: 'told', principal}), {});
    return facts.filter(fact => !told[fact.id] && !told.publications?.[fact.id]);
  }
  async knownReference(principal:string,facts:Fact[]):Promise<{publication_ref?:string;ack_ref?:string}|undefined> {
    const told=await this.read<PrincipalFacts>(digest({kind:'told',principal}),{});
    for(const fact of facts){
      const ack=told[fact.id],publication=told.publications?.[fact.id];
      if(typeof ack==='string')return {ack_ref:ack};
      if(publication)return {publication_ref:publication};
    }
  }
  /** OUT calls after actual send, before journalling the formal published chunk. This is not a device ACK. */
  async published(principal: string, facts: string[], reference: string): Promise<void> {
    const key = digest({kind: 'told', principal});
    await this.write(key, async () => {
      const told = await this.read<PrincipalFacts>(key, {});
      told.publications ??= {};
      for (const fact of facts) told.publications[fact] ??= reference;
      await this.storage.replace!(namespace, key, Buffer.from(canonical(told)));
    });
  }
  /** Called only after OUT validates a device rendered/played ACK for the carrying reply. */
  async delivered(principal: string, facts: string[], acknowledgement: string): Promise<void> {
    const key = digest({kind: 'told', principal});
    await this.write(key, async () => {
      const told = await this.read<PrincipalFacts>(key, {});
      for (const fact of facts) told[fact] ??= acknowledgement;
      await this.storage.replace!(namespace, key, Buffer.from(canonical(told)));
    });
  }
}
