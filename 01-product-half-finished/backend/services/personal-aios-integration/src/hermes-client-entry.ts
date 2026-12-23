import {HermesClient as Client,type CallIntent as PlatformIntent} from './hermes-client.ts';
export {type NativeRunEvent, type ModelSourceContext, type NativeApproval, type NativeApprovalResult, type OwnerConfirmation} from './hermes-client.ts';

// The voice gateway also accepts stop/guest-only detectors and unclassified turns.
export type CallIntent=Pick<PlatformIntent,'stop'|'guests'>&Partial<PlatformIntent>;
export const HermesClient=Client;
export type HermesClient=Omit<Client,'classifyCall'>&{classifyCall(...args:Parameters<Client['classifyCall']>):Promise<CallIntent>};
