import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,readdirSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {verifyModelSettingsRollback,writeModelSettingsProjection} from '../src/model-settings-projection.ts';
import {canonical} from '../src/contracts.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';
import {loadN15Authority} from './model-settings-prod-fixture.ts';

const actor={principal_id:'owner',device_id:'phone'};
const repositoryRoot=resolve(fileURLToPath(new URL('../../../../../',import.meta.url)));
const n15Available=spawnSync('git',['cat-file','-e','07846c835^{commit}'],{cwd:repositoryRoot,stdio:'ignore'}).status===0;
const n15Prerequisite={skip:n15Available?false:'requires actual N15 Git artifact 07846c835, absent from history-free exports'};
const projectionPath='01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-projection.ts';
const contractPath='01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-contract.ts';
const jsonContractPath='capability/contracts/json.ts';

function sourceAtN15(path:string):string {
  return execFileSync('git',['show',`07846c835:${path}`],{cwd:repositoryRoot,encoding:'utf8'});
}

function projectionTree(directory:string):Array<[string,string]> {
  const files:Array<[string,string]>=[];
  const visit=(current:string,relative='')=>{
    for(const entry of readdirSync(current,{withFileTypes:true})){
      const child=join(current,entry.name),name=join(relative,entry.name);
      if(entry.isDirectory())visit(child,name);
      else files.push([name,readFileSync(child,'utf8')]);
    }
  };
  visit(directory);return files.sort(([left],[right])=>left.localeCompare(right));
}

async function loadN15Projection(root:string) {
  const source=join(root,'n15','src');mkdirSync(source,{recursive:true});
  writeFileSync(join(source,'model-settings-projection.ts'),sourceAtN15(projectionPath));
  writeFileSync(join(source,'model-settings-contract.ts'),sourceAtN15(contractPath));
  writeFileSync(join(source,'json.ts'),sourceAtN15(jsonContractPath));
  // The real N15 projection imports only these three contract helpers at runtime.
  writeFileSync(join(source,'contracts.ts'),"export {canonical,check,sha256} from './json.ts';\n");
  return import(pathToFileURL(join(source,'model-settings-projection.ts')).href) as Promise<{
    writeModelSettingsProjection:typeof writeModelSettingsProjection;
  }>;
}

test('N15 can read and project the shared owner database after N16 saves extra_body',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-rollback-'));
  const ownerDirectory=join(root,'owner'),projections=join(root,'projections');mkdirSync(projections);
  const options={environment_id:'rollback-fixture',master_key:Buffer.alloc(32,19),activate:async()=>{}};
  let authority=ModelSettingsAuthority.open(ownerDirectory,options);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  const n15=await loadN15Projection(root);
  const seed:ModelSnapshot={providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions',
    base_url:'https://provider.invalid/v1',credential_ref:null}],roles:[
    {id:'brain',profile:'owner',provider_ref:'fixture',model_id:'fixture-brain',
      parameters:{context_limit:4096,max_output_tokens:64},ordered_fallbacks:[],activation_boundary:'brain_idle'},
    {id:'auxiliary.compression',profile:'owner',provider_ref:'fixture',model_id:'fixture-compression',
      parameters:{max_output_tokens:32},ordered_fallbacks:[],activation_boundary:'brain_idle'}]};

  authority.bootstrap(seed);
  writeModelSettingsProjection(authority,projections,'owner',1,'brain');
  n15.writeModelSettingsProjection(authority,projections,'owner',1,'brain');
  const previousOwnerProjection=readFileSync(join(projections,'revisions','1','owner.json'),'utf8');

  const extraBody={thinking_budget:384,top_k:7};
  const changedBrain={...seed.roles[0]!,parameters:{...seed.roles[0]!.parameters,extra_body:extraBody}};
  const draft=authority.draft(actor,{expected_revision:1,roles:[changedBrain]});
  authority.commitDraft(actor,draft.draft_id,'save-extra-body');
  const effective=await authority.activateIdle('brain',true);
  assert.equal(effective.effective,2);
  assert.equal(authority.read().groups.brain.effective,2);
  const ownerRevisionBefore=String(authority.db.prepare('SELECT body FROM model_revisions WHERE revision=2').get()!.body);

  const n16Projection=writeModelSettingsProjection(authority,projections,'owner',2,'brain');
  assert.deepEqual((n16Projection.config as any).model.request_overrides.extra_body,extraBody);
  assert.doesNotThrow(()=>n15.writeModelSettingsProjection(authority,projections,'owner',2,'brain'),
    'N15 must project the effective revision into its legacy projection path');
  assert.equal(readFileSync(join(projections,'revisions','1','owner.json'),'utf8'),previousOwnerProjection);
  assert.equal(String(authority.db.prepare('SELECT body FROM model_revisions WHERE revision=2').get()!.body),ownerRevisionBefore);
  assert.deepEqual(authority.readRevision(2).snapshot.roles.find(role=>role.id==='brain')?.parameters.extra_body,extraBody);

  const projectionSnapshot=projectionTree(projections);
  // The real N15 authority reads the same database: N16-DELTA-D-RR6-P0-01's check reads what N15 will read.
  const archive=join(root,'n15-authority');mkdirSync(archive);
  const release={...n15,ModelSettingsAuthority:(await loadN15Authority(archive)).ModelSettingsAuthority};
  const database={directory:ownerDirectory,environment_id:options.environment_id,master_key:options.master_key};
  const preflight=verifyModelSettingsRollback(authority,projections,release,database);
  assert.deepEqual(preflight,{reader_projection_version:1,desired:2,revisions:[1,2],n15_roles:2});
  assert.deepEqual(projectionTree(projections),projectionSnapshot,'target-reader preflight must not change formal projections');
  assert.equal(String(authority.db.prepare('SELECT body FROM model_revisions WHERE revision=2').get()!.body),ownerRevisionBefore);

  const conflictingLegacy=join(projections,'revisions','2','workshop.json');
  mkdirSync(join(projections,'revisions','2'),{recursive:true});
  writeFileSync(conflictingLegacy,'{"revision":2,"unexpected":"fixture-conflict"}\n');
  const conflictSnapshot=projectionTree(projections);
  assert.throws(()=>verifyModelSettingsRollback(authority,projections,release,database),/MODEL_SETTINGS_PROJECTION_IMMUTABLE/);
  assert.deepEqual(projectionTree(projections),conflictSnapshot,'conflicting rollback preflight must leave all formal revisions unchanged');
  assert.equal(String(authority.db.prepare('SELECT body FROM model_revisions WHERE revision=2').get()!.body),ownerRevisionBefore);
  assert.equal(authority.read().groups.brain.effective,2);
  assert.deepEqual(authority.readRevision(2).snapshot.roles.find(role=>role.id==='brain')?.parameters.extra_body,extraBody);

  authority.close();authority=ModelSettingsAuthority.open(ownerDirectory,options);
  assert.equal(authority.read().desired,2);
  assert.equal(authority.read().groups.brain.effective,2);
  assert.equal(String(authority.db.prepare('SELECT body FROM model_revisions WHERE revision=2').get()!.body),ownerRevisionBefore);
  const recovered=writeModelSettingsProjection(authority,projections,'owner',2,'brain');
  assert.deepEqual((recovered.config as any).model.request_overrides.extra_body,extraBody);
});

test('max survives reopening while N15 can edit both routes after rollback',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'reasoning-rollback-')),directory=join(root,'owner'),archive=join(root,'n15');
  mkdirSync(archive);
  const options={environment_id:'rollback-fixture',master_key:Buffer.alloc(32,19),activate:async()=>{}};
  let authority=ModelSettingsAuthority.open(directory,options);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  const snapshot:ModelSnapshot={providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions',
    base_url:'https://provider.invalid/v1',credential_ref:null}],roles:[{
    id:'brain',profile:'owner',provider_ref:'fixture',model_id:'deepseek-flash',
    parameters:{context_limit:4096,max_output_tokens:64,reasoning_effort:'max'},
    ordered_fallbacks:[{provider_ref:'fixture',model_id:'deepseek-v4.1-flash',parameters:{reasoning_effort:'max',max_output_tokens:64}}],
    activation_boundary:'brain_idle'}]};
  authority.bootstrap(snapshot);authority.close();
  authority=ModelSettingsAuthority.open(directory,options);
  assert.equal(authority.resolve(options.environment_id,'owner','brain',1).parameters.reasoning_effort,'max');
  assert.equal(authority.resolve(options.environment_id,'owner','brain',1).ordered_fallbacks[0]!.parameters.reasoning_effort,'max');
  authority.close();
  const old=(await loadN15Authority(archive)).ModelSettingsAuthority.open(directory,options);
  try{
    const role=old.readRevision(1).snapshot.roles[0];
    role.parameters.reasoning_effort='low';role.ordered_fallbacks[0].parameters.reasoning_effort='low';
    delete role.ordered_fallbacks[0].parameters.max_output_tokens;
    const draft=old.draft(actor,{expected_revision:1,roles:[role]});old.commitDraft(actor,draft.draft_id,'rollback-edit');
  }finally{old.close();}
  authority=ModelSettingsAuthority.open(directory,options);
  const restored=authority.resolve(options.environment_id,'owner','brain',2);
  assert.equal(restored.parameters.reasoning_effort,'low');
  assert.equal(restored.ordered_fallbacks[0]!.parameters.reasoning_effort,'low');
  assert.equal(restored.ordered_fallbacks[0]!.parameters.max_output_tokens,undefined);
});

test('staging preserves N16 revision namespace so N15 can write the same target revision',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-staging-rollback-'));
  const ownerDirectory=join(root,'owner'),projections=join(root,'projections'),home=join(root,'home');mkdirSync(projections);
  const options={environment_id:'staging-rollback-fixture',master_key:Buffer.alloc(32,23),activate:async()=>{}};
  const authority=ModelSettingsAuthority.open(ownerDirectory,options);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  const n15=await loadN15Projection(root);
  const seed:ModelSnapshot={providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions',
    base_url:'https://provider.invalid/v1',credential_ref:null}],roles:[
    {id:'brain',profile:'owner',provider_ref:'fixture',model_id:'fixture-brain',
      parameters:{context_limit:4096,max_output_tokens:64,extra_body:{thinking_budget:384}},
      ordered_fallbacks:[],activation_boundary:'brain_idle'},
    {id:'build.workshop',profile:'workshop',provider_ref:'fixture',model_id:'fixture-workshop',
      parameters:{context_limit:4096,max_output_tokens:64},ordered_fallbacks:[],activation_boundary:'build_idle'}]};
  authority.bootstrap(seed);
  const brain=writeModelSettingsProjection(authority,projections,'owner',1,'brain');
  const build=writeModelSettingsProjection(authority,projections,'workshop',1,'build');
  assert.ok(brain.selection_fields.length>0,'fixture must be an actual N16 projection');
  const sourceModule=join(repositoryRoot,'deploy/cloud/staging_model_settings.py');
  const python=process.env.PAIOS_HERMES_PYTHON??process.env.PAIOS_EXECUTOR_PYTHON??'python3';
  const stage=`import importlib.util,json,sys\nspec=importlib.util.spec_from_file_location('staging_model_settings',sys.argv[1])\nmodule=importlib.util.module_from_spec(spec)\nspec.loader.exec_module(module)\nmodule.os.chown=lambda *args: None\nmodule.install_projections(json.load(sys.stdin),sys.argv[2],sys.argv[3])\n`;
  const installed=spawnSync(python,['-c',stage,sourceModule,home,projections],{
    input:JSON.stringify({brain,build}),encoding:'utf8',timeout:30_000});
  assert.equal(installed.status,0,installed.stderr||installed.stdout);
  const legacy=join(projections,'revisions','1','owner.json');
  const n16Revision=join(projections,'revisions-v5','1','owner.json');
  const n16Bytes=readFileSync(n16Revision,'utf8');
  assert.equal(brain.projection_version,5);
  assert.deepEqual(JSON.parse(n16Bytes),brain);
  assert.equal(existsSync(legacy),false,'staging must leave the N15 immutable namespace available');

  assert.doesNotThrow(()=>n15.writeModelSettingsProjection(authority,projections,'owner',1,'brain'),
    'staging must not put N16 bytes into the N15 immutable revision namespace');
  assert.doesNotThrow(()=>n15.writeModelSettingsProjection(authority,projections,'workshop',1,'build'));
  assert.equal(readFileSync(n16Revision,'utf8'),n16Bytes);
  assert.ok(existsSync(legacy),'the actual N15 writer can now materialize its legacy revision');
  assert.equal(authority.read().desired,1);
  assert.equal(Number(authority.db.prepare('SELECT MAX(revision) revision FROM model_revisions').get()!.revision),1);
});
