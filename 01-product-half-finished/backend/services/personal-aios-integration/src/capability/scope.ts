import {readFileSync} from 'node:fs';

const policy=JSON.parse(readFileSync(new URL('../../../../../../capability/contracts/native-tool-scope.v1.json',import.meta.url),'utf8'));
export const NATIVE_SCOPE_TOOLS:Readonly<Record<string,readonly string[]>>=Object.freeze(policy.restricted_tools);
export const CONVERSATION_TOOLS:ReadonlySet<string>=new Set(policy.conversation_tools);
export interface NativeToolPolicy {conversation:boolean;grant_toolsets:readonly string[]}

/** Admission supplies privacy and execution scope; a model's arguments supply neither. */
export function nativeToolRefusal(binding:{scope:string;native?:NativeToolPolicy},name:string,tool?:{aliases?:readonly string[]}):string|undefined {
  const nativeAlias=tool?.aliases?.find(alias=>!alias.startsWith('mcp__'));
  if(nativeAlias)name=nativeAlias;
  const native=binding.native;
  if(native?.conversation&&!CONVERSATION_TOOLS.has(name))return '这项执行工具须由原生子任务调用。';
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
