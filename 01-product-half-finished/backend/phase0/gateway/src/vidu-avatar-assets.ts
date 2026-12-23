/* AI_NATIVE_SPEC
 * role: core
 * responsibility: Create and query Vidu avatar assets.
 * invariants: Responses are size limited and must include an asset ID.
 * forbidden: Do not treat pending creation as readiness.
 * entry_usage: Call createViduAvatarAssets(input), then create(imageUri, name) and get(id).
 */
import {readFileSync} from 'node:fs';

export interface ViduAvatarAsset {id:string;state:'pending'|'ready'|'failed'}
export class ViduAvatarRequestRejected extends Error {}
export interface ViduAvatarAssets {
  create(imageUri:string,name:string):Promise<ViduAvatarAsset>;
  get(id:string):Promise<ViduAvatarAsset>;
}
/** HTTP field conversion only. Submission recovery and retry belong to the profile owner. */
export function createViduAvatarAssets(input:{base_url?:string;api_key_file?:string;apiKey?:()=>string;endpoint?:()=>string;fetch?:typeof fetch}):ViduAvatarAssets&{list():Promise<void>} {
  const origin=input.base_url===undefined?undefined:new URL(input.base_url);
  if(origin&&(origin.protocol!=='https:'||origin.origin!==input.base_url)||!origin&&!input.endpoint)throw new Error('AVATAR_VIDU_ORIGIN_INVALID');
  const staticKey=input.api_key_file===undefined?undefined:readFileSync(input.api_key_file,'utf8').trim();
  if(!input.apiKey&&!staticKey)throw new Error('AVATAR_VIDU_KEY_EMPTY');
  const request=async(path:string,body?:unknown):Promise<Response>=>{
    const endpoint=input.endpoint?new URL(input.endpoint()):origin!,key=input.apiKey?input.apiKey():staticKey!;
    const response=await(input.fetch??fetch)(endpoint.origin+'/live/v1/avatars'+path,{
      method:body===undefined?'GET':'POST',headers:{Authorization:'Token '+key,'Content-Type':'application/json'},
      ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(30_000),redirect:'error',
    });
    if(!response.ok){
      await response.body?.cancel();
      const message='AVATAR_VIDU_HTTP_'+response.status;
      if(response.status>=400&&response.status<500&&response.status!==408)throw new ViduAvatarRequestRejected(message);
      throw new Error(message);
    }
    return response;
  };
  const asset=async(path:string,body?:unknown):Promise<ViduAvatarAsset>=>{
    const response=await request(path,body);
    const raw=await response.json() as {id?:unknown;status?:unknown};
    if(typeof raw.id!=='string'||!raw.id)throw new Error('AVATAR_VIDU_RESPONSE_INVALID');
    const state=raw.status==='success'||raw.status===11?'ready':raw.status==='failed'||raw.status===12?'failed':
      raw.status==='created'||raw.status===1||raw.status==='processing'||raw.status===6?'pending':null;
    if(!state)throw new Error('AVATAR_VIDU_STATUS_INVALID');
    return{id:raw.id,state};
  };
  return{create:(image_uri,name)=>asset('',{image_uri,name}),get:async id=>{const value=await asset('/'+encodeURIComponent(id));if(value.id!==id)throw new Error('AVATAR_VIDU_ID_MISMATCH');return value;},
    list:async()=>{
      const response=await request('?pager.pagesz=1'),reader=response.body?.getReader();
      if(!reader)throw new Error('AVATAR_VIDU_RESPONSE_INVALID');
      const chunks:Uint8Array[]=[];let size=0;
      try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.length;
        if(size>262144)throw new Error('AVATAR_VIDU_RESPONSE_INVALID');chunks.push(part.value);}}
      finally{await reader.cancel();}
      const raw=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {items?:unknown};
      if(!Array.isArray(raw.items))throw new Error('AVATAR_VIDU_RESPONSE_INVALID');
    }};
}
