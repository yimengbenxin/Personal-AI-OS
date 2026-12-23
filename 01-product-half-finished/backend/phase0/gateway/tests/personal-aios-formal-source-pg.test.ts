import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createPostgresPool } from '../../../services/platform-data/src/postgres-pool.ts';
import { createRealtimeAuthorityRepository } from '../../../services/platform-data/src/realtime-authority-repository.ts';
import { createProductionRealtimeIdentityPort } from '../../../services/platform-data/src/realtime-identity-issuer.ts';
import { createProductionStructuralEquality } from '../../../services/realtime-core/src/production-owner-ports.ts';
import { RealtimeSessionService } from '../../../services/realtime-core/src/realtime-session-service.ts';
import { assertCanonicalTimestamp } from '../../../services/realtime-core/src/types.ts';
import { createPairedTerminalAuthorities, DEVICE_SESSION_PURPOSE } from '../src/paired-device-authority.ts';
import { pairDevice } from '../src/paired-device-registration.ts';
import { FormalSourceAuthority, createAppleCyclingTypedSourceResolver } from '../src/personal-aios-formal-source.ts';
import type { RealtimeBootstrapConnectedInput } from '../src/realtime-public-control-runtime.ts';
const databaseUrl = process.env.PAIOS_FORMAL_SOURCE_TEST_DATABASE_URL;
const connect = (url:string) => {const value=new URL(url);return createPostgresPool({host:value.hostname,port:Number(value.port),database:value.pathname.slice(1),user:value.username,password:value.password,max:4});};
test('actual T02 PostgreSQL bootstrap + paired-device bearer owner/consent + producer family scope; fresh source fence', {skip:databaseUrl===undefined}, async()=>{
  const parsed=new URL(databaseUrl!);assert.equal(parsed.hostname,'127.0.0.1');assert.equal(parsed.port,'55439');
  const admin=connect(databaseUrl!),name='formal_source_'+randomUUID().replaceAll('-','');await admin.query('CREATE DATABASE '+name);
  parsed.pathname='/'+name;const pool=connect(parsed.href),now=Date.now(),at=assertCanonicalTimestamp(new Date(now).toISOString());
  const clock={now:()=>at},identity=createProductionRealtimeIdentityPort({clock}),equality=createProductionStructuralEquality();
  const user=identity.createConnectionId({deviceId:'source-fixture',requestId:'user'});
  const operations=['bootstrap','realtime_e2ee_key_resolve','connected_credential_refresh','media_stop','end_continuity','handoff'];
  let devices:Awaited<ReturnType<typeof createPairedTerminalAuthorities>>|undefined;
  try {
    const migrations=new URL('../../../migrations/',import.meta.url);for(const file of (await readdir(migrations)).filter(file=>file.endsWith('.up.sql')).sort())await pool.query(await readFile(new URL(file,migrations),'utf8'));
    const pairing=await pairDevice({pool,identity,ownerUserId:user,origin:'https://ai.example.invalid',now:()=>now,
      registration:Buffer.from(JSON.stringify({public_raw32_base64url:Buffer.alloc(32,1).toString('base64url'),
        public_sha256:createHash('sha256').update(Buffer.alloc(32,1)).digest('hex')}))});
    const device=pairing.device_id;
    const authorities=await createPairedTerminalAuthorities({pool,listenerPool:pool,now:()=>now,leaseMs:3600000});devices=authorities;
    const t03=authorities.forDevice(device),principal=user,capability=t03.readCurrentAuthority().capabilityRef;

    const repository=createRealtimeAuthorityRepository(pool),service=new RealtimeSessionService({repository,policy:authorities.policy.port,
      activityAcceptance:authorities.activityAcceptance.port,transportDisconnection:{verify:async()=>{throw new Error('UNEXPECTED_DISCONNECTION');}},identity,clock,equality});
    authorities.bindCurrentBinding(lookup=>service.readCurrentBinding(lookup));
    const started=await service.bootstrap({requestId:'formal-bootstrap',idempotencyKey:'formal-bootstrap',mode:'initial',userId:user,deviceId:device,
      capabilities:['data'],purpose:DEVICE_SESSION_PURPOSE,occurredAt:at,governance:pairing.governance});
    const current=await service.readCurrentBinding({realtimeSessionRef:started.realtimeSessionRef});assert.ok(current);
    assert.equal(current.session.userId,user);assert.equal(current.lease.userId,user);assert.equal(current.session.binding.state,'connected');
    const input={request:{bootstrap_mode:'initial',requested_media:{data:true,audio:false,video:false},device_id:device,start:{device_id:device,started_at:at}},bearer:{principal,deviceId:device,capabilityRef:capability,scopes:operations},governance:pairing.governance,authority:{},
      currentBinding:{realtimeSessionRef:started.realtimeSessionRef,deviceLeaseRef:started.deviceLeaseRef,continuityId:started.continuityId,connectionEpoch:started.connectionEpoch},
      enabledMedia:{data:true,audio:false,video:false}} as unknown as RealtimeBootstrapConnectedInput;
    const resolver=createAppleCyclingTypedSourceResolver({t03,producer:{device_id:device,device_type:'phone',channel:'rtc_typed_text'},now:()=>now});
    const sourceAuthority=new FormalSourceAuthority({ownerContext:t03.ownerContext,readCurrentBinding:lookup=>service.readCurrentBinding(lookup),
      sameRef:(a,b)=>equality.same(a as never,b as never),resolveSource:resolver,now:()=>now});
    const source=await sourceAuthority.authenticate(sourceAuthority.credentialForBootstrap(input));
    assert.equal(source.principal_id,user);assert.equal(source.device_id,device);assert.equal(source.device_type,'phone');
    assert.equal(source.consent_ref,(pairing.governance.consent_record_refs as string[])[0]);assert.equal('token_sha256' in source,false);
    const forged={...input,bearer:{...input.bearer,principal:{opaque_ref:'forged'}}};
    await assert.rejects(sourceAuthority.authenticate(sourceAuthority.credentialForBootstrap(forged)),{message:'PAIRED_DEVICE_BEARER_MISMATCH'});
    await pool.query('UPDATE device_leases SET lease_version=lease_version+1,fencing_token=fencing_token+1 WHERE lease_ref_id=$1',[(started.deviceLeaseRef as any).ref_id]);
    const renewed=await sourceAuthority.revalidate(source);assert.equal(renewed.route_version,source.route_version);
    await pool.query('UPDATE realtime_sessions SET connection_epoch=connection_epoch+1 WHERE session_ref_id=$1',[(started.realtimeSessionRef as any).ref_id]);
    await assert.rejects(sourceAuthority.revalidate(source),/OWNER_BINDING_DENIED|AUTHORITY_CONFLICT/);
    console.log(JSON.stringify({canonical_user_id:user,canonical_device_id:device,consent_ref:source.consent_ref,initial_route:source.route_version,renewed_route:renewed.route_version,renewal_source:'direct-isolated-DB-version-fence-change',epoch_negative:'direct-isolated-DB-mutation',evidence:'formal-source-pg',database:name,actual_user_owner:true,consent_source:'paired-device-authority',family_scope:'fixture-owned-phone',route_source:'typed-resolver-v2:T02-stable-binding+producer+paired-device-principal',pg_bootstrap:true}));
  } finally {await devices?.close();await pool.end();await admin.query('DROP DATABASE '+name+' WITH (FORCE)');await admin.end();}
});
