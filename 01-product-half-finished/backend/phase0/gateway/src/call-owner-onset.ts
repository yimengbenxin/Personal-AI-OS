import {CALL_INTERRUPT_KEYWORDS} from '../../../services/personal-aios-integration/src/voiceprint/engine.ts';
import {CALL_INTERRUPT_MIN_SPEECH_MS,type SpeechTranscript} from '../../../services/personal-aios-integration/src/voiceprint/contracts.ts';
import type {CallSpeech} from './call-vad.ts';

export type CallSpeakerEvidence=boolean|undefined|{verdict:'owner'|'uncertain'|'guest'|'assistant'|'unknown';score?:number;call_only?:true;trust_window?:true;interruptible?:false;embedding?:Float32Array};
export type CallOwnerOnset='owner_onset'|'explicit_stop'|undefined;
export const CONTINUOUS_NON_OWNER_MIN_MS=450;
export const CONTINUOUS_LOOKBACK_SAMPLES=2560;
export const MAX_CONTINUOUS_GATE_SAMPLES=32000;

// A completed utterance made only of stop phrases, optionally after her name, stops at once.
const STOP_WORDS=CALL_INTERRUPT_KEYWORDS.filter(k=>!['依米','不对'].includes(k.label)).map(k=>k.label).join('|');
const FAST_STOP=new RegExp(`^(?:依米[，,、\\s]*)?(?:(?:${STOP_WORDS})[，,、。.!！\\s]*)+$`,'u');
export const explicitStop=(text:string):'explicit_stop'|undefined=>FAST_STOP.test(text)?'explicit_stop':undefined;
export const hasLexicalSpeech=(text:string)=>{
  const lexical=text.replace(/[\p{P}\p{Z}\s]/gu,'');
  return !!lexical&&!/^[嗯恩唔哦喔啊呃咳哼]+$/u.test(lexical);
};
export const interruptWindow=(detail:CallSpeech,min:number)=>detail.speech_ms>=(detail.reason==='verify'?min:CALL_INTERRUPT_MIN_SPEECH_MS);
export const callSpeechText=(result:string|SpeechTranscript)=>typeof result==='string'?result:result.event&&result.event!=='speech_noise'?'':result.text;
export function onsetVoice(acoustic:CallSpeakerEvidence){
  const verdict=typeof acoustic==='object'?acoustic.verdict:acoustic===true?'owner':acoustic===false?'guest':undefined;
  const allowInterrupt=!(typeof acoustic==='object'&&acoustic.interruptible===false);
  return {
    verdict,
    knownOther:verdict==='guest'||verdict==='assistant'?verdict:undefined,
    ownerLike:(verdict==='owner'||verdict==='uncertain')&&allowInterrupt,
    interruptible:verdict==='owner'&&allowInterrupt,
  };
}
export const confirmedOnset=(evidence:{interruptible?:boolean;lexical?:boolean;verifiedWindow?:number},min:number):'owner_onset'|undefined=>
  evidence.interruptible&&evidence.lexical&&(evidence.verifiedWindow??0)>=min?'owner_onset':undefined;

export function decideContinuousInterrupt({detail,voice,text,blocked,interrupt_min_speech_ms:min}:{
  detail:CallSpeech;
  voice:ReturnType<typeof onsetVoice>;
  text:string;
  blocked:boolean;
  interrupt_min_speech_ms:number;
}):CallOwnerOnset{
  if(blocked||!voice.ownerLike)return;
  if(interruptWindow(detail,min)&&explicitStop(text.trim()))return 'explicit_stop';
  return confirmedOnset({interruptible:voice.interruptible,lexical:hasLexicalSpeech(text),verifiedWindow:detail.speech_ms},min);
}

export interface ContinuousPcmFrame<A=unknown>{pcm:Int16Array;archive?:A;microphone_id?:string}
export interface ContinuousSpeakerGateOptions<A=unknown>{
  lookbackSamples?:number;
  maxPendingSamples?:number;
  nonOwnerMinMs?:number;
  emitFrames(frames:ContinuousPcmFrame<A>[]):void;
}
export interface ContinuousSpeakerGate<A=unknown>{
  readonly state:'idle'|'verifying'|'admitted'|'rejected';
  pushPcm(frame:ContinuousPcmFrame<A>):void;
  onUtteranceStart():void;
  applyVerdict(voice:ReturnType<typeof onsetVoice>,speechMs:number,final?:boolean):'verifying'|'admitted'|'rejected';
  onUtteranceEnd():void;
  reset():void;
}

export function createContinuousSpeakerGate<A=unknown>(options:ContinuousSpeakerGateOptions<A>):ContinuousSpeakerGate<A>{
  const lookbackSamples=options.lookbackSamples??CONTINUOUS_LOOKBACK_SAMPLES;
  const maxPendingSamples=options.maxPendingSamples??MAX_CONTINUOUS_GATE_SAMPLES;
  const nonOwnerMinMs=options.nonOwnerMinMs??CONTINUOUS_NON_OWNER_MIN_MS;
  let state:'idle'|'verifying'|'admitted'|'rejected'='idle';
  let lookback:ContinuousPcmFrame<A>[]=[],lookbackTotal=0;
  let pending:ContinuousPcmFrame<A>[]=[],pendingSamples=0;
  const clone=(frame:ContinuousPcmFrame<A>):ContinuousPcmFrame<A>=>({...frame,pcm:frame.pcm.slice()});
  const silence=(length:number):ContinuousPcmFrame<A>=>({pcm:new Int16Array(length)});
  const clear=()=>{lookback=[];lookbackTotal=0;pending=[];pendingSamples=0;state='idle';};
  const admit=()=>{
    state='admitted';
    const flushed=pending;pending=[];pendingSamples=0;
    if(flushed.length)options.emitFrames(flushed);
    return state;
  };
  const reject=()=>{state='rejected';pending=[];pendingSamples=0;return state;};
  return {
    get state(){return state;},
    pushPcm(frame){
      if(state==='admitted'){options.emitFrames([frame]);return;}
      if(state==='idle'){
        lookback.push(clone(frame));lookbackTotal+=frame.pcm.length;
        while(lookback.length>1&&lookbackTotal-lookback[0]!.pcm.length>=lookbackSamples)lookbackTotal-=lookback.shift()!.pcm.length;
      }else if(state==='verifying'){
        if(pendingSamples+frame.pcm.length>maxPendingSamples)reject();
        else{pending.push(clone(frame));pendingSamples+=frame.pcm.length;}
      }
      options.emitFrames([silence(frame.pcm.length)]);
    },
    onUtteranceStart(){
      if(state==='idle'){
        pending=lookback;pendingSamples=lookbackTotal;lookback=[];lookbackTotal=0;
        if(pendingSamples>maxPendingSamples)reject();else state='verifying';
      }else{
        lookback=[];lookbackTotal=0;pending=[];pendingSamples=0;state='verifying';
      }
    },
    applyVerdict(voice,speechMs,final=false){
      if(state!=='verifying')return state==='idle'?'rejected':state;
      if(voice.verdict==='owner')return admit();
      if(voice.knownOther)return reject();
      if(voice.verdict==='uncertain')return speechMs>=nonOwnerMinMs||final?admit():state;
      return speechMs>=nonOwnerMinMs||final?reject():state;
    },
    onUtteranceEnd:clear,
    reset:clear,
  };
}
