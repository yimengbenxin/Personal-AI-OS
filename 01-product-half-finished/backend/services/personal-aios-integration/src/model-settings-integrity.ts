import {createCipheriv,createHmac,randomBytes} from 'node:crypto';
import {existsSync,lstatSync,readdirSync,readFileSync,unlinkSync,openSync,fsyncSync,closeSync} from 'node:fs';
import {join} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {canonical,ContractError} from './contracts.ts';
import {inTransaction} from './memory/owner-db-entry.ts';
import {inheritedRoute,modelPrivateHosts,modelRoleKey,modelTransportScheme,validateModelEgressProxy,validateModelSnapshot,validateModelUrl,validateModelParameters,type ModelProtocol,type ModelProvider,type ModelRole,type ModelRoute,type ModelSnapshot} from './model-settings-contract.ts';
import {validateProviderParameters} from './model-settings-parameters.ts';
import {mergeRevision,splitRevision} from './model-settings-legacy-record.ts';
import {migrateVoiceSnapshot} from './model-settings-voice-migration.ts';

type Kind='revision'|'draft'|'receipt'|'projection';
const layout:{immutable_directories:Record<string,string>}=JSON.parse(readFileSync(
  new URL('../../../../../integrations/hermes/personal_aios/model-settings-projection-layout.json',import.meta.url),'utf8'));
const NEUTRAL_URL={'https:':'https://quarantined.invalid/v1','wss:':'wss://quarantined.invalid/'};
const providerFields=['id','display_name','wire_protocol','base_url','credential_ref','region','catalog_capability','usage_capability','session_affinity','egress_proxy','models'];
const roleFields=['id','profile','provider_ref','model_id','parameters','ordered_fallbacks','inherit_from','disabled','read_only','activation_boundary'];
// Projection field names that only a credential value uses; key_env names a reference and is checked on its own.
const credentialName=/^(.*[_-])?(api[_-]?key|apikey|secret|password|passwd|access[_-]?token|auth[_-]?token|token|authorization|private[_-]?key|key[_-]?cmd)$/iu;
interface Violation {code:string;path:string}
const failure=(error:unknown,path:string):Violation=>{const value=error as {code?:string;settings_path?:string};
  return {code:value.code?.startsWith('MODEL_SETTINGS_')?value.code:'MODEL_SETTINGS_STORED_OBJECT_INVALID',path:value.settings_path??path};};

/**
 * Security facts of saved settings only: a credential value outside the vault (an unknown field or parameter that could
 * carry one) or a forbidden endpoint. Each provider and route is judged on its own; the offending value becomes a legal
 * neutral one. Consistency between N15's writes and N16's records is not a security fact and is never judged here.
 */
export function neutralizeSnapshot(snapshot:{providers?:unknown;roles?:unknown},allowPrivate=modelPrivateHosts,context:ModelSnapshot={providers:[],roles:[]}):{value:{providers:ModelProvider[];roles:ModelRole[]};violations:Violation[]} {
  const violations:Violation[]=[];
  const valid=(provider:ModelProvider)=>{try{validateModelSnapshot({providers:[provider],roles:[]},allowPrivate);return true;}catch{return false;}};
  const providers=(Array.isArray(snapshot.providers)?snapshot.providers:[]).map((provider:ModelProvider,index:number)=>{
    try{validateModelSnapshot({providers:[provider],roles:[]},allowPrivate);return provider;}
    catch(error){
      const found=failure(error,`/providers/${index}`);violations.push({...found,path:found.path.replace(/^\/providers\/0/u,`/providers/${index}`)});
      // Rebuild from the required facts, then keep each optional field only if it is legal on its own.
      const protocol=modelTransportScheme(provider?.wire_protocol);
      let neutral={id:provider?.id,display_name:typeof provider?.display_name==='string'?provider.display_name:String(provider?.id),
        wire_protocol:provider?.wire_protocol,base_url:provider?.base_url,credential_ref:provider?.credential_ref??null} as ModelProvider;
      if(!valid(neutral))neutral={...neutral,base_url:provider?.wire_protocol==='local_onnx'?'':NEUTRAL_URL[protocol]};
      for(const field of providerFields.filter(field=>!(field in neutral)&&provider&&field in provider))
        if(valid({...neutral,[field]:(provider as unknown as Record<string,unknown>)[field]} as ModelProvider))neutral={...neutral,[field]:(provider as unknown as Record<string,unknown>)[field]};
      return neutral;
    }
  });
  // A draft's payload names roles and providers its snapshot already holds.
  const known=new Map([...context.providers,...providers].map(provider=>[provider.id,provider]));
  const roleMap=new Map([...context.roles,...Array.isArray(snapshot.roles)?snapshot.roles as ModelRole[]:[]]
    .filter(role=>role&&typeof role==='object').map(role=>[modelRoleKey(role),role]));
  // Each parameter is judged on its own, so a smuggled field never costs the route its legal budget or thinking.
  // The protocol is the write contract's own: a fallback's provider, a role's inheritance root (inheritedRoute).
  const routeParameters=(route:ModelRoute|ModelRole,path:string,protocol:()=>ModelProtocol|undefined)=>{
    const value=route?.parameters&&typeof route.parameters==='object'&&!Array.isArray(route.parameters)?route.parameters:{};
    if(value!==route?.parameters)violations.push({code:'MODEL_SETTINGS_PARAMETERS_INVALID',path:`${path}/parameters`});
    return Object.fromEntries(Object.entries(value).filter(([key,item])=>{
      try{if(key==='extra_body')validateProviderParameters(item as Record<string,unknown>,protocol(),`${path}/parameters/extra_body`);
        validateModelParameters({[key]:item});return true;}
      catch(error){violations.push(failure(error,`${path}/parameters/${key}`));return false;}
    }));
  };
  const roles=(Array.isArray(snapshot.roles)?snapshot.roles:[]).map((role:ModelRole,index:number)=>{
    const path=`/roles/${index}`,unknown=Object.keys(role??{}).filter(key=>!roleFields.includes(key));
    if(unknown.length)violations.push({code:'MODEL_SETTINGS_ROLE_INVALID',path:`${path}/${unknown[0]}`});
    const fallbacks=(Array.isArray(role?.ordered_fallbacks)?role.ordered_fallbacks:[]).map((route,item)=>{
      const extra=Object.keys(route).filter(key=>!['provider_ref','model_id','parameters'].includes(key));
      if(extra.length)violations.push({code:'MODEL_SETTINGS_FALLBACK_INVALID',path:`${path}/ordered_fallbacks/${item}/${extra[0]}`});
      return {provider_ref:route.provider_ref,model_id:route.model_id,parameters:routeParameters(route,`${path}/ordered_fallbacks/${item}`,
        ()=>known.get(route.provider_ref)?.wire_protocol)};
    });
    return {...Object.fromEntries(Object.entries(role??{}).filter(([key])=>roleFields.includes(key))),
      parameters:routeParameters(role,path,()=>inheritedRoute(role,roleMap,known).protocol),ordered_fallbacks:fallbacks} as ModelRole;
  });
  return {value:{providers,roles},violations};
}

/** Persisted model settings and their audit boundary have the same owner as revisions; quarantine lives in N16's tables. */
export class ModelSettingsIntegrity {
  private readonly key:Buffer;
  private readonly db:DatabaseSync;
  private readonly now:()=>number;
  private readonly allowPrivate:readonly string[]|undefined;
  constructor(db:DatabaseSync,environment:string,master:Buffer,now:()=>number,allowPrivate?:readonly string[]){
    this.db=db;this.now=now;this.allowPrivate=allowPrivate;
    this.key=createHmac('sha256',master).update(`model-settings-quarantine-v1\n${environment}`).digest();
    db.exec(`CREATE TABLE IF NOT EXISTS model_settings_quarantine(kind TEXT NOT NULL,object_id TEXT NOT NULL,revision INTEGER,
      code TEXT NOT NULL,paths TEXT NOT NULL,nonce TEXT NOT NULL,tag TEXT NOT NULL,ciphertext TEXT NOT NULL,PRIMARY KEY(kind,object_id)) STRICT;
      CREATE TABLE IF NOT EXISTS model_settings_integrity_audit(sequence INTEGER PRIMARY KEY,kind TEXT NOT NULL,object_id TEXT NOT NULL,
      code TEXT NOT NULL,paths TEXT NOT NULL,created_at TEXT NOT NULL) STRICT;`);
    // Shared rows keep a shape N15 parses; only the offending values change, and the original is retained encrypted.
    const check=(snapshot:{providers?:unknown;roles?:unknown},violations:Violation[],context?:ModelSnapshot)=>{
      const result=neutralizeSnapshot(snapshot,this.allowPrivate,context);violations.push(...result.violations);return result.value;};
    for(const row of db.prepare('SELECT revision,body FROM model_revisions').all() as {revision:number;body:string}[]){
      if(this.found('revision',String(row.revision)))continue;
      const base=JSON.parse(row.body),own=db.prepare('SELECT body FROM model_revision_extensions WHERE revision=?').get(row.revision) as {body:string}|undefined;
      const violations:Violation[]=[];
      // A revision N16 wrote is judged as its whole saved view (base and its own N16-only record) and stored split again.
      const merged=own?mergeRevision(base,JSON.parse(own.body)).value:base,snapshot=check(merged.snapshot,violations);
      if(!violations.length)continue;
      const split=own?splitRevision({...merged,snapshot}):{base:{...base,snapshot},extension:undefined};
      inTransaction(db,()=>{this.retain('revision',String(row.revision),row.revision,canonical({base:row.body,extension:own?.body??null}),violations);
        db.prepare('UPDATE model_revisions SET body=? WHERE revision=?').run(canonical(split.base),row.revision);
        if(split.extension)db.prepare('UPDATE model_revision_extensions SET body=? WHERE revision=?').run(canonical(split.extension),row.revision);});
    }
    for(const [kind,table,id] of [['draft','model_drafts','id'],['receipt','model_receipts','rowid']] as const)
      for(const row of db.prepare(`SELECT ${id} object_id,body FROM ${table}`).all() as {object_id:string|number;body:string}[]){
        if(this.found(kind,String(row.object_id)))continue;
        const body=JSON.parse(row.body),violations:Violation[]=[];
        if(kind==='draft'&&body.snapshot){
          const providers=structuredClone(Array.isArray(body.snapshot.providers)?body.snapshot.providers:[]);
          if(Array.isArray(body.payload?.roles)){
            for(const provider of Array.isArray(body.payload.providers)?body.payload.providers:[]){
              const index=providers.findIndex((value:ModelProvider)=>value?.id===provider?.id);
              if(index<0)providers.push(provider);else providers[index]=provider;
            }
            migrateVoiceSnapshot({providers,roles:body.payload.roles});
          }
          migrateVoiceSnapshot(body.snapshot);
        }else if(kind==='receipt')migrateVoiceSnapshot(body);
        for(const holder of kind==='draft'?[body.snapshot,body.payload].filter(Boolean):[body])
          if(holder.providers||holder.roles)Object.assign(holder,check({providers:holder.providers??[],roles:holder.roles??[]},violations,
            {providers:Array.isArray(body.snapshot?.providers)?body.snapshot.providers:[],roles:Array.isArray(body.snapshot?.roles)?body.snapshot.roles:[]}));
        if(!violations.length)continue;
        const revision=Number.isSafeInteger(body?.revision)?body.revision:null;
        inTransaction(db,()=>{this.retain(kind,String(row.object_id),revision,row.body,violations);
          db.prepare(`UPDATE ${table} SET body=? WHERE ${id}=?`).run(canonical(body),row.object_id);});
      }
  }
  private found(kind:Kind,id:string){return !!this.db.prepare('SELECT 1 FROM model_settings_quarantine WHERE kind=? AND object_id=?').get(kind,id);}
  private retain(kind:Kind,id:string,revision:number|null,body:string,violations:Violation[]){
    const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',this.key,nonce);cipher.setAAD(Buffer.from(`${kind}\n${id}`));
    const ciphertext=Buffer.concat([cipher.update(body,'utf8'),cipher.final()]),paths=canonical(violations.map(item=>item.path));
    this.db.prepare('INSERT INTO model_settings_quarantine VALUES(?,?,?,?,?,?,?,?)').run(kind,id,revision,violations[0]!.code,paths,
      nonce.toString('base64'),cipher.getAuthTag().toString('base64'),ciphertext.toString('base64'));
    this.db.prepare('INSERT INTO model_settings_integrity_audit(kind,object_id,code,paths,created_at) VALUES(?,?,?,?,?)').run(kind,id,violations[0]!.code,paths,new Date(this.now()).toISOString());
    this.db.prepare("INSERT INTO meta VALUES('model_integrity_cleanup_pending','1') ON CONFLICT(key) DO UPDATE SET value='1'").run();
  }
  // Plain objects: settings receipts canonicalize read(), and SQLite rows are not plain JSON objects.
  summary(){return this.db.prepare('SELECT kind,object_id,revision,code,paths FROM model_settings_quarantine ORDER BY kind,object_id').all().map(row=>({...row}));}
  /** A projection file's own security facts: no credential value, references only to its declared keys, allowed endpoints. */
  private projectionViolation(body:string):Violation|null {
    let value:any;try{value=JSON.parse(body);}catch{return {code:'MODEL_SETTINGS_PROJECTION_INVALID',path:'/'};}
    if(!value||typeof value!=='object'||!Array.isArray(value.credentials)||!value.config||typeof value.config!=='object')
      return {code:'MODEL_SETTINGS_PROJECTION_INVALID',path:'/'};
    const names=new Set<string>();
    for(const [index,binding] of value.credentials.entries()){
      if(!binding||Object.keys(binding).sort().join()!=='handle,name'||!/^PAIOS_MODEL_KEY_[0-9A-F]{24}$/u.test(binding.name)||
        typeof binding.handle!=='string'||!/^[A-Za-z0-9_.:-]{1,256}$/u.test(binding.handle))
        return {code:'MODEL_SETTINGS_PROJECTION_CREDENTIAL_INVALID',path:`/credentials/${index}`};
      names.add(binding.name);
    }
    // An output schema inside a request body is the owner's data: the parameter contract admits only schema declarations
    // there, and its field names (page_token, password) are never credential names. Every other key is judged by name.
    const visit=(node:unknown,path:string,body?:string):Violation|null=>{
      if(Array.isArray(node)){for(const [index,item] of node.entries()){const found=visit(item,`${path}/${index}`,body===undefined?undefined:`${body}/${index}`);if(found)return found;}return null;}
      if(!node||typeof node!=='object')return null;
      for(const [key,item] of Object.entries(node)){
        const at=`${path}/${key}`;
        if(credentialName.test(key))return {code:'MODEL_SETTINGS_PROJECTION_CREDENTIAL_INVALID',path:at};
        if(['key_env','api_key_env'].includes(key)&&!(typeof item==='string'&&names.has(item)))return {code:'MODEL_SETTINGS_PROJECTION_CREDENTIAL_INVALID',path:at};
        if(['base_url','api','egress_proxy'].includes(key)&&typeof item==='string'&&item){
          try{
            if(key==='egress_proxy')validateModelEgressProxy(item,this.allowPrivate);
            else validateModelUrl(item,this.allowPrivate,item.startsWith('wss:')?'wss:':'https:');
          }catch(error){return failure(error,at);}
        }
        const inner=key==='extra_body'?'':body===undefined?undefined:`${body}/${key}`;
        if(inner==='/response_format/json_schema/schema'||inner==='/text/format/schema')continue;
        const found=visit(item,at,inner);if(found)return found;
      }
      return null;
    };
    return visit(value.config,'/config');
  }
  /**
   * Each projection file is judged on its own facts. A violating file's bytes are retained encrypted and the file is
   * removed (never replaced by a marker); a current file is republished by its group from the authority.
   */
  inspectProjections(directory:string,republish:(group:'brain'|'build')=>void):void {
    const recorded=this.db.prepare("SELECT value FROM meta WHERE key='model_projection_directory'").get() as {value:string}|undefined;
    if(recorded&&recorded.value!==directory)throw new ContractError('MODEL_SETTINGS_PROJECTION_DIRECTORY_CHANGED',409);
    this.db.prepare("INSERT OR IGNORE INTO meta VALUES('model_projection_directory',?)").run(directory);
    if(!existsSync(directory))return;
    const files=['current.json','build-current.json'];
    for(const immutable of Object.values(layout.immutable_directories))if(existsSync(join(directory,immutable)))for(const revision of readdirSync(join(directory,immutable))){
      const dir=join(directory,immutable,revision);if(!/^(0|[1-9][0-9]*)$/u.test(revision)||!lstatSync(dir).isDirectory())continue;
      for(const profile of readdirSync(dir))files.push(`${immutable}/${revision}/${profile}`);
    }
    for(const file of files){
      const path=join(directory,file);if(!existsSync(path)||!lstatSync(path).isFile())continue;
      const body=readFileSync(path,'utf8'),violation=this.projectionViolation(body);if(!violation)continue;
      const immutable=file.includes('/'),group=file==='build-current.json'?'build':'brain';
      const revision=immutable?Number(file.split('/')[1]):Number((this.db.prepare('SELECT effective FROM model_groups WHERE name=?').get(group) as {effective:number}).effective);
      const object=`${file}#${revision}`;
      if(!this.found('projection',object))inTransaction(this.db,()=>this.retain('projection',object,revision,body,[violation]));
      unlinkSync(path);const fd=openSync(join(path,'..'),'r');try{fsyncSync(fd);}finally{closeSync(fd);}
      if(!immutable)republish(group);
    }
  }
  finish():void {
    if(!this.db.prepare("SELECT 1 FROM meta WHERE key='model_integrity_cleanup_pending'").get())return;
    const result=this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as {busy:number};
    // Plaintext may stay in the WAL until the next checkpoint; that never stops startup.
    if(result.busy===0)this.db.prepare("DELETE FROM meta WHERE key='model_integrity_cleanup_pending'").run();
  }
}

/**
 * The upgrade switch rule: only the revision currently running or activating blocks the switch to a new
 * release. Rollback preflight and gateway start never call this: they run degraded and report.
 */
export function quarantineGate(state:{integrity?:{blocked:boolean;objects:unknown[]}}):unknown[] {
  const objects=state.integrity?.objects??[];
  if(state.integrity?.blocked)throw Object.assign(new ContractError('MODEL_SETTINGS_QUARANTINED_CURRENT',409),{objects});
  return objects;
}
