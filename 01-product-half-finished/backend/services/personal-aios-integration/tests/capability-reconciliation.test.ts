import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {CapabilityGateway,type GatewayCall,type GatewayConsent} from '../src/capability/gateway.ts';
import {packageCatalog} from '../src/capability/packages.ts';
import {PosixStorage} from '../src/storage.ts';
import {digest} from '../src/contracts.ts';
import {receipt,effect,to_mcp_result} from '../../../../../capability/sdk/ts/receipt.ts';

const binding={principal_id:'owner',run_id:'run',scope:'owner',invocation:'interactive' as const};
async function fixture(t:test.TestContext,consent:GatewayConsent=async()=>({action:'allow'})){
  const root=await mkdtemp(join(tmpdir(),'reconcile-')),storage=new PosixStorage(root);
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const gateway=new CapabilityGateway(storage,consent,packageCatalog({enabled:['wechat-mac','mijia'],gateway:['wechat-mac','mijia']}));
  let sequence=0;
  const call=(name:string,args:Record<string,unknown>):GatewayCall=>({tool_name:[...gateway.tools].find(([,tool])=>tool.name===name)![0],
    args,task_id:'child',tool_call_id:`call-${++sequence}`,api_request_id:'run',session_id:'session',turn_id:'turn'});
  return {gateway,call};
}
for(const name of ['wechat_send_text','control_device','run_scene'])test(`${name} checks correlate operation, package and every affected target`,async t=>{
  const {gateway,call}=await fixture(t),wechat=name.startsWith('wechat');
  const args=wechat?{text:'fixture',recipient:'wechat:fixture'}:name==='run_scene'?{name:'fixture',steps:[]}:{device:'lamp',service:'light',property:'on',value:true};
  const original=call(name,args),id=digest([binding.principal_id,binding.run_id,original.task_id,original.tool_call_id]);
  const targets=wechat?['wechat:fixture']:name==='run_scene'?['mijia:1','mijia:2']:['mijia:1'];
  await gateway.receipt(binding,{...original,result:to_mcp_result(receipt('unknown',{
    effects:targets.map(target=>effect(wechat?'send':'physical',target,'fixture','unknown','',id)),
    next:{retry:'after_check',check_with:wechat?'wechat_read_recent':'read_device'}}))});
  const retry=()=>gateway.decide(binding,call(name,args));assert.equal((await retry()).action,'block');
  const checkName=wechat?'wechat_read_recent':'read_device';
  const check=async(target:string,ref=id,state:'succeeded'|'unknown'='succeeded')=>gateway.receipt(binding,{
    ...call(checkName,{...(wechat?{recipient:target}:{device:target}),check_for:id}),
    result:to_mcp_result(receipt(state,{effects:[effect('observe',target,'read','verified','fixture read',ref)]}))});
  await check(targets[0]!,'foreign');assert.equal((await retry()).action,'block');
  await check('unrelated');assert.equal((await retry()).action,'block');
  await check(targets[0]!,id,'unknown');assert.equal((await retry()).action,'block');
  // A successful unrelated package/tool with the same opaque id is not a check proof.
  await gateway.receipt(binding,{...call(wechat?'read_device':'wechat_read_recent',{check_for:id}),
    result:to_mcp_result(receipt('succeeded',{effects:targets.map(target=>effect('observe',target,'read','verified','fixture',id))}))});
  assert.equal((await retry()).action,'block');
  for(let i=0;i<targets.length;i++){
    await check(targets[i]!);assert.equal((await retry()).action,i===targets.length-1?'allow':'block');
  }
  // A new uncertain attempt needs its own later check, rather than inheriting the first attempt's proof.
  const again=call(name,args),nextId=digest([binding.principal_id,binding.run_id,again.task_id,again.tool_call_id]);
  await gateway.receipt(binding,{...again,result:to_mcp_result(receipt('unknown',{
    effects:targets.map(target=>effect(wechat?'send':'physical',target,'fixture','unknown','',nextId)),
    next:{retry:'after_check',check_with:checkName}}))});
  assert.equal((await retry()).action,'block');
});

test('real WeChat observations without stable chat identity cannot unlock a new send call',async t=>{
  const window=(title:string)=>({content_exposed:true,chat_titles:[title],recent_visible_messages:['fixture']});
  const cases={
    'wrong chat':{ok:true,content_exposed:true,windows:[window('other')]},
    'matching display name':{ok:true,content_exposed:true,windows:[window('fixture')]},
    'multiple chats':{ok:true,content_exposed:true,windows:[window('fixture'),window('other')]},
    'unexposed content':{ok:true,content_exposed:false,windows:[]},
    'malformed success':'not json',
  };
  for(const [name,observation] of Object.entries(cases))await t.test(name,async child=>{
    let consentCalls=0;
    const {gateway,call}=await fixture(child,async()=>{
      consentCalls++;return {action:'approve',message:'Existing send consent required',rule_key:'fixture'};
    });
    const args={text:'fixture',recipient:'wechat:id:fixture'},original=call('wechat_send_text',args);
    assert.equal((await gateway.decide(binding,original)).action,'approve');
    const id=digest([binding.principal_id,binding.run_id,original.task_id,original.tool_call_id]);
    const result=spawnSync(process.env.PAIOS_HERMES_PYTHON??'python3',['-c',`
import importlib,json,sys,tempfile
from unittest.mock import Mock
from capability.hosts.python import Host
request=json.load(sys.stdin)
transport=Mock(return_value={'returncode':0,'output':request['output']})
with tempfile.TemporaryDirectory() as folder:
    host=Host()
    importlib.import_module('capability.packages.wechat-mac.server.server').register(host,transport=transport,directory=folder)
    original=host.tools['wechat_send_text'][0](text='fixture',recipient='wechat:id:fixture',context={},idempotency_key=request['id'])
    checked=host.tools['wechat_read_recent'][0](recipient='wechat:id:fixture',context={},check_for=request['id'])
    print(json.dumps([original,checked]))
`],{cwd:fileURLToPath(new URL('../../../../../',import.meta.url)),encoding:'utf8',
      input:JSON.stringify({id,output:typeof observation==='string'?observation:JSON.stringify(observation)})});
    assert.equal(result.status,0,result.stderr);
    const [sent,checked]=JSON.parse(result.stdout);
    await gateway.receipt(binding,{...original,result:to_mcp_result(sent)});
    const retry=()=>gateway.decide(binding,call('wechat_send_text',args));
    assert.equal((await retry()).action,'block');
    const read=call('wechat_read_recent',{recipient:args.recipient,check_for:id});
    assert.equal(await gateway.checkFor(binding,read),id);
    await gateway.receipt(binding,{...read,result:to_mcp_result(checked)});
    assert.equal((await retry()).action,'block');
    assert.equal(consentCalls,1,'an unverified check must not reach another send consent');
    assert.equal(checked.status.state,'unknown');assert.deepEqual(checked.effects,[]);
  });
});
