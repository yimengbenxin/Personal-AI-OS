import {test} from 'node:test';
import {TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PosixStorage} from '../src/storage.ts';
import {sha256} from '../src/contracts.ts';

for(const cause of ['deadline','busy','cancel'] as const){
  test(`cold PUT stalled transport stops on ${cause} and retains hot original`,async t=>{
    const root=await mkdtemp(join(tmpdir(),'cold-deadline-')),bytes=Buffer.from('hot original'),record={namespace:'objects',key:sha256(bytes),bytes};
    const deferred=new Error(`tier deferred: ${cause}`),cancel=new AbortController();
    let busy=false,requests=0,entered!:()=>void;
    const reached=new Promise<void>(done=>{entered=done;});
    const server=createServer(async(req,res)=>{
      requests++;
      if(req.method==='PUT'){
        entered();return;
      }
      for await(const _ of req){}res.writeHead(201).end();
    });
    await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
    const password=join(root,'password');await writeFile(password,'fixture');
    const storage=new PosixStorage(join(root,'hot'),{cold:{url:`http://127.0.0.1:${(server.address() as {port:number}).port}`,username:'fixture',password_file:password},min_free_bytes:1,min_free_inodes:1});
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await storage.close();await rm(root,{recursive:true,force:true});});
    await storage.publish(record.namespace,record.key,bytes);
    if(cause==='deadline'){
      const expired=Object.assign(()=>{throw deferred;},{deadline:performance.now()-1});
      await assert.rejects(storage.moveCold([record],expired),error=>error===deferred);
      assert.equal(requests,0);assert.deepEqual(await storage.read(record.namespace,record.key),bytes);
    }
    let deadline=Infinity;
    const gate=Object.assign((_bytes:number)=>{if(busy||cancel.signal.aborted||performance.now()>=deadline)throw deferred;},{deadline,signal:cancel.signal});
    const moving=storage.moveCold([record],gate),rejected=assert.rejects(moving,error=>error===deferred);
    await Promise.race([reached,rejected.then(()=>{throw new Error('cold transfer stopped before the stalled request');})]);
    if(cause==='deadline'){deadline=performance.now()+150;gate.deadline=deadline;}
    if(cause==='busy')busy=true;
    if(cause==='cancel')cancel.abort();
    let timeout:ReturnType<typeof setTimeout>|undefined;
    try{await Promise.race([rejected,new Promise<never>((_,reject)=>{timeout=setTimeout(()=>{server.closeAllConnections();reject(new Error('transport failed to stop'));},TEST_HANG_TIMEOUT_MS);})]);}
    finally{clearTimeout(timeout);}
    assert.deepEqual(await storage.cold!.locations([record]),[]);
    assert.deepEqual(await storage.read(record.namespace,record.key),bytes);
    assert.ok((await storage.listHot(record.namespace)).includes(record.key));
  });
}

for(const cause of ['deadline','busy','cancel'] as const)test(`a stalled cold journal read stops on ${cause} without cancelling a normal read`,async t=>{
  const root=await mkdtemp(join(tmpdir(),'cold-read-deadline-')),bytes=Buffer.from('verified journal');
  const record={namespace:'stream-revisions',key:sha256(bytes),bytes},packs=new Map<string,Buffer>();
  let stall=false,entered!:()=>void;const reached=new Promise<void>(done=>{entered=done;});
  const server=createServer(async(req,res)=>{
    const key=req.url!;
    if(req.method==='PUT'){const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));packs.set(key,Buffer.concat(chunks));res.writeHead(201).end();return;}
    const data=packs.get(key);if(!data){res.writeHead(404).end();return;}
    if(stall){entered();return;}
    const range=/^bytes=(\d+)-(\d+)$/u.exec(req.headers.range??'');
    if(range){const start=Number(range[1]),end=Number(range[2]);res.writeHead(206,{'Content-Range':`bytes ${start}-${end}/${data.length}`}).end(data.subarray(start,end+1));}
    else res.writeHead(200).end(data);
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  const password=join(root,'password');await writeFile(password,'fixture');
  const storage=new PosixStorage(join(root,'hot'),{cold:{url:`http://127.0.0.1:${(server.address() as {port:number}).port}`,username:'fixture',password_file:password},min_free_bytes:1,min_free_inodes:1});
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await storage.close();await rm(root,{recursive:true,force:true});});
  await storage.publish(record.namespace,record.key,bytes);await storage.moveCold([record]);await storage.removeOriginals([record],{erase:false});
  const deferred=new Error(`tier deferred: ${cause}`),cancel=new AbortController();let deadline=Infinity,busy=false;
  const gate=Object.assign(()=>{if(busy||cancel.signal.aborted||performance.now()>=deadline)throw deferred;},{deadline,signal:cancel.signal});stall=true;
  const tier=storage.withTierGate(gate,()=>storage.read(record.namespace,record.key));
  const rejected=assert.rejects(tier,error=>error===deferred);
  await Promise.race([reached,rejected.then(()=>{throw new Error('cold read stopped before the stalled request');})]);
  if(cause==='deadline'){deadline=performance.now()+150;gate.deadline=deadline;}
  if(cause==='busy')busy=true;
  if(cause==='cancel')cancel.abort();
  const normal=storage.read(record.namespace,record.key);
  let timeout:ReturnType<typeof setTimeout>|undefined;
  try{await Promise.race([rejected,new Promise<never>((_,reject)=>{timeout=setTimeout(()=>{server.closeAllConnections();reject(new Error('cold read failed to stop'));},TEST_HANG_TIMEOUT_MS);})]);}
  finally{clearTimeout(timeout);}
  stall=false;assert.deepEqual(await normal,bytes);
});
