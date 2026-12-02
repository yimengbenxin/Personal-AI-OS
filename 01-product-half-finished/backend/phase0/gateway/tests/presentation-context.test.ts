import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {McpError,ErrorCode} from '@modelcontextprotocol/sdk/types.js';
import {watchPresentationContext} from '../src/presentation-context.ts';
const target=JSON.parse(readFileSync(new URL('../../../../../capability/packages/meeting-assistant/tests/demo.json',import.meta.url),'utf8')).snapshot.target;

test('target context uses existing MCP metadata and changed notifications, without altering the tool list',async t=>{
  let handler:()=>Promise<void>,value:any={target,shared_window_id:42,origin_processed_event_id:'d:owner',session_id:'conversation',attachment_grant_id:'grant:demo'},reads=0;
  const contexts:any[]=[],errors:any[]=[],client={removeNotificationHandler:()=>{},setNotificationHandler:(_schema:any,fn:any)=>{handler=fn;},listTools:async()=>{reads++;return {tools:[],_meta:{'ai.yimi.presentation':value}};}};
  t.mock.timers.enable({apis:['setInterval']});
  const stop=watchPresentationContext({client:client as any,initial:{tools:[],_meta:{'ai.yimi.presentation':value}},current:()=>true,authorize:async()=>{},context:async context=>{contexts.push(context);},error:error=>{errors.push(error);},unreachable:()=>{}});
  await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(contexts.length,1);
  t.mock.timers.tick(60000);await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(reads,0,'idle connection must not poll tools/list');
  t.mock.timers.reset();
  value=null;await handler!();assert.equal(contexts.at(-1),null);assert.equal(reads,1);
  value={...contexts[0],target:{...target,file_url:'https://online/doc'}};await handler!();assert.equal(errors.length,1);assert.equal(contexts.length,2);
  await stop();
});

test('four consecutive tools/list timeouts mark the Mac unreachable; a single slow reply does not',async()=>{
  let handler:()=>Promise<void>,answer:'timeout'|'ok'='timeout',unreachable=0;
  const client={removeNotificationHandler:()=>{},setNotificationHandler:(_schema:any,fn:any)=>{handler=fn;},
    listTools:async()=>{if(answer==='timeout')throw new McpError(ErrorCode.RequestTimeout,'timed out');return {tools:[]};}};
  const stop=watchPresentationContext({client:client as any,initial:{tools:[]},current:()=>true,authorize:async()=>{},context:async()=>{},error:()=>{},unreachable:()=>{unreachable++;}});
  for(let i=0;i<3;i++)await handler!();assert.equal(unreachable,0);
  answer='ok';await handler!();answer='timeout';
  for(let i=0;i<3;i++)await handler!();assert.equal(unreachable,0,'a reply in between resets the count');
  await handler!();assert.equal(unreachable,1);
  await stop();
});
