import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {projectModelSettings,writeModelSettingsProjection,verifyModelSettingsRollback} from '../src/model-settings-projection.ts';
import {loadModelSettingsImport} from '../src/model-settings-import.ts';
import {migrateRunningModelSettings} from '../src/model-settings-migration.ts';
import {validateModelSnapshot} from '../src/model-settings-contract.ts';
import {legacyConsumerDifferences} from '../src/model-settings-consumers.ts';
import {prodRevisionFive,actor,advanceToRevisionFive,approval,bundledWake,goEndpoint,fixtureKeys,loadN15Authority,loadN15Projection,n15Consumers,n15Prerequisite,prodBaseline,readFixtureKey,runningInput} from './model-settings-prod-fixture.ts';

test('migration carries the approved provider header without replacing an owner-selected header',async()=>{
  for(const header of [undefined,'x-owner-session']){
    const root=mkdtempSync(join(tmpdir(),'model-settings-approved-header-'));
    const authority=ModelSettingsAuthority.open(join(root,'owner'),{environment_id:'test',master_key:Buffer.alloc(32,41),activate:async()=>{}});
    try{
      const snapshot=loadModelSettingsImport(new URL('../../../../../deploy/cloud/model-settings-import.example.json',import.meta.url));
      const provider=snapshot.providers.find(value=>value.id==='opencode-paios')!;
      if(header)provider.session_affinity=header;else delete provider.session_affinity;
      const absent=new Set(['visual.embedding','client.apple.wakeword','client.glasses.wakeword','executor.ocr.det','executor.ocr.cls','executor.ocr.rec']);
      snapshot.roles=snapshot.roles.filter(role=>!absent.has(role.id));
      for(const role of snapshot.roles.filter(role=>role.profile==='executor')){
        role.read_only=true;role.activation_boundary='read_only';
        if(role.id==='executor.thorough')role.provider_ref='executor-siliconflow';
      }
      authority.bootstrap(snapshot,fixtureKeys);
      const projections={brain:projectModelSettings(authority,'owner',1,'brain'),build:projectModelSettings(authority,'workshop',1,'build')};
      const running=runningInput(authority,root,projections);
      await migrateRunningModelSettings(authority,running as any,bundledWake(),approval,actor,{readKey:readFixtureKey});
      const selected=authority.resolve('test','owner','auxiliary.vision',authority.read().desired).provider!;
      assert.deepEqual(selected,{...provider,session_affinity:header??'x-opencode-session'});
    }finally{authority.close();rmSync(root,{recursive:true,force:true});}
  }
});

test('production-shaped migration preserves the approved session header on the route and shared provider',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-prod-continuity-'));
  const {authority,running}=await prodRevisionFive(root);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  const before=authority.readRevision(5).snapshot;
  assert.equal(before.providers.find(provider=>provider.id==='opencode-go-paios')!.session_affinity,undefined);
  const result=await migrateRunningModelSettings(authority,running as any,bundledWake(),approval,actor,{readKey:readFixtureKey});
  const revision=authority.read().desired,after=authority.readRevision(revision).snapshot;
  assert.equal(result.desired,revision);
  const resolve=(profile:string,role:string)=>authority.resolve(authority.environment_id,profile,role,revision);
  const thorough=resolve('executor','executor.thorough');
  assert.deepEqual({model:thorough.model_id,provider:thorough.provider!.id,base_url:thorough.provider!.base_url,ref:thorough.provider!.credential_ref,
    affinity:thorough.parameters.session_affinity,budget:thorough.parameters.extra_body,temperature:thorough.parameters.temperature},
  {model:'glm-5.3-flash',provider:'opencode-go-paios',base_url:goEndpoint,ref:'opencode',affinity:'x-opencode-session',
    budget:{thinking_budget:1024},temperature:0.2});
  // N16-DELTA-D-RR6-P2-01: one provider record per endpoint; the settings page shows one OpenCode Go.
  const onGo=(snapshot:typeof before)=>snapshot.providers.filter(provider=>provider.base_url===goEndpoint).map(provider=>provider.id).sort();
  assert.deepEqual(onGo(after),onGo(before),'the migration adds no second record for the OpenCode Go endpoint');
  assert.deepEqual(thorough.provider,{...before.providers.find(provider=>provider.id==='opencode-go-paios'),session_affinity:'x-opencode-session'});
  // Every saved non-executor role stays byte-equal.
  for(const role of before.roles.filter(role=>role.profile!=='executor'))
    assert.deepEqual(after.roles.find(value=>value.profile===role.profile&&value.id===role.id),role,`${role.profile}/${role.id}`);
  for(const [index,name] of ['manager','executor','fast_agent','app_opener','structured_output'].entries()){
    const route=resolve('executor',`executor.fast.${name}`);
    assert.deepEqual({model:route.model_id,base_url:route.provider!.base_url,temperature:route.parameters.temperature,thinking:route.parameters.thinking},
      {model:'deepseek-flash',base_url:'https://api.deepseek.com',temperature:[0.2,0.1,0.2,0,0][index],thinking:{enabled:false}});
  }
  assert.deepEqual([resolve('owner','call.qwen').model_id,resolve('owner','call.qwen').parameters.voice],['qwen3.8-omni-flash-realtime','longanlingxin']);
  assert.deepEqual([resolve('owner','voice.frontend').model_id,resolve('owner','voice.frontend').parameters.voice],['qwen3.8-omni-flash-realtime','Tina']);
  assert.deepEqual([resolve('owner','reply.tts').model_id,resolve('owner','reply.tts').parameters.voice,
    resolve('owner','reply.tts').parameters.extra_body?.sample_rate],['qwen-audio-3.0-tts-plus','longanlingxin',22050]);
  assert.ok(!after.roles.some(role=>role.id==='call.voice'),'OpenAI Live stays OFF');
});

test('an interrupted adoption commits nothing and a rerun completes once (N16-DELTA-D-RR3-P1-03)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-atomic-adoption-'));
  const {authority,running}=await prodRevisionFive(root);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  const table=(sql:string)=>createHash('sha256').update(JSON.stringify(authority.db.prepare(sql).all())).digest('hex');
  const before={revisions:table('SELECT revision,body FROM model_revisions ORDER BY revision'),
    keys:table('SELECT ref,version FROM model_credentials ORDER BY ref'),versions:table('SELECT * FROM model_credential_versions ORDER BY ref'),
    receipts:table('SELECT nonce FROM model_receipts ORDER BY nonce'),groups:table('SELECT * FROM model_groups ORDER BY name')};
  const commit=authority.commitDraft.bind(authority);
  authority.commitDraft=((source,id,nonce,fingerprint)=>{
    if(nonce==='n16-runtime-adoption-v1')throw Object.assign(Error('MODEL_SETTINGS_INJECTED_FAILURE'),{code:'MODEL_SETTINGS_INJECTED_FAILURE'});
    return commit(source,id,nonce,fingerprint);
  }) as typeof authority.commitDraft;
  // A voice key that is not yet in the vault makes the adoption import a credential version as well.
  const readKey=(path:string)=>path.endsWith('fake-dashscope-key')?'fixture-new-voice-key':readFixtureKey(path);
  const run=()=>migrateRunningModelSettings(authority,running as any,bundledWake(),approval,actor,{readKey});
  await assert.rejects(run(),/MODEL_SETTINGS_INJECTED_FAILURE/);
  assert.deepEqual({revisions:table('SELECT revision,body FROM model_revisions ORDER BY revision'),
    keys:table('SELECT ref,version FROM model_credentials ORDER BY ref'),versions:table('SELECT * FROM model_credential_versions ORDER BY ref'),
    receipts:table('SELECT nonce FROM model_receipts ORDER BY nonce'),groups:table('SELECT * FROM model_groups ORDER BY name')},before,
  'the old release sees revision five with no key, executor or receipt from the interrupted run');
  authority.commitDraft=commit;
  const completed=await run();
  assert.equal(completed.desired,8,'one key, the executor routes and the resources: three revisions in one commit');
  assert.ok(authority.db.prepare("SELECT 1 FROM model_credentials WHERE ref='migration-5-1'").get());
  assert.ok(authority.committedReceipt(actor,'n16-runtime-adoption-v1'));
  // The completion receipt is the durable proof; a stale capture cannot replay over the adopted revision.
  await assert.rejects(run(),/MODEL_SETTINGS_RUNNING_SOURCE_MISMATCH/);
  assert.equal(authority.read().desired,completed.desired);
});

test('after a rollback the real N15 authority reads and saves ordinary settings; re-upgrade keeps its edit (N16-DELTA-D-RR3-P1-01)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-n15-writes-'));
  const {authority,running,directory,options}=await prodRevisionFive(root);
  let n16:ModelSettingsAuthority|undefined=authority,n15:any;
  t.after(()=>{n16?.close();n15?.close();rmSync(root,{recursive:true,force:true});});
  const adopted=await migrateRunningModelSettings(authority,running as any,bundledWake(),approval,actor,{readKey:readFixtureKey});
  for(const group of ['brain','build'] as const)await authority.activateIdle(group,true);
  authority.close();n16=undefined;
  const {ModelSettingsAuthority:N15Authority}=await loadN15Authority(root);
  n15=N15Authority.open(directory,options);
  const state=n15.read();
  assert.equal(state.desired,adopted.desired);
  const brain=state.roles.find((role:any)=>role.profile==='owner'&&role.id==='brain');
  const draft=n15.draft(actor,{expected_revision:state.desired,roles:[{...brain,parameters:{...brain.parameters,max_output_tokens:6000}}]});
  n15.commitDraft(actor,draft.draft_id,'n15-after-rollback');
  assert.ok(!state.roles.some((role:any)=>['call.qwen','voice.frontend','reply.tts','visual.embedding','client.apple.wakeword'].includes(role.id)),
    'N15 never sees N16-only roles');
  assert.equal((await n15.activateIdle('brain',true)).status,'effective');
  const n15Revision=n15.read().desired;n15.close();n15=undefined;
  n16=ModelSettingsAuthority.open(directory,options);
  const merged=n16.readRevision(n15Revision).snapshot;
  validateModelSnapshot(merged);
  const resolve=(profile:string,role:string)=>n16!.resolve(n16!.environment_id,profile,role,n15Revision);
  assert.equal(resolve('owner','brain').parameters.max_output_tokens,6000,'the N15-era edit is kept');
  assert.equal(resolve('executor','executor.thorough').model_id,'glm-5.3-flash');
  assert.equal(resolve('owner','call.qwen').parameters.voice,'longanlingxin');
  assert.equal(n16.credential({environment_id:n16.environment_id,profile:'owner',revision:n15Revision,
    handle:resolve('owner','reply.tts').credential_handle!}),fixtureKeys.dashscope,'N16-only roles keep their credential version');
  assert.deepEqual(merged.roles.map(role=>`${role.profile}/${role.id}`),
    n16.readRevision(adopted.desired).snapshot.roles.map(role=>`${role.profile}/${role.id}`),'saved order is kept');
});

test('rollback lists exactly the saved choices that N15 consumers will not use (N16-DELTA-D-RR3-P0-02)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-rollback-differences-'));
  const {authority,running}=await prodRevisionFive(root);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  const consumers=n15Consumers(root);
  assert.deepEqual(legacyConsumerDifferences(authority,consumers).map(item=>[item.role,item.saved===null]),[
    ['executor/executor.thorough',false],['executor/executor.ocr.det',true],['executor/executor.ocr.cls',true],['executor/executor.ocr.rec',true],
    ['owner/call.qwen',true],['owner/voice.frontend',true],['owner/reply.tts',true],['owner/visual.embedding',true]],
  'before the migration the read-only mirror differs and every unadopted consumer is listed');
  await migrateRunningModelSettings(authority,running as any,bundledWake(),approval,actor,{readKey:readFixtureKey});
  const atSwitch=legacyConsumerDifferences(authority,consumers);
  assert.deepEqual(atSwitch,[{role:'executor/executor.thorough',consumer:'phone executor (N15 image Mobilerun YAML)',
    saved:{base_url:goEndpoint,model_id:'glm-5.3-flash',parameters:{temperature:0.2,extra_body:{thinking_budget:1024},session_affinity:'x-opencode-session'}},
    effective:{base_url:'https://api.siliconflow.cn/v1',model_id:'zai-org/GLM-5.3-Flash',parameters:{temperature:0.2,extra_body:{thinking_budget:1024}}}}],
  'at the N16 switch only the approved thorough tier differs');
  const revision=authority.read().desired,tts=authority.readRevision(revision).snapshot.roles.find(role=>role.id==='reply.tts')!;
  const draft=authority.draft(actor,{expected_revision:revision,roles:[{...tts,parameters:{...tts.parameters,voice:'Cherry'}}]});
  authority.commitDraft(actor,draft.draft_id,'owner-voice-change');
  assert.deepEqual(legacyConsumerDifferences(authority,consumers).map(item=>[item.role,(item.saved as any).voice,(item.effective as any).voice]),
    [['executor/executor.thorough',undefined,undefined],['owner/reply.tts','Cherry','longanlingxin']]);
  // N16-DELTA-D-RR6-P0-01: an N16-only parameter on brain is split per parameter. N15 keeps brain and every role
  // inheriting it on the same model; the list shows only the parameter N15 will not send.
  const next=authority.read().desired,brain=authority.readRevision(next).snapshot.roles.find(role=>role.profile==='owner'&&role.id==='brain')!;
  const brainDraft=authority.draft(actor,{expected_revision:next,roles:[{...brain,parameters:{...brain.parameters,extra_body:{top_k:20}}}]});
  authority.commitDraft(actor,brainDraft.draft_id,'owner-brain-extra-body');
  assert.deepEqual(legacyConsumerDifferences(authority,consumers).filter(item=>item.consumer.startsWith('N15 authority')),
    [{role:'owner/brain',consumer:'N15 authority (base record only)',saved:{n16_parameters:['extra_body']},effective:{n16_parameters:[]}}]);
});

test('the positive parameter contract covers production call voice and reply TTS per protocol',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-voice-contract-'));
  const {authority,running}=await prodRevisionFive(root);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  await migrateRunningModelSettings(authority,running as any,bundledWake(),approval,actor,{readKey:readFixtureKey});
  const snapshot=authority.readRevision(authority.read().desired).snapshot;
  assert.doesNotThrow(()=>validateModelSnapshot(snapshot),'production call voice (longanlingxin), frontend (Tina) and TTS pass');
  for(const path of ['../../../../../deploy/cloud/model-settings-import.example.json','../../../../../deploy/mac-product/model-settings-import.example.json'])
    assert.doesNotThrow(()=>validateModelSnapshot(JSON.parse(readFileSync(new URL(path,import.meta.url),'utf8'))));
  const variant=(id:string,change:(parameters:any)=>void)=>{const copy=structuredClone(snapshot);
    change(copy.roles.find(role=>role.profile==='owner'&&role.id===id)!.parameters);return copy;};
  const refused=(copy:typeof snapshot,code:RegExp)=>assert.throws(()=>validateModelSnapshot(copy),code);
  refused(variant('call.qwen',value=>{value.extra_body={dialect:'bogus'};}),/MODEL_SETTINGS_EXTRA_BODY_INVALID/);
  refused(variant('call.qwen',value=>{value.extra_body={api_token:'x'};}),/MODEL_SETTINGS_EXTRA_BODY_INVALID/);
  refused(variant('reply.tts',value=>{value.extra_body.sample_rate='22050';}),/MODEL_SETTINGS_EXTRA_BODY_INVALID/);
  refused(variant('reply.tts',value=>{delete value.extra_body.sample_rate;}),/MODEL_SETTINGS_EXTRA_BODY_INVALID/);
  refused(variant('voice.frontend',value=>{value.voice='bad voice!';}),/MODEL_SETTINGS_VOICE_INVALID/);
  const live=structuredClone(snapshot);
  live.providers.push({id:'live',display_name:'Live',wire_protocol:'openai_live',base_url:'https://live.invalid/v1',credential_ref:'live'});
  live.roles.push({id:'call.voice',profile:'owner',provider_ref:'live',model_id:'gpt-live-1',parameters:{voice:'longanlingxin'},
    ordered_fallbacks:[],activation_boundary:'brain_idle'});
  assert.doesNotThrow(()=>validateModelSnapshot(live),'OpenAI Live accepts an unlisted non-empty voice');
});

test('stored-integrity checks N15 v1 and N16 v2 projections by their own layout and covers the N16-only record',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-integrity-layout-'));
  const {authority,running,directory,options}=await prodRevisionFive(root);
  let reopened:ModelSettingsAuthority|undefined;
  t.after(()=>{authority.close();reopened?.close();rmSync(root,{recursive:true,force:true});});
  await migrateRunningModelSettings(authority,running as any,bundledWake(),approval,actor,{readKey:readFixtureKey});
  for(const group of ['brain','build'] as const)await authority.activateIdle(group,true);
  const projections=join(root,'projections'),state=authority.read(),n15=await loadN15Projection(join(root,'legacy-writer'));
  for(const [profile,group] of [['owner','brain'],['workshop','build']] as const){
    writeModelSettingsProjection(authority,projections,profile,state.groups[group].effective,group,true);
    n15.writeModelSettingsProjection(authority,projections,profile,state.groups[group].effective,group);
  }
  authority.close();
  reopened=ModelSettingsAuthority.open(directory,{...options,projection_dir:projections});
  assert.equal(reopened.read().integrity,undefined,'N15 revisions/ and N16 revisions-v2/ files are both valid for their writer');
  assert.equal(reopened.read().groups.brain.status,'effective');
  const desired=reopened.read().desired;reopened.close();reopened=undefined;
  // A credential container smuggled into the N16-only record is quarantined like any stored object.
  const db=new DatabaseSync(join(directory,'model-settings.sqlite3'));
  const row=db.prepare('SELECT body FROM model_revision_extensions WHERE revision=?').get(desired) as {body:string};
  const extension=JSON.parse(row.body);extension.roles.find((role:any)=>role.id==='call.qwen').parameters.extra_body={api_token:'synthetic-only'};
  db.prepare('UPDATE model_revision_extensions SET body=? WHERE revision=?').run(JSON.stringify(extension),desired);db.close();
  reopened=ModelSettingsAuthority.open(directory,{...options,projection_dir:projections});
  const objects=(reopened.read().integrity?.objects??[]) as Array<{kind:string;object_id:string}>;
  assert.ok(objects.some(item=>item.kind==='revision'&&item.object_id===String(desired)));
  assert.ok(!JSON.stringify(reopened.read()).includes('synthetic-only'));
  // N16-DELTA-D-RR6-P2-02: the shared rows keep a legal shape with the value neutralized; the original is encrypted.
  for(const table of ['model_revision_extensions','model_revisions']){
    const body=String(reopened.db.prepare(`SELECT body FROM ${table} WHERE revision=?`).get(desired)!.body);
    assert.ok(!body.includes('synthetic-only')&&!body.includes('quarantined'));JSON.parse(body);
  }
  assert.equal(reopened.readRevision(desired).snapshot.roles.find(role=>role.id==='call.qwen')!.parameters.extra_body,undefined);
  assert.equal(reopened.read().groups.brain.status,'effective','quarantine never stops a group');
});

test('end to end: brain top_p in N16, rollback keeps N15 whole, N15 undo to 5, re-upgrade without quarantine re-adopts the phone executor and OCR (N16-DELTA-D-RR6-P0-01, P1-01)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-settings-rr6-e2e-'));
  const {authority,running,directory,options}=await prodRevisionFive(root);
  let n16:ModelSettingsAuthority|undefined=authority,n15:any;
  t.after(()=>{n16?.close();n15?.close();rmSync(root,{recursive:true,force:true});});
  const projections=join(root,'projections');
  // 1. The production-shaped revision 5 through the real migration.
  await migrateRunningModelSettings(authority,running as any,bundledWake(),approval,actor,{readKey:readFixtureKey});
  for(const group of ['brain','build'] as const)await authority.activateIdle(group,true);
  // 2. In N16 the owner adds top_p to brain.
  const adopted=authority.read().desired,brain=authority.readRevision(adopted).snapshot.roles.find(role=>role.profile==='owner'&&role.id==='brain')!;
  const draft=authority.draft(actor,{expected_revision:adopted,roles:[{...brain,parameters:{...brain.parameters,extra_body:{top_p:0.9}}}]});
  authority.commitDraft(actor,draft.draft_id,'owner-brain-top-p');await authority.activateIdle('brain',true);
  const withTopP=authority.read().desired;
  // 3. Roll back: the check runs the real N15 authority and writer on the same database.
  mkdirSync(join(root,'n15-authority'));
  const writer=await loadN15Projection(join(root,'n15-writer')),{ModelSettingsAuthority:N15Authority}=await loadN15Authority(join(root,'n15-authority'));
  const preflight=verifyModelSettingsRollback(authority,projections,{...writer,ModelSettingsAuthority:N15Authority},{directory,...options});
  assert.equal(preflight.desired,withTopP);
  // Every role N16 has on brain's route: the fixture's inheriting roles (call.intent, the auxiliary tasks, cron).
  const dependents=authority.readRevision(withTopP).snapshot.roles.filter(role=>role.profile==='owner'&&role.inherit_from==='brain').map(role=>role.id);
  authority.close();n16=undefined;
  n15=N15Authority.open(directory,options);
  const seen=n15.read();
  assert.ok(seen.roles.some((role:any)=>role.profile==='owner'&&role.id==='brain'),'N15 sees brain');
  const inheriting=seen.roles.filter((role:any)=>role.profile==='owner'&&role.inherit_from==='brain').map((role:any)=>role.id);
  assert.deepEqual(inheriting,dependents,'N15 sees brain and every role inheriting it');
  assert.equal(inheriting.length,18,'the fixture has 18 roles inheriting brain');
  const projection=writer.writeModelSettingsProjection(n15,join(root,'n15-projections'),'owner',seen.desired,'brain') as any;
  assert.equal(projection.configured,true);assert.notEqual(projection.config.model.enabled,false);
  assert.equal(projection.config.model.default,brain.model_id,'N15 runs the same brain model, without the N16-only parameter');
  // 4. In N15 the owner undoes to revision 5.
  const undo=n15.draft(actor,{action:'undo',expected_revision:seen.desired,revision:5});
  n15.commitDraft(actor,undo.draft_id,'n15-undo-to-5');
  for(const group of ['brain','build'] as const)assert.equal((await n15.activateIdle(group,true)).status,'effective');
  const undone=n15.read().desired;
  // The switch captures the running N15 consumers' projections from the N15 reader, as it does on every upgrade.
  const groups=n15.read().groups;
  const legacyProjections={brain:writer.writeModelSettingsProjection(n15,join(root,'n15-capture'),'owner',groups.brain.effective,'brain'),
    build:writer.writeModelSettingsProjection(n15,join(root,'n15-capture'),'workshop',groups.build.effective,'build')};
  n15.close();n15=undefined;
  // 5. Re-upgrade: no quarantine; the differences list names what N15 changed and what N15 does not send.
  n16=ModelSettingsAuthority.open(directory,{...options,projection_dir:projections});
  assert.equal(n16.read().integrity,undefined,'legal N15 writes are never quarantined: '+JSON.stringify(n16.read().integrity));
  assert.equal(n16.read().desired,undone);
  const resolve=(profile:string,role:string)=>n16!.resolve(n16!.environment_id,profile,role,undone);
  assert.equal(resolve('executor','executor.thorough').model_id,'zai-org/GLM-5.3-Flash','the base N15 restored wins');
  assert.deepEqual(resolve('owner','brain').parameters.extra_body,{top_p:0.9},'an N16-only parameter on an unchanged route stays');
  assert.equal(resolve('owner','call.qwen').parameters.voice,'longanlingxin','N16-only roles stay');
  assert.doesNotThrow(()=>validateModelSnapshot(n16!.readRevision(undone).snapshot));
  // Before the re-upgrade's migration: the undo restored N15's read-only phone mirror and removed the OCR roles.
  assert.throws(()=>n16!.executorModels('fast'),/MODEL_SETTINGS_EXECUTOR_UPGRADE_REQUIRED/);
  const differences=legacyConsumerDifferences(n16,n15Consumers(root));
  // The same undo removed the adopted OCR roles from the base N15 writes, so the list names them too.
  assert.deepEqual(differences.filter(item=>!item.consumer.startsWith('phone executor')).map(item=>[item.role,item.consumer,item.saved===null]),[
    ['executor/executor.ocr.det','phone OCR (installed RapidOCR)',true],['executor/executor.ocr.cls','phone OCR (installed RapidOCR)',true],
    ['executor/executor.ocr.rec','phone OCR (installed RapidOCR)',true],['owner/brain','N15 authority (base record only)',false],
    ['executor/executor.thorough','N16 overlay overridden by an N15 change',false]]);
  // 6. Re-upgrade re-adopts from the freshly captured N15 consumers: executor and OCR work again.
  const readopted=await migrateRunningModelSettings(n16,runningInput(n16,root,legacyProjections) as any,bundledWake(),approval,actor,{readKey:readFixtureKey});
  assert.equal((readopted as any).already_adopted,undefined,'the undone adoption is adopted again');
  for(const group of ['brain','build'] as const)assert.equal((await n16.activateIdle(group,true)).status,'effective');
  const phone=n16.executorModels('fast'),thorough=n16.executorModels('thorough');
  assert.deepEqual(Object.values(phone.ocr).map(route=>route.model_id),
    ['PP-OCRv6_det_small.onnx','ch_ppocr_mobile_v2.0_cls_mobile.onnx','PP-OCRv6_rec_small.onnx']);
  assert.equal(phone.roles.manager!.model_id,'deepseek-flash');assert.equal(thorough.roles.manager!.model_id,'glm-5.3-flash');
  assert.deepEqual(n16.resolve(n16.environment_id,'owner','brain',n16.read().desired).parameters.extra_body,{top_p:0.9});
  assert.equal(n16.read().integrity,undefined);
});
