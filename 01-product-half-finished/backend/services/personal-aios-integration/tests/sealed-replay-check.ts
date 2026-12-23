import { readFile } from 'node:fs/promises';
import { PersonalAIOSRuntime, RunAdmission } from './native-source-fixture.ts';
import { RawArchive } from '../src/archive.ts';
import { OutputAuthority } from '../src/output.ts';
import { PosixStorage } from '../src/memory/storage-entry.ts';
import type { FixtureRegisteredDevice } from '../src/source-authority.ts';
export const policy={max_pending_events:8,max_pending_bytes:100000,max_event_age_ms:100000,poll_interval_ms:5,native_idempotency_retention_ms:100000,policy_version:'replay'};
class ReadonlyReplayStorage extends PosixStorage {
  private readonly calls:{writes:number};
  constructor(root:string,calls:{writes:number}) {super(root,{read_only:true});this.calls=calls;}
  override async publish():Promise<Uint8Array> {this.calls.writes++;throw new Error('WRITE_FORBIDDEN');}
  override async list(namespace:string,maxKeys?:number):Promise<string[]> {
    // Authentication reads durable deletion intents; it must not restore run/admission queues.
    if(namespace!=='owner-deletions')throw new Error('RESTORE_FORBIDDEN');
    return super.list(namespace,maxKeys);
  }
  override async removePending():Promise<void> {throw new Error('REMOVE_FORBIDDEN');}
}
export function readonlyRuntime(root:string,devices:FixtureRegisteredDevice[]) {
  const calls={native:0,writes:0,receipts:0,tts:0};
  const forbidden=async()=>{calls.native++;throw new Error('NATIVE_FORBIDDEN');};
  const native={create:forbidden,status:forbidden,cancel:forbidden};
  const storage=new ReadonlyReplayStorage(root,calls);
  const output=new OutputAuthority(storage,{listRunReceipts:async()=>{calls.receipts++;throw new Error('RECEIPT_REFRESH_FORBIDDEN');},
    tts:{synthesize:async()=>{calls.tts++;throw new Error('TTS_FORBIDDEN');}}});
  const runtime=new PersonalAIOSRuntime({storage,archive:new RawArchive(storage,8192),admission:new RunAdmission(storage,native,policy),native,output,devices,skill:'fixed',max_read_bytes:8192});
  const close=runtime.close.bind(runtime);
  runtime.close=async()=>{try{await close();}finally{await storage.close();}};
  return {calls,runtime};
}
if(process.argv[1]?.endsWith('sealed-replay-check.ts')) {
  const config=JSON.parse(await readFile(process.argv[3]!,'utf8'));
  const {runtime,calls}=readonlyRuntime(process.argv[2]!,config.devices);
  const result=await runtime.result(await runtime.authenticate('fixture-token'),config.session,config.d,{text_replay:'sealed'});
  await runtime.close();process.stdout.write(JSON.stringify({result,calls}));
}
