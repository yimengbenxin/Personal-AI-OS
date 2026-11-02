import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';

const seed:ModelSnapshot={providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions',
  base_url:'https://models.example/v1',credential_ref:'fixture-key'}],roles:[{id:'brain',profile:'owner',
  provider_ref:'fixture',model_id:'fixture-model',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle'}]};

test('settings reject nested credentials before persisting a draft or revision',t=>{
  const home=mkdtempSync(join(tmpdir(),'model-extra-safety-'));
  const authority=ModelSettingsAuthority.open(home,{environment_id:'fixture',master_key:Buffer.alloc(32,6)});
  t.after(()=>{authority.close();rmSync(home,{recursive:true,force:true});});
  authority.bootstrap(seed,{'fixture-key':'synthetic-vault-value'});
  for(const field of ['api_key','apiKey','API-KEY','authorization','headers','access_token','client_secret','password','credential']){
    const role=structuredClone(seed.roles[0]!);
    role.parameters.extra_body={provider_options:[{nested:{[field]:'synthetic-parameter-value'}}]};
    assert.throws(()=>authority.draft({principal_id:'owner',device_id:'phone'},{expected_revision:1,roles:[role]}),
      /MODEL_SETTINGS_EXTRA_BODY_INVALID/,field);
  }
  assert.equal(authority.read().desired,1);
  assert.equal(authority.db.prepare('SELECT COUNT(*) n FROM model_drafts').get()!.n,0);
});

test('known provider parameters retain typed JSON Schema declarations',()=>{
  const home=mkdtempSync(join(tmpdir(),'model-extra-safe-'));
  const authority=ModelSettingsAuthority.open(home,{environment_id:'fixture',master_key:Buffer.alloc(32,6)});
  try{
    const snapshot=structuredClone(seed);
    snapshot.roles[0]!.parameters.extra_body={response_format:{type:'json_schema',json_schema:{name:'output',schema:{type:'object',
      properties:{key:{type:'string'},enabled:{type:'boolean'}},required:['key','enabled'],additionalProperties:false}}},thinking_budget:1024};
    authority.bootstrap(snapshot,{'fixture-key':'synthetic-vault-value'});
    assert.deepEqual(authority.resolve('fixture','owner','brain',1).parameters.extra_body,snapshot.roles[0]!.parameters.extra_body);
  }finally{authority.close();rmSync(home,{recursive:true,force:true});}
});
