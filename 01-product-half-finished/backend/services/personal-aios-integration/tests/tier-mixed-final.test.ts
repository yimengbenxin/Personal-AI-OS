import {waitForCondition as until} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {canonical,sha256} from '../src/contracts.ts';
import {webdav} from './stream-materialized-fixture.ts';

test('a recent physical final keeps its own hot window beside an older session row',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-mixed-final-')),dav=await webdav(t,root),hot=join(root,'hot');
  const storage=new PosixStorage(hot,{layout:'files',cold:dav.config,min_free_bytes:1,min_free_inodes:1});
  const archive=new RawArchive(storage,1024*1024);archive.setSessionFolding(false);archive.setAlert(async()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const key=sha256('mixed-session'),final={schema:'paios.session.final.v1' as const,raw_ref:`l5:${key}`,
    object_hash:sha256('original'),bytes:8,records:[],objects:[],ended_by:'fixture'};
  const bytes=Buffer.from(JSON.stringify(final)),path=join(hot,'session-finals',key);
  await storage.publish('session-finals',key,bytes);await storage.publishFinal(final);
  const now=Date.now(),db=new DatabaseSync(join(hot,'session-records.sqlite'));
  try{db.prepare('UPDATE sessions SET created=? WHERE id=?').run(now-3*86400000,key);}finally{db.close();}
  await storage.moveCold([{namespace:'session-finals',key,bytes}]);
  await archive.maintenance(1,now,{budget_ms:5000});
  assert.deepEqual(await fs.readFile(path),bytes,'the newer physical file is still inside its hot window');
  await until(async()=>{await archive.maintenance(1,now+2*86400000);return !(await fs.readdir(join(hot,'session-finals'))).includes(key);});
  await assert.rejects(fs.lstat(path),{code:'ENOENT'});
  assert.deepEqual(await storage.cold!.read('session-finals',key),bytes);
  assert.deepEqual(await storage.readFinal(`l5:${key}`),final);
});

test('multipart final upload validates the physical file when a matching session row also exists',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-mixed-final-multipart-')),dav=await webdav(t,root),hot=join(root,'hot');
  const storage=new PosixStorage(hot,{layout:'files',cold:dav.config,min_free_bytes:1,min_free_inodes:1});
  const archive=new RawArchive(storage,3*1024*1024);archive.setSessionFolding(false);archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const key=sha256('mixed-multipart-final'),final={schema:'paios.session.final.v1' as const,raw_ref:`l5:${key}`,
    object_hash:sha256('original'),bytes:8,records:[],objects:[],ended_by:'x'.repeat(2100000)};
  const bytes=Buffer.from(JSON.stringify(final,null,2));await storage.publish('session-finals',key,bytes);await storage.publishFinal(final);
  assert.notEqual(bytes.length,await storage.hotSize('session-finals',key),'file and row have different encodings');
  await until(async()=>{await archive.moveCold(1,Date.now());return storage.cold!.contains('session-finals',key);});
  assert.equal(await storage.cold!.contains('session-finals',key),true);
  assert.deepEqual(await storage.cold!.read('session-finals',key),bytes);
});

test('multipart final upload still reads and validates an ordinary session row',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'tier-row-final-multipart-')),dav=await webdav(t,root),hot=join(root,'hot');
  const storage=new PosixStorage(hot,{layout:'records',cold:dav.config,min_free_bytes:1,min_free_inodes:1});
  const archive=new RawArchive(storage,3*1024*1024);archive.setSessionFolding(false);archive.setAlert(async()=>{});t.mock.method(console,'info',()=>{});
  t.after(async()=>{await archive.close();await storage.close();await fs.rm(root,{recursive:true,force:true});});
  const key=sha256('row-multipart-final'),final={schema:'paios.session.final.v1' as const,raw_ref:`l5:${key}`,
    object_hash:sha256('original'),bytes:8,records:[],objects:[],ended_by:'x'.repeat(2100000)};
  await storage.publishFinal(final);
  await until(async()=>{await archive.moveCold(1,Date.now());return storage.cold!.contains('session-finals',key);});
  assert.equal(await storage.cold!.contains('session-finals',key),true);
  assert.deepEqual(await storage.cold!.read('session-finals',key),Buffer.from(canonical(final)));
});
