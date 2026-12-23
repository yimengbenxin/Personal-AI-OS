import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {writeModelSettingsProjection as writeN16Projection} from '../src/model-settings-projection.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';

const repositoryRoot=resolve(fileURLToPath(new URL('../../../../../',import.meta.url)));
const n15Available=spawnSync('git',['cat-file','-e','07846c835^{commit}'],{cwd:repositoryRoot,stdio:'ignore'}).status===0;
const n15Prerequisite={skip:n15Available?false:'requires actual N15 Git artifact 07846c835, absent from history-free exports'};
const executorPython=process.env.PAIOS_EXECUTOR_PYTHON??join(repositoryRoot,'.scratch/executor-venv/bin/python');
const actor={principal_id:'owner',device_id:'release-migration-fixture'};
const integration='01-product-half-finished/backend/services/personal-aios-integration';
const n15Paths=[integration,'integrations/connectors/phone_executor','capability/contracts/json.ts',
  '01-product-half-finished/backend/services/qwen-embedded/server/src',
  '01-product-half-finished/backend/services/qwen-embedded/shared',
  'deploy/cloud/model-settings-import.example.json'];
const sourceAtN15=(path:string)=>execFileSync('git',['show',`07846c835:${path}`],{cwd:repositoryRoot,encoding:'utf8'});

function productionBaseline():ModelSnapshot {
  const snapshot=JSON.parse(sourceAtN15('deploy/cloud/model-settings-import.example.json')) as ModelSnapshot;
  const absent=new Set(['owner/visual.embedding','executor/executor.ocr.det','executor/executor.ocr.cls',
    'executor/executor.ocr.rec','owner/client.apple.wakeword','owner/client.glasses.wakeword']);
  snapshot.roles=snapshot.roles.filter(role=>!absent.has(`${role.profile}/${role.id}`));
  snapshot.providers.push({id:'dashscope-paios',display_name:'DashScope',wire_protocol:'chat_completions',
    base_url:'https://dashscope.aliyuncs.com/compatible-mode/v1',credential_ref:'dashscope'});
  const ownerVision=snapshot.roles.find(role=>role.profile==='owner'&&role.id==='auxiliary.vision')!;
  Object.assign(ownerVision,{provider_ref:'opencode-paios',model_id:'glm-5.3-flash',parameters:{max_output_tokens:8192},
    ordered_fallbacks:[{provider_ref:'dashscope-paios',model_id:'qwen3-vl-plus',parameters:{max_output_tokens:8192}}]});
  const workshopVision=snapshot.roles.find(role=>role.profile==='workshop'&&role.id==='auxiliary.vision')!;
  Object.assign(workshopVision,{provider_ref:'opencode-paios',model_id:'glm-5.3-flash',parameters:{max_output_tokens:8192}});
  snapshot.roles.find(role=>role.profile==='executor'&&role.id==='executor.thorough')!.model_id='stale-readonly-mirror-fixture';
  for(const role of snapshot.roles.filter(role=>role.inherit_from)){
    const root=snapshot.roles.find(parent=>parent.profile===role.profile&&parent.id===role.inherit_from)!;
    role.provider_ref=root.provider_ref!;role.model_id=root.model_id!;
    role.ordered_fallbacks=structuredClone(root.ordered_fallbacks);delete role.inherit_from;
  }
  return snapshot;
}

async function advanceToRevisionFive(authority:ModelSettingsAuthority) {
  for(const max_output_tokens of [4096,6144,4096,8192]){
    const revision=authority.read().desired;
    const roles=['owner/brain','workshop/build.workshop'].map(key=>{
      const [profile,id]=key.split('/'),current=authority.readRevision(revision).snapshot.roles.find(role=>role.profile===profile&&role.id===id)!;
      return {...current,parameters:{...current.parameters,max_output_tokens}};
    });
    const draft=authority.draft(actor,{expected_revision:revision,roles});
    authority.commitDraft(actor,draft.draft_id,`release-fixture-${revision+1}`);
    await authority.activateIdle('brain',true);await authority.activateIdle('build',true);
  }
}

function archiveN15(root:string) {
  const archive=execFileSync('git',['archive','--format=tar','07846c835',...n15Paths],
    {cwd:repositoryRoot,maxBuffer:32*1024*1024});
  assert.ok(archive.length<500*1024*1024,'the exact N15 runtime source archive stays below the 500 MB limit');
  execFileSync('tar',['-xf','-','-C',root],{input:archive});
  return join(root,integration,'src','model-settings-projection.ts');
}

function projectionSnapshot(directory:string):Array<[string,Buffer]> {
  const result:Array<[string,Buffer]>=[];
  const visit=(path:string,relative='')=>{
    if(!existsSync(path))return;
    if(statSync(path).isDirectory())for(const name of readdirSync(path).sort())visit(join(path,name),join(relative,name));
    else result.push([relative,readFileSync(path)]);
  };
  visit(directory);return result;
}

test('real N15 readers, migration CLI and rollback replay preserve the owner-selected revision',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-release-cli-'));
  let authority:ModelSettingsAuthority|undefined;
  t.after(()=>{authority?.close();rmSync(root,{recursive:true,force:true});});
  const oldProjectionPath=archiveN15(root),oldProjection=await import(pathToFileURL(oldProjectionPath).href) as {
    writeModelSettingsProjection:(authority:ModelSettingsAuthority,directory:string,profile:string,revision:number,
      group:'brain'|'build',publish?:boolean)=>unknown;
  };
  const modules=join(repositoryRoot,integration,'node_modules');
  if(existsSync(modules))symlinkSync(modules,join(root,'node_modules'),'dir');
  const keyDirectory=join(root,'keys'),authorityDirectory=join(root,'data','model-settings'),projectionDirectory=join(root,'projections');
  mkdirSync(keyDirectory,{recursive:true});mkdirSync(projectionDirectory,{recursive:true});
  const master=Buffer.alloc(32,71),masterFile=join(keyDirectory,'master');writeFileSync(masterFile,master,{mode:0o600});
  for(const name of ['deepseek','opencode','siliconflow','dashscope'])writeFileSync(join(keyDirectory,name),`fixture-${name}-key`);
  authority=ModelSettingsAuthority.open(authorityDirectory,{environment_id:'release-fixture',master_key:master,activate:async()=>{}});
  authority.bootstrap(productionBaseline(),{deepseek:'fixture-deepseek-key',opencode:'fixture-opencode-key',
    siliconflow:'fixture-siliconflow-key',dashscope:'fixture-dashscope-key'});
  await advanceToRevisionFive(authority);
  oldProjection.writeModelSettingsProjection(authority,projectionDirectory,'owner',5,'brain',true);
  oldProjection.writeModelSettingsProjection(authority,projectionDirectory,'workshop',5,'build',true);

  const configPath=join(root,'cloud.json');
  writeFileSync(configPath,JSON.stringify({storage_root:join(root,'data'),model_settings:{environment_id:'release-fixture',
    master_key_file:masterFile,projection_dir:projectionDirectory},
    voice_frontend:{model:'qwen3.8-omni-flash-realtime',voice:'Tina',region:'cn-beijing',
      endpoint:'wss://dashscope-fixture.invalid/api-ws/v1/realtime',key_file:join(keyDirectory,'dashscope'),
      dialect:'nested-audio',transcription_model:'qwen3-asr-flash',
      call:{model:'qwen3.8-omni-flash-realtime',voice:'longanlingxin',dialect:'nested-audio',transcription_model:'qwen3-asr-flash'}},
    tts:{model:'qwen-audio-3.0-tts-plus',voice:'longanlingxin',sample_rate:22050,
      endpoint:'wss://dashscope-fixture.invalid/api-ws/v1/inference',key_file:join(keyDirectory,'dashscope')},
    visual:{embedding:{model:'qwen3-vl-embedding',endpoint:'https://dashscope-fixture.invalid/compatible-mode/v1'}}}));
  const home=join(root,'home'),temp=join(root,'tmp'),hermes=join(root,'hermes');
  for(const directory of [home,temp,hermes])mkdirSync(directory,{recursive:true});
  const runtimeConfig=join(root,'mobilerun-config.yaml');
  const runtimeYaml=join(root,'integrations/connectors/phone_executor/mobilerun-config.example.yaml');
  const configurePhone=`import sys,yaml\nsource,target=sys.argv[1:]\ndoc=yaml.safe_load(open(source))\nprofiles=doc['llm_profiles']\nfor name,temp in {'manager':0.2,'executor':0.1,'fast_agent':0.2,'app_opener':0,'structured_output':0}.items():\n p=profiles[name];p.update(provider='DeepSeek',model='deepseek-flash',base_url='https://api.deepseek.com',temperature=temp)\n k=p.setdefault('kwargs',{});k.update(max_tokens=8192,context_window=262144);k['additional_kwargs']={'extra_body':{'thinking':{'type':'disabled'}}}\np=profiles['thorough'];p.update(provider='OpenAILike',model='zai-org/GLM-5.3-Flash',base_url='https://api.siliconflow.cn/v1',temperature=0.2)\nk=p.setdefault('kwargs',{});k.update(api_key_file_env='PAIOS_SILICONFLOW_KEY_FILE',max_tokens=8192,context_window=262144);k['additional_kwargs']={'extra_body':{'thinking_budget':1024}}\nopen(target,'w').write(yaml.safe_dump(doc,sort_keys=False))\n`;
  execFileSync(executorPython,['-c',configurePhone,runtimeYaml,runtimeConfig],{encoding:'utf8',env:{HOME:home,TMPDIR:temp,PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}});
  const hermesConfig=join(hermes,'config.yaml');
  writeFileSync(hermesConfig,`mcp_servers:\n  phone:\n    env:\n      PAIOS_MOBILERUN_CONFIG: ${runtimeConfig}\n      PAIOS_DEEPSEEK_KEY_FILE: ${join(keyDirectory,'deepseek')}\n      PAIOS_SILICONFLOW_KEY_FILE: ${join(keyDirectory,'siliconflow')}\n`);
  const env={HOME:home,TMPDIR:temp,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',PAIOS_APP_ROOT:root,
    PAIOS_PRODUCT_CONFIG:configPath,HERMES_HOME:hermes};
  const readSources=(nodeAppRoot=root)=>{
    const nodeSource=readFileSync(join(repositoryRoot,'deploy/cloud/model-settings-observe.ts'),'utf8');
    const nodeResult=spawnSync(process.execPath,['--input-type=module'],
      {cwd:repositoryRoot,env:{...env,PAIOS_APP_ROOT:nodeAppRoot},input:nodeSource,encoding:'utf8'});
    assert.equal(nodeResult.status,0,`actual N15-backed model reader failed: ${nodeResult.stderr.trim()}`);
    const phoneSource=readFileSync(join(repositoryRoot,'deploy/cloud/model-settings-observe.py'),'utf8');
    const phoneResult=spawnSync(executorPython,['-'],{cwd:repositoryRoot,env,input:phoneSource,encoding:'utf8'});
    assert.equal(phoneResult.status,0,`actual N15-backed Hermes reader failed: ${phoneResult.stderr.trim()}`);
    const running={...JSON.parse(nodeResult.stdout),...JSON.parse(phoneResult.stdout)};
    return running;
  };
  const input=readSources();
  assert.equal(input.consumers,'legacy');
  assert.equal(input.expected_revision,5);
  assert.equal(input.projections.brain.revision,5);
  assert.equal(input.projections.build.revision,5);
  assert.equal(input.phone.profiles.manager.model,'deepseek-flash');
  assert.deepEqual(Object.keys(input.ocr.models).sort(),['cls','det','rec']);
  assert.ok(Object.values(input.ocr.models).every((model:any)=>model.size>0));
  assert.equal(input.config.visual.embedding.model,'qwen3-vl-embedding');
  assert.ok(input.phone.profiles.manager.key_file.startsWith(keyDirectory));
  const cli=join(repositoryRoot,'deploy/cloud/model-settings-migrate.ts');
  const runCli=(payload:any,mode:'preview'|'apply'|'verify-only')=>{
    const args=[cli,'--config',configPath,'--legacy-root',root];
    if(mode==='verify-only')args.push('--verify-only',...(payload?['--consumers-stdin']:[]));
    else args.push('--input-stdin',...(mode==='apply'?['--apply','--stopped']:[]));
    const result=spawnSync(process.execPath,args,{cwd:repositoryRoot,env,
      input:mode==='verify-only'&&!payload?'':JSON.stringify(payload),encoding:'utf8'});
    const response=(result.status===0?result.stdout:result.stderr).trim().split('\n').at(-1)??'';
    let value:any;
    try{value=JSON.parse(response);}catch{assert.fail(`actual migration CLI returned no JSON: ${result.stderr.trim()}`);}
    return {status:result.status,value,stdout:result.stdout,stderr:result.stderr};
  };
  authority.close();authority=undefined;
  // model-safety R2 item 2: an unsafe historical revision (2) is quarantined and reported; the running one (5) blocks.
  const smuggled=['synthetic','historical','value'].join('-'),stored=new DatabaseSync(join(root,'data','model-settings','model-settings.sqlite3'));
  const unsafe=(revision:number)=>{const body=JSON.parse(String(stored.prepare('SELECT body FROM model_revisions WHERE revision=?').get(revision)!.body));
    body.snapshot.roles.find((role:any)=>role.id==='brain').parameters.extra_body={provider_options:{azure_api_key:smuggled}};return JSON.stringify(body);};
  const revisionFive=String(stored.prepare('SELECT body FROM model_revisions WHERE revision=5').get()!.body);
  stored.prepare('UPDATE model_revisions SET body=? WHERE revision=5').run(unsafe(5));
  const blocked=runCli(input,'preview');
  assert.equal(blocked.status,1);assert.equal(blocked.value.error,'MODEL_SETTINGS_QUARANTINED_CURRENT');
  assert.ok(blocked.value.paths.some((path:string)=>path.startsWith('revision:5')),JSON.stringify(blocked.value));
  assert.ok(!(blocked.stdout+blocked.stderr).includes(smuggled));
  stored.prepare('UPDATE model_revisions SET body=? WHERE revision=5').run(revisionFive);
  stored.prepare('UPDATE model_revisions SET body=? WHERE revision=2').run(unsafe(2));stored.close();
  const database=join(root,'data','model-settings','model-settings.sqlite3'),databaseBefore=readFileSync(database),
    projectionsBefore=projectionSnapshot(projectionDirectory),configBefore=readFileSync(configPath);
  const preview=runCli(input,'preview');
  assert.equal(preview.status,0,`actual migration preview failed: ${JSON.stringify(preview.value)}`);
  assert.equal(preview.value.applied,false);
  assert.equal(preview.value.rollback.reader_projection_version,1);
  assert.deepEqual(preview.value.integrity.map((item:any)=>[item.kind,item.object_id]),[['revision','2']],'history is reported, not blocking');
  assert.ok(!(preview.stdout+preview.stderr).includes(smuggled));
  assert.deepEqual(readFileSync(database),databaseBefore);
  assert.deepEqual(projectionSnapshot(projectionDirectory),projectionsBefore);
  assert.deepEqual(readFileSync(configPath),configBefore);
  // N16-DELTA-D-RR3-P0-01/P1-02: the kit supplies no installed-client file. Wake roles come from the candidate's
  // bundled manifests; a self-declared proof in the input is no longer an input and cannot select a model.
  assert.equal('installed' in input,false);
  const manifests=['apple/current-mac-source-20260930/clients/phase0/apple-native/VoiceWake/Sources/VoiceWake/Resources/kws/manifest.json',
    'glasses-android/app/src/main/assets/kws/manifest.json'].map(path=>readFileSync(join(repositoryRoot,'01-product-half-finished',path),'utf8'));
  const fabricated={...structuredClone(input),installed:{providers:[],roles:['client.apple.wakeword','client.glasses.wakeword'].map(id=>(
    {id,profile:'owner',provider_ref:'local-runtime',model_id:'never-installed-fixture',parameters:{},ordered_fallbacks:[],activation_boundary:'client_restart'}))}};
  const bound=runCli(fabricated,'preview');
  assert.equal(bound.status,0,`preview without kit evidence failed: ${JSON.stringify(bound.value)}`);
  for(const [index,role] of ['client.apple.wakeword','client.glasses.wakeword'].entries()){
    assert.equal(bound.value.roles.find((value:any)=>value.id===role).model_id,JSON.parse(manifests[index]!).id);
    assert.equal(bound.value.client_wake[role].manifest_sha256,createHash('sha256').update(manifests[index]!).digest('hex'));
  }
  assert.deepEqual(readFileSync(database),databaseBefore);
  const applied=runCli(input,'apply');
  assert.equal(applied.status,0,`actual stopped-writer migration failed: ${JSON.stringify(applied.value)}`);
  assert.equal(applied.value.applied,true);
  assert.equal(applied.value.rollback_verified,true);
  assert.deepEqual(applied.value.integrity.map((item:any)=>[item.kind,item.object_id]),[['revision','2']]);
  const legacyRevisionFive=projectionSnapshot(projectionDirectory).filter(([path])=>path==='revisions/5/owner.json'||path==='revisions/5/workshop.json');
  assert.deepEqual(legacyRevisionFive,projectionsBefore.filter(([path])=>path==='revisions/5/owner.json'||path==='revisions/5/workshop.json'));
  const afterApply=readFileSync(database),projectionsAfterApply=projectionSnapshot(projectionDirectory);
  const verified=runCli(undefined,'verify-only');
  assert.equal(verified.status,0,`actual old N15 rollback reader failed: ${JSON.stringify(verified.value)}`);
  assert.equal(verified.value.reader_projection_version,1);
  assert.deepEqual(verified.value.differences,[],'without a consumer record the target reads the authority');
  // N16-DELTA-D-RR3-P0-02: the release records the N15 consumers it captured; rollback lists only the approved change.
  assert.deepEqual(applied.value.rollback_differences.map((item:any)=>item.role),['executor/executor.thorough']);
  const listed=runCli({phone:input.phone,ocr:input.ocr,config:input.config},'verify-only');
  assert.equal(listed.status,0,JSON.stringify(listed.value));
  assert.deepEqual(listed.value.differences.map((item:any)=>[item.role,item.saved.model_id,item.effective.model_id]),
    [['executor/executor.thorough','glm-5.3-flash','zai-org/GLM-5.3-Flash']]);
  assert.deepEqual(readFileSync(database),afterApply);
  assert.deepEqual(projectionSnapshot(projectionDirectory),projectionsAfterApply);

  const openAuthority=()=>ModelSettingsAuthority.open(authorityDirectory,{environment_id:'release-fixture',master_key:master,activate:async()=>{}});
  authority=openAuthority();
  const first=authority.read(),firstSnapshot=authority.readRevision(first.desired).snapshot;
  assert.equal(first.groups.brain.effective,first.desired);
  assert.equal(first.groups.build.effective,5,'executor migration does not move the unrelated build projection');
  const required=['executor.fast.manager','executor.fast.executor','executor.fast.fast_agent','executor.fast.app_opener',
    'executor.fast.structured_output','executor.thorough','call.qwen','voice.frontend','reply.tts','visual.embedding',
    'executor.ocr.det','executor.ocr.cls','executor.ocr.rec','client.apple.wakeword','client.glasses.wakeword'];
  for(const id of required)assert.ok(firstSnapshot.roles.some(role=>role.id===id),`${id} was migrated`);
  for(const role of input.snapshot.roles.filter((value:any)=>value.profile!=='executor'))
    assert.deepEqual(firstSnapshot.roles.find(value=>value.profile===role.profile&&value.id===role.id),role,
      `${role.profile}/${role.id} remained continuous`);
  const resolve=(profile:string,role:string)=>authority!.resolve('release-fixture',profile,role,authority!.read().desired);
  assert.equal(resolve('owner','brain').model_id,'deepseek-flash');
  assert.equal(resolve('owner','brain').provider?.credential_ref,'deepseek');
  assert.equal(resolve('workshop','build.workshop').provider?.credential_ref,'deepseek');
  assert.equal(resolve('owner','auxiliary.vision').model_id,'glm-5.3-flash');
  assert.equal(resolve('owner','auxiliary.vision').provider?.credential_ref,'opencode');
  assert.equal(resolve('executor','executor.thorough').model_id,'glm-5.3-flash');
  assert.equal(resolve('executor','executor.thorough').provider?.credential_ref,'opencode');
  assert.equal(resolve('owner','call.qwen').parameters.voice,'longanlingxin');
  assert.equal(resolve('owner','voice.frontend').parameters.voice,'Tina');
  assert.equal(resolve('owner','reply.tts').parameters.voice,'longanlingxin');
  assert.equal(resolve('owner','visual.embedding').parameters.dimensions,1024);
  assert.ok(!firstSnapshot.roles.some(role=>role.profile==='owner'&&role.id==='call.voice'),'Live stays OFF');
  authority.close();authority=undefined;

  const databaseAfterApply=readFileSync(database),projectionsAfterFirstApply=projectionSnapshot(projectionDirectory);
  const currentSourceCapture=readSources(repositoryRoot);
  assert.equal(currentSourceCapture.consumers,'authority');
  assert.equal(currentSourceCapture.expected_revision,first.desired);
  assert.equal(currentSourceCapture.projections.brain.revision,first.desired);
  assert.equal(currentSourceCapture.projections.build.revision,5);
  const currentSourcePreview=runCli(currentSourceCapture,'preview');
  assert.equal(currentSourcePreview.status,0,`N16-to-N16 preflight failed: ${JSON.stringify(currentSourcePreview.value)}`);
  assert.equal(currentSourcePreview.value.already_adopted,true);
  assert.deepEqual(readFileSync(database),databaseAfterApply);
  assert.deepEqual(projectionSnapshot(projectionDirectory),projectionsAfterFirstApply);

  authority=openAuthority();
  const beforeChoice=authority.read(),oldThorough=authority.readRevision(beforeChoice.desired).snapshot.roles
    .find(role=>role.profile==='executor'&&role.id==='executor.thorough')!;
  const ownerChoice={...oldThorough,provider_ref:'executor-siliconflow',model_id:'zai-org/GLM-5.3-Flash'};
  const ownerDraft=authority.draft(actor,{expected_revision:beforeChoice.desired,roles:[ownerChoice]});
  authority.commitDraft(actor,ownerDraft.draft_id,'owner-thorough-choice-after-rollback');
  await authority.activateIdle('brain',true);await authority.activateIdle('build',true);
  const chosen=authority.read(),chosenSnapshot=authority.readRevision(chosen.desired).snapshot;
  assert.ok(chosen.desired>first.desired);
  assert.equal(authority.resolve('release-fixture','executor','executor.thorough',chosen.desired).model_id,'zai-org/GLM-5.3-Flash');
  writeN16Projection(authority,projectionDirectory,'owner',chosen.desired,'brain',true);
  oldProjection.writeModelSettingsProjection(authority,projectionDirectory,'owner',chosen.desired,'brain',true);
  writeN16Projection(authority,projectionDirectory,'workshop',chosen.groups.build.effective,'build',true);
  oldProjection.writeModelSettingsProjection(authority,projectionDirectory,'workshop',chosen.groups.build.effective,'build',true);
  authority.close();authority=undefined;

  const afterRollback=readSources();
  assert.equal(afterRollback.expected_revision,chosen.desired);
  assert.equal(afterRollback.projections.brain.revision,chosen.desired);
  assert.equal(afterRollback.projections.build.revision,chosen.groups.build.effective);
  const replay=runCli(afterRollback,'apply');
  assert.equal(replay.status,0,`approved migration replay failed: ${JSON.stringify(replay.value)}`);
  authority=openAuthority();
  const final=authority.read(),finalSnapshot=authority.readRevision(final.desired).snapshot;
  assert.equal(final.desired,chosen.desired,'the migration does not create another revision on replay');
  assert.deepEqual(finalSnapshot,chosenSnapshot,'replay preserves the owner-selected snapshot');
  assert.equal(authority.resolve('release-fixture','executor','executor.thorough',final.desired).model_id,'zai-org/GLM-5.3-Flash');
});

test('fresh single-host installation passes preflight and stopped apply without receipt or visual config',async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-fresh-upgrade-'));
  let authority:ModelSettingsAuthority|undefined;
  t.after(()=>{authority?.close();rmSync(root,{recursive:true,force:true});});
  const keyDirectory=join(root,'keys'),authorityDirectory=join(root,'data','model-settings'),projectionDirectory=join(root,'projections');
  const home=join(root,'home'),temp=join(root,'tmp');
  for(const directory of [keyDirectory,projectionDirectory,home,temp])mkdirSync(directory,{recursive:true});
  const master=Buffer.alloc(32,73),masterFile=join(keyDirectory,'master');
  writeFileSync(masterFile,master,{mode:0o600});
  writeFileSync(join(keyDirectory,'role-brain.key'),'fixture-single-host-brain-key\n',{mode:0o600});
  const singleHostEnv={...Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('PAIOS_'))),
    PAIOS_BRAIN_MODEL:'fixture-brain',PAIOS_BRAIN_BASE_URL:'https://model.example.invalid/v1',
    PAIOS_BRAIN_CONTEXT_LIMIT:'32768',PAIOS_BRAIN_MAX_OUTPUT_TOKENS:'1024'};
  const snapshot=JSON.parse(execFileSync('python3',['-B','-c',
    'import json,sys;sys.path.insert(0,sys.argv[1]);import single_host_models as m;print(json.dumps(m.snapshot(m.configured_roles(),{})))',
    join(repositoryRoot,'deploy/cloud')],{env:singleHostEnv,encoding:'utf8'})) as ModelSnapshot;
  const keys=JSON.parse(execFileSync('python3',['-B',join(repositoryRoot,'deploy/cloud/single_host_models.py'),'--keys',keyDirectory],
    {env:singleHostEnv,encoding:'utf8'})) as Record<string,string>;
  authority=ModelSettingsAuthority.open(authorityDirectory,{environment_id:'fresh-install-fixture',master_key:master,activate:async()=>{}});
  authority.bootstrap(snapshot,keys);
  writeN16Projection(authority,projectionDirectory,'owner',1,'brain',true);
  writeN16Projection(authority,projectionDirectory,'workshop',1,'build',true);
  authority.close();authority=undefined;

  const configPath=join(root,'cloud.json');
  writeFileSync(configPath,JSON.stringify({storage_root:join(root,'data'),
    model_settings:{environment_id:'fresh-install-fixture',master_key_file:masterFile,projection_dir:projectionDirectory}}));
  const env={HOME:home,TMPDIR:temp,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',PAIOS_APP_ROOT:repositoryRoot,PAIOS_PRODUCT_CONFIG:configPath};
  const observed=spawnSync(process.execPath,['--input-type=module'],{cwd:repositoryRoot,env,
    input:readFileSync(join(repositoryRoot,'deploy/cloud/model-settings-observe.ts'),'utf8'),encoding:'utf8'});
  assert.equal(observed.status,0,`observe failed: ${observed.stderr.trim()}`);
  const input=JSON.parse(observed.stdout);
  assert.equal(input.consumers,'authority');
  assert.equal('phone' in input,false);
  assert.equal(input.config.visual,undefined);

  const cli=join(repositoryRoot,'deploy/cloud/model-settings-migrate.ts');
  const runCli=(payload:unknown,apply:boolean)=>{
    const args=[cli,'--config',configPath,'--legacy-root',repositoryRoot,'--input-stdin',...(apply?['--apply','--stopped']:[])];
    const result=spawnSync(process.execPath,args,{cwd:repositoryRoot,env,input:JSON.stringify(payload),encoding:'utf8'});
    const response=(result.status===0?result.stdout:result.stderr).trim().split('\n').at(-1)??'';
    return {status:result.status,value:JSON.parse(response)};
  };
  const database=join(authorityDirectory,'model-settings.sqlite3'),databaseBefore=readFileSync(database);
  const preview=runCli(input,false);
  assert.equal(preview.status,0,`fresh preflight failed: ${JSON.stringify(preview.value)}`);
  assert.equal(preview.value.applied,false);
  assert.equal(preview.value.native,true);
  assert.equal(preview.value.already_adopted,undefined);
  assert.deepEqual(readFileSync(database),databaseBefore);

  const applied=runCli(input,true);
  assert.equal(applied.status,0,`fresh stopped apply failed: ${JSON.stringify(applied.value)}`);
  assert.equal(applied.value.applied,true);
  assert.equal(applied.value.native,true);
  assert.equal(applied.value.already_adopted,undefined);
  assert.equal(applied.value.rollback_verified,true);
  assert.deepEqual(applied.value.rollback_differences,[]);

  authority=ModelSettingsAuthority.open(authorityDirectory,{environment_id:'fresh-install-fixture',master_key:master,activate:async()=>{}});
  const state=authority.read();
  assert.equal(state.desired,1);
  assert.equal(state.groups.brain.status,'effective');
  assert.equal(state.groups.brain.effective,1);
  assert.equal(state.groups.build.status,'effective');
  assert.equal(state.groups.build.effective,1);
  assert.equal(Number(authority.db.prepare('SELECT COUNT(*) count FROM model_receipts').get()!.count),0);
  authority.close();authority=undefined;

  for(const consumers of ['legacy',undefined,'invalid'] as const){
    const candidate={...input};
    if(consumers===undefined)delete candidate.consumers;else candidate.consumers=consumers;
    const rejected=runCli(candidate,false);
    assert.equal(rejected.status,1,`consumers=${String(consumers)} must fail`);
    assert.equal(rejected.value.error,'MODEL_SETTINGS_ACTUAL_SOURCE_INCOMPLETE');
  }
});
