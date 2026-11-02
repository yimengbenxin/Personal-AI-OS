import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ColdStorage} from '../src/cold-storage.ts';
import {randomBytes} from 'node:crypto';
import {sha256} from '../src/contracts.ts';
async function fixture(t:any){
  const root=await mkdtemp(join(tmpdir(),'multipart-')),remote=new Map<string,Buffer>(),puts:string[]=[];
  const state={corrupt:false,delay:0,interruptOverwrite:false};const server=createServer(async(req,res)=>{
    if(req.method==='PUT'){if(state.interruptOverwrite&&remote.has(req.url!)){remote.set(req.url!,Buffer.alloc(0));req.destroy();return;}
      const parts=[];try{for await(const p of req)parts.push(p);}catch{res.destroy();return;}remote.set(req.url!,Buffer.concat(parts));puts.push(req.url!);res.writeHead(201).end();return;}
    if(req.method==='DELETE'){remote.delete(req.url!);res.writeHead(204).end();return;}
    if(state.delay)await new Promise(done=>setTimeout(done,state.delay));
    let data=remote.get(req.url!);if(!data){res.writeHead(404).end();return;}
    if(state.corrupt){data=Buffer.from(data);data[data.length-1]=data[data.length-1]!^1;}
    res.end(data);
  });await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));await writeFile(join(root,'password'),'secret');
  const config={url:`http://127.0.0.1:${(server.address() as any).port}`,username:'test',password_file:join(root,'password')};
  let cold=new ColdStorage(join(root,'hot'),config);t.after(async()=>{await cold.close();server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await rm(root,{recursive:true,force:true});});
  return {get cold(){return cold;},root,config,remote,puts,state,async restart(){await cold.close();cold=new ColdStorage(join(root,'hot'),config);}};
}
const bytes=Buffer.from('abcdefghabcdefghijklmnop'),key=sha256(bytes);
const source=(namespace='objects')=>({namespace,key,size:bytes.length,hash:key,identity:'immutable-v1',bytes,read:async(offset:number,length:number)=>bytes.subarray(offset,offset+length),validate:async()=>{}});
test('multipart resumes each independently verified pack and publishes only whole original',async t=>{
  const f=await fixture(t),s=source();for(let i=0;i<3;i++){
    const result=await f.cold.advanceMultipart(s,8);assert.equal(result.complete,false);assert.equal(result.verified_parts,i+1);
    assert.deepEqual(await f.cold.locations(),[]);assert.equal((await f.cold.packs('unreferenced')).length,0);assert.ok((await f.cold.packs(true)).length>0);await f.restart();
  }
  const result=await f.cold.advanceMultipart(s,8);assert.equal(result.complete,true);assert.equal(f.puts.length,3);
  assert.deepEqual(await f.cold.read('objects',key),bytes);assert.deepEqual(await f.cold.records(result.pack!),[{namespace:'objects',key,bytes}]);
  assert.equal((await f.cold.locations()).length,1);assert.equal((await f.cold.verifiedRecords()).length,1);
  const packs=await f.cold.packs(true);assert.equal(packs.length,3);for(const p of packs)await assert.rejects(f.cold.removePack(p.key),/COLD_PACK_REFERENCED/);
  f.state.corrupt=true;await assert.rejects(f.cold.verifiedRecords(),/INTEGRITY/);f.state.corrupt=false;
  await f.cold.forget([s]);assert.equal((await f.cold.packs(true)).length,0);for(const p of await f.cold.packs('unreferenced'))await f.cold.removePack(p.key);
  assert.equal(f.remote.size,0);
});
test('a lower tick capacity repartitions the unfinished tail without reuploading its prefix',async t=>{
  const f=await fixture(t),s=source();assert.equal((await f.cold.advanceMultipart(s,16)).verified_parts,1);
  const original=f.puts[0];await f.restart();
  assert.equal((await f.cold.advanceMultipart(s,4)).complete,false);
  assert.equal((await f.cold.advanceMultipart(s,4)).complete,false,'the old eight-byte tail must be split');
  const done=await f.cold.advanceMultipart(s,4);assert.equal(done.complete,true);
  assert.equal(f.puts.filter(path=>path===original).length,1);assert.deepEqual(await f.cold.read('objects',key),bytes);
});
test('a pending multipart job retains its codec when rediscovery adds a format hint',async t=>{
  const f=await fixture(t),data=randomBytes(1024*1024),hash=sha256(data),partBytes=256*1024;
  const original={namespace:'objects',key:hash,hash,size:data.length,identity:hash,bytes:data,
    read:async(offset:number,length:number)=>data.subarray(offset,offset+length),validate:async()=>{}};
  const first=await f.cold.advanceMultipart(original,partBytes);assert.equal(first.verified_parts,1);
  const prefix=f.puts[0];await f.restart();
  const rediscovered={...original,format:'pcm_s16le:16000:1'};
  for(let part=2;part<=4;part++)assert.equal((await f.cold.advanceMultipart(rediscovered,partBytes)).verified_parts,part);
  assert.equal((await f.cold.advanceMultipart(rediscovered,partBytes)).complete,true);
  assert.equal(f.puts.filter(path=>path===prefix).length,1,'the verified prefix must not be uploaded again');
  assert.deepEqual(await f.cold.read('objects',hash),data);
});
test('a pending PCM multipart job retains its codec when rediscovery lacks a format hint',async t=>{
  const f=await fixture(t),data=randomBytes(512*1024),hash=sha256(data),partBytes=128*1024;
  const original={namespace:'objects',key:hash,hash,size:data.length,identity:hash,bytes:data,
    read:async(offset:number,length:number)=>data.subarray(offset,offset+length),validate:async()=>{}};
  assert.equal((await f.cold.advanceMultipart({...original,format:'pcm_s16le:16000:1'},partBytes)).verified_parts,1);
  const prefix=f.puts[0];await f.restart();
  for(let part=2;part<=4;part++)assert.equal((await f.cold.advanceMultipart(original,partBytes)).verified_parts,part);
  assert.equal((await f.cold.advanceMultipart(original,partBytes)).complete,true);
  assert.equal(f.puts.filter(path=>path===prefix).length,1);
  assert.deepEqual(await f.cold.read('objects',hash),data);
});
test('source mutation, aborted transport and cancellation never publish a partial object',async t=>{
  const f=await fixture(t),s=source();const gate=Object.assign(()=>{throw new Error('aborted');},{deadline:performance.now()+10000});
  await assert.rejects(f.cold.advanceMultipart(s,8,gate),/aborted/);assert.deepEqual(await f.cold.locations(),[]);
  await f.cold.advanceMultipart(s,8);await f.restart();
  await assert.rejects(f.cold.advanceMultipart({...s,read:async()=>Buffer.alloc(8)},8),/INTEGRITY/);
  await assert.rejects(f.cold.advanceMultipart({...s,validate:async()=>{throw new Error('deleted');}},8),/deleted/);
  await f.cold.cancelMultipart(s.namespace,s.key);assert.equal((await f.cold.packs(true)).length,0);assert.equal((await f.cold.packs('unreferenced')).length,1);
});
test('shared physical parts remain protected until the last logical reference is forgotten',async t=>{
  const f=await fixture(t);for(const ns of ['objects','raw'])for(let i=0;i<4;i++)await f.cold.advanceMultipart(source(ns),8);
  await f.cold.forget([{namespace:'objects',key}]);assert.deepEqual(await f.cold.read('raw',key),bytes);
  assert.equal((await f.cold.packs(true)).length,3);await f.cold.forget([{namespace:'raw',key}]);assert.equal((await f.cold.packs(true)).length,0);
});

test('an interrupted overwrite cannot damage a shared verified cold part',async t=>{
  const f=await fixture(t),prefix=randomBytes(2*1024*1024),partBytes=prefix.length;
  const make=(suffix:number)=>{
    const bytes=Buffer.concat([prefix,Buffer.alloc(partBytes,suffix)]),hash=sha256(bytes);
    return {namespace:'objects',key:hash,hash,size:bytes.length,identity:hash,bytes,
      read:async(offset:number,length:number)=>bytes.subarray(offset,offset+length),validate:async()=>{}};
  };
  const first=make(1),second=make(2);
  for(let n=0;n<3;n++)await f.cold.advanceMultipart(first,partBytes);
  const uploads=f.puts.length;await f.restart();f.state.interruptOverwrite=true;
  const advancing=await f.cold.advanceMultipart(second,partBytes).then(result=>({result}),error=>({error}));
  assert.deepEqual(await f.cold.read('objects',first.key),first.bytes,'the first cold-only object must remain readable');
  assert.ok('result' in advancing,'the shared part should be verified and reused');
  assert.equal(f.puts.length,uploads,'a referenced content-addressed part must not be overwritten');
  const third=make(3);f.state.corrupt=true;
  await assert.rejects(f.cold.advanceMultipart(third,partBytes),/COLD_COPY_INTEGRITY/);
  assert.equal(f.puts.length,uploads,'a failed reuse verification must not overwrite the shared part');
  f.state.corrupt=false;assert.deepEqual(await f.cold.read('objects',first.key),first.bytes);
});

for(const legacy of [false,true])test(`a ${legacy?'pre-upgrade':'current'} snapshot-only verified pack is never overwritten by a new upload`,async t=>{
  const f=await fixture(t),prefix=randomBytes(2*1024*1024),partBytes=prefix.length;
  const make=(suffix:number)=>{
    const bytes=Buffer.concat([prefix,Buffer.alloc(partBytes,suffix)]),hash=sha256(bytes);
    return {namespace:'objects',key:hash,hash,size:bytes.length,identity:hash,bytes,
      read:async(offset:number,length:number)=>bytes.subarray(offset,offset+length),validate:async()=>{}};
  };
  const first=make(1),second=make(2);
  for(let n=0;n<3;n++)await f.cold.advanceMultipart(first,partBytes);
  await f.cold.close();
  if(legacy){const {DatabaseSync}=await import('node:sqlite'),index=new DatabaseSync(join(f.root,'hot','cold.sqlite'));
    try{index.exec('ALTER TABLE packs DROP COLUMN replaceable');}finally{index.close();}}
  await f.restart();await f.cold.locations();
  const snapshot=new ColdStorage(join(f.root,'hot'),f.config,1000,true);
  try{
    await snapshot.locations();await f.cold.forget([first]);
    assert.equal((await f.cold.packs(true)).length,0,'only the snapshot retains the first object');
    const uploads=f.puts.length;f.state.interruptOverwrite=true;
    const advancing=await f.cold.advanceMultipart(second,partBytes).then(result=>({result}),error=>({error}));
    assert.deepEqual(await snapshot.read('objects',first.key),first.bytes,'snapshot-only data must remain readable');
    assert.ok('result' in advancing);assert.equal(f.puts.length,uploads);
  }finally{await snapshot.close();}
});

test('an interrupted PUT and a corrupt verification remain resumable without publishing',async t=>{
  const f=await fixture(t),data=randomBytes(256*1024),hash=sha256(data),s={namespace:'objects',key:hash,hash,size:data.length,identity:'random-v1',bytes:data,read:async(o:number,n:number)=>data.subarray(o,o+n),validate:async()=>{}};
  let chunks=0;await assert.rejects(f.cold.advanceMultipart(s,128*1024,undefined,async()=>{if(++chunks===2)throw new Error('interrupt part');}),/interrupt part/);
  assert.ok(chunks>=2);assert.deepEqual(await f.cold.locations(),[]);assert.equal((await f.cold.packs(true)).length,0);
  await f.restart();f.state.corrupt=true;await assert.rejects(f.cold.advanceMultipart(s,128*1024),/COLD_COPY_INTEGRITY/);
  assert.deepEqual(await f.cold.locations(),[]);f.state.corrupt=false;
  for(let n=0;n<3;n++)await f.cold.advanceMultipart(s,128*1024);
  assert.deepEqual(await f.cold.read('objects',hash),data);
});
test('read-only snapshot retains pending dependencies without inventing logical originals',async t=>{
  const f=await fixture(t);await f.cold.advanceMultipart(source(),8);
  const snapshot=new ColdStorage(join(f.root,'hot'),f.config,1000,true);
  try{assert.deepEqual(await snapshot.locations(),[]);const dependencies=await snapshot.packs(true);assert.equal(dependencies.length,1);
    assert.deepEqual(await snapshot.records(dependencies[0]!.key),[]);
    await f.cold.cancelMultipart('objects',key);assert.equal((await f.cold.packs(true)).length,0);
    assert.equal((await snapshot.packs(true)).length,1);
  }finally{await snapshot.close();}
});
test('owner deletion after successful PUT prevents publication and releases through cancellation',async t=>{
  const f=await fixture(t),s=source();let checks=0;
  await assert.rejects(f.cold.advanceMultipart({...s,validate:async()=>{if(++checks===3)throw new Error('owner deleted');}},8),/owner deleted/);
  assert.equal(f.puts.length,1);assert.deepEqual(await f.cold.locations(),[]);
  assert.equal((await f.cold.packs(true)).length,0);await f.cold.cancelMultipart('objects',key);
  const changed={...s,identity:'replacement-v2'};await f.cold.advanceMultipart(changed,8);
  await assert.rejects(f.cold.advanceMultipart(s,8),/COLD_SOURCE_CHANGED/);
});
test('verification waiting for another job observes its tick gate without nested queue deadlock',async t=>{
  const f=await fixture(t),normal={namespace:'objects',key,bytes},receipt=await f.cold.move([normal]);
  let release!:()=>void,entered!:()=>void;const waiting=new Promise<void>(done=>{release=done;}),started=new Promise<void>(done=>{entered=done;});
  const moving=f.cold.move([{...normal,key:sha256('other'),namespace:'raw'}],undefined,async()=>{entered();await waiting;});await started;
  const deadline=performance.now()+30,gate=Object.assign(()=>{if(performance.now()>=deadline)throw new Error('tick expired');},{deadline});
  try{await assert.rejects(f.cold.records(receipt.pack,gate),/tick expired/);}finally{release();await moving;}
  assert.deepEqual((await f.cold.records(receipt.pack))[0]!.bytes,bytes);
});

test('multipart verification spans ticks and restarts when all GETs exceed one tick deadline',async t=>{
  const f=await fixture(t);for(let n=0;n<4;n++)await f.cold.advanceMultipart(source(),8);f.state.delay=40;
  const tick=()=>{const deadline=performance.now()+90;return Object.assign(()=>{if(performance.now()>=deadline)throw new Error('tick deferred');},{deadline});};
  await assert.rejects(f.cold.verifiedRecords(undefined,tick()),/tick deferred/);
  for(let n=0;n<4;n++){
    const result=await f.cold.advanceMultipartVerification('objects',key,tick());assert.equal(result?.complete,n===3);
    if(n===3)assert.equal(result?.location?.hash,key);else assert.equal(result?.location,undefined);
    await f.restart();
  }
  // Completion remains usable until the eviction fence acknowledges it, including after a restart.
  assert.equal((await f.cold.advanceMultipartVerification('objects',key,tick()))?.complete,true);
  await f.cold.finishMultipartVerification((await f.cold.locations([{namespace:'objects',key}]))[0]!.pack);
  assert.equal((await f.cold.advanceMultipartVerification('objects',key,tick()))?.complete,false);
  f.state.corrupt=true;await assert.rejects(f.cold.advanceMultipartVerification('objects',key,tick()),/INTEGRITY/);
  f.state.corrupt=false;await f.cold.forget([{namespace:'objects',key}]);assert.equal(await f.cold.advanceMultipartVerification('objects',key,tick()),undefined);
});
test('owner cancellation releases only its pending parts and preserves other work',async t=>{
  const f=await fixture(t);for(let n=0;n<4;n++)await f.cold.advanceMultipart(source(),8);
  await f.cold.advanceMultipart(source('raw'),8);await f.cold.advanceMultipart(source('other'),8);await f.restart();
  assert.equal(await f.cold.cancelPendingMultipart([{namespace:'raw',key}]),1);
  assert.deepEqual(await f.cold.read('objects',key),bytes);assert.equal((await f.cold.locations()).length,1);
  assert.equal((await f.cold.advanceMultipart(source('other'),8)).verified_parts,2,'another owner resumes its verified prefix');
  assert.equal(await f.cold.cancelPendingMultipart([{namespace:'raw',key}]),0);
});
test('persisted plan corruption fails before allocation and incremental verification',async t=>{
  const {DatabaseSync}=await import('node:sqlite'),f=await fixture(t);for(let n=0;n<4;n++)await f.cold.advanceMultipart(source(),8);
  const db=new DatabaseSync(join(f.root,'hot','cold.sqlite')),saved=String(db.prepare('SELECT plan FROM cold_jobs').get()!.plan);
  try{for(const mutate of [
    (p:any)=>{p.size=Number.MAX_SAFE_INTEGER;},(p:any)=>{p.hash='0'.repeat(64);},(p:any)=>{p.namespace='raw';},
    (p:any)=>{p.parts[1].offset=0;},(p:any)=>{p.parts[1].size=-1;},(p:any)=>{p.parts[1].hash='invalid';},
    (p:any)=>{delete p.parts[1].pack;},(p:any)=>{p.parts.pop();}
  ]){const plan=JSON.parse(saved);mutate(plan);db.prepare('UPDATE cold_jobs SET plan=?').run(JSON.stringify(plan));
    await assert.rejects(f.cold.read('objects',key),{code:'COLD_MANIFEST_INTEGRITY'});
    await assert.rejects(f.cold.advanceMultipartVerification('objects',key),{code:'COLD_MANIFEST_INTEGRITY'});
  }db.prepare('UPDATE cold_jobs SET plan=?').run(saved);
  assert.deepEqual(await f.cold.read('objects',key),bytes);
  }finally{db.close();}
});
test('a stalled codec is killed by its tick gate and preserves the exact deferred error',async t=>{
  const {mkdir,readFile}=await import('node:fs/promises'),f=await fixture(t),bin=join(f.root,'bin'),pid=join(f.root,'codec-pid');await mkdir(bin);
  await writeFile(join(bin,'ffmpeg'),`#!/bin/sh\necho $$ > "${pid}"\nexec /bin/sleep 30\n`,{mode:0o700});
  const previous=process.env.PATH;process.env.PATH=bin+':'+previous;
  try{const deadline=performance.now()+2000,sentinel=new Error('exact deferred identity'),gate=Object.assign(()=>{if(performance.now()>=deadline)throw sentinel;},{deadline});
    const data=Buffer.alloc(32*1024),hash=sha256(data),s={namespace:'objects',key:hash,hash,size:data.length,identity:'pcm-v1',format:'pcm_s16le:16000:1',bytes:data,read:async(o:number,n:number)=>data.subarray(o,o+n),validate:async()=>{}};
    await assert.rejects(f.cold.advanceMultipart(s,16*1024,gate),error=>error===sentinel);
    assert.deepEqual(await f.cold.locations(),[]);await f.cold.close();const child=Number(await readFile(pid,'utf8'));assert.throws(()=>process.kill(child,0),{code:'ESRCH'});
  }finally{process.env.PATH=previous;}
});
test('signal-only and deadline-only gates cancel a queued verification',async t=>{
  const f=await fixture(t),receipt=await f.cold.move([{namespace:'objects',key,bytes}]);
  let release!:()=>void,entered!:()=>void;const waiting=new Promise<void>(done=>{release=done;}),started=new Promise<void>(done=>{entered=done;});
  const moving=f.cold.move([{namespace:'raw',key,bytes}],undefined,async()=>{entered();await waiting;});await started;
  try{const controller=new AbortController(),reason=new Error('signal reason'),pending=f.cold.records(receipt.pack,Object.assign(()=>{},{signal:controller.signal}));
    controller.abort(reason);await assert.rejects(pending,error=>error===reason);
    await assert.rejects(f.cold.records(receipt.pack,Object.assign(()=>{},{deadline:performance.now()+30})),{code:'COLD_TICK_DEADLINE'});
  }finally{release();await moving;}
});
test('one MiB incompressible original advances and verifies within bounded ticks across restart',async t=>{
  const f=await fixture(t),data=randomBytes(1024*1024),hash=sha256(data),s={namespace:'objects',key:hash,hash,size:data.length,identity:'one-mib-v1',bytes:data,read:async(o:number,n:number)=>data.subarray(o,o+n),validate:async()=>{}};
  f.state.delay=80;const tick=()=>Object.assign(()=>{},{deadline:performance.now()+500});
  for(let n=0;n<9;n++){const start=performance.now(),result=await f.cold.advanceMultipart(s,128*1024,tick());assert.equal(result.complete,n===8);assert.ok(performance.now()-start<500);
    if(n<8)assert.deepEqual(await f.cold.locations(),[]);if(n===3)await f.restart();}
  await assert.rejects(f.cold.verifiedRecords(undefined,tick()),{code:'COLD_TICK_DEADLINE'});
  for(let n=0;n<9;n++){const start=performance.now(),result=await f.cold.advanceMultipartVerification('objects',hash,tick());assert.equal(result?.complete,n===8);assert.ok(performance.now()-start<500);if(n===4)await f.restart();}
  f.state.delay=0;const restored=await f.cold.read('objects',hash);assert.deepEqual(restored,data);assert.equal(sha256(restored),hash);
});
