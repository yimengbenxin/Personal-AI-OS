import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PosixStorage} from '../src/storage.ts';
import {RawArchive} from '../src/archive.ts';
import {EVENT_SCHEMA,digest,type RawEvent,type TrustedContext} from '../src/contracts.ts';
import {SEGMENT_DIRECTORY} from '../src/l5-layout.ts';
import {DatabaseSync} from 'node:sqlite';
import {withCurrentOwnerDeletions} from '../src/archive-deletion-authority.ts';

const at='2026-10-01T00:00:00.000Z';
const trusted:TrustedContext={principal_id:'owner',device_id:'glasses',device_type:'glasses',consent_ref:'fixture',channel:'livekit',submission:'observation'};
const original=(name:string):RawEvent=>({schema_version:EVENT_SCHEMA,event_id:name.replaceAll(' ','-'),device_id:'glasses',device_type:'glasses',captured_at:at,
  source:{channel:'livekit'},media_type:'file',mime:'application/octet-stream',representation:'uploaded_original',payload:Buffer.from(name)});

for(const layout of ['files','records'] as const){
  test(`${layout} interrupted descendant deletion recovers and applies to an older snapshot`,async t=>{
    const path=await fs.mkdtemp(join(tmpdir(),'l5-child-recovery-')),storage=new PosixStorage(join(path,'hot'),{layout}),archive=new RawArchive(storage,320000,()=>at);
    t.after(async()=>{await fs.rm(path,{recursive:true,force:true});});
    const root=await archive.archive(original('root'),trusted),other=await archive.archive(original('other'),trusted);
    const child=await (await archive.admitOriginal(original('child'),trusted,{source:'child'},[root.raw_ref])).commit;
    const grandchild=await (await archive.admitOriginal(original('grandchild'),trusted,undefined,[root.raw_ref,child.raw_ref])).commit;
    const waiting=original('waiting child'),waitingRef=`l5:${digest({principal_id:'owner',event_id:waiting.event_id})}`;
    archive.setOriginalDescendants(async(principal,refs)=>principal==='owner'&&refs.includes(root.raw_ref)?[child.raw_ref,grandchild.raw_ref,waitingRef]:[]);
    const snapshot=await archive.snapshot(),restored=join(path,'restored');await fs.cp(snapshot.root,restored,{recursive:true});
    const publish=storage.publishIngressMeta.bind(storage);
    const failure=t.mock.method(storage,'publishIngressMeta',async(...args:Parameters<PosixStorage['publishIngressMeta']>)=>{
      const [namespace,key]=args;
      if(namespace==='owner-deletions'&&key===child.raw_ref.slice(3))throw new Error('interrupted child tombstone');
      return publish(...args);
    });
    await assert.rejects(archive.delete(root.raw_ref,'owner'),/interrupted child tombstone/);failure.mock.restore();
    for(const event of [child,grandchild]){
      await assert.rejects(archive.locate(event.raw_ref,'owner'),/RAW_DELETED/);
      await assert.rejects(archive.read(event.raw_ref,'owner',event.archive_revision),/RAW_DELETED/);
      await assert.rejects(archive.readRecord(event.raw_ref,'owner',event.archive_revision,{proof_only:true}),/RAW_DELETED/);
    }
    await archive.snapshot();
    const back=new PosixStorage(restored,{layout}),reader=new RawArchive(back,320000,()=>at);reader.setAlert(async()=>{});
    await back.recoverPending();await reader.restoreSnapshot(archive);
    for(const event of [root,child,grandchild])await assert.rejects(reader.read(event.raw_ref,'owner',event.archive_revision),/RAW_DELETED/);
    await archive.close();await storage.close();
    const reopened=new PosixStorage(join(path,'hot'),{layout}),recovered=new RawArchive(reopened,320000,()=>at);recovered.setAlert(async()=>{});
    try{
      await reopened.recoverPending();await recovered.recover();
      for(const event of [root,child,grandchild])await assert.rejects(recovered.read(event.raw_ref,'owner',event.archive_revision),/RAW_DELETED/);
      await assert.rejects(reopened.read('original-source-metadata',child.raw_ref.slice(3)),/ENOENT/);
      await assert.rejects(recovered.admitOriginal(waiting,trusted,undefined,[root.raw_ref]),/RAW_DELETED/);
      await assert.rejects(reader.admitOriginal(waiting,trusted,undefined,[root.raw_ref]),/RAW_DELETED/);
      await assert.rejects(recovered.admitOriginal(original('new child'),trusted,undefined,[root.raw_ref]),/RAW_DELETED/);
      assert.deepEqual(await reader.read(other.raw_ref,'owner',other.archive_revision),original('other').payload);
    }finally{await reader.close();await back.close();await recovered.close();await reopened.close();}
  });

  test(`${layout} a child registered during deletion is included before the original-write fence`,async t=>{
    const path=await fs.mkdtemp(join(tmpdir(),'l5-child-race-')),storage=new PosixStorage(join(path,'hot'),{layout}),archive=new RawArchive(storage,320000,()=>at);
    t.after(async()=>{await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
    const root=await archive.archive(original('race root'),trusted),input=original('race child');
    const ref=`l5:${digest({principal_id:'owner',event_id:input.event_id})}`;
    let registered=false;archive.setOriginalDescendants(async()=>registered?[ref]:[]);
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),fence=storage.withOriginalWrite.bind(storage);let pause=true;
    t.mock.method(storage,'withOriginalWrite',async <T,>(work:()=>Promise<T>)=>{
      if(pause){pause=false;entered.resolve();await release.promise;}return fence(work);
    });
    const deleting=archive.delete(root.raw_ref,'owner');await entered.promise;registered=true;
    const child=await (await archive.admitOriginal(input,trusted,undefined,[root.raw_ref])).commit;
    release.resolve();await deleting;
    await assert.rejects(archive.read(child.raw_ref,'owner',child.archive_revision),/RAW_DELETED/);
  });

  test(`${layout} final publication rejects a staged child after another archive forgets its ancestor`,async t=>{
    const path=await fs.mkdtemp(join(tmpdir(),'l5-child-publish-')),storage=new PosixStorage(join(path,'hot'),{layout}),archive=new RawArchive(storage,320000,()=>at);
    const remover=new RawArchive(storage,320000,()=>at);archive.setAlert(async()=>{});
    t.after(async()=>{await fs.rm(path,{recursive:true,force:true});});
    const root=await archive.archive(original('publish root'),trusted),input=original('staged child');
    const ref=`l5:${digest({principal_id:'owner',event_id:input.event_id})}`;
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),read=storage.read.bind(storage);
    const publish=storage.publishIngress.bind(storage);let staged=false,pause=true;
    t.mock.method(storage,'publishIngress',async(...args:Parameters<PosixStorage['publishIngress']>)=>{await publish(...args);staged=true;});
    t.mock.method(storage,'read',async(namespace:string,key:string)=>{
      const bytes=await read(namespace,key);if(staged&&pause&&namespace==='objects'){pause=false;entered.resolve();await release.promise;}return bytes;
    });
    const admitted=await archive.admitOriginal(input,trusted,{source:'child'},[root.raw_ref]);await entered.promise;
    await remover.delete(root.raw_ref,'owner');release.resolve();await assert.rejects(admitted.commit,/RAW_DELETED/);
    await assert.rejects(archive.locate(ref,'owner'),/RAW_REF_NOT_FOUND|ENOENT/);
    await assert.rejects(storage.read('original-source-metadata',ref.slice(3)),/ENOENT/);
    await remover.close();await archive.close();await storage.close();
    const reopened=new PosixStorage(join(path,'hot'),{layout}),recovered=new RawArchive(reopened,320000,()=>at);
    try{await reopened.recoverPending();await recovered.recover();await assert.rejects(recovered.locate(ref,'owner'),/RAW_REF_NOT_FOUND|ENOENT/);}
    finally{await recovered.close();await reopened.close();}
  });

  test(`${layout} a deleted intermediate ancestor blocks a later grandchild`,async t=>{
    const path=await fs.mkdtemp(join(tmpdir(),'l5-grandchild-')),storage=new PosixStorage(join(path,'hot'),{layout}),archive=new RawArchive(storage,320000,()=>at);
    archive.setAlert(async()=>{});
    t.after(async()=>{await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
    const root=await archive.archive(original('live root'),trusted);
    const child=await (await archive.admitOriginal(original('forgotten child'),trusted,undefined,[root.raw_ref])).commit;
    await archive.delete(child.raw_ref,'owner');
    await assert.rejects(archive.admitOriginal(original('late grandchild'),trusted,undefined,[root.raw_ref,child.raw_ref]),/RAW_DELETED/);
    assert.deepEqual(await archive.read(root.raw_ref,'owner',root.archive_revision),original('live root').payload);
  });

  test(`${layout} recoverable trash retains original source metadata`,async t=>{
    const path=await fs.mkdtemp(join(tmpdir(),'l5-trash-metadata-')),storage=new PosixStorage(join(path,'hot'),{layout}),archive=new RawArchive(storage,320000,()=>at);
    t.after(async()=>{await archive.close();await storage.close();await fs.rm(path,{recursive:true,force:true});});
    const metadata={turn_id:'owner-turn'},event=await (await archive.admitOriginal(original('trash with metadata'),trusted,metadata)).commit;
    const trash=await archive.trashMany([event.raw_ref],'owner');
    const saved=JSON.parse(Buffer.from(await storage.read('trash',trash.trash_refs[0]!)).toString());
    assert.deepEqual(saved.source_metadata,metadata);
    await assert.rejects(storage.read('original-source-metadata',event.raw_ref.slice(3)),/ENOENT/);
    delete saved.source_metadata;
    await storage.replace('trash',trash.trash_refs[0]!,Buffer.from(JSON.stringify(saved)));
    await storage.publish('original-source-metadata',event.raw_ref.slice(3),Buffer.from(JSON.stringify(metadata)));
    await archive.recover();
    const recovered=JSON.parse(Buffer.from(await storage.read('trash',trash.trash_refs[0]!)).toString());
    assert.deepEqual(recovered.source_metadata,metadata);
    await assert.rejects(storage.read('original-source-metadata',event.raw_ref.slice(3)),/ENOENT/);
  });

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
