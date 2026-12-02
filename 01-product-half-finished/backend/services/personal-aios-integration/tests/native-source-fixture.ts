// Test seam only. Existing fake native business state supplies raw source responses.
import {HermesClient,deriveNativeProfileKey,NATIVE_RUN_SHAPE_SHA256,type NativeRun,type Reminder} from '../src/hermes-client.ts';
import {RunAdmission as SourceAdmission,type AdmissionPolicy} from '../src/admission.ts';
import {PersonalAIOSRuntime as SourceRuntime} from '../src/runtime.ts';
import type {NativeProfile} from '../src/owner-authority.ts';
import type {StoragePort} from '../src/storage.ts';
import type {OutputAuthority,OutputContext} from '../src/output.ts';
import {setTimeout as delay} from 'node:timers/promises';
export * from '../src/hermes-client.ts';
export * from '../src/admission.ts';
export * from '../src/runtime.ts';

export async function receiptSeal(out:OutputAuthority,ctx:OutputContext,run:Parameters<OutputAuthority['seal']>[1]) {
  const finished=Promise.withResolvers<void>();let updates=0;
  out.setTimeline(context=>{if(context.run_id===ctx.run_id&&++updates===2)finished.resolve();});
  await out.seal(ctx,run);await finished.promise;return (await out.readFinalized(ctx)).result;
}

/** WP0 uses the same numbered traffic for both routing arms; only requests start timed fake work. */
export function wp0Traffic() {
  const requests=['整理示例文档','比较示例商品','核对示例日程','检查示例资料'];
  return Array.from({length:20},(_,index)=>{
    const job_id=`wp0-job-${index+1}`;
    return [
      {kind:'request',job_id,text:`请${requests[index%requests.length]} ${index+1}，并报告结果。`},
      ...Array.from({length:4},()=>({kind:'chatter',text:'闲聊'})),
      {kind:'progress',job_id,seq:1}, {kind:'amendment',job_id,text:'补充条件一'},
      ...Array.from({length:4},()=>({kind:'chatter',text:'闲聊'})),
      {kind:'amendment',job_id,text:'补充条件二'}, {kind:'progress',job_id,seq:2},
      index%5===4?{kind:'stop',job_id}:{kind:'chatter',text:'闲聊'}, {kind:'result',job_id,seq:3},
    ];
  }).flat();
}
export async function wp0FakeTool(signal:AbortSignal):Promise<void>{await delay(100,undefined,{signal});}
export interface NativeClient {
  create(body:Parameters<HermesClient['create']>[0],key:string,signal?:AbortSignal):Promise<NativeRun>;
  status(runId:string):Promise<NativeRun>;
  cancel(runId:string):Promise<NativeRun>;
  reminders?(principal:string,signal?:AbortSignal):Promise<Reminder[]>;
  sessions?:HermesClient['sessions'];
  messages?:HermesClient['messages'];
}
const clients=new WeakMap<object,{client:HermesClient;profile_home:string}>();
const submissions=new WeakMap<HermesClient,Map<string,{input:string;session_id:string}>>();
export function nativeSubmission(native:NativeClient|HermesClient,run:string){
  return submissions.get(sourceClient(native))!.get(run)!;
}
export function sourceClient(native:NativeClient | HermesClient,profile_home?:string):HermesClient {
  if(native instanceof HermesClient){
    if(profile_home!==undefined&&native.routeTarget().profile_home!==profile_home)throw new Error('FIXTURE_NATIVE_PROFILE_HOME_MISMATCH');
    return native;
  }
  const configuredHome=profile_home??'/fixture',found=clients.get(native);
  if(found){if(profile_home!==undefined&&found.profile_home!==profile_home)throw new Error('FIXTURE_NATIVE_PROFILE_HOME_MISMATCH');return found.client;}
  const submitted=new Map<string,{input:string;session_id:string}>(),profiles=new Map<string,NativeProfile>();
  const token=['fixture','token','abcdefghijklmnop'].join('-');
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input)),prefix=url.pathname.match(/^\/p\/([^/]+)/u);
    const profile=(prefix?.[1]??'default') as NativeProfile,path=prefix?url.pathname.slice(prefix[0].length):url.pathname;
    const profileHome=profile==='default'?configuredHome:`${configuredHome.replace(/\/$/u,'')}/profiles/${profile}`;
    if((init?.headers as Record<string,string>).Authorization!==`Bearer ${deriveNativeProfileKey(token,profile)}`)return Response.json({}, {status:401});
    const body=path==='/v1/runs'?JSON.parse(String(init?.body)):undefined;
    const knownRun=path.startsWith('/v1/runs/')?decodeURIComponent(path.split('/')[3]!):undefined;
    if(knownRun&&(profiles.get(knownRun)??'default')!==profile)return Response.json({}, {status:404});
    if(path==='/health/detailed')return Response.json({platform:'hermes-agent',readiness:{checks:{session_store:{status:'ok'},model:{status:'ok'}}}});
    if(path==='/personal-aios/reminders')return Response.json({reminders:native.reminders?await native.reminders(url.searchParams.get('principal_id')!,init?.signal??undefined):[]});
    if(path==='/v1/paios/front-turn')return Response.json({session_id:'fixture-front-session',processed_event_id:JSON.parse(String(init?.body)).processed_event_id,replayed:false});
    if(path==='/api/sessions')return Response.json({data:native.sessions?await native.sessions(Number(url.searchParams.get('limit')),init?.signal??undefined):[]});
    if(path.startsWith('/api/sessions/')&&path.endsWith('/messages'))return Response.json({data:native.messages?
      await native.messages(decodeURIComponent(path.split('/')[3]!),Number(url.searchParams.get('limit')),init?.signal??undefined):[]});
    // Test-only event producer observes existing mutable fakes; production owns this stream natively.
    if(path.startsWith('/v1/runs/')&&path.endsWith('/events')){
      const runId=decodeURIComponent(path.split('/')[3]!);let timer:ReturnType<typeof setTimeout>|undefined,closed=false,cancelled=false;
      let observation=Promise.resolve();
      let seq=Number(url.searchParams.get('last_seq')??-1),previous='';
      const body=new ReadableStream<Uint8Array>({start(controller){
        const close=()=>{if(closed)return;closed=true;clearTimeout(timer);void observation.then(()=>{if(!cancelled)controller.close();});};
        init?.signal?.addEventListener('abort',close,{once:true});
        const observe=async()=>{
          try {
            const run=await native.status(runId);if(closed)return;
            const current=JSON.stringify(run);
            if(current!==previous){
              const event={event:previous?'run.updated':'run.snapshot',run_id:runId,timestamp:Date.now()/1000,seq:++seq,
                run:{schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:profileHome,...run},activity_events:[]};
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));previous=current;
            }
            if(['completed','failed','cancelled','canceled','interrupted','expired'].includes(run.status)){close();return;}
            timer=setTimeout(()=>{observation=observe();},5);
          }catch(error){if(!closed){closed=true;controller.error(error);}}
        };observation=observe();
      },cancel(){cancelled=true;closed=true;clearTimeout(timer);return observation;}});
      return new Response(body,{headers:{'content-type':'text/event-stream'}});
    }
    const run=path==='/v1/runs' ? await native.create(body,String((init?.headers as Record<string,string>)['Idempotency-Key']),init?.signal ?? undefined) :
      path.endsWith('/stop') ? await native.cancel(decodeURIComponent(path.split('/').at(-2)!)) : await native.status(decodeURIComponent(path.split('/').at(-1)!));
    if(body){submitted.set(run.run_id,{input:body.input,session_id:body.session_id});profiles.set(run.run_id,profile);}
    // Published source fields are explicit fixtures, not receipts fabricated from model prose.
    return new Response(JSON.stringify({schema:'hermes.run.v2',shape_sha256:NATIVE_RUN_SHAPE_SHA256,profile_home:profileHome,...run}),
      {status:path==='/v1/runs'?202:200,headers:{'content-type':'application/json'}});
  };
  const client=new HermesClient('http://127.0.0.1:1',token,1000000,1048576,configuredHome,fetcher);
  submissions.set(client,submitted);
  clients.set(native,{client,profile_home:configuredHome});return client;
}
// Constructor seams preserve the original owners, state, delays and fake business counters.
export class RunAdmission extends SourceAdmission {
  constructor(storage:StoragePort,native:NativeClient | HermesClient,policy:AdmissionPolicy){super(storage,sourceClient(native),policy);}
}
export class PersonalAIOSRuntime extends SourceRuntime {
  constructor(options:Omit<ConstructorParameters<typeof SourceRuntime>[0],'native'> & {native:NativeClient | HermesClient}){super({...options,native:sourceClient(options.native)});}
}
