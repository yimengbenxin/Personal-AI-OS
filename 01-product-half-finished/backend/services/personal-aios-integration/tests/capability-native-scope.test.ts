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
  const call=(tool_name:string)=>({tool_name,args:{},session_id:'native-session',task_id:'task',
    turn_id:'turn',tool_call_id:'call',api_request_id:'request'});
  const binding=(scope:string,conversation=false,grants:string[]=[])=>({principal_id:'owner',run_id:'run',
    scope,invocation:'interactive' as const,native:{conversation,grant_toolsets:grants}});
  return {gateway,call,binding};
}

test('gateway owns restricted built-in dispatch even when a tool is outside the package catalog',async t=>{
  const {gateway,call,binding}=await fixture(t);
  for(const scope of ['guest','owner_uncertain','care'])
    for(const name of ['read_file','memory','session_search','terminal','cronjob','mcp__phone__phone_task'])
      assert.equal((await gateway.decide(binding(scope),call(name))).action,'block',`${scope}:${name}`);
  assert.equal((await gateway.decide(binding('guest'),call('web_search'))).action,'allow');
  assert.equal((await gateway.decide(binding('care'),call('paios_open_reply'))).action,'allow');
});

test('conversation scope keeps execution in admitted native children',async t=>{
  const {gateway,call,binding}=await fixture(t);
  for(const name of ['terminal','read_file','execute_code','mcp__phone__phone_task'])
    assert.equal((await gateway.decide(binding('owner',true,['terminal','file','desktop']),call(name))).action,'block');
  for(const name of ['delegate_task','clarify','session_search','paios_open_reply'])
    assert.equal((await gateway.decide(binding('owner',true),call(name))).action,'allow');
});

test('native action grants bind file, terminal and desktop entry points at the gateway',async t=>{
  const {gateway,call,binding}=await fixture(t);
  for(const [grant,names] of [['file',['read_file','write_file','patch','search_files']],
    ['terminal',['terminal','process_manage']],['desktop',['mcp__desktop__click','mcp_desktop_screenshot']]] as const)
    for(const name of names){
      assert.equal((await gateway.decide(binding('owner'),call(name))).action,'block');
      assert.equal((await gateway.decide(binding('owner',false,[grant]),call(name))).action,'allow');
    }
});

test('restricted delegation never widens child scope and build remains its explicit tool surface',async t=>{
  const {gateway,call,binding}=await fixture(t);
  assert.equal((await gateway.decide(binding('guest',true),call('delegate_task'))).action,'allow');
  assert.equal((await gateway.decide(binding('guest',false),call('delegate_task'))).action,'block');
  for(const name of ['memory','cronjob','paios_l3_query','mcp__phone__phone_task'])
    assert.equal((await gateway.decide(binding('build'),call(name))).action,'block');
  assert.equal((await gateway.decide(binding('build'),call('terminal'))).action,'allow');
});

test('native policy uses declared package aliases and preserves the original MCP wire definitions',async t=>{
  const {gateway,call,binding}=await fixture(t);
  const packages=['ts-delivery','ts-health','ts-memory'];
  for(const [identity,tool] of packageCatalog({enabled:packages,gateway:packages}))gateway.tools.set(identity,tool);
  const definitions=[...gateway.tools.values()].map(tool=>({type:'function',function:{name:tool.transport_name!,
    description:`wire definition of ${tool.name}`,parameters:{type:'object',properties:{}}}}));
  const original=JSON.stringify(definitions);
  const selected=gateway.modelTools(binding('owner',true),definitions);
  assert.deepEqual(selected.map(definition=>gateway.resolve(definition.function.name)!.tool.name),[
    'paios_open_reply','paios_terminal_question','paios_call_offer','paios_l5_read','paios_l5_locate',
    'paios_l3_query','paios_l3_inspect','paios_ambient_journal_search','paios_visual_recall']);
  assert.equal(JSON.stringify(definitions),original);
  for(const definition of selected)assert.ok(definitions.includes(definition),'selection preserves each wire object');
  const reply=definitions.find(definition=>gateway.resolve(definition.function.name)!.tool.name==='paios_open_reply')!;
  assert.equal((await gateway.decide(binding('guest',true),call(reply.function.name))).action,'allow');
  for(const name of ['paios_terminal_question','paios_call_offer']){
    const definition=definitions.find(definition=>gateway.resolve(definition.function.name)!.tool.name===name)!;
    assert.equal((await gateway.decide(binding('guest',true),call(definition.function.name))).action,'block');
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
