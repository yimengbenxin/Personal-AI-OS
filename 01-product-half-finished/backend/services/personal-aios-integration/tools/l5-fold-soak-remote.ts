import {createServer} from 'node:http';
import {createReadStream,createWriteStream,promises as fs} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';

/** Disk-backed synthetic WebDAV for short smoke tests only. Formal runs require the twin's real OpenList. */
export async function fakeRemote(root:string){
  const directory=join(root,'smoke-webdav'),password_file=join(root,'smoke.password');await fs.mkdir(directory,{recursive:true});
  await fs.writeFile(password_file,'soak-fictional-password',{mode:0o600});
  const state={puts:0,gets:0,bytes:0,failures:0};
  const server=createServer(async(req,res)=>{
    const key=(req.url??'').slice(1);if(!/^[a-f0-9]{64}\.l5pack$/.test(key)){res.writeHead(400).end();return;}
    if(req.headers.authorization!==`Basic ${Buffer.from('fixture:soak-fictional-password').toString('base64')}`){res.writeHead(401).end();return;}
    const path=join(directory,key);
    try{
      if(req.method==='PUT'){await pipeline(req,createWriteStream(path,{flags:'w',mode:0o600}));state.puts++;res.writeHead(201).end();return;}
      if(req.method==='DELETE'){await fs.rm(path,{force:true});res.writeHead(204).end();return;}
      const size=(await fs.stat(path)).size,range=/^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range??''));
      const start=range?Number(range[1]):0,end=range?Number(range[2]):size-1;state.gets++;state.bytes+=end-start+1;
      res.writeHead(range?206:200,{'Content-Length':end-start+1,...(range?{'Content-Range':`bytes ${start}-${end}/${size}`}:{})});
      await pipeline(createReadStream(path,{start,end}),res);
    }catch(error){const code=(error as NodeJS.ErrnoException).code;if(!['ENOENT','ECONNRESET','ERR_STREAM_PREMATURE_CLOSE'].includes(code??''))state.failures++;
      if(!res.headersSent)res.writeHead(code==='ENOENT'?404:500);res.end();}
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  return {state,config:{url:`http://127.0.0.1:${(server.address() as AddressInfo).port}`,username:'fixture',password_file},
    close:async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));}};
}
