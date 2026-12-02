import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,statSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {loadModelSettingsImport} from '../src/model-settings-import.ts';
import {projectModelSettings,writeModelSettingsProjection} from '../src/model-settings-projection.ts';
import {auxiliaryModelRoles} from '../src/model-settings-contract.ts';

const fixture=new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url);
test('explicit import keeps approved routes and complete source role registration',()=>{
  const snapshot=loadModelSettingsImport(fixture);
  assert.equal(snapshot.roles.find(role=>role.profile==='owner'&&role.id==='brain')?.model_id,'deepseek-flash');
  assert.equal(snapshot.roles.find(role=>role.profile==='owner'&&role.id==='delegation')?.model_id,'deepseek-v4.1-flash');
  assert.deepEqual(snapshot.roles.find(role=>role.profile==='builder'&&role.id==='auxiliary.compression'),{
    id:'auxiliary.compression',profile:'builder',provider_ref:'paios-builder',model_id:'deepseek-v4.1-flash',
    parameters:{},ordered_fallbacks:[],activation_boundary:'build_idle'});
  const executor=snapshot.roles.filter(role=>role.profile==='executor');
  assert.equal(executor.filter(role=>!role.id.startsWith('executor.ocr.')).length,6);
  assert.deepEqual(executor.filter(role=>role.id.startsWith('executor.ocr.')).map(role=>role.id),
    ['executor.ocr.det','executor.ocr.cls','executor.ocr.rec']);
  assert.ok(snapshot.roles.filter(role=>role.profile==='executor').every(role=>!role.read_only&&role.activation_boundary==='brain_idle'));
  assert.ok(snapshot.roles.filter(role=>role.profile==='local').every(role=>role.read_only));
  assert.notEqual(snapshot.roles.find(role=>role.profile==='executor'&&role.id==='executor.fast.manager')?.provider_ref,
    snapshot.roles.find(role=>role.profile==='owner'&&role.id==='brain')?.provider_ref);
});
test('a staging profile disables every absent native task instead of inheriting the brain route',()=>{
  const directory=mkdtempSync(join(tmpdir(),'model-stage-roles-'));
  const authority=ModelSettingsAuthority.open(directory,{environment_id:'staging-fixture',master_key:Buffer.alloc(32,7)});
  try{
    authority.bootstrap({providers:[{id:'stage',display_name:'Stage',wire_protocol:'chat_completions',
      base_url:'https://stage.example/v1',credential_ref:'stage'}],roles:[{id:'brain',profile:'owner',provider_ref:'stage',model_id:'stage-model',
      parameters:{context_limit:262144,max_output_tokens:16},ordered_fallbacks:[],activation_boundary:'brain_idle'}]}, {stage:'fake-stage-key'});
    const projection=projectModelSettings(authority,'owner',1,'brain');
    const config=projection.config as Record<string,any>;
    assert.equal(projection.configured,true);
    assert.equal(config.delegation.enabled,false);
    assert.equal(config.cron.enabled,false);
    for(const role of auxiliaryModelRoles)assert.equal(config.auxiliary[role].enabled,false);
    assert.deepEqual(Object.keys(config.providers),['stage']);
  }finally{authority.close();rmSync(directory,{recursive:true,force:true});}
});
test('operator import CLI reads keys only from stdin and exports redacted projections',()=>{
  const directory=mkdtempSync(join(tmpdir(),'model-import-cli-'));
  try{
    const master=join(directory,'master.key');writeFileSync(master,Buffer.alloc(32,5),{mode:0o600});
    const cli=new URL('../../../../../deploy/cloud/model-settings-project.ts',import.meta.url);
    const snapshot=loadModelSettingsImport(fixture);
    snapshot.providers.push({id:'legacy-voice',display_name:'Voice',wire_protocol:'dashscope_realtime',
      base_url:'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',credential_ref:'dashscope',region:'cn-beijing'});
    snapshot.roles.push({id:'voice.frontend',profile:'owner',provider_ref:'legacy-voice',model_id:'voice-model',
      parameters:{voice:'Tina',extra_body:{dialect:'nested-audio',transcription_model:'asr'}},ordered_fallbacks:[],activation_boundary:'brain_idle'});
    snapshot.roles.push({...snapshot.roles.at(-1)!,id:'call.qwen'});
    const importFile=join(directory,'legacy-voice.json');writeFileSync(importFile,JSON.stringify(snapshot));
    const result=spawnSync(process.execPath,[cli.pathname,'--directory',join(directory,'db'),'--master',master,
      '--environment','staging-fixture','--output',join(directory,'output'),'--profile','owner','--revision','1',
      '--group','brain','--import',importFile,'--keys-stdin'],{encoding:'utf8',
      input:JSON.stringify({deepseek:'fake-deepseek-key',opencode:'fake-opencode-key',siliconflow:'fake-siliconflow-key',dashscope:'fake-dashscope-key'})});
    assert.equal(result.status,0,result.stderr);
    assert.ok(!result.stdout.includes('fake-')&&!result.stderr.includes('fake-'));
    assert.equal(JSON.parse(result.stdout).published,false);
    const revision=join(directory,'output/revisions-v5/1/owner.json');
    assert.throws(()=>statSync(join(directory,'output/revisions/1/owner.json')),
      'N16 leaves the N15 immutable namespace for the actual N15 reader');
    assert.equal(statSync(revision).mode&0o777,0o400);
    assert.ok(!readFileSync(revision,'utf8').includes('fake-'));
  }finally{rmSync(directory,{recursive:true,force:true});}
});
test('authority projections preserve imported native facts and prepare immutable revisions before publish',()=>{
  const directory=mkdtempSync(join(tmpdir(),'model-import-'));
  const authority=ModelSettingsAuthority.open(directory,{environment_id:'production',master_key:Buffer.alloc(32,7)});
  try{
    const snapshot=loadModelSettingsImport(fixture);
    authority.bootstrap(snapshot,{'deepseek':'fake-deepseek-key','opencode':'fake-opencode-key','siliconflow':'fake-siliconflow-key','dashscope':'fake-dashscope-key'});
    const expected=JSON.parse(readFileSync(new URL('./fixtures/model-settings-native-import.json',import.meta.url),'utf8'));
    for(const [profile,group] of [['owner','brain'],['workshop','build'],['builder','build']] as const){
      const projection=projectModelSettings(authority,profile,1,group);
      const config=structuredClone(projection.config) as Record<string,any>;
      for(const role of snapshot.roles.filter(role=>role.profile===profile&&role.inherit_from)){
        const row=role.id==='cron'?config.cron:role.id==='build.repair'?config.workshop.repair:
          config.auxiliary[role.id==='call.intent'?'call_intent':role.id.slice(10)];
        if(!row)continue;
        const field=role.id==='cron'||role.id==='build.repair'?'fallback_providers':'fallback_chain';
        assert.deepEqual(row[field].map(({provider,model}:{provider:string;model:string})=>({provider,model})),
          config.fallback_providers.map(({provider,model}:{provider:string;model:string})=>({provider,model})));
        const original=role.id==='cron'?expected[profile].cron:role.id==='build.repair'?expected[profile].workshop.repair:
          expected[profile].auxiliary[role.id==='call.intent'?'call_intent':role.id.slice(10)];
        row[field]=original[field];
        assert.deepEqual(authority.resolve('production',profile,role.id,1).parameters,role.parameters);
        for(const value of [row,original]){delete value.context_length;delete value.extra_body;delete value.request_overrides;}
      }
      const scrub=(value:any):any=>Array.isArray(value)?value.map(scrub):value&&typeof value==='object'?
        Object.fromEntries(Object.entries(value).filter(([key])=>key!=='key_env').map(([key,item])=>[key,scrub(item)])):value;
      assert.deepEqual(scrub(config),expected[profile]);
      assert.equal(projection.configured,true);
      if(profile==='builder'){
        assert.deepEqual(authority.resolve('production','builder','auxiliary.compression',1).parameters,{});
        assert.deepEqual(config.auxiliary.compression.extra_body,{});
        assert.deepEqual(config.auxiliary.compression.fallback_chain,[]);
        assert.equal(config.auxiliary.compression.context_length,undefined);
        assert.equal(config.model.request_overrides.max_tokens,8192);
      }
      assert.ok(!JSON.stringify(projection).includes('fake-'));
      assert.equal(new Set(projection.credentials.map(value=>value.name)).size,projection.credentials.length);
    }
    writeModelSettingsProjection(authority,join(directory,'exports'),'owner',1,'brain',false);
    assert.throws(()=>readFileSync(join(directory,'exports/current.json')));
    writeModelSettingsProjection(authority,join(directory,'exports'),'owner',1,'brain',true);
    assert.equal(JSON.parse(readFileSync(join(directory,'exports/current.json'),'utf8')).revision,1);
    const actor={principal_id:'owner',device_id:'phone'};
    const changed={...snapshot.providers.find(provider=>provider.id==='deepseek-paios')!,base_url:'https://edited.example/v1'};
    const draft=authority.draft(actor,{expected_revision:1,providers:[changed]});
    assert.equal(authority.getDraft(actor,draft.draft_id).snapshot.providers.find(provider=>provider.id===changed.id)?.base_url,
      'https://edited.example/v1');
    assert.equal(authority.resolve('production','executor','executor.fast.manager',1).provider?.base_url,'https://api.deepseek.com');
  }finally{authority.close();rmSync(directory,{recursive:true,force:true});}
});

for(const [profile,group] of [['owner','brain'],['workshop','build'],['builder','build']] as const)
for(const review of ['absent','enabled','disabled'] as const)test(`complete managed policy: ${profile}/${review}`,()=>{
  const directory=mkdtempSync(join(tmpdir(),'model-policy-'));
  const authority=ModelSettingsAuthority.open(directory,{environment_id:'test',master_key:Buffer.alloc(32,7)});
  try{
    const main={id:group==='brain'?'brain':'build.workshop',profile,provider_ref:'local',model_id:'fixture',
      parameters:{context_limit:262144,max_output_tokens:16},ordered_fallbacks:[],activation_boundary:group==='brain'?'brain_idle' as const:'build_idle' as const};
    authority.bootstrap({providers:[{id:'local',display_name:'Fixture',wire_protocol:'chat_completions',base_url:'https://fixture.invalid/v1',credential_ref:null}],
      roles:[main,...(review==='absent'?[]:[{...main,id:'auxiliary.background_review',disabled:review==='disabled'}])]});
    const config=projectModelSettings(authority,profile,1,group).config as Record<string,any>;
    assert.deepEqual(config.cron.failure_delivery,{personal_aios:'raw_always'});
    assert.equal(config.cron.wrap_response,false);
    assert.deepEqual(config.cron.allowed_scripts,['personal-aios-reminder.py','personal-aios-task.py']);
    assert.equal(config.auxiliary.background_review.include_delegated,true);
    assert.equal(config.auxiliary.background_review.enabled===false,review!=='enabled');
    if(review==='enabled')assert.equal(config.auxiliary.background_review.model,'fixture');
  }finally{authority.close();rmSync(directory,{recursive:true,force:true});}
});
