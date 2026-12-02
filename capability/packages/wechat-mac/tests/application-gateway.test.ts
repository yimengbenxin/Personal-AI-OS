import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {CapabilityGateway} from '../../../../01-product-half-finished/backend/services/personal-aios-integration/src/capability/gateway.ts';
import {packageCatalog} from '../../../../01-product-half-finished/backend/services/personal-aios-integration/src/capability/packages.ts';
import {PosixStorage} from '../../../../01-product-half-finished/backend/services/personal-aios-integration/src/storage.ts';

test('explicit background open uses the existing workspace gate and enforces owner scope',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'wechat-open-gate-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const catalog=packageCatalog({enabled:['wechat-mac'],gateway:['wechat-mac']});
  let externalConsent=0;
  const gateway=new CapabilityGateway(new PosixStorage(folder),async()=>{
    externalConsent++;
    return {action:'block',message:'external sends still need consent'};
  },catalog);
  const binding={principal_id:'owner',run_id:'synthetic',scope:'owner',invocation:'interactive' as const};
  const call={tool_name:'mcp__wechat-mac__wechat_open',args:{},task_id:'task',session_id:'session',
    tool_call_id:'open',turn_id:'turn',api_request_id:'synthetic'};
  assert.equal(gateway.resolve(call.tool_name)?.tool.effect,'workspace');
  assert.deepEqual(await gateway.decide(binding,call),{action:'allow'});
  for(const scope of ['guest','care','owner_uncertain','build'])
    assert.equal((await gateway.decide({...binding,scope},call)).action,'block');
  assert.equal((await gateway.decide(binding,{...call,tool_name:'mcp__wechat-mac__wechat_send_text',
    args:{recipient:'A',text:'hi'}})).action,'block');
  assert.equal(externalConsent,1);
  const send={...call,tool_name:'mcp__wechat-mac__wechat_send_text',tool_call_id:'closed-send',
    args:{recipient:'A',text:'hi'}};
  const closed={receipt:1,status:{state:'failed',reason_code:'WECHAT_APPLICATION_NOT_OPEN'},
    effects:[],values:[],content:[],unknowns:[],next:{retry:'allowed',waiting_on:'none',check_with:'wechat_open'}};
  assert.equal((await gateway.preparationResult(binding,send,closed))?.action,'block');
  assert.deepEqual(await gateway.decide(binding,call),{action:'allow'});
  const retry={...send,tool_call_id:'new-send'};
  assert.equal(await gateway.preparationResult(binding,retry),undefined);
  assert.equal((await gateway.decide(binding,retry)).action,'block');
  assert.equal(externalConsent,2,'the retry reaches the original send consent gate again');
});

test('an uncertain background launch allows an explicit new open call without weakening send after-check',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'wechat-open-retry-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const gateway=new CapabilityGateway(new PosixStorage(folder),async()=>({action:'block',message:'consent required'}),
    packageCatalog({enabled:['wechat-mac'],gateway:['wechat-mac']}));
  const binding={principal_id:'owner',run_id:'retry',scope:'owner',invocation:'interactive' as const};
  const call={tool_name:'mcp__wechat-mac__wechat_open',args:{},task_id:'task',session_id:'session',
    tool_call_id:'lost-open',turn_id:'turn',api_request_id:'retry'};
  const root=fileURLToPath(new URL('../../../../',import.meta.url));
  const source=`import importlib,json,types
app=importlib.import_module('capability.packages.wechat-mac.server.application')
tools={}
host=types.SimpleNamespace(add=lambda name,fn,*args:tools.update({name:fn}))
app.register(host,lambda args,transport:transport(args),{'context':{'type':'object'}},
    lambda args:{'returncode':255,'output':''})
print(json.dumps(tools['wechat_open'](context={})))`;
  const result=spawnSync(process.env.PAIOS_HERMES_PYTHON??'python3',['-c',source],
    {cwd:root,encoding:'utf8',env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
  assert.equal(result.status,0,result.stderr);
  const unknown=JSON.parse(result.stdout);
  assert.equal(unknown.status.state,'unknown');
  assert.equal(unknown.next.retry,'allowed');
  assert.equal(gateway.resolve(call.tool_name)?.tool.retry,'allowed');
  await gateway.receipt(binding,{...call,result:unknown});
  assert.deepEqual(await gateway.decide(binding,{...call,tool_call_id:'explicit-new-open'}),{action:'allow'});
  const send={...call,tool_name:'mcp__wechat-mac__wechat_send_text',tool_call_id:'lost-send',
    args:{recipient:'A',text:'hi'}};
  await gateway.receipt(binding,{...send,result:{...unknown,
    effects:[{kind:'send',target:'A',action:'send',verification:'unknown',evidence:'No acknowledgement'}],
    next:{retry:'after_check',check_with:'wechat_read_recent',waiting_on:'none'}}});
  assert.equal((await gateway.decide(binding,{...send,tool_call_id:'repeat-send'})).action,'block');
});
