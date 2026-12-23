import type {PcmArchiveSnapshot} from './personal-aios-formal-pcm.ts';
import type {TurnAudioReferences} from '../../../services/personal-aios-integration/src/voice/turn-collection.ts';
import {CALL_VAD_POLICY,type SpeechVadStream} from '../../../services/personal-aios-integration/src/voiceprint/engine.ts';
import {CALL_INTERRUPT_MIN_SPEECH_MS,type KeywordStream} from '../../../services/personal-aios-integration/src/voiceprint/contracts.ts';
import {CALL_TURN_POLICY} from './call-turn-manager.ts';
const MAX_PENDING_SAMPLES=16384,KEEP_SAMPLES=21*16000;
export interface CallSpeech {samples:Float32Array;asr_samples:Float32Array;speech_ms:number;reason:'verify'|'keyword'|'end';keyword?:string;references?:TurnAudioReferences;microphone_id?:string|null}
/** Physical detector tap only. The call decides identity and interruption; no ASR runs in this pump. */
export function callVad(open:(signal:AbortSignal)=>Promise<SpeechVadStream>,speech:(active:boolean,barge:boolean,detail?:CallSpeech,onsetAt?:number)=>void,
  onError:(error:unknown)=>void,openKeywords?:(signal:AbortSignal)=>Promise<KeywordStream|undefined>,verifyMs:number=CALL_TURN_POLICY.interrupt_min_speech_ms,now=Date.now) {
  const abort=new AbortController();let stream:SpeechVadStream|undefined,keywords:KeywordStream|undefined,buffer:number[]=[],ring:number[]=[],busy=false,closed=false,finishing=false;let pumping:Promise<void>|undefined;
  const packets:{length:number;offset:number;archive?:Promise<PcmArchiveSnapshot|undefined>;microphone_id?:string}[]=[],sources:{start:number;end:number;offset:number;archive?:Promise<PcmArchiveSnapshot|undefined>;microphone_id?:string}[]=[];
  const consumeRefs=(count:number,retain:boolean)=>{let at=tail;
    while(count&&packets.length){const p=packets[0]!,take=Math.min(count,p.length);
      if(retain)sources.push({start:at,end:at+take,offset:p.offset,...(p.archive?{archive:p.archive}:{}),...(p.microphone_id?{microphone_id:p.microphone_id}:{})});
      p.length-=take;p.offset+=take;count-=take;at+=take;if(!p.length)packets.shift();}
  };
  const references=(from:number,to:number):TurnAudioReferences=>sources.filter(p=>p.end>from&&p.start<to).map(p=>{
    const offset=p.offset+Math.max(from-p.start,0),length=Math.min(p.end,to)-Math.max(p.start,from);
    const ref=Promise.resolve(p.archive).then(saved=>{if(!saved)throw new Error('CALL_TURN_ARCHIVE_REFERENCE_UNAVAILABLE');
      const at=offset+(saved.sample_offset??0);return {event:saved.event,chunk:saved.chunk,sample_from:at,sample_to:at+length};});void ref.catch(()=>{});return ref;
  });
  let tail=0,start=-1,asrFloor=0,verifiedAt=0,keyword:string|undefined,pendingKeyword=false,latest:CallSpeech|undefined;
  const detail=(end:number,reason:CallSpeech['reason']):CallSpeech=>{
    const microphones=new Set(sources.filter(p=>p.end>start&&p.start<end).map(p=>p.microphone_id));
    const microphone_id=microphones.size>1?null:[...microphones][0];
    return {samples:Float32Array.from(ring.slice(Math.max(0,start-(tail-ring.length)),Math.max(0,end-(tail-ring.length)))),asr_samples:Float32Array.from(ring.slice(Math.max(0,asrFloor-(tail-ring.length),start-CALL_VAD_POLICY.min_silence_ms*16-(tail-ring.length)),Math.max(0,end-(tail-ring.length)))),speech_ms:(end-start)/16,reason,references:references(Math.max(start,tail-ring.length),end),...(microphone_id===undefined?{}:{microphone_id}),...(keyword?{keyword}:{})};
  };
  const splitMicrophones=(end:number)=>{
    while(start>=0){
      const spans=sources.filter(p=>p.end>start&&p.start<end);
      const change=spans.findIndex((p,i)=>i>0&&p.microphone_id!==spans[i-1]!.microphone_id);
      if(change<0)return;
      const boundary=spans[change]!.start,utterance=detail(boundary,'end');latest=utterance;
      speech(false,false,utterance);start=boundary;asrFloor=start;verifiedAt=start;keyword=undefined;pendingKeyword=false;
      speech(true,false,undefined,now()-(tail-start)/16);
    }
  };
  const decide=(at:number)=>{
    splitMicrophones(at);
    const end=at;if(start<0)return;
    if(end-start>=verifyMs*16&&end-verifiedAt>=verifyMs*16){verifiedAt=end;speech(true,false,detail(end,'verify'));}
  };
  const fail=(error:unknown)=>{if(!closed){closed=true;
    if(start>=0&&tail>start)speech(false,false,detail(tail,'end'));
    abort.abort();void stream?.close();void keywords?.close();buffer=[];ring=[];onError(error);}};
  const pump=()=>{
    if(closed||busy||!stream||buffer.length<512)return;
    const samples=Float32Array.from(buffer.splice(0,Math.min(2048,Math.floor(buffer.length/512)*512)));busy=true;
    // References follow the samples out of the pending queue, so what is queued always matches its packets.
    consumeRefs(samples.length,true);
    pumping=Promise.all([stream.write(samples),keywords?.write(samples)]).then(([events,hits])=>{
      if(closed)return;tail+=samples.length;ring.push(...samples);if(ring.length>KEEP_SAMPLES)ring.splice(0,ring.length-KEEP_SAMPLES);while(sources[0]&&sources[0].end<=tail-ring.length)sources.shift();
      if(hits?.length)keyword=hits[0]!.keyword;
      for(const e of events){
        if(e.start!==undefined){start=e.start;asrFloor=0;verifiedAt=start;keyword=hits?.[0]?.keyword;pendingKeyword=false;latest=undefined;speech(true,false,undefined,now()-(tail-start)/16);}
        if(e.end!==undefined){splitMicrophones(e.end);const utterance=detail(e.end,'end');latest=utterance;start=-1;speech(false,false,utterance);}else decide(e.at);
      }
      if(hits?.length){if(start>=0)pendingKeyword=true;else if(latest)speech(false,false,{...latest,reason:'keyword',keyword:hits[0]!.keyword});}
      if(start>=0&&pendingKeyword&&tail-start>=CALL_INTERRUPT_MIN_SPEECH_MS*16){pendingKeyword=false;speech(true,false,detail(tail,'keyword'));}
      decide(tail);
    }).catch(fail).finally(()=>{busy=false;pump();});
  };
  const ready=Promise.all([open(abort.signal),openKeywords?.(abort.signal)]).then(([value,kws])=>{stream=value;keywords=kws;if(closed){void value.close();void kws?.close();}else pump();}).catch(fail);
  return {ready,active:()=>start>=0,current:()=>start>=0&&tail-start>=verifyMs*16?detail(tail,'verify'):undefined,available:()=>!!stream&&!closed,push:(pcm:Int16Array,archive?:Promise<PcmArchiveSnapshot|undefined>,microphone_id?:string)=>{
    if(closed||finishing)return;
    packets.push({length:pcm.length,offset:0,...(archive?{archive}:{}),...(microphone_id?{microphone_id}:{})});void archive?.catch(()=>{});
    for(const v of pcm)buffer.push(v/32768);
    // A stalled event loop delivers its PCM as one burst. Past the pending limit the oldest samples go and a hole is declared in their
    // place, as an unavailable reference on any turn that spans it; the detector keeps its stream and its state.
    if(stream&&buffer.length>MAX_PENDING_SAMPLES){consumeRefs(buffer.length-MAX_PENDING_SAMPLES,false);buffer.splice(0,buffer.length-MAX_PENDING_SAMPLES);
      const lost=Promise.reject(new Error('CALL_VAD_AUDIO_DROPPED'));void lost.catch(()=>{});packets.unshift({length:0,offset:0,archive:lost});}
    if(!stream&&buffer.length>2048){consumeRefs(buffer.length-2048,false);buffer.splice(0,buffer.length-2048);}pump();
  },finish:async()=>{
    finishing=true;const wasActive=start>=0;
    while(pumping){const work=pumping;await work;if(pumping===work)break;}
    if(start>=0&&buffer.length){consumeRefs(buffer.length,true);tail+=buffer.length;ring.push(...buffer);buffer=[];if(ring.length>KEEP_SAMPLES)ring.splice(0,ring.length-KEEP_SAMPLES);}
    splitMicrophones(tail);const final=start>=0?detail(tail,'end'):wasActive?latest:undefined;
    closed=true;abort.abort();ring=[];buffer=[];void stream?.close();void keywords?.close();return final;
  },close:()=>{closed=true;abort.abort();buffer=[];ring=[];void stream?.close();void keywords?.close();}};
}
