import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {ModelSettingsAuthority} from '../src/model-settings.ts';
import {openModelSettingsEmbedding} from '../src/model-settings-embedding-runtime.ts';
import {localEmbeddingSpace,type LocalEmbeddingConfiguration} from '../src/visual/local-embedding.ts';
import {VisualMemory} from '../src/visual/store.ts';
import type {LocalModelEntry} from '../src/model-settings-local-catalog.ts';

test('restart recovers artifact pin and same label/dimensions changed weights rebuild before ACK',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'embedding-composition-')),visualDirectory=join(directory,'visual');
  const entry=(id:string):Extract<LocalModelEntry,{config:LocalEmbeddingConfiguration}>=>{
    const bytes=Buffer.from(id);writeFileSync(join(directory,id),bytes);
    return {id,display_name:id,kind:'embedding',config:{runtime:'transformers-clip-cpu',python:process.execPath,model_directory:directory,
      artifacts:[{path:id,sha256:createHash('sha256').update(bytes).digest('hex')}],dimensions:1024,space_id:'shared-label',threads:1,timeout_ms:1000}};
  };
  const a=entry('weights-a'),b=entry('weights-b');assert.ok(!('legacy' in a)&&!('legacy' in b));
  const options={environment_id:'fixture',master_key:Buffer.alloc(32,7),local_catalog:()=>({catalog_id:'fixture',models:[a,b]})};
  const authority=ModelSettingsAuthority.open(directory,options),legacy={model:'qwen3-vl-embedding',endpoint:'https://example.test/embedding',region:'cn-beijing',apiKey:'fixture-only'};
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});let block=false;
  const opener=async(config:LocalEmbeddingConfiguration)=>{if(block)await gate;
    return {embeddingSpace:localEmbeddingSpace(config),embedImage:async()=>[1,...Array(1023).fill(0)],embedQuery:async()=>[1,...Array(1023).fill(0)],close:async()=>{}};};
  let runtime=await openModelSettingsEmbedding(authority,visualDirectory,legacy,opener),store:VisualMemory|undefined;
  const attach=async()=>{store=await VisualMemory.open(visualDirectory,{...runtime.provider,describe:async()=>({caption:'fixture',ocr:''})});runtime.attach(store);await setImmediate();};
  const approve=(id:string,revision:number)=>{const actor={principal_id:'owner',device_id:'phone'},draft=authority.draft(actor,{action:'switch_local',expected_revision:revision,local_kind:'embedding',local_target:id});authority.commitDraft(actor,draft.draft_id,`switch-${id}`);};
  try{
    await attach();approve(a.id,0);await authority.activateLocal('embedding',async()=>assert.fail('watch owns activation'));
    assert.equal(store!.embeddingSpaceInfo()!.active.space.id,localEmbeddingSpace(a.config).id);
    await runtime.close();await store!.close();store=undefined;
    runtime=await openModelSettingsEmbedding(authority,visualDirectory,legacy,opener);await attach();
    assert.equal(runtime.provider.embeddingSpace.id,localEmbeddingSpace(a.config).id);
    block=true;approve(b.id,1);const activation=authority.activateLocal('embedding',async()=>assert.fail('watch owns activation'));
    assert.equal(authority.localState('embedding')!.effective.generation,1);
    assert.equal(store!.embeddingSpaceInfo()!.active.space.id,localEmbeddingSpace(a.config).id);
    release();await activation;
    assert.equal(authority.localState('embedding')!.effective.generation,2);
    assert.equal(store!.embeddingSpaceInfo()!.active.space.id,localEmbeddingSpace(b.config).id);
    assert.notEqual(localEmbeddingSpace(a.config).id,localEmbeddingSpace(b.config).id);
  }finally{release();await runtime.close();await store?.close();await authority.stopLocalActivations();authority.close();rmSync(directory,{recursive:true,force:true});}
});

test('hosted settings switch reindexes before ACK, keeps pinned credentials and refreshes key-only generations',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'hosted-embedding-')),visualDirectory=join(directory,'visual');
  const authority=ModelSettingsAuthority.open(directory,{environment_id:'fixture',master_key:Buffer.alloc(32,7)});
  const provider={id:'embedding',display_name:'Embedding',wire_protocol:'dashscope_embedding' as const,
    base_url:'https://embedding.invalid/multimodal',credential_ref:'embedding-key',region:'cn-beijing'};
  const role={id:'visual.embedding',profile:'owner',provider_ref:provider.id,model_id:'model-a',parameters:{dimensions:1024},ordered_fallbacks:[],activation_boundary:'brain_idle' as const};
  authority.bootstrap({providers:[provider],roles:[role]},{'embedding-key':'old-fixture-key'});
  const calls:{model:string;key:string}[]=[];
  const http:typeof fetch=async(_url,options)=>{calls.push({model:JSON.parse(String(options!.body)).model,key:(options!.headers as Record<string,string>).Authorization!});
    return Response.json({output:{embeddings:[{index:0,embedding:[1,...Array(1023).fill(0)]}]}});};
  const runtime=await openModelSettingsEmbedding(authority,visualDirectory,undefined,undefined,http);
  const store=await VisualMemory.open(visualDirectory,{...runtime.provider,describe:async()=>({caption:'fixture',ocr:''})});runtime.attach(store);await setImmediate();
  const actor={principal_id:'owner',device_id:'phone'};
  try{
    await runtime.provider.embedQuery('initial');
    const draft=authority.draft(actor,{expected_revision:1,roles:[{...role,model_id:'model-b'}]});
    authority.commitDraft(actor,draft.draft_id,'hosted-switch');
    assert.equal(authority.localState('embedding')!.effective.generation,0);
    await authority.activateLocal('embedding',async()=>assert.fail('existing runtime owns reindex'));
    assert.equal(authority.localState('embedding')!.effective.generation,2);await setImmediate();
    assert.notEqual(store.embeddingSpaceInfo()!.active.space.id,runtime.provider.embeddingSpace.id);
    const keyDraft=authority.keyDraft(actor,{expected_revision:2,credential_ref:'embedding-key',key:'new-fixture-key'});
    authority.commitDraft(actor,keyDraft.draft_id,'key-switch');
    await authority.activateLocal('embedding',async()=>assert.fail('existing runtime owns reindex'));
    assert.equal(authority.localState('embedding')!.effective.generation,3);
    await runtime.provider.embedQuery('old generation still owns its key');
    assert.deepEqual(calls,[{model:'model-a',key:'Bearer old-fixture-key'},{model:'model-a',key:'Bearer old-fixture-key'}]);
    assert.equal(authority.credential({environment_id:'fixture',profile:'owner',revision:3,
      handle:authority.resolve('fixture','owner','visual.embedding',3).credential_handle!}),'new-fixture-key');
  }finally{await runtime.close();await store.close();await authority.stopLocalActivations();authority.close();rmSync(directory,{recursive:true,force:true});}
});

test('existing local selector can return to the authority hosted route without a catalog publishing step',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'embedding-return-')),visualDirectory=join(directory,'visual');
  const bytes=Buffer.from('fixture');writeFileSync(join(directory,'weights'),bytes);
  const local:LocalModelEntry={id:'local',display_name:'local',kind:'embedding',config:{runtime:'transformers-clip-cpu',python:process.execPath,
    model_directory:directory,artifacts:[{path:'weights',sha256:createHash('sha256').update(bytes).digest('hex')}],dimensions:1024,space_id:'local',threads:1,timeout_ms:1000}};
  const authority=ModelSettingsAuthority.open(directory,{environment_id:'fixture',master_key:Buffer.alloc(32,7),local_catalog:()=>({catalog_id:'fixture',models:[local]})});
  authority.bootstrap({providers:[{id:'remote',display_name:'remote',wire_protocol:'dashscope_embedding',region:'cn-beijing',base_url:'https://embedding.invalid',credential_ref:'key'}],
    roles:[{id:'visual.embedding',profile:'owner',provider_ref:'remote',model_id:'model',parameters:{dimensions:1024},ordered_fallbacks:[],activation_boundary:'brain_idle'}]},{key:'fixture-key'});
  const vector=async()=>[1,...Array(1023).fill(0)],runtime=await openModelSettingsEmbedding(authority,visualDirectory,undefined,
    async config=>({embeddingSpace:localEmbeddingSpace(config),embedImage:vector,embedQuery:vector,close:async()=>{}}));
  const store=await VisualMemory.open(visualDirectory,{...runtime.provider,describe:async()=>({caption:'fixture',ocr:''})});runtime.attach(store);await setImmediate();
  try{
    const actor={principal_id:'owner',device_id:'phone'};
    for(const [target,revision] of [['local',1],['hosted-embedding',2]] as const){
      assert.ok(authority.localCatalog().items.some(item=>item.id===target&&item.switchable));
      const draft=authority.draft(actor,{action:'switch_local',expected_revision:revision,local_kind:'embedding',local_target:target});
      authority.commitDraft(actor,draft.draft_id,`switch-${target}`);
      await authority.activateLocal('embedding',async()=>assert.fail('runtime owns activation'));await setImmediate();
      assert.equal(authority.localState('embedding')!.effective.entry.id,target);
    }
    assert.equal(store.embeddingSpaceInfo()!.active.space.id,runtime.provider.embeddingSpace.id);
  }finally{await runtime.close();await store.close();authority.close();rmSync(directory,{recursive:true,force:true});}
});
