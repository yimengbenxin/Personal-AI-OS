import type {StoragePort} from '../memory/storage-entry.ts';
import type {ReceiptLedger,ReceiptRecord} from '../capability/ledger.ts';
import type {WorkRecords} from '../work-record.ts';
import type {ScopeRunBinding} from '../../../../../../capability/sdk/ts/receipt.ts';

/** Original admitted receipt identities, bounded to the same principal and ended-or-live scope. No new facts. */
export async function meetingRuns(storage:StoragePort,principal:string,scope:string,work?:()=>Promise<WorkRecords|undefined>){
  const rows=new Map<string,ScopeRunBinding>();
  const records=work?await work():undefined;
  if(records)for(const row of records.findByScope(principal,scope)){
    const binding=row.scope_binding;
    if(binding&&binding.principal_id===principal&&binding.scope_session_id===scope)
      rows.set(JSON.stringify([binding.run_id,binding.session_id]),structuredClone(binding));
  }
  for(const key of await storage.list('scope-run-bindings')){
    const row=JSON.parse(Buffer.from(await storage.read('scope-run-bindings',key)).toString()) as ScopeRunBinding;
    const id=JSON.stringify([row.run_id,row.session_id]);
    if(row.principal_id===principal&&row.scope_session_id===scope&&!rows.has(id))rows.set(id,row);
  }
  return [...rows.values()];
}
export async function carryMeetingReceipts(storage:StoragePort,ledger:ReceiptLedger,principal:string,scope:string,run:string,work?:()=>Promise<WorkRecords|undefined>){
  const records=new Map<string,ReceiptRecord>();
  for(const binding of await meetingRuns(storage,principal,scope,work)){
    if(binding.run_id===run)continue;
    for(const row of await ledger.current(binding))records.set(row.id,row);
  }
  await ledger.carry({principal_id:principal,run_id:run},[...records.values()]);
}
