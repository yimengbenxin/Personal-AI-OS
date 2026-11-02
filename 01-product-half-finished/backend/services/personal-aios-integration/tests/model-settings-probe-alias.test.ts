import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {probeModelConnection} from '../src/model-settings-probe.ts';
import {modelDestinationTransport} from '../src/model-settings-destination.ts';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {ModelUsage} from '../src/model-usage.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';

const configured=JSON.parse(readFileSync(new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url),'utf8')) as ModelSnapshot;
const goEndpoint=configured.providers.find(provider=>provider.id==='opencode-paios')!.base_url;

const provider={id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions' as const,
  base_url:'https://api.openai.com/v1',credential_ref:'fixture-key'};
const input={provider,model_id:'gpt-4.1',parameters:{},key:'synthetic/probe+credential'};
const tokens={prompt_tokens:59,completion_tokens:24,total_tokens:83,cached_tokens:0};
function transport(t:TestContext,payload:unknown,status=200){
  t.mock.method(dns,'lookup',async()=>[{address:'203.0.113.1',family:4}]);
  t.mock.method(modelDestinationTransport,'request',async()=>Response.json(payload,{status}));
}

for(const outcome of ['alias','uncertain','rejected'] as const)
test(`real authority retains requested identity and usage for ${outcome} probe`,async t=>{
  const home=mkdtempSync(join(tmpdir(),'probe-alias-'));let usage:ModelUsage;
  const authority=ModelSettingsAuthority.open(home,{environment_id:'fixture',master_key:Buffer.alloc(32,8),probeUsage:()=>usage});
  t.after(()=>{authority.close();rmSync(home,{recursive:true,force:true});});
  usage=new ModelUsage(authority.db,{notify:async()=>{}});
  const snapshot={providers:[provider],roles:[{id:'brain',profile:'owner',provider_ref:provider.id,
    model_id:input.model_id,parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle' as const}]};
  authority.bootstrap(snapshot,{'fixture-key':input.key});
  transport(t,{model:outcome==='alias'?'gpt-4.1-2025-04-14':'unverified-provider-model',
    usage:{...tokens,prompt_tokens_details:{cached_tokens:0}},error:{code:'rate_limit_exceeded'}},outcome==='rejected'?429:200);
  const actor={principal_id:'owner',device_id:'phone'},draft=authority.draft(actor,{expected_revision:1,...snapshot});
  const result=await authority.testConnection(actor,{draft_id:draft.draft_id,profile:'owner',role:'brain'});
  assert.ok(result.status===(outcome==='rejected'?'failed':'passed'),'connection outcome is independent of identity');
  assert.equal(result.requested_model,'gpt-4.1');
  assert.equal(result.model_verification,outcome==='alias'?'documented_alias':'uncertain');
  assert.equal(result.actual_model,outcome==='alias'?'gpt-4.1-2025-04-14':null);
  assert.deepEqual(result.usage,tokens);
  const attempts=usage.recentAttempts('fixture','owner');
  assert.ok(attempts.length===1&&attempts[0]?.status===(outcome==='rejected'?'failed':'completed'),'one billed attempt');
  assert.ok(attempts[0]?.input_tokens===59&&attempts[0]?.output_tokens===24,'usage reaches authority');
  assert.ok(attempts[0]?.model_id==='gpt-4.1','attempt keeps requested billing identity');
  assert.ok(!JSON.stringify(result).includes('unverified-provider-model'),'unknown identity must not enter result');
});

for(const status of [200,429])test(`unverified ${status} response retains numeric usage without upstream identity`,async t=>{
  transport(t,{model:'arbitrary-upstream-identity',usage:{...tokens,prompt_tokens_details:{cached_tokens:0},
    unsafe:input.key,output_tokens:-1,input_tokens:1.5,cache_creation_input_tokens:Number.MAX_SAFE_INTEGER+1},error:{code:'rate_limit_exceeded'}},status);
  const result=await probeModelConnection(input);
  assert.equal(result.status,status===200?'passed':'failed');assert.equal(result.actual_model,null);
  assert.equal(result.model_verification,'uncertain');
  assert.deepEqual(result.usage,tokens);
  assert.ok(!JSON.stringify(result).includes('arbitrary-upstream-identity'),'unknown identity must not enter result');
  assert.ok(!JSON.stringify(result).includes(input.key),'credential must not enter result');
});

for(const [base_url,model_id] of [
  ['https://api.deepseek.com','deepseek-flash'],
  [goEndpoint,'deepseek-v4.1-flash'],
  [goEndpoint,'glm-5.3-flash'],
  ['https://dashscope.aliyuncs.com/compatible-mode/v1','qwen3-vl-plus'],
  ['https://api.siliconflow.cn/v1','zai-org/GLM-5.3-Flash']
] as const)test(`production provider exact identity ${model_id} remains usable`,async t=>{
  transport(t,{model:model_id,usage:tokens});
  const result=await probeModelConnection({...input,provider:{...provider,base_url},model_id:model_id!});
  assert.equal(result.status,'passed');assert.equal(result.actual_model,model_id);assert.deepEqual(result.usage,tokens);
  t.mock.method(modelDestinationTransport,'request',async()=>Response.json({model:`${model_id}-unverified`,usage:tokens}));
  const shifted=await probeModelConnection({...input,provider:{...provider,base_url},model_id:model_id!});
  assert.equal(shifted.status,'passed');assert.equal(shifted.actual_model,null);
  assert.equal(shifted.model_verification,'uncertain');assert.deepEqual(shifted.usage,tokens);
  assert.ok(!JSON.stringify(shifted).includes(`${model_id}-unverified`),'shifted identity must not enter result');
});

for(const base_url of ['https://proxy.example/v1','https://api.openai.com/other'])
  test(`documented alias is not inherited by a different destination ${base_url}`,async t=>{
    transport(t,{model:'gpt-4.1-2025-04-14',usage:tokens});
    const result=await probeModelConnection({...input,provider:{...provider,base_url}});
    assert.equal(result.status,'passed');assert.equal(result.model_verification,'uncertain');
    assert.equal(result.actual_model,null);assert.deepEqual(result.usage,tokens);
  });
