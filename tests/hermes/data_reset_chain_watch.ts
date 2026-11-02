/** Real Watch/pairing/realtime producers. Only authenticated transport is a fake port. */
import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Readable} from 'node:stream';
import {createRequire} from 'node:module';

const [mode,root,configuration,stateFile,appearanceDirectory]=process.argv.slice(2);
const backend=join(root!,'01-product-half-finished/backend');
const load=(path:string)=>import(pathToFileURL(join(backend,path)).href);
const {createPostgresPool}=await load('services/platform-data/src/postgres-pool.ts');
const {migrateDatabase}=await load('services/platform-data/src/schema-migrator.ts');
const {createProductionRealtimeIdentityPort}=await load('services/platform-data/src/realtime-identity-issuer.ts');
const {createRealtimeAuthorityRepository}=await load('services/platform-data/src/realtime-authority-repository.ts');
const {createProductionRealtimeCanonicalDeviceIdentityIssuer}=await load('services/platform-data/src/realtime-canonical-device-issuer.ts');
const {createApplePhysicalCanaryBindingPostgres}=await load('services/platform-data/src/apple-physical-canary-binding-postgres.ts');
const {pairDevice}=await load('phase0/gateway/src/paired-device-registration.ts');
const {readActivePairedDevice,createPairedDeviceAuthority}=await load('phase0/gateway/src/paired-device-authority.ts');
const {AvatarProfileService}=await load('phase0/gateway/src/avatar-profile.ts');
const {createAppearanceImages}=await load('phase0/gateway/src/avatar-appearance-images.ts');
const pool=createPostgresPool(JSON.parse(configuration!)),repository=createRealtimeAuthorityRepository(pool);
const identity=createProductionRealtimeIdentityPort({clock:{now:()=>new Date().toISOString()}});

async function primary(auth:any,suffix:string){
  const at=new Date().toISOString(),continuityId=identity.createContinuityId({userId:auth.userId,requestId:suffix});
  const realtimeSessionRef=identity.createSessionRef({userId:auth.userId,continuityId,requestId:suffix});
  const deviceLeaseRef=identity.createDeviceLeaseRef({sessionRef:realtimeSessionRef,deviceId:auth.deviceId,requestId:suffix});
  const binding={realtimeSessionRef,deviceLeaseRef,deviceId:auth.deviceId,continuityId,connectionEpoch:'1',
    state:'connected',provider:'synthetic',transportSessionAlias:suffix,roomAlias:suffix,deviceAlias:auth.deviceId};
  await repository.transaction('chain.primary',async(tx:any)=>{
    await tx.writeSession({record:{realtimeSessionRef,activeDeviceLeaseRef:deviceLeaseRef,activeDeviceId:auth.deviceId,
      userId:auth.userId,continuityId,state:'active',continuityState:'active',connectionEpoch:'1',revision:'1',
      continuityExpiresAt:auth.expiresAt,lastAcceptedUserActivityAt:at,binding}});
    await tx.writeLease({record:{deviceLeaseRef,realtimeSessionRef,deviceId:auth.deviceId,userId:auth.userId,continuityId,
      state:'active',capabilities:auth.capabilities,purpose:auth.purpose,policyDecisionRef:auth.policyDecisionRef,
      revocable:true,leaseVersion:'1',fencingToken:'1',issuedAt:at,expiresAt:auth.expiresAt}});
    await tx.writeBinding({expectedConnectionEpoch:'1',binding});
  });
  return {realtimeSessionRef,iphoneDeviceLeaseRef:deviceLeaseRef};
}

try{
  if(mode==='migrate'){
    const result=await migrateDatabase(pool,join(backend,'migrations'));
    assert.equal(result.status,'migrated');
  }else if(mode==='legacy'){
    const key=randomBytes(32),pairing=await pairDevice({pool,identity,origin:'https://chain.livekit.cloud',
      registration:Buffer.from(JSON.stringify({public_raw32_base64url:key.toString('base64url'),
        public_sha256:createHash('sha256').update(key).digest('hex')}))});
    const phone=await createPairedDeviceAuthority({pool,deviceId:pairing.device_id});
    const auth=await phone.formalWatchPrimaryAuthority.resolve({deviceId:pairing.device_id,principal:pairing.user_id});
    await phone.close();
    const source=createApplePhysicalCanaryBindingPostgres({pool,identity,
      canonicalDeviceIssuer:createProductionRealtimeCanonicalDeviceIdentityIssuer(),formalPrimaryAuthority:{resolve:async()=>auth}});
    const session=await primary(auth,'chain-n15'),requestId=randomUUID(),installationId=randomUUID();
    const binding=await source.mutateFormal({action:'register',requestId,idempotencyKey:requestId,
      expectedPairVersion:'0',installationId,ttlSeconds:600,...session},auth);
    const credential=await source.credential({action:'issue',requestId:randomUUID(),watchDeviceId:binding.watch.deviceId,
      installationId,expectedPairVersion:binding.pairVersion},auth);
    assert.equal((await source.resolveCredential(credential.token)).binding.bindingId,binding.bindingId);
    const sharp=createRequire(join(backend,'phase0/gateway/package.json'))('sharp');
    const jpeg=await sharp({create:{width:8,height:8,channels:3,background:{r:30,g:60,b:90}}}).jpeg().toBuffer();
    const images=createAppearanceImages({directory:appearanceDirectory,publicOrigin:'https://assets.example',
      authenticate:async()=>({principal_id:auth.userId,device_id:auth.deviceId})});
    const request=Object.assign(Readable.from([jpeg]),{url:'/v1/appearance/images',method:'POST',headers:{'content-type':'image/jpeg'}});
    let code=0,body='';
    await images.handle(request,{writeHead:(status:number)=>{code=status;},end:(value:string)=>{body=value;}});
    assert.equal(code,201);const look=JSON.parse(body);
    const avatar=new AvatarProfileService({pool,looks:[{...look,vidu_avatar_id:'synthetic-ready'}]});
    await avatar.change({principal_id:auth.userId,device_id:auth.deviceId,command_id:'chain-avatar',
      expected_version:0,look_id:look.look_id,owner_request:'synthetic avatar request'});
    const profile=await avatar.read(auth.userId);assert.equal(profile.look_id,look.look_id);
    await writeFile(stateFile!,JSON.stringify({auth,pairing,binding,credential,look,profile}),{mode:0o600});
  }else{
    const {auth,pairing,binding,credential,look,profile}=JSON.parse(await readFile(stateFile!,'utf8'));
    const images=createAppearanceImages({directory:appearanceDirectory,publicOrigin:'https://assets.example',
      authenticate:async()=>({principal_id:auth.userId,device_id:auth.deviceId})});
    assert.deepEqual(await images.resolveLook(auth.userId,look.look_id),look);
    assert.deepEqual(await new AvatarProfileService({pool,looks:[]}).read(auth.userId),profile);
    const source=createApplePhysicalCanaryBindingPostgres({pool,identity,
      canonicalDeviceIssuer:createProductionRealtimeCanonicalDeviceIdentityIssuer(),formalPrimaryAuthority:{resolve:async()=>auth}});
    const result=await source.readFormal({},auth);
    assert.equal(result.pairState.status,'active');
    assert.equal(result.binding.kind,'t02.apple.watch-binding.v2');
    for(const field of ['bindingId','installationId','pairVersion'])assert.equal(result.binding[field],binding[field]);
    assert.equal(result.binding.watch.deviceId,binding.watch.deviceId);
    assert.equal(result.binding.iphone.deviceId,binding.iphone.deviceId);
    const paired=await readActivePairedDevice(pool,auth.deviceId);
    assert.equal(paired.userId,pairing.user_id);
    const phone=await createPairedDeviceAuthority({pool,deviceId:auth.deviceId});
    assert.equal((await phone.bearer.resolve({tokenSha256:createHash('sha256').update(pairing.token).digest('hex'),
      operation:'bootstrap'})).deviceId,auth.deviceId);
    await phone.close();
    if(mode==='after'){
      await assert.rejects(source.resolveCredential(credential.token),/service_unavailable/);
      await primary(auth,'n16-new');
    }
    assert.equal((await source.resolveCredential(credential.token)).binding.bindingId,binding.bindingId);
    assert.equal((await pool.query("SELECT count(*)::int n FROM apple_physical_canary_bindings WHERE companion_source='apple_watch_binding_v1'")).rows[0].n,0);
  }
  console.log(JSON.stringify({watch:mode,real_producers:true}));
}finally{await pool.end();}
