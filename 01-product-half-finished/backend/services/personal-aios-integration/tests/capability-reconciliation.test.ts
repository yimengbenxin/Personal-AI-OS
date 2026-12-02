import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CapabilityGateway,type GatewayCall} from '../src/capability/gateway.ts';
import {packageCatalog} from '../src/capability/packages.ts';
import {PosixStorage} from '../src/storage.ts';
import {receipt,effect,to_mcp_result} from '../../../../../capability/sdk/ts/receipt.ts';

test('previous uncertain results do not prevent a new action or bypass send confirmation',async t=>{
  const root=await mkdtemp(join(tmpdir(),'gateway-decision-')),storage=new PosixStorage(root);
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const gateway=new CapabilityGateway(storage,async()=>({action:'approve',message:'confirm',rule_key:'send'}),
    packageCatalog({enabled:['wechat-mac','mijia'],gateway:['wechat-mac','mijia']}));
  const binding={principal_id:'owner',run_id:'run',scope:'owner',invocation:'interactive' as const};
  for(const [tool,args,kind,expected] of [
    ['wechat_send_text',{recipient:'wechat:fixture',text:'hello'},'send','approve'],
    ['control_device',{device:'lamp',service:'light',property:'on',value:true},'physical','allow']
  ] as const){
    const name=[...gateway.tools].find(([,policy])=>policy.name===tool)![0];
    const call:GatewayCall={tool_name:name,args,task_id:'child',tool_call_id:`${tool}-first`,api_request_id:'run',session_id:'session',turn_id:'turn'};
    await gateway.receipt(binding,{...call,result:to_mcp_result(receipt('unknown',{
      effects:[effect(kind,'fixture','action','unknown','fixture')],next:{retry:'after_check'}}))});
    assert.equal((await gateway.decide(binding,{...call,tool_call_id:`${tool}-second`})).action,expected);
  }
});
