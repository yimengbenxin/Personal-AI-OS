import fsNative,{promises as fs} from 'node:fs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {syncBuiltinESMExports} from 'node:module';
import {DatabaseSync,StatementSync} from 'node:sqlite';
import type {Owner} from './l5-fold-soak-owner.ts';

/** Count real dispatches, including delayed segment writes and SQLite commits; capture is a separate ALS context. */
export function observe(owner:Owner,busy:()=>boolean){
  let active=0,generation=0;
  const context=new AsyncLocalStorage<true>(),restore:(()=>void)[]=[],counts={maintenance:0,capture:0,busy_writes:0,violations:[] as {at_ms:number;kind:string}[]};
  const mutation=(kind:string,path?:unknown)=>{
    if(path!==undefined&&!String(path).startsWith(owner.storage.root+'/')&&String(path)!==owner.storage.root)return;
    if(context.getStore()){counts.maintenance++;if(busy()){counts.busy_writes++;if(counts.violations.length<20)counts.violations.push({at_ms:Date.now(),kind});}}
    else counts.capture++;
  };
  const replace=(object:any,key:string,wrap:(original:any)=>any)=>{const original=object[key];object[key]=wrap(original);restore.push(()=>{object[key]=original;});};
  const maintenance=(original:any)=>function(this:unknown,...args:unknown[]){active++;generation++;
    return context.run(true,()=>Promise.resolve(original.apply(this,args))).finally(()=>{active--;});};
  replace(owner.archive,'maintenance',maintenance);replace(owner.storage,'monitorReserve',maintenance);
  for(const key of ['mkdir','chmod','rm','unlink','writeFile','appendFile','truncate','utimes'])
    replace(fs,key,original=>(...args:unknown[])=>{mutation(key,args[0]);return original(...args);});
  for(const key of ['link','rename'])replace(fs,key,original=>(...args:unknown[])=>{mutation(key,args[1]);return original(...args);});
  for(const key of ['linkSync','unlinkSync','renameSync','writeFileSync'])replace(fsNative,key,original=>(...args:unknown[])=>{
    mutation(key,args[key==='linkSync'||key==='renameSync'?1:0]);return original(...args);});
  replace(fs,'open',original=>async(...args:unknown[])=>{
    const flags=args[1]??'r',writing=typeof flags==='number'?!!(flags&(fsNative.constants.O_CREAT|fsNative.constants.O_WRONLY|fsNative.constants.O_RDWR|fsNative.constants.O_TRUNC|fsNative.constants.O_APPEND)):/[wa+]/.test(String(flags));
    if(writing)mutation('open-write',args[0]);const handle=await original(...args);
    for(const key of ['sync','datasync','writeFile','write','writev','utimes','truncate']){const method=handle[key].bind(handle);handle[key]=(...values:unknown[])=>{mutation(key,args[0]);return method(...values);};}
    return handle;
  });
  replace(DatabaseSync.prototype,'exec',original=>function(this:DatabaseSync,sql:string){if(!/^\s*(SELECT|EXPLAIN)\b/i.test(sql))mutation('sqlite-exec');return original.call(this,sql);});
  replace(StatementSync.prototype,'run',original=>function(this:StatementSync,...args:unknown[]){mutation('sqlite-run');return original.apply(this,args);});
  syncBuiltinESMExports();
  return {counts,get active(){return active;},get generation(){return generation;},close:()=>{for(const undo of restore.reverse())undo();syncBuiltinESMExports();}};
}
