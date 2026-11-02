/** Release-only JSON-stdin worker. Reuses the registry envelope; never enrolls, scores or verifies. */
import {readFile,open,rename,stat} from 'node:fs/promises';
import {dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {loadRegistryCipher,isSealedRegistry} from '../src/voiceprint/cipher.ts';
import {migrateRegistry} from '../src/voiceprint/registry.ts';

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** One partition serves inspection and the keep-only projection. */
function partition(doc:any,override:boolean){
  if(override){
    if(typeof doc.enabled!=='boolean'||!Array.isArray(doc.failures))throw Error();
    return {keep:{enabled:doc.enabled,expires_at:doc.expires_at,enabled_by_device:doc.enabled_by_device},
      clear:{failures:doc.failures},empty:{failures:[]},counts:{failures:doc.failures.length,settings:3},
      clear_counts:{failures:doc.failures.length}};
  }
  if(!['paios.voiceprint.registry.v1','paios.voiceprint.registry.v2'].includes(doc.schema))throw Error();
  const owner=doc.schema.endsWith('.v1')?{owner:doc.owner}:{owner_sets:doc.owner_sets};
  if(doc.schema.endsWith('.v2')&&!Array.isArray(doc.owner_sets)||!Array.isArray(doc.clusters)||
    !Number.isSafeInteger(doc.next_number)||doc.next_number<1)throw Error();
  // Anonymous clusters can contain the owner's voice (registry.enrollOwner); no durable field proves otherwise.
  const keep={...owner,call_owner:doc.call_owner,learned_owner:doc.learned_owner,conversation_owner:doc.conversation_owner,
    assistant:doc.assistant,clusters:doc.clusters,next_number:doc.next_number,
    face_recognition:doc.face_recognition,face_model_space:doc.face_model_space,face_baseline_space:doc.face_baseline_space,
    recognition_hints:doc.recognition_hints,verified_lines:doc.verified_lines};
  const clear={...doc};for(const key of [...Object.keys(keep),'schema','revision'])delete clear[key];
  return {keep,clear,empty:{},clear_counts:{fields:Object.keys(clear).length},counts:{
    owner_sets:doc.schema.endsWith('.v1')?(doc.owner?1:0):doc.owner_sets.length,
    clusters:(doc.clusters??[]).length,face_people:(doc.face_people??[]).length,
    learned_owner:Object.keys(doc.learned_owner??{}).length,conversation_owner:(doc.conversation_owner??[]).length,
    call_owner:doc.call_owner?1:0,assistant:(doc.assistant??[]).length}};
}
async function install(path:string,body:Uint8Array){
  const info=await stat(path),target=path+'.reset-'+randomUUID(),file=await open(target,'wx',info.mode&0o777);
  try{
    await file.writeFile(body);await file.chmod(info.mode&0o777);
    if(process.getuid?.()===0)await file.chown(info.uid,info.gid);
    await file.sync();
  }finally{await file.close();}
  await rename(target,path);
  const directory=await open(dirname(path),'r');try{await directory.sync();}finally{await directory.close();}
}
let override=false;
try {
  let input='';for await(const part of process.stdin)input+=part;
  const request=JSON.parse(input) as {path:string;key_file:string;apply?:boolean;override?:boolean};
  override=!!request.override;
  const original=await readFile(request.path);
  const cipher=isSealedRegistry(original)?await loadRegistryCipher(request.key_file):undefined;
  const doc=JSON.parse(Buffer.from(cipher?cipher.open(original):original).toString());
  const parts=partition(doc,override);
  if(request.apply){
    const next={...(!override?{schema:doc.schema,revision:doc.revision+1}:{}),...parts.empty,...parts.keep};
    const body=Buffer.from(JSON.stringify(next));
    await install(request.path,cipher?cipher.seal(body):body);
  }
  const {owner,owner_sets,...settings}=parts.keep as any;
  process.stdout.write(JSON.stringify({partition_schema:'paios.rq102.voiceprint-partition.v2',
    counts:parts.counts,clear_counts:parts.clear_counts,...(!override?{metadata:{schema:doc.schema,revision:doc.revision,
    owner_sha256:hash(migrateRegistry(doc).owner_sets)},
    owner_sha256:hash('owner' in parts.keep?owner:owner_sets)}:{}),
    settings_sha256:hash(settings),clear_sha256:hash(parts.clear)})+'\n');
} catch {
  process.stdout.write(JSON.stringify({error:'RESET_VOICEPRINT_FAILED'})+'\n');
  process.exitCode=1;
}
