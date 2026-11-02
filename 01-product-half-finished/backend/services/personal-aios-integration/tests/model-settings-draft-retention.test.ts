import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';

const actor={principal_id:'owner',device_id:'phone'};
const seed:ModelSnapshot={providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions',
  base_url:'https://provider.invalid/v1',credential_ref:'fixture'}],roles:[{id:'brain',profile:'owner',provider_ref:'fixture',
  model_id:'fixture-model',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
test('maintenance removes expired uncommitted drafts while credential versions stay monotonic across restart',t=>{
  const root=mkdtempSync(join(tmpdir(),'model-draft-retention-'));let now=0;
  const options={environment_id:'test',master_key:Buffer.alloc(32,7),now:()=>now};
  let authority=ModelSettingsAuthority.open(root,options);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  authority.bootstrap(seed,{fixture:'fixture-key-initial'});
  const discarded=authority.keyDraft(actor,{expected_revision:1,credential_ref:'fixture',key:'fixture-key-discarded'});
  const plain=authority.draft(actor,{expected_revision:1,roles:[]});
  const version=authority.getDraft(actor,discarded.draft_id).sealed_key!.version;
  now=300_000;
  const fresh=authority.keyDraft(actor,{expected_revision:1,credential_ref:'fixture',key:'fixture-key-fresh'});
  const freshVersion=authority.getDraft(actor,fresh.draft_id).sealed_key!.version;
  assert.ok(freshVersion>version);assert.equal(authority.checkpointPendingKeys(),true);
  assert.throws(()=>authority.getDraft(actor,discarded.draft_id),/MODEL_SETTINGS_DRAFT_UNKNOWN/);
  assert.throws(()=>authority.getDraft(actor,plain.draft_id),/MODEL_SETTINGS_DRAFT_UNKNOWN/);
  assert.equal(authority.getDraft(actor,fresh.draft_id).sealed_key!.version,freshVersion);
  now=600_000;authority.checkpointPendingKeys();authority.close();authority=ModelSettingsAuthority.open(root,options);
  assert.equal(authority.db.prepare('SELECT COUNT(*) n FROM model_drafts').get()!.n,0);
  const next=authority.keyDraft(actor,{expected_revision:1,credential_ref:'fixture',key:'fixture-key-next'});
  assert.ok(authority.getDraft(actor,next.draft_id).sealed_key!.version>freshVersion);
});

test('expired committed drafts retain ACK leases, nonce receipts and authorize_mac replay authority',async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-draft-dependencies-'));let now=0;
  const options={environment_id:'test',master_key:Buffer.alloc(32,7),now:()=>now,activate:async()=>{throw Error('uncertain native ACK');}};
  let authority=ModelSettingsAuthority.open(root,options);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  authority.bootstrap(seed,{fixture:'fixture-key-initial'});
  const key=authority.keyDraft(actor,{expected_revision:1,credential_ref:'fixture',key:'fixture-key-leased'});
  const receipt=authority.commitDraft(actor,key.draft_id,'rotate');await authority.activateIdle('brain',true);
  const mac=authority.draft(actor,{action:'authorize_mac',expected_revision:2,device_id:'mac',public_x963_b64:'fixture-public-key'});
  authority.commitDraft(actor,mac.draft_id,'authorize');now=600_000;authority.checkpointPendingKeys();
  authority.close();authority=ModelSettingsAuthority.open(root,options);
  assert.ok(authority.getDraft(actor,key.draft_id).sealed_key);
  assert.deepEqual(authority.commitDraft(actor,key.draft_id,'rotate'),receipt);
  assert.deepEqual({...authority.latestMacAuthorization('owner','mac')},{revision:3,public_x963_b64:'fixture-public-key'});
  const route=authority.resolve('test','owner','brain',2);
  assert.equal(authority.credential({environment_id:'test',profile:'owner',revision:2,handle:route.credential_handle!}),'fixture-key-leased');
  assert.equal(authority.db.prepare('SELECT COUNT(*) n FROM model_activation_leases').get()!.n,1);
});

test('legacy draft versions seed the high water before startup removes expired ciphertext',t=>{
  const root=mkdtempSync(join(tmpdir(),'model-draft-upgrade-'));let now=0;
  const options={environment_id:'test',master_key:Buffer.alloc(32,7),now:()=>now};
  let authority=ModelSettingsAuthority.open(root,options);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  authority.bootstrap(seed,{fixture:'fixture-key-initial'});
  for(let i=0;i<3;i++)authority.keyDraft(actor,{expected_revision:1,credential_ref:'unbound',key:'fixture-key-unbound'});
  // These two assets do not exist in the old schema. Preserve its real vault, revisions and draft rows.
  authority.db.exec("DROP TABLE model_credential_versions;DELETE FROM meta WHERE key='credential_versions_initialized'");
  authority.close();now=300_000;authority=ModelSettingsAuthority.open(root,options);
  assert.equal(authority.db.prepare('SELECT COUNT(*) n FROM model_drafts').get()!.n,0);
  const next=authority.keyDraft(actor,{expected_revision:1,credential_ref:'unbound',key:'fixture-key-next'});
  assert.equal(authority.getDraft(actor,next.draft_id).sealed_key!.version,4);
});
