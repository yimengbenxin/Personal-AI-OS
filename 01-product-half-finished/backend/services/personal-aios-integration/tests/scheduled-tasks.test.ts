import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {ScheduledTaskScheduler,type ScheduledTaskEvent} from '../src/reminders/index.ts';

const database=ScheduledTaskScheduler.using((directory,file,ddl)=>{
  const db=new DatabaseSync(join(directory,file));
  db.exec(ddl);
  return db;
},(db,work)=>{
  db.exec('BEGIN IMMEDIATE');
  try{const result=work();db.exec('COMMIT');return result;}
  catch(error){db.exec('ROLLBACK');throw error;}
});
const owner={principal_id:'owner',device_id:'phone',origin_processed_event_id:'input',
  allow_reasoning_create:true,allow_owner_mutation:true};
const start=Date.parse('2030-01-01T00:00:00Z');
const once={action:'create',prompt:'check',fire_at:'2030-01-01T09:00:00+08:00'} as const;
function fixture(t:test.TestContext){
  const dir=mkdtempDisposableSync(join(tmpdir(),'scheduled-')),clock={now:start},stores:ScheduledTaskScheduler[]=[];
  t.after(async()=>{for(const store of stores){await store.stop();store.close();}dir.remove();});
  const open=()=>{
    const store=database.open(dir.path,{now:()=>clock.now});
    stores.push(store);
    return store;
  };
  return {open,clock};
}

test('owner, time and replay boundaries apply before any scheduled work is queued',t=>{
  const s=fixture(t).open();
  assert.throws(()=>s.manage({...owner,allow_owner_mutation:false},once),{code:'SCHEDULE_OWNER_REQUIRED',status:403});
  assert.throws(()=>s.manage({...owner,allow_reasoning_create:false},once),{code:'SCHEDULE_REASONING_OWNER_REQUIRED',status:403});
  assert.throws(()=>s.manage(owner,{...once,build:true}),{code:'BUILD_TASK_OWNER_REQUIRED',status:403});
  for(const schedule of [{fire_at:'2030-02-30T00:00:00Z'},{fire_at:'2030-02-01T01:00:00'},
    {cron:'0 9 * * * *'},{cron:'0 9 LW * *'},{cron:'0 9 * * FRIL'},{cron:'0 9 * * *',time_zone:'Invalid/Zone'}])
    assert.throws(()=>s.manage(owner,{action:'create',prompt:'check',...schedule}),{code:'SCHEDULE_INVALID'});
  assert.throws(()=>s.manage(owner,{...once,fire_at:new Date(start).toISOString()}),{code:'SCHEDULE_TIME_IN_PAST'});
  const first=s.manage(owner,once,'key');
  assert.ok(first.action==='create');
  assert.deepEqual(s.manage(owner,once,'key'),first);
  assert.throws(()=>s.manage(owner,{...once,prompt:'other'},'key'),{code:'SCHEDULE_CALL_CONFLICT',status:409});
  const other={...owner,principal_id:'other'};
  assert.deepEqual(s.manage(other,{action:'list'}),{action:'list',tasks:[]});
  assert.throws(()=>s.manage(other,{action:'remove',task_id:first.task.id}),{code:'SCHEDULE_NOT_FOUND',status:404});
});

test('build replay preserves paused state and origin, completed one-shots require a new identity',async t=>{
  const {open,clock}=fixture(t),s=open(),events:ScheduledTaskEvent[]=[];
  const origin={kind:'system_selfcheck',failed_card:'job:0'},build={...owner,build_input_ref:'input',build_origin:origin};
  const args={...once,build:true},first=s.manage(build,args,'call');
  assert.ok(first.action==='create');
  const task_id=first.task.id;
  s.manage(owner,{action:'pause',task_id});
  const replay=s.manage(build,{...args,prompt:'changed'},'other');
  assert.ok(replay.action==='create'&&!replay.task.enabled&&replay.task.state==='paused');
  assert.equal(replay.task.id,task_id);
  const other=s.manage({...build,build_origin:{...origin,failed_card:'other:0'}},args);
  assert.ok(other.action==='create'&&other.task.id!==task_id);
  s.manage(owner,{action:'remove',task_id:other.task.id});
  assert.throws(()=>s.manage(owner,{action:'update',task_id,cron:'* * * * *'}),{code:'SCHEDULE_INVALID'});
  s.manage(owner,{action:'resume',task_id});
  clock.now+=3600000;
  s.start({admit:async event=>events.push(event)});
  await s.tick();
  assert.deepEqual(events.map(e=>[e.job_id,e.occurrence_id,e.build_origin,e.prompt]),[[task_id,task_id,origin,'check']]);
  for(const action of ['run','update'] as const)
    assert.throws(()=>s.manage(owner,{action,task_id}),{code:'SCHEDULE_STATE_INVALID',status:409});
  const next=s.manage(owner,{action:'update',task_id,fire_at:new Date(clock.now+1).toISOString()});
  assert.ok(next.action==='update'&&next.task.id!==task_id);
});

test('manual runs snapshot saved content without consuming a recurring trigger',async t=>{
  const {open,clock}=fixture(t),s=open(),events:ScheduledTaskEvent[]=[];
  const first=s.manage(owner,{action:'create',prompt:'first',skills:['read'],cron:'0 9 * * *',time_zone:'Asia/Taipei',repeat:2,paused:true});
  assert.ok(first.action==='create'&&!first.task.enabled);
  const task_id=first.task.id,run=s.manage(owner,{action:'run',task_id});
  assert.ok(run.action==='run'&&run.status==='queued');
  s.manage(owner,{action:'update',task_id,prompt:'later'});
  const resumed=s.manage(owner,{action:'resume',task_id});
  assert.ok(resumed.action==='resume'&&resumed.task.next_fire_at==='2030-01-01T01:00:00.000Z');
  s.start({admit:async e=>events.push(e)});
  await s.tick();
  clock.now+=3600000;await Promise.all([s.tick(),s.tick()]);
  clock.now+=86400000;await s.tick();
  assert.deepEqual(events.map(e=>e.prompt),['first','later','later']);
  assert.equal(events[0]!.occurrence_id,run.occurrence_id);
  assert.notEqual(events[1]!.occurrence_id,events[2]!.occurrence_id);
  assert.deepEqual(s.manage(owner,{action:'list'}),{action:'list',tasks:[]});
});

test('a failed admission survives restart, retries only when due and expires after 24h',async t=>{
  const {open,clock}=fixture(t),first=open(),events:ScheduledTaskEvent[]=[];
  first.manage(owner,once);
  const gate=Promise.withResolvers<void>(),ports={admit:async(e:ScheduledTaskEvent)=>{
    events.push(e);await gate.promise;throw new Error('offline');
  }};
  clock.now+=3600000;
  first.start(ports);
  const stopped=first.stop().then(()=>first.close());
  gate.resolve();await stopped;
  const s=open(),history=s.manage(owner,{action:'list',include_completed:true});
  assert.ok(history.action==='list'&&history.tasks[0]?.state==='completed');
  s.start(ports);
  for(const [elapsed,count] of [[59999,1],[60000,2],[86400000,3],[172800000,3]] as const){
    clock.now=start+3600000+elapsed;await s.tick();assert.equal(events.length,count);
  }
  assert.deepEqual(events,Array(3).fill(events[0]));
});
