import {scope} from './support/harness.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {modelSettingsPage,modelSettingsState} from '../src/model-settings-view.ts';
import {projectModelSettings,writeModelSettingsProjection} from '../src/model-settings-projection.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';

const actor={principal_id:'owner',device_id:'phone'};
const seed:ModelSnapshot={providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions',
  base_url:'https://models.example/v1',credential_ref:null}],roles:[{id:'brain',profile:'owner',provider_ref:'fixture',
  model_id:'fixture-model',parameters:{max_output_tokens:8192,context_limit:262144},ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
const secret=['synthetic','stored','credential'].join('-');
const bad=(snapshot:ModelSnapshot)=>{const copy=structuredClone(snapshot);copy.roles[0]!.parameters.extra_body={provider_options:{azure_api_key:secret}};return copy;};

test('opening legacy state neutralizes every unsafe revision, draft, receipt and projection without echoes',t=>{
  const home=mkdtempSync(join(tmpdir(),'model-integrity-r2-')),projections=join(home,'projections');mkdirSync(projections);
  const options={environment_id:'fixture',master_key:Buffer.alloc(32,9),projection_dir:projections};
  const owner=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>rmSync(home,{recursive:true,force:true}));scope(t).defer(()=>{owner.close();});
  owner.bootstrap(seed);const draft=owner.draft(actor,{expected_revision:1,providers:[{...seed.providers[0]!,display_name:'Renamed'}]});
  owner.commitDraft(actor,draft.draft_id,'prior-commit');
  const historical=owner.readRevision(1);historical.snapshot=bad(historical.snapshot);
  owner.db.prepare('UPDATE model_revisions SET body=? WHERE revision=1').run(JSON.stringify(historical));
  const stored=JSON.parse(String(owner.db.prepare('SELECT body FROM model_drafts WHERE id=?').get(draft.draft_id)!.body));
  stored.payload.roles=bad(seed).roles;
  owner.db.prepare('UPDATE model_drafts SET body=? WHERE id=?').run(JSON.stringify(stored),draft.draft_id);
  const receipt=JSON.parse(String(owner.db.prepare('SELECT body FROM model_receipts').get()!.body));receipt.roles=bad(seed).roles;
  owner.db.prepare('UPDATE model_receipts SET body=?').run(JSON.stringify(receipt));
  const projection=projectModelSettings(owner,'owner',2,'brain');
  (projection.config.providers as Record<string,Record<string,unknown>>).fixture!.extra_body={provider_options:{azure_api_key:secret}};
  writeFileSync(join(projections,'current.json'),JSON.stringify(projection),{mode:0o400});owner.close();
  const reopened=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>reopened.close());
  const state=reopened.read();assert.ok(!JSON.stringify(state).includes(secret),'Settings state must not echo a stored credential');
  // N16-DELTA-D-RR6-P1-02 / P2-02: nothing is stopped, every object stays readable with the value neutralized.
  assert.equal(state.groups.brain.error,null);
  assert.ok(!JSON.stringify(modelSettingsState(reopened)).includes(secret));
  assert.ok(!JSON.stringify(modelSettingsPage(reopened,actor as never)).includes(secret));
  assert.equal(reopened.readRevision(1).snapshot.roles[0]!.parameters.extra_body,undefined);
  assert.ok(!JSON.stringify(reopened.getDraft(actor,draft.draft_id)).includes(secret));
  assert.ok(!JSON.stringify(reopened.cached(actor,draft.draft_id,'prior-commit')).includes(secret));
  assert.ok(!existsSync(join(projections,'current.json')),'the violating file is removed, never replaced by a marker');
  assert.equal(reopened.db.prepare("SELECT revision FROM model_projection_publications WHERE name='brain'").get()!.revision,
    reopened.read().groups.brain.effective,'the current projection is republished from the authority');
  const audit=reopened.db.prepare('SELECT kind,object_id,code,paths FROM model_settings_integrity_audit').all();
  assert.ok(['revision','draft','receipt','projection'].every(kind=>audit.some(row=>row.kind===kind)));
  assert.ok(audit.some(row=>String(row.paths).includes('/roles/0/parameters/extra_body')),'Audit must identify the rejected parameter location');
  assert.ok(!JSON.stringify(audit).includes(secret));
  for(const table of ['model_revisions','model_drafts','model_receipts']){
    const rows=reopened.db.prepare(`SELECT body FROM ${table}`).all();
    assert.ok(!JSON.stringify(rows).includes(secret),'Ordinary store must not retain plaintext');
    assert.ok(!JSON.stringify(rows).includes('quarantined'),'Shared rows keep a legal shape N15 parses');
  }
  assert.ok(!readFileSync(join(home,'model-settings.sqlite3')).includes(Buffer.from(secret)));
  const count=audit.length;reopened.close();
  const again=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>again.close());
  assert.equal(again.db.prepare('SELECT COUNT(*) n FROM model_settings_integrity_audit').get()!.n,count,'Reopening must not duplicate quarantine audit');
});

test('legal historical snapshots and drafts remain usable and unrelated edits survive upgrade',t=>{
  const home=mkdtempSync(join(tmpdir(),'model-integrity-legal-')),options={environment_id:'fixture',master_key:Buffer.alloc(32,9)};
  const owner=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>rmSync(home,{recursive:true,force:true}));scope(t).defer(()=>{owner.close();});owner.bootstrap(seed);
  const draft=owner.draft(actor,{expected_revision:1,providers:[{...seed.providers[0]!,display_name:'Renamed'}]});owner.close();
  const reopened=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>reopened.close());
  assert.ok(!!reopened.getDraft(actor,draft.draft_id));
  assert.ok(!!reopened.draft(actor,{expected_revision:1,providers:[{...seed.providers[0]!,display_name:'Other'}]}));
  assert.equal(reopened.readRevision(1).snapshot.roles[0]!.model_id,'fixture-model');
});

test('N15 untyped provider metadata is neutralized; history stays readable and undoable through the audit boundary',t=>{
  const home=mkdtempSync(join(tmpdir(),'model-integrity-n15-')),options={environment_id:'fixture',master_key:Buffer.alloc(32,9)};
  const owner=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>rmSync(home,{recursive:true,force:true}));scope(t).defer(()=>{owner.close();});owner.bootstrap(seed);
  const draft=owner.draft(actor,{expected_revision:1,providers:[{...seed.providers[0]!,display_name:'Renamed'}]});
  owner.commitDraft(actor,draft.draft_id,'healthy-current');
  const prior=owner.readRevision(1);prior.snapshot.providers[0]!.region={azure_api_key:secret} as never;
  owner.db.prepare('UPDATE model_revisions SET body=? WHERE revision=1').run(JSON.stringify(prior));owner.close();
  const reopened=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>reopened.close());
  // Revision 1 is still brain's effective one here, so only the upgrade switch would refuse; nothing else does.
  assert.equal(reopened.read().integrity!.blocked,reopened.read().groups.brain.effective===1);
  assert.equal(reopened.read().providers[0]!.display_name,'Renamed');
  // History stays readable and undoable; the untyped field is gone and the original is retained encrypted.
  assert.ok(!JSON.stringify(modelSettingsPage(reopened,actor as never,{revision:1})).includes(secret));
  assert.equal(reopened.readRevision(1).snapshot.providers[0]!.region,undefined);
  assert.ok(!!reopened.draft(actor,{action:'undo',expected_revision:2,revision:1}));
  assert.ok(!!reopened.draft(actor,{expected_revision:2,providers:[{...seed.providers[0]!,display_name:'Still editable'}]}));
  const audit=reopened.db.prepare('SELECT paths FROM model_settings_integrity_audit').all();
  assert.ok(audit.some(row=>String(row.paths).includes('/providers/0/region')));
  const page=modelSettingsPage(reopened,actor as never);
  assert.ok(!JSON.stringify(page).includes(secret));
  assert.equal(page.integrity!.object_count,1);
});

test('legal historical projections do not become unsafe when their original vault key has retired',async t=>{
  const home=mkdtempSync(join(tmpdir(),'model-integrity-history-')),projections=join(home,'projections');
  const options={environment_id:'fixture',master_key:Buffer.alloc(32,9),projection_dir:projections,activate:async()=>{}};
  const owner=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>rmSync(home,{recursive:true,force:true}));scope(t).defer(()=>{owner.close();});
  const snapshot=structuredClone(seed);snapshot.providers[0]!.credential_ref='credential';
  owner.bootstrap(snapshot,{credential:['synthetic','historic','key'].join('-')});
  writeModelSettingsProjection(owner,projections,'owner',1,'brain',true);
  const draft=owner.keyDraft(actor,{expected_revision:1,credential_ref:'credential',key:['synthetic','replacement','key'].join('-')});
  owner.commitDraft(actor,draft.draft_id,'replace');await owner.activateIdle('brain',true);
  assert.equal(projectModelSettings(owner,'owner',1,'brain').configured,false);owner.close();
  const reopened=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>reopened.close());
  assert.equal(reopened.read().integrity,undefined);
  assert.equal(reopened.readRevision(1).revision,1);
});

test('an invalid current projection is retained, removed and never stops a group, even without a revision header',t=>{
  const home=mkdtempSync(join(tmpdir(),'model-integrity-empty-')),projections=join(home,'projections');mkdirSync(projections);
  const options={environment_id:'fixture',master_key:Buffer.alloc(32,9),projection_dir:projections};
  const owner=ModelSettingsAuthority.open(home,options);owner.close();
  scope(t).defer(()=>rmSync(home,{recursive:true,force:true}));
  writeFileSync(join(projections,'current.json'),JSON.stringify({provider_options:{azure_api_key:secret}}),{mode:0o400});
  const reopened=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>reopened.close());
  assert.equal(reopened.read().integrity!.blocked,false);
  assert.equal(reopened.read().groups.brain.error,null);
  assert.equal(reopened.readRevision(0).revision,0);
  assert.ok(!existsSync(join(projections,'current.json')));
  assert.equal(reopened.db.prepare("SELECT revision FROM model_settings_quarantine WHERE kind='projection'").get()!.revision,0);
});

test('a new acknowledged projection can replace a quarantined current pointer while its old audit remains',t=>{
  const home=mkdtempSync(join(tmpdir(),'model-integrity-new-generation-')),projections=join(home,'projections');mkdirSync(projections);
  const options={environment_id:'fixture',master_key:Buffer.alloc(32,9),projection_dir:projections};
  const owner=ModelSettingsAuthority.open(home,options);owner.bootstrap(seed);
  const draft=owner.draft(actor,{expected_revision:1,roles:[{...seed.roles[0]!,model_id:'new-model'}]});
  owner.commitDraft(actor,draft.draft_id,'new-revision');
  const damaged=projectModelSettings(owner,'owner',1,'brain');
  (damaged.config.model as Record<string,unknown>).provider_options={azure_api_key:secret};
  writeFileSync(join(projections,'current.json'),JSON.stringify(damaged),{mode:0o400});owner.close();
  scope(t).defer(()=>rmSync(home,{recursive:true,force:true}));
  const reopened=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>reopened.close());
  assert.equal(reopened.read().integrity!.blocked,false);
  // Set the persisted native-ACK fixture before publishing the safe new generation.
  reopened.db.prepare("UPDATE model_groups SET effective=2,status='effective',error=NULL WHERE name='brain'").run();
  writeModelSettingsProjection(reopened,projections,'owner',2,'brain',true);reopened.close();
  const again=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>again.close());
  assert.equal(again.readRevision(2).snapshot.roles[0]!.model_id,'new-model');
  assert.equal(again.read().integrity!.objects.length,1);
  assert.equal(JSON.parse(readFileSync(join(projections,'current.json'),'utf8')).revision,2);
});

test('projection checks read security facts only: an output change is not a violation and nothing cascades (N16-DELTA-D-RR6-P2-03, P1-02)',async t=>{
  const home=mkdtempSync(join(tmpdir(),'model-integrity-facts-')),projections=join(home,'projections');
  const options={environment_id:'fixture',master_key:Buffer.alloc(32,9),projection_dir:projections,activate:async()=>{}};
  const owner=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>rmSync(home,{recursive:true,force:true}));
  const build={...seed.roles[0]!,id:'build.workshop',profile:'workshop',activation_boundary:'build_idle' as const};
  owner.bootstrap({...seed,roles:[...seed.roles,build]});
  writeModelSettingsProjection(owner,projections,'owner',1,'brain',true);writeModelSettingsProjection(owner,projections,'workshop',1,'build',true);
  owner.close();
  const file=(name:string)=>join(projections,'revisions-v5','1',name);
  // A later projector adds an auxiliary slot: the files written by today's code must stay valid history.
  const changed=JSON.parse(readFileSync(file('owner.json'),'utf8'));changed.config.auxiliary.future_task={enabled:false};
  const workshop=readFileSync(file('workshop.json'),'utf8');
  rmSync(file('owner.json'));writeFileSync(file('owner.json'),JSON.stringify(changed),{mode:0o400});
  let reopened=ModelSettingsAuthority.open(home,options);
  assert.equal(reopened.read().integrity,undefined,'an output change is not a security fact');reopened.close();
  // A credential value in one file quarantines that file only; its healthy sibling is never touched or marked.
  changed.config.model.provider_options={azure_api_key:secret};
  rmSync(file('owner.json'));writeFileSync(file('owner.json'),JSON.stringify(changed),{mode:0o400});
  reopened=ModelSettingsAuthority.open(home,options);scope(t).defer(()=>reopened.close());
  assert.deepEqual(reopened.read().integrity!.objects.map((item:any)=>item.object_id),['revisions-v5/1/owner.json#1']);
  assert.ok(!existsSync(file('owner.json')),'no marker file in an immutable directory');
  assert.equal(readFileSync(file('workshop.json'),'utf8'),workshop);
  assert.equal(reopened.read().groups.build.error,null);assert.equal(reopened.read().groups.brain.error,null);
});
