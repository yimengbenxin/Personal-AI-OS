import type {VoiceCallFrontend} from './contracts.ts';
export function createGptLiveSession(configuration:{destination?:import('../model-settings-contract.ts').ModelProvider;model:'gpt-live-1';voice:string;baseURL:string;apiKey:string;egress_proxy?:string;instructions?:string;delegationEnabled?:boolean|undefined;timeoutMs?:number;lookup?:NonNullable<import('node:net').TcpNetConnectOpts['lookup']>;agent?:import('node:https').Agent;
  onEvent?:(event:Record<string,unknown>)=>void;onError?:(error:unknown)=>void;onClose?:()=>void}):VoiceCallFrontend&Required<Pick<VoiceCallFrontend,'ready'|'audioSent'|'bindDelegation'|'outputDrained'>>&{
  commentary(text:string,context?:{delegation_id?:string;source_turn?:number}):Promise<unknown>;
  context(text:string,context?:{delegation_id?:string;source_turn?:number}):Promise<unknown>;
};
