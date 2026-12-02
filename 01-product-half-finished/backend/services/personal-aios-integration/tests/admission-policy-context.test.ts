import {sha256} from '../src/contracts.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AdmissionHooks} from '../src/admission-hooks.ts';
import {PosixStorage} from '../src/storage.ts';

async function fixture(t:test.TestContext){
  const path=await mkdtemp(join(tmpdir(),'policy-context-')),storage=new PosixStorage(path);
  t.after(async()=>{await storage.close();await rm(path,{recursive:true,force:true});});
  return {storage,hooks:new AdmissionHooks(storage,'profile-a')};
}
const ids={session_id:'session',turn_id:'turn',task_id:'root'};
const event=(hook:string,payload:object)=>({hook,payload});

test('first memory policy lookup binds the exact reserved input before native acceptance',async t=>{
  const {hooks}=await fixture(t);
  await hooks.reserve('a','session','input-a');await hooks.reserve('b','session','input-b');
  assert.equal(await hooks.prefetch('session','input-a'),'a');
  assert.equal(await hooks.prefetch('session','input-b'),'b');
  assert.equal(await hooks.prefetch('other','input-a'),undefined);
  assert.equal(await hooks.prefetch('session','unregistered'),undefined);
  await hooks.reserve('duplicate','session','input-a');
  await assert.rejects(hooks.prefetch('session','input-a'),/AMBIGUOUS/);
});

test('public lineage distinguishes a native child from the conversation without tool arguments',async t=>{
  const {hooks}=await fixture(t);await hooks.reserve('a','session','input');
  await hooks.event(event('pre_llm_call',{...ids,input_sha256:sha256('input')}));
  assert.deepEqual(await hooks.lineage(ids,true),{owner:'a',is_child:false,child_id:null,lineage:[]});
  await hooks.event(event('subagent_start',{parent_session_id:'session',parent_turn_id:'turn',
    parent_subagent_id:'',child_session_id:'child-session',child_subagent_id:'child'}));
  const child={session_id:'child-session',turn_id:'child-turn',task_id:'child'};
  await hooks.event(event('pre_llm_call',{...child,input_sha256:sha256('goal')}));
  assert.deepEqual(await hooks.lineage(child,true),{owner:'a',is_child:true,child_id:'child',lineage:['child']});
  await assert.rejects(hooks.lineage({...child,task_id:'forged'},true),/BINDING_REQUIRED/);
});

test('historical receipt context never reopens a finished public turn for dispatch',async t=>{
  const {hooks}=await fixture(t);await hooks.reserve('a','session','input');
  await hooks.event(event('pre_llm_call',{...ids,input_sha256:sha256('input')}));
  await hooks.event(event('on_session_end',ids));
  assert.deepEqual(await hooks.lineage(ids),{owner:'a',is_child:false,child_id:null,lineage:[]});
  await assert.rejects(hooks.lineage(ids,true),/TURN_ENDED/);
});

test('authenticated profile partitions reservations even when all public identifiers match',async t=>{
  const {hooks,storage}=await fixture(t),other=new AdmissionHooks(storage,'profile-b');
  await hooks.reserve('a','session','input');await other.reserve('b','session','input');
  await hooks.event(event('pre_llm_call',{...ids,input_sha256:sha256('input')}));
  await other.event(event('pre_llm_call',{...ids,input_sha256:sha256('input')}));
  assert.equal(await hooks.prefetch('session','input'),'a');
  assert.equal(await other.prefetch('session','input'),'b');
  assert.deepEqual(await other.lineage(ids,true),{owner:'b',is_child:false,child_id:null,lineage:[]});
});
