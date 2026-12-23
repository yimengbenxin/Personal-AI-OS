import type {createGptLiveSession} from './gpt-live-session.mjs';
import type {VoiceResources,ThinkingModeConfiguration,VoiceCallFrontend,CallFront,CallFrontInit} from './contracts.ts';
import type {CallTurnConfiguration} from './turn-model.mjs';
import type {HermesClient} from '../hermes-client.ts';
export interface CallTurnResources {
  config:CallTurnConfiguration;score(samples:Float32Array,signal?:AbortSignal):Promise<number>;
}
export interface QwenVoiceConfiguration {
    usable: boolean;
    provider: 'dashscope';
    model: string;
    dialect?: DashScopeDialect;
    transcription_model?: string;
    region: 'cn-beijing' | 'ap-southeast-1';
    endpoint: string;
    voice: string;
    apiKey: string;
    instructions: string;
    /** The live call front's own model and voice (dialect selected by configuration). */
    call?: {thinking_mode?:ThinkingModeConfiguration; dialect?: DashScopeDialect; transcription_model?: string; model: string; voice: string; expressive?: boolean; ambient_silence_ms?:number; silence_duration_ms?:number; session_options?: {enable_search?: boolean; temperature?: number; presence_penalty?: number}; greeting?: {enabled?: boolean; text?: string};turn_manager?:CallTurnConfiguration};
    WebSocket?: unknown;
}
export interface QwenTtsSocket {
  readyState: number;
  on(event: string, listener: (...args: any[]) => void): this;
  off(event: string, listener: (...args: any[]) => void): this;
  send(body: string): void;
  terminate(): void;
}
export function createQwenTtsTransport(configuration: QwenVoiceConfiguration, endpoint?: string): () => QwenTtsSocket;
export interface QwenVoiceResources extends VoiceResources {
  createFront(callbacks:{instructions:string;instructionsFor?:(vision:boolean,duplex?:boolean)=>string;conversation_mode?:'chat'|'thinking';
    delegationEnabled?:boolean;tools?:unknown[];onTool?:(name:string,args:unknown)=>unknown;
    onEvent:(event:Record<string,unknown>)=>void;onError?:(error:unknown)=>void;onClose?:()=>void}):VoiceCallFrontend;
  readonly frontVision:boolean;frontExpressive:boolean;ambientSilenceMs:number;frontGreeting?:{enabled?:boolean;text?:string};
  thinkingMode?:ThinkingModeConfiguration;frontTurns?:CallTurnResources;
  classifyCall?:HermesClient['classifyCall'];
}
export function createQwenVoiceResources(options: {
  configuration?: QwenVoiceConfiguration;
  callModel?:()=>Parameters<typeof createGptLiveSession>[0]|undefined;
  authorizeWindow: VoiceResources['authorizeWindow'];
  authorizeFinal: VoiceResources['authorizeFinal'];
  recordConfirmation?: VoiceResources['recordConfirmation'];
  hasConfirmation?: VoiceResources['hasConfirmation'];
  recoverConfirmation?: VoiceResources['recoverConfirmation'];
  callTurns?:CallTurnResources;classifyCall?:HermesClient['classifyCall'];
  onError: VoiceResources['onError'];
}): QwenVoiceResources;
/** Provider protocol dialects are independent of the selected model. */
export type DashScopeDialect = 'nested-audio' | 'flat-smart-turn' | 'flat-smart-turn-internal-asr' | 'flat-semantic-vad';
export const DASHSCOPE_DIALECTS: Readonly<Record<DashScopeDialect, object>>;

export function createQwenCallFront(configuration:object,callbacks:CallFrontInit):CallFront;
export function createCallFront(selected:object|undefined,callbacks:CallFrontInit,qwen?:(()=>CallFront)|undefined):CallFront;
export function frontSees(dialect:DashScopeDialect|undefined):boolean;
