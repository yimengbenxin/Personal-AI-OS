import {check,canonical,ContractError} from './contracts.ts';
import {isIP} from 'node:net';
import {providerVoiceName,validateProviderParameters,validateProviderVoice} from './model-settings-parameters.ts';
import type {DashScopeDialect} from './voice/qwen-resources.mjs';
const {DASHSCOPE_DIALECTS}=await import(new URL('../../qwen-embedded/shared/realtime-model-catalog.mjs',import.meta.url).href);

export type ModelProtocol='chat_completions'|'codex_responses'|'anthropic_messages'|'local_onnx'|'dashscope_embedding'|'vidu_component'|'openai_live'|'dashscope_realtime'|'dashscope_tts'|'breeze_tts';
export const modelTransportScheme=(protocol:ModelProtocol|undefined):'wss:'|'https:'=>
  protocol==='dashscope_realtime'||protocol==='dashscope_tts'?'wss:':'https:';
/** Native task identities, without provider or model defaults. Absent roles are disabled by the producer. */
export const auxiliaryModelRoles=['vision','compression','skills_hub','approval','review','mcp','title_generation',
  'memory_query_rewrite','tts_audio_tags','triage_specifier','kanban_decomposer','profile_describer','goal_judge',
  'curator','monitor','background_review','moa_reference','moa_aggregator'] as const;
export const executorModelRoles=['manager','executor','fast_agent','app_opener','structured_output'] as const;
export const modelSettingsPageLimit=8000;
export const modelReasoningEfforts=['none','minimal','low','medium','high','xhigh','max'] as const;
export interface ConfiguredModel {
  id:string;display_name?:string;purpose:'text'|'realtime_voice'|'vision';
  reasoning_efforts?:Array<typeof modelReasoningEfforts[number]>;thinking_toggle?:boolean;voices?:string[];
  dialect?:DashScopeDialect;transcription_model?:string;
}
export interface ModelProvider {
  id:string;display_name:string;wire_protocol:ModelProtocol;base_url:string;credential_ref:string|null;
  region?:string;catalog_capability?:'models'|'unavailable';usage_capability?:'balance'|'subscription'|'unknown';
  session_affinity?:string;egress_proxy?:string;models?:ConfiguredModel[];
}
export interface ModelParameters {
  thinking?:{enabled:boolean;budget?:number};max_output_tokens?:number;temperature?:number;
  context_limit?:number;reasoning_effort?:string;voice?:string;
  dimensions?:number;
  /** Per-task session header name; only on a phone executor's chat route (its provider record stays shared). */
  session_affinity?:string;
  extra_body?:Record<string,unknown>;
}
export interface ModelRoute {provider_ref:string;model_id:string;parameters:ModelParameters}
export interface ModelRole {
  id:string;profile:string;provider_ref?:string;model_id?:string;parameters:ModelParameters;
  ordered_fallbacks:ModelRoute[];inherit_from?:string;disabled?:boolean;read_only?:boolean;
  activation_boundary:'brain_idle'|'build_idle'|'read_only'|'client_restart';
}
export interface ModelSnapshot {providers:ModelProvider[];roles:ModelRole[]}
export function selectedCallRole(snapshot:ModelSnapshot):ModelRole|undefined {
  return ['call.voice','call.qwen'].map(id=>snapshot.roles.find(role=>role.profile==='owner'&&role.id===id&&!role.disabled)).find(Boolean);
}
export function mergeModelSnapshot(current:ModelSnapshot,patch:Partial<ModelSnapshot>):ModelSnapshot {
  return {providers:[...new Map([...current.providers,...patch.providers??[]].map(value=>[value.id,value])).values()],
    roles:[...new Map([...current.roles,...patch.roles??[]].map(value=>[modelRoleKey(value),value])).values()]};
}
export type SettingsAction='commit'|'undo'|'authorize_mac'|'set_key'|'pause'|'resume'|'switch_local';
export interface SettingsDraftRequest extends Partial<ModelSnapshot> {
  action?:Exclude<SettingsAction,'set_key'>;expected_revision:number;change_summary?:string;
  revision?:number;device_id?:string;public_x963_b64?:string;pause_on_limit?:boolean;owner_reserve_cny?:number;
  local_kind?:import('./model-settings-local-catalog.ts').LocalModelKind;local_target?:string;
}
export interface ModelResolution {
  environment_id:string;profile:string;role:string;revision:number;disabled:boolean;
  provider?:ModelProvider;model_id?:string;parameters:ModelParameters;credential_version?:number;
  dialect?:DashScopeDialect;transcription_model?:string;
  credential_handle?:string;ordered_fallbacks:Array<ModelRoute&{provider:ModelProvider;credential_version?:number;credential_handle?:string}>;
}
export const modelRoleKey=(role:Pick<ModelRole,'profile'|'id'>)=>`${role.profile}/${role.id}`;
const identifier=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(value);
const exact=(value:object,keys:string[])=>Object.keys(value).every(key=>keys.includes(key));
export const modelPrivateHosts:readonly string[]=(process.env.PAIOS_MODEL_PRIVATE_HOSTS??'').split(',').map(host=>host.trim().toLowerCase()).filter(Boolean);
function validateModelEndpoint(value:unknown,allowPrivate:readonly string[],protocol:string,egress=false):URL {
  check(typeof value==='string'&&URL.canParse(value),'MODEL_SETTINGS_URL_INVALID');const url=new URL(value);
  const host=url.hostname.toLowerCase().replace(/^\[|\]$/gu,'');
  const privateHttp=egress&&url.protocol==='http:'&&allowPrivate.includes(host);
  check((url.protocol===protocol||privateHttp)&&!url.username&&!url.password&&!url.hash&&!url.search,'MODEL_SETTINGS_URL_INVALID');
  const privateHost=host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||host==='metadata.google.internal'||
    isIP(host)===4&&/^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/u.test(host)||
    isIP(host)===6&&(/^(::|fc|fd|fe[89ab])/u.test(host));
  check(allowPrivate.includes(host)||!privateHost,
    'MODEL_SETTINGS_URL_PRIVATE');
  return url;
}
export function validateModelUrl(value:string,allowPrivate=modelPrivateHosts,protocol='https:'):URL {
  return validateModelEndpoint(value,allowPrivate,protocol);
}
export function validateModelEgressProxy(value:unknown,allowPrivate=modelPrivateHosts):URL {
  const url=validateModelEndpoint(value,allowPrivate,'https:',true);
  check(url.pathname==='/','MODEL_SETTINGS_EGRESS_PROXY_INVALID');
  return url;
}
export function validateModelParameters(value:ModelParameters):void {
  check(value!==null&&typeof value==='object'&&!Array.isArray(value)&&exact(value,['thinking','max_output_tokens','temperature','context_limit','reasoning_effort','voice','extra_body','dimensions','session_affinity']),'MODEL_SETTINGS_PARAMETERS_INVALID');
  check(value.session_affinity===undefined||typeof value.session_affinity==='string'&&/^[a-z0-9-]{1,64}$/u.test(value.session_affinity),'MODEL_SETTINGS_PARAMETERS_INVALID');
  if(value.extra_body!==undefined)check(value.extra_body!==null&&typeof value.extra_body==='object'&&!Array.isArray(value.extra_body)&&
    Buffer.byteLength(JSON.stringify(value.extra_body))<=8192,
    'MODEL_SETTINGS_EXTRA_BODY_INVALID');
  for(const field of ['max_output_tokens','context_limit'] as const)check(value[field]===undefined||Number.isSafeInteger(value[field])&&value[field]!>0,'MODEL_SETTINGS_PARAMETERS_INVALID');
  check(value.dimensions===undefined||Number.isSafeInteger(value.dimensions)&&value.dimensions>0&&value.dimensions<=4096,'MODEL_SETTINGS_PARAMETERS_INVALID');
  check(value.temperature===undefined||typeof value.temperature==='number'&&Number.isFinite(value.temperature)&&value.temperature>=0&&value.temperature<=2,'MODEL_SETTINGS_PARAMETERS_INVALID');
  // Shape only; which voices a route accepts is the per-protocol parameter contract's decision.
  check(value.voice===undefined||typeof value.voice==='string','MODEL_SETTINGS_VOICE_INVALID');
  if(value.thinking!==undefined)check(value.thinking!==null&&typeof value.thinking==='object'&&!Array.isArray(value.thinking)&&exact(value.thinking,['enabled','budget'])&&typeof value.thinking.enabled==='boolean'&&
    (value.thinking.budget===undefined||Number.isSafeInteger(value.thinking.budget)&&value.thinking.budget>0),'MODEL_SETTINGS_PARAMETERS_INVALID');
  check(value.reasoning_effort===undefined||(modelReasoningEfforts as readonly string[]).includes(value.reasoning_effort),'MODEL_SETTINGS_PARAMETERS_INVALID');
}
/**
 * The route a role runs: its own, or its inheritance chain's root role and that root's protocol. The one resolver for
 * the write contract and for stored-settings integrity, so both judge a role's parameters by the same protocol.
 */
export function inheritedRoute(role:ModelRole,roles:ReadonlyMap<string,ModelRole>,providers:ReadonlyMap<string,ModelProvider>):{root:ModelRole;chain:ModelRole[];protocol:ModelProtocol|undefined} {
  const seen=new Set<string>(),chain=[role];let root=role;
  while(root.inherit_from){check(!seen.has(modelRoleKey(root)),'MODEL_SETTINGS_INHERITANCE_CYCLE');seen.add(modelRoleKey(root));
    const parent=roles.get(`${role.profile}/${root.inherit_from}`);check(parent,'MODEL_SETTINGS_INHERITANCE_MISSING');root=parent;chain.push(root);}
  return {root,chain,protocol:root.provider_ref?providers.get(root.provider_ref)?.wire_protocol:undefined};
}
export const effectiveRouteParameters=(role:ModelRole,fallback?:ModelRoute):ModelParameters=>
  role.inherit_from||!fallback?role.parameters:fallback.parameters;
/** The external snapshot is complete. Resolution never guesses a missing provider or model. */
export function validateModelSnapshot(snapshot:ModelSnapshot,allowPrivate=modelPrivateHosts):void {
  check(snapshot!==null&&typeof snapshot==='object'&&exact(snapshot,['providers','roles'])&&Array.isArray(snapshot.providers)&&Array.isArray(snapshot.roles)&&snapshot.providers.length<=100&&snapshot.roles.length<=200,'MODEL_SETTINGS_SNAPSHOT_INVALID');
  const providers=new Map<string,ModelProvider>();
  for(const [index,provider] of snapshot.providers.entries()){
    check(exact(provider,['id','display_name','wire_protocol','base_url','credential_ref','region','catalog_capability','usage_capability','session_affinity','egress_proxy','models'])&&
      identifier(provider.id)&&typeof provider.display_name==='string'&&provider.display_name.length>0&&provider.display_name.length<=120&&
      ['chat_completions','codex_responses','anthropic_messages','local_onnx','dashscope_embedding','vidu_component','openai_live','dashscope_realtime','dashscope_tts','breeze_tts'].includes(provider.wire_protocol)&&
      typeof provider.base_url==='string'&&(provider.credential_ref===null||identifier(provider.credential_ref))&&!providers.has(provider.id),'MODEL_SETTINGS_PROVIDER_INVALID');
    if(provider.models!==undefined){
      check(Array.isArray(provider.models),'MODEL_SETTINGS_PROVIDER_INVALID');
      for(const model of provider.models){
        check(model&&typeof model==='object'&&!Array.isArray(model)&&exact(model,['id','display_name','purpose','reasoning_efforts','thinking_toggle','voices','dialect','transcription_model'])&&
          typeof model.id==='string'&&model.id.length>0&&model.id.length<=200&&!/[\x00-\x1f\x7f]/u.test(model.id)&&
          (model.display_name===undefined||typeof model.display_name==='string')&&['text','realtime_voice','vision'].includes(model.purpose)&&
          (model.reasoning_efforts===undefined||Array.isArray(model.reasoning_efforts)&&new Set(model.reasoning_efforts).size===model.reasoning_efforts.length&&
            model.reasoning_efforts.every(effort=>(modelReasoningEfforts as readonly string[]).includes(effort)))&&
          (model.thinking_toggle===undefined||typeof model.thinking_toggle==='boolean')&&
          (model.voices===undefined||Array.isArray(model.voices)&&model.voices.length<=100&&model.voices.every(voice=>typeof voice==='string'&&providerVoiceName.test(voice))),
          'MODEL_SETTINGS_PROVIDER_INVALID');
        if(provider.wire_protocol==='dashscope_realtime'&&model.purpose==='realtime_voice'){
          const dialect=model.dialect&&Object.hasOwn(DASHSCOPE_DIALECTS,model.dialect)?DASHSCOPE_DIALECTS[model.dialect] as {internalTranscription?:boolean}:undefined;
          check(dialect&&(dialect.internalTranscription?model.transcription_model===undefined:
            typeof model.transcription_model==='string'&&model.transcription_model.length>0&&model.transcription_model.length<=200),'MODEL_SETTINGS_PROVIDER_INVALID');
        }else check(model.dialect===undefined&&model.transcription_model===undefined,'MODEL_SETTINGS_PROVIDER_INVALID');
      }
    }
    if(provider.wire_protocol==='openai_live')check(provider.credential_ref!==null,'MODEL_SETTINGS_CREDENTIAL_REQUIRED');
    if(provider.wire_protocol!=='local_onnx')validateModelUrl(provider.base_url,allowPrivate,modelTransportScheme(provider.wire_protocol));
    if(['dashscope_realtime','dashscope_tts'].includes(provider.wire_protocol))check(provider.credential_ref!==null&&
      ['cn-beijing','ap-southeast-1'].includes(provider.region??''),'MODEL_SETTINGS_VOICE_PROVIDER_INVALID');
    if(provider.egress_proxy!==undefined){
      check(provider.wire_protocol==='openai_live','MODEL_SETTINGS_EGRESS_PROXY_UNSUPPORTED');
      validateModelEgressProxy(provider.egress_proxy,allowPrivate);}
    check(provider.session_affinity===undefined||/^[a-z0-9-]{1,64}$/u.test(provider.session_affinity),'MODEL_SETTINGS_PROVIDER_INVALID');
    const metadata={region:provider.region===undefined||typeof provider.region==='string'&&provider.region.length<=128,
      catalog_capability:provider.catalog_capability===undefined||['models','unavailable'].includes(provider.catalog_capability),
      usage_capability:provider.usage_capability===undefined||['balance','subscription','unknown'].includes(provider.usage_capability)};
    for(const [field,valid] of Object.entries(metadata))if(!valid)throw Object.assign(new ContractError('MODEL_SETTINGS_PROVIDER_INVALID'),{settings_path:`/providers/${index}/${field}`});
    providers.set(provider.id,provider);
  }
  const roles=new Map<string,ModelRole>();
  const route=(value:ModelRoute)=>{check(identifier(value.provider_ref)&&providers.has(value.provider_ref)&&typeof value.model_id==='string'&&value.model_id.length>0&&value.model_id.length<=200,'MODEL_SETTINGS_ROUTE_INVALID');};
  for(const [roleIndex,role] of snapshot.roles.entries()){
    check(exact(role,['id','profile','provider_ref','model_id','parameters','ordered_fallbacks','inherit_from','disabled','read_only','activation_boundary'])&&identifier(role.id)&&identifier(role.profile)&&
      ['brain_idle','build_idle','read_only','client_restart'].includes(role.activation_boundary)&&!roles.has(modelRoleKey(role)),'MODEL_SETTINGS_ROLE_INVALID');
    validateModelParameters(role.parameters);check(Array.isArray(role.ordered_fallbacks)&&role.ordered_fallbacks.length<=8,'MODEL_SETTINGS_FALLBACK_INVALID');
    check((role.disabled===undefined||typeof role.disabled==='boolean')&&(role.read_only===undefined||typeof role.read_only==='boolean')&&
      (role.inherit_from===undefined||identifier(role.inherit_from)),'MODEL_SETTINGS_ROLE_INVALID');
    role.ordered_fallbacks.forEach((value,index)=>{check(exact(value,['provider_ref','model_id','parameters']),'MODEL_SETTINGS_FALLBACK_INVALID');route(value);validateModelParameters(value.parameters);
      validateProviderParameters(value.parameters.extra_body,providers.get(value.provider_ref)!.wire_protocol,`/roles/${roleIndex}/ordered_fallbacks/${index}/parameters/extra_body`);
      validateProviderVoice(value.parameters.voice,providers.get(value.provider_ref)!.wire_protocol,`/roles/${roleIndex}/ordered_fallbacks/${index}/parameters/voice`);
      check(providers.get(value.provider_ref)!.wire_protocol!=='openai_live'&&value.parameters.session_affinity===undefined,'MODEL_SETTINGS_LIVE_ROLE_INVALID');});
    check(role.parameters.session_affinity===undefined||role.profile==='executor'&&!role.inherit_from&&
      providers.get(role.provider_ref!)?.wire_protocol==='chat_completions','MODEL_SETTINGS_PARAMETERS_INVALID');
    if(!role.disabled&&!role.inherit_from)route(role as ModelRoute);
    if(role.activation_boundary==='client_restart')check(role.profile==='owner'&&
      ['client.apple.wakeword','client.glasses.wakeword'].includes(role.id)&&!role.inherit_from&&!role.ordered_fallbacks.length&&
      (role.disabled||providers.get(role.provider_ref!)?.wire_protocol==='local_onnx'),'MODEL_SETTINGS_CLIENT_ROLE_INVALID');
    if(['client.apple.wakeword','client.glasses.wakeword'].includes(role.id))
      check(role.activation_boundary==='client_restart','MODEL_SETTINGS_CLIENT_ROLE_INVALID');
    if(role.id==='call.voice'){
      check(role.profile==='owner'&&role.activation_boundary==='brain_idle'&&!role.inherit_from&&role.ordered_fallbacks.length===0,'MODEL_SETTINGS_LIVE_ROLE_INVALID');
      if(!role.disabled){
        check(providers.get(role.provider_ref!)?.wire_protocol==='openai_live'&&role.model_id==='gpt-live-1'&&
          role.parameters.voice!==undefined&&Object.keys(role.parameters).length===1,'MODEL_SETTINGS_LIVE_SELECTION_INVALID');
      }
    }else check(!role.provider_ref||providers.get(role.provider_ref)?.wire_protocol!=='openai_live','MODEL_SETTINGS_LIVE_ROLE_INVALID');
    const qwenRole=['call.qwen','voice.frontend','reply.tts'].includes(role.id);
    if(qwenRole){
      check(role.profile==='owner'&&role.activation_boundary==='brain_idle'&&!role.inherit_from&&!role.ordered_fallbacks.length,
        'MODEL_SETTINGS_VOICE_ROLE_INVALID');
      if(!role.disabled){
        // The session options themselves are the protocol's parameter contract (model-settings-parameters.ts).
        const protocol=providers.get(role.provider_ref!)?.wire_protocol;
        check((role.id==='reply.tts'?['dashscope_tts','breeze_tts']:['dashscope_realtime']).includes(protocol??'')&&role.parameters.voice!==undefined&&
          exact(role.parameters,['voice','extra_body'])&&(role.id!=='reply.tts'||role.parameters.extra_body!==undefined),'MODEL_SETTINGS_VOICE_SELECTION_INVALID');
        if(role.id==='reply.tts'&&protocol==='breeze_tts'&&role.parameters.extra_body?.transport==='hosted')
          check(providers.get(role.provider_ref!)?.credential_ref!==null,'MODEL_SETTINGS_CREDENTIAL_REQUIRED');
      }
    }
    for(const ref of [role.provider_ref,...role.ordered_fallbacks.map(value=>value.provider_ref)])
      check(!ref||!['dashscope_realtime','dashscope_tts','breeze_tts'].includes(providers.get(ref)?.wire_protocol??'')||
        qwenRole&&ref===role.provider_ref,'MODEL_SETTINGS_VOICE_ROLE_INVALID');
    check(!role.inherit_from||!role.provider_ref&&!role.model_id,'MODEL_SETTINGS_INHERITANCE_INVALID');roles.set(modelRoleKey(role),role);
  }
  const egress=new Map<string,string|undefined>();
  for(const [roleIndex,role] of [...roles.values()].entries()){
    const {root,protocol,chain}=inheritedRoute(role,roles,providers);
    validateProviderParameters(role.parameters.extra_body,protocol,`/roles/${roleIndex}/parameters/extra_body`);
    validateProviderVoice(role.parameters.voice,protocol,`/roles/${roleIndex}/parameters/voice`);
    check(role.id==='call.voice'||protocol!=='openai_live','MODEL_SETTINGS_LIVE_ROLE_INVALID');
    check(!['dashscope_realtime','dashscope_tts','breeze_tts'].includes(protocol??'')||
      ['call.qwen','voice.frontend','reply.tts'].includes(role.id),'MODEL_SETTINGS_VOICE_ROLE_INVALID');
    if(chain.some(item=>item.disabled))continue;
    const configured=(providerRef:string,modelId:string,parameters:ModelParameters)=>{
      const provider=providers.get(providerRef)!,model=provider.models?.find(value=>value.id===modelId);
      if(provider.wire_protocol==='dashscope_realtime')check(model,'MODEL_SETTINGS_PROVIDER_INVALID');
      if(!model)return;
      const purpose=role.id==='auxiliary.vision'?'vision':['call.voice','call.qwen','voice.frontend'].includes(role.id)?'realtime_voice':
        ['local_onnx','dashscope_embedding','vidu_component','dashscope_tts','breeze_tts'].includes(provider.wire_protocol)?undefined:'text';
      check(!purpose||model.purpose===purpose||purpose==='text'&&model.purpose==='vision','MODEL_SETTINGS_ROLE_MODEL_PURPOSE_INVALID');
      check(parameters.reasoning_effort===undefined||model.reasoning_efforts===undefined||
        (model.reasoning_efforts as readonly string[]).includes(parameters.reasoning_effort),'MODEL_SETTINGS_PARAMETERS_INVALID');
      check(parameters.thinking?.enabled!==false||model.thinking_toggle===undefined||model.thinking_toggle,'MODEL_SETTINGS_PARAMETERS_INVALID');
      check(parameters.voice===undefined||model.voices===undefined||model.voices.includes(parameters.voice),'MODEL_SETTINGS_VOICE_INVALID');
    };
    configured(root.provider_ref!,root.model_id!,effectiveRouteParameters(role));
    for(const fallback of root.ordered_fallbacks){
      const parameters=effectiveRouteParameters(role,fallback);
      validateProviderParameters(parameters.extra_body,providers.get(fallback.provider_ref)!.wire_protocol,`/roles/${roleIndex}/parameters/extra_body`);
      validateProviderVoice(parameters.voice,providers.get(fallback.provider_ref)!.wire_protocol,`/roles/${roleIndex}/parameters/voice`);
      configured(fallback.provider_ref,fallback.model_id,parameters);
    }
    for(const ref of [root.provider_ref,...root.ordered_fallbacks.map(route=>route.provider_ref)]){
      const provider=providers.get(ref!);if(!provider||provider.wire_protocol==='local_onnx')continue;
      const key=`${role.profile}/${role.activation_boundary}/${provider.base_url.replace(/\/$/u,'')}`;
      check(!egress.has(key)||egress.get(key)===provider.egress_proxy,'MODEL_SETTINGS_EGRESS_PROXY_CONFLICT');
      egress.set(key,provider.egress_proxy);
    }
  }
}
export function immutableReadOnly(previous:ModelSnapshot,next:ModelSnapshot):void {
  for(const role of previous.roles.filter(role=>role.read_only||role.activation_boundary==='read_only')){
    const found=next.roles.find(value=>modelRoleKey(value)===modelRoleKey(role));
    check(found&&canonical(found)===canonical(role),'MODEL_SETTINGS_ROLE_READ_ONLY',403);
    for(const ref of [role.provider_ref,...role.ordered_fallbacks.map(route=>route.provider_ref)].filter(Boolean))
      check(canonical(next.providers.find(p=>p.id===ref))===canonical(previous.providers.find(p=>p.id===ref)),'MODEL_SETTINGS_ROLE_READ_ONLY',403);
  }
}
