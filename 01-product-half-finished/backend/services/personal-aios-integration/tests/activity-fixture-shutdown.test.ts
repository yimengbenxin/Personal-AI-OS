import test from 'node:test';
import {TEST_HANG_TIMEOUT_MS} from './support/harness.ts';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('activity fixture shuts down its assembly before closing shared storage and exits',async t=>{
  // Isolate the real release-order test: a failed after hook skips later hooks,
  // so an ordering regression otherwise hangs this test runner indefinitely.
  const preload=`
    import fs from 'node:fs';
    import {Server} from 'node:http';
    import {PosixStorage} from ${JSON.stringify(new URL('../src/storage.ts',import.meta.url).href)};
    import {PersonalAIOSRuntime} from ${JSON.stringify(new URL('../src/runtime.ts',import.meta.url).href)};
    const servers=new Set(),listen=Server.prototype.listen,close=PosixStorage.prototype.close,rmdir=fs.rmdir;
    const monitor=PersonalAIOSRuntime.prototype.monitorCapabilities,release=Promise.withResolvers();
    let root,writer,pending=false;
    Server.prototype.listen=function(...args){servers.add(this);return listen.apply(this,args);};
    PersonalAIOSRuntime.prototype.monitorCapabilities=function(){
      // Hold one assembly-owned maintenance write across the test's return.
      // Correct shutdown releases it by closing the server, then joins it.
      [...servers].find(server=>server.listening).once('close',()=>release.resolve());
      pending=true;
      return writer=(async()=>{
        await monitor.call(this);
        const key=(await this.storage.list('activity-cards'))[0];
        const bytes=await this.storage.read('activity-cards',key);
        await release.promise;
        await this.storage.replace('activity-cards',key,bytes);
        await this.storage.flushStats();
        pending=false;console.log('ACTIVITY_PENDING_WRITER drained');
      })();
    };
    PosixStorage.prototype.close=async function(){
      root=this.root;
      const listeners=[...servers].filter(server=>server.listening);
      console.log('ACTIVITY_STORAGE_CLOSE listeners='+listeners.length+' pending='+pending);
      return close.call(this);
    };
    // On the broken ordering, resume the real write after recursive rm has
    // removed its children. The final rmdir must surface the real ENOTEMPTY.
    fs.rmdir=function(path,callback){
      if(String(path)===root&&pending&&fs.readdirSync(path).length===0){
        console.log('ACTIVITY_RM_RACE');release.resolve();
        writer.then(()=>rmdir(path,error=>{console.log('ACTIVITY_RMDIR '+error?.code);callback(error);}),callback);
      }else rmdir(path,callback);
    };
  `;
  const folder=await mkdtemp(join(tmpdir(),'paios-activity-probe-'));
  const env:NodeJS.ProcessEnv={...process.env,TMPDIR:folder};delete env.NODE_TEST_CONTEXT;
  const child=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),
    '--test','--test-isolation=none','--test-concurrency=1','--test-reporter=spec','--test-name-pattern=^release order:',
    'tests/activity-runtime.test.ts'],{cwd:new URL('..',import.meta.url),env,stdio:['ignore','pipe','pipe']});
  let output='',hung=false;const exited=Promise.withResolvers<number|null>();
  child.stdout.on('data',chunk=>{output+=chunk;});child.stderr.on('data',chunk=>{output+=chunk;});
  child.on('error',error=>exited.reject(error));child.on('close',code=>exited.resolve(code));
  // A failure deadline for the isolated leak probe, not a longer suite timeout.
  const deadline=setTimeout(()=>{hung=true;child.kill('SIGKILL');},TEST_HANG_TIMEOUT_MS);
  t.after(async()=>{clearTimeout(deadline);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    await exited.promise;await rm(folder,{recursive:true,force:true});});
  const code=await exited.promise;clearTimeout(deadline);
  assert.equal(hung,false,`release-order child retained a listener:\n${output}`);
  assert.equal(code,0,output);assert.match(output,/ACTIVITY_STORAGE_CLOSE listeners=0 pending=false/);
  assert.match(output,/ACTIVITY_PENDING_WRITER drained/);
  t.diagnostic(output.trim());
});
