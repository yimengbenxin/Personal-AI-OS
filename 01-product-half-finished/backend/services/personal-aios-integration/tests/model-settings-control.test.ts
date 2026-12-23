import assert from 'node:assert/strict';
import test from 'node:test';
import {generateKeyPairSync,sign,createHash,createPublicKey,diffieHellman,hkdfSync,createHmac} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PaymentStore} from '../src/payment/store.ts';
import {PaymentKeys} from '../src/payment/keys.ts';
import {ModelSettingsControl} from '../src/model-settings-control.ts';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {resolveCallFront} from '../src/voice/model-selection.ts';
import {canonical,check} from '../src/contracts.ts';
import type {RegisteredDevice} from '../src/source-authority.ts';
const phone:RegisteredDevice={principal_id:'owner',device_id:'phone',device_type:'phone',channel:'fixture',consent_ref:'consent',route_version:'route',output_modes:['text']};
const identity=generateKeyPairSync('x25519');
const mac:RegisteredDevice={...phone,device_id:'mac',device_type:'mac',recipient_public_key:identity.publicKey.export({format:'jwk'}).x!};
function pair(){const key=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),j=key.publicKey.export({format:'jwk'});return {...key,public_x963_b64:Buffer.concat([Buffer.from([4]),Buffer.from(j.x!,'base64url'),Buffer.from(j.y!,'base64url')]).toString('base64')};}
function fixture(t:test.TestContext,durable=false){
  const home=mkdtempSync(join(tmpdir(),'model-control-'));
  let beforeKeyRevalidate:((source:RegisteredDevice)=>Promise<void>)|undefined;
  const revalidateKey=async(source:RegisteredDevice)=>{await beforeKeyRevalidate?.(source);return source;};
  let store=PaymentStore.open(home),keys=new PaymentKeys({store,challenge_ttl_s:120,now:()=>1000,revalidate:revalidateKey});
  let probeStatus:'passed'|'failed'='failed',probedProxy:string|undefined;
  const settingsOptions={environment_id:'fixture',master_key:Buffer.alloc(32,7),now:()=>1000,
    activate:async()=>{},probe:async(input:{model_id:string;trace_id?:string;provider:{egress_proxy?:string}})=>{probedProxy=input.provider.egress_proxy;return {status:probeStatus,http_status:probeStatus==='passed'?200:401,
      safe_error:probeStatus==='passed'?null:'invalid_api_key',trace_id:input.trace_id!,requested_model:input.model_id,
      actual_model:input.model_id,model_verification:'exact' as const,latency_ms:1,usage:null,max_output_tokens:16,fallback_activated:false};}};
  let persisted=durable?ModelSettingsAuthority.open(join(home,'settings'),settingsOptions):undefined;
  t.after(()=>{persisted?.close();store.close();rmSync(home,{recursive:true,force:true});});
  const user=pair(),macKey=pair();store.db.prepare('INSERT INTO device_keys VALUES(?,?,?,?,?,NULL)').run('phone','user','owner',user.public_x963_b64,1000);
  let revision=0,fail=false,sequence=0;const drafts=new Map<string,Record<string,unknown>>(),cache=new Map<string,{id:string;fingerprint:string;device:string}>();
  const fakeAuthority={notices:()=>[],read:()=>({environment_id:'fixture',desired:revision,groups:{},providers:[],roles:[],credentials:{}}),
    readRevision:(revision:number)=>({revision,snapshot:{providers:[],roles:[]},versions:{}}),
    draft:(_s:RegisteredDevice,request:Record<string,unknown>)=>{const draft={draft_id:`draft-${++sequence}`,principal_id:'owner',expected_revision:revision,
      expires_at_ms:100000,action:request.action??'commit',payload:structuredClone(request),change_sha256:createHash('sha256').update(canonical(request)).digest('hex')};drafts.set(draft.draft_id,draft);return draft;},
    getDraft:(_s:RegisteredDevice,id:string)=>{const draft=drafts.get(id);assert.ok(draft);return draft;},
    latestMacAuthorization:(principal:string,device:string)=>{
      const draft=[...cache.values()].map(entry=>drafts.get(entry.id)).filter(draft=>draft?.action==='authorize_mac'&&
        (draft.payload as Record<string,unknown>).device_id===device&&draft.principal_id===principal).at(-1);
      return draft?{revision:Number(draft.expected_revision)+1,public_x963_b64:(draft.payload as Record<string,unknown>).public_x963_b64 as string}:undefined;
    },
    cached:(s:RegisteredDevice,id:string,nonce:string,fingerprint:string)=>{const old=cache.get(nonce);if(!old)return;
      check(old.id===id&&old.fingerprint===fingerprint&&old.device===s.device_id,'MODEL_SETTINGS_REPLAY_CONFLICT');return fakeAuthority.read();},
    commitDraft:(s:RegisteredDevice,id:string,nonce:string,fingerprint:string)=>{check(!fail,'MODEL_SETTINGS_CAS');revision++;cache.set(nonce,{id,fingerprint,device:s.device_id});return fakeAuthority.read();},
    keyDraft:()=>({prepared:true}),testConnection:async()=>({ok:true})};
  let authority=persisted??fakeAuthority;
  const makeControl=()=>new ModelSettingsControl({authority:authority as never,keys,revalidate:async s=>s,devices:async()=>[phone,mac]});
  let control=makeControl();
  const reopen=()=>{
    assert.ok(persisted);persisted.close();store.close();
    store=PaymentStore.open(home);keys=new PaymentKeys({store,challenge_ttl_s:120,now:()=>1000,revalidate:revalidateKey});
    persisted=ModelSettingsAuthority.open(join(home,'settings'),settingsOptions);authority=persisted;control=makeControl();
  };
  const publishInput=async(source=mac,key=macKey,privateKey=identity.privateKey)=>{
    const challenge=await control.dispatch(source,{operation:'model_settings_key_challenge'}) as {nonce:string;server_public_key_b64:string};
    const publicKey=createPublicKey({key:{kty:'OKP',crv:'X25519',x:Buffer.from(challenge.server_public_key_b64,'base64').toString('base64url')},format:'jwk'});
    const shared=diffieHellman({privateKey,publicKey}),macKeyBytes=Buffer.from(hkdfSync('sha256',shared,Buffer.from(challenge.nonce,'base64url'),Buffer.from('paios.model_settings.publish_key.v1'),32));
    const statement=Buffer.from(JSON.stringify({purpose:'model_settings_publish_key',device_id:source.device_id,principal_id:source.principal_id,nonce:challenge.nonce,
      key_sha256:createHash('sha256').update(Buffer.from(key.public_x963_b64,'base64')).digest('hex')}));
    return {operation:'model_settings_publish_key',request:{public_x963_b64:key.public_x963_b64},statement_b64:statement.toString('base64'),signature_b64:createHmac('sha256',macKeyBytes).update(statement).digest('base64')};
  };
  const publish=async()=>control.dispatch(mac,await publishInput());
  // Durable candidate left by a server that required phone authorization.
  const legacyPending=(key=macKey)=>store.db.prepare(`INSERT INTO device_keys VALUES(?,?,?,?,?,NULL)
    ON CONFLICT(device_id,role) DO UPDATE SET public_x963_b64=excluded.public_x963_b64`)
    .run(mac.device_id,'model_settings_pending',mac.principal_id,key.public_x963_b64,1000);
  const execute=async(s:RegisteredDevice,key:ReturnType<typeof pair>,draft:Record<string,unknown>)=>{
    const challenge=await keys.challenge(s,'model_settings'),statement={purpose:'model_settings',device_id:s.device_id,nonce:challenge.nonce,
      ...Object.fromEntries(['action','draft_id','expected_revision','change_sha256','expires_at_ms','principal_id'].map(field=>[field,draft[field]]))};
    const bytes=Buffer.from(JSON.stringify(statement));return {operation:`model_settings_${draft.action}`,control_id:'execute',request:{draft_id:draft.draft_id},
      statement_b64:bytes.toString('base64'),signature_b64:sign('sha256',bytes,key.privateKey).toString('base64')};
  };
  return {home,get control(){return control;},get authority(){return authority;},get keys(){return keys;},get probedProxy(){return probedProxy;},user,macKey,execute,get store(){return store;},publish,publishInput,legacyPending,reopen,setKeyRevalidate:(hook:typeof beforeKeyRevalidate)=>{beforeKeyRevalidate=hook;},setProbeStatus:(value:typeof probeStatus)=>{probeStatus=value;},setFail:(value:boolean)=>{fail=value;}};
}
test('one provider draft must pass its connection test before a paired device signs and saves it',async t=>{
 const f=fixture(t,true),authority=f.authority as ModelSettingsAuthority;
 authority.bootstrap({providers:[],roles:[]});
 const provider={id:'new-provider',display_name:'Provider',wire_protocol:'chat_completions',base_url:'https://provider.example/v1',credential_ref:'new-provider'};
 const draft=await f.control.dispatch(phone,{operation:'model_settings_set_key',request:{expected_revision:1,provider,credential_ref:provider.credential_ref,
   key:'synthetic-provider-1234',probe:{provider_ref:provider.id,model_id:'cheap-model',parameters:{}}}}) as Record<string,unknown>;
 assert.equal((await f.control.dispatch(phone,{operation:'model_settings_test',request:{draft_id:draft.draft_id}}) as {status:string}).status,'failed');
 await assert.rejects(f.control.dispatch(phone,await f.execute(phone,f.user,draft)),/MODEL_SETTINGS_PROBE_REQUIRED/);
 assert.equal(authority.read().desired,1);assert.equal(authority.read().providers.length,0);
 f.setProbeStatus('passed');await f.control.dispatch(phone,{operation:'model_settings_test',request:{draft_id:draft.draft_id}});
 await f.control.dispatch(phone,await f.execute(phone,f.user,draft));f.reopen();
 const state=(f.authority as ModelSettingsAuthority).read();assert.equal(state.desired,2);assert.equal(state.providers[0]?.id,provider.id);
 assert.equal(state.credentials[provider.credential_ref]?.test_status,'passed');assert.ok(state.credentials[provider.credential_ref]?.tested_at);
});
test('a paired Mac tests and signs a new Live provider, egress and call selection once',async t=>{
 const f=fixture(t,true),authority=f.authority as ModelSettingsAuthority;
 authority.bootstrap({providers:[],roles:[]});await f.publish();
 writeFileSync(join(f.home,'settings','egress.json'),JSON.stringify({'api.openai.com':'https://proxy.example'}));
 const provider={id:'openai-live-paios',display_name:'OpenAI',wire_protocol:'openai_live',base_url:'https://api.openai.com/v1',credential_ref:'openai-live-paios'};
 const role={id:'call.voice',profile:'owner',provider_ref:provider.id,model_id:'gpt-live-1',parameters:{voice:'marin'},ordered_fallbacks:[],activation_boundary:'brain_idle'};
 const request={expected_revision:1,provider,role,credential_ref:provider.credential_ref,key:'synthetic-live-1234',
   probe:{provider_ref:provider.id,model_id:role.model_id,parameters:role.parameters}};
 const draft=await f.control.dispatch(mac,{operation:'model_settings_set_key',request}) as Record<string,unknown>;
 f.setProbeStatus('passed');assert.equal((await f.control.dispatch(mac,{operation:'model_settings_test',request:{draft_id:draft.draft_id}}) as {status:string}).status,'passed');
 assert.equal(f.probedProxy,'https://proxy.example');
 await f.control.dispatch(mac,await f.execute(mac,f.macKey,draft));f.reopen();
 const saved=f.authority as ModelSettingsAuthority,state=saved.read();
 assert.equal(state.desired,2);assert.equal(state.providers[0]?.egress_proxy,'https://proxy.example');assert.deepEqual(state.roles,[role]);
 assert.equal(state.credentials[provider.credential_ref]?.test_status,'passed');
 await saved.activateIdle('brain',true);const live=resolveCallFront(saved,{instructions:'Fixture.'}).create({instructions:'Fixture.',onEvent:()=>{}});
 assert.deepEqual(live.soundVoice,{model:'gpt-live-1',voice:'marin'});live.close();
});
test('formal controls authorize the paired signing key, retain phone authorization, exact replay and payment isolation',async t=>{
  const f=fixture(t);
  assert.equal((await f.control.dispatch(mac,{operation:'model_settings_read'}) as {revision:number}).revision,0);
  for(const operation of ['draft','test','challenge','set_key','commit','undo','authorize_mac','pause','resume','catalog'])await assert.rejects(f.control.dispatch(mac,{operation:`model_settings_${operation}`,request:{}}),/MODEL_SETTINGS_MAC_UNAUTHORIZED/);
  await f.publish();
  assert.equal(f.keys.registered(mac,'model_settings')?.public_x963_b64,f.macKey.public_x963_b64);
  const auth=await f.control.dispatch(phone,{operation:'model_settings_draft',request:{action:'authorize_mac',expected_revision:0,device_id:'mac',public_x963_b64:f.macKey.public_x963_b64}}) as Record<string,unknown>;
  await f.control.dispatch(phone,await f.execute(phone,f.user,auth));assert.ok(f.keys.registered(mac,'model_settings'));
  assert.deepEqual(await f.control.dispatch(phone,{operation:'model_settings_pending_macs'}),{items:[],next_offset:null});
  const draft=await f.control.dispatch(mac,{operation:'model_settings_draft',request:{expected_revision:1,providers:[],roles:[],change_summary:'Change routes'}}) as Record<string,unknown>;
  const signed=await f.execute(mac,f.macKey,draft);
  assert.deepEqual(await f.control.dispatch(mac,signed),{environment_id:'fixture',desired:2,groups:{}});assert.deepEqual(await f.control.dispatch(mac,signed),{environment_id:'fixture',desired:2,groups:{}});
  await assert.rejects(f.control.dispatch(mac,{...signed,operation:'model_settings_pause'}),/MODEL_SETTINGS_ACTION_MISMATCH/);
  await assert.rejects(f.control.dispatch(mac,{...signed,signature_b64:Buffer.from('different').toString('base64')}),/MODEL_SETTINGS_REPLAY_CONFLICT/);
  await assert.rejects(f.keys.challenge(mac,'phone_unlock'),/PAYMENT_SETTINGS_DEVICE_REQUIRED/);
});
test('failed authority CAS does not consume nonce or authorize Mac; same signed request can be retried',async t=>{
  const f=fixture(t);f.legacyPending();const draft=await f.control.dispatch(phone,{operation:'model_settings_draft',request:{action:'authorize_mac',expected_revision:0,device_id:'mac',public_x963_b64:f.macKey.public_x963_b64}}) as Record<string,unknown>;
  const signed=await f.execute(phone,f.user,draft);f.setFail(true);
  await assert.rejects(f.control.dispatch(phone,signed),/MODEL_SETTINGS_CAS/);assert.equal(f.keys.registered(mac,'model_settings'),undefined);
  f.setFail(false);await f.control.dispatch(phone,signed);assert.ok(f.keys.registered(mac,'model_settings'));
});
test('cached exact phone authorization recovers a lost registry commit without replaying authority mutation',async t=>{
 const f=fixture(t);f.legacyPending();const draft=await f.control.dispatch(phone,{operation:'model_settings_draft',request:{action:'authorize_mac',expected_revision:0,device_id:'mac',public_x963_b64:f.macKey.public_x963_b64}}) as Record<string,unknown>;
 const input=await f.execute(phone,f.user,draft);const original=f.store.tx.bind(f.store);let crash=true;
 f.store.tx=mutation=>original(()=>{const value=mutation();if(crash)throw Error('crash after authority commit');return value;});
 await assert.rejects(f.control.dispatch(phone,input),/crash after authority commit/);assert.equal(f.keys.registered(mac,'model_settings'),undefined);
 crash=false;await f.control.dispatch(phone,input);assert.ok(f.keys.registered(mac,'model_settings'));assert.equal(f.authority.read().desired,1);
});
test('publication authenticates the paired identity, binds its device and key, consumes nonce and grants only model settings',async t=>{
 const f=fixture(t),input=await f.publishInput();
 await assert.rejects(f.control.dispatch({...mac,device_id:'victim'},input),/PAYMENT_SIGNATURE_INVALID/);
 const different=pair();await assert.rejects(f.control.dispatch(mac,{...input,request:{public_x963_b64:different.public_x963_b64}}),/PAYMENT_SIGNATURE_INVALID/);
 const forged=await f.publishInput(mac,f.macKey,generateKeyPairSync('x25519').privateKey);
 await assert.rejects(f.control.dispatch(mac,forged),/PAYMENT_SIGNATURE_INVALID/);
 await f.control.dispatch(mac,input);await assert.rejects(f.control.dispatch(mac,input),/PAYMENT_CHALLENGE_INVALID/);
 assert.ok(f.keys.pendingModelSettings(mac));assert.equal(f.keys.registered(mac,'model_settings')?.public_x963_b64,f.macKey.public_x963_b64);
 assert.ok((await f.keys.challenge(mac,'model_settings')).nonce);
 await assert.rejects(f.keys.challenge(mac,'keys_register'),/PAYMENT_SETTINGS_DEVICE_REQUIRED/);
 assert.deepEqual(f.store.db.prepare('SELECT role FROM device_keys WHERE device_id=? ORDER BY role').all('mac').map(row=>row.role),['model_settings','model_settings_pending']);
});
test('phone pending projection includes unpublished Macs, then the exact fingerprint; approval rejects a changed publication',async t=>{
 const f=fixture(t);
 const pending=()=>f.control.dispatch(phone,{operation:'model_settings_pending_macs'}) as Promise<{items:{device_id:string;key_sha256:string|null;public_x963_b64:string|null}[]}>;
 assert.equal((await pending()).items[0]!.key_sha256,null);f.legacyPending();
 const item=(await pending()).items[0]!;assert.equal(item.public_x963_b64,f.macKey.public_x963_b64);
 assert.equal(item.key_sha256,createHash('sha256').update(Buffer.from(f.macKey.public_x963_b64,'base64')).digest('hex'));
 await assert.rejects(f.control.dispatch(mac,{operation:'model_settings_pending_macs'}),/PAYMENT_SETTINGS_DEVICE_REQUIRED/);
 const draft=await f.control.dispatch(phone,{operation:'model_settings_draft',request:{action:'authorize_mac',expected_revision:0,device_id:'mac',public_x963_b64:item.public_x963_b64}}) as Record<string,unknown>;
 const signed=await f.execute(phone,f.user,draft),replacement=pair();
 await f.control.dispatch(mac,await f.publishInput(mac,replacement));
 await assert.rejects(f.control.dispatch(phone,signed),/MODEL_SETTINGS_MAC_KEY_CHANGED/);assert.equal(f.authority.read().desired,0);
});

test('paired key publication enables immediate durable settings changes and replaces the signing key',async t=>{
 const f=fixture(t,true);
 const brain={id:'brain',profile:'owner',provider_ref:'deepseek',model_id:'deepseek-flash',parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle' as const};
 (f.authority as ModelSettingsAuthority).bootstrap({providers:[{id:'deepseek',display_name:'DeepSeek',wire_protocol:'chat_completions',base_url:'https://deepseek.example/v1',credential_ref:null}],roles:[brain]});
 await f.publish();
 const routes=await f.control.dispatch(mac,{operation:'model_settings_draft',request:{expected_revision:1,roles:[{...brain,parameters:{reasoning_effort:'high'}}]}}) as Record<string,unknown>;
 await f.control.dispatch(mac,await f.execute(mac,f.macKey,routes));
 assert.equal(f.authority.read().roles[0]!.parameters.reasoning_effort,'high');f.reopen();
 assert.equal(f.authority.read().roles[0]!.parameters.reasoning_effort,'high');
 const prepare=()=>f.control.dispatch(mac,{operation:'model_settings_draft',request:{action:'pause',
   expected_revision:f.authority.read().desired,pause_on_limit:true}}) as Promise<Record<string,unknown>>;
 const draft=await prepare();await f.control.dispatch(mac,await f.execute(mac,f.macKey,draft));
 assert.equal(f.authority.read().desired,3);f.reopen();
 assert.equal(f.keys.registered(mac,'model_settings')?.public_x963_b64,f.macKey.public_x963_b64);
 const replacement=pair();await f.control.dispatch(mac,await f.publishInput(mac,replacement));f.reopen();
 const next=await prepare();
 await assert.rejects(f.control.dispatch(mac,await f.execute(mac,f.macKey,next)),/PAYMENT_SIGNATURE_INVALID/);
 await f.control.dispatch(mac,await f.execute(mac,replacement,next));assert.equal(f.authority.read().desired,4);
 f.setKeyRevalidate(async()=>{throw Error('PAIRED_DEVICE_REVOKED');});
 await assert.rejects(f.control.dispatch(mac,{operation:'model_settings_challenge'}),/PAIRED_DEVICE_REVOKED/);
});

test('failed paired-key registration rolls back both roles and retains its challenge for retry',async t=>{
 const f=fixture(t),input=await f.publishInput();
 f.store.db.exec(`CREATE TEMP TRIGGER fail_self_key BEFORE INSERT ON device_keys WHEN NEW.role='model_settings'
   BEGIN SELECT RAISE(ABORT,'SELF_KEY_WRITE_FAILED'); END;`);
 await assert.rejects(f.control.dispatch(mac,input),/SELF_KEY_WRITE_FAILED/);
 assert.equal(f.keys.pendingModelSettings(mac),undefined);assert.equal(f.keys.registered(mac,'model_settings'),undefined);
 f.store.db.exec('DROP TRIGGER fail_self_key');await f.control.dispatch(mac,input);
 assert.equal(f.keys.registered(mac,'model_settings')?.public_x963_b64,f.macKey.public_x963_b64);
});

test('an old successful phone authorization cannot replace a later self-registered signing key',async t=>{
 const f=fixture(t,true);f.legacyPending();
 const draft=await f.control.dispatch(phone,{operation:'model_settings_draft',request:{action:'authorize_mac',
   expected_revision:0,device_id:mac.device_id,public_x963_b64:f.macKey.public_x963_b64}}) as Record<string,unknown>;
 const approval=await f.execute(phone,f.user,draft);await f.control.dispatch(phone,approval);
 const replacement=pair();await f.control.dispatch(mac,await f.publishInput(mac,replacement));f.reopen();
 await assert.rejects(f.control.dispatch(phone,approval),/MODEL_SETTINGS_MAC_AUTHORIZATION_SUPERSEDED/);
 assert.equal(f.keys.registered(mac,'model_settings')?.public_x963_b64,replacement.public_x963_b64);
 assert.equal(f.authority.read().desired,1);
});

for(const scenario of ['restore','published','self-published','self-race','superseded','race'] as const)test(`I2 durable Mac rotation reconciles target generation after outer COMMIT failure: ${scenario}`,async t=>{
  const f=fixture(t,true),keyA=f.macKey,keyB=pair(),keyC=pair();
  const authorize=async(key:ReturnType<typeof pair>,expected_revision:number)=>{
    f.legacyPending(key);
    const draft=await f.control.dispatch(phone,{operation:'model_settings_draft',request:{action:'authorize_mac',expected_revision,
      device_id:mac.device_id,public_x963_b64:key.public_x963_b64}}) as Record<string,unknown>;
    return f.execute(phone,f.user,draft);
  };
  await f.control.dispatch(phone,await authorize(keyA,0));
  assert.equal(f.keys.registered(mac,'model_settings')?.public_x963_b64,keyA.public_x963_b64);
  const rotation=await authorize(keyB,1);
  // This constraint is deferred until the real outer Payment DB COMMIT. The settings DB commits independently first.
  f.store.db.exec(`PRAGMA foreign_keys=ON;
    CREATE TEMP TABLE i2_commit_parent(id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE i2_commit_child(parent INTEGER REFERENCES i2_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER i2_fail_outer_commit AFTER UPDATE ON device_keys WHEN NEW.role='model_settings'
      BEGIN INSERT INTO i2_commit_child VALUES(1); END;`);
  await assert.rejects(f.control.dispatch(phone,rotation),/FOREIGN KEY constraint failed/);
  assert.equal(f.store.db.isTransaction,false);
  assert.equal(f.authority.read().desired,2,'the separate settings DB durably committed B approval');
  assert.equal(f.keys.registered(mac,'model_settings')?.public_x963_b64,keyA.public_x963_b64,'Payment COMMIT rolled back to A');
  f.reopen();
  assert.equal(f.authority.read().desired,2);assert.equal(f.keys.registered(mac,'model_settings')?.public_x963_b64,keyA.public_x963_b64);
  if(scenario==='self-published'||scenario==='self-race'){
    const publication=await f.publishInput(mac,keyC),publish=()=>f.control.dispatch(mac,publication);
    if(scenario==='self-published'){await publish();f.reopen();}
    else f.setKeyRevalidate(async source=>{
      if(source.device_id===mac.device_id){f.setKeyRevalidate(undefined);await publish();}
    });
    await assert.rejects(f.control.dispatch(phone,rotation),/MODEL_SETTINGS_MAC_AUTHORIZATION_SUPERSEDED/);
    assert.equal(f.keys.registered(mac,'model_settings')?.public_x963_b64,keyC.public_x963_b64);
    assert.equal(f.authority.read().desired,2);
  }else if(scenario==='superseded'||scenario==='race'){
    const later=await authorize(keyC,2);
    if(scenario==='superseded'){await f.control.dispatch(phone,later);f.reopen();}
    else f.setKeyRevalidate(async source=>{
      if(source.device_id===mac.device_id){f.setKeyRevalidate(undefined);await f.control.dispatch(phone,later);}
    });
    await assert.rejects(f.control.dispatch(phone,rotation),/MODEL_SETTINGS_MAC_AUTHORIZATION_SUPERSEDED/);
    assert.equal(f.keys.registered(mac,'model_settings')?.public_x963_b64,keyC.public_x963_b64);
    assert.equal(f.authority.read().desired,3);
  }else{
    if(scenario==='published')f.legacyPending(keyC);
    await f.control.dispatch(phone,rotation);
    assert.equal(f.keys.registered(mac,'model_settings')?.public_x963_b64,keyB.public_x963_b64,'existing A cannot satisfy cached approval for B');
    if(scenario==='published')assert.equal(f.keys.pendingModelSettings(mac)?.public_x963_b64,keyC.public_x963_b64,'unapproved C stays pending');
    const draft=await f.control.dispatch(mac,{operation:'model_settings_draft',request:{action:'resume',expected_revision:2}}) as Record<string,unknown>;
    await f.control.dispatch(mac,await f.execute(mac,keyB,draft));
    assert.equal(f.authority.read().desired,3,'the approved target B can actually sign');
    await f.control.dispatch(phone,rotation);assert.equal(f.authority.read().desired,3,'exact replay does not repeat the authority mutation');
  }
});
