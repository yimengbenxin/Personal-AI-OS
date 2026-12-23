import assert from 'node:assert/strict';
import test from 'node:test';
import {TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EVENT_SCHEMA,digest} from '../src/contracts.ts';
import type {RawEvent,TrustedContext} from '../src/contracts.ts';
import {PosixStorage} from '../src/storage.ts';
import {StreamArchive} from '../src/stream-archive.ts';
import type {TrackChunk} from '../src/stream-archive.ts';
import {webdav} from './stream-materialized-fixture.ts';
const at='2026-10-01T00:00:00.000Z';
const trusted:TrustedContext={principal_id:'owner',device_id:'glasses',device_type:'glasses',consent_ref:'consent',channel:'livekit',submission:'observation'};
const budget={max_chunk_bytes:4096,max_total_bytes:65536,max_chunks:64,max_revisions:64,max_seq:100};
const raw=():RawEvent=>({schema_version:EVENT_SCHEMA,event_id:'resume',device_id:'glasses',device_type:'glasses',captured_at:at,
  source:{channel:'livekit'},media_type:'audio',mime:'audio/pcm',representation:'received_decoded_sample',payload:Buffer.alloc(200)});
const chunk=(seq:number):TrackChunk=>({track_id:'mic',stream_epoch:'epoch',seq,modality:'audio',format:'pcm_s16le:1000:1',
  source_range:{kind:'interval',timebase_id:'samples',stream_epoch:'epoch',start_ms:seq*100,end_ms:(seq+1)*100}});
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>resolve=done);return {promise,resolve};}
async function scenario(mode:string){
  const cleanups:(()=>unknown|Promise<unknown>)[]=[];
  const t={after:(fn:()=>unknown|Promise<unknown>)=>cleanups.push(fn)} as unknown as test.TestContext;
  const root=process.env.PAIOS_APPEND_FENCE_ROOT!;
  cleanups.push(()=>fs.rm(root,{recursive:true,force:true}));
  try{
    if(mode==='inversion'){
      const storage=new PosixStorage(root),archive=new StreamArchive(storage,budget);cleanups.push(()=>storage.close());
      const first=await archive.append(raw(),trusted,at,chunk(0)),entered=deferred(),resume=deferred();
      const read=storage.read.bind(storage);let once=true;
      storage.read=async(n,k)=>{if(once&&n==='stream-revisions'&&k===first.event.archive_revision){once=false;entered.resolve();await resume.promise;}return read(n,k);};
      const reading=storage.withSessionRead(first.event.raw_ref,()=>archive.readRecord(first.event.raw_ref,'owner',first.event.archive_revision,{proof_only:true}));
      await entered.promise;
      const appending=archive.append(raw(),trusted,at,chunk(1));
      await storage.withOriginalWrite(async()=>{resume.resolve();});
      const [record,result]=await Promise.all([reading,appending]);
      assert.equal(record.manifest.revision,1);assert.equal((await archive.head(result.event.raw_ref))!.revision,2);return;
    }
    const remote=await webdav(t,root),storage=new PosixStorage(join(root,'hot'),{cold:remote.config,layout:'files'}),archive=new StreamArchive(storage,budget);
    const first=await archive.append(raw(),trusted,at,chunk(0));
    if(mode.startsWith('legacy')){
      const modern=(await archive.head(first.event.raw_ref))!;
      const legacy={schema:'paios.stream.v1',raw_ref:modern.raw_ref,revision:1,parent:null,event:modern.event,chunks:modern.chunks,extents:modern.extents};
      await storage.replace('stream-revisions',digest([first.event.raw_ref,1]),Buffer.from(JSON.stringify(legacy)));
    }
    const records=await Promise.all((await storage.list('stream-revisions')).map(async key=>({namespace:'stream-revisions',key,bytes:await storage.read('stream-revisions',key)})));
    await storage.moveCold(records);await storage.removeOriginals(records,{erase:false});await storage.close();
    const entered=deferred(),resume=deferred();let once=true;
    const proxy=createServer(async(req,res)=>{
      if(once&&req.method==='GET'){once=false;entered.resolve();await resume.promise;}
      // Any later remote read (including a cold duplicate) must also leave capture free.
      await reopened.withOriginalWrite(async()=>{});
      const response=await fetch(`${remote.config.url}${req.url}`,{headers:{authorization:req.headers.authorization!,...(req.headers.range?{range:req.headers.range}:{})}});
      res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>(done=>proxy.listen(0,'127.0.0.1',done));
    cleanups.push(async()=>{resume.resolve();proxy.closeAllConnections();await new Promise<void>(done=>proxy.close(()=>done()));});
    const config={...remote.config,url:`http://127.0.0.1:${(proxy.address() as import('node:net').AddressInfo).port}`};
    const reopened=new PosixStorage(join(root,'hot'),{cold:config,layout:'files'}),resumed=new StreamArchive(reopened,budget);cleanups.push(()=>reopened.close());
    const input={event:raw(),trusted,received_at:at,chunk:chunk(1)};
    const appending=mode.toLowerCase().includes('batch')?resumed.appendBatch([input],{max_chunks:4,max_bytes:4096}):resumed.append(input.event,trusted,at,input.chunk);
    await entered.promise;
    await reopened.withOriginalWrite(async()=>{resume.resolve();});
    await appending;
    assert.equal((await resumed.head(first.event.raw_ref))!.revision,2);
    assert.equal((await reopened.list('session-ends')).length,0,'resumption must not invent an end marker');
    assert.ok(remote.state.reads>0,'resumed journal traversed real WebDAV');
    const duplicate=await resumed.append(raw(),trusted,at,chunk(0));assert.equal(duplicate.chunk.seq,0);
  }finally{for(const cleanup of cleanups.reverse())await cleanup();}
}
const mode=process.env.PAIOS_APPEND_FENCE_SCENARIO;
if(mode)await scenario(mode);
else for(const scenarioName of ['single','batch','legacy','legacyBatch','inversion'])test(`append fence: ${scenarioName}`,async()=>{
  const root=await fs.mkdtemp(join(tmpdir(),'paios-append-fence-'));
  try{await new Promise<void>((resolve,reject)=>{
    const child=spawn(process.execPath,[new URL(import.meta.url).pathname],{env:{...process.env,PAIOS_APPEND_FENCE_SCENARIO:scenarioName,PAIOS_APPEND_FENCE_ROOT:root},stdio:['ignore','pipe','pipe']});
    let output='';child.stdout.on('data',b=>output+=String(b));child.stderr.on('data',b=>output+=String(b));
    const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error(`${scenarioName} child hung: ${output}`));},TEST_HANG_TIMEOUT_MS);
    child.on('error',error=>{clearTimeout(timer);reject(error);});
    child.on('exit',code=>{clearTimeout(timer);if(code===0)resolve();else reject(new Error(`${scenarioName} exit ${code}: ${output}`));});
  });}finally{await fs.rm(root,{recursive:true,force:true});}
});
