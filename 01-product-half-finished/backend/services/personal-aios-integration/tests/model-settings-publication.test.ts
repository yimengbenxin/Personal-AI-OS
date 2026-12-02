import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,readdirSync,statSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {writeModelSettingsProjection} from '../src/model-settings-projection.ts';
import {canonical} from '../src/contracts.ts';
import type {ModelSnapshot} from '../src/model-settings-contract.ts';

const actor={principal_id:'owner',device_id:'phone'};
const seed:ModelSnapshot={providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions',
  base_url:'https://provider.invalid/v1',credential_ref:null}],roles:[{id:'brain',profile:'owner',provider_ref:'fixture',
  model_id:'fixture-initial',parameters:{context_limit:1024,max_output_tokens:16},ordered_fallbacks:[],activation_boundary:'brain_idle'}]};
for(const restart of [false,true])for(const laterDesired of [false,true])test(`ACK publication recovers without native reactivation (${restart?'restart':'same process'}, ${laterDesired?'later desired':'same desired'})`,async t=>{
  const root=mkdtempSync(join(tmpdir(),'model-publication-')),projections=join(root,'projections');
  let native=0;
  const options={environment_id:'test',master_key:Buffer.alloc(32,7),activate:async()=>{native++;},
    onEffective:(group:'brain'|'build',revision:number,owner:ModelSettingsAuthority)=>writeModelSettingsProjection(owner,projections,'owner',revision,group,true)};
  let authority=ModelSettingsAuthority.open(join(root,'owner'),options);
  t.after(()=>{authority.close();rmSync(root,{recursive:true,force:true});});
  authority.bootstrap(seed);writeModelSettingsProjection(authority,projections,'owner',1,'brain',true);
  // The immutable revision succeeds; only renaming over current.json fails after the ACK.
  rmSync(join(projections,'current.json'));mkdirSync(join(projections,'current.json'));
  const draft=authority.draft(actor,{expected_revision:1,roles:[{...seed.roles[0]!,model_id:'fixture-next'}]});
  authority.commitDraft(actor,draft.draft_id,'next');
  const acknowledged=await authority.activateIdle('brain',true);
  assert.equal(acknowledged.effective,2);assert.equal(acknowledged.error,'MODEL_SETTINGS_PROJECTION_PUBLISH_FAILED');
  assert.equal(authority.db.prepare('SELECT COUNT(*) n FROM model_activation_leases').get()!.n,0);
  if(restart){authority.close();authority=ModelSettingsAuthority.open(join(root,'owner'),options);}
  // A later unacknowledged desired generation must never be published by the recovery.
  if(laterDesired){
    const later=authority.draft(actor,{expected_revision:2,roles:[{...seed.roles[0]!,model_id:'fixture-unacknowledged'}]});
    authority.commitDraft(actor,later.draft_id,'later');
  }
  rmSync(join(projections,'current.json'),{recursive:true});
  const recovered=await authority.activateIdle('brain',false);
  assert.equal(recovered.error,null);assert.equal(recovered.effective,2);assert.equal(recovered.desired,laterDesired?3:2);
  assert.equal(JSON.parse(readFileSync(join(projections,'current.json'),'utf8')).revision,2);
  assert.equal(native,1,'pure projection recovery must not activate native');
  await authority.activateIdle('brain',false);assert.equal(native,1);
});

test('source policy regeneration preserves old immutable revision bytes and publishes only the prepared derived generation',()=>{
  const root=mkdtempSync(join(tmpdir(),'model-source-generation-'));
  const authority=ModelSettingsAuthority.open(join(root,'db'),{environment_id:'test',master_key:Buffer.alloc(32,7)});
  try{
    const snapshot=structuredClone(seed);snapshot.providers[0]!.models=[{id:'fixture-initial',purpose:'text'}];
    snapshot.roles.push({...snapshot.roles[0]!,id:'build.workshop',profile:'workshop',activation_boundary:'build_idle'});
    authority.bootstrap(snapshot);
    const directory=join(root,'projections'),generation=join(directory,'revisions/1'),previous=join(directory,'revisions-v2/1');
    mkdirSync(generation,{recursive:true});
    mkdirSync(previous,{recursive:true});
    const legacy=join(generation,'owner.json'),old='legacy immutable source bytes\n';
    writeFileSync(legacy,old,{mode:0o400});writeFileSync(join(previous,'owner.json'),old,{mode:0o400});writeFileSync(join(directory,'current.json'),old);
    const prepared=writeModelSettingsProjection(authority,directory,'owner',1,'brain',false);
    // A new projection leaves both earlier versions untouched, even at the same settings revision.
    const bytes=canonical(prepared)+'\n',derived=join(directory,'revisions-v5/1/owner.json');
    assert.equal(readFileSync(legacy,'utf8'),old);
    assert.equal(readFileSync(join(previous,'owner.json'),'utf8'),old);
    assert.equal(readFileSync(join(directory,'current.json'),'utf8'),old);
    assert.equal(readFileSync(derived,'utf8'),bytes);assert.equal(statSync(derived).mode&0o777,0o400);
    writeModelSettingsProjection(authority,directory,'owner',1,'brain',false);
    assert.deepEqual(readdirSync(generation),['owner.json']);assert.deepEqual(readdirSync(join(directory,'revisions-v5/1')),['owner.json']);
    writeModelSettingsProjection(authority,directory,'owner',1,'brain',true);
    assert.equal(readFileSync(join(directory,'current.json'),'utf8'),bytes);
    writeModelSettingsProjection(authority,directory,'workshop',1,'build',true);
    for(const name of ['current.json','build-current.json']){
      const projected=JSON.parse(readFileSync(join(directory,name),'utf8'));
      assert.equal(Object.hasOwn(projected.config.providers.fixture,'models'),false);
    }
    assert.equal(readFileSync(legacy,'utf8'),old);
    assert.equal(authority.read().groups.brain.effective,1);
    chmodSync(derived,0o600);writeFileSync(derived,'corrupted derived cache');
    assert.throws(()=>writeModelSettingsProjection(authority,directory,'owner',1,'brain',false),
      {code:'MODEL_SETTINGS_PROJECTION_IMMUTABLE'});
    assert.equal(readFileSync(join(directory,'current.json'),'utf8'),bytes);
  }finally{authority.close();rmSync(root,{recursive:true,force:true});}
});
