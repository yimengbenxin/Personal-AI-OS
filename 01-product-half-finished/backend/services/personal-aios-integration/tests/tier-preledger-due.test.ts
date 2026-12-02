import {waitForCondition as until} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sha256} from '../src/contracts.ts';
import {RawArchive} from '../src/archive.ts';
import {PosixStorage} from '../src/storage.ts';
import {webdav} from './stream-materialized-fixture.ts';

test('a pre-ledger journal becomes due after its actual session read clock',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-preledger-due-')),dav=await webdav(t,root);
  const storage=new PosixStorage(join(root,'hot'),{cold:dav.config,layout:'files'}),archive=new RawArchive(storage,100000);
  archive.setSessionFolding(false);archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const ref=`l5:${sha256('synthetic preledger owner')}`;
  const bytes=Buffer.from(JSON.stringify({schema:'paios.stream.delta.v2',raw_ref:ref,chunk:{
    object_hash:sha256('synthetic source'),format:'jpeg',received_at:new Date(Date.now()-3*86400000).toISOString()}}));
  const key=sha256(bytes),record={namespace:'stream-revisions',key,bytes};
  await storage.publish(record.namespace,key,bytes);await storage.moveCold([record]);
  const old=new Date(Date.now()-3*86400000);await fs.utimes(join(storage.root,record.namespace,key),old,old);
  await storage.noteSessionRead(ref);
  assert.equal(await storage.lastSessionRead({namespace:record.namespace,key}),0,'the legacy alias has no owner edge');
  await archive.maintenance(1,Date.now());
  assert.deepEqual(Buffer.from(await storage.readHot(record.namespace,key)),bytes);
  await until(async()=>{await archive.maintenance(1,Date.now()+25*3600000);return !(await storage.listHot(record.namespace)).includes(key);});
  await assert.rejects(storage.readHot(record.namespace,key),{code:'ENOENT'});
  assert.deepEqual(await storage.cold!.read(record.namespace,key),bytes);
});
