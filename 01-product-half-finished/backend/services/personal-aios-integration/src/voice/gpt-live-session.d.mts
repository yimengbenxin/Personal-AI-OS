import type {CallFront,CallFrontEvent,FrontHandoff,VoiceConversationMode} from './contracts.ts';
export type {CallFrontEvent,FrontTranscript,FrontHandoff} from './contracts.ts';
export function createGptLiveSession(configuration:{destination?:import('../model-settings-contract.ts').ModelProvider;model:string;voice:string;baseURL:string;apiKey:string;egress_proxy?:string;instructions?:string;reader_instructions?:string|undefined;conversation_mode?:VoiceConversationMode;delegationEnabled?:boolean|undefined;timeoutMs?:number;lookup?:NonNullable<import('node:net').TcpNetConnectOpts['lookup']>;agent?:import('node:https').Agent;
  onHandoff?:(handoff:FrontHandoff)=>void;
  onEvent?:(event:CallFrontEvent)=>void;onError?:(error:unknown)=>void;onClose?:()=>void}):{
  connect():Promise<{model:string|undefined}>;
  cancel():void;
  context(text:string,context?:{delegation_id?:string}):Promise<void>;
}&Omit<CallFront,'replaceOnModeChange'>&Required<Pick<CallFront,'outputDrained'|'inputAudioBurstMs'>>;
