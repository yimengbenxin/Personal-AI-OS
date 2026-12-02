import {promises as fs} from 'node:fs';
import {createHash} from 'node:crypto';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {configureSqlite,openReadOnlySnapshot} from './owner-db.ts';
import {gzip,gunzip,createGzip} from 'node:zlib';
import {Readable} from 'node:stream';
import {once} from 'node:events';
import {promisify} from 'node:util';
import {spawn} from 'node:child_process';
import {canonical,check,sha256} from './contracts.ts';

/** deadline is an absolute performance.now() timestamp; zero-byte calls only check admission. */
export type ColdGate = ((bytes:number)=>void) & {deadline?:number;signal?:AbortSignal};
function checkColdGate(gate?:ColdGate){
  gate?.(0);if(gate?.signal?.aborted)throw gate.signal.reason;
  check(gate?.deadline===undefined||performance.now()<gate.deadline,'COLD_TICK_DEADLINE');
}
export interface ColdConfig {url:string;username:string;password_file:string}
export interface ColdRecord {namespace:string;key:string;bytes:Uint8Array;format?:string}
interface Item {namespace:string;key:string;hash:string;size:number;offset:number;block:number}
interface Block {codec:'gzip'|'flac';format?:string;offset:number;size:number;decoded:number;hash?:string}
interface Pack {schema:'paios.cold.v1';items:Item[];blocks:Block[]}
export interface ColdMultipartSource {
  namespace:string;key:string;size:number;hash:string;identity:string;format?:string;bytes?:Uint8Array;
  read:(offset:number,length:number)=>Promise<Uint8Array>;validate:()=>Promise<void>;
}
interface MultipartPlan {namespace:string;key:string;size:number;hash:string;identity:string;format?:string;parts:{offset:number;size:number;hash:string;pack?:string}[]}
const multipartSchema=`CREATE TABLE IF NOT EXISTS cold_jobs(namespace TEXT,key TEXT,plan TEXT NOT NULL,anchor TEXT,PRIMARY KEY(namespace,key));
  CREATE TABLE IF NOT EXISTS cold_parts(namespace TEXT,key TEXT,ordinal INTEGER,pack TEXT NOT NULL,PRIMARY KEY(namespace,key,ordinal)); CREATE INDEX IF NOT EXISTS cold_parts_pack ON cold_parts(pack); CREATE INDEX IF NOT EXISTS cold_jobs_anchor ON cold_jobs(anchor); CREATE TABLE IF NOT EXISTS cold_verifications(anchor TEXT PRIMARY KEY,plan TEXT NOT NULL,next INTEGER NOT NULL);`;
export interface ColdLocation {namespace:string;key:string;pack:string;size:number;hash:string}
const DECODE=64*1024*1024,WIRE=80*1024*1024,HEADER=1024*1024,OPENED=16*1024*1024,compress=promisify(gzip),expand=promisify(gunzip);
// Transport, lossless codec and derived locations only. RawArchive owns lifecycle decisions.
export class ColdStorage {
  private multipartAvailable=false;private db:DatabaseSync|undefined;private opening:Promise<void>|undefined;
  private tail:Promise<unknown>=Promise.resolve();private queued=0;private running=0;private inputBytes=0;
  snapshot(){return {active:this.running,queued:this.queued-this.running,max_jobs:9,input_bytes:this.inputBytes,
    max_input_bytes:DECODE,max_wire_bytes:WIRE,max_decoded_bytes:DECODE,cache_bytes:[...this.cache.values()].reduce((n,b)=>n+b.length,this.headerBytes)};}
  private flights=new Map<string,Promise<unknown>>();private cache=new Map<string,Buffer>();
  // Opened packs, least recently used first. A pack is content-addressed and immutable, so its header never goes stale.
  private headers=new Map<string,{pack:Pack;end:number;data:Buffer|undefined;bytes:number}>();private headerBytes=0;
  private readonly readOnly:boolean;
  private closeSnapshot:(()=>void)|undefined;
  private hotRoot:string;private config:ColdConfig;private deadline:number;
  constructor(hotRoot:string,config:ColdConfig,deadline=300000,readOnly=false){
    this.readOnly=readOnly;this.config=config;this.deadline=deadline;
    this.hotRoot=resolve(hotRoot);const url=new URL(config.url);
    check(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash,'COLD_URL_INVALID');
  }
  private async index(){
    if(this.readOnly){
      if(this.db)return this.db;
      const path=join(this.hotRoot,'cold.sqlite');
      try{const stat=await fs.lstat(path);check(stat.isFile()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');const snapshot=openReadOnlySnapshot(path);this.db=snapshot.db;this.closeSnapshot=snapshot.close;}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
        this.db=new DatabaseSync(':memory:');this.db.exec('CREATE TABLE locations(namespace TEXT,key TEXT,pack TEXT,size INTEGER,hash TEXT); CREATE TABLE packs(key TEXT,size INTEGER)');}
      this.multipartAvailable=!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='cold_jobs'").get();return this.db;
    }
    if(this.db)return this.db;
    await (this.opening??=fs.mkdir(this.hotRoot,{recursive:true,mode:0o700}).then(async()=>{
      const stat=await fs.lstat(this.hotRoot);check(stat.isDirectory()&&!stat.isSymbolicLink(),'UNSAFE_STORAGE_ROOT');
      try{const s=await fs.lstat(join(this.hotRoot,'cold.sqlite'));check(s.isFile()&&!s.isSymbolicLink(),'UNSAFE_STORAGE_OBJECT');}
      catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
      const db=new DatabaseSync(join(this.hotRoot,'cold.sqlite'));
      try{configureSqlite(db);
        db.exec('CREATE TABLE IF NOT EXISTS locations(namespace TEXT NOT NULL,key TEXT NOT NULL,pack TEXT NOT NULL,size INTEGER NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(namespace,key)); CREATE INDEX IF NOT EXISTS locations_pack ON locations(pack); CREATE TABLE IF NOT EXISTS packs(key TEXT PRIMARY KEY,size INTEGER NOT NULL,replaceable INTEGER NOT NULL DEFAULT 0);');
        const replaceable=()=>db.prepare('PRAGMA table_info(packs)').all().some(row=>row.name==='replaceable');
        if(!replaceable()){db.exec('BEGIN IMMEDIATE');try{
          // Existing packs may be the only copy pinned by a detached snapshot, even when no current location refers to them.
          if(!replaceable())db.exec('ALTER TABLE packs ADD COLUMN replaceable INTEGER NOT NULL DEFAULT 0');
          db.exec('COMMIT');
        }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}}
        db.exec(multipartSchema);
        this.multipartAvailable=true;await fs.chmod(join(this.hotRoot,'cold.sqlite'),0o600);this.db=db;
      }catch(error){db.close();throw error;}
    }).finally(()=>{this.opening=undefined;}));return this.db!;
  }
  private job<T>(task:()=>Promise<T>,gate?:ColdGate):Promise<T>{
    // Allow one additional cancellable tier job when the normal queue is full.
    check(this.queued<(gate?9:8),'COLD_BUDGET_BUSY',503);this.queued++;let started=false,counted=true;
    const release=()=>{if(counted){counted=false;this.queued--;}};
    const work=this.tail.then(async()=>{started=true;checkColdGate(gate);this.running++;try{return await task();}finally{this.running--;}});this.tail=work.catch(()=>{});
    const settled=work.finally(release);
    if(!gate)return settled;
    return new Promise<T>((done,fail)=>{const stop=()=>{try{checkColdGate(gate);}catch(error){if(!started)release();cleanup();fail(error);}},cleanup=()=>{clearInterval(timer);clearTimeout(deadlineTimer);gate.signal?.removeEventListener('abort',stop);};
      const timer=setInterval(stop,25),deadlineTimer=gate.deadline!==undefined&&Number.isFinite(gate.deadline)?setTimeout(stop,Math.max(0,gate.deadline-performance.now())):undefined;gate.signal?.addEventListener('abort',stop,{once:true});settled.then(value=>{cleanup();done(value);},error=>{cleanup();fail(error);});stop();
    });
  }
  private shared<T>(key:string,task:()=>Promise<T>):Promise<T>{
    const existing=this.flights.get(key);if(existing)return existing as Promise<T>;
    const work=this.job(task).finally(()=>{this.flights.delete(key);});this.flights.set(key,work);return work;
  }
  private async http(ref:string,method='GET',body?:Uint8Array,range?:[number,number],bound=WIRE,expected?:number,destination?:Buffer,beforeUpload?:ColdGate,uploadChunk?:(bytes:number)=>Promise<void>,gate?:ColdGate){
    check((method==='MKCOL'&&ref==='backups')||/^(?:[a-f0-9]{64}\.l5pack|backups\/[A-Za-z0-9][A-Za-z0-9_.-]{0,199}|originals\/\d{4}-\d{2}-\d{2}\/[a-zA-Z0-9_-]+\.jpg)$/u.test(ref),'COLD_REFERENCE_INVALID');
    const password=(await fs.readFile(this.config.password_file,'utf8')).trimEnd();
    const controller=new AbortController();let gateError:unknown;
    const stop=()=>{try{checkColdGate(gate);}catch(error){gateError??=error;controller.abort();}};
    const timer=setTimeout(()=>controller.abort(),this.deadline);
    const tick=gate?setInterval(stop,25):undefined;
    const deadlineTimer=gate?.deadline!==undefined&&Number.isFinite(gate.deadline)?setTimeout(stop,Math.max(0,gate.deadline-performance.now())):undefined;
    gate?.signal?.addEventListener('abort',stop,{once:true});
    try{stop();if(controller.signal.aborted)throw gateError??controller.signal.reason;
      let offset=0,uploadError:unknown;
      const upload=body?new ReadableStream<Uint8Array>({async pull(stream){
        if(offset===body.byteLength){stream.close();return;}
        const end=Math.min(offset+16*1024,body.byteLength);
        try{checkColdGate(gate);await uploadChunk?.(end-offset);checkColdGate(gate);stream.enqueue(body.subarray(offset,end));offset=end;}
        catch(error){uploadError=error;stream.error(error);}
      }},{highWaterMark:0}):undefined;
      if(body)beforeUpload?.(body.byteLength);
      const response=await fetch(`${this.config.url.replace(/\/$/u,'')}/${ref}`,{method,redirect:'error',signal:controller.signal,
        headers:{Authorization:`Basic ${Buffer.from(`${this.config.username}:${password}`).toString('base64')}`,
          ...(range?{Range:`bytes=${range[0]}-${range[1]}`}:{ }),...(body?{'Content-Length':String(body.byteLength)}:{})},
        ...(upload?{body:upload,duplex:'half' as const}:{})}).catch(error=>{throw uploadError??error;});
      check(method==='MKCOL'?[201,405].includes(response.status):response.ok||(method==='DELETE'&&response.status===404),'COLD_HTTP_FAILED',503);
      if(range)check(response.status===206&&response.headers.get('content-range')?.startsWith(`bytes ${range[0]}-${range[1]}/`),'COLD_RANGE_INVALID',502);
      const length=expected??(range?range[1]-range[0]+1:undefined);
      check(length===undefined||Number.isSafeInteger(length)&&length>=0&&length<=bound,'COLD_RESPONSE_LIMIT',502);
      const target=destination??(length===undefined?undefined:Buffer.allocUnsafe(length));
      const parts:Buffer[]=[];let size=0;
      for await(const part of response.body??[]){checkColdGate(gate);size+=part.length;check(size<=bound,'COLD_RESPONSE_LIMIT',502);
        check(length===undefined||size<=length,range?'COLD_RESPONSE_LIMIT':'COLD_COPY_INTEGRITY',range?502:500);
        if(target)target.set(part,size-part.length);else parts.push(Buffer.from(part.buffer,part.byteOffset,part.byteLength));}
      check(length===undefined||size===length,range?'COLD_RANGE_TRUNCATED':'COLD_COPY_INTEGRITY',range?502:500);const bytes=target??Buffer.concat(parts);parts.length=0;return bytes;
    }catch(error){throw gateError??error;}finally{controller.abort();clearTimeout(timer);clearInterval(tick);clearTimeout(deadlineTimer);gate?.signal?.removeEventListener('abort',stop);}
  }
  private async codec(data:Uint8Array|Uint8Array[],format:string,decode=false,bound=WIRE,gate?:ColdGate):Promise<Buffer>{
    checkColdGate(gate);
    const pcm=/^pcm_s16le:(\d+):([12])$/u.exec(format);check(pcm,'COLD_PCM_FORMAT');
    return new Promise((done,fail)=>{
      const args=decode?['-i','pipe:0','-c:a','pcm_s16le','-f','s16le','pipe:1']:
        ['-f','s16le','-ar',pcm[1]!,'-ac',pcm[2]!,'-i','pipe:0','-c:a','flac','-threads','1','-metadata_header_padding','0','-f','flac','pipe:1'];
      const command=process.platform==='linux'?'ionice':'nice',priority=process.platform==='linux'?['-c','3','nice','-n','15']:['-n','15'];
      const child=spawn(command,[...priority,'ffmpeg','-v','error','-threads','1',...args],{stdio:['pipe','pipe','pipe']}),parts:Buffer[]=[],decoded=decode?Buffer.allocUnsafe(bound):undefined;let size=0,errors='';
      const pipeClosed=new AbortController();let failure:Error|undefined,inputFinished=false;
      const stop=(error:Error)=>{failure??=error;child.kill('SIGKILL');},timer=setTimeout(()=>stop(new Error('COLD_CODEC_TIMEOUT')),30000);
      const checkGate=()=>{try{checkColdGate(gate);}catch(error){stop(error as Error);}},tick=gate?setInterval(checkGate,25):undefined;
      const gateTimer=gate?.deadline!==undefined&&Number.isFinite(gate.deadline)?setTimeout(checkGate,Math.max(0,gate.deadline-performance.now())):undefined;gate?.signal?.addEventListener('abort',checkGate,{once:true});
      child.stdout.on('data',part=>{size+=part.length;if(size>bound)stop(new Error('COLD_CODEC_OUTPUT_LIMIT'));else if(decoded)part.copy(decoded,size-part.length);else parts.push(part);});
      child.stderr.on('data',part=>{errors=(errors+String(part)).slice(-4096);});child.on('error',stop);child.stdin.on('error',stop);
      child.on('close',code=>{
        clearTimeout(timer);clearInterval(tick);clearTimeout(gateTimer);gate?.signal?.removeEventListener('abort',checkGate);pipeClosed.abort();
        if(!inputFinished)failure??=new Error('COLD_CODEC_INPUT_CLOSED');
        const bytes=!failure&&code===0?(decoded?.subarray(0,size)??Buffer.concat(parts)):undefined;parts.length=0;
        bytes?done(bytes):fail(failure??new Error(`COLD_FLAC_FAILED: ${errors}`));
      });
      void (async()=>{try{
        for(const part of Array.isArray(data)?data:[data]){checkColdGate(gate);if(!child.stdin.write(part))await once(child.stdin,'drain',{signal:pipeClosed.signal});}
        child.stdin.end();inputFinished=true;
      }catch(error){if(!pipeClosed.signal.aborted)stop(error as Error);}})();
    });
  }
  private async header(key:string,size:number,data?:Buffer,gate?:ColdGate){
    checkColdGate(gate);
    check(/^[a-f0-9]{64}$/u.test(key)&&size<=WIRE,'COLD_PACK_FORMAT',500);
    const prefix=data?.subarray(0,8)??await this.http(`${key}.l5pack`,'GET',undefined,[0,7],8,undefined,undefined,undefined,undefined,gate);
    check(prefix.toString('utf8',0,4)==='L5P1','COLD_PACK_FORMAT',500);const end=8+prefix.readUInt32BE(4);
    check(end<=size&&end<=HEADER,'COLD_HEADER_LIMIT',500);
    const bytes=data?.subarray(8,end)??await this.http(`${key}.l5pack`,'GET',undefined,[8,end-1],HEADER,undefined,undefined,undefined,undefined,gate);
    const pack=JSON.parse((await expand(bytes,{maxOutputLength:HEADER})).toString()) as Pack;
    checkColdGate(gate);
    check(pack.schema==='paios.cold.v1'&&Array.isArray(pack.items)&&Array.isArray(pack.blocks),'COLD_PACK_FORMAT',500);
    check(pack.blocks.reduce((sum,b)=>sum+b.decoded,0)<=DECODE,'COLD_DECODE_LIMIT',500);
    for(const b of pack.blocks)check(['gzip','flac'].includes(b.codec)&&Number.isSafeInteger(b.offset)&&b.offset>=0&&Number.isSafeInteger(b.size)&&b.size>0&&end+b.offset+b.size<=size&&Number.isSafeInteger(b.decoded)&&b.decoded>=0,'COLD_BLOCK_INVALID',500);
    for(const i of pack.items)check(/^[a-z][a-z0-9-]{0,40}$/u.test(i.namespace)&&/^[a-f0-9]{64}$/u.test(i.key)&&pack.blocks[i.block]&&Number.isSafeInteger(i.offset)&&i.offset>=0&&Number.isSafeInteger(i.size)&&i.size>=0&&i.offset+i.size<=pack.blocks[i.block]!.decoded&&/^[a-f0-9]{64}$/u.test(i.hash),'COLD_ITEM_INVALID',500);
    return {pack,end};
  }
  /** One ranged GET carries the header (end<=HEADER) and, for a pack of at most HEADER bytes, every block. */
  private async open(key:string,size:number,gate?:ColdGate){
    const window=await this.http(`${key}.l5pack`,'GET',undefined,[0,Math.min(size,HEADER)-1],HEADER,undefined,undefined,undefined,undefined,gate);
    const {pack,end}=await this.header(key,size,window,gate),data=window.length===size?window:undefined,opened={pack,end,data,bytes:data?.length??end};
    this.headers.set(key,opened);this.headerBytes+=opened.bytes;
    for(const old of this.headers.keys()){if(this.headerBytes<=OPENED)break;this.dropPack(old);}
    return opened;
  }
  private dropPack(key:string){const opened=this.headers.get(key);if(opened){this.headers.delete(key);this.headerBytes-=opened.bytes;}}
  private async block(key:string,pack:Pack,end:number,n:number,data?:Buffer,gate?:ColdGate,reuse=false){
    checkColdGate(gate);
    const b=pack.blocks[n]!,ref=`${key}:${n}`,cached=reuse&&this.cache.get(ref);if(cached)return cached;
    const start=end+b.offset,encoded=data&&start+b.size<=data.length?data.subarray(start,start+b.size):
      await this.http(`${key}.l5pack`,'GET',undefined,[start,start+b.size-1],b.size,undefined,undefined,undefined,undefined,gate);
    check(!b.hash||await this.digest(encoded,gate)===b.hash,'COLD_BLOCK_INTEGRITY',500);
    const decoded=b.codec==='flac'?await this.codec(encoded,b.format!,true,b.decoded,gate):await expand(encoded,{maxOutputLength:b.decoded});
    checkColdGate(gate);check(decoded.length===b.decoded,'COLD_PACK_INTEGRITY',500);
    for(const i of pack.items.filter(i=>i.block===n))check(await this.digest(decoded.subarray(i.offset,i.offset+i.size),gate)===i.hash&&(i.namespace!=='objects'||i.key===i.hash),'COLD_OBJECT_INTEGRITY',500);
    if(reuse){this.cache.clear();this.cache.set(ref,decoded);}return decoded;
  }
  async locations(selection?:Pick<ColdRecord,'namespace'|'key'>[],pack?:string){
    const db=await this.index(),query='SELECT namespace,key,pack,size,hash FROM locations';
    if(selection){const find=db.prepare(query+' WHERE namespace=? AND key=?'+(pack?' AND pack=?':''));return selection.map(r=>find.get(...(pack?[r.namespace,r.key,pack]:[r.namespace,r.key]))).filter(Boolean) as unknown as ColdLocation[];}
    return db.prepare(query+(pack?' WHERE pack=?':'')).all(...(pack?[pack]:[])) as unknown as ColdLocation[];
  }
  /** A correlated probe per pack keeps the tier tick to an index seek; `IN (SELECT pack ...)` scanned every location first. */
  private get referenced(){return `EXISTS (SELECT 1 FROM locations l WHERE l.pack=p.key)`+(this.multipartAvailable?` OR EXISTS (SELECT 1 FROM cold_parts c WHERE c.pack=p.key) OR EXISTS (SELECT 1 FROM cold_jobs j WHERE j.anchor=p.key)`:``);}
  async packs(referenced:boolean|'unreferenced'=false,after='',limit=Number.MAX_SAFE_INTEGER){return (await this.index()).prepare('SELECT key,size FROM packs p WHERE key>?'+(referenced?' AND '+(referenced==='unreferenced'?'NOT ':'')+'('+this.referenced+')':'')+' ORDER BY key LIMIT ?').all(after,limit) as unknown as {key:string;size:number}[];}
  async keys(namespace:string){return (await this.index()).prepare('SELECT key FROM locations WHERE namespace=? ORDER BY key').all(namespace).map(r=>String(r.key));}
  async contains(namespace:string,key:string){return (await this.locations([{namespace,key}])).length>0;}
  async isMultipartPack(pack:string){const db=await this.index();return this.multipartAvailable&&!!db.prepare('SELECT 1 FROM cold_jobs WHERE anchor=?').get(pack);}
  async pendingMultipart(records:Pick<ColdRecord,'namespace'|'key'>[],gate?:ColdGate){
    const db=await this.index();if(!this.multipartAvailable)return -1;
    const find=db.prepare('SELECT 1 FROM cold_jobs WHERE namespace=? AND key=? AND anchor IS NULL');
    for(let index=0;index<records.length;index++){checkColdGate(gate);const record=records[index]!;
      if(find.get(record.namespace,record.key))return index;if(index%64===63)await yieldTurn();}
    return -1;
  }
  async read(namespace:string,key:string,gate?:ColdGate):Promise<Uint8Array>{
    checkColdGate(gate);
    const loc=(await this.locations([{namespace,key}]))[0];if(!loc)throw Object.assign(new Error('cold object absent'),{code:'ENOENT'});
    if(this.multipartAvailable&&(await this.index()).prepare('SELECT 1 FROM cold_jobs WHERE anchor=?').get(loc.pack))return (await this.records(loc.pack,gate)).find(r=>r.namespace===namespace&&r.key===key)!.bytes;
    const size=Number((await this.index()).prepare('SELECT size FROM packs WHERE key=?').get(loc.pack)!.size);
    const hit=this.headers.get(loc.pack);if(hit){this.headers.delete(loc.pack);this.headers.set(loc.pack,hit);}
    const opened=hit??await (gate?this.job(()=>this.open(loc.pack,size,gate),gate):this.shared(`${loc.pack}:header`,()=>this.open(loc.pack,size)));
    const {pack,end,data}=opened,item=pack.items.find(i=>i.namespace===namespace&&i.key===key);check(item,'COLD_LOCATION_INVALID',500);
    // A gzip block already in memory needs no queue slot. Every read still verifies its block; a failure refetches the pack next time.
    const decoded=await (data&&pack.blocks[item.block]!.codec==='gzip'?this.block(loc.pack,pack,end,item.block,data,gate,true):
      gate?this.job(()=>this.block(loc.pack,pack,end,item.block,data,gate,true),gate):this.shared(`${loc.pack}:${item.block}`,()=>this.block(loc.pack,pack,end,item.block,data,undefined,true)))
      .catch(error=>{if(data)this.dropPack(loc.pack);throw error;});
    const bytes=decoded.subarray(item.offset,item.offset+item.size);
    check(bytes.length===loc.size&&await this.digest(bytes,gate)===loc.hash,'COLD_OBJECT_INTEGRITY',500);return Buffer.from(bytes);
  }
  private async unpack(data:Buffer,key:string,size:number,gate?:ColdGate):Promise<ColdRecord[]>{
    check(data.length===size&&await this.digest(data,gate)===key,'COLD_COPY_INTEGRITY',500);
    const {pack,end}=await this.header(key,size,data,gate),blocks:Buffer[]=[];
    for(let n=0;n<pack.blocks.length;n++)blocks.push(await this.block(key,pack,end,n,data,gate));
    return pack.items.map(i=>({namespace:i.namespace,key:i.key,bytes:blocks[i.block]!.subarray(i.offset,i.offset+i.size),...(pack.blocks[i.block]!.format?{format:pack.blocks[i.block]!.format!}:{})}));
  }
  private async digest(bytes:Uint8Array,gate?:ColdGate){
    if(!gate)return sha256(bytes);const hash=createHash('sha256');
    for(let offset=0;offset<bytes.length;offset+=512*1024){checkColdGate(gate);hash.update(bytes.subarray(offset,offset+512*1024));if(offset%(4*1024*1024)===0)await yieldTurn();}
    checkColdGate(gate);return hash.digest('hex');
  }
  private multipartPlan(serialized:string,expected:Pick<ColdLocation,'namespace'|'key'|'size'|'hash'>,complete=false):MultipartPlan{
    let plan:MultipartPlan;try{plan=JSON.parse(serialized);}catch{check(false,'COLD_MANIFEST_INTEGRITY',500);}
    const digest=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value);
    check(plan&&plan.namespace===expected.namespace&&plan.key===expected.key&&plan.size===expected.size&&plan.hash===expected.hash&&
      /^[a-z][a-z0-9-]{0,40}$/u.test(plan.namespace)&&!['cold-parts','cold-manifests'].includes(plan.namespace)&&digest(plan.key)&&digest(plan.hash)&&
      (plan.namespace!=='objects'||plan.key===plan.hash)&&Number.isSafeInteger(plan.size)&&plan.size>0&&plan.size<=DECODE&&typeof plan.identity==='string'&&plan.identity.length>0&&
      (plan.format===undefined||typeof plan.format==='string')&&Array.isArray(plan.parts)&&plan.parts.length>0&&plan.parts.length<=4096,'COLD_MANIFEST_INTEGRITY',500);
    let offset=0;const mapped=this.db!.prepare('SELECT ordinal,pack FROM cold_parts WHERE namespace=? AND key=? ORDER BY ordinal').all(plan.namespace,plan.key);let verified=0;
    for(const [ordinal,part] of plan.parts.entries()){check(part&&Number.isSafeInteger(part.offset)&&part.offset===offset&&Number.isSafeInteger(part.size)&&part.size>0&&part.size<=DECODE&&digest(part.hash)&&
        (part.pack===undefined?!complete:digest(part.pack)),'COLD_MANIFEST_INTEGRITY',500);
      offset+=part.size;check(offset<=plan.size,'COLD_MANIFEST_INTEGRITY',500);
      if(part.pack){check(verified===ordinal&&mapped[verified]?.ordinal===verified&&mapped[verified]?.pack===part.pack,'COLD_MANIFEST_INTEGRITY',500);verified++;}
    }
    check(offset===plan.size&&mapped.length===verified,'COLD_MANIFEST_INTEGRITY',500);return plan;
  }
  private async physicalRecords(key:string,gate?:ColdGate):Promise<ColdRecord[]>{
    checkColdGate(gate);const row=(await this.index()).prepare('SELECT size FROM packs WHERE key=?').get(key);check(row,'COLD_LOCATION_INVALID',500);
    const size=Number(row.size);return this.unpack(await this.http(`${key}.l5pack`,'GET',undefined,undefined,WIRE,size,undefined,undefined,undefined,gate),key,size,gate);
  }
  async records(key:string,gate?:ColdGate):Promise<ColdRecord[]>{
    const verify=async()=>{
      checkColdGate(gate);const db=await this.index(),job=this.multipartAvailable?db.prepare('SELECT plan FROM cold_jobs WHERE anchor=?').get(key):undefined;
      const physical=await this.physicalRecords(key,gate);
      if(!job)return physical.filter(r=>!['cold-parts','cold-manifests'].includes(r.namespace));
      const location=(await this.locations(undefined,key))[0];check(location,'COLD_MANIFEST_INTEGRITY',500);
      const plan=this.multipartPlan(String(job.plan),location,true);
      check(physical.length===1&&physical[0]!.namespace==='cold-manifests'&&Buffer.from(physical[0]!.bytes).toString()===canonical(plan),'COLD_MANIFEST_INTEGRITY',500);
      const bytes=Buffer.allocUnsafe(plan.size);for(const part of plan.parts){checkColdGate(gate);
        const records=await this.physicalRecords(part.pack!,gate),r=records[0];
        check(records.length===1&&r?.namespace==='cold-parts'&&r.key===part.hash&&r.bytes.length===part.size&&await this.digest(r.bytes,gate)===part.hash,'COLD_OBJECT_INTEGRITY',500);bytes.set(r.bytes,part.offset);
      }
      checkColdGate(gate);check(await this.digest(bytes,gate)===plan.hash,'COLD_OBJECT_INTEGRITY',500);
      return [{namespace:plan.namespace,key:plan.key,bytes,...(plan.format?{format:plan.format}:{})}];
    };return gate?this.job(verify,gate):this.shared(`${key}:verified`,verify);
  }
  async verifiedRecords(selection?:Pick<ColdRecord,'namespace'|'key'>[],gate?:ColdGate){
    checkColdGate(gate);const rows=await this.locations(selection);for(const key of new Set(rows.map(r=>r.pack)))await this.records(key,gate);checkColdGate(gate);return rows;
  }
  async move(records:ColdRecord[],beforeUpload?:ColdGate,uploadChunk?:(bytes:number)=>Promise<void>):Promise<{pack:string;bytes:number}>{
    if(!beforeUpload)check(this.queued===0,'COLD_BUDGET_BUSY',503);return this.job(()=>this.moveInside(records,beforeUpload,uploadChunk),beforeUpload);
  }
  private async moveInside(records:ColdRecord[],beforeUpload?:ColdGate,uploadChunk?:(bytes:number)=>Promise<void>,publish=true):Promise<{pack:string;bytes:number}>{
    checkColdGate(beforeUpload);this.cache.clear();this.inputBytes=records.reduce((n,r)=>n+r.bytes.length,0);try{
    check(records.length>0&&records.reduce((sum,r)=>sum+r.bytes.length,0)<=DECODE,'COLD_SEGMENT_LIMIT');
    const groups=new Map<string,ColdRecord[]>();for(const r of records){
      check(/^[a-z][a-z0-9-]{0,40}$/u.test(r.namespace)&&/^[a-f0-9]{64}$/u.test(r.key),'INVALID_COLD_RECORD');
      const format=r.format?.startsWith('pcm_s16le:')?r.format:`gzip:${r.namespace==='objects'?'original':'metadata'}`;const group=groups.get(format)??[];group.push(r);groups.set(format,group);}
    const items:Item[]=[],blocks:Block[]=[],encoded:Buffer[]=[];let offset=0;
    for(const [groupKey,group] of groups){const format=groupKey.startsWith('gzip:')?'gzip':groupKey,data=group.map(r=>r.bytes),decoded=data.reduce((n,b)=>n+b.length,0);let inner=0;
      for(const r of group){const hash=await this.digest(r.bytes,beforeUpload);check(r.namespace!=='objects'||hash===r.key,'COLD_ORIGINAL_INTEGRITY',500);items.push({namespace:r.namespace,key:r.key,hash,size:r.bytes.length,offset:inner,block:blocks.length});inner+=r.bytes.length;}
      let bytes:Buffer;
      if(format==='gzip'){const zipper=Readable.from(data).pipe(createGzip({level:1})),parts:Buffer[]=[];let size=0;
        for await(const part of zipper){checkColdGate(beforeUpload);size+=part.length;check(size<=WIRE,'COLD_SEGMENT_LIMIT');parts.push(part);}bytes=Buffer.concat(parts,size);
      }else bytes=await this.codec(data,format,false,WIRE,beforeUpload);
      blocks.push({codec:format==='gzip'?'gzip':'flac',...(format==='gzip'?{}:{format}),offset,size:bytes.length,decoded,hash:await this.digest(bytes,beforeUpload)});encoded.push(bytes);offset+=bytes.length;}
    const metadata=Buffer.from(canonical({schema:'paios.cold.v1',items,blocks}));check(metadata.length<=HEADER,'COLD_HEADER_LIMIT');
    checkColdGate(beforeUpload);const header=await compress(metadata),prefix=Buffer.alloc(8);checkColdGate(beforeUpload);prefix.write('L5P1');prefix.writeUInt32BE(header.length,4);
    check(header.length+8<=HEADER&&header.length+8+offset<=WIRE,'COLD_SEGMENT_LIMIT');
    const data=Buffer.concat([prefix,header,...encoded]);encoded.length=0;const key=await this.digest(data,beforeUpload),size=data.length;
    const db=await this.index(),prior=db.prepare('SELECT replaceable FROM packs WHERE key=?').get(key);
    const referenced=prior&&!!db.prepare('SELECT 1 FROM packs p WHERE p.key=? AND ('+this.referenced+')').get(key);
    db.prepare('INSERT OR IGNORE INTO packs(key,size,replaceable) VALUES(?,?,1)').run(key,size);
    // A published pack may outlive all current locations in a snapshot.
    if(!prior||Number(prior.replaceable)===1&&!referenced)
      await this.http(`${key}.l5pack`,'PUT',data,undefined,HEADER,undefined,undefined,beforeUpload,uploadChunk,beforeUpload);
    checkColdGate(beforeUpload);db.exec('BEGIN IMMEDIATE');try{
      db.prepare('UPDATE packs SET replaceable=0 WHERE key=?').run(key);
      const insert=db.prepare('INSERT INTO locations(namespace,key,pack,size,hash) VALUES(?,?,?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET pack=excluded.pack,size=excluded.size,hash=excluded.hash');
      if(publish)for(const i of items){this.dropMultipart(db,i.namespace,i.key);insert.run(i.namespace,i.key,key,i.size,i.hash);}db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}return {pack:key,bytes:size};
    }finally{this.inputBytes=0;}
  }
  /** One ordinary L5P1 PUT per call. Source authority owns concurrent writes and deletion. */
  async advanceMultipart(source:ColdMultipartSource,partBytes:number,gate?:ColdGate,uploadChunk?:(bytes:number)=>Promise<void>){
    if(!gate)check(this.queued===0,'COLD_BUDGET_BUSY',503);return this.job(async()=>{
      checkColdGate(gate);await source.validate();checkColdGate(gate);const db=await this.index();
      check(/^[a-z][a-z0-9-]{0,40}$/u.test(source.namespace)&&!['cold-parts','cold-manifests'].includes(source.namespace)&&/^[a-f0-9]{64}$/u.test(source.key)&&/^[a-f0-9]{64}$/u.test(source.hash)&&source.size>0&&source.size<=DECODE&&Number.isSafeInteger(source.size),'INVALID_COLD_RECORD');
      check(Number.isSafeInteger(partBytes)&&partBytes>0&&partBytes<=DECODE,'COLD_SEGMENT_LIMIT');
      const row=db.prepare('SELECT plan,anchor FROM cold_jobs WHERE namespace=? AND key=?').get(source.namespace,source.key);
      const persisted=row?this.multipartPlan(String(row.plan),source,!!row.anchor):undefined;
      // A rediscovery may supply a codec hint; an existing plan owns the codec of its verified parts.
      const format=persisted?persisted.format:source.format;
      const pcm=format?.startsWith('pcm_s16le:')?/^pcm_s16le:\d+:([12])$/u.exec(format):undefined;
      check(pcm!==null,'COLD_PCM_FORMAT');const align=pcm?2*Number(pcm[1]):1;partBytes-=partBytes%align;
      check(partBytes>0&&source.size%align===0,'COLD_PCM_FORMAT');
      let plan:MultipartPlan;
      if(persisted){plan=persisted;check(plan.identity===source.identity&&plan.hash===source.hash&&plan.size===source.size,'COLD_SOURCE_CHANGED');
        if(!row!.anchor&&plan.parts.some(part=>!part.pack&&part.size>partBytes)){
          const parts:MultipartPlan['parts']=[];
          for(const part of plan.parts){if(part.pack){parts.push(part);continue;}
            const bytes=source.bytes?.subarray(part.offset,part.offset+part.size)??await source.read(part.offset,part.size);
            check(bytes.length===part.size&&await this.digest(bytes,gate)===part.hash,'COLD_ORIGINAL_INTEGRITY',500);
            for(let offset=0;offset<part.size;offset+=partBytes){const size=Math.min(partBytes,part.size-offset);
              parts.push({offset:part.offset+offset,size,hash:await this.digest(bytes.subarray(offset,offset+size),gate)});}
          }
          check(parts.length<=4096,'COLD_SEGMENT_LIMIT');await source.validate();checkColdGate(gate);plan.parts=parts;
          const updated=db.prepare('UPDATE cold_jobs SET plan=? WHERE namespace=? AND key=? AND plan=? AND anchor IS NULL')
            .run(canonical(plan),source.namespace,source.key,String(row!.plan));check(updated.changes===1,'COLD_SOURCE_CHANGED');
        }}
      else{
        check(source.bytes?.length===source.size&&await this.digest(source.bytes,gate)===source.hash&&(source.namespace!=='objects'||source.key===source.hash),'COLD_ORIGINAL_INTEGRITY',500);checkColdGate(gate);
        check(Math.ceil(source.size/partBytes)<=4096,'COLD_SEGMENT_LIMIT');
        const parts:MultipartPlan['parts']=[];for(let offset=0;offset<source.size;offset+=partBytes){checkColdGate(gate);const size=Math.min(partBytes,source.size-offset);parts.push({offset,size,hash:await this.digest(source.bytes!.subarray(offset,offset+size),gate)});}
        plan={namespace:source.namespace,key:source.key,size:source.size,hash:source.hash,identity:source.identity,...(source.format?{format:source.format}:{}),parts};
        await source.validate();checkColdGate(gate);db.prepare('INSERT INTO cold_jobs(namespace,key,plan) VALUES(?,?,?)').run(source.namespace,source.key,canonical(plan));
      }
      if(row?.anchor)return {complete:true,pack:String(row.anchor),bytes:0};
      const ordinal=plan.parts.findIndex(p=>!p.pack);
      if(ordinal>=0){const part=plan.parts[ordinal]!,bytes=await source.read(part.offset,part.size);checkColdGate(gate);
        check(bytes.length===part.size&&await this.digest(bytes,gate)===part.hash,'COLD_ORIGINAL_INTEGRITY',500);
        const receipt=await this.moveInside([{namespace:'cold-parts',key:part.hash,bytes,...(plan.format?{format:plan.format}:{})}],gate,uploadChunk,false);
        await source.validate();checkColdGate(gate);part.pack=receipt.pack;
        db.exec('BEGIN IMMEDIATE');try{
          db.prepare('INSERT INTO cold_parts(namespace,key,ordinal,pack) VALUES(?,?,?,?)').run(plan.namespace,plan.key,ordinal,receipt.pack);
          db.prepare('UPDATE cold_jobs SET plan=? WHERE namespace=? AND key=?').run(canonical(plan),plan.namespace,plan.key);db.exec('COMMIT');
        }catch(error){db.exec('ROLLBACK');throw error;}
        return {complete:false,bytes:receipt.bytes};
      }
      const bytes=Buffer.from(canonical(plan)),receipt=await this.moveInside([{namespace:'cold-manifests',key:sha256(bytes),bytes}],gate,uploadChunk,false);
      await source.validate();checkColdGate(gate);db.exec('BEGIN IMMEDIATE');try{
        db.prepare('UPDATE cold_jobs SET anchor=? WHERE namespace=? AND key=?').run(receipt.pack,plan.namespace,plan.key);
        db.prepare('INSERT INTO locations(namespace,key,pack,size,hash) VALUES(?,?,?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET pack=excluded.pack,size=excluded.size,hash=excluded.hash').run(plan.namespace,plan.key,receipt.pack,plan.size,plan.hash);db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
      return {complete:true,pack:receipt.pack,bytes:receipt.bytes};
    },gate);
  }
  /** Verify one physical dependency per tick; progress is bound to the immutable anchor and full plan. */
  async advanceMultipartVerification(namespace:string,key:string,gate?:ColdGate):Promise<{complete:boolean;location?:ColdLocation}|undefined>{
    return this.job(async()=>{checkColdGate(gate);const db=await this.index(),location=(await this.locations([{namespace,key}]))[0];
      if(!location)return undefined;
      const job=db.prepare('SELECT plan FROM cold_jobs WHERE namespace=? AND key=? AND anchor=?').get(namespace,key,location.pack);
      if(!job)return undefined;
      const serialized=String(job.plan),plan=this.multipartPlan(serialized,location,true),progress=db.prepare('SELECT plan,next FROM cold_verifications WHERE anchor=?').get(location.pack);
      const next=progress?.plan===serialized?Number(progress.next):0;check(Number.isSafeInteger(next)&&next>=0&&next<=plan.parts.length+1,'COLD_MANIFEST_INTEGRITY',500);
      if(next===plan.parts.length+1)return {complete:true,location};
      if(next===0){const records=await this.physicalRecords(location.pack,gate);
        check(records.length===1&&records[0]!.namespace==='cold-manifests'&&Buffer.from(records[0]!.bytes).toString()===serialized,'COLD_MANIFEST_INTEGRITY',500);
      }else{const part=plan.parts[next-1]!;const records=await this.physicalRecords(part.pack!,gate),r=records[0];
        check(records.length===1&&r?.namespace==='cold-parts'&&r.key===part.hash&&r.bytes.length===part.size&&await this.digest(r.bytes,gate)===part.hash,'COLD_OBJECT_INTEGRITY',500);
      }
      checkColdGate(gate);const current=(await this.locations([{namespace,key}],location.pack))[0];check(current&&current.hash===location.hash&&current.size===location.size,'COLD_SOURCE_CHANGED');
      db.prepare('INSERT INTO cold_verifications(anchor,plan,next) VALUES(?,?,?) ON CONFLICT(anchor) DO UPDATE SET plan=excluded.plan,next=excluded.next').run(location.pack,serialized,next+1);
      return next===plan.parts.length?{complete:true,location}:{complete:false};
    },gate);
  }
  async finishMultipartVerification(anchor:string){(await this.index()).prepare('DELETE FROM cold_verifications WHERE anchor=?').run(anchor);}
  private dropMultipart(db:DatabaseSync,namespace:string,key:string){
    db.prepare('DELETE FROM cold_verifications WHERE anchor IN (SELECT anchor FROM cold_jobs WHERE namespace=? AND key=?)').run(namespace,key);
    db.prepare('DELETE FROM cold_parts WHERE namespace=? AND key=?').run(namespace,key);db.prepare('DELETE FROM cold_jobs WHERE namespace=? AND key=?').run(namespace,key);
  }
  async cancelMultipart(namespace:string,key:string){return this.job(async()=>{const db=await this.index();
    if(db.prepare('SELECT 1 FROM cold_jobs WHERE namespace=? AND key=? AND anchor IS NULL').get(namespace,key))this.dropMultipart(db,namespace,key);
  });}
  async cancelPendingMultipart(records:Pick<ColdRecord,'namespace'|'key'>[]){const db=await this.index();db.exec('BEGIN IMMEDIATE');try{
    const pending=db.prepare('SELECT 1 FROM cold_jobs WHERE namespace=? AND key=? AND anchor IS NULL');let cancelled=0;
    for(const record of records)if(pending.get(record.namespace,record.key)){this.dropMultipart(db,record.namespace,record.key);cancelled++;}
    db.exec('COMMIT');return cancelled;
  }catch(error){db.exec('ROLLBACK');throw error;}}
  async forget(records:Pick<ColdRecord,'namespace'|'key'>[],pack?:string){const db=await this.index();db.exec('BEGIN IMMEDIATE');try{
    for(const r of records){
      if(!pack||db.prepare('SELECT 1 FROM cold_jobs WHERE namespace=? AND key=? AND anchor=?').get(r.namespace,r.key,pack))this.dropMultipart(db,r.namespace,r.key);
      db.prepare('DELETE FROM locations WHERE namespace=? AND key=? AND (? IS NULL OR pack=?)').run(r.namespace,r.key,pack??null,pack??null);
    }
    db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}}
  async removePack(key:string){await this.job(async()=>{const db=await this.index();check(!db.prepare('SELECT 1 FROM packs p WHERE p.key=? AND ('+this.referenced+')').get(key),'COLD_PACK_REFERENCED');
    await this.http(`${key}.l5pack`,'DELETE',undefined,undefined,HEADER);db.prepare('DELETE FROM packs WHERE key=?').run(key);this.cache.clear();this.dropPack(key);});}
  async upload(ref:string,bytes:Uint8Array):Promise<{size:number;hash:string}>{
    check(bytes.length<=DECODE&&this.queued===0,'COLD_BUDGET_BUSY',503);return this.job(async()=>{
      if(ref.startsWith('backups/'))await this.http('backups','MKCOL',undefined,undefined,HEADER);
      const hash=sha256(bytes);await this.http(ref,'PUT',bytes,undefined,HEADER);return {size:bytes.length,hash};
    });
  }
  async download(ref:string){return this.shared(`legacy:${ref}`,()=>this.http(ref,'GET',undefined,undefined,DECODE));}
  async delete(ref:string){await this.job(()=>this.http(ref,'DELETE',undefined,undefined,HEADER));}
  async close(){await this.tail;if(this.opening)await this.opening;if(this.closeSnapshot){this.closeSnapshot();this.closeSnapshot=undefined;}else if(this.db?.isOpen)this.db.close();}
}
