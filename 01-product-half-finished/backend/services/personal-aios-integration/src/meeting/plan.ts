import {canonical,check,digest} from '../contracts.ts';
import type {StoragePort} from '../memory/storage-entry.ts';
import type {TextPlan} from '../../../../../../capability/sdk/ts/receipt.ts';
import {textPlanHash,validateTextPlan} from '../presentation-validate.ts';
import type {MeetingWorkspace,SnapshotRecord,PageRecord} from './ports.ts';

export interface MeetingSuggestion {
  id:string;scope_session_id:string;utterance_id:string;snapshot_ref?:string;page_ref?:string;slide_id:string;element_id:string;
  agreement:'agreed';op:'replace_text'|'append_paragraph';after_text:string;basis_refs:string[];
}
// Derived scope indexes are recovered once. Storage remains the only durable record authority.
const indexes=new WeakMap<StoragePort,Map<string,Promise<Map<string,Set<string>>>>>();
function meetingIndex(storage:StoragePort,space:string){
  let spaces=indexes.get(storage);if(!spaces){spaces=new Map();indexes.set(storage,spaces);}
  let index=spaces.get(space);if(!index){index=(async()=>{
    const scopes=new Map<string,Set<string>>();
    for(const key of await storage.list(space)){
      const row=JSON.parse(Buffer.from(await storage.read(space,key)).toString()) as {scope_session_id:string};
      const keys=scopes.get(row.scope_session_id)??new Set<string>();keys.add(key);scopes.set(row.scope_session_id,keys);
    }return scopes;
  })();spaces.set(space,index);}return index;
}
export async function meetingRows<T>(storage:StoragePort,space:string,scope:string):Promise<Map<string,T>>{
  const keys=(await meetingIndex(storage,space)).get(scope)??[];
  return new Map(await Promise.all([...keys].map(async key=>[key,JSON.parse(Buffer.from(await storage.read(space,key)).toString()) as T] as const)));
}
export async function removeMeeting(storage:StoragePort,space:string,scope:string,key:string){
  check(storage.removeOriginals,'MEETING_STORAGE_REQUIRED');await storage.removeOriginals([{namespace:space,key}]);
  const index=await meetingIndex(storage,space),keys=index.get(scope);keys?.delete(key);if(!keys?.size)index.delete(scope);
}
export async function readMeeting<T>(storage:StoragePort,space:string,principal:string,id:string):Promise<T>{
  try{return JSON.parse(Buffer.from(await storage.read(space,digest([principal,id]))).toString()) as T;}
  catch(error){if((error as {code?:string}).code==='ENOENT')throw Object.assign(Error('MEETING_REFERENCE_NOT_FOUND'),{code:'MEETING_REFERENCE_NOT_FOUND'});throw error;}
}
export async function publishMeeting<T>(storage:StoragePort,space:string,principal:string,id:string,value:T):Promise<T>{
  const saved=JSON.parse(Buffer.from(await storage.publish(space,digest([principal,id]),Buffer.from(canonical(value)))).toString()) as T;
  check(canonical(saved)===canonical(value),'MEETING_IMMUTABLE_CONFLICT',409);
  const index=await indexes.get(storage)?.get(space);
  if(index){const scope=(saved as {scope_session_id:string}).scope_session_id,keys=index.get(scope)??new Set<string>();
    keys.add(digest([principal,id]));index.set(scope,keys);}return saved;
}
/** Pure text only, using each suggestion's original page and before-image, never the latest page. */
export async function meetingPlan(storage:StoragePort,workspace:MeetingWorkspace,ids:string[],baseRef:string):Promise<TextPlan>{
  const base=await readMeeting<SnapshotRecord>(storage,'meeting-snapshots',workspace.principal_id,baseRef);
  check(base.scope_session_id===workspace.scope_session_id,'MEETING_SNAPSHOT_SCOPE_MISMATCH',403);
  const edits=[] as TextPlan['edits'],previews:string[]=[];
  for(const id of ids){
    const suggestion=await readMeeting<MeetingSuggestion>(storage,'meeting-suggestions',workspace.principal_id,id);
    const source=suggestion.page_ref?
      await readMeeting<PageRecord>(storage,'meeting-pages',workspace.principal_id,suggestion.page_ref):
      await readMeeting<SnapshotRecord>(storage,'meeting-snapshots',workspace.principal_id,suggestion.snapshot_ref!);
    const page='page' in source?source.page:source.snapshot;
    check(suggestion.scope_session_id===workspace.scope_session_id&&source.scope_session_id===workspace.scope_session_id&&
      canonical(page.target)===canonical(workspace.target)&&page.deck_revision===base.snapshot.deck_revision&&
      suggestion.agreement==='agreed','MEETING_SUGGESTION_SCOPE_MISMATCH',409);
    const element=page.elements.find(item=>item.element_id===suggestion.element_id);
    check(element&&suggestion.slide_id===page.slide_id,'MEETING_ELEMENT_NOT_FOUND');
    check(suggestion.op==='replace_text'||suggestion.op==='append_paragraph'&&suggestion.after_text.startsWith(element.text+'\n')&&
      suggestion.after_text.slice(element.text.length).trim().length>0,'MEETING_TEXT_OPERATION_INVALID');
    edits.push({work_item_id:`item:${digest([workspace.scope_session_id,id])}`,slide_id:page.slide_id,slide_number:page.slide_number,
      element_id:element.element_id,op:suggestion.op,before_text_sha256:element.text_sha256,after_text:suggestion.after_text,basis_refs:suggestion.basis_refs});
    previews.push(`第 ${page.slide_number} 页：${suggestion.after_text}`.slice(0,240));
  }
  const body={version:1 as const,plan_id:`plan:${digest([workspace.scope_session_id,baseRef,ids])}`,revision:1,target:workspace.target,
    scope_session_id:workspace.scope_session_id,base_deck_revision:base.snapshot.deck_revision,workflow:'local_review_then_project' as const,edits,preview_items:previews};
  const plan={...body,plan_sha256:textPlanHash(body)};validateTextPlan(plan);
  return publishMeeting(storage,'meeting-plans',workspace.principal_id,plan.plan_id,plan);
}
