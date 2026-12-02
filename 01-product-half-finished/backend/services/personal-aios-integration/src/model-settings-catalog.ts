import {check} from './contracts.ts';
import type {ConfiguredModel,ModelProvider} from './model-settings-contract.ts';
import {validateModelDestination,modelDestinationTransport} from './model-settings-destination.ts';

interface CatalogInput {provider:ModelProvider;key:string;allow_private_hosts?:readonly string[];now?:()=>number}
/** Provider metadata only. Errors and upstream headers never enter the formal projection. */
export async function fetchModelCatalog(input:CatalogInput){
  const {provider,key}=input,fetched_at=new Date((input.now??Date.now)()).toISOString();
  const models:Array<{id:string;display_name?:string;source:'provider_models_api'|'configured'}&Partial<ConfiguredModel>>=[];
  const result=(hasList:boolean,safe_error:string|null=null)=>{
    const union=new Map(models.map(model=>[model.id,model]));
    const configured=new Set<string>();
    for(const model of provider.models??[])if(!configured.has(model.id)){
      configured.add(model.id);union.set(model.id,{...model,source:'configured'});
    }
    const combined=[...union.values()];
    return {status:combined.length||hasList?'available' as const:safe_error?'failed' as const:'unavailable' as const,
      source:hasList?'provider_models_api' as const:'configured' as const,fetched_at,models:combined,
      message:!combined.length&&!hasList&&!safe_error?'服务商未提供模型列表，可填写模型 ID':null,safe_error};
  };
  const unavailable=()=>result(false);
  if(provider.catalog_capability==='unavailable'||['local_onnx','dashscope_embedding','vidu_component','breeze_tts'].includes(provider.wire_protocol))return unavailable();
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),10_000);
  try{
    const addresses=await validateModelDestination(provider,input.allow_private_hosts);
    const anthropic=provider.wire_protocol==='anthropic_messages';
    const headers:Record<string,string>=anthropic?{'x-api-key':key,'anthropic-version':'2023-06-01'}:{Authorization:`Bearer ${key}`};
    let cursor:string|undefined,totalBytes=0;
    do{
      const url=new URL(provider.base_url.replace(/\/$/u,'')+'/models');
      if(anthropic){url.searchParams.set('limit','100');if(cursor)url.searchParams.set('after_id',cursor);}
      const response=await modelDestinationTransport.request(url,{headers,signal:controller.signal},addresses,provider.egress_proxy);
      if([404,405,501].includes(response.status)){await response.body?.cancel();return unavailable();}
      if(!response.ok){await response.body?.cancel();throw Error('MODEL_SETTINGS_CATALOG_REJECTED');}
      const reader=response.body!.getReader(),chunks:Uint8Array[]=[];
      try{for(;;){const part=await reader.read();if(part.done)break;totalBytes+=part.value.length;
        check(totalBytes<=2_097_152,'MODEL_SETTINGS_CATALOG_RESPONSE_LIMIT',502);chunks.push(part.value);}}
      finally{await reader.cancel();}
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {data:unknown;has_more?:boolean;last_id?:unknown};
      check(Array.isArray(body.data),'MODEL_SETTINGS_CATALOG_RESPONSE_INVALID',502);
      for(const row of body.data){
        check(row&&typeof row==='object'&&typeof row.id==='string'&&row.id.length>0&&row.id.length<=200&&!/[\x00-\x1f\x7f]/u.test(row.id)&&(!key||!row.id.includes(key)),'MODEL_SETTINGS_CATALOG_RESPONSE_INVALID',502);
        const name=row.display_name;
        models.push({id:row.id,source:'provider_models_api',...(typeof name==='string'&&name.length<=200&&!/[\x00-\x1f\x7f]/u.test(name)&&(!key||!name.includes(key))?{display_name:name}:{})});
      }
      if(anthropic&&body.has_more){
        check(typeof body.last_id==='string'&&body.last_id.length>0&&body.last_id!==cursor,'MODEL_SETTINGS_CATALOG_RESPONSE_INVALID',502);cursor=body.last_id;
      }else cursor=undefined;
    }while(cursor);
    return result(true);
  }catch{
    models.length=0;
    return result(false,controller.signal.aborted?'MODEL_SETTINGS_CATALOG_TIMEOUT':'MODEL_SETTINGS_CATALOG_FAILED');
  }finally{clearTimeout(timeout);}
}
