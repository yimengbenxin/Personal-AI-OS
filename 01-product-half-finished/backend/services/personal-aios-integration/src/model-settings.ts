import {randomUUID,createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {canonical,check,sha256,digest} from './contracts.ts';
import {openOwnerDatabase,inTransaction} from './memory/owner-db-entry.ts';
import {ModelVault,loadModelMasterKey,type SealedModelKey} from './model-settings-vault.ts';
import {validateModelSnapshot,validateModelParameters,mergeModelSnapshot,immutableReadOnly,inheritedRoute,effectiveRouteParameters,modelRoleKey,modelSettingsPageLimit,executorModelRoles,type ModelSnapshot,type ModelResolution,type ModelRole,type ModelProvider,type ModelParameters,type SettingsAction,type SettingsDraftRequest} from './model-settings-contract.ts';
import {ModelSettingsIntegrity} from './model-settings-integrity.ts';
import {projectModelSettings} from './model-settings-projection.ts';
import {probeModelConnection} from './model-settings-probe.ts';
import {splitRevision,mergeRevision,extensionInForce,type Invalidated} from './model-settings-legacy-record.ts';
import {fetchModelCatalog} from './model-settings-catalog.ts';
import {modelSettingsPage} from './model-settings-view.ts';
import {migrateStoredVoiceSettings,migrateVoiceSnapshot} from './model-settings-voice-migration.ts';
import {defaultCacheWriteBilling,type ModelUsage,type UsageAttempt} from './model-usage.ts';
import {localModelKinds,localModelPin,localModelInstalled,validateLocalSwitch,type LocalModelKind,type LocalModelEntry,type LocalModelSelection,type LocalModelCatalog} from './model-settings-local-catalog.ts';

interface Actor {principal_id:string;device_id:string}
type Group='brain'|'build';
interface GroupState {desired:number;effective:number;status:'pending'|'applying'|'effective'|'failed';error:string|null}
interface Revision {revision:number;snapshot:ModelSnapshot;versions:Record<string,number>}
interface KeyProbe {provider_ref:string;model_id:string;parameters:ModelParameters}
export interface LocalModelState {
  kind:LocalModelKind;desired:LocalModelSelection;effective:LocalModelSelection;previous?:LocalModelSelection;
  installing?:LocalModelSelection;status:'effective'|'restart_required'|'pending'|'applying'|'failed';error:string|null;
  progress?:{done:number;total:number};
}
export interface LocalActivationContext {
  signal:AbortSignal;current:()=>boolean;progress:(value:{done:number;total:number})=>void;commit:(install:()=>void)=>void;
}
export interface ModelSettingsDraft extends Revision,Actor {
  draft_id:string;environment_id:string;action:SettingsAction;expected_revision:number;change_sha256:string;
  expires_at_ms:number;payload:Record<string,unknown>;preview:Record<string,unknown>;sealed_key?:SealedModelKey;
}
interface Options {
  environment_id:string;master_key?:Buffer;master_key_file?:string;now?:()=>number;allow_private_hosts?:readonly string[];
  activate?:(group:Group,revision:number,authority:ModelSettingsAuthority)=>Promise<void>;
  onAction?:(draft:ModelSettingsDraft)=>void;
  /** Plain-language facts about a saved revision that its consumers report; never a reason to refuse a save. */
  notices?:(revision:number)=>{code:string;text:string}[];
  onEffective?:(group:Group,revision:number,authority:ModelSettingsAuthority)=>void;
  probe?:typeof probeModelConnection;
  probeUsage?:()=>ModelUsage;
  local_catalog?:()=>LocalModelCatalog;
  projection_dir?:string;
}
const DDL=`CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS model_revisions(revision INTEGER PRIMARY KEY,previous INTEGER,body TEXT NOT NULL,actor TEXT NOT NULL,created_at TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS model_revision_extensions(revision INTEGER PRIMARY KEY,body TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS model_groups(name TEXT PRIMARY KEY,desired INTEGER NOT NULL,effective INTEGER NOT NULL,status TEXT NOT NULL,error TEXT) STRICT;
CREATE TABLE IF NOT EXISTS model_activation_leases(name TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(name,revision)) STRICT;
CREATE TABLE IF NOT EXISTS model_projection_publications(name TEXT PRIMARY KEY,revision INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS model_local_state(kind TEXT PRIMARY KEY,body TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS model_drafts(id TEXT PRIMARY KEY,body TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS model_receipts(principal TEXT NOT NULL,device TEXT NOT NULL,nonce TEXT NOT NULL,draft TEXT NOT NULL,fingerprint TEXT,body TEXT NOT NULL,PRIMARY KEY(principal,device,nonce)) STRICT;
CREATE INDEX IF NOT EXISTS model_drafts_expiry ON model_drafts(json_extract(body,'$.expires_at_ms'));
CREATE INDEX IF NOT EXISTS model_revision_draft ON model_revisions(json_extract(actor,'$.draft_id'));
CREATE INDEX IF NOT EXISTS model_receipt_draft ON model_receipts(draft);`;

/** Owns persisted model facts. Native runtimes own inference and ordered fallback execution. */
export class ModelSettingsAuthority {
  public readonly db:DatabaseSync;
  readonly environment_id:string;
  private readonly vault:ModelVault;
  private readonly now:()=>number;
  private readonly options:Options;
  private readonly directory:string;
  private readonly handleKey:Buffer;
  private readonly integrity:ModelSettingsIntegrity;
  private readonly listeners=new Set<()=>void>();
  private readonly activating=new Map<Group,Promise<GroupState>>();
  private readonly localActivating=new Map<LocalModelKind,{controller:AbortController;work:Promise<LocalModelState>}>();
  private constructor(db:DatabaseSync,options:Options,directory:string){
    this.db=db;this.options=options;this.directory=directory;this.environment_id=options.environment_id;this.now=options.now??Date.now;
    const environment=db.prepare("SELECT value FROM meta WHERE key='environment'").get() as {value:string}|undefined;
    check(!environment||environment.value===this.environment_id,'MODEL_SETTINGS_ENVIRONMENT_MISMATCH',503);
    db.prepare("INSERT OR IGNORE INTO meta VALUES('environment',?)").run(this.environment_id);
    const master=options.master_key??loadModelMasterKey(options.master_key_file!);
    this.handleKey=createHmac('sha256',master).update('model-settings-credential-handles-v1').digest();
    this.vault=new ModelVault(db,this.environment_id,master,this.now);
    for(const group of ['brain','build'])db.prepare("INSERT OR IGNORE INTO model_groups VALUES(?,0,0,'effective',NULL)").run(group);
    db.prepare("UPDATE model_groups SET status='pending',error=NULL WHERE status='applying'").run();
    db.prepare(`INSERT OR IGNORE INTO model_projection_publications SELECT name,effective FROM model_groups
      WHERE error='MODEL_SETTINGS_PROJECTION_PUBLISH_FAILED'`).run();
    migrateStoredVoiceSettings(db);
    this.integrity=new ModelSettingsIntegrity(db,this.environment_id,master,this.now,options.allow_private_hosts);
    const projections=options.projection_dir??(db.prepare("SELECT value FROM meta WHERE key='model_projection_directory'").get() as {value:string}|undefined)?.value;
    // A removed current projection is republished from the authority at the group's next publication.
    if(projections)this.integrity.inspectProjections(projections,group=>db.prepare(`INSERT INTO model_projection_publications
      SELECT name,effective FROM model_groups WHERE name=? AND effective>0 ON CONFLICT(name) DO UPDATE SET revision=excluded.revision`).run(group));
    this.integrity.finish();
    if(!this.integrity.summary().length)this.checkpointPendingKeys();
  }
  static open(directory:string,options:Options):ModelSettingsAuthority {
    check(/^[a-z0-9][a-z0-9_.-]{0,127}$/u.test(options.environment_id)&&!!(options.master_key||options.master_key_file),'MODEL_SETTINGS_BOOTSTRAP_INVALID',503);
    const db=openOwnerDatabase(directory,'model-settings.sqlite3',DDL,'paios.model-settings.v1','MODEL_SETTINGS');
    try{return new ModelSettingsAuthority(db,options,directory);}catch(error){db.close();throw error;}
  }
  close():void {if(this.db.isOpen)this.db.close();}
  watch(listener:()=>void):()=>void {this.listeners.add(listener);return ()=>this.listeners.delete(listener);}
  private changed():void {for(const listener of this.listeners)listener();}
  private latest():number {return Number(this.db.prepare('SELECT MAX(revision) revision FROM model_revisions').get()!.revision??0);}
  private revision(revision:number):Revision {
    if(revision===0)return {revision:0,snapshot:{providers:[],roles:[]},versions:{}};
    return this.stored(revision).value;
  }
  /** One revision as N16 reads it: N15's base row plus the N16-only record in force, and what of that record N15 overrode. */
  private stored(revision:number){
    const row=this.db.prepare('SELECT body FROM model_revisions WHERE revision=?').get(revision) as {body:string}|undefined;
    check(row,'MODEL_SETTINGS_REVISION_UNKNOWN',404);
    return mergeRevision(JSON.parse(row.body) as Revision,extensionInForce(this.db,revision));
  }
  /** N16-only parameters that N15 writes have since overridden; reported as differences, never quarantined. */
  overriddenByN15(revision=this.latest()):Invalidated[] {return revision?this.stored(revision).invalidated:[];}
  /** The N15-readable base row and the N16-only extension row of one revision commit together. */
  private insertRevision(value:Revision,previous:number|null,actor:object):void {
    const {base,extension}=splitRevision(value);
    this.db.prepare('INSERT INTO model_revisions VALUES(?,?,?,?,?)').run(value.revision,previous,canonical(base),canonical(actor),new Date(this.now()).toISOString());
    this.db.prepare('INSERT INTO model_revision_extensions VALUES(?,?)').run(value.revision,canonical(extension));
  }
  readRevision(revision:number):Revision {return this.revision(revision);}
  localState(kind:LocalModelKind):LocalModelState|undefined {
    const row=this.db.prepare('SELECT body FROM model_local_state WHERE kind=?').get(kind);return row?JSON.parse(String(row.body)):undefined;
  }
  localStates():LocalModelState[]{return this.db.prepare('SELECT body FROM model_local_state ORDER BY kind').all().map(row=>JSON.parse(String(row.body)));}
  private saveLocal(state:LocalModelState){this.db.prepare('INSERT INTO model_local_state VALUES(?,?) ON CONFLICT(kind) DO UPDATE SET body=excluded.body').run(state.kind,canonical(state));}
  /** Initial identities come from actual pre-existing producers, never from the newly selected candidate. */
  registerLocalBaseline(entry:LocalModelEntry):void {
    if(this.localState(entry.kind))return;const selected={generation:0,entry:structuredClone(entry)};
    this.saveLocal({kind:entry.kind,desired:selected,effective:selected,status:'effective',error:null});
  }
  /** Hosted embedding pins the same authority revision as the generation being reindexed. */
  remoteEmbeddingEntry(revision:number):Extract<LocalModelEntry,{remote:true}> {
    const route=this.resolve(this.environment_id,'owner','visual.embedding',revision);
    check(!route.disabled&&route.provider?.wire_protocol==='dashscope_embedding'&&!route.ordered_fallbacks.length,'LOCAL_EMBEDDING_ROUTE_UNSUPPORTED',409);
    const dimensions=route.parameters.dimensions??1024;
    check(dimensions===1024,'LOCAL_EMBEDDING_DIMENSIONS_UNSUPPORTED',409);
    const space_id=`legacy:${digest({model:route.model_id,endpoint:route.provider.base_url,dimensions})}`;
    return {id:'hosted-embedding',display_name:'云端视觉 Embedding',kind:'embedding',remote:true,
      config:{profile:'owner',role:'visual.embedding',revision,space_id,dimensions}};
  }
  registerRemoteEmbeddingBaseline():void {
    const revision=this.read().groups.brain.effective,entry=this.remoteEmbeddingEntry(revision),state=this.localState('embedding');
    if(!state){this.registerLocalBaseline(entry);return;}
    const route=this.resolve(this.environment_id,'owner','visual.embedding',revision);
    for(const selection of [state.desired,state.effective,state.installing,state.previous]){
      if(selection?.entry.kind!=='embedding'||!('legacy' in selection.entry))continue;
      check(selection.entry.config.model===route.model_id&&selection.entry.config.endpoint===route.provider!.base_url,
        'LOCAL_EMBEDDING_LEGACY_CONFIG_CHANGED',503);
      selection.entry={...entry,config:{...entry.config,space_id:selection.entry.config.space_id,dimensions:selection.entry.config.dimensions}};
    }
    this.saveLocal(state);
  }
  private stageRemoteEmbedding(previous:number,revision:number):void {
    const state=this.localState('embedding');if(!state)return;
    const exists=this.revision(revision).snapshot.roles.some(role=>role.profile==='owner'&&role.id==='visual.embedding');if(!exists)return;
    const facts=(r:number)=>{const route=this.resolve(this.environment_id,'owner','visual.embedding',r);
      return canonical({provider:route.provider,model:route.model_id,parameters:route.parameters,version:route.credential_version,disabled:route.disabled});};
    if(this.revision(previous).snapshot.roles.some(role=>role.profile==='owner'&&role.id==='visual.embedding')&&facts(previous)===facts(revision))return;
    state.desired={generation:revision,entry:this.remoteEmbeddingEntry(revision)};
    state.status='pending';state.error=null;delete state.progress;this.saveLocal(state);
  }
  localSelection(kind:LocalModelKind){return this.localState(kind)?.desired;}
  localCandidates(kind:LocalModelKind):LocalModelSelection[]{
    const state=this.localState(kind);return state?[state.effective,state.installing,state.previous].filter((value):value is LocalModelSelection=>!!value):[];
  }
  localModelCurrent(kind:LocalModelKind,generation:number):boolean {return this.localState(kind)?.desired.generation===generation;}
  private localCatalogEntries():LocalModelCatalog {
    const catalog=this.options.local_catalog?.()??{catalog_id:'settings',models:[]},revision=this.read().groups.brain.effective;
    const role=this.revision(revision).snapshot.roles.find(role=>role.profile==='owner'&&role.id==='visual.embedding');
    if(!this.localState('embedding')||!role||role.disabled)return catalog;
    const remote=this.remoteEmbeddingEntry(revision);
    check(!catalog.models.some(entry=>entry.id===remote.id),'LOCAL_MODEL_CATALOG_ID_RESERVED',409);
    return {...catalog,models:[...catalog.models,remote]};
  }
  localCatalog(request:{offset?:number}={}){
    const catalog=this.localCatalogEntries();
    const models=catalog.models,offset=request.offset??0;
    check(Number.isSafeInteger(offset)&&offset>=0&&offset<=models.length,'MODEL_SETTINGS_PAGE_INVALID');
    return {catalog_id:catalog?.catalog_id??null,items:models.slice(offset,offset+8).map(entry=>({id:entry.id,kind:entry.kind,display_name:entry.display_name,
      installed:localModelInstalled(entry),switchable:true,requires:entry.kind==='voiceprint'?'reenrollment_and_calibration':entry.kind==='embedding'?'reindex':'service_restart'})),next_offset:offset+8<models.length?offset+8:null};
  }
  publicLocalStates(){
    const selection=(value:LocalModelSelection)=>({generation:value.generation,id:value.entry.id,display_name:value.entry.display_name});
    return this.localStates().map(state=>({kind:state.kind,desired:selection(state.desired),effective:selection(state.effective),
      previous:state.previous?selection(state.previous):null,status:state.status,error:state.error,progress:state.progress??null,
      payment_voice_model_pending:state.kind==='voiceprint'&&state.desired.generation!==state.effective.generation}));
  }
  /** The persisted installing generation survives a crash between a derived index switch and its ACK. */
  async activateLocal(kind:LocalModelKind,install:(selection:LocalModelSelection,context:LocalActivationContext)=>Promise<void>):Promise<LocalModelState> {
    const running=this.localActivating.get(kind);if(running)return running.work;
    const state=this.localState(kind);check(state,'LOCAL_MODEL_NOT_CONFIGURED',409);
    if(state.desired.generation===state.effective.generation&&!state.installing)return state;
    const target=structuredClone(state.desired),controller=new AbortController();let committed=false;
    const current=()=>!controller.signal.aborted&&this.localState(kind)?.desired.generation===target.generation;
    const saveProgress=(value:{done:number;total:number})=>{if(!current())return;const next=this.localState(kind)!;
      check(Number.isSafeInteger(value.done)&&Number.isSafeInteger(value.total)&&value.done>=0&&value.done<=value.total,'LOCAL_MODEL_PROGRESS_INVALID');
      next.progress=value;this.saveLocal(next);this.changed();};
    state.installing=target;state.status='applying';state.error=null;delete state.progress;this.saveLocal(state);this.changed();
    const work=(async()=>{
      try{
        await Promise.resolve().then(()=>install(target,{signal:controller.signal,current,progress:saveProgress,commit:apply=>{
          check(current(),'LOCAL_MODEL_ACTIVATION_SUPERSEDED',409);
          inTransaction(this.db,()=>{const next=this.localState(kind)!;apply();
            if(next.effective.generation!==target.generation)next.previous=next.effective;
            next.effective=target;delete next.installing;delete next.progress;next.status='effective';next.error=null;this.saveLocal(next);});committed=true;
        }}));
        check(committed,'LOCAL_MODEL_ACK_REQUIRED',503);
        if(this.promoteKeys())this.checkpointPendingKeys();
      }catch(error){
        const next=this.localState(kind)!;
        if(next.desired.generation===target.generation){next.status='failed';next.error=(error as {code?:string}).code?.match(/^(?:LOCAL_MODEL|LOCAL_EMBEDDING|VISUAL_EMBEDDING|SPEECH_MODEL)_[A-Z_]+$/u)?.[0]??'LOCAL_MODEL_ACTIVATION_FAILED';this.saveLocal(next);}
      }finally{this.localActivating.delete(kind);this.changed();}
      return this.localState(kind)!;
    })();this.localActivating.set(kind,{controller,work});return work;
  }
  async stopLocalActivations():Promise<void>{for(const value of this.localActivating.values())value.controller.abort();await Promise.all([...this.localActivating.values()].map(value=>value.work));}
  private versions(snapshot:ModelSnapshot,preferred:Record<string,number>={}):Record<string,number> {
    return Object.fromEntries(snapshot.providers.filter(p=>p.credential_ref!==null).map(p=>[p.credential_ref!,preferred[p.credential_ref!]??this.vault.version(p.credential_ref!)??0]));
  }
  private keyDrafts():ModelSettingsDraft[] {
    return (this.db.prepare(`SELECT d.body FROM model_drafts d JOIN model_revisions r
      ON json_extract(r.actor,'$.draft_id')=d.id ORDER BY r.revision DESC`).all() as {body:string}[])
      .map(row=>JSON.parse(row.body) as ModelSettingsDraft).filter(draft=>!!draft.sealed_key);
  }
  private staged(ref:string,version:number,revision:number):SealedModelKey|undefined {
    return this.keyDrafts().find(draft=>draft.revision<=revision&&draft.sealed_key!.ref===ref&&draft.sealed_key!.version===version)?.sealed_key;
  }
  credentialConfigured(ref:string,version:number,revision:number):boolean {
    return version>0&&(this.vault.version(ref)===version||!!this.staged(ref,version,revision));
  }
  private groupFacts(value:Revision,group:Group) {
    const roles=value.snapshot.roles.filter(role=>role.activation_boundary===(group==='brain'?'brain_idle':'build_idle'));
    const inherited=new Map<string,ModelRole>(),roleMap=new Map(value.snapshot.roles.map(role=>[modelRoleKey(role),role])),
      providersMap=new Map(value.snapshot.providers.map(provider=>[provider.id,provider]));
    const refs=new Set(roles.flatMap(role=>{
      const {root,chain}=inheritedRoute(role,roleMap,providersMap);
      for(const parent of chain.slice(1))inherited.set(modelRoleKey(parent),parent);
      return chain.some(route=>route.disabled)?[]:[root.provider_ref,...root.ordered_fallbacks.map(route=>route.provider_ref)];}));
    const providers=value.snapshot.providers.filter(provider=>refs.has(provider.id));
    const versions=Object.fromEntries(providers.filter(provider=>provider.credential_ref!==null).map(provider=>[provider.credential_ref!,value.versions[provider.credential_ref!]]));
    return {roles,inherited:[...inherited.values()],providers,versions};
  }
  /** Effective and possibly installed generations retain their keys until a replacement ACK. */
  private promoteKeys():boolean {
    const latest=this.revision(this.latest());let changed=false;
    const retained=this.db.prepare(`SELECT name,effective AS revision FROM model_groups
      UNION SELECT CASE WHEN name LIKE 'video:%' THEN 'brain' ELSE name END AS name,revision FROM model_activation_leases`).all() as {name:Group;revision:number}[];
    for(const state of this.localStates())for(const selection of [state.effective,state.installing,state.previous])
      if(selection?.entry.kind==='embedding'&&'remote' in selection.entry)retained.push({name:'brain',revision:selection.entry.config.revision});
    const uses=(ref:string,version:number)=>retained.some(group=>this.groupFacts(this.revision(group.revision),group.name).versions[ref]===version);
    for(const draft of this.keyDrafts()){
      const key=draft.sealed_key!,desired=latest.versions[key.ref]===key.version;
      if(!desired&&uses(key.ref,key.version))continue;
      if(desired&&retained.some(group=>{const version=this.groupFacts(this.revision(group.revision),group.name).versions[key.ref];
        return version!==undefined&&version!==key.version;}))continue;
      if(desired&&this.vault.version(key.ref)!==key.version)this.vault.save(key);
      for(const row of this.db.prepare('SELECT id,body FROM model_drafts').all() as {id:string;body:string}[]){
        const candidate=JSON.parse(row.body) as ModelSettingsDraft;
        if(candidate.sealed_key?.ref===key.ref&&candidate.sealed_key.version<=key.version&&
          (!uses(key.ref,candidate.sealed_key.version)||this.vault.version(key.ref)===candidate.sealed_key.version)){delete candidate.sealed_key;
          this.db.prepare('UPDATE model_drafts SET body=? WHERE id=?').run(canonical(candidate),row.id);changed=true;}
      }
    }
    if(changed)this.db.prepare("INSERT INTO meta VALUES('keys_cleanup_pending','1') ON CONFLICT(key) DO UPDATE SET value='1'").run();
    return changed;
  }
  /** A checkpoint is cleanup after a durable key mutation, never the mutation's commit point. */
  checkpointPendingKeys():boolean {
    inTransaction(this.db,()=>{
      // Revision retention also protects effective and uncertain activation leases, and Mac authorization replay.
      const removed=this.db.prepare(`DELETE FROM model_drafts WHERE json_extract(body,'$.expires_at_ms')<=?
        AND NOT EXISTS(SELECT 1 FROM model_revisions WHERE json_extract(actor,'$.draft_id')=model_drafts.id)
        AND NOT EXISTS(SELECT 1 FROM model_receipts WHERE draft=model_drafts.id)`).run(this.now());
      if(removed.changes>0)this.db.prepare("INSERT INTO meta VALUES('keys_cleanup_pending','1') ON CONFLICT(key) DO UPDATE SET value='1'").run();
    });
    if(!this.db.prepare("SELECT 1 FROM meta WHERE key='keys_cleanup_pending'").get())return true;
    try{
      const result=this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as {busy:number};
      if(result.busy!==0)return false;
      this.db.prepare("DELETE FROM meta WHERE key='keys_cleanup_pending'").run();this.changed();return true;
    }catch{return false;}
  }
  /** Called only for an explicitly supplied deployment import, once. Never reads old runtime defaults. */
  bootstrap(snapshot:ModelSnapshot,keys:Record<string,string>={}):void {
    snapshot=structuredClone(snapshot);migrateVoiceSnapshot(snapshot);
    check(this.latest()===0,'MODEL_SETTINGS_ALREADY_IMPORTED',409);validateModelSnapshot(snapshot,this.options.allow_private_hosts);
    inTransaction(this.db,()=>{
      for(const [ref,key] of Object.entries(keys)){check(snapshot.providers.some(p=>p.credential_ref===ref),'MODEL_SETTINGS_CREDENTIAL_UNKNOWN');this.vault.save(this.vault.seal(ref,key));}
      const body:Revision={revision:1,snapshot:structuredClone(snapshot),versions:this.versions(snapshot)};
      this.insertRevision(body,null,{source:'explicit_import'});
      for(const group of ['brain','build'])this.db.prepare("UPDATE model_groups SET desired=1,effective=1,status='effective',error=NULL WHERE name=?").run(group);
      for(const [index] of snapshot.providers.entries())modelSettingsPage(this,undefined,{revision:1,offset:index});
    });this.changed();
  }
  notices(revision=this.read().desired){return this.options.notices?.(revision)??[];}
  read(){
    const desired=this.latest(),current=desired?this.revision(desired):undefined;
    const cleanupPending=!!this.db.prepare("SELECT 1 FROM meta WHERE key='keys_cleanup_pending'").get();
    const groups=Object.fromEntries(this.db.prepare('SELECT * FROM model_groups').all().map(row=>{
      return [row.name,{desired:row.desired,effective:row.effective,status:row.status,
        error:row.error??(cleanupPending?'MODEL_SETTINGS_VAULT_CLEANUP_FAILED':null)}];
    })) as Record<Group,GroupState>;
    const refs=new Set([...(current?.snapshot.providers??[]).flatMap(provider=>provider.credential_ref?[provider.credential_ref]:[]),...Object.keys(current?.versions??{})]);
    const credentials=Object.fromEntries([...refs].map(ref=>[ref,this.vault.projection(ref,this.staged(ref,current!.versions[ref]??0,desired))]));
    const locals=this.publicLocalStates();
    // Only the upgrade switch reads this: a quarantined value in the revision production runs or is activating.
    const quarantine=this.integrity.summary(),running=new Set([desired,...Object.values(groups).flatMap(group=>[group.desired,group.effective])]);
    const blocked=quarantine.some(item=>item.kind==='revision'&&running.has(Number(item.revision)));
    return {environment_id:this.environment_id,desired,groups,providers:current?.snapshot.providers??[],roles:current?.snapshot.roles??[],credentials,
      ...(quarantine.length?{integrity:{status:'quarantined' as const,blocked,objects:quarantine}}:{}),...(locals.length?{local_models:locals}:{})};
  }
  resolve(environment:string,profile:string,roleId:string,revision:number,draft?:Revision,probe?:KeyProbe):ModelResolution {
    check(environment===this.environment_id,'MODEL_SETTINGS_ENVIRONMENT_MISMATCH',403);
    const value=draft??this.revision(revision),roles=value.snapshot.roles;
    const role:ModelRole|undefined=probe?{id:roleId,profile,...probe,ordered_fallbacks:[],activation_boundary:'brain_idle'}:
      roles.find(role=>role.profile===profile&&role.id===roleId);check(role,'MODEL_SETTINGS_ROLE_UNKNOWN',404);
    const {root:resolved,chain}=inheritedRoute(role,new Map(roles.map(item=>[modelRoleKey(item),item])),
      new Map(value.snapshot.providers.map(provider=>[provider.id,provider]))),disabled=chain.some(role=>role.disabled===true);
    const parameters=effectiveRouteParameters(role);
    const credential=(ref:string|null)=>{
      if(ref===null)return {};const credential_version=value.versions[ref]??0;
      return {credential_version,credential_handle:createHmac('sha256',this.handleKey).update(canonical({environment_id:environment,profile,revision,ref,version:credential_version})).digest('base64url')};
    };
    if(disabled)return {environment_id:environment,profile,role:roleId,revision,disabled:true,parameters,ordered_fallbacks:[]};
    const provider=value.snapshot.providers.find(p=>p.id===resolved.provider_ref)!;
    const realtime=provider.wire_protocol==='dashscope_realtime'?provider.models?.find(model=>model.id===resolved.model_id):undefined;
    if(provider.wire_protocol==='dashscope_realtime')check(realtime?.dialect,'MODEL_SETTINGS_PROVIDER_INVALID');
    const ordered_fallbacks=resolved.ordered_fallbacks.map(route=>{const provider=value.snapshot.providers.find(p=>p.id===route.provider_ref)!;
      return {...route,parameters:effectiveRouteParameters(role,route),provider,...credential(provider.credential_ref)};});
    return {environment_id:environment,profile,role:roleId,revision,disabled:false,provider,model_id:resolved.model_id!,parameters,...credential(provider.credential_ref),ordered_fallbacks,
      ...(realtime?{dialect:realtime.dialect,...(realtime.transcription_model?{transcription_model:realtime.transcription_model}:{})}:{})};
  }
  credential(input:{environment_id:string;profile:string;revision:number;handle:string}):string {
    check(input.environment_id===this.environment_id,'MODEL_SETTINGS_ENVIRONMENT_MISMATCH',403);
    const value=this.revision(input.revision);
    const routes=value.snapshot.roles.filter(role=>role.profile===input.profile&&!role.disabled).flatMap(role=>{
      const result=this.resolve(input.environment_id,input.profile,role.id,input.revision);return [result,...result.ordered_fallbacks];});
    const route=routes.find(route=>route.credential_handle===input.handle);check(route&&route.provider?.credential_ref,'MODEL_SETTINGS_CREDENTIAL_SCOPE_DENIED',403);
    return this.vault.reveal(route.provider.credential_ref,route.credential_version!,this.staged(route.provider.credential_ref,route.credential_version!,input.revision));
  }
  /** Capture one effective generation for model gateways; no persisted projection is rewritten. */
  effectiveRoutes(profile:string,group:'brain'|'build'){
    check(typeof profile==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(profile),'MODEL_SETTINGS_PROFILE_INVALID');
    check(group==='brain'||group==='build','MODEL_SETTINGS_GROUP_INVALID');
    const revision=this.read().groups[group].effective,value=this.revision(revision);
    const roles=value.snapshot.roles.filter(role=>role.profile===profile&&
      role.activation_boundary===(group==='brain'?'brain_idle':'build_idle')).map(role=>{
      const route=this.resolve(this.environment_id,profile,role.id,revision);
      const handle=(route_index:number)=>({environment_id:this.environment_id,profile,role:role.id,revision,route_index});
      return {...route,...(route.disabled?{}:{route_handle:handle(0)}),
        ordered_fallbacks:route.ordered_fallbacks.map((fallback,index)=>({...fallback,route_handle:handle(index+1)}))};
    });
    check(roles.length>0,'MODEL_SETTINGS_PROFILE_UNKNOWN',404);
    return {environment_id:this.environment_id,profile,group,revision,roles};
  }
  /** Service-only task snapshot. Credentials stay handles; pending generations never reach a task. */
  executorModels(tier:'fast'|'thorough'){
    const revision=this.read().groups.brain.effective,profile='executor',value=this.revision(revision);
    const roles=Object.fromEntries(executorModelRoles.map(name=>{
      const id=tier==='thorough'?'executor.thorough':`executor.fast.${name}`;
      const role=value.snapshot.roles.find(role=>role.profile===profile&&role.id===id);
      check(role&&!role.read_only&&role.activation_boundary==='brain_idle','MODEL_SETTINGS_EXECUTOR_UPGRADE_REQUIRED',409);
      const route=this.resolve(this.environment_id,profile,id,revision);
      check(!route.disabled&&route.provider?.wire_protocol==='chat_completions'&&!route.ordered_fallbacks.length,
        'MODEL_SETTINGS_EXECUTOR_ROUTE_UNSUPPORTED',409);
      check(route.credential_handle&&route.credential_version&&route.provider.credential_ref&&
        this.credentialConfigured(route.provider.credential_ref,route.credential_version,revision),'MODEL_SETTINGS_EXECUTOR_CREDENTIAL_REQUIRED',409);
      return [name,{provider:route.provider,model_id:route.model_id!,parameters:route.parameters,
        credential_handle:route.credential_handle,credential_version:route.credential_version}];
    }));
    const ocr=Object.fromEntries(['det','cls','rec'].map(part=>{
      const id=`executor.ocr.${part}`,role=value.snapshot.roles.find(role=>role.profile===profile&&role.id===id);
      check(role&&!role.read_only&&role.activation_boundary==='brain_idle','MODEL_SETTINGS_EXECUTOR_OCR_UPGRADE_REQUIRED',409);
      const route=this.resolve(this.environment_id,profile,id,revision);
      check(!route.disabled&&route.provider?.wire_protocol==='local_onnx'&&!route.ordered_fallbacks.length&&
        !!route.model_id&&!/[\\/]/u.test(route.model_id)&&route.model_id.endsWith('.onnx'),
        'MODEL_SETTINGS_EXECUTOR_OCR_UNSUPPORTED',409);
      return [part,{provider:route.provider,model_id:route.model_id!}];
    }));
    return {environment_id:this.environment_id,profile,revision,roles,ocr};
  }
  retainVideoRoute(id:string,revision:number):void {
    check(id.length>0&&id.length<=256,'MODEL_SETTINGS_VIDEO_SESSION_INVALID');
    this.resolve(this.environment_id,'owner','video.generate',revision);
    this.db.prepare('INSERT OR IGNORE INTO model_activation_leases VALUES(?,?)').run(`video:${id}`,revision);
  }
  releaseVideoRoute(id:string):void {
    this.db.prepare('DELETE FROM model_activation_leases WHERE name=?').run(`video:${id}`);
    if(this.promoteKeys())this.checkpointPendingKeys();
  }
  /** Controlled adoption takes the running consumer's choices, never its old read-only mirror. */
  executorSettingsDraft(source:Actor,expected_revision:number,actual?:ModelSnapshot){
    check(expected_revision===this.latest(),'MODEL_SETTINGS_REVISION_CONFLICT',409);
    check(actual,'MODEL_SETTINGS_ACTUAL_SOURCE_REQUIRED',409);
    const current=this.revision(expected_revision),snapshot=structuredClone(current.snapshot);
    const ids=new Set(['executor.thorough',...executorModelRoles.map(name=>`executor.fast.${name}`)]);
    check(actual.roles.length===ids.size&&actual.roles.every(role=>role.profile==='executor'&&ids.has(role.id)),
      'MODEL_SETTINGS_EXECUTOR_ROLES_REQUIRED',409);
    const roles=structuredClone(actual.roles);
    for(const role of roles){
      delete role.read_only;role.activation_boundary='brain_idle';
      check(!role.disabled&&!role.inherit_from&&!role.ordered_fallbacks.length,'MODEL_SETTINGS_EXECUTOR_ROUTE_UNSUPPORTED',409);
    }
    for(const provider of actual.providers){
      check(roles.some(role=>role.provider_ref===provider.id),'MODEL_SETTINGS_ACTUAL_SOURCE_INVALID',409);
      const prior=snapshot.providers.find(value=>value.id===provider.id);
      check(!prior||canonical(prior)===canonical(provider),'MODEL_SETTINGS_ACTUAL_PROVIDER_CONFLICT',409);
      if(!prior)snapshot.providers.push(structuredClone(provider));
    }
    snapshot.roles=[...snapshot.roles.filter(role=>role.profile!=='executor'||!ids.has(role.id)),...roles];
    validateModelSnapshot(snapshot,this.options.allow_private_hosts);
    return this.saveDraft(source,'commit',{expected_revision,change_summary:'采用运行中的手机模型与凭据引用'},snapshot,this.versions(snapshot,current.versions));
  }
  draft(source:Actor,request:SettingsDraftRequest){
    check(Number.isSafeInteger(request.expected_revision)&&request.expected_revision===this.latest(),'MODEL_SETTINGS_REVISION_CONFLICT',409);
    const action=request.action??'commit',current=this.revision(request.expected_revision);
    let snapshot=current.snapshot,versions=current.versions,payload:object=request;
    if(action==='commit'){
      check(request.providers||request.roles,'MODEL_SETTINGS_SNAPSHOT_REQUIRED');
      snapshot=mergeModelSnapshot(current.snapshot,request);
      validateModelSnapshot(snapshot,this.options.allow_private_hosts);immutableReadOnly(current.snapshot,snapshot);versions=this.versions(snapshot,current.versions);
    }else if(action==='undo'){
      check(Number.isSafeInteger(request.revision),'MODEL_SETTINGS_REVISION_UNKNOWN');const target=this.revision(request.revision!);
      snapshot=target.snapshot;versions=target.versions;this.requireKeys(snapshot,versions,undefined,request.revision!);
    }else if(action==='switch_local'){
      check(localModelKinds.includes(request.local_kind!),'LOCAL_MODEL_KIND_INVALID');
      const state=this.localState(request.local_kind!);check(state,'LOCAL_MODEL_NOT_CONFIGURED',409);
      const catalog=this.localCatalogEntries(),retained=request.local_target==='previous'||request.local_target==='effective';
      const entry=request.local_target==='previous'?state.previous?.entry:request.local_target==='effective'?state.effective.entry:
        catalog?.models.find(entry=>entry.id===request.local_target&&entry.kind===request.local_kind);
      check(entry,'LOCAL_MODEL_NOT_IN_CATALOG',409);validateLocalSwitch(state.effective.entry,entry);
      check(localModelPin(entry)!==localModelPin(state.desired.entry),'LOCAL_MODEL_ALREADY_SELECTED',409);
      payload={action,expected_revision:request.expected_revision,local_kind:request.local_kind,local_target:request.local_target,
        local_entry:entry,local_pin:localModelPin(entry),local_catalog_id:retained?null:catalog!.catalog_id,
        change_summary:request.change_summary??`local ${request.local_kind}: ${state.effective.entry.display_name} → ${entry.display_name}`};
    }else if(action==='authorize_mac')check(typeof request.device_id==='string'&&typeof request.public_x963_b64==='string','MODEL_SETTINGS_MAC_KEY_REQUIRED');
    else if(action==='pause'){
      check(typeof request.pause_on_limit==='boolean','MODEL_SETTINGS_BUDGET_INVALID');
      check(request.owner_reserve_cny===undefined||Number.isFinite(request.owner_reserve_cny)&&request.owner_reserve_cny>=1&&Number.isSafeInteger(Math.round(request.owner_reserve_cny*1_000_000)),'MODEL_SETTINGS_RESERVE_INVALID');
    }else check(action==='resume','MODEL_SETTINGS_ACTION_INVALID');
    return this.saveDraft(source,action,payload,snapshot,versions);
  }
  keyDraft(source:Actor,request:{expected_revision:number;credential_ref:string;key:string;provider?:ModelProvider;probe?:KeyProbe;role?:ModelRole}){
    check(request.expected_revision===this.latest(),'MODEL_SETTINGS_REVISION_CONFLICT',409);const current=this.revision(request.expected_revision);
    check(typeof request.credential_ref==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(request.credential_ref),'MODEL_SETTINGS_CREDENTIAL_UNKNOWN');
    let provider=request.provider;
    if(provider&&!current.snapshot.providers.some(value=>value.id===provider!.id)){
      let egress:Record<string,string>={};
      try{egress=JSON.parse(readFileSync(join(this.directory,'egress.json'),'utf8')) as Record<string,string>;}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      const host=URL.parse(provider.base_url)?.hostname??'',proxy=Object.hasOwn(egress,host)?egress[host]:undefined;
      if(proxy!==undefined)provider={...provider,egress_proxy:proxy};
    }
    const snapshot=provider||request.role?mergeModelSnapshot(current.snapshot,{...(provider?{providers:[provider]}:{}),...(request.role?{roles:[request.role]}:{})}):current.snapshot;
    if(provider||request.role){validateModelSnapshot(snapshot,this.options.allow_private_hosts);immutableReadOnly(current.snapshot,snapshot);}
    if(request.role)check(request.probe&&request.role.id==='call.voice'&&request.role.profile==='owner'&&!request.role.disabled&&
      request.role.provider_ref===request.probe.provider_ref&&request.role.model_id===request.probe.model_id&&
      canonical(request.role.parameters)===canonical(request.probe.parameters),'MODEL_SETTINGS_PROBE_INVALID');
    if(request.probe){
      const provider=snapshot.providers.find(value=>value.id===request.probe!.provider_ref);
      check(provider?.credential_ref===request.credential_ref&&typeof request.probe.model_id==='string'&&request.probe.model_id.length>0&&request.probe.model_id.length<=200,'MODEL_SETTINGS_PROBE_INVALID');
      validateModelParameters(request.probe.parameters);
    }
    return inTransaction(this.db,()=>{
      const sealed=this.vault.seal(request.credential_ref,request.key),versions={...this.versions(snapshot,current.versions),[request.credential_ref]:sealed.version};
      return this.saveDraft(source,'set_key',{expected_revision:request.expected_revision,credential_ref:request.credential_ref,
        ...(provider?{provider}:{}),...(request.probe?{probe:request.probe}:{}),...(request.role?{role:request.role}:{})},snapshot,versions,sealed);
    });
  }
  private saveDraft(source:Actor,action:SettingsAction,payload:object,snapshot:ModelSnapshot,versions:Record<string,number>,sealed_key?:SealedModelKey){
    const draft:ModelSettingsDraft={...source,environment_id:this.environment_id,draft_id:randomUUID(),action,expected_revision:this.latest(),revision:this.latest()+1,
      snapshot:structuredClone(snapshot),versions:{...versions},payload:structuredClone(payload) as Record<string,unknown>,expires_at_ms:this.now()+300_000,
      change_sha256:sha256(canonical({action,payload,snapshot,versions,...(sealed_key?{key:{ref:sealed_key.ref,version:sealed_key.version,ciphertext:sealed_key.ciphertext}}:{})})),
      preview:{change_summary:(payload as SettingsDraftRequest).change_summary??action,provider_count:snapshot.providers.length,role_count:snapshot.roles.length,
        ...(action==='switch_local'?{local_kind:(payload as SettingsDraftRequest).local_kind,local_target:(payload as SettingsDraftRequest).local_target,
          local_model:{id:(payload as {local_entry:LocalModelEntry}).local_entry.id,display_name:(payload as {local_entry:LocalModelEntry}).local_entry.display_name,pin:(payload as {local_pin:string}).local_pin},
          requires:(payload as SettingsDraftRequest).local_kind==='embedding'?'reindex':(payload as SettingsDraftRequest).local_kind==='voiceprint'?'service_restart_then_reenrollment_and_calibration':'service_restart'}:{}),
        ...(sealed_key?{key:{credential_ref:sealed_key.ref,configured:true,last4:sealed_key.last4}}:{})},...(sealed_key?{sealed_key}:{})};
    return inTransaction(this.db,()=>{
      this.db.prepare('INSERT INTO model_drafts VALUES(?,?)').run(draft.draft_id,canonical(draft));
      const previous=this.revision(draft.expected_revision).snapshot.providers;
      const changed=snapshot.providers.map((provider,index)=>({provider,index})).filter(({provider})=>{
        const old=previous.find(value=>value.id===provider.id);
        return !old||canonical(old)!==canonical(provider)||(draft.payload.provider as ModelProvider|undefined)?.id===provider.id;
      });
      if(changed.length){
        let usage:ReturnType<ModelUsage['summary']>|null=null;
        try{usage=this.options.probeUsage?.().summary(this.environment_id,source.principal_id)??null;}
        catch(error){if((error as {code?:string}).code!=='MODEL_SETTINGS_USAGE_UNAVAILABLE')throw error;}
        for(const {index} of changed)modelSettingsPage(this,source,{draft_id:draft.draft_id,offset:index},usage);
      }
      return this.publicDraft(draft);
    });
  }
  private publicDraft(draft:ModelSettingsDraft){return {draft_id:draft.draft_id,action:draft.action,expected_revision:draft.expected_revision,change_sha256:draft.change_sha256,expires_at_ms:draft.expires_at_ms,principal_id:draft.principal_id,preview:draft.preview};}
  getDraft(source:Actor,id:string):ModelSettingsDraft {
    const row=this.db.prepare('SELECT body FROM model_drafts WHERE id=?').get(id) as {body:string}|undefined;check(row,'MODEL_SETTINGS_DRAFT_UNKNOWN',404);
    const draft=JSON.parse(row.body) as ModelSettingsDraft;
    check(draft.principal_id===source.principal_id&&draft.device_id===source.device_id,'MODEL_SETTINGS_DRAFT_SOURCE_MISMATCH',403);
    migrateVoiceSnapshot(draft.snapshot);return draft;
  }
  private requireKeys(snapshot:ModelSnapshot,versions:Record<string,number>,staged?:SealedModelKey,revision=this.latest()):void {
    const liveRefs=new Set<string>();
    const roleMap=new Map(snapshot.roles.map(role=>[modelRoleKey(role),role])),providers=new Map(snapshot.providers.map(provider=>[provider.id,provider]));
    const refs=new Set(snapshot.roles.filter(role=>!role.disabled&&(!role.read_only||role.id==='call.voice')).flatMap(role=>{
      const {root,chain}=inheritedRoute(role,roleMap,providers);if(chain.some(item=>item.disabled))return [];
      return [root.provider_ref,...root.ordered_fallbacks.map(route=>route.provider_ref)].map(id=>{
        const provider=snapshot.providers.find(p=>p.id===id)!;
        if(provider.wire_protocol==='openai_live'){
          check(provider.credential_ref,'MODEL_SETTINGS_CREDENTIAL_REQUIRED');liveRefs.add(provider.credential_ref);
        }
        return provider.credential_ref;
      }).filter((ref):ref is string=>typeof ref==='string');}));
    for(const ref of refs){const version=versions[ref];check(version!==undefined&&version>0&&(staged?.ref===ref?staged.version===version:this.credentialConfigured(ref,version,revision)),'MODEL_SETTINGS_KEY_REENTRY_REQUIRED',409);}
    for(const ref of liveRefs)this.vault.reveal(ref,versions[ref]!,staged?.ref===ref?staged:this.staged(ref,versions[ref]!,revision));
  }
  cached(source:Actor,id:string,nonce:string,fingerprint?:string){
    const row=this.db.prepare('SELECT rowid,draft,fingerprint,body FROM model_receipts WHERE principal=? AND device=? AND nonce=?').get(source.principal_id,source.device_id,nonce) as {rowid:number;draft:string;fingerprint:string|null;body:string}|undefined;
    if(!row)return undefined;check(row.draft===id&&(row.fingerprint??undefined)===fingerprint,'MODEL_SETTINGS_NONCE_CONFLICT',409);
    const value=JSON.parse(row.body) as ReturnType<ModelSettingsAuthority['read']>;migrateVoiceSnapshot(value);return value;
  }
  /** A migration's final commit receipt is its durable completion proof, in the same transaction as its settings. */
  committedReceipt(source:Actor,nonce:string,fingerprint?:string){
    const row=this.db.prepare('SELECT body,fingerprint FROM model_receipts WHERE principal=? AND device=? AND nonce=?')
      .get(source.principal_id,source.device_id,nonce) as {body:string;fingerprint:string|null}|undefined;
    if(row&&fingerprint!==undefined)check(row.fingerprint===fingerprint,'MODEL_SETTINGS_REQUEST_CONFLICT',409);
    if(!row)return undefined;const value=JSON.parse(row.body) as ReturnType<ModelSettingsAuthority['read']>;migrateVoiceSnapshot(value);return value;
  }
  /** An owner request can change existing model roles without changing credential or provider bindings. */
  commitRequested(source:Actor,id:string,nonce:string,fingerprint:string){
    const draft=this.getDraft(source,id),previous=this.revision(draft.expected_revision);
    const bindings=(roles:ModelRole[])=>roles.map(({id,profile,provider_ref,inherit_from,disabled,read_only,activation_boundary,ordered_fallbacks})=>
      [id,profile,provider_ref??null,inherit_from??null,disabled??false,read_only??false,activation_boundary,
        ordered_fallbacks.map(route=>route.provider_ref)]);
    if(!['commit','undo','pause','resume'].includes(draft.action)||
      canonical(draft.snapshot.providers)!==canonical(previous.snapshot.providers)||
      canonical(draft.versions)!==canonical(previous.versions)||
      canonical(bindings(draft.snapshot.roles))!==canonical(bindings(previous.snapshot.roles)))return;
    return this.commitDraft(source,id,nonce,fingerprint);
  }
  /** Committed approval generation is the cross-store replay authority, independent of registry commit timing. */
  latestMacAuthorization(principal_id:string,device_id:string):{revision:number;public_x963_b64:string}|undefined {
    const row=this.db.prepare(`SELECT r.revision,json_extract(d.body,'$.payload.public_x963_b64') AS public_x963_b64
      FROM model_revisions r JOIN model_drafts d ON d.id=json_extract(r.actor,'$.draft_id')
      WHERE json_extract(r.actor,'$.action')='authorize_mac' AND json_extract(r.actor,'$.principal_id')=?
        AND json_extract(d.body,'$.payload.device_id')=? ORDER BY r.revision DESC LIMIT 1`).get(principal_id,device_id);
    return row as {revision:number;public_x963_b64:string}|undefined;
  }
  commitDraft(source:Actor,id:string,nonce:string,fingerprint?:string){
    const cached=this.cached(source,id,nonce,fingerprint);if(cached)return cached;
    const draft=this.getDraft(source,id);check(draft.expires_at_ms>this.now(),'MODEL_SETTINGS_DRAFT_EXPIRED',409);
    check(draft.expected_revision===this.latest(),'MODEL_SETTINGS_REVISION_CONFLICT',409);
    if(draft.payload.probe)check(draft.sealed_key?.test_status==='passed','MODEL_SETTINGS_PROBE_REQUIRED',409);
    if(['commit','undo','set_key'].includes(draft.action))this.requireKeys(draft.snapshot,draft.versions,draft.sealed_key);
    if(draft.action==='switch_local'){
      const kind=draft.payload.local_kind as LocalModelKind,state=this.localState(kind)!;
      const entry=draft.payload.local_target==='previous'?state.previous?.entry:draft.payload.local_target==='effective'?state.effective.entry:
        this.localCatalogEntries().models.find(entry=>entry.id===draft.payload.local_target&&entry.kind===kind);
      check(entry&&localModelPin(entry)===draft.payload.local_pin,'LOCAL_MODEL_CATALOG_CHANGED',409);validateLocalSwitch(state.effective.entry,entry);
    }
    let purged=false;const result=inTransaction(this.db,()=>{
      const next={revision:draft.revision,snapshot:draft.snapshot,versions:draft.versions};
      this.insertRevision(next,draft.expected_revision,{...source,action:draft.action,draft_id:id,change_sha256:draft.change_sha256,nonce});
      if(draft.action==='switch_local'){
        const kind=draft.payload.local_kind as LocalModelKind,state=this.localState(kind)!;
        state.desired={generation:draft.revision,entry:draft.payload.local_entry as LocalModelEntry};
        state.status=kind==='embedding'?'pending':'restart_required';state.error=null;delete state.progress;this.saveLocal(state);
      }
      if(['commit','undo','set_key'].includes(draft.action)){
        const previous=this.revision(draft.expected_revision);
        this.stageRemoteEmbedding(draft.expected_revision,draft.revision);
        for(const provider of draft.snapshot.providers){
          const old=previous.snapshot.providers.find(value=>value.id===provider.id);
          if(old&&provider.credential_ref&&canonical([old.wire_protocol,old.base_url,old.region??null,old.egress_proxy??null,old.credential_ref])!==
            canonical([provider.wire_protocol,provider.base_url,provider.region??null,provider.egress_proxy??null,provider.credential_ref]))this.vault.untested(provider.credential_ref);
        }
        for(const group of ['brain','build'] as const){
          const before=canonical(this.groupFacts(previous,group)),after=canonical(this.groupFacts(draft,group));
          if(before!==after){
            this.db.prepare("UPDATE model_groups SET desired=?,status='pending',error=NULL WHERE name=?").run(draft.revision,group);
          }
        }
      }
      this.options.onAction?.(draft);
      purged=this.promoteKeys();
      const receipt=this.read();this.db.prepare('INSERT INTO model_receipts VALUES(?,?,?,?,?,?)').run(source.principal_id,source.device_id,nonce,id,fingerprint??null,canonical(receipt));return receipt;
    });
    if(draft.action==='switch_local')this.localActivating.get(draft.payload.local_kind as LocalModelKind)?.controller.abort();
    else if(this.localSelection('embedding')?.generation===draft.revision)this.localActivating.get('embedding')?.controller.abort();
    if(purged)this.checkpointPendingKeys();this.changed();return purged?this.read():result;
  }
  private publishEffective(group:Group):void {
    const pending=this.db.prepare('SELECT revision FROM model_projection_publications WHERE name=?').get(group) as {revision:number}|undefined;
    if(!pending)return;
    try{this.options.onEffective?.(group,pending.revision,this);}
    catch{this.db.prepare('UPDATE model_groups SET error=? WHERE name=?').run('MODEL_SETTINGS_PROJECTION_PUBLISH_FAILED',group);return;}
    inTransaction(this.db,()=>{
      this.db.prepare('DELETE FROM model_projection_publications WHERE name=? AND revision=?').run(group,pending.revision);
      this.db.prepare("UPDATE model_groups SET error=NULL WHERE name=? AND error='MODEL_SETTINGS_PROJECTION_PUBLISH_FAILED'").run(group);
    });this.changed();
  }
  async activateIdle(group:Group,idle:boolean):Promise<GroupState>{
    this.publishEffective(group);
    const current=this.read().groups[group];check(current,'MODEL_SETTINGS_GROUP_UNKNOWN');
    const recovering=!!this.db.prepare('SELECT 1 FROM model_activation_leases WHERE name=?').get(group);
    if(!idle||current.desired===current.effective&&!recovering)return current;
    const existing=this.activating.get(group);if(existing)return existing;
    // Persist before Native can read a key or install a revision. A lost ACK is uncertain, including after restart.
    inTransaction(this.db,()=>{
      this.db.prepare('INSERT OR IGNORE INTO model_activation_leases VALUES(?,?)').run(group,current.desired);
      this.db.prepare("UPDATE model_groups SET status='applying',error=NULL WHERE name=?").run(group);
    });
    const work=Promise.resolve().then(async()=>{
      this.changed();
      try{
        check(this.options.activate,'MODEL_SETTINGS_ACTIVATOR_UNAVAILABLE',503);
        await this.options.activate(group,current.desired,this);
        const purged=inTransaction(this.db,()=>{
          this.db.prepare("UPDATE model_groups SET effective=?,status=CASE WHEN desired=? THEN 'effective' ELSE 'pending' END,error=NULL WHERE name=?").run(current.desired,current.desired,group);
          // This ACK also resolves every uncertain prior install for this group, including crash recovery/rollback.
          this.db.prepare('DELETE FROM model_activation_leases WHERE name=?').run(group);
          this.db.prepare(`INSERT INTO model_projection_publications VALUES(?,?)
            ON CONFLICT(name) DO UPDATE SET revision=excluded.revision`).run(group,current.desired);
          return this.promoteKeys();});
        if(purged)this.checkpointPendingKeys();
        this.publishEffective(group);
      }catch(error){
        const code=(error as {code?:string}).code,pending=code==='MODEL_SETTINGS_BUSY';
        this.db.prepare('UPDATE model_groups SET status=?,error=? WHERE name=?').run(pending?'pending':'failed',
          pending?null:'MODEL_SETTINGS_ACTIVATION_FAILED',group);
      }finally{this.activating.delete(group);this.changed();}
      return this.read().groups[group];
    });this.activating.set(group,work);return work;
  }
  async testConnection(source:Actor,request:{draft_id:string;profile?:string;role?:string}){
    const draft=this.getDraft(source,request.draft_id);check(draft.expires_at_ms>this.now(),'MODEL_SETTINGS_DRAFT_EXPIRED',409);
    const probe=draft.payload.probe as KeyProbe|undefined;
    const role=probe?{id:'settings_probe',profile:'owner',provider_ref:probe.provider_ref,model_id:probe.model_id,parameters:probe.parameters}:
      draft.snapshot.roles.find(role=>role.profile===request.profile&&role.id===request.role);
    check(role&&!('disabled' in role&&role.disabled),'MODEL_SETTINGS_ROLE_UNAVAILABLE');
    const resolved=this.resolve(this.environment_id,role.profile,role.id,draft.revision,draft,probe);
    check(!resolved.disabled,'MODEL_SETTINGS_ROLE_UNAVAILABLE');
    const provider=resolved.provider!,parameters=resolved.parameters,model_id=resolved.model_id!;
    if(provider.wire_protocol==='breeze_tts'||provider.wire_protocol==='vidu_component')check(probe&&draft.sealed_key?.ref===provider.credential_ref&&
      (provider.wire_protocol!=='breeze_tts'||parameters.extra_body?.transport==='hosted'),'MODEL_SETTINGS_PROBE_PROTOCOL_UNSUPPORTED');
    if(probe)check(draft.sealed_key?.ref===provider.credential_ref,'MODEL_SETTINGS_KEY_REENTRY_REQUIRED',409);
    check(provider.credential_ref,'MODEL_SETTINGS_KEY_REQUIRED');const version=draft.versions[provider.credential_ref]!;
    const key=this.vault.reveal(provider.credential_ref,version,draft.sealed_key?.ref===provider.credential_ref?draft.sealed_key:this.staged(provider.credential_ref,version,draft.revision));
    if(probe)this.db.prepare("UPDATE model_drafts SET body=json_remove(body,'$.sealed_key.test_status','$.sealed_key.tested_at') WHERE id=?").run(draft.draft_id);
    const usage=this.options.probeUsage?.(),trace_id=randomUUID();
    const attempt:UsageAttempt={attempt_id:trace_id,request_id:trace_id,environment:this.environment_id,owner:source.principal_id,
      provider_id:provider.id,model_id,role:role.id,revision:String(draft.expected_revision),owner_chat:false,
      captured_at:new Date(this.now()).toISOString(),status:'started',input_tokens:null,output_tokens:null,
      cost:{kind:'unknown',amount:null,currency:'CNY'},credential_version:version,original_usage:{},
      source_context:{kind:'settings_probe',draft_id:draft.draft_id,change_sha256:draft.change_sha256,...source}};
    if(usage){check(usage.admission(this.environment_id,source.principal_id,false).allowed,'MODEL_USAGE_PAUSED',409);await usage.record(attempt);}
    let result:Awaited<ReturnType<typeof probeModelConnection>>;
    try{result=await (this.options.probe??probeModelConnection)({provider,model_id,parameters,key,
      ...(resolved.dialect?{dialect:resolved.dialect}:{}),...(resolved.transcription_model?{transcription_model:resolved.transcription_model}:{}),
      ...(this.options.allow_private_hosts?{allow_private_hosts:this.options.allow_private_hosts}:{}),trace_id});}
    catch(error){if(usage)await usage.record({...attempt,status:'failed'});throw error;}
    const read=result.usage?.cached_tokens??result.usage?.cache_read_input_tokens,write=result.usage?.cache_creation_input_tokens;
    if(usage)await usage.record({...attempt,status:result.status==='passed'?'completed':'failed',
      input_tokens:result.usage?.input_tokens??result.usage?.prompt_tokens??null,
      output_tokens:result.usage?.output_tokens??result.usage?.completion_tokens??null,
      ...(read!==undefined?{cache_read_tokens:read}:{}),...(write!==undefined?{cache_write_tokens:write}:{}),
      original_usage:result.usage??{}},defaultCacheWriteBilling(provider,model_id));
    if(probe){
      const latest=this.getDraft(source,draft.draft_id);check(latest.expires_at_ms>this.now(),'MODEL_SETTINGS_DRAFT_EXPIRED',409);
      check(latest.sealed_key?.ref===provider.credential_ref&&latest.sealed_key.version===version,'MODEL_SETTINGS_KEY_REENTRY_REQUIRED',409);
      this.db.prepare("UPDATE model_drafts SET body=json_set(body,'$.sealed_key.test_status',?,'$.sealed_key.tested_at',?) WHERE id=?")
        .run(result.status==='passed'?'passed':'failed',new Date(this.now()).toISOString(),latest.draft_id);
    }
    const current=this.revision(this.latest());
    if(canonical(draft.snapshot)===canonical(current.snapshot)&&canonical(draft.versions)===canonical(current.versions))
      this.vault.tested(provider.credential_ref,version,result.status==='passed'?'passed':'failed');
    return {...result,probe_revision:draft.expected_revision,draft_id:draft.draft_id,change_sha256:draft.change_sha256};
  }
  async catalog(source:Actor,request:{draft_id:string;provider_ref:string;offset?:number}){
    const draft=this.getDraft(source,request.draft_id);check(draft.expires_at_ms>this.now(),'MODEL_SETTINGS_DRAFT_EXPIRED',409);
    const provider=draft.snapshot.providers.find(provider=>provider.id===request.provider_ref);check(provider,'MODEL_SETTINGS_PROVIDER_UNKNOWN',404);
    let key='';
    if(provider.catalog_capability!=='unavailable'&&provider.wire_protocol!=='local_onnx'&&provider.credential_ref){
      const ref=provider.credential_ref,version=draft.versions[ref]!;
      if(version)key=this.vault.reveal(ref,version,draft.sealed_key?.ref===ref?draft.sealed_key:this.staged(ref,version,draft.revision));
    }
    const result=await fetchModelCatalog({provider,key,...(this.options.allow_private_hosts?{allow_private_hosts:this.options.allow_private_hosts}:{}),now:this.now});
    const offset=request.offset??0;
    check(Number.isSafeInteger(offset)&&offset>=0&&(result.status!=='available'||offset<=result.models.length),'MODEL_SETTINGS_PAGE_INVALID');
    const page={...result,models:[] as typeof result.models,next_offset:null as number|null,
      draft_id:draft.draft_id,change_sha256:draft.change_sha256,provider_ref:provider.id,credential_ref:provider.credential_ref,
      credential_version:provider.credential_ref?draft.versions[provider.credential_ref]??0:null};
    for(let index=offset;index<result.models.length&&page.models.length<16;index++){
      const next={...page,models:[...page.models,result.models[index]!],next_offset:index+1<result.models.length?index+1:null};
      if(Buffer.byteLength(JSON.stringify(next))>modelSettingsPageLimit){check(page.models.length>0,'MODEL_SETTINGS_ROW_TOO_LARGE',413);break;}
      page.models=next.models;page.next_offset=next.next_offset;
    }
    return page;
  }
}
