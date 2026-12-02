import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import type {NativeRun} from '../src/hermes-client.ts';

// Model native SSE snapshots and updates without depending on the EOF reconciliation timer.
export function nativeRunStreamFixture(read:(runId:string)=>NativeRun) {
  const streams=new Map<string,(event:'run.snapshot'|'run.updated')=>void>();
  return {
    response(url:URL,signal?:AbortSignal|null) {
      const runId=decodeURIComponent(url.pathname.split('/')[3]!);
      let seq=Number(url.searchParams.get('last_seq')??-1),close:()=>void;
      const body=new ReadableStream<Uint8Array>({start(controller){
        const send=(event:'run.snapshot'|'run.updated')=>controller.enqueue(new TextEncoder().encode(
          `data: ${JSON.stringify({event,run_id:runId,timestamp:Date.now()/1000,seq:++seq,run:read(runId),activity_events:[]})}\n\n`));
        const cleanup=()=>{streams.delete(runId);signal?.removeEventListener('abort',close);};
        close=()=>{cleanup();controller.close();};
        streams.set(runId,send);
        signal?.addEventListener('abort',close,{once:true});
        send('run.snapshot');
      },cancel(){streams.delete(runId);signal?.removeEventListener('abort',close);}});
      return new Response(body,{headers:{'content-type':'text/event-stream'}});
    },
    update(runId:string) {streams.get(runId)?.('run.updated');},
  };
}

// Hang detection for asynchronous fixture conditions (no numeric progress when done is passed, else total wait), not a product latency budget.
export const TEST_HANG_TIMEOUT_MS=60_000;
export function waitForCondition(predicate:()=>boolean|Promise<boolean>):Promise<void>;
export function waitForCondition<T>(read:()=>T|Promise<T>,done:BooleanConstructor):Promise<NonNullable<T>>;
export function waitForCondition<T>(read:()=>T|Promise<T>,done:(value:T)=>boolean):Promise<T>;
export async function waitForCondition<T>(read:()=>T|Promise<T>,done?:(value:T)=>boolean):Promise<void|T> {
  let deadline=performance.now()+TEST_HANG_TIMEOUT_MS,last:number|undefined;
  while(true){
    const value=await read();
    if(done?done(value):value)return done?value:undefined;
    if(done&&done!==Boolean&&typeof value==='number'){
      if(last!==undefined&&!Object.is(value,last))deadline=performance.now()+TEST_HANG_TIMEOUT_MS;
      last=value;
    }
    if(performance.now()>=deadline)throw new Error('TEST_CONDITION_HANG_TIMEOUT');
    await delay(5);
  }
}
