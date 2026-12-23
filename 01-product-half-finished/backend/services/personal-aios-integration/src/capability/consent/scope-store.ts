import {canonical,check,digest} from '../../contracts.ts';
import type {StoragePort} from '../../memory/storage-entry.ts';
import type {WorkRecords} from '../../work-record.ts';
import type {ScopeGrant,ScopeRunBinding,ScopeSession} from '../../../../../../../capability/sdk/ts/receipt.ts';

/** Consent's existing StoragePort owns these records; this is not another database or ledger. */
export class ScopeStore {
  private readonly flights=new Map<string,Promise<unknown>>();
  private readonly storage:StoragePort;
  private readonly work:(()=>Promise<WorkRecords|undefined>)|undefined;
  constructor(storage:StoragePort,work?:()=>Promise<WorkRecords|undefined>) {this.storage=storage;this.work=work;}
  async serial<T>(key:string,work:()=>Promise<T>):Promise<T> {
    const next=(this.flights.get(key)??Promise.resolve()).catch(()=>{}).then(work);
    this.flights.set(key,next);
    try{return await next;}finally{if(this.flights.get(key)===next)this.flights.delete(key);}
  }
  async read<T>(namespace:string,key:string):Promise<T|undefined> {
    try{return JSON.parse(Buffer.from(await this.storage.read(namespace,key)).toString());}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return;}
  }
  private async publish<T>(namespace:string,key:string,value:T):Promise<T> {
    return JSON.parse(Buffer.from(await this.storage.publish(namespace,key,Buffer.from(canonical(value)))).toString());
  }
  session(principal:string,id:string){return this.read<ScopeSession>('scope-sessions',digest([principal,id]));}
  async open(session:ScopeSession) {
    const saved=await this.publish('scope-sessions',digest([session.principal_id,session.id]),session);
    check(canonical(saved)===canonical(session),'SCOPE_SESSION_CONFLICT',409);return saved;
  }
  async replace(session:ScopeSession) {
    check(this.storage.replace,'SCOPE_SESSION_STORAGE_UNAVAILABLE',503);
    await this.storage.replace('scope-sessions',digest([session.principal_id,session.id]),Buffer.from(canonical(session)));
  }
  async binding(context:{run_id:string;session_id:string}) {
    const work=this.work?await this.work():undefined;
    const row=work?.findRunByRunId(context.run_id,context.session_id);
    if(row?.scope_binding)return structuredClone(row.scope_binding);
    const legacy=await this.read<ScopeRunBinding>('scope-run-bindings',digest([context.run_id,context.session_id]));
    if(legacy&&work&&!work.readOnly){
      const target=row??work.findRunByRunId(context.run_id,context.session_id);
      if(target&&target.principal_id===legacy.principal_id&&!target.scope_binding)
        work.put({principal_id:target.principal_id,job_id:target.job_id,kind:'run',scope_session_id:legacy.scope_session_id,scope_binding:legacy});
    }
    return legacy;
  }
  async bind(binding:ScopeRunBinding) {
    const work=this.work?await this.work():undefined;
    const prior=work?.findRunByRunId(binding.run_id,binding.session_id);
    if(prior?.scope_binding)check(canonical(prior.scope_binding)===canonical(binding),'SCOPE_RUN_BINDING_CONFLICT',409);
    const saved=await this.publish('scope-run-bindings',digest([binding.run_id,binding.session_id]),binding);
    check(canonical(saved)===canonical(binding),'SCOPE_RUN_BINDING_CONFLICT',409);
    if(work&&!work.readOnly){
      const row=work.findRunByRunId(saved.run_id,saved.session_id);
      if(row&&row.principal_id===saved.principal_id){
        if(row.scope_binding)check(canonical(row.scope_binding)===canonical(saved),'SCOPE_RUN_BINDING_CONFLICT',409);
        else work.put({principal_id:row.principal_id,job_id:row.job_id,kind:'run',scope_session_id:saved.scope_session_id,scope_binding:saved});
      }
    }
    return saved;
  }
  private grantKey(grant:{principal_id:string;scope_session_id:string;target_id:string}) {
    return digest([grant.principal_id,grant.scope_session_id,grant.target_id]);
  }
  grant(key:Parameters<ScopeStore['grantKey']>[0]) {return this.read<ScopeGrant>('scope-grants',this.grantKey(key));}
  async saveGrant(grant:ScopeGrant) {
    const saved=await this.publish('scope-grants',this.grantKey(grant),grant);
    check(canonical(saved)===canonical(grant),'SCOPE_GRANT_CONFLICT',409);return saved;
  }
}
