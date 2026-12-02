import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createViduLiveJournal} from '../src/vidu-live-journal.ts';

test('restart cleanup owns credential failures, retries each entry, and releases leases only after verified billing',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const dir=mkdtempSync(join(tmpdir(),'vidu-credential-retry-')),path=join(dir,'journal.json');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let available=false,keyAttempts=0,unverified=true;
  const leases=new Map<string,number>(),released:string[]=[],billed:string[]=[];
  const routes={retain:(id:string,revision:number)=>{leases.set(id,revision);},release:(id:string)=>{leases.delete(id);released.push(id);},
    key:(revision:number)=>{if(revision===1){keyAttempts++;if(!available)throw Error('FIXTURE_KEY_UNAVAILABLE');}return `synthetic-key-${revision}`;}};
  const first=createViduLiveJournal(path,routes);
  first.remember('https://renderer.invalid','old-account',1);first.remember('https://renderer.invalid','healthy-account',2);
  await first.stop();leases.clear();
  const restarted=createViduLiveJournal(path,routes);t.after(()=>restarted.stop());
  assert.deepEqual([...leases.values()],[1,2]);
  const fetch:typeof globalThis.fetch=async(url,options)=>{
    const id=String(url).split('/').at(-1)!;billed.push(id);
    assert.equal((options!.headers as Record<string,string>).Authorization,`Token synthetic-key-${id==='old-account'?1:2}`);
    if(id==='old-account'&&unverified){unverified=false;return Response.json({live:{status:'ended',billed_seconds:' ',credits_cost:'2'}});}
    return Response.json({live:{status:'ended',billed_seconds:id==='old-account'?'12':12,credits_cost:id==='old-account'?'2':2}});
  };
  await assert.rejects(restarted.reconcile({fetch,connect:()=>({readyState:3}) as never}),/VIDU_RESTART_CLEANUP_FAILED/);
  assert.deepEqual(billed,['healthy-account'],'one missing key cannot prevent another entry cleanup');
  assert.deepEqual([...leases],[['old-account',1]]);assert.deepEqual(released,['healthy-account']);
  assert.doesNotThrow(()=>t.mock.timers.tick(30000));await new Promise(setImmediate);
  assert.equal(keyAttempts,2,'credential failures are paced and never escape the timer');assert.equal(restarted.size,1);
  available=true;t.mock.timers.tick(30000);await new Promise(setImmediate);
  assert.equal(keyAttempts,3);assert.equal(restarted.size,1,'unverified ended status cannot release billing ownership');
  assert.deepEqual([...leases],[['old-account',1]]);
  t.mock.timers.tick(1000);await new Promise(setImmediate);
  assert.equal(restarted.size,0);assert.equal(leases.size,0);assert.deepEqual(released,['healthy-account','old-account']);
  assert.deepEqual(billed,['healthy-account','old-account','old-account']);
  await restarted.stop();t.mock.timers.tick(30000);await new Promise(setImmediate);assert.equal(keyAttempts,3);
});
