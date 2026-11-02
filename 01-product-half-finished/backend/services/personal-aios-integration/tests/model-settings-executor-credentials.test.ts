import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {loadModelSettingsImport} from '../src/model-settings-import.ts';

const fixture=new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url);
const keys=['synthetic-vault-deepseek-key','synthetic-vault-opencode-key',
  'synthetic-vault-siliconflow-key','synthetic-vault-dashscope-key'] as const;

test('executor snapshot JSON carries credential handles and versions, never vault keys',()=>{
  const directory=mkdtempSync(join(tmpdir(),'executor-credential-handles-'));
  const authority=ModelSettingsAuthority.open(directory,{
    environment_id:'executor-credential-fixture',master_key:Buffer.alloc(32,7),activate:async()=>{},
  });
  try{
    const snapshot=loadModelSettingsImport(fixture);
    authority.bootstrap(snapshot,{deepseek:keys[0],opencode:keys[1],siliconflow:keys[2],dashscope:keys[3]});
    const violations:string[]=[];
    for(const tier of ['fast','thorough'] as const){
      const value=authority.executorModels(tier) as any;
      const json=JSON.stringify(value);
      const routes=Object.values(value.roles) as Record<string,unknown>[];
      if(keys.some(key=>json.includes(key)))violations.push(`${tier} snapshot contains a synthetic vault key`);
      if(routes.length!==5)violations.push(`${tier} snapshot role count is not five`);
      if(routes.some(route=>Object.hasOwn(route,'api_key')))violations.push(`${tier} snapshot contains api_key`);
      if(!routes.every(route=>typeof route.credential_handle==='string'&&Number.isSafeInteger(route.credential_version)))
        violations.push(`${tier} routes lack credential handles or versions`);
    }
    assert.deepEqual(violations,[],'executor snapshot credential contract failed');
  }finally{
    authority.close();
    rmSync(directory,{recursive:true,force:true});
  }
});
