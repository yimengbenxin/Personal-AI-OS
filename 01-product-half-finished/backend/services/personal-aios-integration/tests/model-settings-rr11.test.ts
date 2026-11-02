import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {quarantineGate} from '../src/model-settings-integrity.ts';
import {migrateRunningModelSettings} from '../src/model-settings-migration.ts';
import {writeModelSettingsProjection} from '../src/model-settings-projection.ts';
import {actor,approval,bundledWake,loadN15Authority,loadN15Projection,n15Prerequisite,prodRevisionFive,readFixtureKey,runningInput} from './model-settings-prod-fixture.ts';

/** Rereview-11 flows on the production-shaped revision five, with the real N15 authority and writer (synthetic keys only). */
async function migrated(root:string) {
  const fixture=await prodRevisionFive(root);
  await migrateRunningModelSettings(fixture.authority,fixture.running as any,bundledWake(),approval,actor,{readKey:readFixtureKey});
  for(const group of ['brain','build'] as const)await fixture.authority.activateIdle(group,true);
  return fixture;
}
const role=(authority:ModelSettingsAuthority,profile:string,id:string)=>
  authority.readRevision(authority.read().desired).snapshot.roles.find(value=>value.profile===profile&&value.id===id)!;

test('probe A: a legal extra_body on a role inheriting brain is never quarantined; an illegal key still is (N16-DELTA-D-RR11-P1-01)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'rr11-a-'));
  const {authority,directory,options}=await migrated(root);let n16:ModelSettingsAuthority|undefined;
  t.after(()=>{authority.close();n16?.close();rmSync(root,{recursive:true,force:true});});
  const compression=role(authority,'owner','auxiliary.compression');
  assert.equal(compression.inherit_from,'brain');
  const draft=authority.draft(actor,{expected_revision:authority.read().desired,
    roles:[{...compression,parameters:{...compression.parameters,extra_body:{top_p:0.5}}}]});
  authority.commitDraft(actor,draft.draft_id,'rr11-a-top-p');await authority.activateIdle('brain',true);
  const saved=authority.read().desired;authority.close();
  n16=ModelSettingsAuthority.open(directory,options);
  assert.equal(n16.read().integrity,undefined,'a legal N16 write is never quarantined: '+JSON.stringify(n16.read().integrity));
  assert.deepEqual(n16.resolve(n16.environment_id,'owner','auxiliary.compression',saved).parameters.extra_body,{top_p:0.5});
  assert.deepEqual(quarantineGate(n16.read()),[],'the next switch is not blocked');
  n16.close();n16=undefined;
  // The root role's protocol contract still applies: a key it does not allow is a violation on the inheriting role.
  const db=new DatabaseSync(join(directory,'model-settings.sqlite3'));
  const row=JSON.parse(String(db.prepare('SELECT body FROM model_revision_extensions WHERE revision=?').get(saved)!.body));
  row.overlay['owner/auxiliary.compression'].parameters.extra_body.api_token='synthetic-only';
  db.prepare('UPDATE model_revision_extensions SET body=? WHERE revision=?').run(JSON.stringify(row),saved);db.close();
  n16=ModelSettingsAuthority.open(directory,options);
  const objects=n16.read().integrity!.objects as Array<{kind:string;object_id:string;code:string;paths:string}>;
  assert.deepEqual(objects.filter(item=>item.kind==='revision').map(item=>[item.object_id,item.code]),[[String(saved),'MODEL_SETTINGS_EXTRA_BODY_INVALID']]);
  assert.ok(!JSON.stringify(n16.read()).includes('synthetic-only'));
  assert.equal(n16.resolve(n16.environment_id,'owner','auxiliary.compression',saved).parameters.extra_body,undefined);
});

/**
 * Roll back to the real N15, let the owner act there (undo to 5, then any N15 write), and capture what the switch
 * captures: the N15 writer's projections of each group's effective revision. Returns the reopened N16 authority.
 */
async function rollBackAndAct(root:string,fixture:Awaited<ReturnType<typeof migrated>>,act:(n15:any)=>void) {
  const {authority,directory,options}=fixture;authority.close();mkdirSync(join(root,'n15-authority'));
  const writer=await loadN15Projection(join(root,'writer')),n15=(await loadN15Authority(join(root,'n15-authority'))).ModelSettingsAuthority.open(directory,options);
  try{
    const undo=n15.draft(actor,{action:'undo',expected_revision:n15.read().desired,revision:5});
    n15.commitDraft(actor,undo.draft_id,'rr11-n15-undo-to-5');act(n15);
    for(const group of ['brain','build'] as const)assert.equal((await n15.activateIdle(group,true)).status,'effective');
    const groups=n15.read().groups;
    return {legacy:{brain:writer.writeModelSettingsProjection(n15,join(root,'capture'),'owner',groups.brain.effective,'brain'),
      build:writer.writeModelSettingsProjection(n15,join(root,'capture'),'workshop',groups.build.effective,'build')},
      n16:()=>ModelSettingsAuthority.open(directory,options)};
  }finally{n15.close();}
}

test('probe B: N16 voice change, rollback, N15 undo to 5, re-upgrade succeeds with N15\'s voice and lists the replaced choice (N16-DELTA-D-RR11-P1-02)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'rr11-b-'));
  const fixture=await migrated(root);let n16:ModelSettingsAuthority|undefined;
  t.after(()=>{fixture.authority.close();n16?.close();rmSync(root,{recursive:true,force:true});});
  const call=role(fixture.authority,'owner','call.qwen');
  const draft=fixture.authority.draft(actor,{expected_revision:fixture.authority.read().desired,roles:[{...call,parameters:{...call.parameters,voice:'Cherry'}}]});
  fixture.authority.commitDraft(actor,draft.draft_id,'rr11-b-voice');await fixture.authority.activateIdle('brain',true);
  const {legacy,n16:reopen}=await rollBackAndAct(root,fixture,()=>{});
  n16=reopen();
  assert.equal(role(n16,'owner','call.qwen').parameters.voice,'Cherry','the N16-period choice is still saved before the re-upgrade');
  const result=await migrateRunningModelSettings(n16,runningInput(n16,root,legacy) as any,bundledWake(),approval,actor,{readKey:readFixtureKey}) as any;
  for(const group of ['brain','build'] as const)assert.equal((await n16.activateIdle(group,true)).status,'effective');
  assert.equal(n16.resolve(n16.environment_id,'owner','call.qwen',n16.read().desired).parameters.voice,'longanlingxin','N15\'s running voice wins');
  assert.deepEqual(result.differences.filter((item:any)=>item.change==='replaced'),
    [{role:'owner/call.qwen',change:'replaced',saved:{parameters:{voice:'Cherry',extra_body:{dialect:'nested-audio',transcription_model:'qwen3-asr-flash'}}},
      running:{parameters:{voice:'longanlingxin',extra_body:{dialect:'nested-audio',transcription_model:'qwen3-asr-flash'}}}}]);
  assert.ok(result.differences.some((item:any)=>item.role==='executor/executor.thorough'&&item.change==='invalidated'),
    'the N16 overlay the N15 undo overrode is listed');
  assert.equal(n16.executorModels('fast').roles.manager!.model_id,'deepseek-flash');
  assert.deepEqual(Object.values(n16.executorModels('fast').ocr).map(route=>route.model_id),
    ['PP-OCRv6_det_small.onnx','ch_ppocr_mobile_v2.0_cls_mobile.onnx','PP-OCRv6_rec_small.onnx']);
  assert.equal(n16.read().integrity,undefined);
});

test('probe B2: the owner\'s N15 vision provider is adopted on re-upgrade; the thorough approval does not apply and is listed (N16-DELTA-D-RR11-P1-02)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'rr11-b2-'));
  const fixture=await migrated(root);let n16:ModelSettingsAuthority|undefined;
  t.after(()=>{fixture.authority.close();n16?.close();rmSync(root,{recursive:true,force:true});});
  const {legacy,n16:reopen}=await rollBackAndAct(root,fixture,n15=>{
    const state=n15.read(),vision=state.roles.find((value:any)=>value.profile==='owner'&&value.id==='auxiliary.vision');
    const draft=n15.draft(actor,{expected_revision:state.desired,roles:[{...vision,provider_ref:'dashscope-paios',model_id:'qwen3-vl-plus',ordered_fallbacks:[]}]});
    n15.commitDraft(actor,draft.draft_id,'rr11-b2-n15-vision');
  });
  n16=reopen();
  const result=await migrateRunningModelSettings(n16,runningInput(n16,root,legacy) as any,bundledWake(),approval,actor,{readKey:readFixtureKey}) as any;
  for(const group of ['brain','build'] as const)assert.equal((await n16.activateIdle(group,true)).status,'effective');
  const revision=n16.read().desired,vision=n16.resolve(n16.environment_id,'owner','auxiliary.vision',revision);
  assert.deepEqual([vision.provider!.id,vision.model_id],['dashscope-paios','qwen3-vl-plus'],'the owner\'s N15 choice is adopted');
  const thorough=n16.resolve(n16.environment_id,'executor','executor.thorough',revision);
  assert.deepEqual([thorough.model_id,thorough.provider!.base_url],['zai-org/GLM-5.3-Flash','https://api.siliconflow.cn/v1'],'the thorough tier runs what N15 ran');
  assert.deepEqual(result.differences.filter((item:any)=>item.change==='approval_not_applied'),
    [{role:'executor/executor.thorough',change:'approval_not_applied',approval:approval.id,source:'owner/auxiliary.vision',
      paths:['approval.provider.base_url','approval.provider.credential_ref']}]);
  assert.equal(n16.executorModels('thorough').roles.manager!.model_id,'zai-org/GLM-5.3-Flash');
  assert.equal(n16.read().integrity,undefined);
});

/** Re-upgrade evidence of RR12-P2-04: what N15 runs now is compared with what it ran when the first adoption captured it. */
async function reUpgrade(n16:ModelSettingsAuthority,root:string,legacy:{brain:unknown;build:unknown},drift?:(input:any)=>void) {
  const input=runningInput(n16,root,legacy) as any;drift?.(input);
  return migrateRunningModelSettings(n16,input,bundledWake(),approval,actor,{readKey:readFixtureKey}) as Promise<any>;
}
test('probe M1: N15 runtime values that changed after the first adoption, with no owner write behind them, refuse the re-upgrade naming role and field (N16-DELTA-D-RR12-P2-04)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'rr12-m1-'));
  const fixture=await migrated(root);let n16:ModelSettingsAuthority|undefined;
  t.after(()=>{fixture.authority.close();n16?.close();rmSync(root,{recursive:true,force:true});});
  const {legacy,n16:reopen}=await rollBackAndAct(root,fixture,()=>{});
  n16=reopen();const saved=n16.read().desired;
  const refusal=await reUpgrade(n16,root,legacy,input=>{input.config.voice_frontend.call.voice='Ethan';}).then(()=>undefined,error=>error);
  assert.equal(refusal?.message,'MODEL_SETTINGS_ACTUAL_SELECTION_CONFLICT');
  assert.deepEqual(refusal.paths,['owner/call.qwen/parameters']);
  assert.ok(!JSON.stringify(refusal.paths).includes('Ethan'),'no value is echoed');
  assert.equal(n16.read().desired,saved,'nothing was committed');
  // The refusal left everything as it was: the same capture without the drift re-upgrades with nothing to replace.
  const result=await reUpgrade(n16,root,legacy);
  assert.equal(result.differences.filter((item:any)=>item.change==='replaced').length,0,'no drift, no N16 change: nothing to replace');
  assert.equal(n16.resolve(n16.environment_id,'owner','call.qwen',n16.read().desired).parameters.voice,'longanlingxin');
});
test('probe M1b: the owner\'s N16 voice change does not excuse a drifted running value (N16-DELTA-D-RR12-P2-04)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'rr12-m1b-'));
  const fixture=await migrated(root);let n16:ModelSettingsAuthority|undefined;
  t.after(()=>{fixture.authority.close();n16?.close();rmSync(root,{recursive:true,force:true});});
  const call=role(fixture.authority,'owner','call.qwen');
  const draft=fixture.authority.draft(actor,{expected_revision:fixture.authority.read().desired,roles:[{...call,parameters:{...call.parameters,voice:'Cherry'}}]});
  fixture.authority.commitDraft(actor,draft.draft_id,'rr12-m1b-voice');await fixture.authority.activateIdle('brain',true);
  const {legacy,n16:reopen}=await rollBackAndAct(root,fixture,()=>{});
  n16=reopen();
  const refusal=await reUpgrade(n16,root,legacy,input=>{input.config.voice_frontend.call.voice='Ethan';}).then(()=>undefined,error=>error);
  assert.equal(refusal?.message,'MODEL_SETTINGS_ACTUAL_SELECTION_CONFLICT');
  assert.deepEqual(refusal.paths,['owner/call.qwen/parameters']);
});

test('probe D: output-schema field names are the owner\'s data, never credential names; transport positions still are (N16-DELTA-D-RR11-P2-01)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'rr11-d-'));
  const {authority,directory,options}=await migrated(root);let n16:ModelSettingsAuthority|undefined;
  t.after(()=>{authority.close();n16?.close();rmSync(root,{recursive:true,force:true});});
  const brain=role(authority,'owner','brain'),schema={type:'object',properties:{page_token:{type:'string'},password:{type:'string'}},required:['page_token']};
  const draft=authority.draft(actor,{expected_revision:authority.read().desired,roles:[{...brain,parameters:{...brain.parameters,
    extra_body:{response_format:{type:'json_schema',json_schema:{name:'owner_output',schema}}}}}]});
  authority.commitDraft(actor,draft.draft_id,'rr11-d-schema');await authority.activateIdle('brain',true);
  const revision=authority.read().groups.brain.effective,projections=join(root,'projections');
  writeModelSettingsProjection(authority,projections,'owner',revision,'brain',true);authority.close();
  const current=join(projections,'current.json');
  assert.ok(readFileSync(current,'utf8').includes('page_token'),'the owner\'s schema reaches the projection and its auxiliary tasks');
  n16=ModelSettingsAuthority.open(directory,{...options,projection_dir:projections});
  assert.equal(n16.read().integrity,undefined,'no credential violation for schema field names: '+JSON.stringify(n16.read().integrity));
  assert.ok(existsSync(current)&&existsSync(join(projections,'revisions-v2',String(revision),'owner.json')));
  n16.close();n16=undefined;
  // A credential name at a transport position (the top level of request_overrides) is still a violation.
  const tampered=JSON.parse(readFileSync(current,'utf8'));tampered.config.model.request_overrides.api_key='synthetic-only';
  chmodSync(current,0o600);writeFileSync(current,JSON.stringify(tampered));
  n16=ModelSettingsAuthority.open(directory,{...options,projection_dir:projections});
  assert.deepEqual((n16.read().integrity!.objects as Array<{kind:string;object_id:string;code:string;paths:string}>).map(item=>[item.kind,item.object_id,item.code,item.paths]),
    [['projection',`current.json#${revision}`,'MODEL_SETTINGS_PROJECTION_CREDENTIAL_INVALID','["/config/model/request_overrides/api_key"]']]);
});
