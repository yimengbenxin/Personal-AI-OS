import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {migrateRunningModelSettings} from '../src/model-settings-migration.ts';
import {bundledWake} from './model-settings-prod-fixture.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';

const actor={principal_id:'owner',device_id:'migration-fixture'};
const repositoryRoot=resolve(fileURLToPath(new URL('../../../../../',import.meta.url)));
const n15Available=spawnSync('git',['cat-file','-e','07846c835^{commit}'],{cwd:repositoryRoot,stdio:'ignore'}).status===0;
const n15Prerequisite={skip:n15Available?false:'requires actual N15 Git artifact 07846c835, absent from history-free exports'};
const projectionPath='01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-projection.ts';
const contractPath='01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-contract.ts';

function sourceAtN15(path:string):string {
  return execFileSync('git',['show',`07846c835:${path}`],{cwd:repositoryRoot,encoding:'utf8'});
}

async function loadN15Projection(root:string) {
  const source=join(root,'n15','src');mkdirSync(source,{recursive:true});
  writeFileSync(join(source,'model-settings-projection.ts'),sourceAtN15(projectionPath));
  writeFileSync(join(source,'model-settings-contract.ts'),sourceAtN15(contractPath));
  writeFileSync(join(source,'json.ts'),sourceAtN15('capability/contracts/json.ts'));
  writeFileSync(join(source,'contracts.ts'),"export {canonical,check,sha256} from './json.ts';\n");
  return import(pathToFileURL(join(source,'model-settings-projection.ts')).href) as Promise<{
    writeModelSettingsProjection:(authority:ModelSettingsAuthority,directory:string,profile:string,revision:number,group:'brain'|'build')=>unknown;
  }>;
}

function productionBaseline():ModelSnapshot {
  const snapshot=JSON.parse(sourceAtN15('deploy/cloud/model-settings-import.example.json')) as ModelSnapshot;
  const absent=new Set(['owner/visual.embedding','executor/executor.ocr.det','executor/executor.ocr.cls',
    'executor/executor.ocr.rec','owner/client.apple.wakeword','owner/client.glasses.wakeword']);
  snapshot.roles=snapshot.roles.filter(role=>!absent.has(`${role.profile}/${role.id}`));
  snapshot.providers.push({id:'dashscope-paios',display_name:'DashScope',wire_protocol:'chat_completions',
    base_url:'https://dashscope.aliyuncs.com/compatible-mode/v1',credential_ref:'dashscope'});
  const ownerVision=snapshot.roles.find(role=>role.profile==='owner'&&role.id==='auxiliary.vision')!;
  ownerVision.provider_ref='opencode-paios';ownerVision.model_id='glm-5.3-flash';
  ownerVision.parameters={max_output_tokens:8192};
  ownerVision.ordered_fallbacks=[{provider_ref:'dashscope-paios',model_id:'qwen3-vl-plus',parameters:{max_output_tokens:8192}}];
  const workshopVision=snapshot.roles.find(role=>role.profile==='workshop'&&role.id==='auxiliary.vision')!;
  workshopVision.provider_ref='opencode-paios';workshopVision.model_id='glm-5.3-flash';
  workshopVision.parameters={max_output_tokens:8192};
  snapshot.roles.find(role=>role.profile==='executor'&&role.id==='executor.thorough')!.model_id='stale-readonly-mirror-fixture';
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
    authority.commitDraft(actor,draft.draft_id,`revision-five-fixture-${revision+1}`);
    await authority.activateIdle('brain',true);await authority.activateIdle('build',true);
  }
  assert.equal(authority.read().desired,5);
  assert.equal(authority.read().groups.brain.effective,5);
  assert.equal(authority.read().groups.build.effective,5);
}

function actualPhoneProfiles(directory:string) {
  const deepseek=join(directory,'fake-deepseek-key'),siliconflow=join(directory,'fake-siliconflow-key');
  const fast=(temperature:number)=>({provider:'DeepSeek',model:'deepseek-flash',base_url:'https://api.deepseek.com',temperature,
    kwargs:{api_key_file_env:'PAIOS_DEEPSEEK_KEY_FILE',additional_kwargs:{extra_body:{thinking:{type:'disabled'}}},
      max_tokens:8192,context_window:262144},key_file:deepseek});
  return {source_file:'/fixture/runtime/mobilerun-config.yaml',profiles:{
    manager:fast(0.2),executor:fast(0.1),fast_agent:fast(0.2),app_opener:fast(0),structured_output:fast(0),
    thorough:{provider:'OpenAILike',model:'zai-org/GLM-5.3-Flash',base_url:'https://api.siliconflow.cn/v1',temperature:0.2,
      kwargs:{api_key_file_env:'PAIOS_SILICONFLOW_KEY_FILE',additional_kwargs:{extra_body:{thinking_budget:1024}},
        max_tokens:8192,context_window:262144},key_file:siliconflow},
  }};
}

function assertMigrationNotApplied(authority:ModelSettingsAuthority,revisionFive:ModelSnapshot,revisionBody:string) {
  assert.equal(authority.read().desired,5);
  assert.equal(Number(authority.db.prepare('SELECT MAX(revision) revision FROM model_revisions').get()!.revision),5);
  assert.deepEqual(authority.readRevision(5).snapshot,revisionFive);
  assert.equal(String(authority.db.prepare('SELECT body FROM model_revisions WHERE revision=5').get()!.body),revisionBody);
}

test('real revision-five migration retains N15 runtime roles and installs every missing runtime selection',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-runtime-migration-'));
  const ownerDirectory=join(root,'owner'),projections=join(root,'projections');mkdirSync(projections);
  const options={environment_id:'runtime-migration-fixture',master_key:Buffer.alloc(32,71),activate:async()=>{}};
  const authority=ModelSettingsAuthority.open(ownerDirectory,options);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  const n15=await loadN15Projection(root);
  authority.bootstrap(productionBaseline(),{deepseek:'fixture-deepseek-key',opencode:'fixture-opencode-key',
    siliconflow:'fixture-siliconflow-key',dashscope:'fixture-dashscope-key'});
  await advanceToRevisionFive(authority);
  const n15Brain=n15.writeModelSettingsProjection(authority,projections,'owner',5,'brain');
  const n15Build=n15.writeModelSettingsProjection(authority,projections,'workshop',5,'build');
  const source=authority.readRevision(5);
  const ocrModels=Object.fromEntries(([['det','ch_PP-OCRv4_det_infer.onnx'],['cls','ch_ppocr_mobile_v2.0_cls_infer.onnx'],
    ['rec','ch_PP-OCRv4_rec_infer.onnx']] as const).map(([part,name])=>[part,{model_id:name,path:join(root,'installed-ocr',name),size:4096}]));
  const running={schema:'paios.running-model-settings.v1',consumers:'legacy',environment_id:authority.environment_id,expected_revision:5,
    snapshot:source.snapshot,versions:source.versions,local_states:[],
    projections:{brain:n15Brain,build:n15Build},legacy_projections:{brain:n15Brain,build:n15Build},
    phone:actualPhoneProfiles(root),ocr:{source_file:'/fixture/runtime/payment_guard.py',models:ocrModels},
    config:{visual:{embedding:{model:'qwen3-vl-embedding',endpoint:'https://dashscope-fixture.invalid/compatible-mode/v1'}},
      voice_frontend:{model:'qwen3.8-omni-flash-realtime',voice:'Tina',
      endpoint:'wss://dashscope-fixture.invalid/api-ws/v1/realtime',region:'cn-beijing',dialect:'nested-audio',
      transcription_model:'qwen3-asr-flash',key_file:join(root,'fake-dashscope-key'),
      call:{model:'qwen3.8-omni-flash-realtime',voice:'longanlingxin',dialect:'nested-audio',transcription_model:'qwen3-asr-flash'}},
      tts:{model:'qwen-audio-3.0-tts-plus',voice:'longanlingxin',sample_rate:22050,
        endpoint:'wss://dashscope-fixture.invalid/api-ws/v1/inference',key_file:join(root,'fake-dashscope-key')}}};
  const approvedRoute=authority.resolve(authority.environment_id,'owner','auxiliary.vision',5);
  const latestBeforeEvidence=authority.readRevision(5).snapshot;
  const revisionFiveBody=String(authority.db.prepare('SELECT body FROM model_revisions WHERE revision=5').get()!.body);
  assert.equal(latestBeforeEvidence.roles.find(role=>role.profile==='executor'&&role.id==='executor.thorough')!.model_id,
    'stale-readonly-mirror-fixture');
  const installed=bundledWake();
  const approved={schema:'paios.model-settings-migration-approval.v1',id:'fixture-approved-thorough-go',
    role:{profile:'executor',id:'executor.thorough',model_id:'glm-5.3-flash'},
    provider_from:{profile:'owner',role:'auxiliary.vision'},
    provider:{wire_protocol:approvedRoute.provider!.wire_protocol,base_url:approvedRoute.provider!.base_url,
      credential_ref:approvedRoute.provider!.credential_ref,session_affinity:approvedRoute.provider!.session_affinity}};
  const readKey=(path:string)=>path.endsWith('fake-siliconflow-key')?'fixture-siliconflow-key':
    path.endsWith('fake-dashscope-key')?'fixture-dashscope-key':'fixture-deepseek-key';
  const rejectWithoutCommit=async(runningInput:any,installedInput:any,path:string,code='MODEL_SETTINGS_MIGRATION_EVIDENCE_REQUIRED')=>{
    await assert.rejects(migrateRunningModelSettings(authority,runningInput,installedInput,approved as any,actor,{readKey}),
      (error:any)=>(error.code??error.message)===code&&(!path||error.paths?.includes(path)));
    assertMigrationNotApplied(authority,latestBeforeEvidence,revisionFiveBody);
  };
  const noEmbedding={...running,config:{...running.config,visual:{}}};
  await rejectWithoutCommit(noEmbedding,installed,'owner/visual.embedding');
  const noOcr={...running,ocr:{...running.ocr,models:{...ocrModels,det:{...ocrModels.det,size:0}}}};
  await rejectWithoutCommit(noOcr,installed,'executor/executor.ocr.det');

  const result=await migrateRunningModelSettings(authority,running as any,installed as any,approved as any,actor,{readKey});
  assert.equal(result.source_revision,5);
  const latest=authority.read();
  assert.equal(latest.desired,result.desired,'the migration must complete its commits before continuity is checked');
  const migrated=authority.readRevision(latest.desired).snapshot;
  const migratedRoles=['executor.fast.manager','executor.fast.executor','executor.fast.fast_agent','executor.fast.app_opener',
    'executor.fast.structured_output','executor.thorough','call.qwen','voice.frontend','reply.tts','visual.embedding',
    'executor.ocr.det','executor.ocr.cls','executor.ocr.rec','client.apple.wakeword','client.glasses.wakeword'];
  for(const role of migratedRoles)
    assert.ok(migrated.roles.some(value=>value.profile===(role.startsWith('executor.')?'executor':'owner')&&value.id===role),`${role} migrated`);

  const preserved=source.snapshot.roles.filter(role=>role.profile!=='executor');
  for(const role of preserved){
    const selected=migrated.roles.find(value=>value.profile===role.profile&&value.id===role.id);
    assert.deepEqual(selected,role,`${role.profile}/${role.id} remains the saved production selection`);
  }
  const resolve=(profile:string,role:string)=>authority.resolve(authority.environment_id,profile,role,latest.desired);
  const brain=resolve('owner','brain');
  assert.equal(brain.model_id,'deepseek-flash');assert.equal(brain.provider?.base_url,'https://api.deepseek.com');
  assert.deepEqual({max:brain.parameters.max_output_tokens,context:brain.parameters.context_limit,thinking:brain.parameters.thinking},
    {max:8192,context:262144,thinking:{enabled:true}});
  assert.deepEqual(brain.ordered_fallbacks.map(route=>[route.model_id,route.provider.base_url]),
    [['deepseek-v4.1-flash','https://opencode.ai/zen/go/v1']]);
  const workshop=resolve('workshop','build.workshop');
  assert.equal(workshop.model_id,'deepseek-flash');assert.equal(workshop.provider?.base_url,'https://api.deepseek.com');
  assert.equal(workshop.parameters.max_output_tokens,8192);assert.equal(workshop.parameters.context_limit,262144);
  for(const [profile,role] of [['owner','delegation'],['workshop','delegation']] as const){
    const route=resolve(profile,role);assert.equal(route.provider?.base_url,'https://opencode.ai/zen/go/v1');
    assert.equal(route.model_id,'deepseek-v4.1-flash');
    assert.deepEqual(route.ordered_fallbacks.map(value=>[value.model_id,value.provider.base_url]),
      [['deepseek-flash','https://api.deepseek.com']]);
  }
  const ownerVision=resolve('owner','auxiliary.vision');
  assert.equal(ownerVision.model_id,'glm-5.3-flash');assert.equal(ownerVision.provider?.base_url,'https://opencode.ai/zen/go/v1');
  assert.deepEqual(ownerVision.ordered_fallbacks.map(route=>[route.model_id,route.provider.base_url]),
    [['qwen3-vl-plus','https://dashscope.aliyuncs.com/compatible-mode/v1']]);
  const workshopVision=resolve('workshop','auxiliary.vision');
  assert.equal(workshopVision.model_id,'glm-5.3-flash');assert.equal(workshopVision.provider?.base_url,'https://opencode.ai/zen/go/v1');
  const fastNames=['manager','executor','fast_agent','app_opener','structured_output'];
  const fastTemperatures=[0.2,0.1,0.2,0,0];
  for(const [index,name] of fastNames.entries()){
    const route=resolve('executor',`executor.fast.${name}`);
    assert.equal(route.model_id,'deepseek-flash');assert.equal(route.provider?.base_url,'https://api.deepseek.com');
    assert.equal(route.parameters.temperature,fastTemperatures[index]);
    assert.equal(route.parameters.max_output_tokens,8192);assert.equal(route.parameters.context_limit,262144);
    assert.deepEqual(route.parameters.thinking,{enabled:false});
  }
  const thorough=resolve('executor','executor.thorough');
  assert.equal(thorough.model_id,'glm-5.3-flash');assert.equal(thorough.provider?.base_url,'https://opencode.ai/zen/go/v1');
  assert.equal(thorough.parameters.temperature,0.2);assert.equal(thorough.parameters.max_output_tokens,8192);
  assert.equal(thorough.parameters.context_limit,262144);assert.deepEqual(thorough.parameters.extra_body,{thinking_budget:1024});
  assert.equal(resolve('owner','call.qwen').model_id,'qwen3.8-omni-flash-realtime');
  assert.equal(resolve('owner','call.qwen').parameters.voice,'longanlingxin');
  assert.equal(resolve('owner','call.qwen').provider?.base_url,'wss://dashscope-fixture.invalid/api-ws/v1/realtime');
  assert.equal(resolve('owner','voice.frontend').parameters.voice,'Tina');
  assert.equal(resolve('owner','voice.frontend').provider?.base_url,'wss://dashscope-fixture.invalid/api-ws/v1/realtime');
  assert.equal(resolve('owner','reply.tts').model_id,'qwen-audio-3.0-tts-plus');
  assert.equal(resolve('owner','reply.tts').parameters.voice,'longanlingxin');
  assert.equal(resolve('owner','reply.tts').parameters.extra_body?.sample_rate,22050);
  assert.equal(resolve('owner','reply.tts').provider?.base_url,'wss://dashscope-fixture.invalid/api-ws/v1/inference');
  assert.ok(!migrated.roles.some(role=>role.profile==='owner'&&role.id==='call.voice'),'Live remains absent and OFF');
  assert.equal(resolve('owner','visual.embedding').model_id,'qwen3-vl-embedding');
  assert.equal(resolve('owner','visual.embedding').parameters.dimensions,1024);
  assert.equal(resolve('owner','visual.embedding').provider?.wire_protocol,'dashscope_embedding');
  assert.equal(resolve('owner','visual.embedding').provider?.base_url,'https://dashscope-fixture.invalid/compatible-mode/v1');
  for(const [part,name] of Object.entries(ocrModels)){
    const route=resolve('executor',`executor.ocr.${part}`);
    assert.equal(route.model_id,name.model_id);assert.equal(route.provider?.wire_protocol,'local_onnx');
  }
  for(const role of ['client.apple.wakeword','client.glasses.wakeword'].map(id=>({id}))){
    const route=resolve('owner',role.id);
    assert.equal(route.model_id,'zipformer-epoch12-v1');assert.equal(route.provider?.wire_protocol,'local_onnx');
    assert.equal(migrated.roles.find(value=>value.id===role.id)?.activation_boundary,'client_restart');
  }
});
