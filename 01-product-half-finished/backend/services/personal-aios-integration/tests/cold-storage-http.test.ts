import {scope} from './support/harness.ts';
import {waitForCondition as until} from './native-run-stream-fixture.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,writeFile,readFile,mkdir,rm,utimes} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';
import {ColdStorage} from '../src/cold-storage.ts';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {sha256} from '../src/contracts.ts';

async function fixture(t:any,deadline=60000){
  const root=await mkdtemp(join(tmpdir(),'l5-http-')),objects=new Map<string,Buffer>(),requests:string[]=[];
  const state={corrupt:false,stall:false,ignoreRange:false,backupFolder:false,mkcolStatus:0,getStatus:0,putStatus:0,
    targets:[] as {method:string;path:string;destination:string|string[]|undefined;overwrite:string|string[]|undefined}[],
    getGate:undefined as Promise<void>|undefined,onGet:undefined as (()=>void)|undefined};
  const server=createServer(async(req,res)=>{
    requests.push(`${req.method} ${req.headers.range??'full'}`);
    state.targets.push({method:req.method!,path:req.url!,destination:req.headers.destination,overwrite:req.headers.overwrite});
    assert.equal(req.headers.authorization,`Basic ${Buffer.from('scoped:secret').toString('base64')}`);
    if(state.stall)return;
    if(req.method==='GET'){state.onGet?.();await state.getGate;if(state.getStatus){res.writeHead(state.getStatus).end();return;}}
    if(req.method==='MKCOL'){const status=state.mkcolStatus||(state.backupFolder?405:201);if(status===201)state.backupFolder=true;res.writeHead(status).end();return;}
    if(req.method==='PUT'&&req.url?.startsWith('/backups/')&&!state.backupFolder){res.writeHead(409).end();return;}
    if(req.method==='PUT'){const parts:Buffer[]=[];for await(const p of req)parts.push(p);if(state.putStatus){res.writeHead(state.putStatus).end();return;}objects.set(req.url!,Buffer.concat(parts));res.writeHead(201).end();return;}
    if(req.method==='DELETE'){objects.delete(req.url!);res.writeHead(204).end();return;}
    let bytes=objects.get(req.url!);if(!bytes){res.writeHead(404).end();return;}
    if(state.corrupt){bytes=Buffer.from(bytes);bytes[bytes.length-1]=bytes[bytes.length-1]!^1;}
    const range=/bytes=(\d+)-(\d+)/u.exec(req.headers.range??'');
    if(range&&!state.ignoreRange){const start=Number(range[1]),end=Number(range[2]);res.writeHead(206,{'Content-Range':`bytes ${start}-${end}/${bytes.length}`}).end(bytes.subarray(start,end+1));}
    else res.writeHead(200).end(bytes);
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  await writeFile(join(root,'password'),'secret\n');
  const config={url:`http://127.0.0.1:${(server.address() as any).port}`,username:'scoped',password_file:join(root,'password')};
  const cold=new ColdStorage(join(root,'hot'),config,deadline);
  scope(t).defer(()=>rm(root,{recursive:true,force:true}));scope(t).defer(async()=>{await cold.close();server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));});
  return {cold,objects,requests,state,root,config};
}
const record=(text:string)=>({namespace:'raw',key:sha256(Buffer.from(text)),bytes:Buffer.from(text)});

test('successful uploads do not require a follow-up read',async t=>{
  const f=await fixture(t),r=record('successful upload');f.state.getStatus=503;
  await f.cold.move([r]);
  assert.deepEqual(f.requests,['PUT full']);
  assert.equal(await f.cold.contains(r.namespace,r.key),true);
  await f.cold.upload('backups/original.age',r.bytes);
  assert.deepEqual(f.requests,['PUT full','MKCOL full','PUT full']);
});

test('WebDAV PUT failure preserves the hot original until a successful retry',async t=>{
  const f=await fixture(t),storage=new PosixStorage(join(f.root,'capture'),{cold:{...f.config,url:`${f.config.url}/dav`}});
  scope(t).defer(()=>storage.close());
  const bytes=Buffer.from('original during PUT outage'),key=sha256(bytes),r={namespace:'objects',key,bytes};
  await storage.publish(r.namespace,key,bytes);f.state.putStatus=503;
  await assert.rejects(storage.moveCold([r]),/COLD_HTTP_FAILED/);
  assert.deepEqual(await storage.readHot(r.namespace,key),bytes);assert.equal(await storage.cold!.contains(r.namespace,key),false);
  f.state.putStatus=f.state.getStatus=0;f.state.targets.length=0;
  await storage.moveCold([r]);assert.equal(await storage.cold!.contains(r.namespace,key),true);
  assert.deepEqual(await storage.cold!.read(r.namespace,key),bytes);
  const writes=f.state.targets.filter(target=>target.method==='PUT');
  assert.equal(writes.length,1);assert.match(writes[0]!.path,/^\/dav\/[a-f0-9]{64}\.l5pack$/u);
  assert.equal(writes[0]!.destination,undefined);assert.equal(writes[0]!.overwrite,undefined);
  assert.equal(f.state.targets.some(target=>target.method==='MOVE'),false);
});

test('successful PUT publishes its location and actual reads still detect corruption',async t=>{
  const f=await fixture(t),r=record('exact original');
  const receipt=await f.cold.move([r]);assert.deepEqual(f.requests,['PUT full']);
  assert.deepEqual(await f.cold.records(receipt.pack),[r]);
  assert.deepEqual((await f.cold.packs(true)).map(p=>({...p})),[{key:receipt.pack,size:receipt.bytes}]);
  assert.deepEqual(await f.cold.keys(r.namespace),[r.key]);assert.deepEqual(await f.cold.keys('other'),[]);
  assert.deepEqual((await f.cold.locations([r],receipt.pack)).map(p=>({...p})),[{namespace:r.namespace,key:r.key,pack:receipt.pack,size:r.bytes.length,hash:r.key}]);
  assert.deepEqual(await f.cold.locations(undefined,receipt.pack),await f.cold.locations([r]));
  f.state.corrupt=true;await assert.rejects(f.cold.records(receipt.pack),/COLD_COPY_INTEGRITY/u);
  const corrupted={namespace:'objects',key:sha256('archived original'),bytes:Buffer.from('corrupt hot bytes')},before=f.requests.length;
  await assert.rejects(f.cold.move([corrupted]),/COLD_ORIGINAL_INTEGRITY/);assert.equal(f.requests.length,before);
  assert.equal(await f.cold.contains(corrupted.namespace,corrupted.key),false);
});

test('a pack opens with one Range read that its objects share, and ignored Range rejects',async t=>{
  const f=await fixture(t),a=record('photo'),b=record('file');await f.cold.move([a,b]);f.requests.length=0;
  const reads=await Promise.all([f.cold.read(a.namespace,a.key),f.cold.read(b.namespace,b.key),f.cold.read(a.namespace,a.key)]);
  assert.deepEqual([...reads,await f.cold.read(b.namespace,b.key)],[a.bytes,b.bytes,a.bytes,b.bytes]);assert.deepEqual(f.requests,[`GET bytes=0-${f.objects.values().next().value!.length-1}`]);
  const c=record('unopened');await f.cold.move([c]);f.state.ignoreRange=true;await assert.rejects(f.cold.read(c.namespace,c.key),/COLD_RANGE_INVALID/u);
});

test('legacy L5P1 without block hashes validates every item in selected block',async t=>{
  const f=await fixture(t),a=record('legacy a'),b=record('legacy b'),receipt=await f.cold.move([a,b]);
  const encoded=gzipSync(Buffer.concat([a.bytes,b.bytes]));
  for(const invalid of [{namespace:b.namespace,key:b.key,hash:'0'.repeat(64)},
    {namespace:'objects',key:'0'.repeat(64),hash:b.key}]){
  const header=gzipSync(JSON.stringify({schema:'paios.cold.v1',blocks:[{codec:'gzip',offset:0,size:encoded.length,decoded:a.bytes.length+b.bytes.length}],
    items:[{namespace:a.namespace,key:a.key,hash:a.key,size:a.bytes.length,offset:0,block:0},
      {...invalid,size:b.bytes.length,offset:a.bytes.length,block:0}]}));
  const prefix=Buffer.alloc(8);prefix.write('L5P1');prefix.writeUInt32BE(header.length,4);
  // A historical location points at this key; Range validates items even when encoded-block hashes are absent.
  // Padded to the indexed size so header bounds model the old pack faithfully.
  const bytes=Buffer.concat([prefix,header,encoded]);f.objects.set(`/${receipt.pack}.l5pack`,Buffer.concat([bytes,Buffer.alloc(receipt.bytes-bytes.length)]));
  await assert.rejects(f.cold.read(a.namespace,a.key),/COLD_OBJECT_INTEGRITY/u);
  }
});

test('HTTP deadline fails without publishing cold locations; legacy uses same bounded transport',async t=>{
  const f=await fixture(t,40),r=record('timeout');f.state.stall=true;
  await assert.rejects(f.cold.move([r]));assert.equal(await f.cold.contains(r.namespace,r.key),false);
  f.state.stall=false;f.objects.set('/originals/2026-10-14/capture.jpg',r.bytes);
  const resumed=new ColdStorage(join(f.root,'hot'),f.config,60000);
  try{assert.deepEqual(await resumed.download('originals/2026-10-14/capture.jpg'),r.bytes);
    await resumed.delete('originals/2026-10-14/capture.jpg');assert.equal(f.objects.size,0);}
  finally{await resumed.close();}
});

test('explicit records reads freshly verify remote full hash and decoded objects',async t=>{
  const f=await fixture(t),r=record('snapshot closure'),receipt=await f.cold.move([r]);
  const data=f.objects.get(`/${receipt.pack}.l5pack`)!;f.requests.length=0;
  assert.deepEqual(await f.cold.records(receipt.pack),[r]);assert.deepEqual(f.requests,['GET full']);
  const corrupt=Buffer.from(data);corrupt[corrupt.length-1]=corrupt[corrupt.length-1]!^1;
  f.objects.set(`/${receipt.pack}.l5pack`,corrupt);
  await assert.rejects(f.cold.records(receipt.pack),/COLD_COPY_INTEGRITY/u);
  assert.deepEqual(f.requests,['GET full','GET full']);
});

test('accepted 64 MiB PCM packs losslessly and reads back',async t=>{
  const f=await fixture(t),bytes=Buffer.alloc(64*1024*1024,0x5a),r={namespace:'objects',key:sha256(bytes),bytes,format:'pcm_s16le:16000:1'};
  const receipt=await f.cold.move([r]);assert.ok(receipt.bytes<bytes.length);
  const restored=await f.cold.read(r.namespace,r.key);assert.equal(restored.length,bytes.length);assert.equal(sha256(restored),r.key);
  await assert.rejects(f.cold.move([r,record('x')]),/COLD_SEGMENT_LIMIT/u);
});

test('corrupt original block leaves owner metadata independently Range readable',async t=>{
  const f=await fixture(t),metadata={...record('{"owner":"verified-owner"}'),namespace:'manifests'},original={...record('JPEG or H264 original'),namespace:'objects'};
  await f.cold.move([metadata,original]);f.state.corrupt=true;
  assert.deepEqual(await f.cold.read(metadata.namespace,metadata.key),metadata.bytes);
  await assert.rejects(f.cold.read(original.namespace,original.key),/COLD_BLOCK_INTEGRITY/u);
  assert.deepEqual(await f.cold.read(metadata.namespace,metadata.key),metadata.bytes);
});

test('backup folder creation rejects forbidden MKCOL before uploading; URL query and fragment reject',async t=>{
  const f=await fixture(t);f.state.mkcolStatus=403;
  await assert.rejects(f.cold.upload('backups/day.age',Buffer.from('encrypted')),/COLD_HTTP_FAILED/u);
  assert.deepEqual(f.requests,['MKCOL full']);
  const config={url:'https://example.test/dav?wrong=path',username:'scoped',password_file:'/unused'};
  assert.throws(()=>new ColdStorage('/unused',config),/COLD_URL_INVALID/u);
  assert.throws(()=>new ColdStorage('/unused',{...config,url:'https://example.test/dav#wrong'}),/COLD_URL_INVALID/u);
});


test('tiering removes the hot copy only after the remote copy matches',async t=>{
  const f=await fixture(t),storage=new PosixStorage(join(f.root,'capture'),{cold:f.config,layout:'files'}),archive=new RawArchive(storage,65536);
  scope(t).defer(async()=>{await archive.close();await storage.close();});
  await storage.prepareCapture();const r={...record('tiered original'),namespace:'objects'};
  await storage.publish(r.namespace,r.key,r.bytes);await storage.moveCold([r]);
  const old=new Date(Date.now()-3*86400000);await utimes(join(storage.root,'objects',r.key),old,old);
  const [path,copy]=[...f.objects.entries()][0]!;
  for(const mismatch of ['content','size']){
    f.state.corrupt=mismatch==='content';
    if(mismatch==='size')f.objects.set(path,copy.subarray(0,copy.length-1));
    f.requests.length=0;await assert.rejects(archive.moveCold(),/L5_COLD_VERIFICATION_FAILED/);
    assert.deepEqual(await storage.readHot(r.namespace,r.key),r.bytes);
    assert.deepEqual(f.requests,['GET full']);
  }
  f.state.corrupt=false;f.objects.set(path,copy);f.requests.length=0;
  await until(async()=>{await archive.moveCold();return !(await storage.listHot(r.namespace)).includes(r.key);});
  await assert.rejects(storage.readHot(r.namespace,r.key),{code:'ENOENT'});
  assert.deepEqual(f.requests,['GET full']);
  assert.deepEqual(await storage.cold!.read(r.namespace,r.key),r.bytes);
});

for(const uploaded of [false,true])test(`tiering moves an overdue ${uploaded?'copied':'new'} record while foreground cold reads fill the queue`,async t=>{
  const f=await fixture(t),storage=new PosixStorage(join(f.root,'capture'),{cold:f.config,layout:'files'}),archive=new RawArchive(storage,65536);
  scope(t).defer(async()=>{await archive.close();await storage.close();});
  archive.setSessionFolding(false);await storage.prepareCapture();const cold=storage.cold!,packs:string[]=[];
  for(let n=0;n<8;n++)packs.push((await cold.move([record(`foreground ${n}`)])).pack);
  const r={...record('overdue original'),namespace:'objects'};
  await storage.publish(r.namespace,r.key,r.bytes);if(uploaded)await storage.moveCold([r]);
  const old=new Date(Date.now()-3*86400000);await utimes(join(storage.root,r.namespace,r.key),old,old);
  let release!:()=>void,entered!:()=>void;
  f.state.getGate=new Promise<void>(done=>{release=done;});
  const started=new Promise<void>(done=>{entered=done;});f.state.onGet=entered;
  const reads=packs.map(pack=>cold.records(pack));await started;
  const timer=setTimeout(release,400);
  try{await archive.moveCold(1,Date.now(),{budget_ms:5000});}
  finally{clearTimeout(timer);release();await Promise.all(reads);f.state.getGate=undefined;}
  await assert.rejects(storage.readHot(r.namespace,r.key),{code:'ENOENT'});
  assert.deepEqual(await storage.read(r.namespace,r.key),r.bytes);
});

test('an expired waiting verification does not block the next tier tick',async t=>{
  const f=await fixture(t),packs:string[]=[];
  for(let n=0;n<8;n++)packs.push((await f.cold.move([record(`reader ${n}`)])).pack);
  const r=record('waiting verification');await f.cold.move([r]);
  let release!:()=>void,entered!:()=>void;
  f.state.getGate=new Promise<void>(done=>{release=done;});
  const started=new Promise<void>(done=>{entered=done;});f.state.onGet=entered;
  const reads=packs.map(pack=>f.cold.records(pack));await started;
  const deadline=performance.now()+100,expired=Object.assign(()=>{
    if(performance.now()>=deadline)throw new Error('tier deadline');
  },{deadline});
  try{
    await assert.rejects(f.cold.verifiedRecords([r],expired),/tier deadline/);
    const next=f.cold.verifiedRecords([r],Object.assign(()=>{},{deadline:performance.now()+60000}));
    await new Promise<void>(done=>setImmediate(done));release();
    assert.equal((await next).length,1);await Promise.all(reads);
  }finally{release();f.state.getGate=undefined;}
});

test('full-copy length mismatch is an integrity failure for both short and long remote packs',async t=>{
  const f=await fixture(t),r=record('length-proof original'),receipt=await f.cold.move([r]),ref=`/${receipt.pack}.l5pack`,saved=f.objects.get(ref)!;
  for(const remote of [saved.subarray(0,saved.length-1),Buffer.concat([saved,Buffer.from('x')])]){
    f.objects.set(ref,remote);await assert.rejects(f.cold.records(receipt.pack),/COLD_COPY_INTEGRITY/);
  }
  assert.deepEqual(r.bytes,Buffer.from('length-proof original'));
});


test('codec failure releases its child and does not publish a location',async t=>{
  const f=await fixture(t),bin=join(f.root,'bin'),pidFile=join(f.root,'codec-pids');await mkdir(bin);
  const savedPath=process.env.PATH,savedPid=process.env.PAIOS_TEST_CODEC_PIDS;
  await writeFile(join(bin,'ffmpeg'),`#!${process.execPath}
import fs from 'node:fs';
fs.appendFileSync(process.env.PAIOS_TEST_CODEC_PIDS,process.pid+'\\n');
process.stdin.resume();process.stdin.on('end',()=>{process.stderr.write('controlled failure');process.exitCode=1;});
`,{mode:0o700});
  process.env.PATH=bin+':'+savedPath;process.env.PAIOS_TEST_CODEC_PIDS=pidFile;
  scope(t).defer(()=>{process.env.PATH=savedPath;if(savedPid===undefined)delete process.env.PAIOS_TEST_CODEC_PIDS;else process.env.PAIOS_TEST_CODEC_PIDS=savedPid;});
  const bytes=Buffer.alloc(320),r={namespace:'objects',key:sha256(bytes),bytes,format:'pcm_s16le:16000:1'};
  await assert.rejects(f.cold.move([r]),/COLD_FLAC_FAILED/);
  const pids=(await readFile(pidFile,'utf8')).trim().split('\n').map(Number);assert.equal(pids.length,1);
  for(const pid of pids)assert.throws(()=>process.kill(pid,0),(error:any)=>error.code==='ESRCH');
  assert.equal(f.cold.snapshot().active,0);assert.equal(f.cold.snapshot().input_bytes,0);
  assert.equal(await f.cold.contains(r.namespace,r.key),false);
  await f.cold.move([record('next accepted original')]);
});

import {DatabaseSync} from 'node:sqlite';
test('pack listings probe locations by pack per row instead of scanning every location (per-minute tier stall)',async t=>{
  const f=await fixture(t),receipts=[];
  for(const text of ['first','second','third'])receipts.push(await f.cold.move([record(text)]));
  f.state.putStatus=503;await assert.rejects(f.cold.move([record('unreferenced')]),/COLD_HTTP_FAILED/u);f.state.putStatus=0;
  const referenced=receipts.map(r=>r.pack).sort(),all=(await f.cold.packs()).map(p=>p.key),unreferenced=all.filter(k=>!referenced.includes(k));
  assert.equal(unreferenced.length,1);
  const seen:string[]=[],prepare=DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare=function(this:DatabaseSync,sql:string){seen.push(sql);return prepare.call(this,sql);} as typeof prepare;
  try{
    assert.deepEqual((await f.cold.packs(true)).map(p=>p.key),referenced);
    assert.deepEqual((await f.cold.packs(true,referenced[0]!,1)).map(p=>p.key),[referenced[1]]);
    assert.deepEqual((await f.cold.packs('unreferenced')).map(p=>p.key),unreferenced);
  }finally{DatabaseSync.prototype.prepare=prepare;}
  const db=new DatabaseSync(join(f.root,'hot','cold.sqlite'),{readOnly:true});scope(t).defer(()=>db.close());
  const listings=seen.filter(sql=>/FROM packs/u.test(sql));assert.equal(listings.length,3);
  for(const sql of listings){
    const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all('',8).map(row=>String(row.detail));
    assert.ok(!plan.some(step=>/^SCAN l(ocations)?\b|LIST SUBQUERY/u.test(step)),`${sql}: ${plan.join(' | ')}`);
    assert.ok(plan.some(step=>/^SEARCH l(ocations)?\b.*\(pack=\?\)|FOR IN-OPERATOR/u.test(step)),`${sql}: ${plan.join(' | ')}`);
  }
});

test('uploadBackup queues behind in-flight foreground cold reads and serializes with concurrent maintenance',async t=>{
  const f=await fixture(t),storage=new PosixStorage(join(f.root,'capture'),{cold:f.config,layout:'files'}),archive=new RawArchive(storage,65536);
  scope(t).defer(async()=>{await archive.close();await storage.close();});
  archive.setSessionFolding(false);await storage.prepareCapture();const cold=storage.cold!;
  const a={...record('overdue pack one'),namespace:'objects'},b={...record('overdue pack two'),namespace:'objects'};
  await storage.publish(a.namespace,a.key,a.bytes);await storage.publish(b.namespace,b.key,b.bytes);
  const packA=(await storage.moveCold([a])).pack,packB=(await storage.moveCold([b])).pack;
  const old=new Date(Date.now()-3*86400000);
  await utimes(join(storage.root,a.namespace,a.key),old,old);await utimes(join(storage.root,b.namespace,b.key),old,old);

  let release!:()=>void,entered!:()=>void;
  f.state.getGate=new Promise<void>(done=>{release=done;});
  const readStarted=new Promise<void>(done=>{entered=done;});f.state.onGet=entered;
  const reads=[cold.records(packA),cold.records(packB)];
  const payload1=Buffer.from('encrypted-backup-during-read');
  let receipt1:{name:string;size:number;sha256:string};
  try{
    await readStarted;
    assert.equal(cold.snapshot().active,1);assert.equal(cold.snapshot().queued,1);
    const upload1=archive.uploadBackup('during-read.age',payload1);
    await until(()=>cold.snapshot().queued===2);
    release();f.state.getGate=undefined;
    [receipt1]=await Promise.all([upload1,...reads]);
  }finally{release();f.state.getGate=undefined;}
  assert.deepEqual(receipt1,{name:'during-read.age',size:payload1.length,sha256:sha256(payload1)});
  assert.deepEqual(await archive.downloadBackup('during-read.age'),payload1);

  f.state.targets.length=0;
  f.state.getGate=new Promise<void>(done=>{release=done;});
  const maintStarted=new Promise<void>(done=>{entered=done;});f.state.onGet=entered;
  const maint=archive.maintenance(1,Date.now(),{budget_ms:5000});
  const payload2=Buffer.from('encrypted-backup-during-maintenance');
  let receipt2:{name:string;size:number;sha256:string};
  try{
    await maintStarted;
    const upload2=archive.uploadBackup('during-maintenance.age',payload2);
    await new Promise<void>(done=>setImmediate(done));
    assert.equal(cold.snapshot().queued,0);
    release();f.state.getGate=undefined;
    [,receipt2]=await Promise.all([maint,upload2]);
  }finally{release();f.state.getGate=undefined;}
  assert.deepEqual(receipt2,{name:'during-maintenance.age',size:payload2.length,sha256:sha256(payload2)});
  const putAt=f.state.targets.findIndex(target=>target.method==='PUT'&&target.path==='/backups/during-maintenance.age');
  const getIndices=f.state.targets.map((target,index)=>target.method==='GET'&&target.path.endsWith('.l5pack')?index:-1).filter(index=>index>=0);
  assert.equal(getIndices.length,2);assert.ok(putAt>Math.max(...getIndices));
  assert.deepEqual(await archive.downloadBackup('during-maintenance.age'),payload2);
  await assert.rejects(storage.readHot(a.namespace,a.key),{code:'ENOENT'});
  await assert.rejects(storage.readHot(b.namespace,b.key),{code:'ENOENT'});
});
