import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {CapabilityGateway,type GatewayCall} from '../src/capability/gateway.ts';
import {packageCatalog} from '../src/capability/packages.ts';
import {PosixStorage} from '../src/storage.ts';
import {receipt,to_mcp_result} from '../../../../../capability/sdk/ts/receipt.ts';
const binding={principal_id:'owner',run_id:'fixture',scope:'owner',invocation:'interactive' as const};
async function fixture(t:test.TestContext){
  const folder=await mkdtemp(join(tmpdir(),'read-retry-'));t.after(()=>rm(folder,{recursive:true,force:true}));
  const gateway=new CapabilityGateway(new PosixStorage(folder),async()=>({action:'allow'}),
    packageCatalog({enabled:['ts-personal','owner-mac'],gateway:['ts-personal','owner-mac']}));
  let index=0;
  const call=(tool_name:string,args:Record<string,unknown>):GatewayCall=>({tool_name,args,task_id:'child',
    tool_call_id:`call-${index++}`,session_id:'session',api_request_id:'fixture',turn_id:'turn'});
  return {gateway,call};
}
test('observe after_check re-read is the check, for fixed and resolved argument effects',async t=>{
  const {gateway,call}=await fixture(t);
  for(const [name,args]of [['mcp__owner_mac__read',{path:'/fixture/a'}],
    ['mcp__platform_ts__paios_visual_capture_policy',{_operation:'read'}]] as const){
    for(const state of ['unknown','partial'] as const){
      const input=call(name,args);
      await gateway.receipt(binding,{...input,result:to_mcp_result(receipt(state,{next:{retry:'after_check',check_with:name.split('__').at(-1)}}))});
      assert.equal((await gateway.decide(binding,call(name,args))).action,'allow');
    }
  }
});
