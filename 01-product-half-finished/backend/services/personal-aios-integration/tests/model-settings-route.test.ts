import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadModelSettingsImport} from '../src/model-settings-import.ts';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {projectModelSettings} from '../src/model-settings-projection.ts';

const imported=()=>loadModelSettingsImport(new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url));
const role=(snapshot:ReturnType<typeof imported>,profile:string,id:string)=>snapshot.roles.find(value=>value.profile===profile&&value.id===id)!;

test('the import default routes 依米\'s vision to glm-5.3-flash on OpenCode Go',()=>{
  const snapshot=imported(),vision=role(snapshot,'owner','auxiliary.vision');
  assert.deepEqual([vision.provider_ref,vision.model_id,vision.ordered_fallbacks],['opencode-paios','glm-5.3-flash',[]]);
  assert.equal(snapshot.providers.find(value=>value.id===vision.provider_ref)!.base_url,'https://opencode.ai/zen/go/v1');
});

test('the deployment route CLI previews, CAS-stages one route, refuses mirrors, and undoes through the authority',()=>{
  const directory=mkdtempSync(join(tmpdir(),'model-route-')),db=join(directory,'models'),master=join(directory,'master.key');
  writeFileSync(master,Buffer.alloc(32,7),{mode:0o600});
  let authority=ModelSettingsAuthority.open(db,{environment_id:'test',master_key_file:master});
  try{
    // N15 production: vision on the SiliconFlow account that now answers HTTP 402.
    const snapshot=imported();Object.assign(role(snapshot,'owner','auxiliary.vision'),{provider_ref:'siliconflow-paios',model_id:'zai-org/GLM-5.3-Flash'});
    for(const role of snapshot.roles.filter(role=>role.profile==='executor')){role.read_only=true;role.activation_boundary='read_only';}
    authority.bootstrap(snapshot,{deepseek:'fake-deepseek-key',opencode:'fake-opencode-key',siliconflow:'fake-siliconflow-key',dashscope:'fake-dashscope-key'});authority.close();
    const command=[new URL('../../../../../deploy/cloud/model-settings-route.ts',import.meta.url).pathname,
      '--directory',db,'--master',master,'--environment','test','--principal-id','owner','--device','deployment-vision-opencode'];
    const run=(...args:string[])=>spawnSync(process.execPath,[...command,...args],{encoding:'utf8'});
    const move=['--role','owner/auxiliary.vision','--provider','opencode-paios','--model','glm-5.3-flash'];
    const preview=run(...move,'--expected-revision','1');assert.equal(preview.status,0,preview.stderr);
    assert.equal(JSON.parse(preview.stdout).applied,false);assert.equal(JSON.parse(preview.stdout).desired,1);
    assert.equal(JSON.parse(preview.stdout).after.provider_ref,'opencode-paios');
    const mirror=run('--role','executor/executor.thorough','--provider','opencode-paios','--model','glm-5.3-flash','--expected-revision','1','--apply');
    assert.notEqual(mirror.status,0);assert.match(mirror.stderr,/MODEL_SETTINGS_ROLE_UNAVAILABLE/);
    const unknown=run('--role','owner/auxiliary.vision','--provider','nowhere','--model','glm-5.3-flash','--expected-revision','1','--apply');
    assert.notEqual(unknown.status,0);assert.match(unknown.stderr,/MODEL_SETTINGS_ROUTE_INVALID/);
    const stale=run(...move,'--expected-revision','2','--apply');assert.notEqual(stale.status,0);assert.match(stale.stderr,/MODEL_SETTINGS_REVISION_CONFLICT/);
    const applied=run(...move,'--expected-revision','1','--apply');assert.equal(applied.status,0,applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout).groups.brain,{desired:2,effective:1,status:'pending',error:null});
    assert.deepEqual(JSON.parse(applied.stdout).groups.build,{desired:1,effective:1,status:'effective',error:null});
    assert.notEqual(run(...move,'--expected-revision','1','--apply').status,0);
    authority=ModelSettingsAuthority.open(db,{environment_id:'test',master_key_file:master});
    const before=authority.readRevision(1),after=authority.readRevision(2);
    assert.deepEqual(after.versions,before.versions);assert.deepEqual(after.snapshot.providers,before.snapshot.providers);
    const others=(value:typeof before)=>value.snapshot.roles.filter(item=>!(item.profile==='owner'&&item.id==='auxiliary.vision'));
    assert.deepEqual(others(after),others(before));
    const vision=(projectModelSettings(authority,'owner',2,'brain').config as {auxiliary:{vision:Record<string,unknown>}}).auxiliary.vision;
    assert.deepEqual([vision.provider,vision.model,vision.base_url,vision.fallback_chain],['opencode-paios','glm-5.3-flash','https://opencode.ai/zen/go/v1',[]]);
    authority.close();
    const undone=run('--undo','1','--expected-revision','2','--apply');assert.equal(undone.status,0,undone.stderr);
    assert.equal(JSON.parse(undone.stdout).desired,3);
    authority=ModelSettingsAuthority.open(db,{environment_id:'test',master_key_file:master});
    assert.deepEqual(authority.readRevision(3).snapshot,before.snapshot);
    for(const output of [preview,applied,undone])assert.ok(!output.stdout.includes('fake-'));
  }finally{authority.close();rmSync(directory,{recursive:true,force:true});}
});
