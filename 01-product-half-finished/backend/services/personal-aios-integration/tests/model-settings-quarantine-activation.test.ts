import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';

/** Quarantine: the offending value is neutralized; nothing is stopped and the owner can recover. */
const actor={principal_id:'owner',device_id:'phone'};
const seed:ModelSnapshot={providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions',
  base_url:'https://models.example/v1',credential_ref:null}],roles:[{id:'brain',profile:'owner',provider_ref:'fixture',
  model_id:'fixture-model',parameters:{max_output_tokens:8192,context_limit:262144},ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
const smuggled=['synthetic','stored','value'].join('-');
function tamper(authority:ModelSettingsAuthority,revision:number){
  const value=authority.readRevision(revision);value.snapshot.roles[0]!.parameters.extra_body={provider_options:{azure_api_key:smuggled}};
  authority.db.prepare('UPDATE model_revisions SET body=? WHERE revision=?').run(JSON.stringify(value),revision);
}
function setup(t:import('node:test').TestContext,hooks:{activate:(revision:number)=>void;onEffective:(revision:number)=>void}){
  const home=mkdtempSync(join(tmpdir(),'model-quarantine-activation-'));
  const options={environment_id:'fixture',master_key:Buffer.alloc(32,5),
    activate:async(_group:string,revision:number)=>hooks.activate(revision),onEffective:(_group:string,revision:number)=>hooks.onEffective(revision)};
  let authority=ModelSettingsAuthority.open(home,options);
  t.after(()=>{authority.close();rmSync(home,{recursive:true,force:true});});
  authority.bootstrap(seed);
  const draft=authority.draft(actor,{expected_revision:1,roles:[{...seed.roles[0]!,model_id:'next-model'}]});
  authority.commitDraft(actor,draft.draft_id,'next');
  return {home,options,authority,reopen(){authority.close();authority=ModelSettingsAuthority.open(home,options);return authority;}};
}

// N16-DELTA-D-RR6-P1-02: quarantine neutralizes the value and never stops anything; the owner can always go on.
test('a quarantined desired revision activates degraded: the native call and publication never see the smuggled value',async t=>{
  const activated:number[]=[],published:number[]=[];
  const fixture=setup(t,{activate:revision=>activated.push(revision),onEffective:revision=>published.push(revision)});
  tamper(fixture.authority,2);const authority=fixture.reopen();
  const state=await authority.activateIdle('brain',true);
  assert.equal(state.status,'effective');assert.equal(state.effective,2);assert.deepEqual([activated,published],[[2],[2]]);
  assert.ok(!JSON.stringify(authority.readRevision(2)).includes(smuggled));
  assert.deepEqual(authority.read().integrity!.objects.map((item:any)=>[item.kind,item.object_id,item.code]),[['revision','2','MODEL_SETTINGS_EXTRA_BODY_INVALID']]);
  assert.equal(authority.read().integrity!.blocked,true,'only the upgrade switch reads this flag');
});

test('the owner can commit a healthy revision on top of a quarantined one, or undo to a healthy one',async t=>{
  const calls:number[]=[];
  const fixture=setup(t,{activate:revision=>calls.push(revision),onEffective:()=>{}});
  await fixture.authority.activateIdle('brain',true);
  tamper(fixture.authority,2);const authority=fixture.reopen();
  const draft=authority.draft(actor,{expected_revision:2,roles:[{...seed.roles[0]!,model_id:'healthy-model'}]});
  authority.commitDraft(actor,draft.draft_id,'healthy');
  assert.equal((await authority.activateIdle('brain',true)).effective,3);
  const undo=authority.draft(actor,{action:'undo',expected_revision:3,revision:1});
  authority.commitDraft(actor,undo.draft_id,'undo-to-one');
  assert.equal((await authority.activateIdle('brain',true)).effective,4);
  assert.equal(authority.readRevision(4).snapshot.roles[0]!.model_id,'fixture-model');
  assert.equal(authority.read().integrity!.blocked,false,'the running revisions are healthy again');
});

/** Item 1: the operator projection CLI binds the projection directory and applies the switch rule. */
function projectCli(t:import('node:test').TestContext,tamperRevision:number){
  const home=mkdtempSync(join(tmpdir(),'model-quarantine-cli-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
  const master=join(home,'master.key');writeFileSync(master,Buffer.alloc(32,5),{mode:0o600});
  const options={environment_id:'fixture',master_key_file:master,activate:async()=>{}};
  const authority=ModelSettingsAuthority.open(join(home,'db'),options);
  // Both groups move to revision 2, so revision 1 is history for every group.
  const build={...seed.roles[0]!,id:'build.workshop',profile:'workshop',activation_boundary:'build_idle' as const};
  authority.bootstrap({...seed,roles:[...seed.roles,build]});
  const draft=authority.draft(actor,{expected_revision:1,roles:[{...seed.roles[0]!,model_id:'next-model'},{...build,model_id:'next-build'}]});
  authority.commitDraft(actor,draft.draft_id,'next');
  return authority.activateIdle('brain',true).then(async()=>{await authority.activateIdle('build',true);
    tamper(authority,tamperRevision);authority.close();
    const cli=new URL('../../../../../deploy/cloud/model-settings-project.ts',import.meta.url).pathname;
    return spawnSync(process.execPath,[cli,'--directory',join(home,'db'),'--master',master,'--environment','fixture',
      '--output',join(home,'projections'),'--profile','owner','--revision','current','--group','brain'],{encoding:'utf8'});});
}
test('projection CLI: a quarantined historical revision is reported and does not block',async t=>{
  const result=await projectCli(t,1);
  assert.equal(result.status,0,result.stderr);
  const output=JSON.parse(result.stdout);
  assert.deepEqual(output.integrity.map((item:any)=>[item.kind,item.object_id,item.code]),[['revision','1','MODEL_SETTINGS_EXTRA_BODY_INVALID']]);
  assert.ok(!(result.stdout+result.stderr).includes(smuggled));
});
test('projection CLI: a quarantined current revision is reported and never stops a start',async t=>{
  const result=await projectCli(t,2);
  assert.equal(result.status,0,result.stderr);
  const output=JSON.parse(result.stdout);
  assert.deepEqual(output.integrity.map((item:any)=>[item.kind,item.object_id,item.revision]),[['revision','2',2]]);
  assert.ok(!(result.stdout+result.stderr).includes(smuggled));
});
