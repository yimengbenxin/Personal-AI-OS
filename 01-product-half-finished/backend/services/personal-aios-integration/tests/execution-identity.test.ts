import test from 'node:test';
import assert from 'node:assert/strict';
import {HermesClient,type ExecutionIdentity} from '../src/hermes-client.ts';

test('kernel identity isolates siblings and rejects changed tool or input during execution',async()=>{
  const kernel=new HermesClient('http://127.0.0.1:1','isolated-fixture-token-long',1000,1024);
  const facts:ExecutionIdentity={principal_id:'owner',profile:'default',run_id:'run',child_id:'child-a',task_id:'task-a',
    tool_call_id:'shared-call',tool_name:'send',lineage:['child-a'],source_lineage:[{processed_event_id:'d:source',raw_ref:'l5:source'}]};
  const gate=Promise.withResolvers<void>();
  const first=kernel.withExecutionIdentity(facts,{message:'hello'},()=>gate.promise);
  try{
    assert.deepEqual(kernel.issueExecutionIdentity(facts,{message:'hello'}),facts);
    assert.equal(kernel.issueExecutionIdentity({...facts,child_id:'child-b',task_id:'task-b',lineage:['child-b']},{message:'other'}).child_id,'child-b');
    await assert.rejects(kernel.withExecutionIdentity({...facts,tool_name:'delete'},{message:'hello'},async()=>{}),/EXECUTION_IDENTITY_CONFLICT/);
    await assert.rejects(kernel.withExecutionIdentity(facts,{message:'changed'},async()=>{}),/EXECUTION_IDENTITY_CONFLICT/);
  }finally{gate.resolve();await first;}
  // The active guard releases its claim; durable replay remains owned by payment/consent authorities.
  await kernel.withExecutionIdentity(facts,{message:'changed'},async()=>{});
  await assert.rejects(kernel.withExecutionIdentity(facts,{message:'hello'},async()=>{throw new Error('transport');}),/transport/);
  await kernel.withExecutionIdentity(facts,{message:'changed'},async()=>{});
});

test('prehook identity stays held until receipt or authenticated task end',async()=>{
  const kernel=new HermesClient('http://127.0.0.1:1','isolated-fixture-token-long',1000,1024);
  const facts:ExecutionIdentity={principal_id:'owner',profile:'default',run_id:'run',child_id:null,task_id:'main',
    tool_call_id:'call',tool_name:'exec',lineage:[],source_lineage:[{processed_event_id:'d:source',raw_ref:'l5:source'}]};
  kernel.beginExecutionIdentity(facts,{command:'original'});kernel.finishExecutionIdentity(facts,{command:'original'});
  assert.equal(kernel.issueExecutionIdentity({...facts,tool_name:null}).tool_name,'exec');
  await kernel.withExecutionIdentity(facts,{command:'original'},async()=>{});
  assert.throws(()=>kernel.beginExecutionIdentity(facts,{command:'changed'}),/EXECUTION_IDENTITY_CONFLICT/);
  kernel.releaseExecutionIdentity(facts);
  assert.equal(kernel.issueExecutionIdentity({...facts,tool_name:null}).tool_name,null);
  kernel.beginExecutionIdentity(facts,{command:'original'});kernel.finishExecutionIdentity(facts,{command:'original'});
  kernel.releaseExecutionTask('other','default','run','main');
  assert.throws(()=>kernel.beginExecutionIdentity(facts,{command:'changed'}),/EXECUTION_IDENTITY_CONFLICT/);
  kernel.releaseExecutionTask('owner','default','run','main');
  kernel.beginExecutionIdentity(facts,{command:'changed'});kernel.finishExecutionIdentity(facts,{command:'changed'});kernel.releaseExecutionIdentity(facts);
});

test('synchronous prehook reservations compare the full request while accepting a producer business projection',async()=>{
  const kernel=new HermesClient('http://127.0.0.1:1','isolated-fixture-token-long',1000,1024);
  const facts:ExecutionIdentity={principal_id:'owner',profile:'default',run_id:'run',child_id:'child',task_id:'task',
    tool_call_id:'call',tool_name:'exec',lineage:['child'],source_lineage:[{processed_event_id:'d:source',raw_ref:'l5:source'}]};
  const request={owner_requested:true,_operation:'read',path:'original'};
  kernel.beginExecutionIdentity(facts,request);kernel.beginExecutionIdentity(facts,request);
  assert.throws(()=>kernel.beginExecutionIdentity(facts,{...request,owner_requested:false}),/EXECUTION_IDENTITY_CONFLICT/);
  assert.throws(()=>kernel.beginExecutionIdentity(facts,{...request,_operation:'delete'}),/EXECUTION_IDENTITY_CONFLICT/);
  kernel.finishExecutionIdentity(facts);
  kernel.finishExecutionIdentity(facts,{approved_file_identity:'copy'});
  await kernel.withExecutionIdentity(facts,{approved_file_identity:'copy'},async()=>{});
  kernel.beginExecutionIdentity(facts,request);kernel.finishExecutionIdentity(facts);
  assert.throws(()=>kernel.beginExecutionIdentity(facts,{...request,path:'changed'}),/EXECUTION_IDENTITY_CONFLICT/);
  kernel.releaseExecutionIdentity(facts);
  kernel.beginExecutionIdentity(facts,{...request,path:'changed'});kernel.finishExecutionIdentity(facts);
});
