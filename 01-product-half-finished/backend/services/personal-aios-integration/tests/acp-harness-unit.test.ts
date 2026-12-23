import test from 'node:test';
import assert from 'node:assert/strict';
import {createAcpHarness} from '../src/acp/harness.ts';
import {validateHarnessRun,type NativeRunEvent} from '../src/harness-contract.ts';

const agentCode=`
import {agent,ndJsonStream,PROTOCOL_VERSION} from '@agentclientprotocol/sdk';
import {Readable,Writable} from 'node:stream';
let initialized=false,count=0,cancelled;
agent().onRequest('initialize',({params})=>{
  initialized=params.protocolVersion===PROTOCOL_VERSION;
  return {protocolVersion:PROTOCOL_VERSION,agentCapabilities:{mcpCapabilities:{http:true}}};
}).onRequest('session/new',({params})=>{
  const server=params.mcpServers[0];
  if(!initialized||server.type!=='http'||server.url!=='http://localhost/mcp'||server.headers[0].value!=='Bearer fixture')
    throw Error('invalid handshake');
  return {sessionId:String(++count)};
}).onNotification('session/cancel',({params})=>{cancelled=params.sessionId;})
.onRequest('session/prompt',async({params:{sessionId},client})=>{
  const update=update=>client.notify('session/update',{sessionId,update});
  await update({sessionUpdate:'tool_call',toolCallId:'tool',title:'Read'});
  const {outcome}=await client.request('session/request_permission',{sessionId,toolCall:{toolCallId:'tool',title:'Read?'},
    options:[{kind:'allow_once',name:'Yes',optionId:'yes'},{kind:'reject_once',name:'No',optionId:'no'}]});
  await update({sessionUpdate:'tool_call_update',toolCallId:'tool',status:'completed'});
  await update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:outcome.optionId+(cancelled??'')}});
  return {stopReason:'end_turn'};
}).connect(ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin)));
`;

test('stdio ACP binds one session per key, replays ordered events, translates approvals and cancels',{timeout:60000},async t=>{
  const revoked:string[]=[];
  const acp=createAcpHarness({cwd:process.cwd(),command:process.execPath,args:['--input-type=module','-e',agentCode],
    mcp:{mintRunToken:()=>({url:'http://localhost/mcp',token:'fixture'}),revokeRunToken:id=>revoked.push(id)}});
  t.after(()=>acp.close());
  assert.ok(await acp.ready(1024));
  const body={input:'read',instructions:'test',session_id:'s'},scope={conversation_session_id:'s'};
  for(const choice of ['once','cancel','deny'] as const){
    const [run,replay]=await Promise.all([acp.create(body,choice),acp.create(body,choice)]);
    const id=run.run_id;
    assert.ok(replay.replayed&&replay.run_id===id);
    const events:NativeRunEvent[]=[];
    await acp.events(id,async event=>{
      events.push(event);
      if(event.run?.approval){
        if(choice==='cancel')await acp.cancel(id);
        else await acp.approve(id,event.run.approval.request_id,choice,scope);
      }
    });
    const final=validateHarnessRun(await acp.status(id),undefined,id,'s');
    assert.equal(final.status,choice==='cancel'?'cancelled':'completed');
    assert.ok(revoked.includes(id));
    if(choice==='cancel')continue;
    assert.equal(final.output,choice==='once'?'yes':'no2');
    assert.deepEqual(events.filter(e=>e.event!=='run.updated').map(e=>e.event),
      ['tool.started','tool.completed','message.interim','run.completed']);
    assert.ok(events.every((e,i)=>e.seq!>(events[i-1]?.seq??-1)));
    const tail:NativeRunEvent[]=[];
    await acp.events(id,event=>{tail.push(event);},undefined,events[1]!.seq);
    assert.deepEqual(tail,events.slice(2));
  }
});

test('v1 rejects foreign bindings and malformed data without requiring Hermes proof',()=>{
  const run={schema:'paios.harness.v1',run_id:'r',status:'running',conversation_session_id:'c'};
  assert.equal(validateHarnessRun(run,'home','r','c').platform_session_id,'c');
  for(const change of [{run_id:'other'},{conversation_session_id:'other'},{profile_home:'other'},{seq:-1},
    {replayed:1},{approval_results:[{}]},{activity_events:[null]}])
    assert.throws(()=>validateHarnessRun({...run,...change},'home','r','c'));
});
