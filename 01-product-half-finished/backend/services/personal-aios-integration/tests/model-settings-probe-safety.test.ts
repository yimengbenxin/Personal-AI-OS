import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {ModelUsage} from '../src/model-usage.ts';
import {modelDestinationTransport} from '../src/model-settings-destination.ts';
import {probeModelConnection} from '../src/model-settings-probe.ts';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import https from 'node:https';
import tls from 'node:tls';
import dns from 'node:dns/promises';

for(const echo of ['key','decorated','encoded','base64','base64url','hex','unexpected-model','other-fields'] as const){
  test(`probe output rejects upstream ${echo} before settings or receipts receive it`,async t=>{
    const home=mkdtempSync(join(tmpdir(),'model-probe-safety-')),key='synthetic/probe+credential';let usage:ModelUsage;
    const authority=ModelSettingsAuthority.open(home,{environment_id:'fixture',master_key:Buffer.alloc(32,8),
      allow_private_hosts:['127.0.0.1'],probeUsage:()=>usage});
    t.after(()=>{authority.close();rmSync(home,{recursive:true,force:true});});
    usage=new ModelUsage(authority.db,{notify:async()=>{}});
    const snapshot={providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions' as const,
      base_url:'https://127.0.0.1/v1',credential_ref:'fixture-key'}],roles:[{id:'brain',profile:'owner',
      provider_ref:'fixture',model_id:'requested-model',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle' as const}]};
    authority.bootstrap(snapshot,{'fixture-key':key});
    const model=echo==='key'?key:echo==='decorated'?`model-${key}`:echo==='encoded'?encodeURIComponent(key):
      echo==='base64'?Buffer.from(key).toString('base64'):echo==='base64url'?Buffer.from(key).toString('base64url'):
      echo==='hex'?Buffer.from(key).toString('hex'):
      echo==='unexpected-model'?'unapproved-model':'requested-model';
    t.mock.method(modelDestinationTransport,'request',async()=>Response.json({model,
      usage:{prompt_tokens:key,completion_tokens:1,[key]:1,prompt_tokens_details:{cached_tokens:key}},
      error:{code:key},id:key,choices:[{message:{content:key}}]}));
    const actor={principal_id:'owner',device_id:'phone'},draft=authority.draft(actor,{expected_revision:1,...snapshot});
    const result=await authority.testConnection(actor,{draft_id:draft.draft_id,profile:'owner',role:'brain'});
    assert.deepEqual(result.usage,{completion_tokens:1});
    if(echo==='other-fields'||echo==='unexpected-model'){
      assert.equal(result.status,'passed');
      assert.equal(result.actual_model,echo==='other-fields'?'requested-model':null);
      assert.equal(result.model_verification,echo==='other-fields'?'exact':'uncertain');
    }else{
      assert.equal(result.status,'failed');assert.equal(result.actual_model,null);
      assert.equal(result.safe_error,'MODEL_SETTINGS_PROBE_FAILED');
    }
    for(const forbidden of [key,encodeURIComponent(key),Buffer.from(key).toString('base64'),
      Buffer.from(key).toString('base64url'),Buffer.from(key).toString('hex')]){
      assert.ok(!JSON.stringify(result).includes(forbidden));
      assert.ok(!JSON.stringify(usage.recentAttempts('fixture','owner')).includes(forbidden));
      assert.ok(!readFileSync(join(home,'model-settings.sqlite3')).includes(Buffer.from(forbidden)));
    }
  });
}

test('key-requiring media probes use one minimal authenticated call and report provider rejection',async t=>{
  const pem=execFileSync('bash',['-o','pipefail','-c',
    'openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout /dev/stdout -out /dev/stdout -subj /CN=provider.invalid -addext subjectAltName=DNS:provider.invalid | cat'],
    {encoding:'utf8',stdio:['ignore','pipe','ignore']});
  const privateKey=pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/)![0];
  const cert=pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/)![0];
  const trusted=tls.getCACertificates('default');tls.setDefaultCACertificates([...trusted,cert]);
  t.after(()=>tls.setDefaultCACertificates(trusted));
  t.mock.method(dns,'lookup',async()=>[{address:'127.0.0.1',family:4}] as any);
  let reject=false,expectedAuthorization='';const calls:Array<{method:string;path:string;body:any;authenticated?:boolean}>=[];
  const server=https.createServer({key:privateKey,cert},async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null;
    calls.push({method:req.method!,path:req.url!,body,authenticated:req.headers.authorization===expectedAuthorization});
    if(reject){res.writeHead(401);res.end();return;}
    if(req.url!.startsWith('/live/v1/avatars'))res.end(JSON.stringify({items:[]}));
    else if(req.url!.includes('/text-to-speech/'))res.end(Buffer.from([1,0]));
    else res.end(JSON.stringify({output:{embeddings:[{index:0,embedding:Array(1024).fill(1)}]}}));
  });
  const {WebSocketServer}=createRequire(import.meta.url)('ws'),sockets=new WebSocketServer({noServer:true});
  server.on('upgrade',(request,socket,head)=>{
    if(reject){socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');return;}
    sockets.handleUpgrade(request,socket,head,(client:any)=>client.on('message',(data:Buffer)=>{
      const event=JSON.parse(data.toString()),action=event.header.action,task_id=event.header.task_id;
      if(action==='run-task')client.send(JSON.stringify({header:{event:'task-started',task_id}}));
      if(action==='continue-task')calls.push({method:'WS',path:action,body:event.payload.input});
      if(action==='finish-task'){client.send(Buffer.from([1,0]));client.send(JSON.stringify({header:{event:'task-finished',task_id}}));}
    }));
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  t.after(async()=>{for(const client of sockets.clients)client.terminate();sockets.close();server.closeAllConnections();
    await new Promise<void>(done=>server.close(()=>done()));});
  const origin=`provider.invalid:${(server.address() as {port:number}).port}`;
  for(const protocol of ['dashscope_tts','dashscope_embedding','breeze_tts','vidu_component'] as const){
    const provider={id:'media',display_name:'Media',wire_protocol:protocol,
      base_url:`${protocol==='dashscope_tts'?'wss':'https'}://${origin}${protocol==='vidu_component'?'':'/v1'}`,
      credential_ref:'media',region:'cn-beijing'};
    const input={provider,model_id:'fixture-model',parameters:protocol==='dashscope_embedding'||protocol==='vidu_component'?{}:
      {voice:'voice',extra_body:{sample_rate:24000,...(protocol==='breeze_tts'?{transport:'hosted'}:{})}},
      key:'fixture-media-credential',allow_private_hosts:['provider.invalid']};
    expectedAuthorization=`Token ${input.key}`;
    reject=false;const before=calls.length,passed=await probeModelConnection(input);
    assert.equal(passed.status,'passed',protocol);assert.equal(calls.length,before+1,protocol);
    const call=calls.at(-1)!;
    if(protocol==='dashscope_tts'||protocol==='breeze_tts')assert.equal(call.body.text,'测');
    if(protocol==='dashscope_embedding')assert.equal(call.body.input.contents[0].text,'测试');
    if(protocol==='vidu_component'){assert.equal(call.method,'GET');assert.equal(call.path,'/live/v1/avatars?pager.pagesz=1');assert.equal(call.authenticated,true);}

    reject=true;const failed=await probeModelConnection(input);assert.equal(failed.status,'failed',protocol);assert.ok(failed.safe_error);
    if(protocol==='breeze_tts'){
      const beforeLocal=calls.length;
      const local=await probeModelConnection({...input,parameters:{voice:'voice',extra_body:{sample_rate:24000,transport:'vllm_omni'}}});
      assert.equal(local.status,'failed');assert.equal(calls.length,beforeLocal);
    }
  }
});

test('Vidu settings only probe a newly drafted key',async t=>{
  const home=mkdtempSync(join(tmpdir(),'vidu-probe-')),newKey=Buffer.alloc(24,2).toString('base64url');let calls=0,usedNewKey=false;
  let release!:()=>void,started!:()=>void;
  const waiting=new Promise<void>(resolve=>{release=resolve;}),entered=new Promise<void>(resolve=>{started=resolve;});
  const authority=ModelSettingsAuthority.open(home,{environment_id:'vidu-probe',master_key:Buffer.alloc(32,8),activate:async()=>{},probe:async input=>{
    calls++;usedNewKey=input.key===newKey;if(calls===1){started();await waiting;}
    return {status:'passed',http_status:200,safe_error:null,trace_id:input.trace_id!,requested_model:input.model_id,
      actual_model:null,model_verification:'uncertain',latency_ms:0,usage:null,max_output_tokens:0,fallback_activated:false};}});
  t.after(()=>{authority.close();rmSync(home,{recursive:true,force:true});});
  const actor={principal_id:'owner',device_id:'phone'},provider={id:'vidu',display_name:'Vidu',wire_protocol:'vidu_component' as const,
    base_url:'https://provider.invalid',credential_ref:'vidu'},role={id:'video.generate',profile:'owner',provider_ref:'vidu',
    model_id:'fixture-model',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle' as const};
  authority.bootstrap({providers:[provider],roles:[role]},{vidu:Buffer.alloc(24,1).toString('base64url')});
  const ordinary=authority.draft(actor,{expected_revision:1,roles:[role]});
  await assert.rejects(authority.testConnection(actor,{draft_id:ordinary.draft_id,profile:'owner',role:'video.generate'}),
    /MODEL_SETTINGS_PROBE_PROTOCOL_UNSUPPORTED/);
  assert.equal(calls,0);
  const changed=authority.keyDraft(actor,{expected_revision:1,credential_ref:'vidu',key:newKey,
    probe:{provider_ref:'vidu',model_id:'fixture-model',parameters:{}}});
  const delayed=authority.testConnection(actor,{draft_id:changed.draft_id});await entered;
  assert.equal((await authority.testConnection(actor,{draft_id:changed.draft_id})).status,'passed');assert.equal(calls,2);assert.equal(usedNewKey,true);
  authority.commitDraft(actor,changed.draft_id,'vidu-key');await authority.activateIdle('brain',true);
  release();await assert.rejects(delayed,/MODEL_SETTINGS_KEY_REENTRY_REQUIRED/);
});
