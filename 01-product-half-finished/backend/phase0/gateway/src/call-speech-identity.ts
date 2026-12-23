/* AI_NATIVE_SPEC
 * role: core
 * responsibility: Identify call speakers and coordinate speech-driven identity decisions.
 * invariants: Call-only verdicts are distinct from confirmed device ownership.
 * forbidden: Do not promote an in-call match to permanent enrollment.
 * entry_usage: Use createCallSpeechIdentity(options).identify(samples, speech_ms, signal) with createCallIdentityDecision.
 */
import type {VoiceprintRegistry} from '../../../services/personal-aios-integration/src/voiceprint/registry.ts';
import type {TurnAudioReference,TurnAudioReferences} from '../../../services/personal-aios-integration/src/voice/turn-collection.ts';
import {speechQuality,type SpeechEmbeddingCache} from '../../../services/personal-aios-integration/src/voiceprint/contracts.ts';
import type {CallSpeakerEvidence} from './call-turn-manager.ts';
import {callVad,type CallSpeech} from './call-vad.ts';

type CallIdentityDecision={verdict:'owner'|'guest'|'unknown';score:number|null;speech_ms:number;confirmation?:{kind:'uncertain'|'unknown';samples:Float32Array;references:Promise<TurnAudioReferences>;embedding?:Float32Array;microphone_id?:string}};

/** A read-only PCM tap. Only an owner decision retires the tap during the call. */
export function createCallIdentityDecision(options:{open:Parameters<typeof callVad>[0];signal:AbortSignal;
  identify(samples:Float32Array,speech_ms:number,signal:AbortSignal,microphone_id?:string):Promise<CallSpeakerEvidence>;
  decide(decision:CallIdentityDecision):void;onError(error:unknown):void}) {
  const expiry=new AbortController(),signal=AbortSignal.any([options.signal,expiry.signal]);
  let parts:{speech:CallSpeech;from:number}[]=[],samples=0,consumed=0,judging=Promise.resolve();
  const close=()=>{if(!expiry.signal.aborted){expiry.abort();vad.close();parts=[];}};
  const vad=callVad(options.open,(_active,_barge,detail)=>{
    if(signal.aborted)return;
    if(!detail){consumed=0;return;}
    if(detail.microphone_id===null||parts.length&&parts[0]!.speech.microphone_id!==detail.microphone_id){parts=[];samples=0;}
    if(detail.microphone_id===null)return;
    // VAD verify windows are cumulative within an utterance. Take only the samples after the last decision.
    const end=detail.reason==='end',position=detail.speech_ms*16,from=Math.max(0,consumed-(position-detail.samples.length));
    if(end)consumed=0;
    if(from>=detail.samples.length)return;
    const length=samples+detail.samples.length-from;
    if(length<32000){if(end){parts.push({speech:detail,from});samples=length;}return;}
    if(!end)consumed=position;
    const window=[...parts,{speech:detail,from}];parts=[];samples=0;
    const pcm=new Float32Array(length);let offset=0;
    for(const part of window){const fresh=part.speech.samples.subarray(part.from);pcm.set(fresh,offset);offset+=fresh.length;}
    const microphone_id=detail.microphone_id;
    judging=judging.then(async()=>{
      if(signal.aborted)return;
      const evidence=await options.identify(pcm,length/16,signal,microphone_id);
      if(signal.aborted)return;
      const kind=typeof evidence==='object'?evidence.verdict:evidence===true?'owner':evidence===false?'guest':'unknown';
      const verdict=kind==='owner'?'owner':kind==='guest'||kind==='assistant'?'guest':'unknown';
      const decision:CallIdentityDecision={verdict,score:typeof evidence==='object'?evidence.score??null:null,speech_ms:length/16};
      if(verdict==='unknown'){
        const references=Promise.all(window.map(async({speech,from})=>{
          const refs=speech.references??[];
          if(!from)return refs;
          // The PCM archive references cover the same cumulative span as samples.
          const spans=await Promise.all(refs as Promise<Extract<TurnAudioReference,{sample_from:number}>>[]);
          return spans.flatMap(ref=>{
            const count=ref.sample_to-ref.sample_from,skip=Math.min(from,count);from-=skip;
            return skip===count?[]:[Promise.resolve({...ref,sample_from:ref.sample_from+skip})];
          });
        })).then(groups=>groups.flat());
        void references.catch(()=>{});
        const vector=typeof evidence==='object'?evidence.embedding:undefined;
        decision.confirmation={kind:kind==='uncertain'?'uncertain':'unknown',samples:pcm,references,...(vector?{embedding:vector}:{}),...(microphone_id?{microphone_id}:{})};
      }
      if(verdict==='owner')close();
      options.decide(decision);
    }).catch(error=>{if(!signal.aborted)options.onError(error);});
  },options.onError,undefined,256);
  options.signal.addEventListener('abort',close,{once:true});
  return {push:vad.push,close};
}

export type CallSpeechChannel='call'|'video'|'glasses'|'mac';
export function callSpeechChannel(source:{device_type?:string}|undefined,video=false):CallSpeechChannel {
  return source?.device_type==='glasses'?'glasses':source?.device_type==='mac'?'mac':video?'video':'call';
}

/** One call's temporary evidence. Durable identity and sample quality remain registry decisions. */
export function createCallSpeechIdentity(options:{
  registry?:Pick<VoiceprintRegistry,'model'|'matchCallAnchor'|'confirmDeviceOwner'|'recordCallFollow'|'recordCallOutcome'>|undefined;
  enrollment:boolean;signal:AbortSignal;channel?:()=>CallSpeechChannel;
  trust_scope?:{principal_id:string;device_id:string};call_id?:string;learning_call_id?:string;
  identify(samples:Float32Array,speech_ms:number,signal:AbortSignal,observed_at?:string,cache?:SpeechEmbeddingCache,interruptOnly?:true,microphone_id?:string,learning?:false):Promise<CallSpeakerEvidence>;
}) {
  let anchor:Float32Array|undefined,confirmed=false;
  const clear=()=>{anchor=undefined;confirmed=false;};
  options.signal.addEventListener('abort',clear,{once:true});
  const embedding=(evidence:CallSpeakerEvidence)=>typeof evidence==='object'?evidence.embedding:undefined;
  const follow=async(vector:Float32Array,samples:Float32Array,speech_ms:number,observed_at:string,microphone_id?:string)=>{
    if(confirmed&&anchor&&options.registry&&options.learning_call_id&&options.trust_scope)await options.registry.recordCallFollow(vector,anchor,
      {...options.trust_scope,...(microphone_id?{microphone_id}:{}),learning_call_id:options.learning_call_id,channel:options.channel?.()??'call',mode:'call',speech_ms,observed_at,quality:speechQuality(samples)});
  };
  return {
    async identify(samples:Float32Array,speech_ms:number,signal:AbortSignal,observed_at=new Date().toISOString(),cache?:SpeechEmbeddingCache,interruptOnly?:true,microphone_id?:string,learning?:false):Promise<CallSpeakerEvidence> {
      if(options.signal.aborted)return undefined;
      if(options.enrollment)return {verdict:'owner',call_only:true,interruptible:false};
      const evidence=await options.identify(samples,speech_ms,signal,observed_at,cache,interruptOnly,microphone_id,learning);
      if(options.signal.aborted)return undefined;
      const vector=embedding(evidence);
      const scope=options.learning_call_id&&options.trust_scope?{channel:options.channel?.()??'call',scope:{...options.trust_scope,...(microphone_id?{microphone_id}:{})}}:{};
      const matched=vector&&anchor?options.registry?.matchCallAnchor(vector,{anchor,speech_ms,...scope}):undefined;
      const owner=matched?.kind==='owner'&&('scope' in scope||typeof evidence==='object'&&evidence.verdict!=='assistant'&&evidence.verdict!=='guest');
      if(interruptOnly){
        if(typeof evidence==='object'&&owner&&matched?.kind==='owner')return {...evidence,verdict:'owner',call_only:true,score:matched.score};
        return evidence;
      }
      if(typeof evidence==='object'&&(evidence.verdict==='assistant'||evidence.verdict==='guest')&&!owner){confirmed=false;return evidence;}
      if(matched?.kind==='unknown'&&matched.reason!=='too_short')confirmed=false;
      if(typeof evidence==='object'&&evidence.verdict==='owner'&&!evidence.trust_window){
        if(vector&&!confirmed)anchor=vector.slice();
        else if(vector&&learning!==false)await follow(vector,samples,speech_ms,observed_at,microphone_id);
        return evidence;
      }
      if(vector&&anchor&&matched?.kind==='owner'){
        if(learning!==false)await follow(vector,samples,speech_ms,observed_at,microphone_id);
        return {verdict:'owner',call_only:true,...(options.learning_call_id?{score:matched.score,embedding:vector}:{})};
      }
      if(typeof evidence==='object'&&evidence.verdict==='owner')return {...evidence,interruptible:false};
      return evidence;
    },
    async confirm(samples:Float32Array,speech_ms:number,observed_at:string,vector?:Float32Array,microphone_id?:string) {
      if(vector&&options.registry){const decision=await options.registry.confirmDeviceOwner(vector,{channel:options.channel?.()??'call',speaker_model:options.registry.model,speech_ms,observed_at,quality:speechQuality(samples),...(options.trust_scope?{trust_scope:{...options.trust_scope,...(microphone_id?{microphone_id}:{})}}:{}),...(options.call_id?{call_id:options.call_id}:{}),...(options.learning_call_id?{learning_call_id:options.learning_call_id}:{})});
        if(decision.accepted&&options.learning_call_id&&!options.signal.aborted){anchor=vector.slice();confirmed=true;}}
    },
    async observe(samples:Float32Array,speech_ms:number,observed_at:string,vector:Float32Array,accepted:boolean,score?:number,microphone_id?:string,text?:string,knownOther?:boolean) {
      if(options.registry&&options.learning_call_id&&options.trust_scope)await options.registry.recordCallOutcome(vector,
        {...options.trust_scope,...(microphone_id?{microphone_id}:{}),learning_call_id:options.learning_call_id,channel:options.channel?.()??'call',mode:'call',speech_ms,observed_at,quality:speechQuality(samples)},accepted,anchor,score,text,knownOther);
    },
    snapshot:()=>({anchored:!!anchor}),
  };
}
