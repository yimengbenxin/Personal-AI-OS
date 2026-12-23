import {readFileSync} from 'node:fs';
import type {EffectKind} from '../../../../../../capability/sdk/ts/receipt.ts';

const policy=JSON.parse(readFileSync(new URL('../../../../../../capability/contracts/native-tool-scope.v1.json',import.meta.url),'utf8'));
export const TOOL_EXPOSURE:Readonly<{
  bridge_tools:readonly string[];listing:'off'|'auto';
  scopes:Readonly<Record<'owner'|'build'|'guest'|'owner_uncertain'|'care',
    {readonly mode:'direct'}|{readonly mode:'two_layer';readonly direct_core_tools:readonly string[];readonly deferred_core_tools:readonly string[]}>>;
}>=Object.freeze(policy.tool_exposure);
export const NATIVE_SCOPE_TOOLS:Readonly<Record<string,readonly string[]>>=Object.freeze(policy.restricted_tools);
export const CONVERSATION_TOOLS:ReadonlySet<string>=new Set(policy.conversation_tools);
export const CONVERSATION_TOOL_ACTIONS:Readonly<Record<string,readonly string[]>>=Object.freeze(policy.conversation_tool_actions??{});
export const NATIVE_TOOL_EFFECTS:ReadonlyMap<string,EffectKind|{effect_by_arg:Record<string,Record<string,EffectKind>>}>=new Map(Object.entries(policy.tool_effects));
export interface NativeToolPolicy {conversation:boolean;grant_toolsets:readonly string[]}

/** Admission supplies privacy and execution scope; a model's arguments supply neither. */
export function nativeToolRefusal(binding:{scope:string;native?:NativeToolPolicy},name:string,tool?:{aliases?:readonly string[]},args?:Record<string,unknown>):string|undefined {
  const nativeAlias=tool?.aliases?.find(alias=>!alias.startsWith('mcp__'));
  if(nativeAlias)name=nativeAlias;
  const native=binding.native;
  const allowedActions=Object.hasOwn(CONVERSATION_TOOL_ACTIONS,name)?CONVERSATION_TOOL_ACTIONS[name]:undefined;
  const allowedConversationAction=typeof args?.action==='string'&&!!allowedActions?.includes(args.action);
  if(native?.conversation&&!CONVERSATION_TOOLS.has(name)&&!allowedConversationAction)return '这项执行工具须由原生子任务调用。';
  if(binding.scope!=='owner'&&(!tool||nativeAlias)){
    const allowed=NATIVE_SCOPE_TOOLS[binding.scope];
    if(!allowed?.includes(name)&&!(native?.conversation&&name==='delegate_task'))return '当前运行范围不能使用这项工具。';
  }
  if(binding.scope==='owner'&&native){
    for(const [toolset,names] of Object.entries(policy.action_toolsets) as [string,string[]][])
      if(names.includes(name)&&!native.grant_toolsets.includes(toolset))return '这项工具需要已绑定的主人操作授权。';
    if(policy.desktop_prefixes.some((prefix:string)=>name.startsWith(prefix))&&!native.grant_toolsets.includes('desktop'))
      return '这项工具需要已绑定的主人操作授权。';
  }
  return undefined;
}
