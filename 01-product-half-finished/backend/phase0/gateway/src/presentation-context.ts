import {ToolListChangedNotificationSchema,McpError,ErrorCode,type ListToolsResult} from '@modelcontextprotocol/sdk/types.js';
import type {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {meetingSelection} from '../../../services/personal-aios-integration/src/meeting/selection-entry.ts';
import type {MeetingSelection} from '../../../services/personal-aios-integration/src/meeting/selection-entry.ts';

/** One slow reply is tolerated; `unreachable` fires after this many consecutive `tools/list` timeouts. */
const UNREACHABLE_TIMEOUTS=4;

/** Reuse tools/list metadata and its standard changed notification; never infer a document from the active window. */
export function watchPresentationContext(options:{client:Client;initial?:ListToolsResult;current:()=>boolean;
  authorize:()=>Promise<void>;context:(value:MeetingSelection|null)=>Promise<void>;error:(error:unknown)=>void;unreachable:()=>void}){
  let closed=false,timeouts=0,flight:Promise<void>|undefined,refreshRequested=!options.initial;
  const consume=async(list:ListToolsResult)=>{
    if(closed||!options.current())return;await options.authorize();
    if(closed||!options.current()||!list._meta||!Object.hasOwn(list._meta,'ai.yimi.presentation'))return;
    const value=list._meta['ai.yimi.presentation'];meetingSelection(value);await options.context(value);
  };
  const drain=async(initial?:ListToolsResult)=>{try{
    if(initial)await consume(initial);
    while(refreshRequested&&!closed&&options.current()){
      refreshRequested=false;const list=await options.client.listTools(undefined,{timeout:10000});timeouts=0;await consume(list);
    }
  }catch(error){options.error(error);
    timeouts=error instanceof McpError&&error.code===ErrorCode.RequestTimeout?timeouts+1:0;
    if(timeouts>=UNREACHABLE_TIMEOUTS&&!closed)options.unreachable();
  }finally{flight=undefined;}};
  const refresh=()=>{if(closed||!options.current())return Promise.resolve();refreshRequested=true;return flight??=drain();};
  options.client.setNotificationHandler(ToolListChangedNotificationSchema,refresh);
  flight=drain(options.initial);
  return async()=>{closed=true;options.client.removeNotificationHandler('notifications/tools/list_changed');await flight;};
}
