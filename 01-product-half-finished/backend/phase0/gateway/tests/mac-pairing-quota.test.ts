import {strict as assert} from 'node:assert';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {createPostgresPool} from '../../../services/platform-data/src/postgres-pool.ts';
import {createGlassesEnrollment} from '../src/paired-device-registration.ts';

const pgUrl=process.env.PAIOS_FORMAL_SOURCE_TEST_DATABASE_URL;
const registration=()=>{
  const raw=Buffer.alloc(32,17);
  return {device_type:'mac',capabilities:['display','chat_ui','desktop_tools'],label:'Study Mac',
    public_raw32_base64url:raw.toString('base64url'),public_sha256:createHash('sha256').update(raw).digest('hex')};
};
async function fixture(t:import('node:test').TestContext){
  const url=new URL(pgUrl!);assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'55439');
  const options={host:url.hostname,port:Number(url.port),user:url.username,max:8};
  const admin=createPostgresPool({...options,database:url.pathname.slice(1)});
  const database='mac_quota_'+randomUUID().replaceAll('-','');await admin.query('CREATE DATABASE '+database);
  const pool=createPostgresPool({...options,database});
  t.after(async()=>{await pool.end();await admin.query('DROP DATABASE '+database+' WITH (FORCE)');await admin.end();});
  await pool.query('CREATE TABLE paired_devices (device_id uuid PRIMARY KEY)');
  await pool.query(await readFile(new URL('../../../migrations/0020_mac_pairing_requests.up.sql',import.meta.url),'utf8'));
  let clock=Date.now();
  const enrollment=createGlassesEnrollment({pool,identity:{createConnectionId:()=>assert.fail('request does not mint identity')},
    origin:'https://api.example',artifactDirectory:'/unused',activate:async()=>assert.fail('request does not activate'),now:()=>clock});
  const count=async()=>Number((await pool.query('SELECT count(*) AS count FROM mac_pairing_requests')).rows[0]!.count);
  return {pool,enrollment,count,advance:()=>{clock+=300_000;}};
}

test('Mac request stores only canonical validated registration fields',{skip:!pgUrl},async t=>{
  const {pool,enrollment}=await fixture(t),valid=registration();
  await enrollment.requestMac({...valid,untrusted_padding:'x'.repeat(100_000)});
  const stored=(await pool.query('SELECT registration FROM mac_pairing_requests')).rows[0]!.registration;
  assert.deepEqual(Object.keys(stored).sort(),Object.keys(valid).sort());
  assert.deepEqual(stored,valid);
  await assert.rejects(enrollment.requestMac({...valid,public_sha256:'invalid'}),/DEVICE_REGISTRATION_KEY_INVALID/);
});

test('Mac pending row quota serializes concurrent requests and expired cleanup reopens admission',{skip:!pgUrl},async t=>{
  const {pool,enrollment,count,advance}=await fixture(t);
  for(let index=0;index<127;index++)await enrollment.requestMac(registration());
  const blocker=await pool.connect();await blocker.query('BEGIN');
  await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('paios.paired-device-enrollment',0))");
  let settled=0;
  const concurrent=Promise.allSettled(Array.from({length:8},()=>enrollment.requestMac(registration()).finally(()=>{settled++;})));
  try{await new Promise(resolve=>setTimeout(resolve,40));assert.equal(settled,0,'requests must wait for the enrollment owner lock');}
  finally{await blocker.query('COMMIT');blocker.release();}
  const results=await concurrent;
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  for(const result of results)if(result.status==='rejected')assert.equal(result.reason.code,'MAC_PAIRING_CAPACITY_EXCEEDED');
  assert.equal(await count(),128);t.diagnostic('concurrent final pending row count = '+await count());
  advance();await enrollment.requestMac(registration());assert.equal(await count(),1);
});

test('Mac pending byte quota rejects cumulative storage and leaves admitted rows intact',{skip:!pgUrl},async t=>{
  const {pool,enrollment,count}=await fixture(t);
  await pool.query('INSERT INTO mac_pairing_requests (nonce_sha256,poll_token_sha256,registration,expires_at) VALUES ($1,$2,$3,now()+interval \'5 minutes\')',
    ['a'.repeat(64),'b'.repeat(64),JSON.stringify({...registration(),legacy_padding:'x'.repeat(130_600)})]);
  const before=Number((await pool.query('SELECT sum(octet_length(registration::text)) AS bytes FROM mac_pairing_requests')).rows[0]!.bytes);
  assert.ok(before<128*1024,'existing admitted bytes are below capacity');
  await assert.rejects(enrollment.requestMac(registration()),{code:'MAC_PAIRING_CAPACITY_EXCEEDED',status:429});
  assert.equal(await count(),1);
  t.diagnostic('pending bytes = '+(await pool.query('SELECT sum(octet_length(registration::text)) AS bytes FROM mac_pairing_requests')).rows[0]!.bytes);
});
