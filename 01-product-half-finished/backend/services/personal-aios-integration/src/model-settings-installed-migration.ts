import {check} from './contracts.ts';
import type {ModelSnapshot,ModelRole} from './model-settings-contract.ts';

/** The candidate's own client bundle manifests (collected by the migration CLI with the approval). */
export type BundledWake=Record<'client.apple.wakeword'|'client.glasses.wakeword',{id:string;sha256:string}>;
interface RuntimeResources {
  config:{visual?:{embedding?:{model:string;endpoint:string}};voice_frontend:{region:string}};
  ocr?:{source_file:string;models:Record<string,{model_id:string;path:string;size:number}>};
}
/** Adopt facts emitted by the old consumers and the candidate client bundles; missing evidence cannot select a default. */
export function runtimeModelResources(running:RuntimeResources,wake:BundledWake,embeddingCredential:string):ModelSnapshot {
  const missing:string[]=[],embedding=running.config.visual?.embedding,ocr=running.ocr;
  if(!embedding?.model||!embedding.endpoint)missing.push('owner/visual.embedding');
  for(const part of ['det','cls','rec'])if(!ocr?.source_file||!ocr.models?.[part]?.model_id||
    !ocr.models[part].path||!Number.isSafeInteger(ocr.models[part].size)||ocr.models[part].size<=0)
    missing.push(`executor/executor.ocr.${part}`);
  if(missing.length)throw Object.assign(Error('MODEL_SETTINGS_MIGRATION_EVIDENCE_REQUIRED'),{paths:missing});
  // An existing legacy embedding index is checked against this route by its owner, registerRemoteEmbeddingBaseline.
  const roles:ModelRole[]=[{id:'visual.embedding',profile:'owner',provider_ref:'migration-visual-embedding',
    model_id:embedding!.model,parameters:{dimensions:1024},ordered_fallbacks:[],activation_boundary:'brain_idle'},
    ...['det','cls','rec'].map(part=>({id:`executor.ocr.${part}`,profile:'executor',provider_ref:'migration-ocr-assets',
      model_id:ocr!.models[part]!.model_id,parameters:{},ordered_fallbacks:[],activation_boundary:'brain_idle' as const})),
    ...Object.entries(wake).map(([id,manifest])=>({id,profile:'owner',provider_ref:'candidate-client-wake',model_id:manifest.id,
      parameters:{},ordered_fallbacks:[],activation_boundary:'client_restart' as const}))];
  return {providers:[{id:'migration-visual-embedding',display_name:'运行中的视觉 Embedding',wire_protocol:'dashscope_embedding',
    base_url:embedding!.endpoint,region:running.config.voice_frontend.region,credential_ref:embeddingCredential,catalog_capability:'unavailable'},
    {id:'migration-ocr-assets',display_name:'已安装的电话 OCR',wire_protocol:'local_onnx',base_url:'',credential_ref:null},
    {id:'candidate-client-wake',display_name:'客户端内置唤醒模型',wire_protocol:'local_onnx',base_url:'',credential_ref:null}],roles};
}
