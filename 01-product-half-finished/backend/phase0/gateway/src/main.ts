import {withShutdownDrain,joinShutdown,shutdownSignal,DEFAULT_SHUTDOWN_DRAIN_MS} from '../../../services/personal-aios-integration/src/main-entry.ts';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { RealtimePublicControlController } from './realtime-public-control-controller.ts';

export interface GatewayStartupDependencies {
  readonly hermes: {readonly isReady: () => boolean};
  readonly listenerBinding: {readonly host: string; readonly port: number};
  readonly publicRtcControl: RealtimePublicControlController;
}

export interface DemoRoamingGatewayHandle {
  readonly mode: 'hermes-product';
  readonly host: string;
  readonly port: number;
  readonly server: Server;
  close(): Promise<void>;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(encoded),
    'Cache-Control': 'no-store',
  });
  response.end(encoded);
}

async function closeListeningServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await withShutdownDrain(async()=>{
    const abort=()=>server.closeAllConnections(),signal=shutdownSignal()!;
    signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
    try{await joinShutdown(()=>new Promise<void>((resolve,reject)=>{server.close(error=>error===undefined?resolve():reject(error));}));}
    finally{signal.removeEventListener('abort',abort);}
  });
}

/** The loopback listener behind the public edge: the public control routes plus a local health probe. */
export async function startDemoRoamingGateway(dependencies: GatewayStartupDependencies): Promise<DemoRoamingGatewayHandle> {
  const binding = dependencies.listenerBinding, control = dependencies.publicRtcControl;
  if (!dependencies.hermes.isReady()) throw new Error('HERMES_EXECUTION_NOT_READY');
  const listenerHost = `127.0.0.1:${binding.port}`;
  const server = createServer(async (request, response) => {
    try {
      const rawTarget = request.url ?? '/';
      if (control.matches(request.method, rawTarget)) {
        await control.handle(request, response);
        return;
      }
      const url = new URL(rawTarget, `http://${listenerHost}`);
      if (request.method === 'GET' && request.headers.host === listenerHost && url.pathname === '/healthz' && url.search === '' && url.hash === '') {
        sendJson(response, 200, { status: 'ok', mode: 'v2-only' });
      } else {
        sendJson(response, 404, { error: 'ROUTE_NOT_FOUND' });
      }
    } catch {
      if (!response.headersSent) sendJson(response, 500, { error: 'INTERNAL_ERROR' });
      else if (!response.writableEnded) response.end();
    }
  });
  server.requestTimeout=DEFAULT_SHUTDOWN_DRAIN_MS;
  let closeFlight: Promise<void> | undefined;
  const close = (): Promise<void> => closeFlight ??= withShutdownDrain(async () => {
    const settled=await Promise.allSettled([joinShutdown(()=>control.close()),closeListeningServer(server)]);
    const errors=settled.flatMap(result=>result.status==='rejected'?[result.reason]:[]);
    if(errors.length)throw new AggregateError(errors,'GATEWAY_SHUTDOWN_FAILED');
  });
  try {
    await new Promise<void>((resolve, reject) => {server.once('error', reject);server.listen(binding.port, binding.host, resolve);});
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
  return Object.freeze({mode: 'hermes-product', host: binding.host, port: binding.port, server, close});
}
