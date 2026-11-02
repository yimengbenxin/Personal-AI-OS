import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import dns from 'node:dns/promises';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {projectModelSettings} from '../src/model-settings-projection.ts';
import {probeModelConnection} from '../src/model-settings-probe.ts';
import {modelDestinationTransport} from '../src/model-settings-destination.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';

test('one settings commit switches brain endpoint, model and vault credential to any compatible provider',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'one-model-switch-'));
  const authority=ModelSettingsAuthority.open(directory,{environment_id:'switch-test',master_key:Buffer.alloc(32,5),activate:async()=>{}});
  t.after(()=>{authority.close();rmSync(directory,{recursive:true,force:true});});
  const actor={principal_id:'owner',device_id:'phone'};
  const providers=[
    {id:'deepseek',base_url:'https://deepseek.example/v1',model:'deepseek-fixture'},
    {id:'openai',base_url:'https://openai.example/v1',model:'gpt-fixture'},
    {id:'future-vendor',base_url:'https://unknown-provider.example/api/v9',model:'future-text-77'},
  ];
  const snapshot:ModelSnapshot={providers:providers.map(({id,base_url})=>({id,display_name:id,base_url,
    wire_protocol:'chat_completions',credential_ref:id})),roles:[{
    id:'brain',profile:'owner',provider_ref:providers[0]!.id,model_id:providers[0]!.model,
    parameters:{context_limit:262144,max_output_tokens:128},ordered_fallbacks:[],activation_boundary:'brain_idle'},
    {id:'auxiliary.compression',profile:'owner',inherit_from:'brain',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
  const keys=Object.fromEntries(providers.map(({id})=>[id,`fake-${id}-key`]));
  authority.bootstrap(snapshot,keys);
  t.mock.method(dns,'lookup',async()=>[{address:'203.0.113.34',family:4}]);
  const requests:{url:string;authorization:string;model:string}[]=[];
  t.mock.method(modelDestinationTransport,'request',async(url:string|URL,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    requests.push({url:String(url),authorization:(init.headers as Record<string,string>).Authorization!,model:body.model});
    return Response.json({model:body.model,choices:[{message:{role:'assistant',content:'OK'}}],usage:{prompt_tokens:2,completion_tokens:1}});
  });
  for(const selection of providers.slice(1)){
    const expected=authority.read().desired,before=authority.resolve(authority.environment_id,'owner','brain',authority.read().groups.brain.effective);
    const role={...snapshot.roles[0]!,provider_ref:selection.id,model_id:selection.model};
    const draft=authority.draft(actor,{expected_revision:expected,roles:[role]});
    authority.commitDraft(actor,draft.draft_id,'switch-'+selection.id);
    assert.equal(authority.resolve(authority.environment_id,'owner','brain',authority.read().groups.brain.effective).model_id,before.model_id);
    await authority.activateIdle('brain',true);
    const revision=authority.read().groups.brain.effective,route=authority.resolve(authority.environment_id,'owner','brain',revision);
    const projection=projectModelSettings(authority,'owner',revision,'brain'),model=projection.config.model as any;
    assert.equal(model.provider,selection.id);assert.equal(model.default,selection.model);assert.equal(model.base_url,selection.base_url);
    assert.deepEqual(projection.config.fallback_providers,[]);
    assert.equal(authority.resolve(authority.environment_id,'owner','auxiliary.compression',revision).model_id,selection.model);
    const key=authority.credential({environment_id:authority.environment_id,profile:'owner',revision,handle:route.credential_handle!});
    const result=await probeModelConnection({provider:route.provider!,model_id:route.model_id!,parameters:route.parameters,key});
    assert.equal(result.status,'passed');assert.equal(result.actual_model,selection.model);
    assert.deepEqual(requests.at(-1),{url:selection.base_url+'/chat/completions',authorization:'Bearer '+keys[selection.id],model:selection.model});
    assert.ok(!JSON.stringify(projection).includes('fake-'));
  }
  assert.equal(requests.length,2);
});
