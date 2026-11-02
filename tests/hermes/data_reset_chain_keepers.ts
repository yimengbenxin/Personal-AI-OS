/** Keep-set writes and restart reads use the same shipped authorities as the product. */
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {generateKeyPairSync,createHash,sign} from 'node:crypto';

let input='';for await(const part of process.stdin)input+=part;
const {mode,root,roots,stateFile,principal,device}=JSON.parse(input),central=join(roots.owner,'central-storage');
const src=join(root,'01-product-half-finished/backend/services/personal-aios-integration/src');
const load=(path:string)=>import(pathToFileURL(join(src,path)).href);
const {PosixStorage}=await load('storage.ts'),storage=new PosixStorage(central);
const {VoiceprintRegistry}=await load('voiceprint/registry.ts'),{loadRegistryCipher}=await load('voiceprint/cipher.ts');
const {PaymentStore}=await load('payment/store.ts'),{PaymentKeys}=await load('payment/keys.ts');
const {ModelSettingsAuthority}=await load('model-settings.ts'),{PersonalityZone}=await load('personality/zone.ts');
const {effectConsent}=await load('effect-consent.ts'),{nativeApprovalId}=await load('voiceprint/confirmation.ts');
const {EnabledPackages}=await load('capability/registry/selection.ts');
const {readPackage}=await load('capability/registry/registry.ts'),{packageDigest}=await load('capability/registry/checks.ts');
const {CameraCapturePolicies}=await load('visual/store.ts');
const model={id:'synthetic-chain',sha256:'a'.repeat(64),dim:16};
const registry=new VoiceprintRegistry(storage,model,{cipher:await loadRegistryCipher(join(roots.secrets,'voiceprint.key'))});
const payment=PaymentStore.open(join(central,'payment'));
const settings=ModelSettingsAuthority.open(roots.models,{environment_id:'synthetic-chain',
  master_key_file:join(roots.secrets,'model-settings-master.key'),activate:async()=>{}});
const zone=new PersonalityZone(storage),camera=new CameraCapturePolicies(storage);
const source={principal_id:principal,device_id:device,device_type:'phone',channel:'synthetic',consent_ref:'synthetic',output_modes:['text']};
const keys=new PaymentKeys({store:payment,challenge_ttl_s:60,revalidate:async()=>source});
const d={principal_id:principal,device_id:source.device_id,device_type:'phone',processed_event_id:'d:chain',
  origin:'explicit_user_prompt',media_type:'text',user_identity:principal,content:{text:'synthetic consent request'},
  processing:{path_id:'text'},source:{channel:'chat'},speakers:[]};
const context={run_id:'chain-run',session_id:'chain-session',tool_call_id:'chain-call'};
const ports={admission:{find:()=>({d,record:{...context,state:'running'}})},storage,
  ownerOrigin:async()=>d,paymentSource:()=>({ride_allowed:false})};
const effect={kind:'send',recipient:'synthetic-recipient',task_type:'synthetic-send',requested:true};
const enabled=new EnabledPackages(storage,{tools:new Map()},{capability:async()=>({})});
try{
  if(mode==='seed'){
    settings.bootstrap({providers:[{id:'synthetic',display_name:'Synthetic',wire_protocol:'chat_completions',
      base_url:'https://models.example.com/v1',credential_ref:'synthetic-key'}],roles:[{id:'brain',profile:'owner',
      provider_ref:'synthetic',model_id:'synthetic',parameters:{context_limit:32768,max_output_tokens:16},
      ordered_fallbacks:[],activation_boundary:'brain_idle'}]},{'synthetic-key':'synthetic-key'});
    const embedding=new Float32Array(16);embedding[0]=1;
    await registry.enrollOwner({speaker_model:model,channel:'phone_app',mode:'replace',
      samples:Array.from({length:5},()=>({embedding,speech_ms:2500}))});
    const guest=new Float32Array(16);guest[1]=1;
    await registry.identify(guest,{mode:'observe',speech_ms:2500,observed_at:new Date().toISOString(),channel:'phone_app'});
    await zone.call(principal,{action:'apply',expected_version:0,content:'表达：用短句'},'chain-persona');
    await camera.set(source,{enabled:false});
    await effectConsent(ports,context,effect,true,false,'chain-approval',{
      confirmation_id:nativeApprovalId(principal,context.run_id,'chain-approval'),confirmed_by:principal,
      surface:{device_id:source.device_id,device_type:'phone'},confirmed_at:new Date().toISOString()});
    payment.setPolicy({...payment.policy(principal),voice_enabled:true});
    payment.setLock({device_id:source.device_id,principal_id:principal,device_type:'phone',enabled:true,relock_s:30,updated_at_ms:Date.now()});
    const pair=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),jwk=pair.publicKey.export({format:'jwk'});
    const publicBytes=Buffer.concat([Buffer.from([4]),Buffer.from(jwk.x!,'base64url'),Buffer.from(jwk.y!,'base64url')]);
    const {nonce}=await keys.challenge(source,'keys_register');
    const statement=Buffer.from(JSON.stringify({purpose:'keys_register',device_id:source.device_id,nonce,
      role:'device',key_sha256:createHash('sha256').update(publicBytes).digest('hex')}));
    await keys.register(source,{role:'device',public_x963_b64:publicBytes.toString('base64'),
      statement_b64:statement.toString('base64'),signature_b64:sign('sha256',statement,pair.privateKey).toString('base64')});
    const packageRoot=join(root,'capability/packages/meeting-assistant');
    const manifest=JSON.parse(await readFile(join(packageRoot,'plugin.json'),'utf8'));
    await enabled.replace({principal_id:principal,scope:'owner'},{name:manifest.name,expected:null,
      next:{name:manifest.name,version:manifest.version,digest:packageDigest(await readPackage(packageRoot)),root:packageRoot,manifest}});
  }
  const snapshot={model:settings.read(),resolved:settings.resolve('synthetic-chain','owner','brain',1),
    training:await registry.owner('phone_app'),clusters:await registry.clusters(),policy:payment.policy(principal),locks:payment.locks(principal),
    deviceKey:keys.registered(source,'device'),persona:await zone.read(principal),camera:await camera.policyForConnect(source),
    consent:await effectConsent(ports,context,effect),system:await enabled.enabled(principal)};
  assert.equal(snapshot.training.enrolled,true);assert.equal(snapshot.training.samples,5);
  assert.equal(snapshot.clusters.length,1);  // Unattributed clusters are kept until owner linkage can be ruled out.
  assert.equal(snapshot.consent.status,'allowed');assert.ok(snapshot.deviceKey);assert.equal(snapshot.system.length,1);
  if(mode==='seed')await writeFile(stateFile,JSON.stringify(snapshot),{mode:0o600});
  else{
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot)),JSON.parse(await readFile(stateFile,'utf8')));
    assert.equal(payment.events().length,0);
    await enabled.recover();
  }
  console.log(JSON.stringify({keepers:mode,settings:true,authorization:true,training:true,system:true}));
}finally{settings.close();payment.close();await registry.close();await storage.close();}
