import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {sourceClient,decodeNativeRun,type NativeRun} from './native-source-fixture.ts';
const finalWire=JSON.parse(await readFile(new URL('./fixtures/native-final-response/native-proof.json',import.meta.url),'utf8')) as NativeRun;
const memWire=JSON.parse(await readFile(new URL('./fixtures/native-final-response/source-memory-wire.json',import.meta.url),'utf8')) as NativeRun;

test('actual native version producers share one profile/fixed scope/transcript boundary',()=>{
 const run=decodeNativeRun(finalWire,finalWire.profile_home);assert.equal(run.native_final_response_error,undefined);
 const memory=decodeNativeRun(memWire,memWire.profile_home);assert.equal('memory_receipt_source' in memory,false);
 assert.notEqual(memory.session_id,memory.conversation_session_id);
});
test('legacy/future version, foreign authenticated profile and invalid permission do not become acceptance',()=>{
 for(const wire of [{...finalWire,schema:undefined},{...finalWire,schema:'hermes.run.v3'},null,[]]){
  assert.throws(()=>decodeNativeRun(wire,finalWire.profile_home),/HERMES/);
 }
 assert.throws(()=>decodeNativeRun(finalWire,'/foreign-profile'),/HERMES_NATIVE_RUN_VERSION_OR_SCOPE_INVALID/);
});
test('retired native write and receipt fields are dropped at the wire boundary',()=>{
 for(const key of ['memory_write','memory_receipt_source','native_memory_receipt_error'])
  assert.equal(key in decodeNativeRun({...finalWire,[key]:{}}),false);
 const changed=structuredClone(finalWire);changed.native_final_response!.sha256='0'.repeat(64);
 assert.equal(decodeNativeRun(changed).native_final_response_error,'NATIVE_FINAL_RESPONSE_BINDING_MISMATCH');
});
test('one NativeRun wire boundary rejects status or stop identity drift',()=>{assert.throws(()=>decodeNativeRun(finalWire,undefined,'foreign'),/HERMES_NATIVE_RUN_BINDING_INVALID/);});


test('named care acceptance uses the already selected transcript and preserves actual native identity',async()=>{
 const body={input:'care',instructions:'skill',session_id:'isolated-care'};
 for(const session_id of ['native-tip','isolated-care']){
  let submitted:unknown;
  const run={run_id:'care-run',session_id,conversation_session_id:body.session_id,status:'running'};
  const client=sourceClient({create:async (input:{input:string;instructions:string;session_id:string})=>{submitted=input;return run;},status:async()=>run,cancel:async()=>({...run,status:'cancelled'})});
  const accepted=await client.create(body,'care-key',undefined,{profile:'yimi-care',profile_home:'/fixture/profiles/yimi-care',conversation_session_id:body.session_id});
  assert.deepEqual(submitted,body);assert.equal(accepted.session_id,session_id);
  assert.equal(accepted.conversation_session_id,'isolated-care');assert.equal(accepted.profile_home,'/fixture/profiles/yimi-care');
 }
});
