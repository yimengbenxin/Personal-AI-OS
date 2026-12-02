import {waitForCondition} from './native-run-stream-fixture.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PosixStorage} from '../src/storage.ts';
import {UnifiedIngress} from '../src/ingress.ts';
import {RawArchive} from '../src/archive.ts';

const {RunAdmission}=await import(process.env.PAIOS_U0_NATIVE_FIXTURE_TEST_SOURCE??'./native-source-fixture.ts');
test('a native run id becomes visible only after its public session binding is durable',async()=>{
  const path=await mkdtemp(join(tmpdir(),'public-binding-')),storage=new PosixStorage(path);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),secondStarted=Promise.withResolvers<void>(),
    secondBound=Promise.withResolvers<void>(),publish=storage.publish.bind(storage);
  storage.publish=async(namespace,key,data)=>{
    if(namespace==='admission-hooks'&&JSON.parse(new TextDecoder().decode(data)).kind==='accepted'){
      entered.resolve();await release.promise;
    }
    const saved=await publish(namespace,key,data);
    if(namespace==='run-bindings'&&JSON.parse(new TextDecoder().decode(data)).run_id==='run-2')secondBound.resolve();
    return saved;
  };
  const run={run_id:'run-1',session_id:'compressed-tip',conversation_session_id:'session',status:'running'},laterRun={run_id:'run-2',status:'running'};
  const native={create:async(body:{session_id:string})=>{
    if(body.session_id==='other-session'){secondStarted.resolve();await entered.promise;return laterRun;}
    await secondStarted.promise;return run;
  },
    status:async(id:string)=>id==='run-2'?laterRun:run,cancel:async(id:string)=>({...(id==='run-2'?laterRun:run),status:'cancelled'})};
  const admission=new RunAdmission(storage,native,{max_pending_events:4,max_pending_bytes:1048576,max_event_age_ms:60000,
    poll_interval_ms:5,native_idempotency_retention_ms:60000,policy_version:'fixture'});
  try{
    const ingress=new UnifiedIngress(new RawArchive(storage,1048576));
    const d=await ingress.accept({schema_version:'paios.event.v1',event_id:'binding',device_id:'mac',device_type:'mac',
      captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
      representation:'uploaded_original',payload:Buffer.from('fixture')},{principal_id:'owner',device_id:'mac',device_type:'mac',
      consent_ref:'fixture',channel:'text',submission:'explicit_text'});
    const other=await ingress.accept({schema_version:'paios.event.v1',event_id:'binding-other',device_id:'mac',device_type:'mac',
      captured_at:new Date().toISOString(),source:{channel:'text'},media_type:'text',mime:'text/plain;charset=utf-8',
      representation:'uploaded_original',payload:Buffer.from('fixture other')},{principal_id:'owner',device_id:'mac',device_type:'mac',
      consent_ref:'fixture',channel:'text',submission:'explicit_text'});
    await admission.admit(d,'session','skill');await admission.admit(other,'other-session','skill');await entered.promise;
    assert.equal(admission.get('owner','session',d.processed_event_id)?.run_id,undefined);
    assert.equal((await admission.getAsync('owner','session',d.processed_event_id))?.run_id,undefined);
    assert.equal((await admission.readOnly('owner','session',d.processed_event_id))?.run_id,undefined);
    await secondBound.promise;
    const otherOrder=(await admission.readOnly('owner','other-session',other.processed_event_id))!.run_order!;
    release.resolve();
    await waitForCondition(()=>!(admission.get('owner','session',d.processed_event_id)?.state!=='running'));
    assert.equal(admission.get('owner','session',d.processed_event_id)?.state,'running');
    assert.equal(admission.get('owner','session',d.processed_event_id)?.run_id,'run-1');
    assert.ok(admission.get('owner','session',d.processed_event_id)!.run_order!>otherOrder);
  }finally{release.resolve();await admission.close();await rm(path,{recursive:true,force:true});}
});
