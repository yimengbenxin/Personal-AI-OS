import type {ModelProvider} from './model-settings-contract.ts';

/** Verified response IDs, not a model catalogue or a routing fallback.
 * Request gpt-4.1, response gpt-4.1-2025-04-14:
 * https://developers.openai.com/api/docs/guides/predicted-outputs
 * Other providers have no documented response alias in this authority. */
const aliases=[{base_url:'https://api.openai.com/v1',protocol:'chat_completions',
  requested:'gpt-4.1',actual:'gpt-4.1-2025-04-14'}] as const;

/** Return only caller-owned IDs or documented constants. Never reflect an unknown provider string. */
export function verifyModelIdentity(provider:ModelProvider,requested:string,reported:unknown,key:string){
  const forms=key?[key,encodeURIComponent(key),encodeURI(key),Buffer.from(key).toString('base64'),
    Buffer.from(key).toString('base64url'),Buffer.from(key).toString('hex')]:[];
  const echo=(value:unknown)=>typeof value==='string'&&forms.some(form=>value.includes(form));
  const requested_model=echo(requested)?null:requested;
  if(echo(reported)||requested_model===null)return {requested_model,actual_model:null,
    model_verification:'uncertain' as const,credential_echo:true};
  if(reported===requested)return {requested_model,actual_model:requested,
    model_verification:'exact' as const,credential_echo:false};
  const alias=aliases.find(alias=>provider.base_url.replace(/\/$/u,'')===alias.base_url&&
    provider.wire_protocol===alias.protocol&&requested===alias.requested&&reported===alias.actual);
  return {requested_model,actual_model:alias?.actual??null,
    model_verification:alias?'documented_alias' as const:'uncertain' as const,credential_echo:false};
}
