import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {readFileSync,promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HermesClient,NativeNotAcceptedError,deriveNativeProfileKey} from './native-source-fixture.ts';
import {ContractError} from '../src/contracts.ts';
import {provisionCentralResources,type CentralProvisionConfiguration} from '../src/main.ts';
const wire=JSON.parse(readFileSync(new URL('./fixtures/native-final-response/native-run-version-fixtures.json',import.meta.url),'utf8')).cli.running;
const body={input:'controlled D',instructions:'controlled skill',session_id:'session'};
const token='fixture-native-budget-token-abcdefghijkl';
async function fixture(t:test.TestContext,handler:(req:IncomingMessage,res:ServerResponse)=>void,budget:number,timeout=3000){
 const server=createServer((req,res)=>{assert.equal(req.headers.authorization,`Bearer ${token}`);if(req.url?.startsWith('/v1/runs'))assert.equal(req.headers['x-hermes-run-contract'],'hermes.run.v2');req.resume();handler(req,res);});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
 const address=server.address();assert.ok(address&&typeof address!=='string');
 return {url:`http://127.0.0.1:${address.port}`,client:new HermesClient(`http://127.0.0.1:${address.port}`,token,timeout,budget)};
}
function unknown(error:unknown,code:string){return error instanceof ContractError&&!(error instanceof NativeNotAcceptedError)&&error.code===code;}
for(const method of ['create','cancel'] as const)
for(const length of ['chunked','declared'] as const)
test(`${method} ${length} response counts bytes and rejects overflow before native parsing`,async t=>{
 const text=JSON.stringify({...wire,output:'x'.repeat(256)});
 const f=await fixture(t,(_req,res)=>{res.writeHead(200,{'Content-Type':'application/json',...(length==='declared'?{'Content-Length':Buffer.byteLength(text)}:{})});res.write(text.slice(0,70));res.end(text.slice(70));},64);
 await assert.rejects(method==='create'?f.client.create(body,'same-key'):f.client.cancel(wire.run_id),e=>unknown(e,'HERMES_RESPONSE_TOO_LARGE'));
});
test('exact-byte valid native response preserves legal JSON and original create/get/cancel identities',async t=>{
 const text=JSON.stringify(wire);const f=await fixture(t,(_req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(text);},Buffer.byteLength(text));
 assert.deepEqual(await f.client.create(body,'same-key'),{...wire,platform_session_id:body.session_id});assert.deepEqual(await f.client.status(wire.run_id),wire);assert.deepEqual(await f.client.cancel(wire.run_id),wire);
 await assert.rejects(f.client.status('foreign'),e=>unknown(e,'HERMES_NATIVE_RUN_BINDING_INVALID'));
});
test('status reads a long run snapshot for activity reconciliation',async t=>{
 const output='x'.repeat(2*1024*1024),text=JSON.stringify({...wire,output});
 const f=await fixture(t,(_req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(text);},64);
 assert.equal((await f.client.status(wire.run_id)).output,output);
});
for(const status of [401,429,503])
test(`error ${status} without length cannot claim native nonacceptance when over budget`,async t=>{
 const f=await fixture(t,(_req,res)=>{res.writeHead(status,{'Content-Type':'application/json'});res.write('{"error":{"code":"gateway_draining"}}');res.end(' '.repeat(128));},64);
 await assert.rejects(f.client.create(body,'same-key'),e=>unknown(e,'HERMES_RESPONSE_TOO_LARGE')&&(e as ContractError).status===status);
});
for(const invalid of ['json','utf8'] as const)
test(`successful malformed ${invalid} response remains unknown`,async t=>{
 const f=await fixture(t,(_req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(invalid==='json'?'{"run_id":':Buffer.from([0xff]));},64);
 await assert.rejects(f.client.create(body,'same-key'),e=>unknown(e,'HERMES_INVALID_RESPONSE'));
});
test('bounded HTML error preserves HTTP auth status while malformed refusal stays unknown',async t=>{
 let status=401;const f=await fixture(t,(_req,res)=>{res.writeHead(status,{'Content-Type':status===401?'text/html':'application/json'});res.end('<html>unknown</html>');},64);
 await assert.rejects(f.client.create(body,'same-key'),e=>unknown(e,'HERMES_HTTP_401'));status=503;
 await assert.rejects(f.client.create(body,'same-key'),e=>unknown(e,'HERMES_HTTP_503'));
});
test('complete bounded fixed refusal alone preserves known-notaccepted and Retry-After',async t=>{
 const f=await fixture(t,(_req,res)=>{res.writeHead(429,{'Content-Type':'application/json','Retry-After':'1'});res.end(JSON.stringify({error:{code:'rate_limit_exceeded'}}));},128);
 await assert.rejects(f.client.create(body,'same-key'),e=>e instanceof NativeNotAcceptedError&&e.nativeCode==='rate_limit_exceeded'&&e.retryAfterMs===1000);
 await assert.rejects(f.client.status(wire.run_id),e=>unknown(e,'HERMES_HTTP_429'));
});
test('one original readiness reader remains bounded for success and error response',async t=>{
 let status=200;const f=await fixture(t,(_req,res)=>{res.writeHead(status,{'Content-Type':'application/json'});res.write('{"platform":"hermes-agent",');res.end(' '.repeat(128));},64);
 await assert.rejects(f.client.ready(64),e=>unknown(e,'HERMES_READINESS_TOO_LARGE'));status=503;
 await assert.rejects(f.client.ready(64),e=>unknown(e,'HERMES_READINESS_TOO_LARGE'));
});
test('body timeout and caller cancellation keep original abort semantics, with no acceptance claim',async t=>{
 const f=await fixture(t,(_req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.write('{');},64,80);
 await assert.rejects(f.client.create(body,'same-key'),e=>!(e instanceof NativeNotAcceptedError)&&e instanceof Error&&['TimeoutError','AbortError'].includes(e.name));
 const abort=new AbortController();const work=f.client.create(body,'same-key',abort.signal);abort.abort();
 await assert.rejects(work,e=>!(e instanceof NativeNotAcceptedError)&&e instanceof Error&&e.name==='AbortError');
});
test('provisioned original max_read_bytes is the NativeRun response budget, with no new configuration',async t=>{
 const f=await fixture(t,(_req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(wire));},4096);
 const root=await fs.mkdtemp(join(tmpdir(),'native-budget-config-'));await fs.writeFile(join(root,'key'),token,{mode:0o600});await fs.writeFile(join(root,'skill'),'controlled skill');
 const config:CentralProvisionConfiguration={port:18898,storage_root:join(root,'storage'),lock_file:join(root,'lock'),hermes_base_url:f.url,hermes_key_file:join(root,'key'),internal_key_file:join(root,'key'),skill_file:join(root,'skill'),native_request_timeout_ms:3000,http_request_timeout_ms:3000,max_request_bytes:8192,max_event_bytes:8192,max_read_bytes:64,admission:{max_pending_events:4,max_pending_bytes:65536,max_event_age_ms:10000,poll_interval_ms:10,native_idempotency_retention_ms:86400000,policy_version:'budget'}};
 const provision=await provisionCentralResources(config);t.after(async()=>{await provision.release();await fs.rm(root,{recursive:true,force:true});});
 await assert.rejects(provision.native.create(body,'same-key'),e=>unknown(e,'HERMES_RESPONSE_TOO_LARGE'));
});
test('child observation and export send only the scoped grant and preserve the native page',async()=>{
 const page={state:'ok',started_at:'2026-11-23T00:00:00.000Z',messages:[{segment:'child',message:{id:1,role:'tool',content:'result',active:0}}],attachments:[],next:{segment:0,after_id:null,extension:'preserved'},extension:'preserved'};
 const calls:unknown[]=[];const fetcher:typeof fetch=async(input,init)=>{
  assert.equal(new URL(String(input)).pathname,'/p/yimi-care/v1/paios/child-export');
  assert.equal((init?.headers as Record<string,string>).Authorization,`Bearer ${deriveNativeProfileKey(token,'yimi-care')}`);
  const request=JSON.parse(String(init?.body));calls.push(request);
  return Response.json('cursor' in request?page:{state:'ok',active:false,session:'missing'});
 };
 const client=new HermesClient('http://127.0.0.1:1',token,3000,8192,'/fixture',fetcher);
 const scope={conversation_session_id:'root',profile:'yimi-care' as const,profile_home:'/fixture/profiles/yimi-care'};
 assert.deepEqual(await client.observeChild('opaque-grant',scope),{state:'ok',active:false,session:'missing'});
 assert.deepEqual(await client.exportChild('opaque-grant',null,2048,scope),page);
 assert.deepEqual(calls,[{grant:'opaque-grant'},{grant:'opaque-grant',cursor:null,budget:2048}]);
});
test('child responses reject malformed pages and observations at the contract boundary',async()=>{
 let response:unknown;
 const client=new HermesClient('http://127.0.0.1:1',token,3000,8192,undefined,async()=>Response.json(response));
 const scope={conversation_session_id:'root'};
 for(const messages of [[null],[{segment:'s',message:[]}]] as unknown[]){
  response={state:'ok',started_at:'2026-11-23T00:00:00.000Z',messages,attachments:[],next:null};
  await assert.rejects(client.exportChild('grant',null,2048,scope),e=>unknown(e,'NATIVE_EXPORT_INVALID'));
 }
 response={state:'ok',messages:[],attachments:[],next:null};
 await assert.rejects(client.exportChild('grant',null,2048,scope),e=>unknown(e,'NATIVE_EXPORT_INVALID'));
 response={state:'ok',started_at:'2026-11-23T00:00:00.000Z',messages:[],attachments:[],next:{segment:0,after_id:-1}};
 await assert.rejects(client.exportChild('grant',null,2048,scope),e=>unknown(e,'NATIVE_EXPORT_INVALID'));
 response={state:'ok',active:'false',session:'present'};
 await assert.rejects(client.observeChild('grant',scope),e=>unknown(e,'NATIVE_OBSERVATION_INVALID'));
});
test('child export rejects oversized responses and reports unavailable native transport',async()=>{
 let status=200,requests=0;
 const fetcher:typeof fetch=async()=>{requests++;return new Response(JSON.stringify({state:'ok',started_at:'2026-11-23T00:00:00.000Z',messages:[{segment:'s',message:{content:'x'.repeat(512)}}],attachments:[],next:null}),{status});};
 const client=new HermesClient('http://127.0.0.1:1',token,3000,8192,undefined,fetcher);
 const scope={conversation_session_id:'root'};
 assert.deepEqual(await client.exportChild('grant',null,1,scope),{state:'too_large'});
 assert.equal(requests,0);
 await assert.rejects(client.exportChild('grant',null,128,scope),e=>unknown(e,'HERMES_HISTORY_TOO_LARGE'));
 status=503;
 assert.deepEqual(await client.observeChild('grant',scope),{state:'native_unavailable'});
 const waiting:typeof fetch=async(_input,init)=>new Promise((_resolve,reject)=>{
  init?.signal?.addEventListener('abort',()=>reject(new DOMException('cancelled','AbortError')),{once:true});
 });
 const slow=new HermesClient('http://127.0.0.1:1',token,3000,8192,undefined,waiting),cancel=new AbortController();
 const observation=slow.observeChild('grant',scope,cancel.signal);cancel.abort();
 assert.deepEqual(await observation,{state:'native_unavailable'});
});
