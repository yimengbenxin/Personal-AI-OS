import {waitForCondition} from './native-run-stream-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TOOL_EXPOSURE} from '../src/capability/scope.ts';
import {AdmissionHooks} from '../src/admission-hooks.ts';
import {CapabilityGateway} from '../src/capability/gateway.ts';
import {RawArchive} from '../src/archive.ts';
import {OutputAuthority} from '../src/output.ts';
import {EVENT_SCHEMA,sha256} from '../src/contracts.ts';
import {RunAdmission,PersonalAIOSRuntime,nativeSubmission} from './native-source-fixture.ts';
import {PosixStorage} from '../src/storage.ts';

const tool=(name:string)=>({type:'function',function:{name,description:name,parameters:{type:'object',properties:{}}}});
const ids={session_id:'session',task_id:'task',turn_id:'first'};
async function fixture(t:test.TestContext){
  const path=await mkdtemp(join(tmpdir(),'model-catalog-')),storage=new PosixStorage(path);
  t.after(async()=>{await storage.close();await rm(path,{recursive:true,force:true});});
  const hooks=new AdmissionHooks(storage,'profile');
  await hooks.reserve('a','session','input');
  await hooks.event({hook:'pre_llm_call',payload:{...ids,input_sha256:sha256('input')}});
  const gateway=new CapabilityGateway(storage,async()=>({action:'allow'}),new Map());
  return {storage,hooks,gateway};
}

test('conversation catalog is frozen across native delegation resume and process restart',async t=>{
  const {storage,hooks,gateway}=await fixture(t);
  const binding={principal_id:'owner',run_id:'run',scope:'owner',invocation:'interactive' as const,
    native:{conversation:true,grant_toolsets:['terminal','file']}};
  const first=gateway.modelTools(binding,[tool('delegate_task'),tool('clarify'),tool('terminal')]);
  const pinned=await hooks.modelCatalog(ids,first,'chat_completions');
  assert.deepEqual(pinned,[tool('delegate_task'),tool('clarify')]);
  await hooks.event({hook:'on_session_end',payload:ids});
  const resume={...ids,turn_id:'resume'};
  await hooks.event({hook:'pre_llm_call',payload:{...resume,input_sha256:sha256('completion'),history_user_sha256:sha256('input')}});
  const restarted=new AdmissionHooks(storage,'profile');
  const fresh=gateway.modelTools(binding,[...first,tool('kanban_list'),tool('execute_code')]);
  assert.deepEqual(await restarted.modelCatalog(resume,fresh,'chat_completions'),pinned);
});

test('execution catalogs retain normal discovery while scope and grants remain authoritative',async t=>{
  const {gateway}=await fixture(t);
  const binding={principal_id:'owner',run_id:'run',scope:'owner',invocation:'interactive' as const,
    native:{conversation:false,grant_toolsets:['terminal']}};
  assert.deepEqual(gateway.modelTools(binding,[tool('terminal'),tool('read_file'),tool('web_search')]),[tool('terminal'),tool('web_search')]);
  assert.deepEqual(gateway.modelTools(binding,[tool('terminal'),tool('web_search'),tool('web_fetch')]),
    [tool('terminal'),tool('web_search'),tool('web_fetch')]);
  assert.deepEqual(gateway.modelTools({...binding,scope:'guest'},[{name:'web_search',input_schema:{}},{name:'memory',input_schema:{}}]),
    [{name:'web_search',input_schema:{}}]);
});

test('unbound public IDs cannot select a conversation catalog',async t=>{
  const {hooks}=await fixture(t);
  await assert.rejects(hooks.modelCatalog({...ids,task_id:'forged'},[tool('delegate_task')],'chat_completions'),/BINDING_REQUIRED/);
});


test('provider mode switch freezes each producer wire independently and restores it on resume',async t=>{
  const {storage,hooks}=await fixture(t);
  const names=['delegate_task',...TOOL_EXPOSURE.bridge_tools];
  const chat=names.map(name=>({...tool(name),producer_extension:{opaque:'chat'}}));
  const anthropic=names.map(name=>({name,description:'native anthropic',input_schema:{type:'object'},cache_control:{type:'ephemeral'}}));
  const responses=names.map(name=>({type:'function',name,description:'native responses',parameters:{type:'object'},strict:false}));
  const pinned=new Map<string,string>();
  for(const [mode,wire] of [['chat_completions',chat],['anthropic_messages',anthropic],['codex_responses',responses]] as const){
    const catalog=await hooks.modelCatalog(ids,[...wire],mode);assert.deepEqual(catalog,wire,mode);
    pinned.set(mode,JSON.stringify(catalog));
  }
  await hooks.event({hook:'on_session_end',payload:ids});
  const resume={...ids,turn_id:'provider-resume'};
  await hooks.event({hook:'pre_llm_call',payload:{...resume,input_sha256:sha256('completion'),history_user_sha256:sha256('input')}});
  const restarted=new AdmissionHooks(storage,'profile');
  for(const [mode,wire] of [['chat_completions',chat],['anthropic_messages',anthropic],['codex_responses',responses]] as const){
    const restored=await restarted.modelCatalog(resume,[tool('clarify')],mode);assert.deepEqual(restored,wire,mode);
    assert.equal(JSON.stringify(restored),pinned.get(mode),'same-mode refresh/resume remains byte stable');
  }
});

test('temporary empty producer catalog neither restores tools nor freezes an empty generation',async t=>{
  const {storage,hooks}=await fixture(t),first=[tool('delegate_task')];
  assert.deepEqual(await hooks.modelCatalog(ids,[],'chat_completions'),[]);
  assert.deepEqual(await hooks.modelCatalog(ids,first,'chat_completions'),first);
  assert.deepEqual(await hooks.modelCatalog(ids,[],'chat_completions'),[]);
  assert.deepEqual(await new AdmissionHooks(storage,'profile').modelCatalog(ids,[tool('clarify')],'chat_completions'),first);
});


test('model RPC requires explicit provider mode and honors a native no-tools request',async t=>{
  let runtime:PersonalAIOSRuntime;t.after(()=>runtime?.close());
  const {storage}=await fixture(t);
  let run={run_id:'model-run',session_id:'session',conversation_session_id:'session',status:'running'};
  const native={create:async(body:{session_id:string})=>(run={...run,session_id:body.session_id,conversation_session_id:body.session_id}),
    status:async()=>run,cancel:async()=>({...run,status:'cancelled'})};
  const admission=new RunAdmission(storage,native,{max_pending_events:4,max_pending_bytes:65536,max_event_age_ms:10000,
    poll_interval_ms:10,native_idempotency_retention_ms:86400000,policy_version:'model-mode'});
  runtime=new PersonalAIOSRuntime({storage,admission,native,archive:new RawArchive(storage,16384),
    output:new OutputAuthority(storage),skill:'fixture',max_read_bytes:16384,devices:[{principal_id:'owner',device_id:'phone',
      device_type:'phone',channel:'fixture',consent_ref:'fixture',route_version:'fixture',output_modes:['text'],token_sha256:sha256('fixture')}]});
  const source=await runtime.authenticate('fixture'),accepted=await runtime.submit({schema_version:EVENT_SCHEMA,event_id:'model-wire',
    device_id:'phone',device_type:'phone',captured_at:new Date().toISOString(),source:{channel:'fixture'},media_type:'text',
    mime:'text/plain;charset=utf-8',representation:'uploaded_original',payload:Buffer.from('read this')},source,'session',true);
  let bound=false;
  await waitForCondition(async()=>bound=Boolean((await admission.getAsync('owner','session',accepted.processed_event.processed_event_id))?.run_id));
  assert.ok(bound);
  const call={session_id:run.session_id,task_id:'model-task',turn_id:'model-turn',tool_call_id:'model-call',api_request_id:'model-request'};
  await admission.observeHook({hook:'pre_llm_call',payload:{...call,input_sha256:sha256(nativeSubmission(native,run.run_id).input)}});
  for(const api_mode of [undefined,'',3,'x'.repeat(65)])
    await assert.rejects(runtime.capabilityModel({...call,api_mode,tools:[]}),/CAPABILITY_MODEL_MODE_REQUIRED/);
  const request=(tools:Record<string,unknown>[])=>runtime.capabilityModel({...call,api_mode:'chat_completions',tools});
  assert.deepEqual((await request([])).tools,[]);
  const first=[tool('delegate_task')];assert.deepEqual((await request(first)).tools,first);
  assert.deepEqual((await request([])).tools,[]);
  assert.deepEqual((await request([tool('clarify')])).tools,first);
});
