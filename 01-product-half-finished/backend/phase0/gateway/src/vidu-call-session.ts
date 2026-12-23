/* AI_NATIVE_SPEC
 * role: core
 * responsibility: Define Vidu call configuration and gesture capabilities.
 * invariants: Only the Vidu component provider and supported configuration fields are accepted.
 * forbidden: Do not interpret virtual gestures as physical actions.
 * entry_usage: Run assertVideoCallConfiguration(video) before loadActionNames(libraryId, options).
 */
import {isAbsolute,resolve} from 'node:path';
import {check} from '../../../services/personal-aios-integration/src/contracts.ts';
import {emitRuntimeEvent} from '../../../services/personal-aios-integration/src/self-events.ts';
import type {RegisteredDevice} from '../../../services/personal-aios-integration/src/source-authority.ts';
import type {QwenTtsSocket} from '../../../services/personal-aios-integration/src/voice/qwen-resources.mjs';

export interface VideoCallAssets {avatar_id:string;action_library_id:string}
export interface VideoCallConfiguration extends VideoCallAssets {provider:'vidu_component';api_key_file?:string;base_url:string;component_model:string}
/** The same startup contract is enforced by resource loading and direct execution composition. */
export function assertVideoCallConfiguration(video:VideoCallConfiguration) {
  check(video&&typeof video==='object','PRODUCT_VIDEO_CALL_INVALID');
  check(video.provider==='vidu_component','PRODUCT_VIDEO_PROVIDER_UNSUPPORTED');
  check(Object.keys(video).every(key=>['provider','api_key_file','base_url','avatar_id','component_model','action_library_id'].includes(key))&&
    (video.api_key_file===undefined||typeof video.api_key_file==='string'&&isAbsolute(video.api_key_file)&&video.api_key_file===resolve(video.api_key_file))&&
    [video.avatar_id,video.component_model,video.action_library_id].every(value=>typeof value==='string'&&value.trim().length>0),'PRODUCT_VIDEO_CALL_INVALID');
  check(typeof video.base_url==='string'&&URL.canParse(video.base_url)&&new URL(video.base_url).protocol==='https:'&&
    new URL(video.base_url).origin===video.base_url,'PRODUCT_VIDEO_BASE_URL_INVALID');
}
export type ViduSocket=QwenTtsSocket&{send(data:string|Buffer):void;close():void;terminate():void;ping():void;bufferedAmount:number};
export type ViduFrontLookup=(source:RegisteredDevice,input:{kind:'memory'|'knowledge';query:string;reason?:string;types?:string[];time_hint?:string;max_results?:number})=>
  Promise<{items:{id:string;text:string;type:string;confidence:number;updated_at:string;source:string}[]}>;
export type ViduRetrieval=Map<string,{live_id:string;source:RegisteredDevice;lookup:ViduFrontLookup}>;
// Vidu component type=9 accepts motion descriptions, not a closed gesture enum.
// Requested at readiness and estimated audio drain; no persistent idle or framing guarantee.
export const VIDU_IDLE_MOTION='面向镜头，头部保持画面中央，自然呼吸，轻微眨眼和细微姿态变化，动作幅度小';
export const VIDU_COMPONENT_RULES='数字人动作是虚拟形象的实时动作，不是实体身体动作，也不是交给大脑的任务。\n'+
  '主人让你做动作时，先调用工具再说话，通过 avatar_gesture 发送动作描述，有动作库时优先选用库里最贴近的动作名。\n'+
  '只有工具返回 {sent:false}（工具没有确认发出就说明现在做不了，不能假装做了），或动作库里确实没有相近的动作时，才说明做不了；做出来不完美不算做不了。\n'+
  '不支持的实时动作要如实说明，不能另生成视频代替；服装和外观由数字人形象配置处理，不通过动作工具更改。\n'+
  '动作发生在当前实时视频中。成功只表示动作指令已发出，没有动作完成回执，不能声称动作已经完成。';
export const VIDU_GESTURE_TOOL={type:'function',name:'avatar_gesture',description:'向当前数字人视频发送虚拟形象动作描述。主人要你做动作时先调用，优先选动作库里最贴近的动作名；成功只表示已发出，不证明动作完成。',
  parameters:{type:'object',properties:{action:{type:'string',description:'自然语言描述当前视频中的动作，例如微笑、点头、挥手、转身或跳舞；效果需在实时画面中观察。'}},required:['action'],additionalProperties:false}};

const actionLibraryCaches=new WeakMap<typeof fetch,Map<string,Promise<readonly string[]>>>();
const EMPTY_ACTIONS:readonly string[]=Object.freeze([]);
/** Read-only free lookup of the bound Vidu action library; cached per library and degrades to [] on failure. */
export function loadActionNames(libraryId:string,options:{baseUrl:string;apiKey:string;fetch?:typeof fetch;callId?:string}):Promise<readonly string[]> {
  const id=libraryId.trim();if(!id)return Promise.resolve(EMPTY_ACTIONS);
  const http=options.fetch??fetch;
  let cache=actionLibraryCaches.get(http);
  if(!cache){cache=new Map();actionLibraryCaches.set(http,cache);}
  const key=`${options.baseUrl}\0${id}`,cached=cache.get(key);
  if(cached)return cached;
  const loading:Promise<readonly string[]>=(async()=>{
    const response=await http(`${options.baseUrl}/live/v1/action-libraries/${encodeURIComponent(id)}/actions?pager.page=0&pager.pagesz=100`,{
      method:'GET',headers:{Authorization:`Token ${options.apiKey}`},signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw new Error(`HTTP_${response.status}`);
    const data=await response.json() as {items?:unknown;actions?:unknown};
    const raw=Array.isArray(data?.items)?data.items:Array.isArray(data?.actions)?data.actions:undefined;
    if(!raw)throw new Error('ACTION_LIBRARY_INVALID');
    const names=[...new Set(raw.map(item=>item&&typeof item==='object'&&typeof (item as {name?:unknown}).name==='string'?(item as {name:string}).name.trim():'').filter(Boolean))];
    return Object.freeze(names);
  })().catch(error=>{
    if(cache.get(key)===loading)cache.delete(key);
    emitRuntimeEvent({vidu_component_stage:'action_library_failed',level:'ERROR',library_id:id,...(options.callId?{call_id:options.callId}:{}),
      error:(error instanceof Error?error.message:String(error)).slice(0,120),at:Date.now()});
    return EMPTY_ACTIONS;
  });
  cache.set(key,loading);
  return loading;
}
