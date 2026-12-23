// Execute canonical VERIFY with real run records and in-memory timeline and event ports.
import vm from 'node:vm';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {WorkRecords as Records,readRunBinding,readRunTerminal} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/activity-journal-entry.ts';
import {digest} from '../../01-product-half-finished/backend/services/personal-aios-integration/src/contracts.ts';
import assert from 'node:assert/strict';
const source=readFileSync(process.argv[2],'utf8');
async function check(name,change,accept=true,kind='call'){
  const base={principal_id:'owner',device_id:'phone',scope:'owner'};
  const turn={kind:'voice_turn',call_id:'call',turn:1,speaker:'owner',route:'handoff',user:'request'};
  const early={...base,processed_event_id:'early',event_id:'event:handoff',content:{app_event:{...turn,phase:'handoff',assistant:''}}};
  const final={...base,processed_event_id:'final',event_id:'event',content:{app_event:{...turn,phase:'complete',handoff_event_id:early.event_id,assistant:'audible reply'}}};
  const guest={...base,scope:'guest',processed_event_id:'guest',event_id:'guest-event',content:{app_event:{...turn,turn:2,speaker:'unknown'}}};
  const greeting={...base,processed_event_id:'greeting',event_id:'greeting-event',content:{app_event:{...turn,turn:0,route:'front_only',user:'',assistant:'hello'}}};
  const rows=[{principal_id:'owner',processed_event_id:'early',kind:'notice',text:'background task',seq:1},
    {principal_id:'owner',processed_event_id:'final',kind:'owner',text:turn.user,seq:2},
    {principal_id:'owner',processed_event_id:'final',kind:'yimi',text:'audible reply',seq:3},
    {principal_id:'owner',processed_event_id:'guest',kind:'notice',text:'unconfirmed speech',seq:4},
    {principal_id:'owner',processed_event_id:'greeting',kind:'yimi',text:'hello',seq:5}];
  const data=new Map(),handoffs=new Map(),sessions=new Map(),key=(ns,id)=>ns+':'+id,put=(ns,id,value)=>data.set(key(ns,digest(id)),value);
  const putHandoff=(principal,eventId,value)=>handoffs.set(principal+':'+eventId,value);
  const putSession=(principal,id,sessionId)=>sessions.set(principal+':'+id,sessionId);
  for(const d of [early,final,guest,greeting])put('processed-events',{principal_id:'owner',processed_event_id:d.processed_event_id},d);
  const completion={processed_event_id:'final'},terminal={status:'completed',run_id:'native-run'};
  putHandoff('owner',early.event_id,completion);
  putSession('owner','early','session');
  put('run-terminals',{principal_id:'owner',session_id:'session',processed_event_id:'early'},terminal);
  const receipt={principal_id:'owner',device_id:'phone',session_id:'session',call_id:'call',turns:[2,3,1],approvals:[],
    processed_event_id:'final',event_id:'event',run_id:'native-run'};
  const simple=(route)=>{
    rows.splice(0,rows.length,...rows.filter(r=>r.processed_event_id==='final'));
    final.content.app_event={...turn,route,assistant:'audible reply'};
    putSession('owner','final','session');
    put('run-terminals',{principal_id:'owner',session_id:'session',processed_event_id:'final'},terminal);
  };
  const state={workAvailable:true,legacy:false};
  change?.({early,final,guest,rows,data,handoffs,sessions,key,put,putHandoff,putSession,completion,terminal,receipt,simple,state});
  const root=mkdtempSync(join(dirname(process.argv[2]),'verify-'));
  const runs=new Map();
  for(const [ref,value] of data){
    const [ns,id]=ref.split(':');
    if(ns!=='run-bindings'&&ns!=='run-terminals')continue;
    data.delete(ref);
    if(!state.workAvailable){
      mkdirSync(join(root,ns),{recursive:true});
      writeFileSync(join(root,ns,id),JSON.stringify(value));
      continue;
    }
    const row=runs.get(id)??{kind:'run',job_id:'run:'+id,principal_id:'owner',session_id:'session',native_binding:{}};
    Object.assign(row,ns==='run-bindings'?value:{terminal_status:value.status,run_id:value.run_id});
    runs.set(id,row);
  }
  if(state.workAvailable){
    const dir=join(root,'activity-journal');mkdirSync(dir);
    const db=new DatabaseSync(join(dir,'activity-journal.sqlite'));
    db.exec("CREATE TABLE meta(key,value);INSERT INTO meta VALUES('schema','paios.activity-journal.v1');CREATE TABLE work_records(principal,work_id,record)");
    for(const row of runs.values())db.prepare('INSERT INTO work_records VALUES(?,?,?)').run(row.principal_id,row.job_id,JSON.stringify(row));
    db.close();
  }
  const reads=[],output=[];let closed=0,workOpened=0,workClosed=0;
  const context=vm.createContext({Buffer,console:{log:s=>output.push(JSON.parse(s))},
    process:{argv:['node',kind,JSON.stringify(receipt)],env:{PAIOS_STAGE:'staging'}}});
  class Storage{
    async read(ns,id){reads.push([ns,id]);if(!data.has(key(ns,id)))throw Object.assign(Error('ENOENT'),{code:'ENOENT'});return Buffer.from(JSON.stringify(data.get(key(ns,id))));}
    async close(){}
  }
  class Database{
    prepare(sql){
      return {all:(...args)=>sql.includes('principal_id=? AND processed_event_id=? AND kind=?')?
        rows.filter(r=>r.principal_id===args[0]&&r.processed_event_id===args[1]&&r.kind===args[2]):
        sql.includes('WHERE processed_event_id=?')?rows.filter(r=>r.processed_event_id===args[0]):rows};
    }
    close(){closed++;}
  }
  const WorkRecords={
    openReadOnlyForStorage(directory){
      assert.equal(directory,root);
      const opened=Records.openReadOnlyForStorage(directory);
      if(!opened)return undefined;
      workOpened++;
      return {
        work:{
          runBinding:opened.work.runBinding.bind(opened.work),
          runTerminal:opened.work.runTerminal.bind(opened.work),
          handoff:(principal,eventId)=>handoffs.get(principal+':'+eventId),
          requestSession:(principal,id)=>sessions.get(principal+':'+id),
        },
        close:()=>{opened.close();workClosed++;},
      };
    },
  };
  const exports={DatabaseSync:Database,join:(...x)=>x.join('/'),setTimeout:async()=>{},
    loadHostConfiguration:async()=>({storage_root:root}),PosixStorage:Storage,WorkRecords,readRunBinding,readRunTerminal,digest:value=>digest(structuredClone(value)),runScope:d=>d.scope};
  const module=new vm.SourceTextModule(source,{context});
  await module.link(async spec=>{
    const names=spec==='node:sqlite'?['DatabaseSync']:spec==='node:path'?['join']:spec==='node:timers/promises'?['setTimeout']:
      spec.endsWith('/contracts.ts')?['digest','runScope']:spec.endsWith('/storage.ts')?['PosixStorage']:
      spec.endsWith('/activity-journal-entry.ts')?['WorkRecords','readRunBinding','readRunTerminal']:['loadHostConfiguration'];
    return new vm.SyntheticModule(names,function(){for(const n of names)this.setExport(n,exports[n]);},{context});
  });
  let failure;try{await module.evaluate();}catch(error){failure=error;}
  assert.equal(closed,1,name+' closes timeline database');
  assert.equal(workClosed,workOpened,name+' closes opened WorkRecords snapshot');
  assert.equal(workOpened,state.workAvailable?1:0,name+' opens WorkRecords only when available');
  if(accept){
    assert.equal(failure,undefined,name);assert.equal(output[0].verified.length,1);
    const result=output[0].verified[0];assert.equal(result.processed_event_id,'final');
    if(!state.legacy)assert(!reads.some(([ns])=>ns==='call-handoff-completions'||ns==='d-session-bindings'),name+' avoids legacy reads when work_records hits');
    if(final.content.app_event?.phase==='complete'){
      assert.equal(result.handoff_lineage.initial_processed_event_id,'early');
      assert.equal(result.handoff_lineage.terminal.run_id,'native-run');
      assert(!reads.some(([ns,id])=>ns==='d-session-bindings'&&id===digest({principal_id:'owner',processed_event_id:'final'})));
    }
  }else assert(failure,name+' must reject');
  console.log(JSON.stringify({name,expected_accept:accept,status:'passed'}));
}
await check('initial notice covered by final timeline and completed early run; guest/greeting ignored');
await check('legacy fallback when work_records has no rows',f=>{
  f.state.legacy=true;f.handoffs.clear();f.sessions.clear();
  f.put('call-handoff-completions',{principal_id:'owner',event_id:f.early.event_id},f.completion);
  f.put('d-session-bindings',{principal_id:'owner',processed_event_id:'early'},{session_id:'session'});
});
await check('legacy fallback when WorkRecords.openReadOnlyForStorage returns undefined (missing DB or table)',f=>{
  f.state.legacy=true;f.state.workAvailable=false;f.handoffs.clear();f.sessions.clear();
  f.put('call-handoff-completions',{principal_id:'owner',event_id:f.early.event_id},f.completion);
  f.put('d-session-bindings',{principal_id:'owner',processed_event_id:'early'},{session_id:'session'});
});
await check('missing completion',f=>f.handoffs.delete('owner:'+f.early.event_id),false);
await check('wrong completion target',f=>f.completion.processed_event_id='other',false);
await check('wrong initial device',f=>f.early.device_id='other',false);
await check('wrong initial call',f=>f.early.content.app_event.call_id='other',false);
await check('wrong initial turn',f=>f.early.content.app_event.turn=9,false);
await check('wrong initial speaker',f=>f.early.content.app_event.speaker='unknown',false);
await check('wrong initial principal',f=>f.early.principal_id='other',false);
await check('missing initial binding',f=>f.sessions.delete('owner:early'),false);
await check('initial terminal not completed',f=>f.terminal.status='running',false);
await check('wrong final timeline reply',f=>f.rows[2].text='unrelated',false);
await check('orphan initial notice',f=>f.rows.splice(1,2),false);
await check('missing stored initial D',f=>f.data.delete(f.key('processed-events',digest({principal_id:'owner',processed_event_id:'early'}))),false);
await check('front_only preserves original timeline contract',f=>f.simple('front_only'));
await check('ordinary handoff preserves own binding',f=>f.simple('handoff'));
await check('chat preserves original event/run contract',f=>{f.simple('handoff');f.final.content={text:'request'};},true,'chat');
await check('chat rejects different native run',f=>{f.simple('handoff');f.final.content={text:'request'};f.receipt.run_id='other';},false,'chat');
function sendApproval(f,kind='capability_call'){
  f.simple('handoff');f.final.content={text:'request'};
  const id='confirmation',approval={kind,native_run_id:'native-run',processed_event_id:'final',principal_id:'owner',
    capability_call:{consent:{effect:'send'}},effect_consent:{effect:{kind:'send'}}};
  const decision={confirmation_id:id,device_id:'phone',confirmation:{confirmation_id:id,confirmed_by:'owner',surface:{device_id:'phone'}}};
  f.receipt.approvals=[{confirmation_id:id,choice:'approve'}];
  f.data.set(f.key('voice-confirmations',id),approval);
  f.data.set(f.key('voice-confirmation-decisions',id),decision);
  return {approval,decision};
}
await check('approved capability send',f=>sendApproval(f),true,'chat');
await check('approved legacy send',f=>sendApproval(f,'effect_consent'),true,'chat');
await check('native tool approval rejected',f=>sendApproval(f,'native_approval'),false,'chat');
await check('denied send rejected',f=>sendApproval(f).decision.choice='deny',false,'chat');
await check('another principal cannot approve',f=>sendApproval(f).decision.confirmation.confirmed_by='other',false,'chat');

function continuationApproval(f){
  const {approval}=sendApproval(f),unit='child:1',profile='default',native='native-session';
  Object.assign(approval,{processed_event_id:'continuation',native_run_id:'continuation-run',session_id:'session'});
  const completion={principal_id:'owner',session_id:'session',origin_processed_event_id:'final',run_id:'native-run',
    profile,native_session_id:native,unit};
  const key=digest([profile,native,unit]);
  f.data.set(f.key('native-completion-events',key),completion);
  f.put('processed-events',{principal_id:'owner',processed_event_id:'continuation'},
    {principal_id:'owner',device_id:'phone',event_id:`native-completion:${key}`,source:{channel:'background_scheduled'},
     content:{app_event:{kind:'capability_result',origin_processed_event_id:'final',native_completion:{key,unit}}}});
  f.put('run-bindings',{principal_id:'owner',session_id:'session',processed_event_id:'continuation'},
    {run_id:'continuation-run'});
  return {approval,completion};
}
await check('approved send from the same native completion',f=>continuationApproval(f),true,'chat');
await check('continuation from another request is rejected',f=>{continuationApproval(f).completion.origin_processed_event_id='other';},false,'chat');
await check('continuation from another run is rejected',f=>{continuationApproval(f).completion.run_id='other';},false,'chat');

function queuedApproval(f){
  const {approval}=sendApproval(f),ready={queue_id:'queued',offer_revision:1},native_binding={profile:'owner'};
  Object.assign(approval,{processed_event_id:'continuation',native_run_id:'continuation-run',session_id:'session'});
  const event={principal_id:'owner',event_id:'delegate-ready:queued:1',source:{channel:'background_scheduled'},
    content:{app_event:{kind:'capability_result',origin_processed_event_id:'final',delegate_ready:ready}}};
  f.put('processed-events',{principal_id:'owner',processed_event_id:'continuation'},event);
  const original={run_id:'native-run',session_id:'session',native_binding};
  f.put('run-bindings',{principal_id:'owner',session_id:'session',processed_event_id:'final'},original);
  f.put('run-bindings',{principal_id:'owner',session_id:'session',processed_event_id:'continuation'},
    {run_id:'continuation-run',session_id:'session',native_binding});
  return {event,original};
}
await check('approved send from the same queued delegate',f=>queuedApproval(f),true,'chat');
await check('queued send with another original run is rejected',f=>queuedApproval(f).original.run_id='other',false,'chat');
await check('queued send with another native binding is rejected',f=>queuedApproval(f).original.native_binding={profile:'other'},false,'chat');

function projectedErrand(f){
  f.simple('handoff');f.final.origin='explicit_user_prompt';f.final.content={text:'request token'};
  f.rows.find(r=>r.kind==='owner').text='request token';
  const e={token:'token',job_id:'job',event_id:'errand:job',processed_event_id:'report',run_id:'report-run',
    output_id:'out',reply_id:'reply',reply_epoch:1,route_version:'route',target_device_id:'phone',highest_contiguous_seq:1,status:'rendered'};
  f.receipt.errand=e;
  const d={principal_id:'owner',device_id:'phone',processed_event_id:'report',event_id:e.event_id,
    content:{app_event:{kind:'errand_result',job_id:'job',task:'token',success:true,terminal_reason:'completed'}}};
  f.put('processed-events',{principal_id:'owner',processed_event_id:'report'},d);
  f.putSession('owner','report','session');
  f.put('run-terminals',{principal_id:'owner',session_id:'session',processed_event_id:'report'},{status:'completed',run_id:e.run_id});
  f.rows.push({principal_id:'owner',processed_event_id:'report',kind:'yimi',text:'checked reply',seq:8});
  const chunk=Object.fromEntries(['output_id','reply_id','reply_epoch','route_version','target_device_id','run_id','event_id'].map(k=>[k,e[k]]));
  const seal={operation:'seal',result:{processed_event_id:'report',reply_text:'raw reply',reply_phase:'sealed',reply_id:'reply',reply_epoch:1},chunks:[chunk]};
  const checked={text:'checked reply',chunks:[chunk]};
  const entries=[seal,{capabilityCheck:checked},{ack:{...chunk,highest_contiguous_seq:1,status:'rendered'}}];
  for(const [run,values] of [['native-run',[{operation:'seal',result:{run_status:'completed',reply_mode:'none'}}]],['report-run',entries]])
    values.forEach((value,seq)=>f.put('output-journal',{scope:digest({principal_id:'owner',run_id:run}),seq},value));
  return checked;
}
await check('errand verifies the delivered capability projection',f=>projectedErrand(f),true,'chat');
await check('errand falls back to legacy d-session-bindings when work_records misses',f=>{
  projectedErrand(f);f.state.legacy=true;f.sessions.clear();
  f.put('d-session-bindings',{principal_id:'owner',processed_event_id:'final'},{session_id:'session'});
  f.put('d-session-bindings',{principal_id:'owner',processed_event_id:'report'},{session_id:'session'});
},true,'chat');
await check('errand rejects a different timeline projection',f=>{projectedErrand(f).text='other';},false,'chat');
