import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CapabilityGateway,type GatewayBinding} from '../src/capability/gateway.ts';
import {PosixStorage} from '../src/storage.ts';
import {packageCatalog} from '../src/capability/packages.ts';

async function fixture(t:test.TestContext){
  const path=await mkdtemp(join(tmpdir(),'native-scope-')),storage=new PosixStorage(path);
  t.after(async()=>{await storage.close();await rm(path,{recursive:true,force:true});});
  const gateway=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
  const binding=(scope:string,conversation=false,grants:string[]=[])=>({principal_id:'owner',run_id:'run',
    scope,invocation:'interactive' as const,native:{conversation,grant_toolsets:grants}});
  return {gateway,binding};
}

test('model tool exposure respects the admitted role, conversation and action grants',async t=>{
  const {gateway,binding}=await fixture(t);
  const visible=(scope:GatewayBinding,names:string[])=>gateway.modelTools(scope,names.map(name=>({name}))).map(tool=>tool.name);
  for(const scope of ['guest','owner_uncertain','care'])
    assert.deepEqual(visible(binding(scope),['read_file','memory','session_search','terminal','cronjob','mcp__phone__phone_task']),[]);
  assert.deepEqual(visible(binding('guest'),['web_search']),['web_search']);
  assert.deepEqual(visible(binding('care'),['paios_open_reply']),['paios_open_reply']);
  assert.deepEqual(visible(binding('owner',true,['terminal','file','desktop']),['terminal','read_file','execute_code','mcp__phone__phone_task']),[]);
  assert.deepEqual(visible(binding('owner',true),['delegate_task','clarify','session_search','paios_open_reply']),
    ['delegate_task','clarify','session_search','paios_open_reply']);
  for(const [grant,names] of [['file',['read_file','write_file','patch','search_files']],
    ['terminal',['terminal','process_manage']],['desktop',['mcp__desktop__click','mcp_desktop_screenshot']]] as const){
    assert.deepEqual(visible(binding('owner'),[...names]),[]);
    assert.deepEqual(visible(binding('owner',false,[grant]),[...names]),[...names]);
  }
  assert.deepEqual(visible(binding('guest',true),['delegate_task']),['delegate_task']);
  assert.deepEqual(visible(binding('guest'),['delegate_task']),[]);
  assert.deepEqual(visible(binding('build'),['memory','cronjob','paios_l3_query','mcp__phone__phone_task']),[]);
  assert.deepEqual(visible(binding('build'),['terminal']),['terminal']);
});

test('native policy uses declared package aliases and preserves the original MCP wire definitions',async t=>{
  const {gateway,binding}=await fixture(t);
  const packages=['ts-delivery','ts-health','ts-memory','ts-erasure'];
  for(const [identity,tool] of packageCatalog({enabled:packages,gateway:packages}))gateway.tools.set(identity,tool);
  const definitions=[...gateway.tools.values()].map(tool=>({type:'function',function:{name:tool.transport_name!,
    description:`wire definition of ${tool.name}`,parameters:{type:'object',properties:{}}}}));
  const original=JSON.stringify(definitions);
  const selected=gateway.modelTools(binding('owner',true),definitions);
  assert.deepEqual(selected.map(definition=>gateway.resolve(definition.function.name)!.tool.name),[
    'paios_open_reply','paios_terminal_question','paios_call_offer','paios_l5_read','paios_l5_locate',
    'paios_l3_query','paios_l3_inspect','paios_l3_commit','paios_ambient_journal_search','paios_visual_recall','paios_l3_forget']);
  assert.equal(JSON.stringify(definitions),original);
  for(const definition of selected)assert.ok(definitions.includes(definition),'selection preserves each wire object');
  const reply=definitions.find(definition=>gateway.resolve(definition.function.name)!.tool.name==='paios_open_reply')!;
  for(const name of ['paios_l3_query','paios_l3_inspect','paios_l5_locate','paios_l5_read']){
    const definition=definitions.find(item=>gateway.resolve(item.function.name)!.tool.name===name)!;
    const call={tool_name:definition.function.name,args:{},task_id:'child',session_id:'session',
      tool_call_id:'call',turn_id:'turn',api_request_id:null};
    assert.equal((await gateway.decide(binding('owner',true),call)).action,'allow');
    assert.equal((await gateway.decide(binding('guest',true),call)).action,'block');
  }
  assert.deepEqual(gateway.modelTools(binding('guest',true),definitions),[reply]);
});

test('a package name cannot impersonate a conversation tool without a declared alias',async t=>{
  const {gateway,binding}=await fixture(t);
  gateway.tools.set('mcp__custom__delegate_task',{package:'custom',server:'custom',name:'delegate_task',
    transport_name:'mcp__custom__delegate_task',scopes:['owner'],effect:'observe',retry:'forbidden'});
  const definition={type:'function',function:{name:'mcp__custom__delegate_task',parameters:{type:'object'}}};
  assert.deepEqual(gateway.modelTools(binding('owner',true),[definition]),[]);
});
