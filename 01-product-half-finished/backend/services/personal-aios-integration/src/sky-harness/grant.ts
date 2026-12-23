import {ContractError,check} from '../contracts.ts';
import {SKY_HARNESS_GRANT_DEFAULT_TTL_S,SKY_HARNESS_GRANT_MAX_TTL_S,SKY_HARNESS_GRANT_MIN_TTL_S,
  type SkyRealtimeGrantPort} from '../sky-harness-contract.ts';

export function createDashScopeEphemeralGrantPort({resolveRoute,fetcher=fetch}:{
  resolveRoute:()=>{endpoint:string;apiKey:string;model:string;voice:string;dialect?:string|undefined};
  fetcher?:typeof fetch;
}):SkyRealtimeGrantPort {
  return {async mint(ttlSeconds=SKY_HARNESS_GRANT_DEFAULT_TTL_S,signal){
    const failure='SKY_HARNESS_GRANT_FAILED';
    try{
      const {endpoint,apiKey,model,voice,dialect}=resolveRoute(), realtime=new URL(endpoint);
      check(realtime.protocol==='wss:'&&!realtime.username&&!realtime.password&&apiKey.trim()&&dialect,failure);
      realtime.search='';realtime.searchParams.set('model',model);
      const ttl=Math.max(SKY_HARNESS_GRANT_MIN_TTL_S,Math.min(SKY_HARNESS_GRANT_MAX_TTL_S,Math.trunc(ttlSeconds)));
      const timeout=AbortSignal.timeout(10000);
      const response=await fetcher(`https://${realtime.host}/api/v1/tokens?expire_in_seconds=${ttl}`,{
        method:'POST',redirect:'error',headers:{Authorization:`Bearer ${apiKey}`},signal:signal?AbortSignal.any([signal,timeout]):timeout});
      check(response.ok,failure);
      const {token,expires_at}=await response.json() as {token:string;expires_at:number};
      check(typeof token==='string'&&token.trim()&&token.trim()!==apiKey.trim()&&Number.isFinite(expires_at)&&expires_at*1000>Date.now(),failure);
      return {provider:'dashscope',model,voice,dialect,realtime_url:realtime.href,ephemeral_token:token,expires_at:new Date(expires_at*1000).toISOString()};
    }catch{throw new ContractError(failure,502);}
  }};
}
