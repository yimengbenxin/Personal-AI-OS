import test from 'node:test';
import assert from 'node:assert/strict';
import {createDashScopeEphemeralGrantPort,SkyHarnessController} from '../src/sky-harness/index.ts';
import {SKY_HARNESS_EVENT_SCHEMA} from '../src/sky-harness-contract.ts';
import {ContractError} from '../src/contracts.ts';

const resolveRoute=()=>({model:'omni',voice:'voice',dialect:'nested-audio',endpoint:'wss://fixture.invalid/api-ws/v1/realtime',apiKey:'fixture-only'});
test('temporary grants clamp TTL and never return credentials or upstream diagnostics',async()=>{
  const urls:string[]=[];
  const port=createDashScopeEphemeralGrantPort({resolveRoute,fetcher:async(url,init)=>{
    urls.push(String(url));assert.equal(init?.redirect,'error');assert.equal(init?.method,'POST');
    return Response.json({token:'temporary',expires_at:Math.ceil(Date.now()/1000)+60});
  }});
  for(const seconds of [1,9999])assert.equal((await port.mint(seconds)).ephemeral_token,'temporary');
  assert.deepEqual(urls,[60,900].map(n=>'https://fixture.invalid/api/v1/tokens?expire_in_seconds='+n));
  for(const token of ['',resolveRoute().apiKey,null]){
    const bad=createDashScopeEphemeralGrantPort({resolveRoute,fetcher:async()=>{
      if(token===null)throw Error(resolveRoute().apiKey);
      return Response.json({token,expires_at:Math.ceil(Date.now()/1000)+60});
    }});
    await assert.rejects(bad.mint(),{code:'SKY_HARNESS_GRANT_FAILED',status:502,message:'SKY_HARNESS_GRANT_FAILED'});
  }
});

test('target negotiation precedes mint and yield, and every exit releases the matching floor',async()=>{
  const trace:string[]=[],calls:Record<string,unknown>[]=[];
  let mode='legacy';
  const controller=new SkyHarnessController({desktopRelay:{
    async resolveTarget(){if(mode==='legacy')throw new ContractError('SKY_HARNESS_UNSUPPORTED_CLIENT',409);return {device_id:'mac'};},
    async invoke(_,name,args){calls.push(args);trace.push(name);if(mode==='failure')throw new Error('offline');return {device_id:'mac',structured:{}};}
  },grant:{async mint(){trace.push('mint');return {provider:'dashscope',model:'omni',voice:'v',dialect:'d',realtime_url:'wss://fixture.invalid',expires_at:'later',ephemeral_token:'temporary'};}},
  callContext:{snapshot(_,device_id){trace.push('snapshot');return {device_id,call_id:'call',recent_turns:[],owner_verified:true};},
    async yieldCallFloor(){trace.push('yield');return true;},async resumeCallFloor(_,id){trace.push('resume:'+id);}}});
  const ctx={principal_id:'p',device_id:'mac',session_id:'s',run_id:'r',call_key:'k',tool_call_id:'t',owner_access:async()=>true};
  const owner={...ctx,owner_action_context:async()=>({granted:true,origin_processed_event_id:'root'})};
  const start={action:'start',goal:'work'} as const;
  await assert.rejects(controller.run(start,ctx),{code:'OWNER_REQUEST_REQUIRED'});
  await assert.rejects(controller.run(start,owner),{code:'SKY_HARNESS_UNSUPPORTED_CLIENT'});
  assert.equal(trace.length,0);
  mode='failure';
  await assert.rejects(controller.run(start,owner),/offline/);
  assert.deepEqual(trace.slice(0,-1),['snapshot','mint','yield','sky_harness_start']);
  assert.match(trace.at(-1)!,/^resume:/);
  mode='ready';
  const recipient={channel:'wechat',recipient:'李四'} as const,send={...recipient,action:'send',instruction:'发文件'} as const;
  const started=await controller.run(send,owner);assert.ok('harness_session_id' in started);
  const {harness_session_id}=started;
  assert.equal(calls.at(-1)?.target_app,'com.tencent.xinWeChat');
  assert.deepEqual(calls.at(-1)?.authorized_send_recipients,[recipient]);
  await controller.run({...send,harness_session_id},owner);
  assert.deepEqual(calls.at(-1),{harness_session_id,instruction:send.instruction,authorized_send_recipient:recipient});
  await controller.run({action:'stop',harness_session_id},owner);
  for(const exit of ['DESKTOP_PAUSED','DESKTOP_OFFLINE','closed','ended']){
    const result=await controller.run(start,owner);assert.ok('harness_session_id' in result);
    const id=result.harness_session_id;
    await assert.rejects(controller.run(start,owner),{code:'SKY_HARNESS_ALREADY_ACTIVE'});
    await assert.rejects(controller.run({action:'stop',harness_session_id:id},ctx),{code:'OWNER_REQUEST_REQUIRED'});
    assert.equal(controller.eventOrigin('p','other',{harness_session_id:id}),undefined);
    if(exit==='closed')await controller.onCallClosed('call',id);
    else if(exit==='ended'){
      for(let seq=0;seq<=20;seq++){
        const kind=seq===0?'session_started':seq===1?'assistant_utterance':seq===20?'session_ended':'action_executed';
        const recorded=await controller.recordEvent('p','mac',{schema:SKY_HARNESS_EVENT_SCHEMA,
          kind,seq,harness_session_id:id,at:new Date().toISOString(),summary:'done'},'ref'+seq);
        assert.equal(recorded.notify_main,kind==='assistant_utterance'||kind==='session_ended');
      }
      const status=await controller.run({action:'status'},ctx);
      assert.ok('active' in status&&!status.active);
      assert.equal(status.recent_events.length,20);assert.equal(status.l5_event_refs.length,21);
    }
    else await controller.onDesktopDisconnected('p','mac',exit);
    assert.ok(trace.includes('resume:'+id));
    assert.equal(controller.eventOrigin('p','mac',{harness_session_id:id}),'root');
  }
});
