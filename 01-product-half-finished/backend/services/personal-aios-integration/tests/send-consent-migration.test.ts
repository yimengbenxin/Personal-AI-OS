import test from 'node:test';
import assert from 'node:assert/strict';
import {canonical,digest} from '../src/contracts.ts';
import {effectConsent,revokeSendConsent} from '../src/effect-consent.ts';
import {migrateSendConsents,migrateWechatNameConsents} from '../src/capability/send-consent-migration.ts';
import {sendConsentStorage} from '../src/capability/send-consent-storage.ts';
import {SEND_CONSENTS} from '../src/capability/send-identity.ts';
import {PosixStorage} from '../src/storage.ts';
import {nativeApprovalId} from '../src/voiceprint/confirmation.ts';
import {channelAddress,wechatName,wechatRecipient} from '../../../../../capability/contracts/send-recipient.ts';
import {directory,records,recordScope,sendFixture,tools} from './send-consent-fixture.ts';

test('an approved old WeChat card remains remembered by name even if its send failed',async t=>{
  const f=await sendFixture(t),card=digest('old-approved-card'),principal='owner-fixture';
  const confirmation={confirmation_id:card,confirmed_by:principal,surface:{device_id:'fixture-phone',device_type:'phone'},
    confirmed_at:'2026-11-04T18:24:59.000Z'};
  await f.storage.publish('voice-confirmations',card,Buffer.from(canonical({kind:'capability_call',principal_id:principal,
    capability_call:{package:'wechat-mac',consent:{effect:'send',target:'wechat:id:old-account',
      task_type:'message.text',display_name:'测试联系人'}}})));
  await f.storage.publish('voice-confirmation-decisions',card,Buffer.from(canonical({confirmation})));
  await f.storage.publish('capability-call-results',card,Buffer.from(canonical({status:{state:'failed'}})));
  const revoked=digest('revoked-approved-card'),scope={principal_id:principal,kind:'send',recipient:'wechat:id:revoked',task_type:'message.text'};
  await f.storage.publish('voice-confirmations',revoked,Buffer.from(canonical({kind:'capability_call',principal_id:principal,
    capability_call:{package:'wechat-mac',consent:{effect:'send',target:scope.recipient,task_type:scope.task_type,display_name:'已撤销'}}})));
  await f.storage.publish('voice-confirmation-decisions',revoked,Buffer.from(canonical({confirmation:{...confirmation,confirmation_id:revoked}})));
  await f.storage.publish(SEND_CONSENTS,digest(scope),Buffer.from(canonical({...scope,revoked:true})));
  await migrateWechatNameConsents(f.storage);
  assert.equal((await f.decide('wechat_send_text')).status,'allowed');
  assert.equal((await f.decide('wechat_send_text','wechat:name:另一个人')).status,'confirmation_required');
  assert.equal((await f.decide('wechat_send_text','wechat:name:已撤销')).status,'confirmation_required');
  await migrateWechatNameConsents(new PosixStorage(f.root));
  assert.equal((await f.decide('wechat_send_text')).status,'allowed');
});

test('an ID revocation survives name migration unless the owner later approved again',async t=>{
  const f=await sendFixture(t),principal='owner-fixture',beforeRevocation=Date.now()-1;
  for(const [index,name] of ['已撤销联系人','重新批准联系人','仅按ID重新批准'].entries()){
    const card=digest(`old-name-${index}`),scope={principal_id:principal,kind:'send',recipient:`wechat:name:${name}`,task_type:'message.text'};
    const identity={recipient:`wechat:id:account-${index}`,task_type:'message.text',
      legacy:index===2?[]:[{recipient:`wechat:${name}`,task_type:'wechat_send_text'}]};
    const confirmation={confirmation_id:card,confirmed_by:principal,surface:{device_id:'fixture-phone',device_type:'phone'},
      confirmed_at:'2026-10-26T00:00:00.000Z'};
    const oldCard={kind:'capability_call',principal_id:principal,
      capability_call:{package:'wechat-mac',consent:{effect:'send',target:index===2?identity.recipient:scope.recipient,task_type:scope.task_type,display_name:name}}};
    await f.storage.publish('voice-confirmations',card,Buffer.from(canonical(oldCard)));
    await f.storage.publish('voice-confirmation-decisions',card,Buffer.from(canonical({confirmation})));
    await f.storage.publish(SEND_CONSENTS,digest(scope),Buffer.from(canonical({...scope,...confirmation})));
    const revoker=structuredClone(f.entry);revoker.d.processed_event_id=`d:revoke-${index}`;revoker.record.arrival_seq=index+2;
    await revokeSendConsent({...f.ports,admission:{find:()=>revoker}},f.context,identity);
    if(index>0){
      const newer=structuredClone(f.entry);newer.record.created_at_ms=Date.now()+1000;
      const request=`renew-${index}`,again=nativeApprovalId(principal,'run',request),approved={...confirmation,confirmation_id:again,
        confirmed_at:new Date(Date.now()+1000).toISOString()};
      const ports={...f.ports,admission:{find:()=>newer},sendIdentity:identity,storage:sendConsentStorage(f.storage,identity)};
      assert.equal((await effectConsent(ports,{...f.context,tool_call_id:request},
        {kind:'send',recipient:identity.recipient,task_type:identity.task_type,requested:true},true,false,request,approved)).status,'allowed');
      const recent={...oldCard,capability_call:{...oldCard.capability_call,
        consent:{...oldCard.capability_call.consent,target:identity.recipient}}};
      await f.storage.publish('voice-confirmations',again,Buffer.from(canonical(recent)));
      await f.storage.publish('voice-confirmation-decisions',again,Buffer.from(canonical({confirmation:approved})));
    }
  }
  await migrateWechatNameConsents(f.storage);
  f.entry.record.created_at_ms=beforeRevocation;
  assert.equal((await f.decide('wechat_send_text','wechat:name:已撤销联系人')).status,'revoked');
  assert.equal((await f.decide('wechat_send_text','wechat:name:重新批准联系人')).status,'revoked');
  assert.equal((await f.decide('wechat_send_text','wechat:name:仅按ID重新批准')).status,'revoked');
  f.entry.record.created_at_ms=Date.now()+2000;
  assert.equal((await f.decide('wechat_send_text','wechat:name:已撤销联系人')).status,'confirmation_required');
  assert.equal((await f.decide('wechat_send_text','wechat:name:重新批准联系人')).status,'allowed');
  assert.equal((await f.decide('wechat_send_text','wechat:name:仅按ID重新批准')).status,'allowed');
  await migrateWechatNameConsents(new PosixStorage(f.root));
  assert.equal((await f.decide('wechat_send_text','wechat:name:已撤销联系人')).status,'confirmation_required');
});

test('historical send grants survive migration and rollback without invented provenance',async t=>{
  const f=await sendFixture(t);
  for(const record of records)await f.seed(record);
  const before=await Promise.all(records.map((r:any)=>f.storage.read('effect-consents',digest(recordScope(r)))));
  assert.equal((await f.decide('wechat_send_text')).status,'confirmation_required');
  const migrated=await migrateSendConsents(f.storage,'owner-fixture',directory);
  assert.equal(migrated.migrated,2);assert.deepEqual(migrated.unmigrated,[]);
  for(const key of await f.storage.list(SEND_CONSENTS)){
    const record=JSON.parse(Buffer.from(await f.storage.read(SEND_CONSENTS,key)).toString());
    assert.equal('source_processed_event_id' in record,false);assert.equal('effect_policy_version' in record,false);
  }
  for(const [index,tool] of ['wechat_send_text','wechat_send_file'].entries()){
    const decision=await f.decide(tool);assert.equal(decision.status,'allowed');
    assert.ok(decision.approval&&'confirmation_id' in decision.approval);
    assert.equal(decision.approval.confirmation_id,records[index].confirmation_id);
    assert.equal(decision.approval.reused,true);
    const legacy=await effectConsent(f.ports,f.context,{kind:'send',task_type:records[index].task_type,recipient:records[index].recipient,requested:true});
    assert.equal(legacy.status,'allowed');assert.ok(legacy.approval&&'confirmation_id' in legacy.approval);
    assert.equal(legacy.approval.confirmation_id,records[index].confirmation_id);
  }
  const replay=await migrateSendConsents(f.storage,'owner-fixture',directory);
  assert.equal(replay.migrated,0);assert.equal(replay.already_migrated,2);
  for(const [index,record] of records.entries())assert.deepEqual(await f.storage.read('effect-consents',digest(recordScope(record))),before[index]);
});

test('first send is per person, while another person or owner still needs confirmation',async t=>{
  const f=await sendFixture(t);await f.seed(records[0]);await migrateSendConsents(f.storage,'owner-fixture',directory);
  assert.equal((await f.decide('wechat_send_text')).status,'allowed');
  assert.equal((await f.decide('wechat_reply')).status,'allowed');
  assert.equal((await f.decide('wechat_send_text','wechat:name:另一个人')).status,'confirmation_required');
  assert.equal((await f.decide('wechat_send_file')).status,'allowed');
  const file=f.identity('wechat_send_file'),storage=new PosixStorage(f.root);
  assert.equal((await effectConsent({...f.ports,sendIdentity:file,storage:sendConsentStorage(storage,file)},f.context,
    {kind:'send',recipient:file.recipient,task_type:file.task_type,requested:true})).status,'allowed');
  assert.equal((await f.decide('wechat_send_text',undefined,false,false)).status,'allowed');
  assert.equal((await f.decide('wechat_send_text',undefined,true,false)).status,'allowed');
  assert.equal((await f.decide('wechat_send_text',undefined,false,false,'next-call')).status,'allowed');
  f.entry.d.principal_id='another-owner';f.entry.d.user_identity='another-owner';
  assert.equal((await f.decide('wechat_send_text')).status,'confirmation_required');
});

test('a revoked send cannot authorize a different message kind',async t=>{
  const f=await sendFixture(t);f.entry.d.processed_event_id='d:send';
  f.entry.record.created_at_ms=Date.now()-1000;f.entry.record.arrival_seq=1;
  await f.decide('wechat_send_text',undefined,true);
  const revoker=structuredClone(f.entry);revoker.d.processed_event_id='d:revoke';revoker.record.arrival_seq=2;
  await revokeSendConsent({...f.ports,admission:{find:()=>revoker}},f.context,f.identity('wechat_send_text'));
  f.entry.record.created_at_ms=Date.now()+1000;f.entry.record.arrival_seq=3;
  assert.equal((await f.decide('wechat_send_file')).status,'confirmation_required');
});

test('revocation survives restart, isolates recipient and kind, and blocks an older worker',async t=>{
  const now=Date.parse('2026-11-05T00:00:00.000Z');t.mock.timers.enable({apis:['Date'],now});
  const f=await sendFixture(t);f.entry.d.processed_event_id='d:send';
  f.entry.record.created_at_ms=now-1000;f.entry.record.arrival_seq=1;
  await f.decide('wechat_send_text',undefined,true);
  await f.decide('wechat_send_text','wechat:name:另一个人',true);
  const identity=f.identity('wechat_send_text'),revoker=structuredClone(f.entry);
  revoker.d.processed_event_id='d:revoke';revoker.d.content={text:'以后别给测试联系人发了'};revoker.record.arrival_seq=2;
  await revokeSendConsent({...f.ports,admission:{find:()=>revoker}},f.context,identity);
  assert.equal((await f.decide('wechat_send_text')).status,'revoked');
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:'wechat:测试联系人',
    task_type:'wechat_send_text',requested:true})).status,'revoked');
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:'wechat:测试联系人',
    task_type:'send_message:wechat:send',requested:true})).status,'revoked');
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:'wechat:测试联系人',
    task_type:'custom-digest',requested:true})).status,'revoked');
  assert.equal((await f.decide('wechat_send_file')).status,'confirmation_required');
  assert.equal((await f.decide('wechat_send_text','wechat:name:另一个人')).status,'allowed');
  const next=structuredClone(f.entry);next.d.processed_event_id='d:new';next.record.run_id='next-run';
  next.record.created_at_ms=now+1000;next.record.arrival_seq=3;
  const context={...f.context,run_id:'next-run'},ports={...f.ports,admission:{find:()=>next},
    storage:sendConsentStorage(new PosixStorage(f.root),identity)};
  const effect={kind:'send',recipient:identity.recipient,task_type:identity.task_type,requested:true};
  assert.equal((await effectConsent(ports,context,effect)).status,'confirmation_required');
  const confirmation={confirmation_id:nativeApprovalId(next.d.principal_id,'next-run','new'),confirmed_by:next.d.principal_id,
    surface:{device_id:'fixture-phone',device_type:'phone'},confirmed_at:new Date().toISOString()};
  assert.equal((await effectConsent(ports,context,effect,true,false,'new',confirmation)).status,'allowed');
  await revokeSendConsent({...f.ports,admission:{find:()=>revoker}},f.context,identity);
  assert.equal((await effectConsent(ports,context,effect)).status,'allowed');
  assert.equal((await effectConsent({...f.ports,admission:{find:()=>next}},context,
    {kind:'send',recipient:'wechat:测试联系人',task_type:'wechat_send_text',requested:true})).status,'allowed');
  assert.equal((await f.decide('wechat_send_text')).status,'revoked');
  const file=f.identity('wechat_send_file');revoker.d.processed_event_id='d:revoke-file';revoker.record.arrival_seq=4;
  await revokeSendConsent({...f.ports,admission:{find:()=>revoker}},f.context,file);
  const filePorts={...f.ports,admission:{find:()=>next},sendIdentity:file,storage:sendConsentStorage(new PosixStorage(f.root),file)};
  assert.equal((await effectConsent(filePorts,context,{...effect,task_type:file.task_type})).status,'confirmation_required');
  assert.equal((await effectConsent(ports,context,effect)).status,'allowed');
});

test('guest, unverified speech and tool-result events cannot revoke owner consent',async t=>{
  const f=await sendFixture(t),identity=f.identity('wechat_send_text');
  f.entry.d.processed_event_id='d:request';f.entry.record.created_at_ms=Date.now();f.entry.record.arrival_seq=1;
  for(const d of [
    {...f.entry.d,user_identity:'guest'},
    {...f.entry.d,origin:'device_observation',media_type:'audio',user_identity:'unknown',content:{transcript:'取消授权'},speakers:[]},
    {...f.entry.d,origin:'device_observation',media_type:'app_event',content:{app_event:{kind:'capability_result'}}}
  ]){
    const entry={...f.entry,d} as typeof f.entry;
    await assert.rejects(revokeSendConsent({...f.ports,admission:{find:()=>entry}},f.context,identity),/OWNER_REQUEST_REQUIRED/);
  }
});

test('a WeChat approval keeps its source and card when an interrupted rollback projection recovers',async t=>{
  const f=await sendFixture(t);f.entry.d.processed_event_id='d:wechat-request';
  const publish=f.storage.publish.bind(f.storage);let interrupted=false;
  f.storage.publish=async(...args)=>{if(args[0]==='effect-consents'&&!interrupted){interrupted=true;throw Error('interrupted');}return publish(...args);};
  await assert.rejects(f.decide('wechat_send_text',undefined,true),/interrupted/u);
  f.storage.publish=publish;
  assert.equal((await f.decide('wechat_send_text')).status,'allowed');
  for(const namespace of [SEND_CONSENTS,'effect-consents'])for(const key of await f.storage.list(namespace)){
    const record=JSON.parse(Buffer.from(await f.storage.read(namespace,key)).toString());
    assert.equal(record.source_processed_event_id,'d:wechat-request');
    assert.equal(record.confirmation_id,nativeApprovalId('owner-fixture','run','request'));
  }
  for(const task_type of ['wechat_reply_text','wechat_send_text','wechat_reply'])assert.equal((await effectConsent(f.ports,f.context,
    {kind:'send',task_type,recipient:'wechat:测试联系人',requested:true})).status,'allowed');
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',task_type:'wechat_file_send',recipient:'wechat:测试联系人',requested:true})).status,'confirmation_required');
  assert.equal((await f.decide('wechat_send_file')).status,'allowed');
  const [key]=await f.storage.list(SEND_CONSENTS),old=JSON.parse(Buffer.from(await f.storage.read(SEND_CONSENTS,key!)).toString());
  old.effect_policy_rule='Different earlier send rule';await f.storage.replace(SEND_CONSENTS,key!,Buffer.from(canonical(old)));
  assert.equal((await f.decide('wechat_send_text')).status,'confirmation_required');
  assert.equal((await f.decide('wechat_send_text',undefined,true)).status,'allowed');
  assert.equal((await f.decide('wechat_send_text')).status,'allowed');
});

test('unknown kind, name collisions, absent identities and nonpersistent legacy records never acquire a new grant',async t=>{
  const f=await sendFixture(t);
  await f.seed(records[0]);await f.seed({...records[1],task_type:'invented_file_kind'});
  await f.seed({...records[0],recipient:'wechat:没有目录记录'});
  const once={...records[0],run_id:'run',tool_call_id:'call'};
  await f.storage.publish('effect-consents',digest({...recordScope(once),run_id:'run',tool_call_id:'call'}),Buffer.from(canonical(once)));
  const result=await migrateSendConsents(f.storage,'owner-fixture',{platforms:{wechat:[{id:'a',name:'测试联系人'},{id:'b',name:'测试·联系人'}]}});
  assert.equal(result.migrated,0);assert.equal(result.unmigrated.length,3);
  assert.deepEqual(result.unmigrated.map(x=>x.reason).sort(),['SEND_KIND_AMBIGUOUS','SEND_RECIPIENT_AMBIGUOUS','SEND_RECIPIENT_UNRESOLVED']);
  assert.deepEqual(await f.storage.list(SEND_CONSENTS),[]);
});

test('stable handles beat nicknames; decoration normalisation never merges two directory rows',()=>{
  for(const name of ['测试·联系人',' 测试 • 联系人 🌟','测试联系人','测试\u{1fae9}联系人'])assert.equal(wechatName(name),'测试联系人');
  const resolved=wechatRecipient('wechat:测试联系人',{platforms:{wechat:[{id:'wxid_one',name:'测试·联系人'}]}});
  assert.equal(resolved.recipient,'wechat:id:wxid_one');
  assert.equal(wechatRecipient('wechat:id:wxid_one',{platforms:{wechat:[{id:'wxid_one',name:'新名字'}]}}).recipient,resolved.recipient);
  assert.throws(()=>wechatRecipient('wechat:测试联系人',{platforms:{wechat:[{id:'one',name:'测试联系人'},{id:'two',name:'测试·联系人'}]}}),/AMBIGUOUS/u);
  assert.equal(channelAddress('email:Owner+tag@EXAMPLE.COM'),'email:Owner+tag@example.com');
  assert.notEqual(channelAddress('email:Owner@example.com'),channelAddress('email:owner@example.com'));
});

test('legacy messaging send cannot be guessed into text or file; a legacy reaction has an unambiguous kind',async t=>{
  const f=await sendFixture(t),send={...records[0],recipient:'email:Owner@EXAMPLE.COM',task_type:'send_message:email:send'};
  await f.seed(send);await f.seed({...send,task_type:'send_message:email:react'});
  const result=await migrateSendConsents(f.storage,'owner-fixture',directory);
  assert.equal(result.migrated,1);assert.equal(result.unmigrated.length,1);assert.equal(result.unmigrated[0]!.reason,'SEND_KIND_AMBIGUOUS');
  const grants=await f.storage.list(SEND_CONSENTS);
  assert.equal(grants.length,1);
  assert.equal(JSON.parse(Buffer.from(await f.storage.read(SEND_CONSENTS,grants[0]!)).toString()).task_type,'message.reaction');
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:send.recipient,task_type:send.task_type,requested:true})).status,'allowed');
  await f.seed({...send,task_type:'message.text'});await f.seed({...send,task_type:'send_file'});
  await f.seed({...send,task_type:'custom-digest'});
  f.entry.record.created_at_ms=Date.now()-1000;f.entry.record.arrival_seq=1;
  const revoker=structuredClone(f.entry);revoker.d.processed_event_id='d:revoke-email';revoker.record.arrival_seq=2;
  await revokeSendConsent({...f.ports,admission:{find:()=>revoker}},f.context,{recipient:'email:Owner@example.com',task_type:'message.text'});
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:send.recipient,task_type:send.task_type,requested:true})).status,'revoked');
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:send.recipient,task_type:'message.text',requested:true})).status,'revoked');
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:'email:Owner@ExAmPlE.com',task_type:'message.text',requested:true})).status,'revoked');
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:send.recipient,task_type:'custom-digest',requested:true})).status,'revoked');
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:send.recipient,task_type:'send_file',requested:true})).status,'allowed');
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:send.recipient,task_type:'send_message:email:react',requested:true})).status,'allowed');
  const next=structuredClone(f.entry);next.record.run_id='after-restart';next.record.created_at_ms=Date.now()+1000;
  const ports={...f.ports,admission:{find:()=>next},storage:new PosixStorage(f.root)},context={...f.context,run_id:'after-restart'};
  assert.equal((await effectConsent(ports,context,{kind:'send',recipient:'email:Owner@ExAmPlE.com',task_type:send.task_type,requested:true})).status,'send_kind_required');
  assert.equal((await effectConsent(ports,context,{kind:'send',recipient:send.recipient,task_type:'custom-digest',requested:true})).status,'confirmation_required');
  const text={kind:'send',recipient:send.recipient,task_type:'message.text',requested:true};
  assert.equal((await effectConsent(ports,context,text)).status,'confirmation_required');
  const confirmation={confirmation_id:nativeApprovalId(next.d.principal_id,'after-restart','renew'),confirmed_by:next.d.principal_id,
    surface:{device_id:'fixture-phone',device_type:'phone'},confirmed_at:new Date().toISOString()};
  assert.equal((await effectConsent(ports,context,text,true,false,'renew',confirmation)).status,'allowed');
  assert.equal((await effectConsent(f.ports,f.context,text)).status,'revoked');
  revoker.d.processed_event_id='d:revoke-file';revoker.record.arrival_seq=3;
  await revokeSendConsent({...f.ports,admission:{find:()=>revoker}},f.context,{recipient:'email:Owner@example.com',task_type:'message.file'});
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:send.recipient,task_type:'send_file',requested:true})).status,'revoked');
});

test('revoking a reaction preserves the separate legacy text and file grant',async t=>{
  const f=await sendFixture(t),send={...records[0],recipient:'email:Owner@example.com',task_type:'send_message:email:send'};
  await f.seed(send);f.entry.record.created_at_ms=Date.now()-1000;f.entry.record.arrival_seq=1;
  const revoker=structuredClone(f.entry);revoker.d.processed_event_id='d:revoke-reaction';revoker.record.arrival_seq=2;
  await revokeSendConsent({...f.ports,admission:{find:()=>revoker}},f.context,{recipient:send.recipient,task_type:'message.reaction'});
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',recipient:send.recipient,task_type:send.task_type,requested:true})).status,'allowed');
});

test('model effect fields and package version cannot choose the catalog kind or resolved recipient',async t=>{
  const f=await sendFixture(t),tool=tools.get('mcp__wechat-mac__wechat_send_text')!;
  const original=f.identity(tool.name),spoofed=f.identity(tool.name,undefined,{task_type:'wechat_send_file',recipient:'wechat:别人',effect:{recipient:'wechat:别人'}});
  assert.deepEqual(spoofed,original);
  const upgraded={...tool,version_digest:'f'.repeat(64),task_type:'renamed_in_release'};
  const {sendIdentity}=await import('../src/capability/send-identity.ts');
  assert.equal(sendIdentity(upgraded,{tool_name:'new_name',args:{},prepared:{target:original.recipient},
    task_id:'t',session_id:'s',api_request_id:'r',tool_call_id:'c',turn_id:'t'}).task_type,original.task_type);
  assert.equal((await effectConsent(f.ports,f.context,{kind:'send',task_type:original.task_type,recipient:original.recipient,requested:true},true,false,'bad',undefined).catch(()=>({status:'denied'}))).status,'denied');
});

test('migration depends on declared stable kinds even when a release renames every catalog tool',async t=>{
  const f=await sendFixture(t);
  for(const record of records)await f.seed(record);
  const renamed=new Map([...tools].map(([id,tool])=>['renamed:'+id,{...tool,name:'renamed_'+tool.name,version_digest:'f'.repeat(64)}]));
  const result=await migrateSendConsents(f.storage,'owner-fixture',directory,renamed);
  assert.equal(result.migrated,2);assert.deepEqual(result.unmigrated,[]);
  assert.equal((await f.decide('wechat_send_text')).status,'allowed');
  assert.equal((await f.decide('wechat_send_file')).status,'allowed');
});
