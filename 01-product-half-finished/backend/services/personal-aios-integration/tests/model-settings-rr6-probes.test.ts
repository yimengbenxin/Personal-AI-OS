import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {migrateRunningModelSettings} from '../src/model-settings-migration.ts';
import {actor,approval,bundledWake,loadN15Authority,loadN15Projection,n15Prerequisite,prodRevisionFive,readFixtureKey} from './model-settings-prod-fixture.ts';

/** Rereview-6 probes, with the real N15 authority and writer on the same database (synthetic keys only). */
async function migrated(root:string) {
  const fixture=await prodRevisionFive(root);
  await migrateRunningModelSettings(fixture.authority,fixture.running as any,bundledWake(),approval,actor,{readKey:readFixtureKey});
  for(const group of ['brain','build'] as const)await fixture.authority.activateIdle(group,true);
  return fixture;
}

test('p1-rollback-brain: after an N16-only brain parameter, the real N15 still runs brain (N16-DELTA-D-RR6-P0-01)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'rr6-p1-rollback-brain-'));mkdirSync(join(root,'n15'));
  const {authority,directory,options}=await migrated(root);let n15:any;
  t.after(()=>{authority.close();n15?.close();rmSync(root,{recursive:true,force:true});});
  const revision=authority.read().desired,brain=authority.readRevision(revision).snapshot.roles.find(role=>role.profile==='owner'&&role.id==='brain')!;
  const draft=authority.draft(actor,{expected_revision:revision,roles:[{...brain,parameters:{...brain.parameters,extra_body:{top_p:0.9}}}]});
  authority.commitDraft(actor,draft.draft_id,'rr6-top-p');await authority.activateIdle('brain',true);authority.close();
  n15=(await loadN15Authority(join(root,'n15'))).ModelSettingsAuthority.open(directory,options);
  assert.ok(n15.read().roles.some((role:any)=>role.profile==='owner'&&role.id==='brain'),'N15 sees brain');
  const projection=(await loadN15Projection(join(root,'writer'))).writeModelSettingsProjection(n15,join(root,'p'),'owner',n15.read().desired,'brain') as any;
  assert.equal(projection.configured,true);assert.notEqual(projection.config.model.enabled,false);
});

test('p2-undo: an N15 undo to the pre-migration revision is never quarantined on re-upgrade (N16-DELTA-D-RR6-P1-01)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'rr6-p2-undo-'));mkdirSync(join(root,'n15'));
  const {authority,directory,options}=await migrated(root);let n15:any,n16:ModelSettingsAuthority|undefined;
  t.after(()=>{authority.close();n15?.close();n16?.close();rmSync(root,{recursive:true,force:true});});
  authority.close();
  n15=(await loadN15Authority(join(root,'n15'))).ModelSettingsAuthority.open(directory,options);
  const undo=n15.draft(actor,{action:'undo',expected_revision:n15.read().desired,revision:5});
  n15.commitDraft(actor,undo.draft_id,'rr6-undo-to-5');n15.close();n15=undefined;
  n16=ModelSettingsAuthority.open(directory,options);
  assert.equal(n16.read().integrity,undefined);assert.equal(n16.read().groups.brain.error,null);
  assert.equal(n16.resolve(n16.environment_id,'executor','executor.thorough',n16.read().desired).model_id,'zai-org/GLM-5.3-Flash');
});

test('p2-02: after N16 neutralizes a tampered history row, the real N15 reads it and undoes to it (N16-DELTA-D-RR6-P2-02)',n15Prerequisite,async t=>{
  const root=mkdtempSync(join(tmpdir(),'rr6-p2-02-'));mkdirSync(join(root,'n15'));
  const {authority,directory,options}=await migrated(root);let n15:any,n16:ModelSettingsAuthority|undefined;
  t.after(()=>{authority.close();n15?.close();n16?.close();rmSync(root,{recursive:true,force:true});});
  const smuggled=['synthetic','history','value'].join('-'),row=JSON.parse(String(authority.db.prepare('SELECT body FROM model_revisions WHERE revision=4').get()!.body));
  row.snapshot.providers[0].region={azure_api_key:smuggled};
  authority.db.prepare('UPDATE model_revisions SET body=? WHERE revision=4').run(JSON.stringify(row));authority.close();
  n16=ModelSettingsAuthority.open(directory,options);
  assert.deepEqual(n16.read().integrity!.objects.map((item:any)=>[item.kind,item.object_id]),[['revision','4']]);n16.close();n16=undefined;
  n15=(await loadN15Authority(join(root,'n15'))).ModelSettingsAuthority.open(directory,options);
  const undo=n15.draft(actor,{action:'undo',expected_revision:n15.read().desired,revision:4});
  n15.commitDraft(actor,undo.draft_id,'rr6-undo-to-4');
  assert.ok(!JSON.stringify(n15.read()).includes(smuggled));
});
