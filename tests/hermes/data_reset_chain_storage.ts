/** N15 Timeline/files -> N16 migration/records/segments -> reset readback. No SQL seed. */
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

const [mode,root,central,stateFile,principal,device]=process.argv.slice(2);
const src=join(root!,'01-product-half-finished/backend/services/personal-aios-integration/src');
const load=(path:string)=>import(pathToFileURL(join(src,path)).href);
const {Timeline}=await load('timeline.ts'),{PosixStorage}=await load('storage.ts'),{RawArchive}=await load('archive.ts');
const {sha256}=await load('contracts.ts');
const storage=new PosixStorage(central!,{layout:mode==='legacy'?'files':'records'});
const timeline=new Timeline({directory:join(central!,'timeline')},storage,
  async()=>{throw Error('external admission must not run');},{readOnly:async()=>undefined});
const archive=new RawArchive(storage,320000);
const trusted={principal_id:principal,device_id:device,device_type:'phone',consent_ref:'synthetic',channel:'synthetic',submission:'observation'};
try{
  if(mode==='legacy'||mode==='candidate'){
    const at=new Date().toISOString(),payload=Buffer.alloc(3200,mode==='legacy'?17:29);
    const saved=await archive.streams.append({schema_version:'paios.event.v1',event_id:'chain-'+mode,device_id:trusted.device_id,
      device_type:'phone',captured_at:at,source:{channel:trusted.channel},media_type:'audio',mime:'audio/pcm',
      representation:'received_decoded_sample',payload},trusted,at,{track_id:'mic',stream_epoch:mode,seq:0,modality:'audio',
      format:'pcm_s16le:16000:1',source_range:{kind:'interval',timebase_id:'samples',stream_epoch:mode,start_ms:0,end_ms:100}});
    await archive.endSession(saved.event.raw_ref,'capture_stopped');
    const item=timeline.append({principal_id:principal,item_id:'chain-'+mode,kind:'owner',via:'text',text:'synthetic chain history',at_ms:Date.now()});
    assert.ok(item);
    const previous=mode==='candidate'?JSON.parse(await readFile(stateFile!,'utf8')):[];
    const originals=await storage.list('objects');
    assert.ok(originals.includes(sha256(payload)));
    await writeFile(stateFile!,JSON.stringify([...previous,{item,original_key:sha256(payload),
      fill:mode==='legacy'?17:29,raw_ref:saved.event.raw_ref}]),{mode:0o600});
    assert.equal(timeline.page(principal).items.length,mode==='legacy'?1:2);
    if(mode==='candidate'){
      const {VisualMemory}=await load('visual/store.ts');
      const vector=Array.from({length:1024},(_,n)=>Number(n===0));
      const visual=await VisualMemory.open(join(central!,'visual-memory'),{embedImage:async()=>vector,
        embedQuery:async()=>vector,describe:async()=>({caption:'synthetic chain history',ocr:''})},{},undefined,undefined,undefined,archive);
      try{
        const image=await readFile(join(root!,'01-product-half-finished/backend/services/personal-aios-integration/tests/fixtures/continuous-coverage-rgba2x1.png'));
        const frame={frame_id:'chain-image',captured_at:at,image,trigger:'user_request',worn:true,private_paused:false};
        const capture=await visual.captureArchive(principal,frame,new AbortController().signal,()=>archive.archive({
          schema_version:'paios.event.v1',event_id:'chain-image',device_id:trusted.device_id,device_type:'phone',
          captured_at:at,source:{channel:trusted.channel},media_type:'visual',mime:'image/png',
          representation:'uploaded_original',payload:image},trusted));
        await visual.ingest(principal,trusted.device_id,frame,undefined,capture.signal,capture.archived);
        assert.equal((await visual.recall(principal,{query:'synthetic'})).frames.length,1);
      }finally{await visual.close();}
    }
  }else if(mode==='cut'){
    const expected=JSON.parse(await readFile(stateFile!,'utf8'));
    assert.deepEqual(timeline.page(principal).items,expected.map((row:any)=>row.item));
    for(const row of expected)assert.deepEqual(await storage.read('objects',row.original_key),Buffer.alloc(3200,row.fill));
    const {VisualMemory}=await load('visual/store.ts'),vector=Array.from({length:1024},(_,n)=>Number(n===0));
    const visual=await VisualMemory.open(join(central!,'visual-memory'),{embedImage:async()=>vector,
      embedQuery:async()=>vector,describe:async()=>({caption:'synthetic chain history',ocr:''})},{},undefined,undefined,undefined,archive);
    try{
      const recalled=await visual.recall(principal,{query:'synthetic'});
      assert.equal(recalled.frames.length,1);
      assert.ok((await visual.imageBytes(principal,recalled.frames[0].frame_id)).byteLength>0);
    }finally{await visual.close();}
  }else{
    assert.deepEqual(timeline.page(principal).items,[]);
    for(const namespace of ['objects','manifests','stream-revisions','session-finals'])assert.deepEqual(await storage.list(namespace),[]);
  }
}finally{await timeline.close();await archive.close();await storage.close();}
const db=new DatabaseSync(join(central!,'timeline/timeline.sqlite'),{readOnly:true});
try{assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema'").get()!.value,
  mode==='legacy'?'paios.timeline-store.v2':'paios.timeline-store.v3');}finally{db.close();}
console.log(JSON.stringify({storage:mode,real_producers:true}));
