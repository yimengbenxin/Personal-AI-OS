// Deterministic fall safety with fake host ports and timers; no messages are sent.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {CareAuthority,type CarePorts} from '../src/care/authority.ts';
import {HealthStore,type HealthBatch} from '../src/health/store.ts';
import {DeliveryStageError,type ProcessedEvent} from '../src/contracts.ts';
import type {RegisteredDevice} from '../src/source-authority.ts';

const T=Date.parse('2026-10-09T06:00:00.000Z');
const phone={principal_id:'owner',device_id:'phone',device_type:'phone',channel:'fixture'} as RegisteredDevice;
const fall=(id:string,e=T-5000,v=1):HealthBatch=>({control_id:`page-${id}`,metric:'numberOfTimesFallen',unit:'count',tz:'Asia/Shanghai',sources:['Watch'],
  samples:[{id:`00000000-0000-4000-8000-${id.padStart(12,'0')}`,s:e-1000,e,src:0,v}],deleted:[]});
/** Ds as admission hands them over: typed text, a call turn, verified/uncertain/guest voice, an errand's end, a care run. */
const d=(content:ProcessedEvent['content'],extra:Partial<ProcessedEvent>={})=>({principal_id:'owner',device_id:'phone',processed_event_id:`d:${Math.random()}`,
  captured_at:new Date(T).toISOString(),time_range:{kind:'instant',timebase_id:'utc_unix_ms',at_ms:T},origin:'device_observation',media_type:'app_event',user_identity:'unknown',segment_basis:null,processing:{path_id:'direct_app'},speakers:[],content,...extra}) as unknown as ProcessedEvent;
const typed=(text:string)=>d({text},{origin:'explicit_user_prompt',media_type:'text',user_identity:'owner'});
const callTurn=(user:string)=>d({app_event:{kind:'voice_turn',speaker:'owner',user,assistant:'',call_id:'c',turn:0,interrupted:false}},{user_identity:'owner'});
const voice=(voiceprint:string)=>d({transcript:'我没事'},{media_type:'audio',segment_basis:'speech_candidate',processing:{path_id:'local'} as never,
  user_identity:voiceprint==='owner'?'owner':'unknown',speakers:[{identity_scope:'local_voiceprint',voiceprint,score:0.8,speech_ms:1500,segments:1}]});
const errand=(task:string,success:boolean)=>d({app_event:{kind:'errand_result',task,success,answer:'',job_id:'job-1',finished_at:''}});
const settle=async()=>{for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));};

const timed=new WeakSet<test.TestContext>();
async function setup(t:test.TestContext,time_zone='Asia/Taipei') {
  const directory=await mkdtemp(join(tmpdir(),'paios-care-'));
  const health=HealthStore.open(join(directory,'health'));
  if(!timed.has(t)){timed.add(t);t.mock.timers.enable({apis:['setTimeout']});}
  const h={directory,clock:T,memory:['称呼：示例用户','紧急联系人：妈妈 138-0000-0000'],care:undefined as unknown as CareAuthority,
    reachedAt:[] as (number|undefined)[],reached:[] as {id:string;text:string}[],sms:[] as {id:string;to:string;text:string}[],
    send:async(message:{id:string;to:string;text:string})=>{h.sms.push(message);},
    deliver:async()=>{},
    sync(batch:HealthBatch) {health.ingest('owner','phone',batch);h.care.synced(phone,'session',batch.metric,health.records('owner',batch.metric,batch.samples.map(s=>s.id)));},
    open() {
      h.care=CareAuthority.open(join(directory,'care'),()=>h.clock,time_zone);
      const ports:CarePorts={contacts:undefined,locate:async()=>{throw new Error('unexpected location access');},memory:async()=>h.memory,sms:message=>h.send(message),
        reach:async(_principal,_device,id,text,at_ms)=>{await h.deliver();h.reached.push({id,text});h.reachedAt.push(at_ms);}};
      h.care.attach(ports);return h.care;
    },
    async advance(ms:number){h.clock+=ms;t.mock.timers.tick(ms);await settle();},
  };
  h.open();
  t.after(async()=>{h.care.close();health.close();await rm(directory,{recursive:true,force:true});});
  return h;
}

test('a fresh fall reaches the owner once and never texts on timeout or restart',async t=>{
  const h=await setup(t);
  h.sync({...fall('9'),metric:'stepCount',unit:'count'});h.sync(fall('3',T-16*60_000));
  h.sync(fall('1'));h.sync(fall('1'));await settle();
  assert.equal(h.reached.length,1);
  assert.match(h.reached[0]!.text,/需要帮助请使用手表或手机联系紧急服务/u);
  assert.doesNotMatch(h.reached[0]!.text,/我会通知/u);
  assert.deepEqual(h.reachedAt,[T-5000]);
  await h.advance(120_000);h.care.close();h.open();await h.advance(120_000);
  assert.deepEqual(h.sms,[]);assert.equal(h.reached.length,1);
});

test('an unavailable check-in is recorded and never causes a text on restart',async t=>{
  const h=await setup(t);t.mock.method(console,'error',()=>{});
  h.deliver=async()=>{throw new Error('unavailable');};h.sync(fall('1'));await settle();
  assert.ok(h.care.recent('owner').some(line=>line.includes('关心未送达：')));
  await h.advance(120_000);h.care.close();h.open();await h.advance(120_000);
  assert.equal(h.sms.length,0);assert.equal(h.reached.length,0);
});

test('care history distinguishes a missing notification outlet from an offline device',async t=>{
  const h=await setup(t),reasons=['通知出口未配置','设备离线；通知出口未配置'];
  t.mock.method(console,'error',()=>{});
  let attempt=0;
  h.deliver=async()=>{throw new DeliveryStageError('CARE_OUTREACH_UNAVAILABLE',503,'care_outreach',reasons[attempt++]!);};
  for(const sample of ['61','62']){h.sync(fall(sample));await settle();}
  for(const reason of reasons)assert.ok(h.care.recent('owner').some(line=>line.includes(`关心未送达（${reason}）：`)),reason);
});

test('legacy armed, overdue, firing and unknown outcomes stay historical and never send after migration or restart',async t=>{
  const h=await setup(t);h.care.close();
  const db=new DatabaseSync(join(h.directory,'care','care.sqlite'));
  db.prepare("DELETE FROM meta WHERE key='fall-outbound-policy'").run();
  const rows=[['armed-future','armed',T+60_000,null],['armed-overdue','armed',T-60_000,null],
    ['interrupted','firing',T-60_000,null],['sent','fired',T-60_000,'已短信通知'],
    ['unknown','fired',T-60_000,'未确认发出'],['cancelled','cancelled',T-60_000,'主人有回应']] as const;
  for(const [id,state,due,outcome] of rows){
    db.prepare('INSERT INTO events(care_id,principal_id,device_id,at_ms) VALUES(?,?,?,?)').run(id,'owner','phone',T-120_000);
    db.prepare('INSERT INTO escalations(care_id,principal_id,device_id,at_ms,due_ms,state,outcome) VALUES(?,?,?,?,?,?,?)')
      .run(id,'owner','phone',T-120_000,due,state,outcome);
  }
  db.close();h.open();await h.advance(120_000);h.care.close();h.open();await h.advance(120_000);
  h.sync(fall('8',h.clock));await settle();await h.advance(120_000);
  assert.equal(h.sms.length,0);assert.equal(h.reached.length,1);
  h.care.close();const saved=new DatabaseSync(join(h.directory,'care','care.sqlite'));
  assert.equal(saved.prepare("SELECT value FROM meta WHERE key='fall-outbound-policy'").get()!.value,'disabled');
  assert.deepEqual(saved.prepare('SELECT care_id,state,due_ms,outcome FROM escalations ORDER BY care_id').all().map(r=>[r.care_id,r.state,r.due_ms,r.outcome]),
    [...rows].sort((a,b)=>a[0].localeCompare(b[0])).map(row=>[...row]));
  saved.close();h.open();
});

test('verified responses suppress delayed old falls and answer an in-flight check-in',async t=>{
  for(const answer of [typed('我没事'),callTurn('我没事'),voice('owner')]){
    const h=await setup(t);h.care.admitted(answer);h.care.close();h.open();
    h.sync(fall('1'));await settle();assert.equal(h.reached.length,0);
    h.sync(fall('2',h.clock));await settle();assert.equal(h.reached.length,0);
    h.clock+=1;h.sync(fall('3',h.clock));await settle();assert.equal(h.reached.length,1);
  }
  const h=await setup(t),delivery=Promise.withResolvers<void>();h.deliver=()=>delivery.promise;
  h.sync(fall('10'));await settle();h.care.admitted(typed('没事，扶着了'));delivery.resolve();await settle();
  assert.ok(h.care.recent('owner').some(line=>line.endsWith('主人：没事，扶着了')));
  await h.advance(120_000);assert.equal(h.sms.length,0);
});

test('unverified or pre-fall responses do not suppress a new check-in',async t=>{
  const h=await setup(t);
  h.care.admitted(voice('speaker:3'));h.care.admitted(voice('owner_uncertain'));h.care.admitted(errand('x',true));
  h.care.respond('stranger',T,'我没事');h.care.respond('owner',T-6000,'刚才');
  h.sync(fall('1'));await settle();assert.equal(h.reached.length,1);
  await h.advance(120_000);assert.equal(h.sms.length,0);
});

test('deleted health samples never produce outreach on upload or replay',async t=>{
  const h=await setup(t),first=fall('1'),second=fall('2');
  h.sync({...first,control_id:'delete-first',samples:[],deleted:[first.samples[0]!.id]});
  h.sync(first);h.sync(first);h.sync({...second,deleted:[second.samples[0]!.id]});
  await settle();h.care.close();h.open();await h.advance(120_000);
  assert.equal(h.reached.length+h.sms.length,0);
});
