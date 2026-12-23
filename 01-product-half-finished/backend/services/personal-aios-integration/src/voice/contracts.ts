import type {Json, ArchivedEvent} from '../contracts.ts';
import type {RegisteredDevice} from '../source-authority.ts';
import type {MediaProcessRequest} from '../media/service.ts';
export interface VoiceIdentity {connectionId:string;connectionEpoch:number}
export type VoiceConversationMode='chat'|'thinking';
export interface BrainNote {
  id:string;
  kind:'progress'|'result';
  text:string;
  task?:string;
  behind?:true;
}
export type CallFrontErrorCode='FRONT_NOT_READY'|'FRONT_NOTE_REJECTED'|'FRONT_ACK_TIMEOUT'|'FRONT_CONNECTION_CLOSED'|'FRONT_AUDIO_INVALID'|'FRONT_OUTPUT_TIMEOUT';
export type CallFrontError=Error&{code:CallFrontErrorCode};
export type BrainNoteError=CallFrontError;
export interface FrontTranscript {text:string;start_ms:number;end_ms:number}
export interface FrontHandoff {delegation_id:string;offset_ms?:number;pending_transcript?:FrontTranscript}
export type CallFrontEvent=
  |(Record<string,unknown>&{type:'voice.input_transcript.delta';delta:string;start_ms:number;end_ms:number})
  |(Record<string,unknown>&{type:'response.audio_transcript.delta';delta:string;start_ms?:number})
  |(Record<string,unknown>&{type:string});
export interface CallFrontInit {
  instructions:string;conversation_mode?:VoiceConversationMode;reader_instructions?:string|undefined;
  delegationEnabled?:boolean;expressive?:boolean;tools?:unknown[];
  instructionsFor?:(vision:boolean,duplex?:boolean)=>string;
  onInputTranscript?:(input:FrontTranscript)=>void;onHandoff?:(handoff:FrontHandoff)=>void;
  onTool?:(name:string,args:unknown)=>unknown;onEvent(event:CallFrontEvent):void;
  onError?:(error:unknown)=>void;onClose?:()=>void;
}
export type VoiceInputDiagnostic =
  |{type:'voice.input_audio_drop';phase:'start'|'end';dropped_ms:number}
  |{type:'voice.input_audio_rate_limit';code:'input_audio_rate_limit_exceeded'};
/** The platform voice provider ABI. Call permission and playback owners consume it. */
export interface CallFront {
  readonly soundVoice:{model:string;voice:string};
  readonly inputAudioBurstMs?:number;
  connect():Promise<{model?:string|undefined}>;appendAudio(base64:string,context?:{source_turn:number}):void|number;appendImage?(jpegBase64:string):void;
  continuous:boolean;vision:boolean;instructionsMutable:boolean;replaceOnModeChange:boolean;bindDelegation?(id:string,turn:number):void;outputDrained?(turn:number,played:boolean,outputId?:string):void;
  respond(text:string,isCurrent?:()=>boolean,context?:{source_turn?:number;message_id?:string}):Promise<unknown>;
  /** Resolves on context acceptance. Rejects with a BrainNoteError. */
  note(note:BrainNote):Promise<void>;
  heard(cut:{prefix?:string;rest?:string}):Promise<void>;
  context(text:string):Promise<unknown>;close():void;cancel():void|Promise<void>;
  hear(input:string|{audio:string}):Promise<unknown>;discardReply?(responseId:string):void;
  setInstructions(instructions:string,options?:{tools?:unknown[];conversation_mode?:VoiceConversationMode}):Promise<void>;
  setOutputPaused?(paused:boolean):void;clearInput?():void;commitInput?():unknown;requestReply?(isCurrent?:()=>boolean):Promise<unknown>;
  /** Transport readiness and local upload drain; neither proves remote acceptance. */
  ready():boolean;audioSent():Promise<unknown>;
  /** Pickup greeting. The call owner supplies its scoped event and delivery. */
  greet(event:string,delivery:string):Promise<unknown>;
}
/** Existing playback consumers and isolated call fixtures may implement only the methods they use. */
export type VoiceCallFrontend=Pick<CallFront,'appendAudio'|'respond'|'context'|'close'> & Omit<Partial<CallFront>,'connect'> & {connect():Promise<unknown>};
export interface ThinkingModeConfiguration {
  enabled:boolean;
  reader_instructions:string;
  status_text:{greeting:string;waiting:string;slow:string;failed:string;interrupted:string;readout_mismatch:string};
}
export interface VoiceCandidate extends VoiceIdentity {
  kind:'transcript'|'tool'|'partial';event:Record<string,unknown>;provider:string;model:string;region:string;
}
export interface VoiceFrontend {
  connect():Promise<void>;appendAudio(audio:string):void;commitInput():void;identity():VoiceIdentity;
  close():void;join():Promise<void>;
}
export interface VoiceRecord {
  schema:'paios.voice-transcript.v1';candidate_ref:string;raw_ref:string;archive_revision:string;
  principal_id:string;device_id:string;window_ref:string;turn_id:string;window_range:MediaProcessRequest['time_range'];
  candidate_revision:string;selected_input_sha256:string;selected_views:Json;candidate:VoiceCandidate;
  range_association:'host_window_only';authorization:'unknown';
}
export interface VoiceGrant {window_ref:string;turn_id:string;purpose_evidence_ref:string}
/** Exact candidate fields a user confirms on the formal channel. */
export interface VoiceConfirmation {
  candidate_ref:string;candidate_revision:string;window_ref:string;selected_input_sha256:string;transcript_sha256:string;
}
export interface VoiceDecision {
  state:'confirmed_request'|'unknown'|'other';semantic_status:'explicit_end'|'unknown';
  candidate_ref:string;window_ref:string;turn_id:string;identity:VoiceIdentity;
  source_digest:string;transcript_sha256:string;request_evidence_ref:string;
}
/** Host resources, never client/model fields. Final confirmation adopts exact text as a request.
 * It does not prove the recorded speaker's identity. */
export interface VoiceResources {
  configured:boolean;
  create(callbacks:{onCandidate:(candidate:VoiceCandidate)=>void;onEvent:(event:Record<string,unknown>)=>void}):VoiceFrontend;
  authorizeWindow(source:RegisteredDevice,event:ArchivedEvent,request:MediaProcessRequest):Promise<VoiceGrant>;
  authorizeFinal(source:RegisteredDevice,record:VoiceRecord,evidenceRef:string):Promise<VoiceDecision>;
  /** Persists the formal voice_send confirmation and returns the evidence ref authorizeFinal consumes. */
  recordConfirmation?(source:RegisteredDevice,session:string,operation:string,confirmation:VoiceConfirmation):Promise<string>;
  /** Whether that exact confirmation was persisted: the record a resend is answered from once no live outcome is cached. */
  hasConfirmation?(source:RegisteredDevice,session:string,operation:string,confirmation:VoiceConfirmation):Promise<boolean>;
  recoverConfirmation?(source:RegisteredDevice,operation:string):Promise<{record:VoiceRecord;evidenceRef:string}|undefined>;
  onError(error:unknown):void;
}
