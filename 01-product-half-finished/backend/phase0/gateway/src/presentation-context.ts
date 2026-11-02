import {ToolListChangedNotificationSchema,type ListToolsResult} from '@modelcontextprotocol/sdk/types.js';
import type {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {meetingSelection} from '../../../services/personal-aios-integration/src/meeting/selection.ts';
import type {MeetingSelection} from '../../../services/personal-aios-integration/src/meeting/ports.ts';

/** Reuse tools/list metadata and its standard changed notification; never infer a document from the active window. */
export function watchPresentationContext(options:{client:Client;initial?:ListToolsResult;current:()=>boolean;
  authorize:()=>Promise<void>;context:(value:MeetingSelection|null)=>Promise<void>;error:(error:unknown)=>void}){
  let closed=false,flight:Promise<void>|undefined,refreshRequested=!options.initial;
  const consume=async(list:ListToolsResult)=>{
    if(closed||!options.current())return;await options.authorize();
    if(closed||!options.current()||!list._meta||!Object.hasOwn(list._meta,'ai.yimi.presentation'))return;
    const value=list._meta['ai.yimi.presentation'];meetingSelection(value);await options.context(value);
  };
  const drain=async(initial?:ListToolsResult)=>{try{
    if(initial)await consume(initial);
    while(refreshRequested&&!closed&&options.current()){
      refreshRequested=false;await consume(await options.client.listTools(undefined,{timeout:10000}));
    }
  }catch(error){options.error(error);}finally{flight=undefined;}};
  const refresh=()=>{if(closed||!options.current())return Promise.resolve();refreshRequested=true;return flight??=drain();};
  options.client.setNotificationHandler(ToolListChangedNotificationSchema,refresh);
  flight=drain(options.initial);
  const timer=setInterval(()=>{if(!closed&&options.current())void refresh();},15000);timer.unref();
  return async()=>{closed=true;clearInterval(timer);options.client.removeNotificationHandler('notifications/tools/list_changed');await flight;};
}
