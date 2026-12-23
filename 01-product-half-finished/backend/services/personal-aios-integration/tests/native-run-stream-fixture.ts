import type {NativeRun} from '../src/hermes-client.ts';
export {TEST_HANG_TIMEOUT_MS, waitForCondition} from './support/harness.ts';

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
