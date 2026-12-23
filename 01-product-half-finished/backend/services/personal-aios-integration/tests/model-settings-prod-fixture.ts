import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';

/** Production-shaped revision-five fixture; synthetic keys only. */
export const repositoryRoot=resolve(fileURLToPath(new URL('../../../../../',import.meta.url)));
export const n15Available=spawnSync('git',['cat-file','-e','07846c835^{commit}'],{cwd:repositoryRoot,stdio:'ignore'}).status===0;
export const n15Prerequisite={skip:n15Available?false:'requires actual N15 Git artifact 07846c835, absent from history-free exports'};
export const sourceAtN15=(path:string)=>execFileSync('git',['show',`07846c835:${path}`],{cwd:repositoryRoot,encoding:'utf8'});
export const actor={principal_id:'owner',device_id:'prod-shaped-fixture'};
export const fixtureKeys={deepseek:'fixture-deepseek-key',opencode:'fixture-opencode-key',
  siliconflow:'fixture-siliconflow-key',dashscope:'fixture-dashscope-key'};
export const approval=JSON.parse(readFileSync(join(repositoryRoot,'deploy/cloud/model-settings-n16-approval.json'),'utf8'));
/** OpenCode Go endpoint selected by the migration approval contract. */
export const goEndpoint:string=approval.provider.base_url;

export function prodBaseline():ModelSnapshot {
  const snapshot=JSON.parse(sourceAtN15('deploy/cloud/model-settings-import.example.json')) as ModelSnapshot;
  const absent=new Set(['owner/visual.embedding','executor/executor.ocr.det','executor/executor.ocr.cls',
    'executor/executor.ocr.rec','owner/client.apple.wakeword','owner/client.glasses.wakeword']);
  snapshot.roles=snapshot.roles.filter(role=>!absent.has(`${role.profile}/${role.id}`));
  // The fixture vision provider represents a runtime-saved version 2 without session_affinity.
  snapshot.providers.push({id:'opencode-go-paios',display_name:'OpenCode Go',wire_protocol:'chat_completions',
    base_url:goEndpoint,credential_ref:'opencode'},
  {id:'dashscope-paios',display_name:'DashScope',wire_protocol:'chat_completions',
    base_url:'https://dashscope.aliyuncs.com/compatible-mode/v1',credential_ref:'dashscope'});
  const vision=(profile:string)=>snapshot.roles.find(role=>role.profile===profile&&role.id==='auxiliary.vision')!;
  Object.assign(vision('owner'),{provider_ref:'opencode-go-paios',model_id:'glm-5.3-flash',parameters:{max_output_tokens:8192},
    ordered_fallbacks:[{provider_ref:'dashscope-paios',model_id:'qwen3-vl-plus',parameters:{max_output_tokens:8192}}]});
  Object.assign(vision('workshop'),{provider_ref:'opencode-go-paios',model_id:'glm-5.3-flash',parameters:{max_output_tokens:8192}});
  return snapshot;
}

export async function advanceToRevisionFive(authority:ModelSettingsAuthority) {
  for(const max_output_tokens of [4096,6144,4096,8192]){
    const revision=authority.read().desired;
    const roles=['owner/brain','workshop/build.workshop'].map(key=>{
      const [profile,id]=key.split('/'),current=authority.readRevision(revision).snapshot.roles.find(role=>role.profile===profile&&role.id===id)!;
      return {...current,parameters:{...current.parameters,max_output_tokens}};
    });
    const draft=authority.draft(actor,{expected_revision:revision,roles});
    authority.commitDraft(actor,draft.draft_id,`prod-fixture-${revision+1}`);
    await authority.activateIdle('brain',true);await authority.activateIdle('build',true);
  }
}

/** The N15 consumers' actual values as the real readers emit them: image Mobilerun YAML, runtime.json, RapidOCR. */
export function n15Consumers(root:string) {
  const deepseek=join(root,'fake-deepseek-key'),siliconflow=join(root,'fake-siliconflow-key'),dashscope=join(root,'fake-dashscope-key');
  const fast=(temperature:number)=>({provider:'DeepSeek',model:'deepseek-flash',base_url:'https://api.deepseek.com',temperature,
    kwargs:{is_function_calling_model:true,additional_kwargs:{extra_body:{thinking:{type:'disabled'}}}},key_file:deepseek});
  return {
    phone:{source_file:'/opt/paios/integrations/connectors/phone_executor/mobilerun-config.example.yaml',profiles:{
      manager:fast(0.2),executor:fast(0.1),fast_agent:fast(0.2),app_opener:fast(0),structured_output:fast(0),
      thorough:{provider:'OpenAILike',model:'zai-org/GLM-5.3-Flash',base_url:'https://api.siliconflow.cn/v1',temperature:0.2,
        kwargs:{is_chat_model:true,api_key_file_env:'PAIOS_SILICONFLOW_KEY_FILE',additional_kwargs:{extra_body:{thinking_budget:1024}}},
        key_file:siliconflow}}},
    ocr:{source_file:'/opt/paios/integrations/connectors/phone_executor/payment_guard.py',models:Object.fromEntries(
      ([['det','PP-OCRv6_det_small.onnx'],['cls','ch_ppocr_mobile_v2.0_cls_mobile.onnx'],['rec','PP-OCRv6_rec_small.onnx']] as const)
        .map(([part,name])=>[part,{model_id:name,path:`/opt/paios-phone/rapidocr/models/${name}`,size:4096}]))},
    config:{visual:{embedding:{model:'qwen3-vl-embedding',endpoint:'https://dashscope.aliyuncs.com/compatible-mode/v1'}},
      voice_frontend:{model:'qwen3.8-omni-flash-realtime',voice:'Tina',endpoint:'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
        region:'cn-beijing',dialect:'nested-audio',transcription_model:'qwen3-asr-flash',key_file:dashscope,
        call:{model:'qwen3.8-omni-flash-realtime',voice:'longanlingxin',dialect:'nested-audio',transcription_model:'qwen3-asr-flash'}},
      tts:{model:'qwen-audio-3.0-tts-plus',voice:'longanlingxin',sample_rate:22050,
        endpoint:'wss://dashscope.aliyuncs.com/api-ws/v1/inference',key_file:dashscope}},
  };
}
export const readFixtureKey=(path:string)=>path.endsWith('fake-siliconflow-key')?fixtureKeys.siliconflow:
  path.endsWith('fake-dashscope-key')?fixtureKeys.dashscope:fixtureKeys.deepseek;

export function runningInput(authority:ModelSettingsAuthority,root:string,projections:{brain:unknown;build:unknown}) {
  const state=authority.read(),saved=authority.readRevision(state.desired);
  return {schema:'paios.running-model-settings.v1',consumers:'legacy',environment_id:authority.environment_id,expected_revision:state.desired,
    snapshot:saved.snapshot,versions:saved.versions,local_states:authority.localStates(),
    projections,legacy_projections:projections,...n15Consumers(root)};
}

const integrationSource='01-product-half-finished/backend/services/personal-aios-integration/src';
/** The exact N15 projection writer, as the N15 gateway runs it. */
export async function loadN15Projection(root:string) {
  const {mkdirSync,writeFileSync}=await import('node:fs');const {pathToFileURL}=await import('node:url');
  const source=join(root,'n15','src');mkdirSync(source,{recursive:true});
  for(const name of ['model-settings-projection.ts','model-settings-contract.ts'])
    writeFileSync(join(source,name),sourceAtN15(`${integrationSource}/${name}`));
  writeFileSync(join(source,'json.ts'),sourceAtN15('capability/contracts/json.ts'));
  writeFileSync(join(source,'contracts.ts'),"export {canonical,check,sha256} from './json.ts';\n");
  return import(pathToFileURL(join(source,'model-settings-projection.ts')).href) as Promise<{
    writeModelSettingsProjection:(authority:ModelSettingsAuthority,directory:string,profile:string,revision:number,group:'brain'|'build')=>unknown;
  }>;
}
/** The exact N15 authority: its integration source and contracts extracted from 07846c835. */
export async function loadN15Authority(root:string) {
  const {existsSync,symlinkSync}=await import('node:fs');const {pathToFileURL}=await import('node:url');
  const archive=execFileSync('git',['archive','--format=tar','07846c835',integrationSource,'capability/contracts/json.ts'],
    {cwd:repositoryRoot,maxBuffer:64*1024*1024});
  execFileSync('tar',['-xf','-','-C',root],{input:archive});
  const modules=join(repositoryRoot,'01-product-half-finished/backend/services/personal-aios-integration/node_modules');
  if(existsSync(modules)&&!existsSync(join(root,'node_modules')))symlinkSync(modules,join(root,'node_modules'),'dir');
  return import(pathToFileURL(join(root,integrationSource,'model-settings.ts')).href);
}
/** The candidate's bundled wake manifests, as the migration CLI reads them. */
export function bundledWake() {
  return Object.fromEntries([['client.apple.wakeword','apple/current-mac-source-20260930/clients/phase0/apple-native/VoiceWake/Sources/VoiceWake/Resources/kws/manifest.json'],
    ['client.glasses.wakeword','glasses-android/app/src/main/assets/kws/manifest.json']].map(([role,path])=>{
    const bytes=readFileSync(join(repositoryRoot,'01-product-half-finished',path!),'utf8');
    return [role,{id:JSON.parse(bytes).id,sha256:createHash('sha256').update(bytes).digest('hex')}];
  })) as Record<'client.apple.wakeword'|'client.glasses.wakeword',{id:string;sha256:string}>;
}

/** Production-shaped revision-five fixture data. */
export async function prodRevisionFive(root:string) {
  const directory=join(root,'owner'),projections=join(root,'projections');mkdirSync(projections,{recursive:true});
  const options={environment_id:'prod-shaped',master_key:Buffer.alloc(32,41),activate:async()=>{}};
  const authority=ModelSettingsAuthority.open(directory,options);
  authority.bootstrap(prodBaseline(),fixtureKeys);
  await advanceToRevisionFive(authority);
  const n15=await loadN15Projection(root);
  const running=runningInput(authority,root,{brain:n15.writeModelSettingsProjection(authority,projections,'owner',5,'brain'),
    build:n15.writeModelSettingsProjection(authority,projections,'workshop',5,'build')});
  return {authority,running,directory,options};
}
