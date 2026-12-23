/* AI_NATIVE_SPEC
 * role: core
 * responsibility: Apply in-call avatar commands and publish revisioned state.
 * invariants: Quoted activation checks confirmation against the current offer and duplicate in-flight work is shared.
 * forbidden: Do not publish through a stale call attachment.
 * entry_usage: Register createCallAvatarWire(runtime, call, onError, quote) with formal ingress.
 */
import {readFileSync} from 'node:fs';
import {check} from '../../../services/personal-aios-integration/src/contracts.ts';
import {hasOwnerConfirmationSurface} from '../../../services/personal-aios-integration/src/source-authority.ts';
import type {PersonalAIOSRuntime} from '../../../services/personal-aios-integration/src/runtime-entry.ts';
import type {createFormalTextIngress} from './personal-aios-formal-text.ts';
import type {WireExtension} from './personal-aios-terminal-wire.ts';
import type {AppearanceQuote} from './avatar-appearance-wire.ts';

const contract=JSON.parse(readFileSync(new URL('../../../../../integrations/contracts/call-avatar.v1.json',import.meta.url),'utf8'));
type CallPort=NonNullable<Parameters<typeof createFormalTextIngress>[0]['voice_call']>;
/** Optional call controls use the existing authenticated extension and call authority. */
export function createCallAvatarWire(runtime:PersonalAIOSRuntime,call:CallPort,onError:(error:unknown)=>void,quote?:AppearanceQuote):WireExtension {
  const currentQuote=quote?structuredClone(quote):undefined;
  const inflight=new Map<string,Promise<void>>();
  const inputs={...contract.inputs,call_avatar:{...contract.inputs.call_avatar,reserved:(body:Record<string,unknown>)=>body.avatar===false}};
  return {inputs,outputs:contract.outputs,
    handle:async(_op,body,source)=>{
      check(call.setAvatar&&call.avatarCommand,'VIDU_COMPONENT_REQUIRED',409);
      const id=body.call_id as string,avatar=body.avatar as boolean,revision=body.avatar_revision as number;
      if(avatar&&currentQuote){
        check(source.device_type==='glasses'||(source.device_type==='phone'||source.device_type==='mac')&&hasOwnerConfirmationSurface(source),
          'CALL_AVATAR_OWNER_CONFIRMATION_REQUIRED',403);
        const consent=body.confirmed_quote as AppearanceQuote|undefined;
        check(consent?.quote_id===currentQuote.quote_id&&consent.price_text===currentQuote.price_text&&
          consent.scope_text===currentQuote.scope_text,'CALL_AVATAR_QUOTE_CHANGED',409);
      }
      const key=`${id}\0${avatar?1:0}\0${revision}`;
      const existing=inflight.get(key);
      if(existing)return existing;
      call.avatarCommand(id,{avatar,revision});
      const work=runtime.formalVoice(source,'audio',async()=>{await runtime.ownerInput(source);await call.setAvatar!(id,avatar,revision);})
        .finally(()=>{if(inflight.get(key)===work)inflight.delete(key);});
      inflight.set(key,work);
      return work;
    },
    prepare:ctx=>call.attach({transcript:()=>{},turn:()=>{},state:async(call_id,state,extra)=>{
      if(!ctx.current()||!extra||!((extra.avatar_revision??0)>0||extra.avatar===true))return;
      const avatar=extra.avatar===true&&!['closing','closed','failed'].includes(state);
      try{await ctx.publish({operation:'call_avatar_state',call_id,state,avatar,avatar_revision:extra.avatar_revision??0,
        ...(extra.error_code?{error_code:extra.error_code}:{}),...(avatar&&extra.media?{media:extra.media}:{})});}
      catch(error){onError(error);throw error;}
    }})};
}
