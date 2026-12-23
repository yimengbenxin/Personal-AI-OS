// Also valid JavaScript: release feeds this reader to the running old image's Node stdin.
import {DatabaseSync,backup} from 'node:sqlite';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const root=process.env.PAIOS_APP_ROOT??'/opt/paios';
const source=join(root,'01-product-half-finished/backend/services/personal-aios-integration/src');
const load=name=>import(pathToFileURL(join(source,name)).href);
const requireFact=(value,code)=>{if(!value)throw Error(code);};
function nonsecret(value){
  if(Array.isArray(value))return value.forEach(nonsecret);
  if(value&&typeof value==='object')for(const [key,item] of Object.entries(value)){
    const name=key.replace(/[^a-z]/giu,'').toLowerCase();
    requireFact(!['apikey','xapikey','authorization','password','token','accesstoken','secret','clientsecret'].includes(name),'MODEL_SETTINGS_OBSERVE_SECRET_FIELD');
    nonsecret(item);
  }
}
async function observe(){
  const {loadHostConfiguration}=await load('host-configuration.ts');
  const {ModelSettingsAuthority}=await load('model-settings.ts');
  const {projectModelSettings}=await load('model-settings-projection.ts');
  const {canonical}=await load('contracts.ts');
  const config=await loadHostConfiguration(process.env.PAIOS_PRODUCT_CONFIG??'/etc/paios/cloud.json');
  const declaration=config.model_settings;
  requireFact(declaration&&config.storage_root,'MODEL_SETTINGS_OBSERVE_AUTHORITY_REQUIRED');
  const paths={brain:join(declaration.projection_dir,'current.json'),build:join(declaration.projection_dir,'build-current.json')};
  const bytes=Object.fromEntries(Object.entries(paths).map(([group,path])=>[group,readFileSync(path,'utf8')]));
  const projections=Object.fromEntries(Object.entries(bytes).map(([group,text])=>[group,JSON.parse(text)]));
  const temporary=mkdtempSync(join(tmpdir(),'paios-model-observe-'));
  let db,authority;
  try{
    db=new DatabaseSync(join(config.storage_root,'model-settings/model-settings.sqlite3'),{readOnly:true});
    await backup(db,join(temporary,'model-settings.sqlite3'));
    authority=ModelSettingsAuthority.open(temporary,{environment_id:declaration.environment_id,master_key_file:declaration.master_key_file});
    const expected_revision=authority.read().desired;
    const saved=authority.readRevision(expected_revision),legacy_projections={};
    const adoption=authority.db.prepare("SELECT json_extract(body,'$.desired') revision FROM model_receipts WHERE principal=? AND device=? AND nonce=?")
      .get('owner','deployment-n16-model-migration','n16-runtime-adoption-v1');
    // Pre-N16 code (also after a rollback) runs voice consumers from this config, so report their expanded values.
    const legacy=!existsSync(join(source,'model-settings-migration.ts'));
    for(const group of ['brain','build']){
      const actual=projections[group];
      requireFact(actual.environment_id===authority.environment_id&&actual.group===group,'MODEL_SETTINGS_OBSERVE_PROJECTION_IDENTITY:'+group);
      legacy_projections[group]=projectModelSettings(authority,actual.profile,actual.revision,group);
      requireFact(canonical(legacy_projections[group])===canonical(actual),'MODEL_SETTINGS_OBSERVE_PROJECTION_MISMATCH:'+group);
    }
    if(legacy&&config.voice_frontend&&['dialect','transcription_model'].some(field=>config.voice_frontend[field]===undefined)){
      const {createQwenVoiceResources}=await load('voice/qwen-resources.mjs'),factory=createQwenVoiceResources.toString();
      for(const field of ['dialect','transcription_model'])if(config.voice_frontend[field]===undefined){
        const match=factory.match(new RegExp(String.raw`${field}: configuration\.${field} \?\? '([^']+)'`));
        requireFact(match,'MODEL_SETTINGS_OBSERVE_VOICE_PROTOCOL_UNPROVEN');config.voice_frontend[field]=match[1];
      }
    }
    if(legacy&&config.voice_frontend?.call){const front=config.voice_frontend,call=front.call;
      requireFact(call.dialect!==undefined||call.model===front.model,'MODEL_SETTINGS_OBSERVE_VOICE_PROTOCOL_UNPROVEN');
      call.dialect??=front.dialect;call.transcription_model??=front.transcription_model;
    }
    if(legacy&&config.visual){
      const {parseEmbeddingConfiguration}=await load('visual/models.ts');
      requireFact(config.voice_frontend,'MODEL_SETTINGS_OBSERVE_EMBEDDING_SOURCE_REQUIRED');
      config.visual={...config.visual,embedding:parseEmbeddingConfiguration(config.visual.embedding,{endpoint:config.voice_frontend.endpoint})};
    }
    if(legacy&&config.tts){
      const endpoint=new URL(config.tts.endpoint??config.voice_frontend.endpoint);
      if(!config.tts.endpoint){endpoint.pathname='/api-ws/v1/inference';endpoint.search='';}
      config.tts={...config.tts,endpoint:endpoint.href,key_file:config.tts.key_file??config.voice_frontend.key_file};
    }
    const result={schema:'paios.running-model-settings.v1',consumers:legacy?'legacy':'authority',environment_id:authority.environment_id,expected_revision,
      projections,legacy_projections,snapshot:saved.snapshot,versions:saved.versions,local_states:authority.localStates(),
      ...(adoption?{adoption_revision:Number(adoption.revision)}:{}),
      config:Object.fromEntries((legacy?['voice_frontend','tts','visual','model_settings']:['model_settings'])
        .filter(key=>config[key]!==undefined).map(key=>[key,config[key]]))};
    requireFact(Number(db.prepare('SELECT MAX(revision) revision FROM model_revisions').get().revision)===expected_revision,
      'MODEL_SETTINGS_OBSERVE_SOURCE_CHANGED');
    for(const group of ['brain','build'])requireFact(readFileSync(paths[group],'utf8')===bytes[group],'MODEL_SETTINGS_OBSERVE_SOURCE_CHANGED:'+group);
    nonsecret(result);
    return result;
  }finally{try{authority?.close();db?.close();}finally{rmSync(temporary,{recursive:true,force:true});}}
}
try{console.log(JSON.stringify(await observe()));}
catch(error){console.error(/^MODEL_SETTINGS_OBSERVE_[A-Z_]+(?::(?:brain|build))?$/u.test(error?.message??'')?error.message:'MODEL_SETTINGS_OBSERVE_FAILED');process.exitCode=1;}
