import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter,join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {releaseSendConsents} from '../src/send-consent-release.ts';
import {canonical,digest} from '../../../services/personal-aios-integration/src/contracts.ts';
import {PosixStorage} from '../../../services/personal-aios-integration/src/storage.ts';
import {SEND_CONSENTS} from '../../../services/personal-aios-integration/src/capability/send-identity.ts';

test('the existing provision migrate step includes send consent migration against the persistent native owner directory',async t=>{
  const root=await mkdtemp(join(tmpdir(),'send-release-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const home=join(root,'native');await mkdir(home);
  const policy=join(root,'owner.json'),config=join(root,'config.json'),key=join(root,'fixture-credential'),storage=new PosixStorage(join(root,'central-storage'));
  await writeFile(key,'synthetic-credential-for-tests',{mode:0o600});
  await writeFile(policy,JSON.stringify({schema:'paios.windows.local-owner.v1',purpose:'public_product_canary',userId:'fixture-owner',revocable:true}));
  await writeFile(config,JSON.stringify({storage_root:storage.root,core_profile:{native_profile_home:home},hermes_base_url:'http://127.0.0.1:1',hermes_key_file:key,native_request_timeout_ms:1000,max_read_bytes:65536,product_resources:{owner_policy_file:policy}}));
  let nativeHome=home;t.mock.method(globalThis,'fetch',async (input:Parameters<typeof fetch>[0])=>{assert.match(String(input),/\/v1\/paios\/capability\/send-directory$/u);
    return Response.json({profile_home:nativeHome,directory:{platforms:{wechat:[{id:'wxid_fixture',name:'测试·联系人'}]}}});});
  const scope={principal_id:'fixture-owner',kind:'send',task_type:'wechat_reply_text',recipient:'wechat:测试联系人'};
  const bytes=Buffer.from(canonical({...scope,confirmation_id:'fixture-card',confirmed_at:'2026-10-19T00:00:00Z'}));
  await storage.publish('effect-consents',digest(scope),bytes);
  const result=await releaseSendConsents(config);assert.equal(result.migrated,1);assert.deepEqual(result.unmigrated,[]);
  const target=digest({...scope,task_type:'message.text',recipient:'wechat:id:wxid_fixture'});
  assert.equal(JSON.parse(Buffer.from(await storage.read(SEND_CONSENTS,target)).toString()).confirmation_id,'fixture-card');
  assert.deepEqual(await storage.read('effect-consents',digest(scope)),bytes);
  assert.equal((await releaseSendConsents(config)).already_migrated,1);
  nativeHome=join(root,'different-profile');await assert.rejects(releaseSendConsents(config),/SEND_DIRECTORY_PROFILE_MISMATCH/);
  const provision=await readFile(new URL('../tools/mac-product-provision.ts',import.meta.url),'utf8');
  assert.match(provision,/parsed.command==='migrate'[\s\S]*?send_consents:await releaseSendConsents/u);
});

test('unmapped display names are listed during release and never acquire a grant',async t=>{
  const root=await mkdtemp(join(tmpdir(),'send-release-unresolved-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const policy=join(root,'owner.json'),config=join(root,'config.json'),key=join(root,'fixture-credential'),storage=new PosixStorage(join(root,'central-storage'));
  await writeFile(key,'synthetic-credential-for-tests',{mode:0o600});
  await writeFile(policy,JSON.stringify({schema:'paios.windows.local-owner.v1',purpose:'public_product_canary',userId:'owner',revocable:true}));
  await writeFile(config,JSON.stringify({storage_root:storage.root,core_profile:{native_profile_home:join(root,'missing')},hermes_base_url:'http://127.0.0.1:1',hermes_key_file:key,native_request_timeout_ms:1000,max_read_bytes:65536,product_resources:{owner_policy_file:policy}}));
  t.mock.method(globalThis,'fetch',async()=>Response.json({profile_home:join(root,'missing'),directory:{platforms:{}}}));
  const scope={principal_id:'owner',kind:'send',task_type:'wechat_file_send',recipient:'wechat:测试联系人'};
  await storage.publish('effect-consents',digest(scope),Buffer.from(canonical(scope)));
  const result=await releaseSendConsents(config);
  assert.equal(result.status,'completed_with_unmigrated');assert.equal(result.unmigrated[0]!.reason,'SEND_RECIPIENT_UNRESOLVED');
  assert.deepEqual(await storage.list(SEND_CONSENTS),[]);
});

test('native loader and release migration agree on aliases and collisions',
  {skip:!process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT||!process.env.PAIOS_HERMES_PYTHON},async t=>{
  const root=await mkdtemp(join(tmpdir(),'send-release-native-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const home=join(root,'native'),policy=join(root,'owner.json'),config=join(root,'config.json'),key=join(root,'fixture-credential');await mkdir(home);
  await writeFile(key,'synthetic-credential-for-tests',{mode:0o600});
  await writeFile(policy,JSON.stringify({schema:'paios.windows.local-owner.v1',purpose:'public_product_canary',userId:'owner',revocable:true}));
  await writeFile(join(home,'channel_directory.json'),JSON.stringify({platforms:{wechat:[{id:'one',name:'old'},{id:'two',name:'other'}]}}));
  let response:unknown;t.mock.method(globalThis,'fetch',async()=>Response.json(response));
  for(const collision of [false,true]){
    const storage=new PosixStorage(join(root,collision?'collision':'unique'));
    await writeFile(config,JSON.stringify({storage_root:storage.root,core_profile:{native_profile_home:home},hermes_base_url:'http://127.0.0.1:1',hermes_key_file:key,native_request_timeout_ms:1000,max_read_bytes:65536,product_resources:{owner_policy_file:policy}}));
    await writeFile(join(home,'channel_aliases.json'),JSON.stringify({wechat:{one:'  测试·联系人  ',...(collision?{two:'测试联系人'}:{})}}));
    const native=spawnSync(process.env.PAIOS_HERMES_PYTHON!,['-B','-c',`import json
from integrations.hermes.personal_aios.capability_runtime import operation
from integrations.hermes.personal_aios.send_recipients import wechat_recipient
result=operation('send-directory', {})
try: identity=wechat_recipient('wechat:测试联系人', result['directory'])['target']
except ValueError as error: identity=str(error)
print(json.dumps({'result':result,'identity':identity},ensure_ascii=False))`],{encoding:'utf8',env:{...process.env,HERMES_HOME:home,PYTHONDONTWRITEBYTECODE:'1',
      PYTHONPATH:[resolve(import.meta.dirname,'../../../../..'),process.env.PAIOS_NATIVE_SOURCE_TEST_ROOT,process.env.PYTHONPATH].filter(Boolean).join(delimiter)}});
    assert.equal(native.status,0,native.stderr);const platform=JSON.parse(native.stdout);response=platform.result;
    const scope={principal_id:'owner',kind:'send',task_type:'wechat_reply_text',recipient:'wechat:测试联系人'};
    await storage.publish('effect-consents',digest(scope),Buffer.from(canonical(scope)));
    const result=await releaseSendConsents(config);
    if(collision){assert.equal(platform.identity,'SEND_RECIPIENT_AMBIGUOUS');assert.equal(result.unmigrated[0]!.reason,platform.identity);assert.deepEqual(await storage.list(SEND_CONSENTS),[]);}
    else{assert.equal(platform.identity,'wechat:id:one');assert.equal(result.migrated,1);
      assert.equal(JSON.parse(Buffer.from(await storage.read(SEND_CONSENTS,digest({...scope,task_type:'message.text',recipient:platform.identity}))).toString()).recipient,platform.identity);}
  }
});
