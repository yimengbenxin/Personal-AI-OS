import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import {syncBuiltinESMExports} from 'node:module';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {probeModelConnection} from '../src/model-settings-probe.ts';
import {fetchModelCatalog} from '../src/model-settings-catalog.ts';
import {modelDestinationTransport} from '../src/model-settings-destination.ts';
import {validateModelSnapshot} from '../src/model-settings-contract.ts';

const provider={id:'fixture',display_name:'Fixture',wire_protocol:'anthropic_messages' as const,
  base_url:'https://provider.invalid/v1',credential_ref:'fixture',catalog_capability:'models' as const};
test('connection probes send the provider configured session header',async t=>{
  t.mock.method(dns,'lookup',async()=>[{address:'203.0.113.4',family:4}] as any);
  t.mock.method(modelDestinationTransport,'request',async(_url:string|URL,options:Parameters<typeof modelDestinationTransport.request>[1])=>{
    assert.equal(options.headers['x-provider-session'],'probe-run');
    return Response.json({model:'fixture-model'});
  });
  const result=await probeModelConnection({provider:{...provider,wire_protocol:'chat_completions',session_affinity:'x-provider-session'},
    key:'fixture-key',model_id:'fixture-model',parameters:{},trace_id:'probe-run'});
  assert.equal(result.status,'passed');
});

test('chat probes send the selected thinking and effort with a bounded route output limit',async t=>{
  t.mock.method(dns,'lookup',async()=>[{address:'203.0.113.4',family:4}] as any);
  const sent:unknown[]=[];
  t.mock.method(modelDestinationTransport,'request',async(_url:string|URL,options:Parameters<typeof modelDestinationTransport.request>[1])=>{
    sent.push(JSON.parse(options.body!));return Response.json({model:'fixture-model'});
  });
  for(const [configured,expected] of [[8192,1024],[256,256],[8,16]] as const){
    const parameters={max_output_tokens:configured,thinking:{enabled:true,budget:8},reasoning_effort:'high',temperature:0.4,extra_body:{top_p:0.8}};
    const result=await probeModelConnection({provider:{...provider,wire_protocol:'chat_completions'},key:'fixture-key',model_id:'fixture-model',parameters});
    assert.equal(result.status,'passed');assert.equal(result.max_output_tokens,expected);
    assert.deepEqual(sent.shift(),{model:'fixture-model',messages:[{role:'user',content:'Reply OK.'}],stream:false,
      top_p:0.8,max_tokens:expected,temperature:0.4,thinking:{type:'enabled',budget_tokens:8},reasoning_effort:'high'});
  }
});

test('chat probes report reasoning usage even when thinking was disabled',async t=>{
  t.mock.method(dns,'lookup',async()=>[{address:'203.0.113.4',family:4}] as any);
  let sent:{max_tokens:number;thinking:unknown};
  t.mock.method(modelDestinationTransport,'request',async(_url:string|URL,options:Parameters<typeof modelDestinationTransport.request>[1])=>{
    sent=JSON.parse(options.body!);
    return Response.json({model:'fixture-model',usage:{prompt_tokens:12,completion_tokens:Math.min(115,sent.max_tokens),
      prompt_tokens_details:{cached_tokens:4},completion_tokens_details:{reasoning_tokens:Math.min(110,sent.max_tokens)}}});
  });
  const result=await probeModelConnection({provider:{...provider,wire_protocol:'chat_completions'},key:'fixture-key',model_id:'fixture-model',parameters:{thinking:{enabled:false}}});
  assert.equal(result.status,'passed');assert.deepEqual(sent!.thinking,{type:'disabled'});
  assert.deepEqual(result.usage,{prompt_tokens:12,completion_tokens:115,cached_tokens:4,reasoning_tokens:110});
});

test('chat probes reject extra fields that could override the route or cost limit',async t=>{
  t.mock.method(dns,'lookup',async()=>[{address:'203.0.113.4',family:4}] as any);
  let calls=0;t.mock.method(modelDestinationTransport,'request',async()=>{calls++;return Response.json({});});
  await assert.rejects(probeModelConnection({provider:{...provider,wire_protocol:'chat_completions'},key:'fixture-key',model_id:'fixture-model',
    parameters:{extra_body:{model:'other-model',max_completion_tokens:1000000}}}),/MODEL_SETTINGS_EXTRA_BODY_INVALID/);
  assert.equal(calls,0);
});

for(const operation of ['probe','catalog'] as const)test(`${operation} connects only to the approved DNS set, including later catalog pages`,async t=>{
  const approved=[{address:'203.0.113.4',family:4},{address:'2001:db8::4',family:6}];
  let resolutions=0,pinned=0,unbound=0;
  t.mock.method(dns,'lookup',async()=>{resolutions++;return resolutions===1?approved:[{address:'127.0.0.1',family:4}];});
  syncBuiltinESMExports();t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  const payload=(page:number)=>operation==='probe'?{model:'fixture-model',usage:{input_tokens:1}}:
    {data:[{id:`fixture-${page}`}],has_more:page===1,last_id:`fixture-${page}`};
  // An unbound fetch models the second resolver answer; no external request is made.
  t.mock.method(globalThis,'fetch',async()=>{unbound++;return Response.json(payload(unbound));});
  t.mock.method(https,'request',(url:URL,options:https.RequestOptions,receive:(body:Readable)=>void)=>{
    assert.equal(new URL(url).hostname,'provider.invalid');assert.equal(options.agent,false);
    assert.equal(options.rejectUnauthorized,undefined,'keep normal TLS verification');
    const lookup=options.lookup!;
    lookup('provider.invalid',{all:true},(error,addresses)=>{assert.equal(error,null);assert.deepEqual(addresses,approved);});
    lookup('provider.invalid',{family:6},(error,address,family)=>{
      assert.equal(error,null);assert.equal(address,approved[1]!.address);assert.equal(family,6);
    });
    const request=new EventEmitter() as EventEmitter&{end:()=>void};
    request.end=()=>{pinned++;queueMicrotask(()=>receive(Object.assign(Readable.from([Buffer.from(JSON.stringify(payload(pinned)))]),{statusCode:200})));};
    return request;
  });
  const result=operation==='probe'?await probeModelConnection({provider,key:'fixture-key',model_id:'fixture-model',parameters:{}}):
    await fetchModelCatalog({provider,key:'fixture-key'});
  assert.equal(result.status,operation==='probe'?'passed':'available');
  assert.equal(unbound,0,'request must not resolve the provider again after precheck');
  assert.equal(resolutions,1);assert.equal(pinned,operation==='probe'?1:2);
});

test('private DNS answers are refused before any connection unless the hostname is explicitly allowed',async t=>{
  const {validateModelDestination}=await import('../src/model-settings-destination.ts');
  t.mock.method(dns,'lookup',async()=>[{address:'203.0.113.4',family:4},{address:'127.0.0.1',family:4}]);
  await assert.rejects(validateModelDestination(provider),/MODEL_SETTINGS_URL_PRIVATE/);
  assert.equal((await validateModelDestination(provider,['provider.invalid'])).length,2);
  assert.deepEqual(await validateModelDestination({...provider,base_url:'https://[::1]/v1'},['::1']),[{address:'::1',family:6}]);
});

test('real TLS requests retain provider Host, SNI and certificate verification and never follow a redirect',{timeout:60000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'model-destination-')),key=join(root,'key.pem'),cert=join(root,'cert.pem');
  t.after(()=>rm(root,{recursive:true,force:true}));
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-keyout',key,'-out',cert,
    '-subj','/CN=provider.invalid','-addext','subjectAltName=DNS:provider.invalid'],{stdio:'ignore'});
  const seen:{host:string|undefined;sni:string;body:unknown}[]=[];let responseStatus=200;
  const ca=await readFile(cert),server=https.createServer({key:await readFile(key),cert:ca},async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
    seen.push({host:req.headers.host,sni:(req.socket as import('node:tls').TLSSocket).servername as string,
      body:JSON.parse(Buffer.concat(chunks).toString()||'{}')});
    if(responseStatus===302){res.writeHead(302,{location:'https://unapproved.invalid/'});res.end('{}');}
    else if(responseStatus===204){res.writeHead(204);res.end();}
    else {res.setHeader('content-type','application/json');res.end(JSON.stringify({model:'fixture-model',usage:{input_tokens:1}}));}
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  t.after(()=>new Promise<void>(done=>{server.closeAllConnections();server.close(()=>done());}));
  t.mock.method(dns,'lookup',async()=>[{address:'127.0.0.1',family:4}]);
  const request=https.request;
  t.mock.method(https,'request',(url:URL,options:https.RequestOptions,receive:Parameters<typeof request>[2])=>request(url,{...options,ca},receive));
  const port=(server.address() as {port:number}).port,input={provider:{...provider,base_url:`https://provider.invalid:${port}/v1`},
    key:'fixture-key',model_id:'fixture-model',parameters:{},allow_private_hosts:['provider.invalid','wrong.invalid']};
  assert.equal((await probeModelConnection(input)).status,'passed');
  assert.equal(seen[0]!.host,`provider.invalid:${port}`);assert.equal(seen[0]!.sni,'provider.invalid');
  assert.equal((seen[0]!.body as {model:string}).model,input.model_id);
  assert.equal((await probeModelConnection({...input,provider:{...input.provider,base_url:`https://wrong.invalid:${port}/v1`}})).status,'failed');
  assert.equal(seen.length,1,'a mismatched certificate never reaches HTTP');
  responseStatus=302;assert.equal((await probeModelConnection(input)).status,'failed');assert.equal(seen.length,2);
  responseStatus=204;const empty=await probeModelConnection(input);
  assert.equal(empty.status,'failed');assert.equal(empty.http_status,204);assert.equal(empty.safe_error,'MODEL_SETTINGS_PROBE_FAILED');
});


test('HTTPS CONNECT carries catalog and probe with verified TLS and never falls back after proxy refusal',{timeout:60000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'model-proxy-')),key=join(root,'key.pem'),cert=join(root,'cert.pem');
  t.after(()=>rm(root,{recursive:true,force:true}));
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-keyout',key,'-out',cert,
    '-subj','/CN=provider.invalid','-addext','subjectAltName=DNS:provider.invalid,DNS:proxy.invalid'],{stdio:'ignore'});
  const ca=await readFile(cert),trust=tls.getCACertificates('default');
  tls.setDefaultCACertificates([...trust,ca.toString()]);t.after(()=>tls.setDefaultCACertificates(trust));
  const identities:{host:string|undefined;sni:string}[]=[],targets:string[]=[],proxySni:string[]=[];
  const server=https.createServer({key:await readFile(key),cert:ca},async(req,res)=>{
    for await(const _ of req){};
    identities.push({host:req.headers.host,sni:(req.socket as tls.TLSSocket).servername as string});
    res.setHeader('content-type','application/json');res.end(JSON.stringify(req.url?.split('?')[0]?.endsWith('/models')?
      {data:[{id:'fixture-model'}]}:{model:'fixture-model',usage:{input_tokens:1}}));
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  const upstreamPort=(server.address() as {port:number}).port;let refuse=false;
  const proxy=https.createServer({key:await readFile(key),cert:ca}),sockets=new Set<import('node:stream').Duplex>();
  proxy.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  proxy.on('connect',(request,client,head)=>{
    targets.push(request.url!);proxySni.push((request.socket as tls.TLSSocket).servername as string);
    assert.equal(request.headers.authorization,undefined,'provider key is never sent in CONNECT headers');
    if(refuse){client.end('HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n');return;}
    const upstream=net.connect(upstreamPort,'127.0.0.1',()=>{
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);
      client.pipe(upstream);upstream.pipe(client);
    });
    sockets.add(upstream);upstream.on('close',()=>sockets.delete(upstream));
    upstream.on('error',()=>client.destroy());client.on('error',()=>upstream.destroy());
  });
  await new Promise<void>(done=>proxy.listen(0,'127.0.0.1',done));
  t.after(async()=>{for(const socket of sockets)socket.destroy();server.closeAllConnections();proxy.closeAllConnections();
    await Promise.all([new Promise<void>(done=>server.close(()=>done())),new Promise<void>(done=>proxy.close(()=>done()))]);});
  const resolved:string[]=[];
  t.mock.method(dns,'lookup',async(host:string)=>{resolved.push(host);return [{address:'127.0.0.1',family:4}];});
  const input={provider:{...provider,base_url:`https://provider.invalid:${upstreamPort}/v1`,
      egress_proxy:`https://proxy.invalid:${(proxy.address() as {port:number}).port}`},
    key:'fixture-key',model_id:'fixture-model',parameters:{},allow_private_hosts:['provider.invalid','proxy.invalid']};
  assert.equal((await probeModelConnection(input)).status,'passed');
  assert.equal((await fetchModelCatalog(input)).status,'available');
  assert.deepEqual(targets,[`provider.invalid:${upstreamPort}`,`provider.invalid:${upstreamPort}`]);
  assert.deepEqual(proxySni,['proxy.invalid','proxy.invalid']);
  assert.deepEqual(identities,[{host:`provider.invalid:${upstreamPort}`,sni:'provider.invalid'},
    {host:`provider.invalid:${upstreamPort}`,sni:'provider.invalid'}]);
  assert.deepEqual(resolved,['proxy.invalid','proxy.invalid'],
    'only the dialed proxy resolves locally; CONNECT retains the upstream hostname');
  refuse=true;assert.equal((await probeModelConnection(input)).status,'failed');
  assert.equal((await fetchModelCatalog(input)).status,'failed');
  assert.equal(identities.length,2,'proxy refusal never opens a direct upstream connection');assert.equal(targets.length,4);
});

test('invalid or private proxies fail the shared boundary before any upstream connection',async t=>{
  t.mock.method(dns,'lookup',async()=>[{address:'203.0.113.4',family:4}]);
  let connections=0;t.mock.method(https,'request',()=>{connections++;throw Error('must not connect');});
  const credentialedProxy=new URL('https://proxy.invalid');credentialedProxy.username='fixture';credentialedProxy.password='unused';
  for(const egress_proxy of ['http://proxy.invalid',credentialedProxy.href,
    'https://proxy.invalid/?query=1','https://proxy.invalid/#fragment','https://127.0.0.1']){
    const input={provider:{...provider,egress_proxy},key:'fixture',model_id:'fixture',parameters:{}};
    assert.throws(()=>validateModelSnapshot({providers:[{...input.provider,wire_protocol:'openai_live'}],roles:[]}),/MODEL_SETTINGS_(URL|EGRESS_PROXY)/);
    assert.equal((await fetchModelCatalog(input)).status,'failed');
    await assert.rejects(probeModelConnection(input),/MODEL_SETTINGS_(URL|EGRESS_PROXY)/);
  }
  const pathProxy={provider:{...provider,egress_proxy:'https://proxy.invalid/path'},key:'fixture',model_id:'fixture',parameters:{}};
  // Proxy origins are validated by the settings authority before transport receives a provider.
  assert.throws(()=>validateModelSnapshot({providers:[{...pathProxy.provider,wire_protocol:'openai_live'}],roles:[]}),/MODEL_SETTINGS_EGRESS_PROXY_INVALID/);
  assert.equal(connections,0);
});
