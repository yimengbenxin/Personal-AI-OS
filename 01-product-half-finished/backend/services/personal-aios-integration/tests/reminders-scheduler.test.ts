import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {sha256} from '../src/contracts.ts';
import {ReminderScheduler,type ReminderManageInput,type ScheduledReminderDelivery} from '../src/reminders/store.ts';

const database=ReminderScheduler.using((directory,file,ddl)=>{
  const db=new DatabaseSync(join(directory,file));
  db.exec(ddl);
  return db;
},(db,work)=>{
  db.exec('BEGIN IMMEDIATE');
  try{const result=work();db.exec('COMMIT');return result;}
  catch(error){db.exec('ROLLBACK');throw error;}
});

const start=Date.parse('2030-01-01T00:00:00Z'),iso=(ms:number)=>new Date(ms).toISOString();
const once={action:'create',text:' 喝水 ',fire_at:'2030-01-01T09:00:00+08:00'} as const;
function fixture(t:test.TestContext) {
  const dir=mkdtempDisposableSync(join(tmpdir(),'reminders-')),clock={now:start};
  const stores:ReminderScheduler[]=[];
  t.after(async()=>{for(const store of stores){await store.stop();store.close();}dir.remove();});
  const open=()=>{
    const scheduler=database.open(dir.path,{now:()=>clock.now});
    stores.push(scheduler);
    return scheduler;
  };
  return {clock,open};
}

test('one-shot limit is atomic across owners, schedule conversion, replay and resume',t=>{
  const {open,clock}=fixture(t),s=open();
  const manage=(args:ReminderManageInput,key?:string)=>s.manage('owner','phone',args,key);
  const first=manage(once,'call');
  assert.ok(first.action==='create');
  const reminder_id=first.reminder.id;
  assert.deepEqual(s.activeOnce('owner'),[{id:reminder_id,text:'喝水',fire_at:iso(start+3600000)}]);
  assert.throws(()=>s.manage('other','phone',{action:'remove',reminder_id}),{code:'REMINDER_NOT_FOUND',status:404});
  manage({action:'update',reminder_id,text:'吃饭'});
  assert.throws(()=>manage({...once,text:'吃饭'},'call'),{code:'REMINDER_CALL_CONFLICT',status:409});
  manage({action:'pause',reminder_id});
  for(let i=0;i<64;i++)manage(once);
  assert.equal(manage(once,'call').active_once_count,64);
  assert.equal(s.manage('other','phone',once,'call').active_once_count,1);
  const recurring=manage({action:'create',text:'daily',cron:'0 9 * * *'});
  assert.ok(recurring.action==='create');
  for(const args of [once,{action:'resume',reminder_id},{action:'update',reminder_id:recurring.reminder.id,fire_at:once.fire_at}] as const)
    assert.throws(()=>manage(args),{code:'REMINDER_LIMIT_EXCEEDED',status:409});
  assert.equal(manage({action:'remove',reminder_id:s.activeOnce('owner')[0]!.id}).active_once_count,63);
  assert.equal(manage({action:'resume',reminder_id}).active_once_count,64);
  manage({action:'pause',reminder_id});
  clock.now+=3600000;
  for(const args of [once,{action:'resume',reminder_id}] as const)assert.throws(()=>manage(args),{code:'REMINDER_TIME_IN_PAST'});
});

test('invalid dates, zones, impossible cron and malformed text cannot enter the outbox',t=>{
  const s=fixture(t).open();
  for(const schedule of [{fire_at:'2030-02-30T12:00:00Z'},{fire_at:'2030-01-01T12:00:00'},
    {cron:'* * * * * *'},{cron:'0 9 L * *'},{cron:'0 0 31 2 *'},{cron:'* * * * *',time_zone:'Asia/Invalid'}])
    assert.throws(()=>s.manage('owner','phone',{action:'create',text:'x',...schedule}),{code:'REMINDER_SCHEDULE_INVALID'});
  for(const text of ['  ','a\0b','🍎'.repeat(2001)])
    assert.throws(()=>s.manage('owner','phone',{...once,text}),{code:'REMINDER_TEXT_INVALID'});
});

test('cron catches up once, advances in the chosen zone, and completes at repeat',async t=>{
  const {open,clock}=fixture(t),s=open(),events:ScheduledReminderDelivery[]=[];
  const created=s.manage('p','d',{action:'create',text:'daily',cron:'0 9 * * *',time_zone:'Asia/Taipei',repeat:2});
  assert.ok(created.action==='create');
  const reminder_id=created.reminder.id;
  s.manage('p','d',{action:'pause',reminder_id});
  clock.now+=86400000;
  s.manage('p','d',{action:'resume',reminder_id});
  clock.now+=3*86400000;
  s.start({deliver:async event=>{events.push(event);},onChanged:async()=>{}});
  await Promise.all([s.tick(),s.tick()]);
  const captured_at='2030-01-02T01:00:00.000Z';
  assert.deepEqual(events,[{principal_id:'p',device_id:'d',id:reminder_id+':'+sha256(captured_at).slice(0,16),text:'daily',captured_at}]);
  const list=s.manage('p','d',{action:'list'});
  assert.ok(list.action==='list');
  assert.equal(list.reminders[0]!.next_fire_at,'2030-01-05T01:00:00.000Z');
  clock.now+=3600000;
  await s.tick();
  assert.equal(events.length,2);
  assert.notEqual(events[0]!.id,events[1]!.id);
  for(const action of ['pause','resume','update'] as const)
    assert.throws(()=>s.manage('p','d',{action,reminder_id,...(action==='update'?{text:'late'}:{})}),{code:'REMINDER_STATE_INVALID',status:409});
});

test('pending deliveries survive restart, back off, expire at 24h and drain on stop',async t=>{
  const {open,clock}=fixture(t),first=open(),events:ScheduledReminderDelivery[]=[];
  const created=first.manage('p','d',once);
  assert.ok(created.action==='create');
  const reminder_id=created.reminder.id,ports={onChanged:async()=>{},deliver:async(event:ScheduledReminderDelivery)=>{
    events.push(event);throw new Error('offline');
  }};
  clock.now+=3600000;
  first.start(ports);await first.stop();first.close();
  const s=open();
  s.start(ports);
  for(const [elapsed,attempts] of [[0,1],[59999,1],[60000,2],[179999,2],[180000,3],[86400000,4],[172800000,4]] as const){
    clock.now=start+3600000+elapsed;await s.tick();assert.equal(events.length,attempts);
  }
  assert.deepEqual(events,Array(4).fill({principal_id:'p',device_id:'d',id:reminder_id,reminder_id,text:'喝水',captured_at:iso(start+3600000)}));
  await s.stop();
  const history=s.manage('p','d',{action:'list',include_completed:true});
  assert.ok(history.action==='list'&&history.reminders[0]?.state==='completed');
  const next=s.manage('p','d',{action:'update',reminder_id,fire_at:iso(clock.now+1)});
  assert.ok(next.action==='update');
  const gate=Promise.withResolvers<void>();
  clock.now++;
  s.start({...ports,deliver:async event=>{events.push(event);await gate.promise;}});
  const drained=s.stop().then(()=>s.close());
  gate.resolve();await drained;
  assert.equal(events.at(-1)!.id,next.reminder.id);
  const restarted=open();
  restarted.start(ports);await restarted.tick();
  assert.equal(events.length,5);
});
