import {canonical,check} from '../../contracts.ts';
import type {StoragePort} from '../../memory/storage-entry.ts';
import type {WorkRecords} from '../../work-record.ts';
import type {ToolCall} from '../../runtime.ts';
import {ScopeStore} from './scope-store.ts';
import {ScopeSessions} from './scope-session.ts';
import type {EffectKind,ScopeCall,ScopeGrant,ScopeGrantRequest} from '../../../../../../../capability/sdk/ts/receipt.ts';

export interface ScopeCheckCall {
  context:ToolCall['context']; effect:EffectKind; target:string; operation_kind:string; scope?:ScopeCall;
}
/** Only platform composition prepares/binds calls; tool arguments never supply scope authority. */
export class ScopeGrants {
  readonly store:ScopeStore;readonly sessions:ScopeSessions;
  private readonly owner:(context:ToolCall['context'])=>Promise<string>;private readonly now:()=>number;
  constructor(storage:StoragePort,owner:(context:ToolCall['context'])=>Promise<string>,now:()=>number=Date.now,work?:()=>Promise<WorkRecords|undefined>) {
    this.owner=owner;this.now=now;
    this.store=new ScopeStore(storage,work);this.sessions=new ScopeSessions(this.store,now);
  }
  async prepare(context:ToolCall['context'],target:string,operation_kind:string,effect:EffectKind):Promise<ScopeCall|undefined> {
    const bound=await this.store.binding(context);if(!bound)return;
    check(await this.owner(context)===bound.principal_id,'SCOPE_PRINCIPAL_MISMATCH',403);
    const session=await this.sessions.current(bound.principal_id,bound.scope_session_id);
    check(session,'SCOPE_SESSION_NOT_FOUND',404);
    const request:ScopeGrantRequest={scope_session_id:session.id,target_id:session.target_id,target_device_id:session.target_device_id,
      expires_at:session.expires_at,allowed_operation_kinds:[...session.allowed_operation_kinds]};
    return {scope_session_id:session.id,target_id:target,target_device_id:bound.target_device_id,operation_kind,
      ...(effect==='owner_data'&&target===session.target_id&&session.allowed_operation_kinds.includes(operation_kind)?{request}:{})};
  }
  private async bound(call:ScopeCheckCall,serial=true,owner=this.owner) {
    const scope=call.scope!;const principal=await owner(call.context),bound=await this.store.binding(call.context);
    check(bound&&bound.principal_id===principal&&bound.scope_session_id===scope.scope_session_id&&
      bound.target_device_id===scope.target_device_id&&scope.target_id===call.target&&scope.operation_kind===call.operation_kind,
      'SCOPE_CALL_BINDING_INVALID',403);
    const session=await this.sessions.current(principal,bound.scope_session_id,serial);
    check(session?.state==='active','SCOPE_SESSION_ENDED',409);
    check(!session.disconnected_at&&this.sessions.connected(session),'SCOPE_SESSION_DISCONNECTED',409);
    if(scope.request){
      const expected={scope_session_id:session.id,target_id:session.target_id,target_device_id:session.target_device_id,
        expires_at:session.expires_at,allowed_operation_kinds:session.allowed_operation_kinds};
      check(canonical(scope.request)===canonical(expected)&&call.target===session.target_id&&
        session.allowed_operation_kinds.includes(scope.operation_kind),'SCOPE_REQUEST_INVALID',403);
    }
    return {principal,session};
  }
  async check(call:ScopeCheckCall,owner=this.owner) {
    if(!call.scope||call.effect==='observe'||call.effect==='workspace')return {allowed:false};
    return this.store.serial(call.scope.scope_session_id,async()=>{
      const {principal,session}=await this.bound(call,false,owner);
      // No class except owner_data can use a grant, even if a stored operation name matches.
      if(call.effect!=='owner_data')return {allowed:false};
      const grant=await this.store.grant({principal_id:principal,scope_session_id:session.id,target_id:call.target});
      const allowed=!!grant&&grant.target_device_id===call.scope!.target_device_id&&call.target===session.target_id&&
        this.now()<Date.parse(grant.expires_at)&&grant.allowed_operation_kinds.includes(call.operation_kind);
      return {allowed};
    });
  }
  /** The authenticated owner request and the platform's selected card bind one meeting file. */
  async authorizeOwnerSelection(context:ToolCall['context'],selection:{principal_id:string;scope_session_id:string;
    target_id:string;target_device_id:string;selection_id:string;selected_at:string},owner=this.owner,validate?:()=>Promise<void>) {
    check(await owner(context)===selection.principal_id,'SCOPE_PRINCIPAL_MISMATCH',403);
    return this.store.serial(selection.scope_session_id,async()=>{
      const bound=await this.store.binding(context),session=await this.sessions.current(selection.principal_id,selection.scope_session_id,false);
      check(bound&&bound.principal_id===selection.principal_id&&bound.scope_session_id===selection.scope_session_id&&
        bound.target_id===selection.target_id&&bound.target_device_id===selection.target_device_id&&
        session?.state==='active'&&!session.disconnected_at&&this.sessions.connected(session)&&
        session.target_id===selection.target_id&&session.target_device_id===selection.target_device_id,
        'SCOPE_CALL_BINDING_INVALID',403);
      const grant:ScopeGrant={version:1,principal_id:selection.principal_id,scope_session_id:session.id,
        target_id:session.target_id,target_device_id:session.target_device_id,expires_at:session.expires_at,
        allowed_operation_kinds:[...session.allowed_operation_kinds],grant_id:selection.selection_id,
        confirmation_id:selection.selection_id,confirmed_at:selection.selected_at};
      const existing=await this.store.grant(grant);
      await validate?.();
      if(existing){check(canonical({...existing,confirmed_at:grant.confirmed_at})===canonical(grant),'SCOPE_GRANT_CONFLICT',409);return;}
      await this.store.saveGrant(grant);
    });
  }
}
