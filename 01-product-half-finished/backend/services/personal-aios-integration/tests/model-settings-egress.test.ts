import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import {createServer} from 'node:https';
import {createServer as createHttpServer} from 'node:http';
import {connect} from 'node:net';
import type {Duplex} from 'node:stream';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import type {IncomingMessage} from 'node:http';
import {validateModelSnapshot,type ModelProvider} from '../src/model-settings-contract.ts';
import {validateModelDestination} from '../src/model-settings-destination.ts';
import {ModelSettingsAuthority} from '../src/model-settings.ts';

type FixtureSocket={send(data:string):void;terminate():void;on(event:'message',listener:(data:unknown)=>void):void};
const {WebSocketServer}=createRequire(import.meta.url)('ws') as {WebSocketServer:new(options:object)=>{
  clients:Set<FixtureSocket>;on(event:'connection',listener:(socket:FixtureSocket,request:IncomingMessage)=>void):void}};

test('snapshot, destination and stored projection enforce the proxy URL contract',async t=>{
  const root=await mkdtemp(join(tmpdir(),'model-egress-settings-')),projection_dir=join(root,'projections'),revision='revisions-v5/1';
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(projection_dir,revision),{recursive:true});
  const addresses=[{address:'127.0.0.1',family:4}],allow_private_hosts=['paios-egress',addresses[0]!.address];
  t.mock.method(dns,'lookup',async()=>addresses);
  const invalid='MODEL_SETTINGS_URL_INVALID',privateUrl='MODEL_SETTINGS_URL_PRIVATE';
  const cases=[
    ['http://paios-egress:18080/'],
    ['http://public.example/',invalid],
    ['https://10.0.0.9/',privateUrl],
    ['http://fixture@paios-egress:18080/',invalid],
    ['http://paios-egress:18080/path','MODEL_SETTINGS_EGRESS_PROXY_INVALID'],
    ['https://unlisted.example/',undefined,privateUrl],
  ] as const;
  for(const [index,[egress_proxy,urlError,destinationError=urlError]] of cases.entries()){
    const provider:ModelProvider={id:'fixture',display_name:'Fixture',wire_protocol:'openai_live',
      base_url:'https://api.openai.com/v1',credential_ref:'fixture',egress_proxy};
    const snapshot={providers:[provider],roles:[]};
    if(urlError)assert.throws(()=>validateModelSnapshot(snapshot,allow_private_hosts),{code:urlError},egress_proxy);
    else validateModelSnapshot(snapshot,allow_private_hosts);
    if(destinationError)await assert.rejects(validateModelDestination(provider,allow_private_hosts),{code:destinationError},egress_proxy);
    else assert.deepEqual(await validateModelDestination(provider,allow_private_hosts),addresses);
    await writeFile(join(projection_dir,revision,`${index}.json`),JSON.stringify({credentials:[],config:{egress_proxy}}));
  }
  const authority=ModelSettingsAuthority.open(root,{environment_id:'fixture',master_key:Buffer.alloc(32,1),
    activate:async()=>{},projection_dir,allow_private_hosts});
  try{
    const objects=authority.read().integrity?.objects;
    for(const [index,[url,code]] of cases.entries())assert.equal(objects?.find(row=>row.object_id===`${revision}/${index}.json#1`)?.code,code,url);
  }finally{authority.close();}
});

for(const mode of ['live-direct','live-proxy','http-proxy','catalog-proxy','live-agent-proxy','live-sidecar-proxy'] as const)test(`${mode} binds the approved dial hop without resolving again`,{timeout:60000},async t=>{
  const sidecar=mode==='live-sidecar-proxy';
  const root=await mkdtemp(join(tmpdir(),'model-egress-')),key=join(root,'key.pem'),cert=join(root,'cert.pem');
  t.after(()=>rm(root,{recursive:true,force:true}));
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-keyout',key,'-out',cert,
    '-subj','/CN=api.openai.com','-addext','subjectAltName=DNS:api.openai.com,DNS:relay.invalid',
    '-addext','basicConstraints=critical,CA:TRUE'],{stdio:'ignore'});
  const credentials={key:await readFile(key),cert:await readFile(cert)},sockets=new Set<Duplex>();
  const requests:{host:string|undefined;sni:string;authorization:string|undefined}[]=[],events:string[]=[],tunnels:string[]=[];
  const upstream=createServer(credentials,(req,res)=>{
    requests.push({host:req.headers.host,sni:(req.socket as import('node:tls').TLSSocket).servername as string,authorization:req.headers.authorization});
    res.setHeader('content-type','application/json');res.end(JSON.stringify({model:'fixture-model',data:[{id:'fixture-model'}]}));
  });
  const live=new WebSocketServer({server:upstream,path:'/v1/live/sessions'});
  live.on('connection',(socket,req)=>{
    requests.push({host:req.headers.host,sni:(req.socket as import('node:tls').TLSSocket).servername as string,authorization:req.headers.authorization});
    socket.on('message',raw=>{
      const event=JSON.parse(String(raw));events.push(event.type);
      if(event.type==='session.start')socket.send(JSON.stringify({type:'session.started',event_id:'fixture-started',client_event_id:event.event_id,
        session:{id:'fixture-live',model:'gpt-live-1'}}));
    });
  });
  await new Promise<void>(done=>upstream.listen(0,'127.0.0.1',done));
  const upstreamPort=(upstream.address() as {port:number}).port;
  const proxy=createServer(credentials);let proxySni:string|false|null='';
  proxy.on('secureConnection',socket=>{proxySni=socket.servername;});
  const tunnel=(req:IncomingMessage,client:Duplex,head:Buffer)=>{
    assert.equal(req.url,'api.openai.com:443');assert.equal(req.headers.authorization,undefined);
    tunnels.push(req.url!);sockets.add(client);
    const remote=connect(upstreamPort,'127.0.0.1',()=>{
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)remote.write(head);
      client.pipe(remote);remote.pipe(client);
    });
    sockets.add(remote);client.on('error',()=>remote.destroy());remote.on('error',()=>client.destroy());
  };
  proxy.on('connect',tunnel);
  const environmentProxy=createHttpServer();environmentProxy.on('connect',tunnel);
  await new Promise<void>(done=>environmentProxy.listen(0,'127.0.0.1',done));
  const environmentPort=(environmentProxy.address() as {port:number}).port;
  await new Promise<void>(done=>proxy.listen(0,'127.0.0.1',done));
  const proxyPort=(proxy.address() as {port:number}).port;
  t.after(async()=>{
    for(const socket of live.clients)socket.terminate();for(const socket of sockets)socket.destroy();
    upstream.closeAllConnections();proxy.closeAllConnections();environmentProxy.closeAllConnections();
    await Promise.all([new Promise<void>(done=>upstream.close(()=>done())),new Promise<void>(done=>proxy.close(()=>done())),
      new Promise<void>(done=>environmentProxy.close(()=>done()))]);
  });
  const program=`
    import dns from 'node:dns';import promises from 'node:dns/promises';
    import {syncBuiltinESMExports} from 'node:module';
    import {probeModelConnection} from ${JSON.stringify(new URL('../src/model-settings-probe.ts',import.meta.url).href)};
    import {fetchModelCatalog} from ${JSON.stringify(new URL('../src/model-settings-catalog.ts',import.meta.url).href)};
    import {HttpsProxyAgent} from 'https-proxy-agent';
    import {createGptLiveSession} from ${JSON.stringify(new URL('../src/voice/gpt-live-session.mjs',import.meta.url).href)};
    const names=[];let unbound=0;
    promises.lookup=async host=>{names.push(host);return [{address:'127.0.0.1',family:4}]};
    dns.lookup=(...args)=>{unbound++;args.at(-1)(Error('UNAPPROVED_RELOOKUP'))};syncBuiltinESMExports();
    const mode=process.argv[1],proxied=mode!=='live-direct',sidecar=${sidecar};
    const provider={id:'fixture',display_name:'fixture',credential_ref:'fixture',catalog_capability:'models',
      wire_protocol:mode.endsWith('proxy')&&!mode.startsWith('live')?'chat_completions':'openai_live',
      base_url:proxied?'https://api.openai.com/v1':'https://api.openai.com:'+process.argv[2]+'/v1',
      ...(sidecar?{egress_proxy:'http://paios-egress:'+process.argv[4]}:
        proxied&&mode!=='live-agent-proxy'?{egress_proxy:'https://relay.invalid:'+process.argv[3]}:{})};
    const input={provider,model_id:mode==='http-proxy'?'fixture-model':'gpt-live-1',
      parameters:mode==='http-proxy'?{}:{voice:'cedar'},key:'fixture-key',allow_private_hosts:['api.openai.com','relay.invalid']};
    let result;
    if(sidecar||mode==='live-agent-proxy'){
      const session=createGptLiveSession({baseURL:provider.base_url,model:'gpt-live-1',voice:'cedar',apiKey:'fixture-key',timeoutMs:2000,
        ...(sidecar?{destination:provider,egress_proxy:provider.egress_proxy}:{agent:new HttpsProxyAgent('http://127.0.0.1:'+process.argv[4])})});
      try{await session.connect();result={status:'passed'};}finally{session.close();}
    }else result=mode==='catalog-proxy'?await fetchModelCatalog(input):await probeModelConnection(input);
    process.stdout.write(JSON.stringify({result,names,unbound}));
  `;
  const child=spawn(process.execPath,['--input-type=module','-e',program,mode,String(upstreamPort),String(proxyPort),String(environmentPort)],
    {env:{...process.env,NODE_EXTRA_CA_CERTS:cert,...(sidecar?{PAIOS_MODEL_PRIVATE_HOSTS:'paios-egress'}:{})},stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',chunk=>{stdout+=chunk;});child.stderr.on('data',chunk=>{stderr+=chunk;});
  const exit=await new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  assert.equal(exit,0,stderr);const output=JSON.parse(stdout);
  assert.equal(output.result.status,mode==='catalog-proxy'?'available':'passed');assert.equal(output.unbound,0,'no second DNS lookup in the actual connection');
  assert.deepEqual(output.names,mode==='live-agent-proxy'?[]:[mode==='live-direct'?'api.openai.com':sidecar?'paios-egress':'relay.invalid']);
  assert.equal(requests.length,1);assert.equal(requests[0]!.authorization,'Bearer fixture-key');
  assert.equal(requests[0]!.sni,'api.openai.com');
  assert.equal(requests[0]!.host,mode==='live-direct'?`api.openai.com:${upstreamPort}`:'api.openai.com');
  assert.deepEqual(tunnels,mode==='live-direct'?[]:['api.openai.com:443']);
  if(!sidecar&&mode!=='live-direct'&&mode!=='live-agent-proxy')assert.equal(proxySni,'relay.invalid');
  if(mode.startsWith('live'))assert.deepEqual(events,['session.start','session.input_audio.append','session.close']);
});
