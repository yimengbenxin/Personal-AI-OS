import type {VoiceCallFrontend} from './contracts.ts';
export type FrontTranscript={text:string;start_ms:number;end_ms:number};
export type FrontHandoff={delegation_id:string;pending_transcript:FrontTranscript};
export function createGptLiveSession(configuration:{destination?:import('../model-settings-contract.ts').ModelProvider;model:'gpt-live-1';voice:string;baseURL:string;apiKey:string;egress_proxy?:string;instructions?:string;reader_instructions?:string;delegationEnabled?:boolean|undefined;timeoutMs?:number;lookup?:NonNullable<import('node:net').TcpNetConnectOpts['lookup']>;agent?:import('node:https').Agent;
  onHandoff?:(handoff:FrontHandoff)=>void;onInputTranscript?:(input:FrontTranscript)=>void;
  onEvent?:(event:Record<string,unknown>)=>void;onError?:(error:unknown)=>void;onClose?:()=>void}):{
  connect():Promise<{model:string|undefined}>;
  commentary(text:string,context?:{delegation_id?:string}):Promise<void>;
  context(text:string,context?:{delegation_id?:string}):Promise<void>;
}&VoiceCallFrontend&Required<Pick<VoiceCallFrontend,'ready'|'audioSent'|'outputDrained'>>;
