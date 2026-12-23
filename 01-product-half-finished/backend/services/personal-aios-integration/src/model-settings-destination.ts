import dns from 'node:dns/promises';
import type {LookupAddress} from 'node:dns';
import https from 'node:https';
import {isIP,type TcpNetConnectOpts} from 'node:net';
import {Readable} from 'node:stream';
import {check} from './contracts.ts';
import {modelPrivateHosts,modelTransportScheme,validateModelEgressProxy,validateModelUrl,type ModelProvider} from './model-settings-contract.ts';
import {HttpsProxyAgent} from 'https-proxy-agent';

/** Resolve once at the destination boundary. Every connection, including catalog pages, uses this set. */
export async function validateModelDestination(provider:ModelProvider,allow_private_hosts=modelPrivateHosts):Promise<LookupAddress[]>{
  const base=validateModelUrl(provider.base_url,allow_private_hosts,modelTransportScheme(provider.wire_protocol));
  const hop=provider.egress_proxy===undefined?base:validateModelEgressProxy(provider.egress_proxy,allow_private_hosts);
  const host=hop.hostname.replace(/^\[|\]$/gu,''),family=isIP(host);
  const addresses=family?[{address:host,family}]:await dns.lookup(host,{all:true});
  check(addresses.length>0,'MODEL_SETTINGS_DESTINATION_UNRESOLVED',502);
  if(!allow_private_hosts.includes(host))for(const {address,family} of addresses)
    validateModelUrl(`https://${family===6?`[${address}]`:address}`,[]);
  return addresses;
}

/** Shared by HTTPS, Live WebSocket and the proxy's TLS connection. Never resolves again. */
export function modelDestinationLookup(addresses:readonly LookupAddress[]):NonNullable<TcpNetConnectOpts['lookup']>{
  return (_hostname,settings,callback)=>{
    const candidates=settings.family?addresses.filter(address=>address.family===settings.family):addresses;
    if(!candidates.length){callback(Object.assign(Error('MODEL_SETTINGS_DESTINATION_UNRESOLVED'),{code:'ENOTFOUND'}),[]);return;}
    if(settings.all)callback(null,[...candidates]);else callback(null,candidates[0]!.address,candidates[0]!.family);
  };
}

/** HTTPS owns TLS/Host/SNI and dual-stack connection selection; no pooled socket can escape the approved set. */
export const modelDestinationTransport={
  request(url:string|URL,options:{method?:string;headers:Record<string,string>;body?:string;signal:AbortSignal},addresses:readonly LookupAddress[],proxy?:string):Promise<Response>{
    return new Promise((resolve,reject)=>{
      const lookup=modelDestinationLookup(addresses),agent=proxy?new HttpsProxyAgent(proxy,{lookup,autoSelectFamily:true}):undefined;
      const connection:https.RequestOptions&Pick<TcpNetConnectOpts,'autoSelectFamily'>={method:options.method,headers:options.headers,signal:options.signal,
        agent:agent??false,autoSelectFamily:true,lookup};
      const request=https.request(url,connection,response=>{
          response.once('close',()=>agent?.destroy());
          const status=response.statusCode!,body=[204,205,304].includes(status)?null:Readable.toWeb(response) as ReadableStream<Uint8Array>;
          if(body===null)response.resume();resolve(new Response(body,{status}));
        });
      request.on('error',error=>{agent?.destroy();reject(error);});request.end(options.body);
    });
  }
};
