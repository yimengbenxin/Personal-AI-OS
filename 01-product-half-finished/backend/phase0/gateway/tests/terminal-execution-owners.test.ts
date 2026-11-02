import {strict as assert} from 'node:assert';
import test from 'node:test';
import {createTerminalExecutionOwners} from '../src/terminal-execution-owners.ts';

const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return{promise,resolve};};

test('capability refresh releases every successfully joined owner reference',async()=>{
  const owners=createTerminalExecutionOwners();
  for(let version=0;version<100;version++){
    const joined=deferred(),owner={bridge:{close:()=>joined.promise}};
    owners.add(owner);
    assert.equal(owners.size,1);
    const closing=owners.close(owner);
    assert.equal(owners.size,1,'incomplete join retains ownership');
    joined.resolve();await closing;
    assert.equal(owners.size,0,'successful join must release the strong reference');
  }
});

test('failed close retains cleanup ownership until a later successful join',async()=>{
  const owners=createTerminalExecutionOwners();let fail=true;
  const failure=new Error('controlled cleanup failure');
  const owner={bridge:{close:async()=>{if(fail)throw failure;}}};owners.add(owner);
  await assert.rejects(owners.close(owner),error=>error===failure);
  assert.equal(owners.size,1);
  const rejected=await owners.closeAll();assert.equal(rejected[0]?.status,'rejected');assert.equal(owners.size,1);
  fail=false;await owners.closeAll();assert.equal(owners.size,0);
});
