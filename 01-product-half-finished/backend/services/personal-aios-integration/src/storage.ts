import type {TierWorkSignals} from './tier-work.ts';
import { constants, promises as fs, type StatsFs } from 'node:fs';
import {DEFAULT_MIN_FREE_INODES} from './archive-snapshot.ts';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import {spawn} from 'node:child_process';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import type {FileHandle} from 'node:fs/promises';
import { check, sha256 } from './contracts.ts';
import {ColdStorage,type ColdRecord,type ColdConfig} from './cold-storage.ts';
import {SessionRecords,readId,type FinalSession,type SessionRecordRef,type CallAudioTrack} from './session-records.ts';
import {L5Layout,RECORD_LAYOUT_NAMESPACES,TIER_NAMESPACES,type TierWorkPage,type TierWorkOutcome,type TierScanPage,type TierScope,type StorageCounts,type StorageLayout,
  defaultStorageBudget,growthFromCounters,measureStorageBudget,type BudgetReport} from './l5-entry.ts';

type SessionReadLease={rawRef:string;records:Map<string,SessionRecordRef>;revoked?:boolean};
type TierIngressFile={key:string;token:object;bytes:Uint8Array|undefined};
type TierFence={started:boolean;done:boolean;cancelled:boolean;wake?:()=>void};
type TierOwnerWatch={valid:boolean};

export interface StoragePort {
  publishObjectStream?(chunks:AsyncIterable<Uint8Array>,beforePublish?:(key:string)=>Promise<void>):Promise<{object_hash:string;bytes:number}>;
  readObjectRange?(key:string,offset:number,bytes:number):AsyncIterable<Uint8Array>;
  removeSessions?(rawRefs:string[]):Promise<void>;
  bindCallTrack?(rawRef:string,group:CallAudioTrack):Promise<void>;
  callTrack?(rawRef:string):Promise<CallAudioTrack|null>;
  callTracks?(callId:string,principalId:string):Promise<{raw_ref:string;track:CallAudioTrack['track'];finalized:boolean}[]>;
  publishFinal?(record:FinalSession):Promise<FinalSession>;
  readFinal?(rawRef:string):Promise<FinalSession|null>;
  trackSessionRecords?(rawRef:string,records:SessionRecordRef[]):Promise<void>;
  noteTierProducer?(rawRef:string):void;
  sessionRecords?(rawRef:string,publicationOrder?:boolean):Promise<SessionRecordRef[]>;
  sessionRecordCount?(rawRef:string):Promise<number>;
  activeSessionRefs?():Promise<string[]>;
  hasLiveSessionOwner?(record:SessionRecordRef):Promise<boolean>;
  hasSessionRecord?(record:SessionRecordRef):Promise<boolean>;
  pendingFinals?():Promise<string[]>;
  resumeFinalCleanup?(rawRef:string):Promise<void>;
  completeFinal?(rawRef:string):Promise<void>;
  prepareCapture?():Promise<void>;
  setAlert?(listener:(error:unknown)=>void):void;
  setReservePolicy?(work:(bytes:number)=>Promise<void>):void;
  publishIngressMeta?(namespace:string,key:string,bytes:Uint8Array):Promise<Uint8Array>;
  publishIngress?(key:string,metadata:Uint8Array,hash:string,payload:Uint8Array,beforeWrite?:()=>Promise<void>):Promise<void>;
  publishIngressBatch?(records:{key:string;metadata:Uint8Array;hash:string;payload:Uint8Array;beforeWrite:()=>Promise<void>}[]):Promise<void>;
  removeIngress?(key:string):Promise<void>;
  withOriginalWrite?<T>(work:()=>Promise<T>):Promise<T>;
  publishRestored?(namespace:string,key:string,bytes:Uint8Array):Promise<Uint8Array>;
  publish(namespace: string, key: string, bytes: Uint8Array): Promise<Uint8Array>;
  publishAliased?(namespace:string,key:string,alias:string,bytes:Uint8Array):Promise<Uint8Array>;
  publishMany?(namespace:string,records:{key:string;bytes:Uint8Array}[]):Promise<void>;
  stageAlias?(namespace:string,key:string,alias:string):Promise<{winner:Uint8Array}>;
  flushNamespace?(namespace:string):Promise<void>;
  /** Atomic owner-only replacement for mutable registry documents and deletion intents, never original L5 data. */
  replace?(namespace:string,key:string,bytes:Uint8Array):Promise<void>;
  read(namespace: string, key: string): Promise<Uint8Array>;
  list(namespace: string, max_keys?: number): Promise<string[]>;
  removePending(key: string): Promise<void>;
  listHot?(namespace:string):Promise<string[]>;
  hotKeys?(namespace:string,max_keys?:number):AsyncIterable<string>;
  modifiedAt?(namespace:string,key:string):Promise<number>;
  objectSize?(namespace:string,key:string):Promise<number>;
  /** Compare verified metadata with the current original without a cold HTTP read. */
  matchesMetadata?(namespace:string,key:string,bytes:Uint8Array):Promise<boolean>;
  hotSize?(namespace:string,key:string):Promise<number>;
  moveCold?(records:ColdRecord[],beforeUpload?:(bytes:number)=>void,uploadChunk?:(bytes:number)=>Promise<void>):Promise<{pack:string;bytes:number}>;
  /** `erase` (default) also overwrites removed segment bytes; eviction of verified cold copies and folds pass false. */
  removeOriginals?(records:Pick<ColdRecord,'namespace'|'key'>[],options?:{erase?:boolean}):Promise<void>;
  /** Normal-use reads of a session; system verification, folding, tiering and backup reads are not recorded. */
  noteSessionRead?(rawRef:string,records?:SessionRecordRef[]):Promise<void>;
  withSessionRead?<T>(rawRef:string,work:()=>Promise<T>):Promise<T>;
  lastSessionRead?(target:string|SessionRecordRef):Promise<number>;
  /** Persists write counters and read clocks; the maintenance clock calls it. */
  flushStats?():Promise<void>;
}
// POSIX boundary only: no event classification, run ownership, retention or memory decisions.
export class PosixStorage implements StoragePort {
  readonly root: string;
  private readonly segmentRoot:string|undefined;
  readonly cold:ColdStorage|undefined;
  private readonly sessions:SessionRecords;
  private readonly minFree:number;
  private readonly minFreeInodes:number;
  private alert:(error:unknown)=>void;
  private reservePolicy:((bytes:number)=>Promise<void>)|undefined;
  private reserveWork:Promise<void>|undefined;
  private readonly originalContext=new AsyncLocalStorage<boolean>();
  private readonly readContext=new AsyncLocalStorage<SessionReadLease>();
  private readonly tierReadContext=new AsyncLocalStorage<import('./cold-storage.ts').ColdGate>();
  private readonly tierPublicationContext=new AsyncLocalStorage<Set<string>>();
  private readonly activeTierPublications=new Map<string,number>();
  private readonly activeReads=new Set<SessionReadLease>();
  private readGeneration=0;
  private readonly retiringReads=new Map<string,Promise<void>>();
  private ingressGeneration=0;
  private producerGeneration=0;
  private tierReadSnapshot:{version:number;subjects:string[]}={version:-1,subjects:[]};
  private readonly tierProducerWatches=new Map<string,object>();
  private readonly tierOwnerWatches=new Map<string,Set<TierOwnerWatch>>();
  private tierProducerWatchVersion=0;
  private tierProducerSnapshot:{version:number;subjects:string[]}={version:-1,subjects:[]};
  private readonly tierInputWatches=new Map<string,object>();
  private tierInputWatchVersion=0;
  private tierInputSnapshot:{version:number;subjects:string[]}={version:-1,subjects:[]};
  private readonly ingressObservations=new Map<string,object>();
  private tierIngressFileScan:AsyncGenerator<TierIngressFile|undefined>|undefined;
  private tierIngressPending:TierIngressFile|undefined;
  private tierIngressFilesReady=false;
  private tierIngressEmptyCheck:Promise<void>|undefined;
  private ingressReserve:Promise<void>|undefined;
  private reserveClaims:Promise<unknown>=Promise.resolve();
  private readonly reserveWarnings=new Map<string,number>();
  get reserveBytes(){return this.minFree;}
  setAlert(listener:(error:unknown)=>void){this.alert=listener;}
  setReservePolicy(work:(bytes:number)=>Promise<void>){this.reservePolicy=work;}
  private originalWork:Promise<unknown>=Promise.resolve();
  private tierFence:TierFence|undefined;
  withOriginalWrite<T>(work:()=>Promise<T>):Promise<T>{const result=this.originalWork.then(()=>this.originalContext.run(true,work));this.originalWork=result.catch(()=>undefined);return result;}
  private async waitTierFence(ticket:TierFence,gate:import('./cold-storage.ts').ColdGate,allowStarted:boolean){
    while(!ticket.done){
      if(!allowStarted||!ticket.started)gate(0);
      await new Promise<void>(resolve=>{
        const wake=()=>{clearTimeout(timer);if(ticket.wake===wake)delete ticket.wake;resolve();};
        const delay=allowStarted&&ticket.started||gate.deadline===undefined?25:Math.max(1,Math.min(25,gate.deadline-performance.now()));
        const timer=setTimeout(wake,delay);ticket.wake=wake;if(ticket.done)wake();
      });
    }
  }
  /** One cancellable FIFO request preserves fairness without accumulating expired write callbacks. */
  async withTierOriginalWrite<T>(work:()=>Promise<T>):Promise<T>{
    const gate=this.tierReadContext.getStore();if(!gate)return this.withOriginalWrite(work);
    while(this.tierFence){const previous=this.tierFence;await this.waitTierFence(previous,gate,false);
      if(this.tierFence===previous)this.tierFence=undefined;}
    gate(0);const ticket:TierFence={started:false,done:false,cancelled:false};this.tierFence=ticket;
    let value:T|undefined,failure:unknown,failed=false;
    const result=this.withOriginalWrite(async()=>{if(ticket.cancelled)return;gate(0);ticket.started=true;return work();});
    void result.then(result=>{value=result;},error=>{failure=error;failed=true;}).finally(()=>{
      ticket.done=true;ticket.wake?.();if(ticket.cancelled&&this.tierFence===ticket)this.tierFence=undefined;});
    try{await this.waitTierFence(ticket,gate,true);}catch(error){ticket.cancelled=true;throw error;}
    if(this.tierFence===ticket)this.tierFence=undefined;if(failed)throw failure;return value as T;
  }
  withTierGate<T>(gate:import('./cold-storage.ts').ColdGate,work:()=>Promise<T>):Promise<T>{return this.tierReadContext.run(gate,work);}
  ingressVersion(){return this.ingressGeneration;}
  private ingressChange<T>(namespace:string,work:()=>Promise<T>,keys:readonly string[]=[]):Promise<T>{
    if(namespace==='session-ends'){
      const change=async()=>{try{return await work();}finally{for(const key of keys)this.noteTierProducer(`l5:${key}`);}};
      return this.originalContext.getStore()?change():this.withOriginalWrite(change);
    }
    if(namespace!=='raw-ingress')return work();
    const change=async()=>{const subjects=this.tierInputWatches.size?(await Promise.all(keys.map(key=>this.layout.tierIngressSubjectsForKey(key)))).flat():[];
      try{return await work();}finally{this.ingressGeneration++;for(const key of keys)this.ingressObservations.delete(key);
        for(const subject of subjects)this.clearTierInputWatch(subject);}};
    return this.originalContext.getStore()?change():this.withOriginalWrite(change);
  }
  private canonicalRoot: string | undefined;
  readonly readOnly:boolean;
  /** Writer selection only. Every reader resolves both the record layout and per-record files (reader-first). */
  readonly layoutMode:StorageLayout;
  private readonly layout:L5Layout;
  private readonly tierDiscovery=new Map<string,AsyncGenerator<void>>();
  private readonly tierDiscovered=new Set<string>();
  private readonly tierEmptyChecks=new Map<string,Promise<void>>();
  private readonly stagedTierFiles=new Map<string,Set<string>>();
  private readonly recordDirectories=new Set<string>();
  constructor(root: string,options:{read_only?:boolean;cold?:ColdConfig;min_free_bytes?:number;min_free_inodes?:number;onAlert?:(error:unknown)=>void;
    layout?:StorageLayout;segment_root?:string}={}) {
    this.readOnly=options.read_only??false;this.layoutMode=options.layout??'files';
    check(this.layoutMode==='files'||this.layoutMode==='records','INVALID_STORAGE_LAYOUT');
    this.root = resolve(root);this.segmentRoot=options.segment_root?resolve(options.segment_root):undefined;this.minFree=options.min_free_bytes??64*1024*1024;
    this.minFreeInodes=options.min_free_inodes??DEFAULT_MIN_FREE_INODES;
    check(Number.isSafeInteger(this.minFree)&&this.minFree>0,'INVALID_DISK_RESERVE');
    check(Number.isSafeInteger(this.minFreeInodes)&&this.minFreeInodes>0,'INVALID_INODE_RESERVE');
    this.alert=options.onAlert??(error=>console.error('L5_STORAGE_ALERT',error instanceof Error?error.message:String(error)));
    this.cold=options.cold?new ColdStorage(this.root,options.cold,300000,this.readOnly):undefined;
    this.sessions=new SessionRecords(this.root,async create=>{
      if(create){await this.directory('session-finals');return;}
      // The session index lives in the root itself; a read creates nothing and needs only a real root directory.
      const stat=await fs.lstat(this.root);check(stat.isDirectory()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_ROOT');
    },this.readOnly);
    this.layout=new L5Layout(this.root,{...(this.segmentRoot?{segment_root:this.segmentRoot}:{}),read_only:this.readOnly,
      database:create=>this.sessions.database(create)});
  }
  private writesRecords(namespace:string){return this.layoutMode==='records'&&RECORD_LAYOUT_NAMESPACES.has(namespace);}
  /** Namespace discovery remains directory-based. Advertise each namespace once, while its individual names stay rows. */
  private async prepareRecordNamespace(namespace:string){
    if(this.recordDirectories.has(namespace))return;
    await this.directory(namespace);await this.syncDirectory(this.root);this.recordDirectories.add(namespace);
  }
  private count(namespace:string,delta:Partial<StorageCounts>){this.layout.count(namespace,'files',delta);}
  noteSessionRead(rawRef:string,records:SessionRecordRef[]=[]){
    const note=()=>this.sessions.noteRead(rawRef,Date.now(),records);
    return this.originalContext.getStore()?note():this.withOriginalWrite(note);
  }
  async withSessionRead<T>(rawRef:string,work:()=>Promise<T>):Promise<T>{
    const lease:SessionReadLease={rawRef,records:new Map()};
    this.activeReads.add(lease);this.readGeneration++;
    let succeeded=false;
    try{const value=await this.readContext.run(lease,work);succeeded=true;return value;}
    // Check stable producer-owned aliases outside the capture fence; the active lease remains in force.
    finally{let records=[...lease.records.values()],large=false,prepared=false,staged=false;const batch=2048;
      try{if(succeeded&&!this.readOnly)records=await this.sessions.unregisteredReadOwners(rawRef,records);
        prepared=true;large=succeeded&&!this.readOnly&&records.length>batch;
        if(large){for(let offset=0;offset<records.length;offset+=batch){
        await this.withOriginalWrite(async()=>{check(!lease.revoked,'RAW_DELETED',410);
          await this.sessions.registerReadOwners(rawRef,records.slice(offset,offset+batch));});
        if(offset+batch<records.length)await new Promise<void>(resolve=>setImmediate(resolve));
      }staged=true;}}
      finally{await this.withOriginalWrite(async()=>{
        try{if(succeeded&&prepared&&(!large||staged)){check(!lease.revoked,'RAW_DELETED',410);await this.sessions.noteRead(rawRef,Date.now(),large?[]:records);}}
        finally{this.activeReads.delete(lease);this.readGeneration++;}
      });}}
  }
  private async pinRead(namespace:string,key:string){
    const lease=this.readContext.getStore(),id=`${namespace}:${key}`;
    if(!lease||!RECORD_LAYOUT_NAMESPACES.has(namespace)&&namespace!=='session-finals'||lease.records.has(id))return;
    for(;;){const retirement=this.retiringReads.get(id);if(!retirement)break;await retirement;}
    if(this.activeReads.has(lease)&&!lease.records.has(id)){lease.records.set(id,{namespace,key});this.readGeneration++;}
  }
  readVersion(){return this.readGeneration;}
  /** Caller holds the original-write fence after authorizing an owner deletion. */
  revokeSessionReads(rawRef:string){for(const lease of this.activeReads)if(lease.rawRef===rawRef)lease.revoked=true;}
  /** Caller holds the original-write fence and has checked owners since `version`. */
  beginEviction(record:SessionRecordRef,version:number):(()=>void)|undefined{
    if(version!==this.readGeneration)return;
    const id=`${record.namespace}:${record.key}`,done=Promise.withResolvers<void>();
    check(!this.retiringReads.has(id),'L5_EVICTION_CONFLICT');this.retiringReads.set(id,done.promise);
    return ()=>{this.retiringReads.delete(id);done.resolve();};
  }
  activeReadRefs(){return [...new Set([...this.activeReads].map(read=>read.rawRef))];}
  /** Pick one current, actual read blocker for scheduling. Removal still uses the full fenced check below. */
  async activeReadSubject(record:SessionRecordRef):Promise<string|undefined>{
    if(!this.activeReads.size)return;
    const pinned=()=>{for(const read of this.activeReads){
      const quarantine=read.rawRef.startsWith('l5-quarantine:'),key=read.rawRef.slice(read.rawRef.indexOf(':')+1);
      if(read.records.has(`${record.namespace}:${record.key}`)||
        (quarantine?record.namespace==='quarantine-manifests':record.namespace==='manifests'||record.namespace==='session-finals')&&record.key===key)return read.rawRef;
    }};
    const direct=pinned();if(direct)return direct;
    const owners=new Set(await this.sessions.recordOwners(record));
    for(const read of this.activeReads)if(owners.has(readId(read.rawRef)))return read.rawRef;
    return pinned();
  }
  private tierReadSubjects(){
    if(this.tierReadSnapshot.version!==this.readGeneration)this.tierReadSnapshot={version:this.readGeneration,subjects:this.activeReadRefs().sort()};
    return this.tierReadSnapshot.subjects;
  }
  watchTierProducer(rawRef:string){let token=this.tierProducerWatches.get(rawRef);
    if(!token){token={};this.tierProducerWatches.set(rawRef,token);this.tierProducerWatchVersion++;}return token;}
  hasTierProducerWatch(rawRef:string,token?:object){const current=this.tierProducerWatches.get(rawRef);return !!current&&(!token||current===token);}
  clearTierProducerWatch(rawRef:string,token?:object){if(this.hasTierProducerWatch(rawRef,token)){
    this.tierProducerWatches.delete(rawRef);this.tierProducerWatchVersion++;}}
  watchTierOwner(rawRef:string){const token:TierOwnerWatch={valid:true};let watches=this.tierOwnerWatches.get(rawRef);
    if(!watches){watches=new Set();this.tierOwnerWatches.set(rawRef,watches);}watches.add(token);return token;}
  releaseTierOwner(rawRef:string,token:TierOwnerWatch){const watches=this.tierOwnerWatches.get(rawRef);
    if(watches){watches.delete(token);if(!watches.size)this.tierOwnerWatches.delete(rawRef);}}
  private tierOwnerChanged(rawRef:string){this.producerGeneration++;const watches=this.tierOwnerWatches.get(rawRef);
    if(watches){for(const watch of watches)watch.valid=false;this.tierOwnerWatches.delete(rawRef);}}
  noteTierProducer(rawRef:string){this.tierOwnerChanged(rawRef);this.clearTierProducerWatch(rawRef);}
  private tierProducerSubjects(){
    if(this.tierProducerSnapshot.version!==this.tierProducerWatchVersion)
      this.tierProducerSnapshot={version:this.tierProducerWatchVersion,subjects:[...this.tierProducerWatches.keys()].sort()};
    return this.tierProducerSnapshot.subjects;
  }
  private watchTierInput(subject:string){let token=this.tierInputWatches.get(subject);
    if(!token){token={};this.tierInputWatches.set(subject,token);this.tierInputWatchVersion++;}return token;}
  private clearTierInputWatch(subject:string,token?:object){const current=this.tierInputWatches.get(subject);
    if(current&&(!token||current===token)){this.tierInputWatches.delete(subject);this.tierInputWatchVersion++;}}
  private tierInputSubjects(){
    if(this.tierInputSnapshot.version!==this.tierInputWatchVersion)
      this.tierInputSnapshot={version:this.tierInputWatchVersion,subjects:[...this.tierInputWatches.keys()].sort()};
    return this.tierInputSnapshot.subjects;
  }
  tierPendingInput(kind:'ref'|'object'|'key',value:string){return this.layout.tierIngressHas(kind,value);}
  async watchPendingTierInput(kind:'ref'|'object',value:string){
    if(!await this.tierPendingInput(kind,value))return;
    const subject=`${kind}:${value}`,token=this.watchTierInput(subject);
    if(await this.tierPendingInput(kind,value))return subject;
    this.clearTierInputWatch(subject,token);return;
  }
  /** Called under the original-write fence; dependencies were resolved outside the fence. */
  async hasActiveRead(record:SessionRecordRef,finite:ReadonlyMap<string,string|null>,proofOwner?:string,proofKnown=true){
    if(!this.activeReads.size)return false;
    const refs=new Set<string>();
    for(const read of this.activeReads){
      refs.add(readId(read.rawRef));
      const quarantine=read.rawRef.startsWith('l5-quarantine:'),key=read.rawRef.slice(read.rawRef.indexOf(':')+1);
      if(read.records.has(`${record.namespace}:${record.key}`)||
        (quarantine?record.namespace==='quarantine-manifests':record.namespace==='manifests'||record.namespace==='session-finals')&&record.key===key||
        proofOwner===read.rawRef)return true;
      if(record.namespace==='objects'&&(!finite.has(read.rawRef)||finite.get(read.rawRef)===record.key))return true;
      if(record.namespace==='stream-revisions'&&!proofKnown)return true;
    }
    return (await this.sessions.recordOwners(record)).some(owner=>refs.has(owner));
  }
  lastSessionRead(target:string|SessionRecordRef){return this.sessions.lastRead(target);}
  async flushStats(){if(this.readOnly)return;await this.layout.flush();await this.sessions.flushReads();}
  /** Per-class creation and removal counts by UTC hour, since an ISO hour such as 2026-10-28T00. */
  storageCounters(since:string){return this.layout.counters(since);}
  private async tierPublication<T>(work:()=>Promise<T>):Promise<T>{
    if(this.tierPublicationContext.getStore())return work();
    const intents=new Set<string>();
    try{return await this.tierPublicationContext.run(intents,work);}
    finally{for(const id of intents){const count=this.activeTierPublications.get(id)!-1;
      if(count)this.activeTierPublications.set(id,count);else this.activeTierPublications.delete(id);}
      if(intents.size)this.producerGeneration++;}
  }
  /** An empty namespace has no legacy names to discover; later product writes reserve their catalog first. */
  private async markEmptyTierNamespace(namespace:string){
    const prior=this.tierEmptyChecks.get(namespace);if(prior)return prior;
    if(this.tierDiscovery.has(namespace))return;
    const checking=(async()=>{
      if(await this.layout.tierFilesDiscovered(namespace)){this.tierDiscovered.add(namespace);return;}
      const directory=await fs.opendir(await this.directory(namespace,false));let empty:boolean;
      try{empty=await directory.read()===null;}finally{await directory.close();}
      if(empty){await this.layout.finishTierFileDiscovery(namespace);this.tierDiscovered.add(namespace);}
    })();this.tierEmptyChecks.set(namespace,checking);
    try{await checking;}catch(error){this.tierEmptyChecks.delete(namespace);throw error;}
  }
  private async markEmptyTierIngress(){
    if(this.tierIngressFilesReady||this.tierIngressFileScan)return;
    if(this.tierIngressEmptyCheck)return this.tierIngressEmptyCheck;
    const checkEmpty=(async()=>{
      if(await this.layout.tierIngressFilesDone()){this.tierIngressFilesReady=true;return;}
      const directory=await fs.opendir(await this.directory('raw-ingress',false));let empty:boolean;
      try{empty=await directory.read()===null;}finally{await directory.close();}
      if(empty){await this.layout.finishTierIngressFiles();this.tierIngressFilesReady=true;}
    })();this.tierIngressEmptyCheck=checkEmpty;
    try{await checkEmpty;}catch(error){this.tierIngressEmptyCheck=undefined;throw error;}
  }
  private async *discoverTierIngressFiles():AsyncGenerator<TierIngressFile|undefined>{
    let directory:string;try{directory=await this.directory('raw-ingress',false);}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    for await(const entry of await fs.opendir(directory,{bufferSize:32})){
      if(entry.name.startsWith('.pending-')){yield undefined;continue;}
      const key=entry.name,token={};this.filename(directory,key);
      check(entry.isFile()&&!entry.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');this.ingressObservations.set(key,token);
      try{let bytes:Uint8Array|undefined;try{bytes=await this.readHotFile('raw-ingress',key);}
        catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
        yield {key,token,bytes};
      }finally{if(this.ingressObservations.get(key)===token)this.ingressObservations.delete(key);}
    }
  }
  /** One bounded bootstrap; later input publications update the index at their source. */
  async advanceTierIngress(limit:number){
    const recordsDone=await this.layout.bootstrapTierIngress(limit,()=>this.tierReadContext.getStore()?.(0));
    if(!this.tierIngressFilesReady){
      if(await this.layout.tierIngressFilesDone())this.tierIngressFilesReady=true;
      else{const scan=this.tierIngressFileScan??=this.discoverTierIngressFiles();
        for(let n=0;n<limit;n++){this.tierReadContext.getStore()?.(0);let item=this.tierIngressPending;
          if(!item){let next:IteratorResult<TierIngressFile|undefined>;
            try{next=await scan.next();}catch(error){await scan.return(undefined);this.tierIngressFileScan=undefined;throw error;}
            if(next.done){this.tierIngressFileScan=undefined;await this.layout.finishTierIngressFiles();this.tierIngressFilesReady=true;break;}
            if(!next.value)continue;item=next.value;this.tierIngressPending=item;}
          if(item.bytes){const {key,token,bytes}=item;await this.withTierOriginalWrite(async()=>{
              if(this.ingressObservations.get(key)===token)await this.layout.stageTierIngressFile(key,bytes!,true);});
            await this.layout.durable();}
          this.tierIngressPending=undefined;}}
    }
    if(recordsDone&&this.tierIngressFilesReady)await this.reconcileTierIngressIntents(limit);
    return recordsDone&&this.tierIngressFilesReady;
  }
  private async reconcileTierIngressIntents(limit:number){
    for(const {key,version} of await this.layout.tierIngressFileIntents(limit)){
      this.tierReadContext.getStore()?.(0);const token={};this.ingressObservations.set(key,token);let present:boolean;
      try{try{const directory=await this.directory('raw-ingress',false),stat=await fs.lstat(this.filename(directory,key));
          check(stat.isFile()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');present=true;}
        catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;present=false;}
        const subjects=present?[]:await this.layout.tierIngressSubjectsForKey(key);
        await this.withTierOriginalWrite(async()=>{
          if(this.ingressObservations.get(key)===token&&await this.layout.confirmTierIngressFile(key,version,present)&&!present)
            for(const subject of subjects)this.clearTierInputWatch(subject);});
        await this.layout.durable();
      }finally{if(this.ingressObservations.get(key)===token)this.ingressObservations.delete(key);}
    }
  }
  /** Catalog intent precedes file publication. A crash can leave an absent candidate, never an uncatalogued new file. */
  private async reserveTierFile(namespace:string,key:string,size:number){
    if(!(TIER_NAMESPACES as readonly string[]).includes(namespace)&&namespace!=='session-finals')return;
    const intents=this.tierPublicationContext.getStore();check(intents,'TIER_PUBLICATION_CONTEXT_REQUIRED',500);
    const id=`${namespace}:${key}`;if(!intents.has(id)){intents.add(id);this.activeTierPublications.set(id,(this.activeTierPublications.get(id)??0)+1);}
    await this.markEmptyTierNamespace(namespace);
    await this.layout.registerTierFile(namespace,key,size,Date.now(),true);await this.layout.durable();
  }
  private async catalogTierFile(namespace:string,key:string,confirm=true){
    if(!(TIER_NAMESPACES as readonly string[]).includes(namespace)&&namespace!=='session-finals')return false;
    try{const stat=await fs.lstat(this.filename(await this.directory(namespace,false),key));
      check(stat.isFile()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');
      await this.layout.registerTierFile(namespace,key,stat.size,stat.mtimeMs,confirm,true);
      return true;
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return false;}
  }
  /** Portable opendir has no restart cookie. A crash during bootstrap repeats its prefix; catalog pages remain durable.
   *  File publication registers names directly, so completed bootstrap is not a dependency of new publications. */
  private async *discoverTierFiles(namespace:string):AsyncGenerator<void>{
    let directory:string;try{directory=await this.directory(namespace,false);}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    for await(const entry of await fs.opendir(directory,{bufferSize:32})){
      if(!entry.name.startsWith('.pending-')){this.filename(directory,entry.name);
        check(entry.isFile()&&!entry.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');await this.catalogTierFile(namespace,entry.name,false);}
      yield;
    }
  }
  private async discoverTierPage(namespace:string,layout:StorageLayout,limit:number){
    if(layout==='files'&&!this.tierDiscovered.has(namespace)){
      if(await this.layout.tierFilesDiscovered(namespace))this.tierDiscovered.add(namespace);
      else{const scan=this.tierDiscovery.get(namespace)??this.discoverTierFiles(namespace);this.tierDiscovery.set(namespace,scan);
        for(let n=0;n<limit;n++){this.tierReadContext.getStore()?.(0);
          if((await scan.next()).done){this.tierDiscovery.delete(namespace);
            await this.layout.finishTierFileDiscovery(namespace);this.tierDiscovered.add(namespace);break;}}}
    }
  }
  async tierScanPage(namespace:string,layout:StorageLayout,limit=64){
    await this.discoverTierPage(namespace,layout,limit);return this.layout.tierScanPage(namespace,layout,limit);
  }
  tierSignals():TierWorkSignals{return {read:this.readGeneration,ingress:this.ingressGeneration,producer:this.producerGeneration};}
  async tierWorkPage(namespace:string,layout:StorageLayout,limit:number,now:number,hotWindowMs=0,signals=this.tierSignals()):Promise<TierWorkPage>{
    await this.discoverTierPage(namespace,layout,limit);const page=await this.layout.tierWorkPage(namespace,layout,limit,now,hotWindowMs,
      {...signals,pendingInputs:this.tierInputSubjects(),blockedProducers:this.tierProducerSubjects()},this.tierReadSubjects(),()=>this.tierReadContext.getStore()?.(0));
    return {...page,more:page.more||layout==='files'&&!this.tierDiscovered.has(namespace)};
  }
  commitTierWorkPage(page:TierWorkPage,outcomes:TierWorkOutcome[],next?:TierScope){return this.layout.commitTierWorkPage(page,outcomes,next);}
  refreshTierFile(namespace:string,key:string){return this.catalogTierFile(namespace,key,false);}
  tierFilePublishing(item:import('./tier-work.ts').TierWorkItem){return this.activeTierPublications.has(`${item.namespace}:${item.key}`);}
  advanceTierInventory(before:number,limit:number){return this.layout.advanceTierInventory(before,limit);}
  tierInventorySnapshot(){return this.layout.tierInventorySnapshot();}

  tierDiscoveryComplete(namespace:string){return this.tierDiscovered.has(namespace);}
  tierWalkStart(){return this.layout.tierWalkStart();}
  commitTierScanPage(page:TierScanPage,next?:TierScope){return this.layout.commitTierScanPage(page,next);}
  /** Snapshot cut: seal the open segment before copying its committed bytes. */
  sealSegments(){return this.layout.seal();}
  /** Format capability for offline operators; writer configuration alone does not describe the existing data. */
  hasRecordLayout(){return this.layout.hasRecords();}
  async removeSessions(rawRefs:string[]){const change=async()=>{try{await this.sessions.remove(rawRefs);}finally{for(const ref of rawRefs)this.noteTierProducer(ref);}};
    return this.originalContext.getStore()?change():this.withOriginalWrite(change);}
  bindCallTrack(rawRef:string,group:CallAudioTrack){return this.sessions.bindCallTrack(rawRef,group);}
  callTrack(rawRef:string){return this.sessions.callTrack(rawRef);}
  callTracks(callId:string,principalId:string){return this.sessions.callTracks(callId,principalId);}
  async publishFinal(record:FinalSession){const change=async()=>{try{return await this.sessions.publishFinal(record);}finally{this.noteTierProducer(record.raw_ref);}};
    return this.originalContext.getStore()?change():this.withOriginalWrite(change);}
  readFinal(rawRef:string){return this.sessions.readFinal(rawRef);}
  async trackSessionRecords(rawRef:string,records:SessionRecordRef[]){const change=async()=>{
    try{await this.sessions.trackSessionRecords(rawRef,records);}finally{this.tierOwnerChanged(rawRef);}};
    return this.originalContext.getStore()?change():this.withOriginalWrite(change);}
  sessionRecords(rawRef:string,publicationOrder=false){return this.sessions.sessionRecords(rawRef,publicationOrder);}
  sessionRecordCount(rawRef:string){return this.sessions.sessionRecordCount(rawRef);}
  activeSessionRefs(){return this.sessions.activeSessionRefs();}
  hasLiveSessionOwner(record:SessionRecordRef){return this.sessions.hasLiveSessionOwner(record);}
  unfinishedSessionOwners(record:SessionRecordRef){return this.sessions.unfinishedSessionOwners(record);}
  hasSessionRecord(record:SessionRecordRef){return this.sessions.hasSessionRecord(record);}
  pendingFinals(){return this.sessions.pendingFinals();}
  resumeFinalCleanup(rawRef:string){return this.sessions.resumeFinalCleanup(rawRef);}
  completeFinal(rawRef:string){return this.sessions.completeFinal(rawRef);}
  private reportReserve(error:unknown){
    const reason=error instanceof Error?error.message:String(error),window=Math.floor(Date.now()/(60*60*1000));
    if(this.reserveWarnings.get(reason)===window)return;
    this.reserveWarnings.set(reason,window);this.alert(error);
  }
  private reserveReasons(bytes:number,stat:StatsFs){
    const reasons:string[]=[];
    if(stat.bavail*stat.bsize<this.minFree+bytes)reasons.push('L5_DISK_RESERVE_EMERGENCY');
    if(stat.ffree<this.minFreeInodes)reasons.push('L5_INODE_RESERVE_EMERGENCY');
    return reasons;
  }
  async reserveFits(bytes:number,path=this.root){return this.reserveReasons(bytes,await fs.statfs(path)).length===0;}
  private async reportPressure(bytes:number,error?:unknown,path=this.root){
    const reasons=this.reserveReasons(bytes,await fs.statfs(path));
    for(const reason of reasons)this.reportReserve(new Error(reason));
    // A real allocation failure can precede the next filesystem free-space update.
    if(!reasons.length&&error)this.reportReserve(new Error('L5_DISK_RESERVE_EMERGENCY',{cause:error}));
  }
  private reclaim(bytes:number){
    if(!this.reserveWork&&this.reservePolicy){
      const work=this.originalContext.exit(()=>this.reservePolicy!(bytes));
      this.reserveWork=work.catch(error=>{this.reportReserve(error);}).finally(()=>{this.reserveWork=undefined;});
    }
    // Remote verification must never be awaited by an original publication holding the fence.
    return this.originalContext.getStore()?Promise.resolve():this.reserveWork??Promise.resolve();
  }
  async monitorReserve(){
    await this.monitorBudget();
    if(await this.reserveFits(0))return true;
    await this.reportPressure(0);await this.reclaim(0);return this.reserveFits(0);
  }
  private budgetAt=-Infinity;
  /** RQ-128 per-disk inode and file-name budget, hourly on the existing resource clock. The report is written to
   *  storage-budget.json for the release gate; yellow and red go out through the reserve alert channel. */
  async monitorBudget(now=Date.now()):Promise<BudgetReport|null>{
    if(this.readOnly||now-this.budgetAt<3600000)return null;this.budgetAt=now;
    const rows=await this.layout.counters(new Date(now-7*86400000).toISOString().slice(0,13));
    const policy=defaultStorageBudget(this.root,this.minFreeInodes);
    if(this.segmentRoot&&this.layoutMode==='records'){
      await this.layout.segmentDirectory();
      if((await fs.stat(this.segmentRoot)).dev!==(await fs.stat(this.root)).dev)
        policy.filesystems.push({...defaultStorageBudget(this.segmentRoot,this.minFreeInodes).filesystems[0]!,label:'segment-root'});
    }
    const report=await measureStorageBudget(policy,policy.filesystems.length===1?{growth:{'storage-root':growthFromCounters(rows,now)}}:{});
    // One process owns the root (process lock): a fixed temporary name leaves at most one stray after a crash.
    const target=join(this.root,'storage-budget.json'),temporary=join(this.root,'.pending-storage-budget.json');
    await fs.writeFile(temporary,JSON.stringify(report),{mode:0o600});await fs.rename(temporary,target);
    if(report.verdict!=='green')this.reportReserve(new Error(`L5_STORAGE_BUDGET_${report.verdict.toUpperCase()}: ${report.filesystems.flatMap(f=>f.reasons).join(',')}`));
    return report;
  }
  async reserve(bytes:number,path=this.root){
    if(await this.reserveFits(bytes,path))return;
    await this.reportPressure(bytes,undefined,path);
    if(path===this.root||(await fs.stat(path)).dev===(await fs.stat(this.root)).dev){
      await this.reclaim(bytes);
    }
    if(await this.reserveFits(bytes,path))return;
    const reasons=this.reserveReasons(bytes,await fs.statfs(path));
    const reason=reasons[0]==='L5_INODE_RESERVE_EMERGENCY'?'L5_INODE_RESERVE_EXHAUSTED':'L5_DISK_RESERVE_EXHAUSTED';
    throw Object.assign(new Error(`${reason}: raw input is not durable`),{code:'ENOSPC'});
  }
  async moveCold(records:ColdRecord[],beforeUpload?:(bytes:number)=>void,uploadChunk?:(bytes:number)=>Promise<void>){check(this.cold,'COLD_STORAGE_NOT_CONFIGURED',503);
    // Pack payloads stay in memory and HTTP; SQLite reports its actual local allocation failure.
    return this.cold.move(records,beforeUpload,uploadChunk);}
  /** Startup only: the caller holds the product process lock before opening any storage owners. */
  async recoverPending():Promise<void>{
    await this.directory('objects');
    const temporary=/^\.pending-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
    for await(const entry of await fs.opendir(this.root)){
      if(!entry.isDirectory()||entry.isSymbolicLink())continue;
      if(entry.name==='.snapshots'){
        const parent=join(this.root,entry.name);let changed=false;
        for await(const snapshot of await fs.opendir(parent)){
          if(!/^\.pending-[a-f0-9]{64}$/u.test(snapshot.name)||!snapshot.isDirectory()||snapshot.isSymbolicLink())continue;
          // rm unlinks entries without following symlinks. Published snapshots and their dependency pins stay intact.
          await fs.rm(join(parent,snapshot.name),{recursive:true});changed=true;
        }
        if(changed)await this.syncDirectory(parent);
      }else if(/^[a-z][a-z0-9-]{0,40}$/u.test(entry.name)){
        const directory=await this.directory(entry.name,false);let changed=false;
        for await(const object of await fs.opendir(directory)){
          if(!temporary.test(object.name)||!object.isFile()||object.isSymbolicLink())continue;
          // A published object or snapshot may share this inode; unlink only the unpublished name.
          await fs.unlink(join(directory,object.name));changed=true;
        }
        if(changed)await this.syncDirectory(directory);
      }
    }
    // Segment tails past their committed size and unfinished erasures belong to the same startup recovery.
    if(!this.readOnly){await this.layout.recover();for(const namespace of await this.layout.namespaces())await this.prepareRecordNamespace(namespace);}
  }
  async close(){for(const scan of this.tierDiscovery.values())await scan.return(undefined);this.tierDiscovery.clear();await this.tierIngressFileScan?.return(undefined);
    this.tierIngressFileScan=undefined;this.tierIngressPending=undefined;
    await this.reserveWork;await this.layout.close();await this.cold?.close();await this.sessions.close();}
  async removeOriginals(records:Pick<ColdRecord,'namespace'|'key'>[],options:{erase?:boolean}={}){
    const ends=records.filter(record=>record.namespace==='session-ends');
    const change=async()=>{try{return await this.ingressChange(records.some(record=>record.namespace==='raw-ingress')?'raw-ingress':'',()=>this.removeOriginalsOwned(records,options),
      records.filter(record=>record.namespace==='raw-ingress').map(record=>record.key));}
    finally{for(const record of ends)this.noteTierProducer(`l5:${record.key}`);}};
    return ends.length&&!this.originalContext.getStore()?this.withOriginalWrite(change):change();
  }
  private async removeOriginalsOwned(records:Pick<ColdRecord,'namespace'|'key'>[],options:{erase?:boolean}){
    await this.layout.remove(records.filter(record=>RECORD_LAYOUT_NAMESPACES.has(record.namespace)),options.erase??true);
    const changed=new Set<string>();
    try{
    for(const record of records){let directory:string;
      try{directory=await this.directory(record.namespace,false);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
      const path=this.filename(directory,record.key);
      try{const stat=await fs.lstat(path);check(stat.isFile()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');await fs.unlink(path);changed.add(directory);
        this.count(record.namespace,{removed_records:1,removed_names:1,freed_inodes:stat.nlink===1?1:0});}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
    }finally{for(const directory of changed)await this.syncDirectory(directory);}
    for(const record of records)if(record.namespace==='raw-ingress')await this.layout.removeTierIngressFile(record.key);
    await this.layout.unregisterTierFiles(records);await this.layout.durable();
  }
  async objectSize(namespace:string,key:string):Promise<number>{
    try{return await this.hotSize(namespace,key);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    const folded=await this.sessions.read(namespace,key);
    if(folded)return folded instanceof Uint8Array?folded.length:folded.bytes;
    const location=(await this.cold?.locations([{namespace,key}]))?.[0];
    if(location)return location.size;
    throw Object.assign(new Error('storage object absent'),{code:'ENOENT'});
  }
  async matchesMetadata(namespace:string,key:string,bytes:Uint8Array):Promise<boolean>{
    check(namespace!=='objects','METADATA_RECORD_REQUIRED');
    try{return Buffer.from(await this.readHot(namespace,key)).equals(bytes);}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    const folded=await this.sessions.read(namespace,key);
    if(folded){check(folded instanceof Uint8Array,'METADATA_RECORD_REQUIRED');return Buffer.from(folded).equals(bytes);}
    const location=(await this.cold?.locations([{namespace,key}]))?.[0];
    return !!location&&location.size===bytes.length&&location.hash===sha256(bytes);
  }
  async tierHotFileStat(namespace:string,key:string){
    const stat=await fs.lstat(this.filename(await this.directory(namespace,false),key));
    check(stat.isFile()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');return {size:stat.size,modified:stat.mtimeMs};
  }
  async tierFinalSourceStat(key:string){
    try{return await this.tierHotFileStat('session-finals',key);}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
      const detail=await this.sessions.details(key);if(!detail)throw error;return detail;}
  }
  async hotSize(namespace:string,key:string){if(namespace==='session-finals'){const detail=await this.sessions.details(key);if(detail)return detail.size;}
    const row=RECORD_LAYOUT_NAMESPACES.has(namespace)?await this.layout.stat(namespace,key):null;if(row)return row.size;
    const stat=await fs.lstat(this.filename(await this.directory(namespace,false),key));
    check(stat.isFile()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');return stat.size;}
  /** Age of the stored bytes: a row's write time, or file mtime. Originals refresh it when a new reference reuses them. */
  async modifiedAt(namespace:string,key:string){if(namespace==='session-finals'){const detail=await this.sessions.details(key);if(detail)return detail.modified;}
    const row=RECORD_LAYOUT_NAMESPACES.has(namespace)?await this.layout.stat(namespace,key):null;if(row)return row.modified;
    return (await fs.lstat(this.filename(await this.directory(namespace,false),key))).mtimeMs;}
  private async directory(namespace: string, create = true): Promise<string> {
    check(!create||!this.readOnly,'STORAGE_READ_ONLY');
    check(/^[a-z][a-z0-9-]{0,40}$/u.test(namespace), 'INVALID_STORAGE_NAMESPACE');
    if (create) await fs.mkdir(this.root, {recursive: true, mode: 0o700});
    const rootStat = await fs.lstat(this.root);
    check(rootStat.isDirectory() && !rootStat.isSymbolicLink(), 'UNSAFE_STORAGE_ROOT');
    // macOS resolves /var and /tmp through OS-owned aliases. Pin the actual root;
    // continue rejecting links at the configured root and inside its namespaces.
    const canonicalRoot = await fs.realpath(this.root);
    check(this.canonicalRoot === undefined || this.canonicalRoot === canonicalRoot, 'STORAGE_ROOT_CHANGED');
    this.canonicalRoot = canonicalRoot;
    const path = join(canonicalRoot, namespace);
    if (create) await fs.mkdir(path, {recursive: true, mode: 0o700});
    const stat = await fs.lstat(path);
    check(stat.isDirectory() && !stat.isSymbolicLink(), 'UNSAFE_STORAGE_NAMESPACE');
    return path;
  }
  private filename(directory: string, key: string): string {
    check(/^[a-f0-9]{64}$/u.test(key), 'INVALID_STORAGE_KEY');
    return join(directory, key);
  }
  protected async syncDirectory(directory: string): Promise<void> {
    const handle = await fs.open(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
  }
  async read(namespace:string,key:string):Promise<Uint8Array>{
    await this.pinRead(namespace,key);
    try{return await this.readHot(namespace,key);}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
      const folded=await this.readFolded(namespace,key);if(folded)return folded;
      if(!this.cold)throw error;return this.cold.read(namespace,key,this.tierReadContext.getStore());}
  }
  private async readFolded(namespace:string,key:string):Promise<Uint8Array|null>{
    const folded=await this.sessions.read(namespace,key);if(!folded||folded instanceof Uint8Array)return folded;
    const bytes=Buffer.allocUnsafe(folded.bytes);let offset=0;
      for await(const block of this.readObjectRange(folded.object_hash,folded.offset,folded.bytes)){
        check(offset+block.length<=bytes.length,'FINAL_OBJECT_INTEGRITY',500);bytes.set(block,offset);offset+=block.length;
      }
      check(offset===bytes.length,'FINAL_OBJECT_INTEGRITY',500);
    check(sha256(bytes)===key,'FINAL_OBJECT_INTEGRITY',500);return bytes;
  }
  /** Low-priority copy of a finished stream into `handle`; only its digest and length survive publication. */
  private async streamInto(handle:FileHandle,chunks:AsyncIterable<Uint8Array>,path=this.root){
    const hash=createHash('sha256');let bytes=0;
    const command=process.platform==='linux'?'ionice':'nice',priority=process.platform==='linux'?['-c','3','nice','-n','15']:['-n','15'];
    const child=spawn(command,[...priority,'cat'],{stdio:['pipe',handle.fd,'pipe']});let errors='';
    child.stderr.on('data',block=>{errors+=String(block).slice(0,4096-errors.length);});
    const completed=new Promise<void>((resolve,reject)=>{child.once('error',reject);child.once('close',code=>{
      if(code===0)resolve();else reject(new Error(`SESSION_AUDIO_WRITE_FAILED: ${code}: ${errors}`));});});
    const storage=this;
    async function* blocks(){for await(const chunk of chunks){await storage.reserve(chunk.length,path);if(path!==storage.root)await storage.reserve(chunk.length);hash.update(chunk);bytes+=chunk.length;yield chunk;}}
    try{await Promise.all([pipeline(Readable.from(blocks()),child.stdin),completed]);
      await handle.sync();}finally{await handle.close();}
    return {object_hash:hash.digest('hex'),bytes};
  }
  /** Stream one immutable object to disk; only its digest and length survive publication. */
  async publishObjectStream(chunks:AsyncIterable<Uint8Array>,beforePublish?:(key:string)=>Promise<void>):Promise<{object_hash:string;bytes:number}>{
    if(this.writesRecords('objects')){
      await this.prepareRecordNamespace('objects');
      await this.sessions.database(true);
      if(this.segmentRoot){await this.layout.segmentDirectory();await this.reserve(0,this.segmentRoot);}
      const pending=await this.layout.pendingObject();
      try{const result=await this.streamInto(pending.handle,chunks,this.segmentRoot??this.root);
        return await this.withOriginalWrite(async()=>{await beforePublish?.(result.object_hash);
          if(!await this.legacyObject(result.object_hash))await this.layout.commitObject(pending.path,result.object_hash,result.bytes);
          await this.layout.durable();return result;});
      }finally{await fs.unlink(pending.path).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});}
    }
    return this.tierPublication(async()=>{const directory=await this.directory('objects');
    await this.markEmptyTierNamespace('objects');const temporary=join(directory,`.pending-${randomUUID()}`);
    const handle=await fs.open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
    try{
      const {object_hash,bytes}=await this.streamInto(handle,chunks),target=this.filename(directory,object_hash);
      return await this.withOriginalWrite(async()=>{
        await beforePublish?.(object_hash);
        // Reader-first rollback: an original the records writer already holds is reused, never duplicated as a file.
        if(await this.layout.has('objects',object_hash)){await this.layout.touch([object_hash]);await this.layout.durable();return {object_hash,bytes};}
        await this.reserveTierFile('objects',object_hash,bytes);
        try{await fs.link(temporary,target);this.count('objects',{created_records:1,created_names:1,created_inodes:1,created_bytes:bytes});}
        catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
        await this.refreshOriginal(target);await this.syncDirectory(directory);await this.catalogTierFile('objects',object_hash);await this.layout.durable();return {object_hash,bytes};
      });
    }finally{await fs.unlink(temporary);}});
  }
  /** A per-file original of this digest from the files writer: refresh its age like a new reference and report it. */
  private async legacyObject(key:string):Promise<boolean>{
    let directory:string;try{directory=await this.directory('objects',false);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
    try{await this.refreshOriginal(this.filename(directory,key));return true;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
  }
  /** Hot ranges stream; cold objects materialize through the existing bounded, verified cold reader. */
  async *readObjectRange(key:string,offset:number,bytes:number):AsyncGenerator<Uint8Array>{
    check(Number.isSafeInteger(offset)&&offset>=0&&Number.isSafeInteger(bytes)&&bytes>=0,'INVALID_OBJECT_RANGE');
    await this.pinRead('objects',key);
    const segment=this.layout.range(key,offset,bytes);let first:IteratorResult<Uint8Array>|undefined;
    try{first=await segment.next();}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    if(first){try{if(!first.done){yield first.value;yield* segment;}}finally{await segment.return(undefined);}return;}
    let handle:Awaited<ReturnType<typeof fs.open>>;
    try{handle=await fs.open(this.filename(await this.directory('objects',false),key),constants.O_RDONLY|constants.O_NOFOLLOW);}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
      const folded=await this.sessions.read('objects',key);
      if(folded&&!(folded instanceof Uint8Array)){
        check(offset+bytes<=folded.bytes,'FINAL_OBJECT_INTEGRITY',500);
        yield* this.readObjectRange(folded.object_hash,folded.offset+offset,bytes);return;
      }
      if(!this.cold)throw error;
      const whole=await this.cold.read('objects',key);if(!whole)throw error;
      check(offset+bytes<=whole.length,'FINAL_OBJECT_INTEGRITY',500);
      for(let p=offset;p<offset+bytes;p+=65536)yield whole.subarray(p,Math.min(p+65536,offset+bytes));return;}
    try{const stat=await handle.stat();check(stat.isFile()&&offset+bytes<=stat.size,'FINAL_OBJECT_INTEGRITY',500);
      let position=offset;while(position<offset+bytes){const buffer=Buffer.allocUnsafe(Math.min(65536,offset+bytes-position));
        const {bytesRead}=await handle.read(buffer,0,buffer.length,position);check(bytesRead>0,'FINAL_OBJECT_INTEGRITY',500);
        position+=bytesRead;yield buffer.subarray(0,bytesRead);}
    }finally{await handle.close();}
  }
  /** The hot copy: a record-layout row or segment range first, then the per-record file. */
  async readHot(namespace:string,key:string):Promise<Uint8Array>{
    const row=RECORD_LAYOUT_NAMESPACES.has(namespace)?await this.layout.read(namespace,key):null;if(row)return row;
    return this.readHotFile(namespace,key);
  }
  protected async readHotFile(namespace:string,key:string):Promise<Uint8Array>{
    const path=this.filename(await this.directory(namespace, false),key);
    const handle=await fs.open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{const stat=await handle.stat();check(stat.isFile(),'UNSAFE_STORAGE_OBJECT');return await handle.readFile();}
    finally{await handle.close();}
  }
  /** Bounded parallel reads reuse one namespace validation; absent names may have joined a session fold. */
  async readHotMany(records:{namespace:string;key:string}[]):Promise<(Uint8Array|null)[]>{
    const directories=new Map<string,string|null>();
    for(const {namespace} of records)if(!directories.has(namespace))try{directories.set(namespace,await this.directory(namespace,false));}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;directories.set(namespace,null);}
    return Promise.all(records.map(async record=>{
      const row=RECORD_LAYOUT_NAMESPACES.has(record.namespace)?await this.layout.read(record.namespace,record.key):null;
      if(row){check(row.length<=64*1024*1024,'COLD_SEGMENT_LIMIT');return row;}
      const directory=directories.get(record.namespace);if(!directory)return null;
      let handle:Awaited<ReturnType<typeof fs.open>>;
      try{handle=await fs.open(this.filename(directory,record.key),constants.O_RDONLY|constants.O_NOFOLLOW);}
      catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
      try{const stat=await handle.stat();check(stat.isFile()&&stat.size<=64*1024*1024,'COLD_SEGMENT_LIMIT');return await handle.readFile();}
      finally{await handle.close();}
    }));
  }
  /** Hot names: per-record files, then record-layout rows. Session SQLite payloads are accounted by their own authority. */
  async *hotEntries(namespace:string):AsyncGenerator<{key:string;size:number;modified:number}>{
    let directory:string|undefined;
    try{directory=await this.directory(namespace,false);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    if(directory)for await(const entry of await fs.opendir(directory,{bufferSize:256})){
      if(entry.name.startsWith('.pending-'))continue;
      check(/^[a-f0-9]{64}$/u.test(entry.name)&&entry.isFile()&&!entry.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');
      try{const stat=await fs.lstat(this.filename(directory,entry.name));check(stat.isFile()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');
        yield {key:entry.name,size:stat.size,modified:stat.mtimeMs};
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }
    if(RECORD_LAYOUT_NAMESPACES.has(namespace))yield* this.layout.entries(namespace);
  }
  async *hotKeys(namespace: string, max_keys?: number): AsyncGenerator<string> {
    check(max_keys===undefined || Number.isSafeInteger(max_keys) && max_keys>0,'INVALID_STORAGE_READ_BUDGET');
    let directory:string|undefined;
    try{directory=await this.directory(namespace,false);}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    let visited=0;const seen=namespace==='session-finals'?new Set<string>():undefined;
    // Async directory iteration closes its FD on completion and on thrown budget errors.
    if(directory)for await (const entry of await fs.opendir(directory,{bufferSize:Math.min(max_keys??32,32)})) {
      check(max_keys===undefined || ++visited<=max_keys,'STORAGE_READ_BUDGET_EXCEEDED',413);
      if (entry.name.startsWith('.pending-')) continue;
      check(/^[a-f0-9]{64}$/u.test(entry.name) && entry.isFile() && !entry.isSymbolicLink(),
        'UNSAFE_STORAGE_OBJECT');
      seen?.add(entry.name);yield entry.name;
    }
    if(RECORD_LAYOUT_NAMESPACES.has(namespace))for await(const {key} of this.layout.entries(namespace)){
      check(max_keys===undefined||++visited<=max_keys,'STORAGE_READ_BUDGET_EXCEEDED',413);yield key;}
    if(namespace==='session-finals')for await(const key of this.sessions.finalKeys())if(!seen!.has(key)){
      check(max_keys===undefined||++visited<=max_keys,'STORAGE_READ_BUDGET_EXCEEDED',413);yield key;}
  }
  async listHot(namespace: string, max_keys?: number): Promise<string[]> {
    const keys:string[]=[];for await(const key of this.hotKeys(namespace,max_keys))keys.push(key);
    return keys.sort();
  }
  async list(namespace:string,max_keys?:number):Promise<string[]>{
    const keys=[...new Set([...await this.listHot(namespace,max_keys),...await this.sessions.keys(namespace,max_keys),...await this.cold?.keys(namespace)??[]])].sort();
    check(max_keys===undefined||keys.length<=max_keys,'STORAGE_READ_BUDGET_EXCEEDED',413);return keys;
  }
  async removePending(key: string): Promise<void> {
    // Temporary admission recovery payloads only. Original L5 objects/manifests are never deleted here.
    const directory = await this.directory('admission-inputs');
    const path = this.filename(directory, key);
    try {
      const stat = await fs.lstat(path);
      check(stat.isFile() && !stat.isSymbolicLink(), 'UNSAFE_STORAGE_OBJECT');
      await fs.unlink(path); await this.syncDirectory(directory);
      this.count('admission-inputs',{removed_records:1,removed_names:1,freed_inodes:stat.nlink===1?1:0});
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  async publishRestored(namespace:string,key:string,bytes:Uint8Array){return this.ingressChange(namespace,()=>this.publishLocal(namespace,key,bytes,false,true,true),[key]);}
  async publish(namespace:string,key:string,bytes:Uint8Array){return this.ingressChange(namespace,()=>this.publishLocal(namespace,key,bytes),[key]);}
  private async refreshOriginal(target:string){
    const winner=await fs.open(target,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{const stat=await winner.stat();check(stat.isFile()&&stat.nlink>=1,'UNSAFE_STORAGE_OBJECT');
      await winner.utimes(new Date(),new Date());await winner.sync();}finally{await winner.close();}
  }
  /** A per-record file written by the files writer, or undefined. */
  private async legacyRecord(namespace:string,key:string):Promise<Uint8Array|undefined>{
    try{return await this.readHotFile(namespace,key);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  }
  /** Records writer: first writer wins across rows, per-record files, folds and cold copies; one durable WAL fence. */
  private async publishRecords(namespace:string,records:{key:string;bytes:Uint8Array}[],options:{ingress?:boolean;notify?:boolean;restore?:boolean}={}):Promise<Uint8Array[]>{
    for(const record of records)this.filename(this.root,record.key);
    await this.prepareRecordNamespace(namespace);
    await this.sessions.database(true);
    const winners:Uint8Array[]=[],fresh:{index:number;key:string;bytes:Uint8Array}[]=[];
    for(const [index,record] of records.entries()){
      if(namespace==='objects'){check(sha256(record.bytes)===record.key,'STORAGE_OBJECT_INTEGRITY');
        if(await this.legacyObject(record.key))winners[index]=await this.readHotFile('objects',record.key);else fresh.push({index,...record});continue;}
      const row=await this.layout.read(namespace,record.key)??await this.legacyRecord(namespace,record.key);if(row){winners[index]=row;continue;}
      if(!options.restore){const folded=await this.readFolded(namespace,record.key);if(folded){winners[index]=folded;continue;}
        if(await this.cold?.contains(namespace,record.key)){winners[index]=await this.cold!.read(namespace,record.key);continue;}}
      fresh.push({index,...record});
    }
    if(fresh.length){const total=fresh.reduce((n,r)=>n+r.bytes.length,0);
      if(namespace==='objects'&&this.segmentRoot){await this.layout.segmentDirectory();await this.reserve(total,this.segmentRoot);}
      if(options.ingress)await this.claimIngressReserve(total,options.notify??true,namespace==='owner-deletions');else await this.reserve(total);
      if(namespace==='objects'){await this.layout.appendObjects(fresh);for(const record of fresh)winners[record.index]=record.bytes;}
      else{const stored=await this.layout.put(namespace,fresh);fresh.forEach((record,n)=>{winners[record.index]=stored[n]!;});}
      await this.layout.durable();}
    return winners;
  }
  private async publishLocal(namespace: string, key: string, bytes: Uint8Array, ingress=false, notify=true, restore=false, syncDirectory=true,onVisible?:()=>void): Promise<Uint8Array> {
    if(this.writesRecords(namespace))return (await this.publishRecords(namespace,[{key,bytes}],{ingress,notify,restore}))[0]!;
    return this.tierPublication(()=>this.publishFile(namespace,key,bytes,ingress,notify,restore,syncDirectory,onVisible));
  }
  private async publishFile(namespace:string,key:string,bytes:Uint8Array,ingress:boolean,notify:boolean,restore:boolean,syncDirectory:boolean,onVisible?:()=>void):Promise<Uint8Array>{
    // Reader-first: the files writer reuses a winner that the records writer already holds.
    if(RECORD_LAYOUT_NAMESPACES.has(namespace)&&await this.layout.has(namespace,key)){
      if(namespace==='objects'){await this.layout.touch([key]);await this.layout.durable();}return (await this.layout.read(namespace,key))!;}
    const directory = await this.directory(namespace);
    if(namespace==='raw-ingress')await this.markEmptyTierIngress();
    const target = this.filename(directory, key);
    let existing: Awaited<ReturnType<typeof fs.open>> | undefined;
    try { existing = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (existing) {
      let unlinked=false;
      try {
        const stat = await existing.stat();
        unlinked=stat.nlink===0;
        check(stat.isFile() && (unlinked || stat.nlink >= 1), 'UNSAFE_STORAGE_OBJECT');
        if(!unlinked){
          onVisible?.();
          if(namespace==='objects')await existing.utimes(new Date(),new Date());
          await existing.sync();
        }
      } finally { await existing.close(); }
      if(!unlinked){
        if(syncDirectory){await this.syncDirectory(directory);await this.catalogTierFile(namespace,key);await this.layout.durable();}
        // Preserve the named winner read: a deleted target must not return old FD bytes.
        const winner=await this.read(namespace,key);
        if(namespace==='raw-ingress'){await this.layout.stageTierIngressFile(key,winner,syncDirectory);await this.layout.durable();}
        return winner;
      }
      // Session folding can retire this hot name after open. Resolve the normal absent path once.
    }
    if(!restore&&namespace!=='objects'){const folded=await this.readFolded(namespace,key);if(folded){onVisible?.();return folded;}}
    if(!restore&&namespace!=='objects'&&await this.cold?.contains(namespace,key)){onVisible?.();return this.cold!.read(namespace,key);}
    await this.reserveTierFile(namespace,key,bytes.length);
    if(namespace==='raw-ingress'){await this.layout.stageTierIngressFile(key,bytes,false);await this.layout.durable();}
    const temporary = join(directory, `.pending-${randomUUID()}`);
    if(ingress)await this.claimIngressReserve(bytes.length,notify,namespace==='owner-deletions');else await this.reserve(bytes.length);
    const handle = await fs.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY |
      constants.O_NOFOLLOW, 0o600);
    try {
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      try { await fs.link(temporary, target); this.count(namespace,{created_records:1,created_names:1,created_inodes:1,created_bytes:bytes.length}); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      onVisible?.();
      // The winner is immutable. Return it so the domain can compare request fingerprints.
      if(namespace==='objects')await this.refreshOriginal(target);
      if(syncDirectory){await this.syncDirectory(directory);await this.catalogTierFile(namespace,key);await this.layout.durable();}
      const winner=await this.read(namespace,key);
      if(namespace==='raw-ingress'){await this.layout.stageTierIngressFile(key,winner,syncDirectory);await this.layout.durable();}
      return winner;
    } finally { await fs.unlink(temporary); }
  }
  /** One immutable record and its first-winner slot share one directory durability fence. */
  async publishAliased(namespace:string,key:string,alias:string,bytes:Uint8Array):Promise<Uint8Array>{
    check(key!==alias&&sha256(bytes)===key,'INVALID_STORAGE_ALIAS');
    const foldedAlias=await this.readFolded(namespace,alias);if(foldedAlias)return foldedAlias;
    const foldedKey=await this.readFolded(namespace,key);if(foldedKey)return this.publish(namespace,alias,foldedKey);
    if(await this.cold?.contains(namespace,alias))return this.read(namespace,alias);
    const records=RECORD_LAYOUT_NAMESPACES.has(namespace);
    if(records){const prior=await this.layout.read(namespace,alias);if(prior)return prior;}
    if(this.writesRecords(namespace)){
      const fileAlias=await this.legacyRecord(namespace,alias);if(fileAlias)return fileAlias;
      const [stored]=await this.publishRecords(namespace,[{key,bytes}]);check(sha256(stored!)===key,'STORAGE_ALIAS_INTEGRITY',500);
      const winner=await this.layout.alias(namespace,key,alias,stored!);await this.layout.durable();return winner;
    }
    // Reader-first: a content key held by the records writer gets its slot as a file copy, never a second home.
    if(records&&await this.layout.has(namespace,key))return this.publish(namespace,alias,(await this.layout.read(namespace,key))!);
    return this.tierPublication(async()=>{const directory=await this.directory(namespace),target=this.filename(directory,key),slot=this.filename(directory,alias);
    await this.reserve(bytes.length);
    await this.reserveTierFile(namespace,key,bytes.length);await this.reserveTierFile(namespace,alias,bytes.length);
    const temporary=join(directory,`.pending-${randomUUID()}`);
    const handle=await fs.open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
    try{
      try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
      try{await fs.link(temporary,target);this.count(namespace,{created_records:1,created_names:1,created_inodes:1,created_bytes:bytes.length});}
      catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
      check(sha256(await this.read(namespace,key))===key,'STORAGE_ALIAS_INTEGRITY',500);
      try{await fs.link(target,slot);this.count(namespace,{created_records:1,created_names:1});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
      // Both names are in this directory. fsync covers commit and slot before any B is returned.
      await this.syncDirectory(directory);await this.catalogTierFile(namespace,key);await this.catalogTierFile(namespace,alias);await this.layout.durable();return await this.read(namespace,alias);
    }finally{await fs.unlink(temporary);}});
  }
  /** All record files are individually synced. One directory fence commits their names. */
  async publishMany(namespace:string,records:{key:string;bytes:Uint8Array}[]):Promise<void>{
    return this.ingressChange(namespace,()=>this.publishManyOwned(namespace,records),records.map(record=>record.key));
  }
  private async publishManyOwned(namespace:string,records:{key:string;bytes:Uint8Array}[]):Promise<void>{
    check(records.length>0&&records.length<=64,'STORAGE_BATCH_BUDGET');
    if(this.writesRecords(namespace)){
      for(const record of records)check(sha256(record.bytes)===record.key,'STORAGE_BATCH_INTEGRITY');
      const winners=await this.publishRecords(namespace,records);
      for(const [n,record] of records.entries())check(sha256(winners[n]!)===record.key,'STORAGE_BATCH_INTEGRITY',500);return;
    }
    return this.tierPublication(async()=>{const directory=await this.directory(namespace);
    if(namespace==='raw-ingress'){await this.markEmptyTierIngress();for(const record of records)await this.layout.stageTierIngressFile(record.key,record.bytes,false);await this.layout.durable();}
    for(const record of records)await this.reserveTierFile(namespace,record.key,record.bytes.length);
    for(let offset=0;offset<records.length;offset+=8){
      const existing=new Set<string>();
      const folded=new Set<string>();
      // Reader-first: names the records writer already holds are winners here too.
      if(RECORD_LAYOUT_NAMESPACES.has(namespace))for(const record of records.slice(offset,offset+8))if(await this.layout.has(namespace,record.key)){
        check(sha256((await this.layout.read(namespace,record.key))!)===record.key,'STORAGE_BATCH_INTEGRITY',500);folded.add(record.key);
        if(namespace==='objects')await this.layout.touch([record.key]);}
      for(const record of namespace==='objects'?[]:records.slice(offset,offset+8)){const bytes=await this.readFolded(namespace,record.key);
        if(bytes){check(sha256(bytes)===record.key,'STORAGE_BATCH_INTEGRITY',500);folded.add(record.key);}}
      for(const record of records.slice(offset,offset+8))try{const stat=await fs.lstat(this.filename(directory,record.key));
        check(stat.isFile()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');existing.add(record.key);
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      await this.reserve(records.slice(offset,offset+8).reduce((n,r)=>n+(existing.has(r.key)||folded.has(r.key)?0:r.bytes.length),0));
      const outcomes=await Promise.allSettled(records.slice(offset,offset+8).map(async record=>{
        check(sha256(record.bytes)===record.key,'STORAGE_BATCH_INTEGRITY');
        if(folded.has(record.key))return;
        const target=this.filename(directory,record.key),temporary=join(directory,`.pending-${randomUUID()}`);
        if(existing.has(record.key)){
          check(sha256(await this.read(namespace,record.key))===record.key,'STORAGE_BATCH_INTEGRITY',500);
          if(namespace==='objects')await this.refreshOriginal(target);return;
        }
        const h=await fs.open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
        try{
          try{await h.writeFile(record.bytes);await h.sync();}finally{await h.close();}
          try{await fs.link(temporary,target);this.count(namespace,{created_records:1,created_names:1,created_inodes:1,created_bytes:record.bytes.length});}
          catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
          check(sha256(await this.read(namespace,record.key))===record.key,'STORAGE_BATCH_INTEGRITY',500);
          if(namespace==='objects')await this.refreshOriginal(target);
        }finally{await fs.unlink(temporary);}
      }));
      const failure=outcomes.find(x=>x.status==='rejected');if(failure?.status==='rejected')throw failure.reason;
    }
    await this.syncDirectory(directory);for(const record of records)await this.catalogTierFile(namespace,record.key);await this.layout.durable();});
  }
  /** Deliberately staged. Callers must flushNamespace before returning any durable receipt. */
  async stageAlias(namespace:string,key:string,alias:string):Promise<{winner:Uint8Array}>{
    const content=await this.read(namespace,key);check(key!==alias&&sha256(content)===key,'STORAGE_ALIAS_INTEGRITY',500);
    const records=RECORD_LAYOUT_NAMESPACES.has(namespace);
    if(records){const prior=await this.layout.read(namespace,alias);if(prior)return {winner:prior};}
    if(this.writesRecords(namespace)){
      const foldedAlias=await this.readFolded(namespace,alias);if(foldedAlias)return {winner:foldedAlias};
      if(await this.cold?.contains(namespace,alias))return {winner:await this.read(namespace,alias)};
      const fileAlias=await this.legacyRecord(namespace,alias);if(fileAlias)return {winner:fileAlias};
      // Staged like a link: flushNamespace makes it durable. A content key outside the layout is copied once.
      return {winner:await this.layout.alias(namespace,key,alias,content)};
    }
    if(records&&await this.layout.has(namespace,key))return {winner:await this.publish(namespace,alias,content)};
    const directory=await this.directory(namespace),target=this.filename(directory,key),slot=this.filename(directory,alias);
    const foldedAlias=await this.readFolded(namespace,alias);if(foldedAlias)return {winner:foldedAlias};
    const foldedKey=await this.readFolded(namespace,key);if(foldedKey)return {winner:await this.publish(namespace,alias,foldedKey)};
    if(await this.cold?.contains(namespace,alias))return {winner:await this.read(namespace,alias)};
    if(await this.cold?.contains(namespace,key))return {winner:await this.publish(namespace,alias,await this.read(namespace,key))};
    return this.tierPublication(async()=>{await this.reserveTierFile(namespace,alias,content.length);
    try{await fs.link(target,slot);this.count(namespace,{created_records:1,created_names:1});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
    const staged=this.stagedTierFiles.get(namespace)??new Set<string>();staged.add(alias);this.stagedTierFiles.set(namespace,staged);
    return {winner:await this.read(namespace,alias)};});
  }
  async flushNamespace(namespace:string):Promise<void>{
    if(this.writesRecords(namespace)){await this.layout.durable();return;}
    await this.syncDirectory(await this.directory(namespace));
    for(const key of this.stagedTierFiles.get(namespace)??[])await this.catalogTierFile(namespace,key);
    this.stagedTierFiles.delete(namespace);await this.layout.durable();
  }
  /** A synced 0600 temporary renamed over the key: readers see the old or the new document, never a torn one. */
  async replace(namespace:string,key:string,bytes:Uint8Array):Promise<void>{
    return this.ingressChange(namespace,()=>this.replaceOwned(namespace,key,bytes),[key]);
  }
  private async replaceOwned(namespace:string,key:string,bytes:Uint8Array):Promise<void>{
    this.filename(this.root,key);
    if(RECORD_LAYOUT_NAMESPACES.has(namespace)&&(await this.layout.has(namespace,key)||this.writesRecords(namespace)&&!await this.legacyRecord(namespace,key))){
      await this.prepareRecordNamespace(namespace);
      if(namespace==='objects'&&this.segmentRoot){await this.layout.segmentDirectory();await this.reserve(bytes.length,this.segmentRoot);}
      await this.sessions.database(true);await this.reserve(bytes.length);
      if(namespace==='objects'){
        const pending=await this.layout.pendingObject();try{
          try{await pending.handle.writeFile(bytes);await pending.handle.sync();}finally{await pending.handle.close();}
          await this.layout.commitObject(pending.path,key,bytes.length,true);
        }finally{await fs.unlink(pending.path).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});}
      }else await this.layout.replace(namespace,key,bytes);
      await this.layout.durable();return;
    }
    return this.tierPublication(async()=>{const directory=await this.directory(namespace);
    if((TIER_NAMESPACES as readonly string[]).includes(namespace)||namespace==='session-finals')await this.markEmptyTierNamespace(namespace);
    if(namespace==='raw-ingress')await this.markEmptyTierIngress();
    const target=this.filename(directory,key),temporary=join(directory,`.pending-${randomUUID()}`);
    await this.reserve(bytes.length);
    const handle=await fs.open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
    try{
      try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
      const prior=await fs.lstat(target).then(stat=>stat.nlink,error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return 0;throw error;});
      await this.reserveTierFile(namespace,key,bytes.length);
      if(namespace==='raw-ingress'){await this.layout.stageTierIngressFile(key,bytes,false);await this.layout.durable();}
      await fs.rename(temporary,target);await this.syncDirectory(directory);await this.catalogTierFile(namespace,key);await this.layout.durable();
      if(namespace==='raw-ingress'){await this.layout.stageTierIngressFile(key,bytes,true);await this.layout.durable();}
      this.count(namespace,{created_records:1,created_names:prior?0:1,created_inodes:1,created_bytes:bytes.length,freed_inodes:prior===1?1:0});
    }finally{await fs.unlink(temporary).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});}});
  }
  prepareCapture(){return this.withOriginalWrite(async()=>{await this.directory('raw-ingress');await this.reserve(4096*5);
    for(const namespace of ['objects','source-clock-bases','archive-alerts','archive-alert-deliveries'])await this.directory(namespace);
    await this.prepareIngressReserve();await this.refillIngressReserve(true);});}
  // A physically allocated emergency pool, consumed only by durable producer admission.
  private async prepareIngressReserve(){
    if(!this.ingressReserve)this.ingressReserve=(async()=>{
      await this.directory('raw-ingress');const path=join(this.root,'.raw-ingress-reserve');
      let handle;try{handle=await fs.open(path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);}
      catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
        const existing=await fs.lstat(path);check(existing.isFile()&&!existing.isSymbolicLink()&&existing.size<=64*1024*1024&&existing.blocks*512>=existing.size,'UNSAFE_STORAGE_RESERVE');return;}
      try{await this.reserve(64*1024*1024);await this.refillIngressReserve(true);}
      catch(error){await fs.unlink(path);throw error;}
      finally{await handle.close();}await this.syncDirectory(this.root);
    })().catch(error=>{this.ingressReserve=undefined;throw error;});
    await this.ingressReserve;
  }
  private async refillIngressReserve(required=false){
    const work=async()=>{
      const handle=await fs.open(join(this.root,'.raw-ingress-reserve'),constants.O_WRONLY|constants.O_APPEND|constants.O_NOFOLLOW);
      try{const current=await handle.stat(),needed=64*1024*1024-current.size;
        check(current.isFile()&&needed>=0&&current.blocks*512>=current.size,'UNSAFE_STORAGE_RESERVE');
        if(!needed)return;
        if(!await this.reserveFits(needed)){
          if(required)throw Object.assign(new Error('L5_CAPTURE_PREPARATION_PAUSED: reserve cannot be replenished'),{code:'ENOSPC'});return;}
        const block=Buffer.alloc(1024*1024);
        for(let remaining=needed;remaining>0;remaining-=block.length)await handle.writeFile(block.subarray(0,Math.min(remaining,block.length)));
        await handle.sync();
      }finally{await handle.close();}
    };
    const result=this.reserveClaims.then(work);this.reserveClaims=result.catch(()=>{});
    try{await result;}catch(error){this.reportReserve(error);if(required)throw error;}
  }
  private async claimIngressReserve(bytes:number,notify=true,cleanup=false){
    // Owner cleanup must stay writable below the capture floor to reclaim explicitly selected originals.
    const fits=async()=>{if(!cleanup)return this.reserveFits(bytes);
      const stat=await fs.statfs(this.root);return stat.bavail*stat.bsize>=bytes;};
    if(await fits())return;
    if(notify){await this.reportPressure(bytes);
      await this.reclaim(bytes);}
    if(cleanup)await this.prepareIngressReserve();
    const work=async()=>{
      if(await fits())return;
      const handle=await fs.open(join(this.root,'.raw-ingress-reserve'),constants.O_RDWR|constants.O_NOFOLLOW);
      try{const current=await handle.stat(),claim=Math.ceil((bytes+4096)/4096)*4096;
        check(current.isFile()&&!current.isSymbolicLink(),'UNSAFE_STORAGE_RESERVE');
        if(current.size<claim)throw Object.assign(new Error('L5_RAW_INGRESS_PAUSED: emergency reserve exhausted'),{code:'ENOSPC'});
        await handle.truncate(current.size-claim);await handle.sync();
      }finally{await handle.close();}
    };
    const claimed=this.reserveClaims.then(work);this.reserveClaims=claimed.catch(()=>{});
    try{await claimed;}catch(error){if(notify)this.reportReserve(error);throw error;}
  }
  async publishIngressMeta(namespace:string,key:string,bytes:Uint8Array,onVisible?:()=>void){
    check(['archive-alerts','archive-alert-deliveries','source-clock-bases','owner-deletions'].includes(namespace)&&(namespace==='owner-deletions'||bytes.length<=1024*1024),'INVALID_INGRESS_METADATA_NAMESPACE');
    if(namespace!=='owner-deletions')await this.prepareIngressReserve();return this.publishLocal(namespace,key,bytes,true,false,false,true,onVisible);
  }
  async publishIngress(key:string,metadata:Uint8Array,hash:string,payload:Uint8Array,beforeWrite?:()=>Promise<void>){
    try{await this.withOriginalWrite(()=>this.ingressChange('raw-ingress',()=>this.publishIngressOwned(key,metadata,hash,payload,beforeWrite),[key]));}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOSPC'){await this.reportPressure(payload.length+metadata.length,error);
      await this.reclaim(payload.length+metadata.length);}throw error;}
  }
  async publishIngressBatch(records:{key:string;metadata:Uint8Array;hash:string;payload:Uint8Array;beforeWrite:()=>Promise<void>}[]){
    try{await this.withOriginalWrite(()=>this.ingressChange('raw-ingress',async()=>{
      await this.prepareIngressReserve();for(const record of records)await record.beforeWrite();
      const write=async(namespace:string)=>{
        // Records writer: the whole batch is one segment append (originals) or one transaction (metadata) and one fence.
        if(this.writesRecords(namespace)){
          const batch=records.map(record=>namespace==='objects'?{key:record.hash,bytes:record.payload}:{key:record.key,bytes:record.metadata});
          for(const record of batch)check(sha256(record.bytes)===record.key,'RAW_INGRESS_PAYLOAD_INTEGRITY');
          const stored=await this.publishRecords(namespace,batch,{ingress:true});
          for(const [n,record] of batch.entries())check(Buffer.from(stored[n]!).equals(Buffer.from(record.bytes)),'RAW_INGRESS_METADATA_CONFLICT',409);
          return;
        }
        for(let offset=0;offset<records.length;offset+=8){
          const results=await Promise.allSettled(records.slice(offset,offset+8).map(async record=>{
            const bytes=namespace==='objects'?record.payload:record.metadata,key=namespace==='objects'?record.hash:record.key;
            check(sha256(bytes)===key,'RAW_INGRESS_PAYLOAD_INTEGRITY');
            const stored=await this.publishLocal(namespace,key,bytes,true,true,false,false);
            check(Buffer.from(stored).equals(Buffer.from(bytes)),'RAW_INGRESS_METADATA_CONFLICT',409);
          }));
          const failure=results.find(result=>result.status==='rejected');if(failure?.status==='rejected')throw failure.reason;
        }
        await this.flushNamespace(namespace);
      };
      await write('objects');await write('raw-ingress');
    },records.map(record=>record.key)));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOSPC'){
      const bytes=records.reduce((n,x)=>n+x.payload.length+x.metadata.length,0);
      await this.reportPressure(bytes,error);await this.reclaim(bytes);}throw error;}
  }
  private async publishIngressOwned(key:string,metadata:Uint8Array,hash:string,payload:Uint8Array,beforeWrite?:()=>Promise<void>){
    await this.prepareIngressReserve();await beforeWrite?.();
    check(sha256(payload)===hash,'RAW_INGRESS_PAYLOAD_INTEGRITY');
    check(sha256(await this.publishLocal('objects',hash,payload,true))===hash,'RAW_INGRESS_PAYLOAD_INTEGRITY',500);
    const stored=await this.publishLocal('raw-ingress',key,metadata,true);
    check(Buffer.from(stored).equals(Buffer.from(metadata)),'RAW_INGRESS_METADATA_CONFLICT',409);
  }
  async removeIngress(key:string){return this.withOriginalWrite(()=>this.ingressChange('raw-ingress',()=>this.removeIngressOwned(key),[key]));}
  private async removeIngressOwned(key:string){
    // A lost removal is safe: admission recovery replays the record idempotently.
    await this.layout.remove([{namespace:'raw-ingress',key}],false);
    const directory=await this.directory('raw-ingress');
    try{const stat=await fs.lstat(this.filename(directory,key));await fs.unlink(this.filename(directory,key));await this.syncDirectory(directory);
      this.count('raw-ingress',{removed_records:1,removed_names:1,freed_inodes:stat.nlink===1?1:0});}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    await this.layout.removeTierIngressFile(key);
    await this.refillIngressReserve();
  }
  async putObject(bytes: Uint8Array): Promise<string> {
    const hash = sha256(bytes);
    const stored = await this.publish('objects', hash, bytes);
    check(sha256(stored) === hash, 'STORAGE_INTEGRITY_FAILURE', 500);
    return hash;
  }
}
