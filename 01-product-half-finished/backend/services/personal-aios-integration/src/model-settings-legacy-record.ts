import type {DatabaseSync} from 'node:sqlite';
import {canonical} from './contracts.ts';
import {modelRoleKey,type ModelSnapshot,type ModelProvider,type ModelRole,type ModelRoute,type ModelParameters} from './model-settings-contract.ts';

/** N15's saved-settings contract (07846c835). Its authority validates every saved revision against exactly this. */
const protocols=new Set(['chat_completions','codex_responses','anthropic_messages','local_onnx']);
const providerFields=['id','display_name','wire_protocol','base_url','credential_ref','region','catalog_capability','usage_capability','session_affinity'];
const parameterFields=['thinking','max_output_tokens','temperature','context_limit','reasoning_effort'];
const boundaries=new Set(['brain_idle','build_idle','read_only']);
export interface SavedRevision {revision:number;snapshot:ModelSnapshot;versions:Record<string,number>}
/** What a role's N16-only parameters were split from: if N15 has since moved the route, the overlay no longer applies. */
interface RoleOverlay {route:string;parameters:ModelParameters;ordered_fallbacks?:ModelRoute[]}
export interface RevisionExtension {
  /** Providers and roles N15 cannot run at all (protocols and boundaries it does not know). */
  providers:ModelProvider[];roles:ModelRole[];
  /** Per-parameter overlay of roles N15 runs: only the N16-only parameters and fallbacks. */
  overlay:Record<string,RoleOverlay>;provider_overlay:Record<string,Partial<ModelProvider>>;
  versions:Record<string,number>;order:string[];
}
export interface Invalidated {role:string;reason:'route_changed_in_n15'|'provider_removed_in_n15';parameters:string[]}

const pick=<T extends object>(value:T,fields:string[],keep:boolean)=>
  Object.fromEntries(Object.entries(value).filter(([key])=>fields.includes(key)===keep)) as Partial<T>;
const legacyParameters=(parameters:ModelParameters)=>{const base=pick(parameters,parameterFields,true);
  if(base.reasoning_effort==='max')delete base.reasoning_effort;return base;};
const routeIdentity=(role:ModelRole)=>canonical({provider_ref:role.provider_ref??null,model_id:role.model_id??null,
  inherit_from:role.inherit_from??null,disabled:role.disabled??false,fallbacks:role.ordered_fallbacks.map(route=>[route.provider_ref,route.model_id])});

/**
 * Split per parameter, not per role: the base N15 reads keeps every provider and role N15 can run with every N15-legal
 * parameter; N16-only parameters (extra_body, voice, dimensions, a route session header) and N16-only fallbacks go to
 * an overlay. After a rollback N15 runs the same models and providers, minus only those parameters.
 */
export function splitRevision(value:SavedRevision):{base:SavedRevision;extension:RevisionExtension} {
  const legacy=new Map(value.snapshot.providers.filter(provider=>protocols.has(provider.wire_protocol))
    .map(provider=>[provider.id,pick(provider,providerFields,true) as ModelProvider]));
  const provider_overlay:Record<string,Partial<ModelProvider>>={};
  for(const provider of value.snapshot.providers){
    const extra=pick(provider,providerFields,false);if(legacy.has(provider.id)&&Object.keys(extra).length)provider_overlay[provider.id]=extra;
  }
  const runnable=new Set<ModelRole>();
  for(let changed=true;changed;){
    changed=false;
    for(const role of value.snapshot.roles){
      if(runnable.has(role)||!boundaries.has(role.activation_boundary)||role.provider_ref&&!legacy.has(role.provider_ref))continue;
      const parent=role.inherit_from?value.snapshot.roles.find(item=>item.profile===role.profile&&item.id===role.inherit_from):undefined;
      if(role.inherit_from&&!(parent&&runnable.has(parent)))continue;
      runnable.add(role);changed=true;
    }
  }
  const overlay:Record<string,RoleOverlay>={},roles:ModelRole[]=[];
  for(const role of value.snapshot.roles.filter(role=>runnable.has(role))){
    const fallbacks=role.ordered_fallbacks.filter(route=>legacy.has(route.provider_ref))
      .map(route=>({...route,parameters:legacyParameters(route.parameters)}));
    const base={...role,parameters:legacyParameters(role.parameters),ordered_fallbacks:fallbacks};
    const parameters=pick(role.parameters,parameterFields,false);
    if(role.parameters.reasoning_effort==='max')parameters.reasoning_effort='max';
    if(Object.keys(parameters).length||canonical(fallbacks)!==canonical(role.ordered_fallbacks))
      overlay[modelRoleKey(role)]={route:routeIdentity(base),parameters,
        ...(canonical(fallbacks)!==canonical(role.ordered_fallbacks)?{ordered_fallbacks:role.ordered_fallbacks}:{})};
    roles.push(base);
  }
  const snapshot={providers:[...legacy.values()],roles};
  const refs=new Set(snapshot.providers.flatMap(provider=>provider.credential_ref?[provider.credential_ref]:[]));
  const versions=(base:boolean)=>Object.fromEntries(Object.entries(value.versions).filter(([ref])=>refs.has(ref)===base));
  // The extension carries every provider its own roles and fallbacks name, so it stays whole whatever N15 later saves.
  const extensionRoles=value.snapshot.roles.filter(role=>!runnable.has(role));
  const named=new Set([...extensionRoles.flatMap(role=>[role.provider_ref,...role.ordered_fallbacks.map(route=>route.provider_ref)]),
    ...Object.values(overlay).flatMap(item=>(item.ordered_fallbacks??[]).map(route=>route.provider_ref))]);
  return {base:{revision:value.revision,snapshot,versions:versions(true)},extension:{
    providers:value.snapshot.providers.filter(provider=>!legacy.has(provider.id)||named.has(provider.id)),
    roles:extensionRoles,overlay,provider_overlay,versions:Object.fromEntries(Object.entries(value.versions).filter(([ref])=>!refs.has(ref)||
      value.snapshot.providers.some(provider=>named.has(provider.id)&&provider.credential_ref===ref))),
    order:[...value.snapshot.providers.map(provider=>provider.id),...value.snapshot.roles.map(modelRoleKey)]}};
}

/**
 * Saved-revision view: the base plus the extension in force. The base always wins: an overlay whose route N15 has since
 * changed, or an N16-only role whose provider N15 removed, is left out and reported, so the merge stays self-consistent.
 */
export function mergeRevision(base:SavedRevision,extension:RevisionExtension|undefined):{value:SavedRevision;invalidated:Invalidated[]} {
  if(!extension)return {value:base,invalidated:[]};
  const invalidated:Invalidated[]=[];
  const providers=[...base.snapshot.providers.map(provider=>({...provider,...extension.provider_overlay[provider.id]})),
    ...extension.providers.filter(provider=>!base.snapshot.providers.some(item=>item.id===provider.id))];
  const known=new Set(providers.map(provider=>provider.id));
  const roles=base.snapshot.roles.map(role=>{
    const overlay=extension.overlay[modelRoleKey(role)];if(!overlay)return role;
    let index=0;
    const fallbacks=overlay.ordered_fallbacks?.map(route=>{const base=role.ordered_fallbacks[index];
      if(!base||base.provider_ref!==route.provider_ref||base.model_id!==route.model_id)return route;
      index++;return {...route,parameters:{...pick(route.parameters,parameterFields,false),
        ...(route.parameters.reasoning_effort==='max'?{reasoning_effort:'max'}:{}),...base.parameters}};})??role.ordered_fallbacks;
    if(overlay.route!==routeIdentity(role)||!fallbacks.every(route=>known.has(route.provider_ref))){
      invalidated.push({role:modelRoleKey(role),reason:overlay.route!==routeIdentity(role)?'route_changed_in_n15':'provider_removed_in_n15',
        parameters:Object.keys(overlay.parameters)});
      return role;
    }
    return {...role,parameters:{...overlay.parameters,...role.parameters},ordered_fallbacks:fallbacks};
  });
  const present=new Set(roles.map(modelRoleKey));
  for(const role of extension.roles.filter(role=>!present.has(modelRoleKey(role)))){
    const refs=[role.provider_ref,...role.ordered_fallbacks.map(route=>route.provider_ref)].filter(Boolean) as string[];
    const parent=!role.inherit_from||present.has(`${role.profile}/${role.inherit_from}`)||extension.roles.some(item=>item.profile===role.profile&&item.id===role.inherit_from);
    if(refs.every(ref=>known.has(ref))&&parent){roles.push(role);present.add(modelRoleKey(role));}
    else invalidated.push({role:modelRoleKey(role),reason:'provider_removed_in_n15',parameters:[]});
  }
  // Keep the saved order; entries N15 added later have no recorded position and follow it.
  const position=(name:string)=>{const index=extension.order.indexOf(name);return index<0?extension.order.length:index;};
  return {invalidated,value:{revision:base.revision,versions:{...extension.versions,...base.versions},snapshot:{
    providers:providers.sort((a,b)=>position(a.id)-position(b.id)),roles:roles.sort((a,b)=>position(modelRoleKey(a))-position(modelRoleKey(b)))}}};
}

/**
 * The N16-only record in force at a revision: its own (N16 writes one with every revision), else the latest earlier
 * one. N15 writes, an undo included, change only what N15 shows; N16-only facts persist unless the route they were
 * split from has changed, and then the base wins (see mergeRevision).
 */
export function extensionInForce(db:DatabaseSync,revision:number):RevisionExtension|undefined {
  const row=db.prepare('SELECT body FROM model_revision_extensions WHERE revision<=? ORDER BY revision DESC LIMIT 1').get(revision) as {body:string}|undefined;
  return row&&JSON.parse(row.body);
}
