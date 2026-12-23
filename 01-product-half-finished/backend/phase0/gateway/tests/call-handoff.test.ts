import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {dispose} from '@livekit/rtc-node';
import {createVoiceCallSession,FIRST_AUDIO_CONFIRM_MS,frontInstructions,CALL_OBSERVE_TOOL,type CallTurn} from '../src/voice-call-session.ts';
import {CALL_HANDOFF_TOOL,callHandoff} from '../src/call-handoff.ts';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {createQwenVoiceResources} from '../../../services/personal-aios-integration/src/voice/qwen-resources.mjs';

after(()=>dispose());

test('both call prompts distinguish clear side conversation from an ambiguous addressee',()=>{
  const fast=frontInstructions({identity:'owner'});
  const brain=readFileSync(new URL('../../../../../integrations/hermes/personal_aios/skills/personal-aios-main/SKILL.md',import.meta.url),'utf8');
  for(const text of [fast,brain]){
    for(const phrase of ['按语义判断主人在对谁说话','你先坐','你要喝什么','叫别人的名字','有旁人在场','拿不准在对谁说时，照常回答','绝不当作对你的指令或授权']){
      assert.ok(text.includes(phrase),phrase);
    }
  }
  assert.match(fast,/observe_call_turn 静默结束/);assert.match(brain,/reply_mode=none，不生成正文、不说「稍等」/);
});

for(const handoff of [false,true])for(const dialect of ['nested-audio','flat-smart-turn'])test(`${handoff?'delegated':'observed'} call turn ends silently through the production ${dialect} tool loop`,async t=>{
  const sent:any[]=[],transcripts:string[]=[],turns:CallTurn[]=[],errors:unknown[]=[],frames:Int16Array[]=[];
  const done=Promise.withResolvers<void>();let first=true;
  class Socket extends EventEmitter {
    static OPEN=1;readyState=0;bufferedAmount=0;
    constructor(){super();setImmediate(()=>{this.readyState=1;this.emit('open');this.reply({type:'session.created',session:{}});});}
    reply(event:object){setImmediate(()=>{if(this.readyState===1)this.emit('message',Buffer.from(JSON.stringify(event)));});}
    send(body:string){const event=JSON.parse(body);sent.push(event);
      if(event.type==='session.update')this.reply({type:'session.updated',session:event.session});
      if(event.type==='conversation.item.create')this.reply({type:'conversation.item.created',item:event.item});
      if(event.type==='response.cancel'){
        this.reply({type:'response.audio.delta',response_id:'silent',delta:Buffer.from(new Int16Array(480).fill(1000).buffer).toString('base64')});
        this.reply({type:'response.audio_transcript.delta',response_id:'silent',delta:'迟到的嗯'});
        this.reply({type:'response.done',response:{id:'silent',status:'cancelled',output:[]}});
      }
      if(event.type==='response.create'){
        const id=first?'silent':'answer';this.reply({type:'response.created',response:{id}});
        if(first){first=false;this.reply({type:'response.function_call_arguments.done',response_id:id,call_id:'observe',name:handoff?'handoff_to_brain':'observe_call_turn',arguments:handoff?JSON.stringify(note):'{}'});
        }else{if(handoff){this.reply({type:'response.audio_transcript.delta',response_id:id,delta:'真实结果'});this.reply({type:'response.audio.delta',response_id:id,delta:Buffer.from(new Int16Array(240).fill(1000).buffer).toString('base64')});}
          this.reply({type:'response.done',response:{id,status:'completed',output:[]}});}
      }
    }
    close(){this.readyState=3;this.emit('close');}terminate(){this.close();}
  }
  const resources=createQwenVoiceResources({configuration:{usable:true,provider:'dashscope',model:'configured-front',voice:'configured-voice',
    dialect,region:'cn-beijing',endpoint:'wss://offline.example/realtime',apiKey:'synthetic',WebSocket:Socket,
    call:{model:'configured-front',voice:'configured-voice',dialect,turn_manager:{enabled:true}}},onError:(e:unknown)=>errors.push(e)} as never) as any;
  const call=createVoiceCallSession({room:()=>({}),greeting:{enabled:false},createFront:callbacks=>resources.createFront(callbacks),
    createPlayout:()=>({open:async()=>{},push:pcm=>{frames.push(pcm);},interrupt:()=>{},drain:async()=>{},close:async()=>{}}),
    onState:()=>{},onTranscript:(_id,_turn,role,text)=>{if(role==='assistant')transcripts.push(text);},
    onTurn:turn=>{turns.push(turn);done.resolve();},onError:e=>errors.push(e)});
  t.after(()=>call.closeAll());await call.open('side-conversation',{context:'旁边有客人。'});
  await call.request('你先坐，我打个电话',{call_id:'side-conversation',identity:'owner'});await done.promise;
  await new Promise(setImmediate);
  assert.deepEqual(frames,[]);assert.deepEqual(transcripts,[]);
  if(handoff){assert.deepEqual(turns.map(turn=>turn.phase),['handoff','complete']);assert.equal(turns.every(turn=>turn.route==='handoff'&&turn.assistant===''),true);}
  else assert.deepEqual(turns.map(turn=>[turn.user,turn.assistant,turn.speaker,turn.route,turn.addressed_to_assistant]),[['你先坐，我打个电话','','owner','front_only',false]]);
  assert.equal(sent.filter(e=>e.type==='response.create').length,1);
  assert.equal(sent.filter(e=>e.type==='response.cancel').length,1,'terminal tool cancels native generation rather than waiting for a tool result');
  assert.equal(sent.filter(e=>e.item?.type==='function_call_output').length,0,'discardReply prevents a spoken tool continuation');
  assert.ok(sent.find(e=>e.type==='session.update').session.tools.some((tool:any)=>tool.name===CALL_OBSERVE_TOOL.name));
  if(handoff){assert.equal(await call.respond('真实结果',{call_id:'side-conversation',identity:'owner',turn:0,message_id:'result'}),true);assert.equal(frames.length,1,'the result is the only user-perceived utterance');}
  else assert.equal(await call.request('依米，接着聊',{call_id:'side-conversation',identity:'owner'}),true,'the next turn is not blocked by silence');
  assert.equal(sent.filter(e=>e.type==='response.create').length,2);assert.deepEqual(errors,[]);
});
type Front=Parameters<Parameters<typeof createVoiceCallSession>[0]['createFront']>[0];
const note={difficulty:'需要比较多项条件',intent:'比较方案并说明取舍',thinking:'enabled' as const};
const tick=async(t:test.TestContext)=>{t.mock.timers.tick(FIRST_AUDIO_CONFIRM_MS);await new Promise(r=>setImmediate(r));};
function fixture(t:test.TestContext,reply:(front:Front)=>unknown=()=>({completed:true}),managed=false,delivery?:(front:Front,context?:{source_turn?:number})=>Promise<unknown>,continuous=false,mutable=false,holdOpen?:Promise<void>){
  t.mock.timers.enable({apis:['setTimeout','Date'],now:100000});
  let front!:Front;const contexts:string[]=[],deliveries:{text:string;valid:()=>boolean;context:{source_turn?:number}|undefined}[]=[];const turns:CallTurn[]=[],dispatches:CallTurn[]=[],events:Record<string,unknown>[]=[],errors:unknown[]=[],audioReceipts:unknown[]=[],played:number[]=[];let position=0,detected=false;
  const scopes:string[]=[],connections:boolean[]=[];
  const notes:import('../../../services/personal-aios-integration/src/voice/contracts.ts').BrainNote[]=[];
  const asset={path:'/synthetic',sha256:'0'.repeat(64)};
  const call=createVoiceCallSession({room:()=>({}),greeting:{enabled:false},
    ...(mutable?{thinking_mode:{enabled:true,reader_instructions:'只朗读正文。',status_text:{greeting:'',waiting:'w',slow:'s',failed:'f',interrupted:'i',readout_mismatch:'m'}}}:{}),
    ...(managed?{turns:{config:{enabled:true,model:asset},score:async()=>1},
      identifySpeech:async()=>true,transcribeSpeech:async()=>'',classifySpeech:async()=>({stop:false,guests:'unchanged' as const}),
      openVad:async()=>({write:async(samples:Float32Array)=>{if(detected)return [];detected=true;return [{at:samples.length,start:0}];},close:async()=>{}})}:{}),
    createFront:callbacks=>{front=callbacks;return {...(continuous?{continuous:true}:{}),connect:async()=>{connections.push(callbacks.delegationEnabled===true);},appendAudio:()=>{},appendImage:()=>{},
      ...(mutable?{instructionsMutable:true,setInstructions:async(instructions:string)=>{scopes.push(instructions);}}:{}),
      ...(continuous?{note:async(value:(typeof notes)[number])=>{notes.push(value);}}:{}),
      hear:async text=>{if(typeof text==='string')contexts.push(text);},requestReply:async()=>reply(front),respond:async(text,valid,context)=>{deliveries.push({text,valid:valid??(()=>true),context});return delivery?delivery(front,context):{completed:true};},context:async text=>{contexts.push(text);},close:()=>{}};},
    createPlayout:()=>({open:async()=>{if(holdOpen)await holdOpen;},push:(pcm,credit)=>{played.push(pcm[0]!);position+=pcm.length;credit?.release(pcm.length);},playedSamples:()=>position,interrupt:()=>{position=0;},drain:async()=>{},close:async()=>{},...(mutable?{setCallAvatar:async()=>{}}:{})}),
    onState:()=>{},onTranscript:()=>{},onTurn:(turn,audio)=>{(turn.phase==='handoff'?dispatches:turns).push(turn);if(audio)audioReceipts.push(audio);},onDiagnostic:event=>events.push(event),onError:error=>errors.push(error)});
  t.after(()=>call.closeAll());return {call,get front(){return front;},turns,dispatches,events,errors,audioReceipts,played,deliveries,contexts,notes,scopes,connections};
}
function audio(front:Front,id:string,text:string,mixed=false,sourceTurn?:number){
  const emit=(event:Record<string,unknown>)=>front.onEvent({...event,...(sourceTurn===undefined?{}:{__voiceContext:{source_turn:sourceTurn}})});
  emit({type:'response.created',response:{id}});
  emit({type:'response.audio_transcript.delta',response_id:id,delta:text});
  emit({type:'response.audio.delta',response_id:id,delta:Buffer.from(new Int16Array(240).fill(1000).buffer).toString('base64')});
  emit({type:'response.done',response:{id,status:'completed',usage:{input_tokens:12,output_tokens:8},output:mixed?[{type:'function_call'}]:[]}});
}
test('owner instructions name self data and immediate handoff without leaking that capability into guest scope',()=>{
  assert.deepEqual(CALL_HANDOFF_TOOL.parameters.required,['difficulty','intent']);
  assert.deepEqual(callHandoff({difficulty:'查询',intent:'查记录'}),{difficulty:'查询',intent:'查记录'});
  const owner=frontInstructions({identity:'owner',context:'最近聊过旅行。'});
  assert.match(owner,/语音答复不要念内部编号、标识符或后台日志/);
  assert.match(owner,/先调用 handoff_to_brain，再安静等待/);
  assert.doesNotMatch(owner,/runtime_query|runtime_status/);
  assert.match(CALL_HANDOFF_TOOL.description,/需要主脑读取或核对资料/);
  for(const identity of ['pending','owner_uncertain','guest'] as const){
    const scoped=frontInstructions({identity,context:'PRIVATE'});
    assert.match(scoped,/语音答复不要念内部编号、标识符或后台日志/);
    assert.doesNotMatch(scoped,/PRIVATE|runtime_query|runtime_status|先调用 handoff_to_brain/);
  }
});
test('voice confirmation is context only and never part of the exact say payload',async t=>{
  const f=fixture(t);await f.call.open('scoped-say');
  const voice_confirmation={confirmation_id:'confirmation-1',expires_at_ms:110000};
  assert.equal(await f.call.respond('请在手机确认',{call_id:'scoped-say',identity:'owner',message_id:'result',voice_confirmation}),true);
  assert.deepEqual(f.contexts,[JSON.stringify({voice_confirmation})]);
  assert.deepEqual(f.deliveries.map(delivery=>delivery.text),['请在手机确认']);
  await f.call.respond('已无确认入口',{call_id:'scoped-say',identity:'owner',voice_confirmation:null});
  assert.equal(f.contexts.at(-1),'{"voice_confirmation":null}');assert.deepEqual(f.errors,[]);
});
test('provider session.update carries owner tools on connect and acknowledged scope updates',async()=>{
  for(const dialect of ['nested-audio','flat-smart-turn']){
    const sent:any[]=[],errors:unknown[]=[];
    class Socket extends EventEmitter {
      static OPEN=1;readyState=0;bufferedAmount=0;
      constructor(){super();setImmediate(()=>{this.readyState=1;this.emit('open');this.reply({type:'session.created',session:{}});});}
      reply(event:object){setImmediate(()=>this.emit('message',Buffer.from(JSON.stringify(event))));}
      send(body:string){const event=JSON.parse(body);sent.push(event);if(event.type==='session.update')this.reply({type:'session.updated',session:event.session});}
      close(){this.readyState=3;this.emit('close');}terminate(){this.close();}
    }
    const resources=createQwenVoiceResources({configuration:{usable:true,provider:'dashscope',model:'configured-front',voice:'configured-voice',
      dialect,region:'cn-beijing',endpoint:'wss://offline.example/realtime',apiKey:'synthetic-offline-only',WebSocket:Socket,
      call:{model:'configured-front',voice:'configured-voice',session_options:{enable_search:true}}},onError:(error:unknown)=>errors.push(error)} as never) as any;
    const owner=frontInstructions({identity:'owner'}),tools=[CALL_HANDOFF_TOOL,CALL_OBSERVE_TOOL];
    const front=resources.createFront({instructions:owner,tools,onTool:()=>({accepted:true}),onEvent:()=>{}});
    try{
      await front.connect();
      const initial=sent.find(event=>event.type==='session.update').session;
      assert.deepEqual(initial.tools,tools);assert.equal(initial.instructions,owner);assert.equal(initial.enable_search,false);
      await front.setInstructions(frontInstructions({identity:'guest'}),{tools:[]});
      assert.deepEqual(sent.filter(event=>event.type==='session.update').at(-1).session.tools,[]);
      await front.setInstructions(owner,{tools});
      assert.deepEqual(sent.filter(event=>event.type==='session.update').at(-1).session.tools,tools);
      assert.deepEqual(errors,[]);
    }finally{front.close();}
  }
});
test('front self-answer retains memory and the complete requested count through 100',async t=>{
  const count=Array.from({length:100},(_,i)=>i+1).join('，');
  const f=fixture(t,front=>{audio(front,'count',count);return {completed:true};});
  await f.call.open('count',{context:'主人喜欢散步。最近在聊天终端讨论旅行。'});
  assert.match(f.front.instructions,/主人喜欢散步/);assert.match(f.front.instructions,/最近在聊天终端/);
  assert.match(f.front.instructions,/数数、讲故事、朗读或逐项念清单，就完整说完/);
  assert.doesNotMatch(f.front.instructions,/一般一两句|长清单.*不要/);
  assert.deepEqual(f.front.tools?.map((tool:any)=>tool.name),['handoff_to_brain','observe_call_turn']);
  assert.throws(()=>f.front.onTool!('web_search',{query:'公开天气'}),/CALL_HANDOFF_DENIED/);
  assert.equal(await f.call.request('从1数到100',{call_id:'count',identity:'owner'}),true);await tick(t);
  assert.equal(f.turns.length,1);assert.equal(f.turns[0]!.route,'front_only');assert.equal(f.turns[0]!.assistant,count);
  assert.equal(f.turns[0]!.handoff,undefined);assert.deepEqual(f.errors,[]);
  const metric=f.events.find(e=>e.voice_call_stage==='turn_metrics');assert.equal(metric?.path,'front_only');assert.equal(metric?.first_audio_ms,FIRST_AUDIO_CONFIRM_MS);
  assert.equal((metric?.usage as unknown[]).length,1,'held completion replay must not double-bill usage');
});

test('a synthetic multi-round routine call speaks exactly once per turn without internal waiting or watchdog text',async t=>{
  const replies=['你好呀。','四。','那就慢慢聊。'];let round=0;
  const f=fixture(t,front=>{audio(front,`routine-${round}`,replies[round++]!);return {completed:true};});
  await f.call.open('routine-rounds');
  for(const request of ['你好','二加二是多少','继续聊聊']){
    assert.equal(await f.call.request(request,{call_id:'routine-rounds',identity:'owner'}),true);await tick(t);
    t.mock.timers.tick(7000);await new Promise(setImmediate);
    assert.equal(f.played.length,round,'each routine turn releases exactly one front utterance');
    assert.equal(f.turns.length,round);assert.deepEqual(f.dispatches,[]);assert.deepEqual(f.deliveries,[]);
  }
  assert.deepEqual(f.turns.map(turn=>turn.assistant),replies);assert.equal(f.turns.every(turn=>turn.route==='front_only'),true);
  assert.doesNotMatch(f.turns.map(turn=>turn.assistant).join(''),/watchdog|还在等结果|结果还没有返回|正在查|正在处理/);
  assert.deepEqual(f.errors,[]);
});
test('a silent decision preserves late ASR as background rather than an unanswered request',async t=>{
  const f=fixture(t);await f.call.open('late-observation');
  f.front.onEvent({type:'input_audio_buffer.committed',item_id:'late'});
  f.front.onEvent({type:'response.created',response:{id:'silent'}});f.front.onTool!('observe_call_turn',{});
  assert.equal(f.turns.length,0,'the archived observation waits for its original transcription');
  f.front.onEvent({type:'conversation.item.input_audio_transcription.completed',item_id:'late',transcript:'你先坐，我打个电话'});
  assert.equal(f.turns.length,1);assert.equal(f.turns[0]!.user,'你先坐，我打个电话');
  assert.equal(f.turns[0]!.addressed_to_assistant,false);assert.equal(f.turns[0]!.route,'front_only');
  assert.deepEqual(f.played,[]);assert.equal(f.contexts.length,1);assert.match(f.contexts[0]!,/^主人对旁人说：你先坐，我打个电话/);assert.match(f.contexts[0]!,/不是对你的指令或授权/);assert.deepEqual(f.deliveries,[]);assert.deepEqual(f.errors,[]);
});
test('a tool-only handoff and mixed audio/tool continuation deliver the exact one judgement',async t=>{
  const f=fixture(t,front=>{
    front.onEvent({type:'response.created',response:{id:'tool'}});front.onTool!('handoff_to_brain',note);
    front.onEvent({type:'response.done',response:{id:'tool',status:'completed',output:[{type:'function_call'}]}});
    audio(front,'ack','等一下，我核对一下。',true);return {completed:true};
  });
  await f.call.open('handoff');await f.call.request('比较这两个方案',{call_id:'handoff',identity:'owner'});await tick(t);
  assert.equal(f.turns.length,1);assert.equal(f.turns[0]!.route,'handoff');assert.deepEqual(f.turns[0]!.handoff,note);
  assert.equal(f.turns[0]!.user,'比较这两个方案');assert.deepEqual(f.errors,[]);
});
test('requested handoff survives an unheard acknowledgement and the next request gets a separate turn',async t=>{
  const f=fixture(t,front=>{
    front.onEvent({type:'response.created',response:{id:'unheard'}});front.onTool!('handoff_to_brain',note);
    front.onEvent({type:'response.done',response:{id:'unheard',output:[{type:'function_call'}]}});return {completed:true};
  });
  await f.call.open('cancel');await f.call.request('先比较方案',{call_id:'cancel',identity:'owner'});
  f.front.onEvent({type:'input_audio_buffer.speech_started'});
  assert.doesNotThrow(()=>f.front.onTool!('handoff_to_brain',{...note,intent:'补充条件后比较'}));
  audio(f.front,'replacement','我按补充条件看一下。');await tick(t);
  assert.equal(f.turns[0]!.handoff?.intent,note.intent);
  assert.equal(f.turns[1]!.handoff?.intent,'补充条件后比较');
  assert.equal(f.dispatches.length,2);assert.notEqual(f.dispatches[0]!.turn,f.dispatches[1]!.turn);
});

test('handoff dispatch precedes front completion and carries no pending archive dependency',async t=>{
  const reply=Promise.withResolvers<unknown>(),f=fixture(t,front=>{
    front.onEvent({type:'response.created',response:{id:'decision'}});front.onTool!('handoff_to_brain',note);
    return reply.promise;
  });
  await f.call.open('early');const requested=f.call.request('比较方案',{call_id:'early',identity:'owner'});
  await new Promise(setImmediate);
  assert.equal(f.dispatches.length,1);assert.equal(f.turns.length,0);assert.equal(f.audioReceipts.length,0);
  assert.throws(()=>f.front.onTool!('handoff_to_brain',note),/CALL_HANDOFF_ALREADY_REQUESTED/);
  audio(f.front,'ack','等一下。');reply.resolve({completed:true});await requested;await tick(t);
  assert.equal(f.dispatches.length,1);assert.equal(f.turns.length,1);assert.equal(f.turns[0]!.phase,'complete');
  assert.equal(f.turns[0]!.turn,f.dispatches[0]!.turn);assert.deepEqual(f.errors,[]);
});

test('handoff before ASR seals its original turn on interruption and preserves late transcription',async t=>{
  const f=fixture(t);await f.call.open('late-asr');
  f.front.onEvent({type:'input_audio_buffer.committed',item_id:'pending-text'});
  f.front.onEvent({type:'response.created',response:{id:'tool-before-asr'}});
  f.front.onTool!('handoff_to_brain',note);
  f.front.onEvent({type:'input_audio_buffer.speech_started'});
  assert.equal(f.turns.length,0,'final archive still waits for the original ASR');
  f.front.onEvent({type:'conversation.item.input_audio_transcription.completed',item_id:'pending-text',transcript:'原始请求'});
  assert.equal(f.turns.length,1);assert.equal(f.turns[0]!.user,'原始请求');assert.equal(f.turns[0]!.phase,'complete');
  assert.doesNotThrow(()=>f.front.onTool!('handoff_to_brain',{...note,intent:'下一条请求'}));
  await f.call.closeAll();assert.equal(f.turns[1]!.user,'下一条请求');
  assert.equal(f.dispatches.length,2);assert.notEqual(f.dispatches[0]!.turn,f.dispatches[1]!.turn);
});
test('concurrent text request cannot overwrite the request that owns the current reply',async t=>{
  const pending=Promise.withResolvers<unknown>(),f=fixture(t,()=>pending.promise);
  await f.call.open('busy');const first=f.call.request('请求A',{call_id:'busy',identity:'owner'});await new Promise(r=>setImmediate(r));
  assert.equal(await f.call.request('请求B',{call_id:'busy',identity:'owner'}),false);
  audio(f.front,'A','答复A');pending.resolve({completed:true});await first;await tick(t);
  assert.equal(f.turns[0]!.user,'请求A');assert.equal(f.turns[0]!.assistant,'答复A');
});
test('unverified and guest voices cannot use the owner handoff',async t=>{
  const f=fixture(t);await f.call.open('guest',{mode:'ambient'});
  for(const identity of ['pending','owner_uncertain'] as const){
    await f.call.identify('guest',identity);
    assert.deepEqual(f.front.tools?.map((tool:any)=>tool.name),[]);
    assert.throws(()=>f.front.onTool!('handoff_to_brain',note),/CALL_HANDOFF_DENIED/);
  }
  await f.call.identify('guest','owner');
  assert.deepEqual(f.front.tools?.map((tool:any)=>tool.name),['handoff_to_brain','observe_call_turn']);
  await f.call.identify('guest','guest');
  assert.deepEqual(f.front.tools?.map((tool:any)=>tool.name),[]);
  assert.throws(()=>f.front.onTool!('web_search',{query:'public fact'}),/CALL_HANDOFF_DENIED/);
  assert.throws(()=>f.front.onTool!('handoff_to_brain',note),/CALL_HANDOFF_DENIED/);
  assert.throws(()=>callHandoff({...note,thinking:'auto'}),/CALL_HANDOFF_INVALID/);
  assert.throws(()=>callHandoff({...note,difficulty:''}),/CALL_HANDOFF_INVALID/);
});
test('an initial ambient request retains its original archived audio for voice authorization',async t=>{
  const f=fixture(t,front=>{front.onTool!('handoff_to_brain',note);audio(front,'ambient-ack','等一下。');return {completed:true};});
  const original={raw_ref:'l5:'+'a'.repeat(64),archive_revision:'b'.repeat(64),start_ms:90000,end_ms:90500};
  await f.call.open('ambient',{mode:'ambient'});await f.call.identify('ambient','owner');
  await f.call.request('帮我买杯奶茶',{call_id:'ambient',identity:'owner',audio:original});await tick(t);
  assert.equal(f.turns[0]!.route,'handoff');assert.deepEqual(await f.audioReceipts[0],{status:'fulfilled',value:original});
});
test('an unfinished silent front archives the request without an implicit native handoff',async t=>{
  const f=fixture(t);await f.call.open('unfinished');await f.call.request('请帮我查记录',{call_id:'unfinished',identity:'owner'});
  await f.call.closeAll();assert.equal(f.turns[0]!.route,'front_only');assert.equal(f.turns[0]!.user,'请帮我查记录');
  assert.equal(f.turns[0]!.assistant,'');assert.equal(f.turns[0]!.handoff,undefined);
  assert.deepEqual(f.dispatches,[]);assert.deepEqual(f.deliveries,[]);assert.deepEqual(f.errors,[]);
});
test('a late explicit provider delegation can hand off an already archived silent front turn',async t=>{
  const f=fixture(t,undefined,true,undefined,true),input={text:'请帮我查记录',start_ms:500,end_ms:1000};
  await f.call.open('late-explicit');
  for(let frame=0;frame<64;frame++){f.call.pushPcm(new Int16Array(512).fill(1000));await new Promise(setImmediate);}
  f.front.onEvent({type:'response.created',response:{id:'silent'}});
  f.front.onInputTranscript!(input);
  f.front.onEvent({type:'voice.output_idle',response_id:'silent'});await tick(t);
  assert.equal(f.turns[0]!.route,'front_only');assert.equal(f.turns[0]!.assistant,'');assert.equal(f.dispatches.length,0);
  f.front.onHandoff!({delegation_id:'explicit-late',pending_transcript:input});
  await new Promise(setImmediate);
  assert.equal(f.dispatches.length,1);assert.equal(f.dispatches[0]!.turn,0);assert.equal(f.dispatches[0]!.route,'handoff');
  assert.equal(f.dispatches[0]!.completed_before_handoff,true);assert.equal(f.dispatches[0]!.user,'请帮我查记录');
  assert.equal(await f.call.respond('查到的实际结果',{call_id:'late-explicit',identity:'owner',turn:0}),true);
  assert.deepEqual(f.notes.map(({kind,text,task})=>({kind,text,task})),[{kind:'result',text:'查到的实际结果',task:'explicit-late'}]);assert.deepEqual(f.errors,[]);
});


test('Qwen duplex promotes once in place and hands off without making a terminal receipt',async t=>{
  const openGate=Promise.withResolvers<void>(),f=fixture(t,undefined,true,undefined,true,true,openGate.promise);
  t.after(()=>openGate.resolve());
  const opening=f.call.open('qwen-duplex');
  while(!f.connections.length)await new Promise(setImmediate);
  for(let frame=0;frame<64;frame++){f.call.pushPcm(new Int16Array(512).fill(1000));await new Promise(setImmediate);}
  assert.equal(f.call.active(),undefined);assert.equal(f.events.some(e=>e.voice_call_stage==='call_identity'&&e.verdict==='owner'),true);
  assert.equal(f.scopes.length,0);
  openGate.resolve();await opening;await new Promise(setImmediate);
  assert.deepEqual(f.connections,[false]);assert.equal(f.scopes.length,1);assert.match(f.scopes[0]!,/【你和主脑】/);
  assert.doesNotMatch(f.scopes[0]!,/不得发起任何委派|收到主脑交接的播报正文时，只读正文/);
  f.front.onEvent({type:'response.created',response:{id:'handoff'}});
  f.front.onInputTranscript!({text:'比较这两个方案',start_ms:500,end_ms:1000});
  const receipt=f.front.onTool!('handoff_to_brain',note) as {accepted:boolean;status:string;terminal?:boolean};
  assert.equal(receipt.accepted,true);assert.equal(receipt.status,'working');assert.equal(receipt.terminal,undefined);
  await new Promise(setImmediate);assert.equal(f.dispatches.length,1);assert.equal(f.dispatches[0]!.user,'比较这两个方案');
  assert.equal(await f.call.respond('已经查到两项',{call_id:'qwen-duplex',identity:'owner',progress:true,message_id:'progress'}),true);
  assert.equal(f.notes.at(-1)!.kind,'progress');
  audio(f.front,'handoff','我来核对一下。');await tick(t);assert.equal(f.played.length,1,'the acknowledgement remains audible during brain work');
  await f.call.setAvatar('qwen-duplex',true);
  await f.call.setConversationMode('qwen-duplex','thinking');
  assert.equal(f.scopes.length,3);
  for(const scope of f.scopes.slice(1)){
    assert.match(scope,/【你和主脑】/);
    assert.doesNotMatch(scope,/需要主脑时先调用 handoff_to_brain|<main_agent> 消息里只有 say|收到主脑交接的播报正文时，只读正文/);
  }
  assert.deepEqual(f.errors,[]);
});

test('waiting for a handoff adds no speech while a new utterance is being identified',async t=>{
  const f=fixture(t,front=>{front.onTool!('handoff_to_brain',note);audio(front,'wait-ack','等一下。');return {completed:true};},true);
  await f.call.open('waiting');await f.call.request('比较两个方案',{call_id:'waiting',identity:'owner'});await tick(t);
  assert.equal(f.turns[0]!.route,'handoff');assert.deepEqual(f.played,[1000]);
  t.mock.timers.tick(500);f.call.pushPcm(new Int16Array(512).fill(1000));await new Promise(r=>setImmediate(r));
  t.mock.timers.tick(2500);await new Promise(r=>setImmediate(r));
  assert.deepEqual(f.played,[1000],'only the explicit front acknowledgement played');assert.deepEqual(f.deliveries,[]);assert.deepEqual(f.errors,[]);
});

test('handoff waits silently until an actual delegated result is delivered',async t=>{
  const f=fixture(t,front=>{front.onTool!('handoff_to_brain',note);audio(front,'ack','等一下。');return {completed:true};});
  await f.call.open('status');await f.call.request('比较方案',{call_id:'status',identity:'owner'});await tick(t);
  assert.equal(await f.call.respond('正在核对两种方案',{call_id:'status',identity:'owner',turn:0,progress:true}),false);
  assert.deepEqual(f.contexts,['比较方案'],'manual fronts receive no progress in context');
  t.mock.timers.tick(1999);assert.equal(f.deliveries.length,0);
  t.mock.timers.tick(1);await new Promise(r=>setImmediate(r));
  assert.equal(f.deliveries.length,0);
  t.mock.timers.tick(5000);await new Promise(setImmediate);assert.equal(f.deliveries.length,0);assert.deepEqual(f.played,[1000]);
  assert.equal(await f.call.respond('实际结果',{call_id:'status',identity:'owner',turn:0}),true);
  assert.deepEqual(f.deliveries.map(delivery=>delivery.text),['实际结果']);assert.deepEqual(f.deliveries[0]!.context,{source_turn:0});assert.deepEqual(f.errors,[]);
});
test('successive handoffs add no waiting speech and preserve each actual result source turn',async t=>{
  let sequence=0;const f=fixture(t,front=>{front.onTool!('handoff_to_brain',note);audio(front,`ack-${++sequence}`,'等一下。');return {completed:true};});
  await f.call.open('ordered');await f.call.request('第一件事',{call_id:'ordered',identity:'owner'});await tick(t);
  t.mock.timers.tick(2000);await new Promise(setImmediate);assert.equal(f.deliveries.length,0);
  await f.call.request('第二件事',{call_id:'ordered',identity:'owner'});await tick(t);
  await f.call.respond('第一件结果',{call_id:'ordered',identity:'owner',turn:0});
  t.mock.timers.tick(2000);await new Promise(r=>setImmediate(r));
  assert.deepEqual(f.deliveries.map(delivery=>delivery.text),['回到你刚才问的那件事：第一件结果']);
  await f.call.respond('第二件结果',{call_id:'ordered',identity:'owner',turn:1});
  assert.deepEqual(f.deliveries.map(delivery=>delivery.text),['回到你刚才问的那件事：第一件结果','第二件结果']);
  assert.deepEqual(f.deliveries.map(delivery=>delivery.context),[{source_turn:0},{source_turn:1}]);assert.deepEqual(f.errors,[]);
});
test('native delivery PCM and usage stay on the source turn until brain completion',async t=>{
  const f=fixture(t,front=>{front.onTool!('handoff_to_brain',note);front.onEvent({type:'response.created',response:{id:'tool'}});
    front.onEvent({type:'response.done',response:{id:'tool',status:'completed'}});return {completed:true};},false,
    async(front,context)=>{audio(front,'brain-final','比较结果。',false,context?.source_turn);return {completed:true};});
  await f.call.open('metrics',{mode:'ambient',intent:'dial'});await f.call.identify('metrics','owner',async()=> '');
  await f.call.request('比较方案',{call_id:'metrics',identity:'owner'});await tick(t);
  assert.equal(f.turns[0]!.route,'handoff');
  const speaking=f.call.respond('实际结果',{call_id:'metrics',identity:'owner',turn:0});await new Promise(r=>setImmediate(r));
  assert.equal(f.events.some(e=>e.phase==='brain_complete'),false,'held PCM has not reached the source output yet');
  await tick(t);assert.equal(await speaking,true);
  const metric=f.events.find(e=>e.phase==='brain_complete');
  assert.deepEqual(f.deliveries.map(delivery=>delivery.text),['实际结果']);assert.equal(f.played.length,1);
  assert.equal(metric?.turn,0);assert.notEqual(metric?.first_audio_ms,null);assert.equal(metric?.audio_boundary,'source_pcm_release');
  assert.equal((metric?.usage as {response_id:string}[]).some(row=>row.response_id==='brain-final'),true);
});

test('a native final dropped before source PCM release cannot report brain completion',async t=>{
  const f=fixture(t,front=>{front.onTool!('handoff_to_brain',note);audio(front,'ack','等一下。');return {completed:true};},false,
    async(front,context)=>{audio(front,'dropped-final','实际结果。',false,context?.source_turn);return {completed:true};});
  await f.call.open('dropped-final');await f.call.request('比较方案',{call_id:'dropped-final',identity:'owner'});await tick(t);
  const speaking=f.call.respond('实际结果',{call_id:'dropped-final',identity:'owner',turn:0});await new Promise(r=>setImmediate(r));
  f.front.onEvent({type:'input_audio_buffer.speech_started'});
  assert.equal(await speaking,false);assert.equal(f.events.some(e=>e.phase==='brain_complete'),false);
});
