import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import type {Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {PosixStorage} from '../src/storage.ts';
import {ReceiptLedger} from '../src/capability/ledger.ts';
import {createPersonalAIOSServer} from '../src/server.ts';
import {ContractError} from '../src/contracts.ts';
import {receipt} from '../../../../../capability/sdk/ts/receipt.ts';
import {watchdogAlerts,watchdogKey,type WatchdogSnapshot,type WatchdogKind} from '../src/watchdog.ts';

const now=1_800_000_000_000;
function snapshot():WatchdogSnapshot {
  return {observed_at_ms:now,known_owners:[],admission:{max_wait_ms:600_000,fence:{paused:false,background_count:0,active_count:1,available_events:9,available_bytes:1000,foreground_reserve_bytes:100},runs:[{principal_id:'owner',processed_event_id:'d:1',run_id:'run-1',
    state:'running',created_at_ms:now-700_000,native:{status:'running',progress_at_ms:now-1000,waiting_for_owner:false},calls:[]}]},
    phone:{observed_at_ms:now,jobs:[]},usage:[]};
}
for(const kind of ['stuck','backlog','phone_timeout','cost','unknown'] as const)test(`${kind}: ten source events are reported within one observation`,()=>{
  for(let index=0;index<10;index++){
    const source=snapshot(),run=source.admission!.runs[0]!;
    if(kind==='stuck')run.native!.progress_at_ms=now-600_000-index;
    if(kind==='backlog'){delete run.run_id;run.state='pending';}
    if(kind==='phone_timeout')source.phone!.jobs.push({principal_id:'owner',job_id:`job-${index}`,status:'timed_out',at_ms:now-index});
    if(kind==='cost')source.usage!.push({owner:'owner',local_date:'2026-11-02',known_cny:8,estimated_cny:3,unknown_attempts:1,foreign_currency_attempts:0,threshold_cny:10});
    if(kind==='unknown')run.native=null;
    const before=structuredClone(source),alerts=watchdogAlerts(source,now),found=alerts.filter(alert=>alert.kind===kind);
    assert.equal(found.length,1);assert.deepEqual(source,before);
    assert.equal(found[0]!.suggestion,kind==='unknown'?'none':'check');
    assert.equal(watchdogAlerts(source,now+1000).find(alert=>alert.kind===kind)?.id,found[0]!.id);
  }
});
test('slow, finished, cancelled, waiting, cheap and fresh cases do not create false alarms',()=>{
  let falsePositives=0;
  for(const condition of ['slow','completed','waiting','recent-stop'])for(let index=0;index<10;index++){
    const source=snapshot(),run=source.admission!.runs[0]!;
    if(condition==='completed')run.native!.status='completed';
    if(condition==='waiting'){run.native!.waiting_for_owner=true;run.native!.progress_at_ms=now-700_000;}
    if(condition==='recent-stop'){run.cancel_requested_at_ms=now-1000;run.native!.progress_at_ms=now-700_000;}
    source.phone!.jobs=[{principal_id:'owner',job_id:`job-${index}`,status:'running',at_ms:now-700_000}];
    source.usage=[{owner:'owner',local_date:'2026-11-02',known_cny:5,estimated_cny:4,unknown_attempts:1,foreign_currency_attempts:0,threshold_cny:10}];
    falsePositives+=watchdogAlerts(source,now).filter(a=>a.kind!=='unknown').length;
  }
  assert.equal(falsePositives,0,'false positives: 0/40');
});
test('an unconfirmed stop is reported without claiming no progress, and a later stall is a new incident',()=>{
  const source=snapshot(),run=source.admission!.runs[0]!;
  run.cancel_requested_at_ms=now-700_000;run.native!.progress_at_ms=now;
  const first=watchdogAlerts(source,now).find(alert=>alert.kind==='stop_pending');assert.ok(first);
  assert.equal(first.suggestion,'stop');
  assert.equal(watchdogAlerts(source,now).some(alert=>alert.kind==='stuck'),false);
  delete run.cancel_requested_at_ms;run.native!.progress_at_ms=now;
  assert.equal(watchdogAlerts(source,now).some(alert=>alert.kind==='stop_pending'),false);
  source.observed_at_ms=now+600_000;source.phone!.observed_at_ms=source.observed_at_ms;
  const second=watchdogAlerts(source,now+600_000).find(alert=>alert.kind==='stuck');
  assert.ok(second);assert.notEqual(second.id,first.id);
});
test('native queue, stopping and unreadable states are reported without changing the run',()=>{
  const source=snapshot(),run=source.admission!.runs[0]!;
  run.native!.status='queued';
  assert.ok(watchdogAlerts(source,now).some(alert=>alert.kind==='backlog'));
  run.native!.status='stopping';run.cancel_requested_at_ms=now-700_000;
  const before=structuredClone(source);
  assert.ok(watchdogAlerts(source,now).some(alert=>alert.kind==='stop_pending'));
  assert.deepEqual(source,before);
  delete run.cancel_requested_at_ms;run.native!.status='unrecognized';
  assert.ok(watchdogAlerts(source,now).some(alert=>alert.kind==='unknown'));
  run.native!.status='waiting_for_approval';
  assert.ok(watchdogAlerts(source,now).some(alert=>alert.kind==='unknown'));
  run.native!.waiting_for_owner=true;
  assert.equal(watchdogAlerts(source,now).length,0);
});
test('a terminal run with an overdue retained admission proposes reconciliation before release',()=>{
  const source=snapshot(),run=source.admission!.runs[0]!;
  run.native!.status='completed';run.native!.progress_at_ms=now-700_000;
  const before=structuredClone(source),alert=watchdogAlerts(source,now).find(item=>item.kind==='release_pending');
  assert.equal(alert?.suggestion,'release');assert.deepEqual(source,before);
  run.native!.progress_at_ms=now;assert.equal(watchdogAlerts(source,now).some(item=>item.kind==='release_pending'),false);
});
test('children remain observable without a root and only unknown or missing states alert',()=>{
  const source=snapshot();source.admission!.runs=[];
  source.admission!.children=[{principal_id:'child-owner',run_id:'finished-root',child_id:'one',state:'active'}];
  const child=source.admission!.children[0]!;
  for(const state of ['active','queued','terminal'] as const){
    child.state=state;assert.deepEqual(watchdogAlerts(source,now+60_000),[]);
  }
  child.state='unknown';const unknown=watchdogAlerts(source,now).find(alert=>alert.kind==='unknown');
  assert.ok(unknown);assert.equal(unknown.suggestion,'none');
  child.state='missing';const missing=watchdogAlerts(source,now).find(alert=>alert.kind==='child_missing');
  assert.ok(missing);assert.equal(missing.suggestion,'check');assert.equal(missing.scope,unknown.scope);
  assert.equal(watchdogAlerts(source,now+1000)[0]?.id,missing.id);
  source.observed_at_ms=now+10_000_000;source.phone!.observed_at_ms=source.observed_at_ms;child.state='active';
  assert.deepEqual(watchdogAlerts(source,source.observed_at_ms),[],'no invented child deadline');
  source.observed_at_ms=now-120_001;
  assert.ok(watchdogAlerts(source,now).some(alert=>alert.principal_id==='child-owner'&&alert.scope==='all'));
});
test('repeated calls are grouped by principal, run and task after waiting/result deduplication',async t=>{
  const root=await mkdtemp(join(tmpdir(),'paios-watchdog-')),storage=new PosixStorage(root),ledger=new ReceiptLedger(storage);
  t.after(async()=>{await storage.close();await rm(root,{recursive:true,force:true});});
  const binding={principal_id:'owner',run_id:'run-1'};
  for(const task_id of ['task-a','task-b'])for(let i=0;i<2;i++){
    const call={task_id,tool_call_id:`call-${i}`,tool_name:'observe',args:{same:true}};
    await ledger.admit(binding,{...call,phase:'waiting'},receipt('waiting'));
    await ledger.admit(binding,{...call,phase:'result'},receipt('succeeded'));
  }
  const source=snapshot();source.admission!.runs[0]!.calls=(await ledger.calls(binding)).map(({task_id,invocation})=>({task_id,invocation}));
  assert.equal(watchdogAlerts(source,now).filter(alert=>alert.kind==='repeat').length,0);
  await ledger.admit(binding,{task_id:'task-a',tool_call_id:'call-2',tool_name:'observe',args:{same:true}},receipt('succeeded'));
  source.admission!.runs[0]!.calls=(await ledger.calls(binding)).map(({task_id,invocation})=>({task_id,invocation}));
  assert.equal(watchdogAlerts(source,now).filter(alert=>alert.kind==='repeat').length,1);
  const other=structuredClone(source.admission!.runs[0]!);other.principal_id='other';other.run_id='run-2';
  source.admission!.runs.push(other);
  assert.equal(watchdogAlerts(source,now).filter(alert=>alert.kind==='repeat').length,2);
});
test('stale or unreadable source is unknown, not a task failure or stop request',()=>{
  for(let index=0;index<10;index++){
    const unreadable=snapshot();unreadable.admission!.runs[0]!.native=null;
    const alerts=watchdogAlerts(unreadable,now);
    assert.deepEqual(alerts.map(alert=>alert.kind),['unknown']);
    assert.equal(alerts[0]!.suggestion,'none');
  }
  const source=snapshot();source.observed_at_ms=now-120_001;
  source.admission!.runs[0]!.native!.progress_at_ms=now-700_000;
  assert.deepEqual(watchdogAlerts(source,now).map(alert=>alert.kind),['unknown'] satisfies WatchdogKind[]);
  source.observed_at_ms=now;source.phone!.observed_at_ms=now-120_001;
  assert.ok(watchdogAlerts(source,now).some(alert=>alert.kind==='unknown'));
  source.phone!.observed_at_ms=now;source.usage=[{owner:'owner',local_date:'2026-11-02',known_cny:0,estimated_cny:0,
    unknown_attempts:0,foreign_currency_attempts:1,threshold_cny:10}];
  assert.ok(watchdogAlerts(source,now).some(alert=>alert.kind==='unknown'));
  source.admission=null;source.phone=null;source.usage=null;
  assert.ok(watchdogAlerts(source,now,['owner']).some(alert=>alert.kind==='unknown'&&alert.principal_id==='owner'));
  const phone=snapshot();phone.phone!.jobs=[
    {principal_id:'owner',job_id:'old-job',status:'running',at_ms:now-120_001},
    {principal_id:'other',job_id:'fresh-job',status:'running',at_ms:now-1},
    {principal_id:'other',job_id:'owner-wait',status:'waiting_for_owner',at_ms:now-700_000}];
  const alerts=watchdogAlerts(phone,now);
  assert.deepEqual(alerts.filter(alert=>alert.kind==='unknown'),[]);
  assert.equal(alerts.some(alert=>alert.kind==='phone_timeout'||alert.suggestion==='stop'),false);
});
test('a phone job is reported only after its own deadline, and a terminal timeout is the same incident',()=>{
  const source=snapshot();
  source.phone!.jobs=[{principal_id:'owner',job_id:'phone-1',status:'running',at_ms:now-700_000,deadline_at_ms:now+1000}];
  const before=structuredClone(source);
  assert.equal(watchdogAlerts(source,now).some(alert=>alert.kind==='phone_timeout'),false);
  source.observed_at_ms=now+1001;source.phone!.observed_at_ms=now+1001;
  const overdue=watchdogAlerts(source,now+1001).find(alert=>alert.kind==='phone_timeout');
  assert.ok(overdue);assert.equal(overdue.suggestion,'check');
  source.phone!.jobs[0]!.status='timed_out';
  assert.equal(watchdogAlerts(source,now+1001).find(alert=>alert.kind==='phone_timeout')?.id,overdue.id);
  assert.equal(before.phone!.jobs[0]!.status,'running');
});
test('independent monitor reports incidents and proposed actions through a scoped key',async t=>{
  const source=snapshot(),at=Date.now(),ready=Promise.withResolvers<void>(),notices:{kind:string;suggestion:string}[]=[];
  source.observed_at_ms=at;source.phone!.observed_at_ms=at;source.admission!.runs=[];
  for(let i=0;i<10;i++){
    const base={principal_id:`owner-${i}`,processed_event_id:`task-${i}`,state:'running',created_at_ms:at-700_000,calls:[]};
    source.admission!.runs.push({...base,run_id:`stuck-${i}`,native:{status:'running',progress_at_ms:at-600_001,waiting_for_owner:false}},
      {...base,processed_event_id:`backlog-${i}`,state:'pending',native:null},
      {...base,run_id:`unknown-${i}`,native:null});
    source.phone!.jobs.push({principal_id:`owner-${i}`,job_id:`phone-${i}`,status:'timed_out',at_ms:at-1000});
    source.usage!.push({owner:`owner-${i}`,local_date:'2026-11-02',known_cny:11,estimated_cny:0,unknown_attempts:0,foreign_currency_attempts:0,threshold_cny:10});
  }
  source.admission!.runs.push({principal_id:'owner-0',processed_event_id:'stop',run_id:'stopping',state:'running',created_at_ms:at-700_000,
    cancel_requested_at_ms:at-600_001,native:{status:'running',progress_at_ms:at,waiting_for_owner:false},calls:[]});
  source.admission!.runs.push({principal_id:'owner-0',processed_event_id:'retained',run_id:'finished',state:'running',created_at_ms:at-700_000,
    native:{status:'completed',progress_at_ms:at-600_001,waiting_for_owner:false},calls:[]});
  source.admission!.children=[{principal_id:'owner-0',run_id:'ended-root',child_id:'missing-child',state:'missing'}];
  const runtime={capabilityGateway:{tools:new Map()},paymentAuthority:{},watchdogSnapshot:async()=>source,
    watchdogSync:async(_owners:string[],alerts:{kind:string;suggestion:string}[])=>{notices.push(...alerts);if(notices.length===53)ready.resolve();},
    authenticate:async()=>{throw new ContractError('AUTHENTICATION_REQUIRED',401);}};
  const root='fixture-internal-token-not-a-secret',server=createPersonalAIOSServer(runtime as any,
    {internal_token:root,payment_key:'fixture-payment-key',max_request_bytes:8192,request_timeout_ms:5000});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address==='object');
  const endpoint=`http://127.0.0.1:${address.port}/`,key=watchdogKey(root);
  const child=spawn(process.execPath,[fileURLToPath(new URL('../src/watchdog-main.ts',import.meta.url)),endpoint],
    {stdio:['ignore','ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){child.kill('SIGTERM');await once(child,'exit');}await server.closeAndDrain();});
  (child.stdio[3] as Writable).end(key);
  const timeout=setTimeout(()=>ready.reject(Error('watchdog report deadline')),10_000);
  try{await ready.promise;}finally{clearTimeout(timeout);}
  for(const kind of ['stuck','backlog','phone_timeout','cost','unknown'])assert.equal(notices.filter(notice=>notice.kind===kind).length,10,kind);
  assert.equal(notices.find(notice=>notice.kind==='stop_pending')?.suggestion,'stop');
  assert.equal(notices.find(notice=>notice.kind==='release_pending')?.suggestion,'release');
  assert.equal(notices.find(notice=>notice.kind==='child_missing')?.suggestion,'check');
  for(const path of ['/internal/admission/background-fence','/internal/hermes/gateway/lifecycle',
    '/internal/payment/executor/checkpoints','/internal/voiceprint/owner','/v1/events/d:1/cancel?session_id=s']){
    const response=await fetch(new URL(path,endpoint),{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:'{}'});
    assert.equal(response.status,401,path);
  }
});

test('monitor recovery reports the current snapshot without a stale global unknown',async t=>{
  const source=snapshot(),ready=Promise.withResolvers<void>(),observations:WatchdogKind[][]=[];
  source.known_owners=['owner'];source.admission!.runs=[];let reads=0;
  const runtime={capabilityGateway:{tools:new Map()},paymentAuthority:{},watchdogSnapshot:async()=>{
    if(++reads===2)throw new ContractError('WATCHDOG_SNAPSHOT_UNAVAILABLE',503);
    source.observed_at_ms=Date.now();source.phone!.observed_at_ms=source.observed_at_ms;return source;
  },watchdogSync:async(_owners:string[],alerts:{kind:WatchdogKind}[])=>{
    observations.push(alerts.map(alert=>alert.kind));if(observations.length===2)ready.resolve();
  },authenticate:async()=>{throw new ContractError('AUTHENTICATION_REQUIRED',401);}};
  const root='fixture-internal-token-not-a-secret',server=createPersonalAIOSServer(runtime as any,
    {internal_token:root,payment_key:'fixture-payment-key',max_request_bytes:8192,request_timeout_ms:5000});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address==='object');
  const preload='data:text/javascript,'+encodeURIComponent('const timer=setInterval;globalThis.setInterval=(work)=>timer(work,20);');
  const child=spawn(process.execPath,['--import',preload,fileURLToPath(new URL('../src/watchdog-main.ts',import.meta.url)),`http://127.0.0.1:${address.port}/`],
    {stdio:['ignore','ignore','ignore','pipe']});
  t.after(async()=>{if(child.exitCode===null){child.kill('SIGTERM');await once(child,'exit');}await server.closeAndDrain();});
  (child.stdio[3] as Writable).end(watchdogKey(root));
  const timeout=setTimeout(()=>ready.reject(Error('watchdog recovery deadline')),10_000);
  try{await ready.promise;}finally{clearTimeout(timeout);}
  assert.deepEqual(observations,[[],[]]);
});
