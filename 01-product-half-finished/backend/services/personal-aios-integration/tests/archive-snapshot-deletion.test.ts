import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {EVENT_SCHEMA,type RawEvent,type TrustedContext} from '../src/contracts.ts';
import {SEGMENT_DIRECTORY} from '../src/l5-layout.ts';
import {DatabaseSync} from 'node:sqlite';
import {withCurrentOwnerDeletions} from '../src/archive-deletion-authority.ts';

const at='2026-10-01T00:00:00.000Z';
const trusted:TrustedContext={principal_id:'owner',device_id:'glasses',device_type:'glasses',consent_ref:'fixture',channel:'livekit',submission:'observation'};
const original=(name:string):RawEvent=>({schema_version:EVENT_SCHEMA,event_id:name.replaceAll(' ','-'),device_id:'glasses',device_type:'glasses',captured_at:at,
  source:{channel:'livekit'},media_type:'file',mime:'application/octet-stream',representation:'uploaded_original',payload:Buffer.from(name)});

for(const layout of ['files','records'] as const){
  test(`${layout} snapshot preserves SQLite original bytes and the following segment object`,async t=>{
    const path=await fs.mkdtemp(join(tmpdir(),'l5-snapshot-sqlite-')),database=join(path,'original.sqlite');
    const db=new DatabaseSync(database);db.exec("CREATE TABLE original(value TEXT); INSERT INTO original VALUES('retained bytes')");db.close();
    const payload=await fs.readFile(database),storage=new PosixStorage(join(path,'hot'),{layout}),archive=new RawArchive(storage,320000,()=>at);
    t.after(async()=>{await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
    const first=await archive.archive({...original('sqlite original'),payload},trusted),tail=await archive.archive(original('segment tail'),trusted);
    const snapshot=await archive.snapshot(),restored=join(path,'restored');await fs.cp(snapshot.root,restored,{recursive:true});
    const back=new PosixStorage(restored,{layout}),reader=new RawArchive(back,320000,()=>at);
    try{await back.recoverPending();await reader.restoreSnapshot(archive);
      assert.deepEqual(await reader.read(first.raw_ref,'owner',first.archive_revision),payload,'an original DB is bytes, not mutable metadata');
      assert.deepEqual(await reader.read(tail.raw_ref,'owner',tail.archive_revision),original('segment tail').payload);
    }finally{await reader.close();await back.close();}
  });

  test(`pre-deletion ${layout} snapshot has independent bytes and restores with current owner deletion intent`,async t=>{
    const path=await fs.mkdtemp(join(tmpdir(),'l5-snapshot-delete-')),storage=new PosixStorage(join(path,'hot'),{layout}),archive=new RawArchive(storage,320000,()=>at);
    t.after(async()=>{await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
    const a=await archive.archive(original('erase this'),trusted),b=await archive.archive(original('retain this'),trusted),snapshot=await archive.snapshot();
    const namespace=layout==='records'?SEGMENT_DIRECTORY:'objects';
    const names=await fs.readdir(join(snapshot.root,namespace));
    if(layout==='records')assert.equal(names.length,1,'two originals share one live segment');
    const before=new Map<string,Buffer>();
    for(const name of names){
      const saved=join(snapshot.root,namespace,name),live=join(storage.root,namespace,name);
      assert.notEqual((await fs.stat(saved)).ino,(await fs.stat(live)).ino,'the recovery cut must have its own inode');
      before.set(name,await fs.readFile(saved));
    }
    // An exported backup cannot receive later local edits. Its restore must consume the current deletion authority.
    const restored=join(path,'detached');await fs.cp(snapshot.root,restored,{recursive:true});
    await archive.delete(a.raw_ref,'owner');
    for(const [name,bytes] of before)assert.deepEqual(await fs.readFile(join(snapshot.root,namespace,name)),bytes,'live erasure does not change the recovery cut');
    await archive.releaseSnapshot(snapshot.snapshot_id,true);
    const back=new PosixStorage(restored,{layout}),reader=new RawArchive(back,320000,()=>at);
    try{
      await back.recoverPending();await reader.restoreSnapshot(archive);
      assert.deepEqual(await reader.read(b.raw_ref,'owner',b.archive_revision),original('retain this').payload);
      await assert.rejects(reader.read(a.raw_ref,'owner',a.archive_revision),/RAW_DELETED/);
      assert.equal((await back.list('owner-deletions')).length,1,'the later deletion intent is durable in the restored owner');
    }finally{await reader.close();await back.close();}
    const reopened=new PosixStorage(restored,{layout}),recovered=new RawArchive(reopened,320000,()=>at);
    try{
      await reopened.recoverPending();await recovered.recover();
      await assert.rejects(recovered.read(a.raw_ref,'owner',a.archive_revision),/RAW_DELETED/);
      assert.deepEqual(await recovered.read(b.raw_ref,'owner',b.archive_revision),original('retain this').payload);
    }finally{await recovered.close();await reopened.close();}
  });

  test(`${layout} snapshot cannot restore with only its historical deletion log`,async t=>{
    const path=await fs.mkdtemp(join(tmpdir(),'l5-snapshot-authority-')),storage=new PosixStorage(join(path,'hot'),{layout}),archive=new RawArchive(storage,320000,()=>at);
    t.after(async()=>{await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
    await archive.archive(original('before cut'),trusted);const snapshot=await archive.snapshot(),restored=join(path,'restored');
    await fs.cp(snapshot.root,restored,{recursive:true});
    const back=new PosixStorage(restored,{layout}),reader=new RawArchive(back,320000,()=>at);
    try{
      await assert.rejects(reader.restoreSnapshot(undefined!),/ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_REQUIRED/);
      await assert.rejects(reader.restoreSnapshot(reader),/ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_REQUIRED/);
    }finally{await reader.close();await back.close();}
  });

  for(const authority of ['empty','stale','foreign','missing-intent','missing-seal'] as const){
    test(`${layout} restore refuses ${authority} deletion authority before publishing restored state`,async t=>{
      const path=await fs.mkdtemp(join(tmpdir(),'l5-snapshot-current-')),storage=new PosixStorage(join(path,'hot'),{layout}),archive=new RawArchive(storage,320000,()=>at);
      t.after(async()=>{await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
      const erased=await archive.archive(original('erased after cut'),trusted),snapshot=await archive.snapshot(),restored=join(path,'restored');
      await fs.cp(snapshot.root,restored,{recursive:true});
      const other=join(path,'other');await fs.mkdir(other);
      if(authority==='stale')await fs.cp(storage.root,other,{recursive:true});
      if(authority==='foreign'){
        const foreignDisk=new PosixStorage(other,{layout}),foreign=new RawArchive(foreignDisk,320000,()=>at);
        try{await foreign.archive(original('different archive'),trusted);await foreign.snapshot();}
        finally{await foreign.close();await foreignDisk.close();}
      }
      await archive.delete(erased.raw_ref,'owner');
      const source=authority.startsWith('missing-')?storage.root:other;
      if(authority==='missing-intent')await fs.unlink(join(source,'owner-deletions',erased.raw_ref.slice(3)));
      if(authority==='missing-seal')await fs.rm(join(source,'.owner-deletions.sqlite'),{force:true});
      const authorityDisk=new PosixStorage(source,{read_only:true}),owner=new RawArchive(authorityDisk,1),back=new PosixStorage(restored,{layout}),reader=new RawArchive(back,320000,()=>at);
      try{
        let readable=false;
        await assert.rejects(async()=>{await reader.restoreSnapshot(owner);
          readable=Buffer.from(await reader.read(erased.raw_ref,'owner',erased.archive_revision)).equals(original('erased after cut').payload);
        },/ARCHIVE_SNAPSHOT_DELETION_AUTHORITY/);
        assert.equal(readable,false,'the erased original must never be returned by a successful restore');
        assert.deepEqual(await back.list('backup-dependencies'),[],'refusal precedes target mutation');
        if(!authority.startsWith('missing-'))await assert.rejects(archive.read(erased.raw_ref,'owner',erased.archive_revision),/RAW_DELETED/);
      }finally{await reader.close();await back.close();await owner.close();await authorityDisk.close();}
    });
  }

  test(`${layout} recovery refuses an interrupted unsealed deletion until the source owner completes it`,async t=>{
    const path=await fs.mkdtemp(join(tmpdir(),'l5-snapshot-interrupt-')),storage=new PosixStorage(join(path,'hot'),{layout}),archive=new RawArchive(storage,320000,()=>at);
    t.after(async()=>{await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
    const erased=await archive.archive(original('interrupted erase'),trusted),snapshot=await archive.snapshot(),restored=join(path,'restored');
    await fs.cp(snapshot.root,restored,{recursive:true});
    const remove=t.mock.method(storage,'removeOriginals',async()=>{throw new Error('synthetic interrupted unlink');});
    await assert.rejects(archive.delete(erased.raw_ref,'owner'),/synthetic interrupted unlink/);remove.mock.restore();
    const authorityDisk=new PosixStorage(storage.root,{read_only:true}),owner=new RawArchive(authorityDisk,1),back=new PosixStorage(restored,{layout}),reader=new RawArchive(back,320000,()=>at);
    try{
      await assert.rejects(reader.restoreSnapshot(owner),/ARCHIVE_SNAPSHOT_DELETION_AUTHORITY_INCOMPLETE/);
      assert.deepEqual(await back.list('backup-dependencies'),[]);
      await archive.recover();await reader.restoreSnapshot(owner);
      await assert.rejects(reader.read(erased.raw_ref,'owner',erased.archive_revision),/RAW_DELETED/);
    }finally{await reader.close();await back.close();await owner.close();await authorityDisk.close();}
  });

  test(`${layout} a frozen current cut excludes a second deletion owner until recovery releases it`,async t=>{
    const path=await fs.mkdtemp(join(tmpdir(),'l5-snapshot-freeze-')),storage=new PosixStorage(join(path,'hot'),{layout}),archive=new RawArchive(storage,320000,()=>at);
    const otherDisk=new PosixStorage(storage.root,{layout}),other=new RawArchive(otherDisk,320000,()=>at);
    t.after(async()=>{await other.close();await otherDisk.close();await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
    const erased=await archive.archive(original('erase after freeze'),trusted),snapshot=await archive.snapshot();
    await withCurrentOwnerDeletions(storage,snapshot.deletion_authority,async()=>{
      await assert.rejects(other.delete(erased.raw_ref,'owner'),/database is locked/);
      assert.deepEqual(await archive.read(erased.raw_ref,'owner',erased.archive_revision),original('erase after freeze').payload);
    });
    await other.delete(erased.raw_ref,'owner');
    await assert.rejects(archive.read(erased.raw_ref,'owner',erased.archive_revision),/RAW_DELETED/);
  });
}
