import {readFileSync} from 'node:fs';
import {watchdogAlerts,type WatchdogSnapshot} from './watchdog.ts';

const endpoint=new URL(process.argv[2]!);
if(endpoint.protocol!=='http:'||!['127.0.0.1','[::1]'].includes(endpoint.hostname)||endpoint.pathname!=='/')throw Error('WATCHDOG_LOOPBACK_REQUIRED');
const token=readFileSync(3,'utf8').trim();
let busy=false,unavailableSince:number|undefined,owners=new Set<string>();
async function sample():Promise<void> {
  if(busy)return;busy=true;
  try{
    const response=await fetch(new URL('/internal/watchdog/snapshot',endpoint),{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(20_000)});
    if(!response.ok)throw Error('WATCHDOG_SNAPSHOT_UNAVAILABLE');
    const snapshot=await response.json() as WatchdogSnapshot,now=Date.now(),previousUnavailable=unavailableSince;
    unavailableSince=undefined;
    const current=new Set<string>();
    for(const run of snapshot.admission?.runs??[])current.add(run.principal_id);
    for(const usage of snapshot.usage??[])current.add(usage.owner);
    for(const job of snapshot.phone?.jobs??[])current.add(job.principal_id);
    owners=new Set([...owners,...snapshot.known_owners,...current]);
    const alerts=watchdogAlerts(snapshot,now,owners);
    if(!snapshot.admission&&!snapshot.usage&&!snapshot.phone&&!owners.size){
      unavailableSince=previousUnavailable??now;
      if(previousUnavailable===undefined)console.error('WATCHDOG_SOURCE_UNAVAILABLE: 状态暂时读不到，无法判断。');
    }
    let sent:Response;
    try{sent=await fetch(new URL('/internal/watchdog/notify',endpoint),{method:'POST',
      headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({owners:[...owners],
        alerts:alerts.map(({principal_id,id,kind,at_ms,scope})=>[principal_id,id,kind,at_ms,scope])}),
      signal:AbortSignal.timeout(20_000)});}catch{console.error('WATCHDOG_NOTICE_UNAVAILABLE');return;}
    if(!sent.ok)console.error('WATCHDOG_NOTICE_UNAVAILABLE');
  }catch{
    if(unavailableSince===undefined){unavailableSince=Date.now();console.error('WATCHDOG_SOURCE_UNAVAILABLE: 状态暂时读不到，无法判断。');}
  }finally{busy=false;}
}
void sample();
setInterval(()=>void sample(),60_000);
